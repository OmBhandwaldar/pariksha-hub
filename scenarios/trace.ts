import { get } from './client.ts';

const SERVICES = ['applications', 'payments', 'allocation', 'admitcards', 'scoring', 'results', 'notifications', 'lookup'];
export type Hop = { at: string; service: string; what: string };

/** Everything one request caused, in every service, from its trace ID. */
export async function trace(id: string): Promise<Hop[]> {
  const parts = await Promise.all(SERVICES.map(async (service) => {
    const t = await get(`/api/${service}/ops/trace/${id}`, { as: 'controller' });
    return [
      ...t.sent.map((x: any) => ({ at: x.publishedAt ?? x.at, service, what: `${x.kind === 'job' ? 'queued job' : 'sent event'} ${x.name}` })),
      ...t.handled.map((x: any) => ({ at: x.at, service, what: `handled ${x.name}` })),
      ...t.audited.map((x: any) => ({ at: x.at, service, what: `${x.actor} did ${x.name}` })),
    ] as Hop[];
  }));
  return parts.flat().sort((a, b) => (a.at < b.at ? -1 : 1));
}
export const printTrace = (hops: Hop[]) => hops.forEach((h) => console.log(`  ${h.at}  ${h.service.padEnd(14)} ${h.what}`));
