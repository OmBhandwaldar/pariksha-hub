import { z } from 'zod';
import { config } from '../../shared/config.ts';
import { tracedFetch } from '../../shared/trace.ts';

export const outcomeSchema = z.object({
  orderId: z.uuid(), amountPaise: z.number().int(), status: z.enum(['succeeded', 'failed']), paidAt: z.iso.datetime().optional(),
});
export type Outcome = z.infer<typeof outcomeSchema>;

/** The payment gateway as this service sees it. Any method may throw: that means "we do not know". */
export type Gateway = {
  charge(order: { orderId: string; amountPaise: number; payer: string }): Promise<Outcome>;
  status(orderId: string): Promise<Outcome | 'pending' | 'unknown'>;
  refund(refund: { key: string; orderId: string; amountPaise: number }): Promise<void>;
};

async function request(path: string, body?: unknown) {
  const response = await tracedFetch(config.gatewayUrl + path, {
    timeoutMs: 2000, method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) throw new Error(`gateway answered ${response.status}`);
  return response.json() as Promise<{ status?: string }>;
}

export const httpGateway: Gateway = {
  charge: async (order) => outcomeSchema.parse(await request('/charges', { ...order, callbackUrl: config.gatewayCallbackUrl })),
  status: async (orderId) => {
    const answer = await request(`/orders/${orderId}`);
    return answer.status === 'pending' || answer.status === 'unknown' ? answer.status : outcomeSchema.parse(answer);
  },
  refund: async (refund) => { await request('/refunds', refund); },
};
