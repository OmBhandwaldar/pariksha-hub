import { z } from 'zod';
import type { Tx } from '../../shared/db.ts';
import type { Envelope } from '../../shared/events.ts';
import type { Results } from './domain.ts';

const person = z.object({ examId: z.uuid(), applicationId: z.uuid(), applicationNo: z.string(), dob: z.string(), posts: z.array(z.string()) });
const n = z.number().int();
const recorded = z.object({ releaseId: z.uuid(), scores: z.array(z.object({
  applicationId: z.uuid(), sheetId: z.uuid(), sheetKey: z.string(), shift: n, quarters: n, wrong: n, correct: n, blank: n, dropped: n, previousQuarters: n.nullable(), changes: z.array(z.unknown()) })) });
const voided = z.object({ applicationId: z.uuid(), releaseId: z.uuid() });
const completed = z.object({ examId: z.uuid(), releaseId: z.uuid(), releaseNumber: n, kind: z.string(), completion: n, count: n, checksum: z.string(), keyReason: z.string() });
const reopened = z.object({ examId: z.uuid(), releaseId: z.uuid(), releaseNumber: n, completion: n });
const loaded = z.object({ revisionId: z.uuid(), count: n, checksum: z.string() });

export const handlers = (results: Results): Record<string, (tx: Tx, e: Envelope) => Promise<void>> => ({
  ApplicationConfirmed: async (tx, e) => {
    const { applicationNo, ...p } = person.parse(e.data);
    await results.learnPerson(tx, { ...p, number: Number(applicationNo.replace(/\D/g, '')) });
  },
  ScoresRecorded: async (tx, e) => { const d = recorded.parse(e.data); await results.logScores(tx, d.releaseId, new Date(e.occurredAt), d.scores); },
  ScoreVoided: async (tx, e) => { const d = voided.parse(e.data); await results.logVoid(tx, d.releaseId, d.applicationId, new Date(e.occurredAt)); },
  ScoringCompleted: (tx, e) => results.scoringCompleted(tx, completed.parse(e.data)),
  ScoringReopened: (tx, e) => results.scoringReopened(tx, reopened.parse(e.data)),
  RevisionLoaded: (tx, e) => { const d = loaded.parse(e.data); return results.revisionLoaded(tx, d.revisionId, d.count, d.checksum); },
});
