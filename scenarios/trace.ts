import { get } from './client.ts';

export const SERVICES = ['applications', 'payments', 'allocation', 'admitcards', 'scoring', 'results', 'notifications', 'lookup'];
export type Hop = { at: string; service: string; what: string };

/** Everything one request caused, in every service, from its trace ID. A service that is down is named, not fatal. */
export async function trace(id: string): Promise<Hop[]> {
  const parts = await Promise.all(SERVICES.map(async (service): Promise<Hop[]> => {
    const t = await get(`/api/${service}/ops/trace/${id}`, { as: 'controller' }).catch(() => null);
    if (!t) return [{ at: '', service, what: 'is not answering, so its part is missing' }];
    return [
      ...t.sent.map((x: any) => ({ at: x.at, service, what: `${x.kind === 'job' ? 'queued job' : 'sent event'} ${x.name}${x.publishedAt ? '' : ' (still waiting for the broker)'}` })),
      ...t.handled.map((x: any) => ({ at: x.at, service, what: `handled ${x.name}` })),
      // Staff actions are recorded in system time, which can be ahead of real time, so they are listed last.
      ...t.audited.map((x: any) => ({ at: `staff, ${x.at}`, service, what: `${x.actor} did ${x.name}` })),
    ];
  }));
  return parts.flat().sort((a, b) => (a.at < b.at ? -1 : 1));
}
export const printTrace = (hops: Hop[]) => hops.forEach((h) => console.log(`  ${h.at.padEnd(24)}  ${h.service.padEnd(14)} ${h.what}`));
