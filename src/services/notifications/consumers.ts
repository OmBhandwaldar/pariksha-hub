import { z } from 'zod';
import type { Tx } from '../../shared/db.ts';
import type { Envelope } from '../../shared/events.ts';
import { readSeat } from '../../shared/seat-event.ts';
import type { DepartmentAlerts } from './departments.ts';
import { texts, type Notifications } from './domain.ts';

const base = { examId: z.uuid(), applicationId: z.uuid() };
const n = z.number().int();
const person = z.object({ ...base, applicationNo: z.string(), phone: z.string() });
const withdrawn = z.object({ ...base, seatVersion: n });
const published = z.object({ examId: z.uuid(), number: n, reason: z.string() });
const changed = published.extend({ applicationIds: z.array(z.uuid()) });
const refund = z.object({ purpose: z.string(), referenceId: z.uuid(), applicationId: z.uuid(), examId: z.uuid(), amountPaise: n });
const selection = z.looseObject({ examId: z.uuid(), department: z.string(), revision: n });

export function handlers(notifications: Notifications, departments: DepartmentAlerts): Record<string, (tx: Tx, e: Envelope) => Promise<void>> {
  const seatNews = async (tx: Tx, d: { examId: string; applicationId: string; seatVersion: number; venue?: { name: string }; shift?: number }) => {
    // The first seat is announced by the admit card. Only a change needs a message.
    if (d.seatVersion > 1) await notifications.tell(tx, [{ examId: d.examId, applicationId: d.applicationId, kind: 'seat_changed', key: `seat:${d.applicationId}:${d.seatVersion}`, text: texts.seat(d) }], () => 'sms', true);
  };
  return {
    ApplicationConfirmed: async (tx, e) => { await notifications.learnContact(tx, person.parse(e.data)); },
    SeatAssigned: (tx, e) => seatNews(tx, readSeat(e)),
    SeatWithdrawn: (tx, e) => seatNews(tx, withdrawn.parse(e.data)),
    // The first result to appear is not always revision 1: that one may have been held back.
    // A broadcast starts only once per exam, so later revisions change nothing here.
    ResultPublished: async (tx, e) => { const d = published.parse(e.data); await notifications.startBroadcast(tx, d.examId, texts.result); },
    ResultsChanged: async (tx, e) => {
      const d = changed.parse(e.data);
      await notifications.tell(tx, d.applicationIds.map((applicationId) => ({ examId: d.examId, applicationId, kind: 'result_corrected' as const, key: `result:${d.examId}:${d.number}:${applicationId}`, text: texts.corrected(d.number, d.reason) })), () => 'whatsapp', false);
    },
    RefundCompleted: async (tx, e) => {
      const d = refund.parse(e.data);
      await notifications.tell(tx, [{ examId: d.examId, applicationId: d.applicationId, kind: 'refund', key: `refund:${e.aggregateId}`, text: texts.refund(d.amountPaise) }], () => 'sms', true);
    },
    SelectionAnnounced: (tx, e) => { const d = selection.parse(e.data); return departments.add(tx, { id: e.id, examId: d.examId, department: d.department, revision: d.revision, body: d }); },
  };
}
