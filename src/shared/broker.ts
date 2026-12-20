import amqp, { type ChannelModel, type ConfirmChannel, type ConsumeMessage } from 'amqplib';
import { config } from './config.ts';
import { envelopeSchema, PermanentError, type Envelope } from './events.ts';
import { log, runWithTrace } from './trace.ts';

const EVENTS = 'events';
/** Waits before each retry. After the last one, the message goes to the dead-letter queue. */
export const DEFAULT_RETRY_DELAYS_MS = [1_000, 10_000, 60_000, 300_000];

export type Outgoing = { kind: 'event' | 'job'; destination: string; envelope: Envelope };
export type ConsumeOptions = {
  queue: string;
  /** Event types this queue receives. Leave out for a job queue. */
  events?: string[];
  /** Unacknowledged messages one copy may hold: this is the back-pressure limit. */
  prefetch?: number;
  retryDelaysMs?: number[];
  handler: (envelope: Envelope) => Promise<void>;
  /** Called once a message is dead-lettered, so a person can be told. */
  onDead?: (envelope: Envelope | null, error: string, attempts: number) => Promise<void>;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Broker {
  #connection: ChannelModel | null = null;
  #publisher: ConfirmChannel | null = null;
  #connecting: Promise<void> | null = null;
  #declared = new Set<string>();
  #closed = false;
  #url: string;

  constructor(url = config.rabbitUrl) { this.#url = url; }

  async #ensure(): Promise<{ connection: ChannelModel; publisher: ConfirmChannel }> {
    if (this.#closed) throw new Error('broker closed');
    if (!this.#connection || !this.#publisher) {
      this.#connecting ??= this.#connect().finally(() => { this.#connecting = null; });
      await this.#connecting;
    }
    return { connection: this.#connection!, publisher: this.#publisher! };
  }

  async #connect() {
    const connection = await amqp.connect(this.#url);
    const reset = () => { this.#connection = null; this.#publisher = null; this.#declared.clear(); };
    connection.on('error', () => {});
    connection.on('close', reset);
    const publisher = await connection.createConfirmChannel();
    publisher.on('error', () => {});
    publisher.on('close', () => { this.#publisher = null; this.#declared.clear(); });
    await publisher.assertExchange(EVENTS, 'topic', { durable: true });
    this.#connection = connection;
    this.#publisher = publisher;
  }

  async #declareQueue(channel: ConfirmChannel, queue: string) {
    if (this.#declared.has(queue)) return;
    await channel.assertQueue(queue, { durable: true, arguments: { 'x-queue-type': 'quorum' } });
    await channel.assertQueue(`${queue}.dlq`, { durable: true, arguments: { 'x-queue-type': 'quorum' } });
    this.#declared.add(queue);
  }

  /** One waiting queue per target and delay. When the delay expires, RabbitMQ returns the message to its queue. */
  async #declareRetry(channel: ConfirmChannel, queue: string, delay: number) {
    const name = `${queue}.retry.${delay}`;
    if (!this.#declared.has(name)) {
      await channel.assertQueue(name, {
        durable: true,
        arguments: { 'x-message-ttl': delay, 'x-dead-letter-exchange': '', 'x-dead-letter-routing-key': queue },
      });
      this.#declared.add(name);
    }
    return name;
  }

  /** Resolves only when the broker has confirmed every message. */
  async publishAll(messages: Outgoing[]) {
    const { publisher } = await this.#ensure();
    for (const m of messages) {
      const body = Buffer.from(JSON.stringify(m.envelope));
      const options = { persistent: true, messageId: m.envelope.id, contentType: 'application/json' };
      if (m.kind === 'event') publisher.publish(EVENTS, m.destination, body, options);
      else {
        await this.#declareQueue(publisher, m.destination);
        publisher.sendToQueue(m.destination, body, options);
      }
    }
    await publisher.waitForConfirms();
  }

  /** Creates queues and bindings before anything is published, so no event is missed at first start. */
  async declare(queue: string, events: string[] = []) {
    const { publisher } = await this.#ensure();
    await this.#declareQueue(publisher, queue);
    for (const type of events) await publisher.bindQueue(queue, EVENTS, type);
  }

  /** Consume until stopped, reconnecting whenever the broker goes away. */
  async consume(options: ConsumeOptions): Promise<() => Promise<void>> {
    let running = true;
    let closeChannel = async () => {};
    const active = new Set<Promise<void>>();

    const attach = async () => {
      await this.declare(options.queue, options.events);
      const { connection } = await this.#ensure();
      const channel = await connection.createConfirmChannel();
      channel.on('error', () => {});
      const closed = new Promise<void>((resolve) => channel.on('close', () => resolve()));
      await channel.prefetch(options.prefetch ?? 10);
      const { consumerTag } = await channel.consume(options.queue, (message) => {
        if (!message) { void channel.close().catch(() => {}); return; }
        const work = this.#handle(channel, options, message)
          .catch((error) => log.warn({ err: String(error) }, 'message will be redelivered'))
          .finally(() => active.delete(work));
        active.add(work);
      });
      closeChannel = async () => {
        await channel.cancel(consumerTag).catch(() => {});
        await Promise.allSettled(active);
        await channel.close().catch(() => {});
      };
      // Wrapped in an object: returning the bare promise would wait for the channel to close.
      return { closed };
    };

    const keepAttached = async (current: { closed: Promise<void> }) => {
      while (running) {
        await current.closed;
        while (running) {
          try { current = await attach(); break; } catch { await sleep(1000); }
        }
      }
    };
    let first: { closed: Promise<void> } | null = null;
    while (running && !first) {
      try { first = await attach(); } catch (error) {
        if (this.#closed) throw error;
        log.warn({ queue: options.queue }, 'waiting for broker');
        await sleep(1000);
      }
    }
    void keepAttached(first!);
    return async () => { running = false; await closeChannel(); };
  }

  async #handle(channel: ConfirmChannel, options: ConsumeOptions, message: ConsumeMessage) {
    const attempt = Number(message.properties.headers?.['x-attempt'] ?? 0);
    let envelope: Envelope | null = null;
    try {
      let json: unknown;
      try { json = JSON.parse(message.content.toString()); } catch { throw new PermanentError('message is not JSON'); }
      const parsed = envelopeSchema.safeParse(json);
      if (!parsed.success) throw new PermanentError('message has no valid envelope');
      envelope = parsed.data;
      const valid = envelope;
      await runWithTrace({ traceId: valid.traceId, causationId: valid.id }, () => options.handler(valid));
    } catch (error) {
      const delays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
      const reason = error instanceof Error ? error.message : String(error);
      const delay = error instanceof PermanentError ? undefined : delays[attempt];
      if (delay === undefined) await options.onDead?.(envelope, reason, attempt + 1);
      const target = delay === undefined
        ? `${options.queue}.dlq`
        : await this.#declareRetry(channel, options.queue, delay);
      channel.sendToQueue(target, message.content, {
        persistent: true, messageId: message.properties.messageId,
        headers: { 'x-attempt': attempt + 1, 'x-error': reason.slice(0, 500) },
      });
      await channel.waitForConfirms();
      log[delay === undefined ? 'error' : 'warn']({ queue: options.queue, type: envelope?.type, attempt, reason },
        delay === undefined ? 'dead-lettered' : 'will retry');
    }
    channel.ack(message);
  }

  /** Move dead letters back for another try, after the cause has been fixed. */
  async replayDead(queue: string): Promise<number> {
    const { connection } = await this.#ensure();
    const channel = await connection.createConfirmChannel();
    try {
      let count = 0;
      for (let m = await channel.get(`${queue}.dlq`); m; m = await channel.get(`${queue}.dlq`)) {
        channel.sendToQueue(queue, m.content, { persistent: true, messageId: m.properties.messageId });
        await channel.waitForConfirms();
        channel.ack(m);
        count++;
      }
      return count;
    } finally { await channel.close().catch(() => {}); }
  }

  async depth(queue: string): Promise<number> {
    const { publisher } = await this.#ensure();
    await this.#declareQueue(publisher, queue.replace(/\.dlq$/, ''));
    return (await publisher.checkQueue(queue)).messageCount;
  }

  async close() {
    this.#closed = true;
    await this.#connection?.close().catch(() => {});
  }
}
