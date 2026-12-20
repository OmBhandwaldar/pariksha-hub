import { z } from 'zod';
import type { Tx } from '../../shared/db.ts';
import type { Envelope } from '../../shared/events.ts';
import type { Applications } from './domain.ts';

const fee = z.object({ purpose: z.string(), referenceId: z.uuid() });

export const handlers = (applications: Applications): Record<string, (tx: Tx, e: Envelope) => Promise<void>> => ({
  PaymentConfirmed: async (tx, e) => {
    const { purpose, referenceId } = fee.parse(e.data);
    if (purpose === 'exam_fee') await applications.paymentConfirmed(tx, referenceId);
  },
  FeeExpired: async (tx, e) => {
    const { purpose, referenceId } = fee.parse(e.data);
    if (purpose === 'exam_fee') await applications.feeExpired(tx, referenceId);
  },
});
