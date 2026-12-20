import { z } from 'zod';
import type { Tx } from '../../shared/db.ts';
import type { Envelope } from '../../shared/events.ts';
import type { Allocation } from './domain.ts';

const confirmed = z.object({
  examId: z.uuid(), applicationId: z.uuid(), applicationNo: z.string(), need: z.enum(['none', 'ground_floor', 'scribe']),
  districts: z.array(z.string()), submittedAt: z.coerce.date(),
});

export const handlers = (allocation: Allocation): Record<string, (tx: Tx, e: Envelope) => Promise<void>> => ({
  ApplicationConfirmed: async (tx, e) => {
    const { applicationNo, ...c } = confirmed.parse(e.data);
    await allocation.addCandidate(tx, { ...c, number: Number(applicationNo.replace(/\D/g, '')) });
  },
});
