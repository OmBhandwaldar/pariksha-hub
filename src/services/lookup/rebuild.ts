import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { audit } from '../../shared/audit.ts';
import { inbox } from '../../shared/base-schema.ts';
import type { Db } from '../../shared/db.ts';
import { emit } from '../../shared/outbox.ts';
import { cardHandlers } from './cards.ts';
import { resultHandlers } from './results.ts';
import { cardStatus, issuedCards, resultPeople, resultRevisions, resultRows } from './schema.ts';

const QUEUES = [
  { queue: 'lookup.cards', events: Object.keys(cardHandlers()) },
  { queue: 'lookup.results', events: Object.keys(resultHandlers(() => new Date())) },
];

/**
 * Rebuilds everything Lookup knows from the events the other services have kept, for one exam or for all.
 * The handlers do not mind order or repeats, so new events may arrive meanwhile.
 * After a lost database it starts empty anyway. deleteFirst does the same to a healthy one, to prove it works:
 * until the replay is done, people see "not published" and "waiting", never a wrong answer.
 */
export async function rebuildLookup(db: Db, at: Date, actor: string, { examId, deleteFirst }: { examId?: string; deleteFirst: boolean }) {
  await db.transaction(async (tx) => {
    if (deleteFirst) {
      const ofExam = <T extends typeof cardStatus | typeof resultPeople | typeof resultRevisions>(t: T) => (examId ? eq(t.examId, examId) : undefined);
      await tx.delete(issuedCards).where(examId ? inArray(issuedCards.applicationId, tx.select({ id: cardStatus.applicationId }).from(cardStatus).where(ofExam(cardStatus))) : undefined);
      await tx.delete(resultRows).where(examId ? inArray(resultRows.revisionId, tx.select({ id: resultRevisions.revisionId }).from(resultRevisions).where(ofExam(resultRevisions))) : undefined);
      for (const table of [cardStatus, resultPeople, resultRevisions]) await tx.delete(table).where(ofExam(table));
    }
    // Forget which messages were handled, or the replay would be ignored as repeats.
    await tx.delete(inbox).where(inArray(inbox.consumer, QUEUES.map((q) => q.queue)));
    await audit(tx, at, { actor, action: 'lookup.rebuild', target: examId ?? 'all exams', detail: { deleteFirst } });
    await emit(tx, { type: 'HistoryRequested', aggregateId: randomUUID(), occurredAt: at, data: { ...(examId ? { examId } : {}), queues: QUEUES } });
  });
}
