import type { Express } from 'express';
import { z } from 'zod';
import { allow, userOf } from '../../shared/auth.ts';
import type { Scoring } from './domain.ts';
import type { Objections } from './objections.ts';

const id = z.uuid();
const serial = z.string().regex(/^[\w-]{1,40}$/);
const batch = z.object({ hub: z.string().min(1).max(40), name: z.string().min(1).max(100), sheets: z.array(z.object({ serial, sha256: z.string().regex(/^[0-9a-f]{64}$/) })).min(1).max(20_000) });
const records = z.object({ records: z.array(z.object({ applicationNo: z.string().max(30), shift: z.number().int(), present: z.boolean(), recordedAt: z.coerce.date() })).min(1).max(20_000) });
const item = z.object({ accept: z.string().regex(/^[A-D]{0,4}$/), dropped: z.boolean().default(false) }).refine((k) => k.dropped || k.accept.length > 0, 'a question needs a correct answer unless it is dropped');
const key = z.object({ kind: z.enum(['provisional', 'final']), reason: z.string().trim().min(5).max(500), shifts: z.record(z.string().regex(/^\d$/), z.array(item).length(150)) });
const resolution = z.discriminatedUnion('action', [
  z.object({ action: z.literal('read'), applicationNo: z.string().max(30), shift: z.number().int(), answers: z.string().regex(/^[A-D.*]{150}$/) }),
  z.object({ action: z.literal('reject') }), z.object({ action: z.literal('use_new') }),
]);

const objection = z.object({ question: z.number().int().min(1).max(150), claim: z.string().trim().min(3).max(1000) });
const decision = z.object({ shift: z.number().int(), question: z.number().int().min(1).max(150), outcome: z.enum(['upheld', 'rejected']), reason: z.string().trim().min(5).max(500) });

export function routes(app: Express, scoring: Scoring, objections: Objections) {
  const hub = allow('scanner', 'controller');
  app.post('/exams/:examId/batches', hub, async (req, res) => {
    const b = batch.parse(req.body);
    res.json(await scoring.startBatch(id.parse(req.params.examId), b.hub, b.name, b.sheets));
  });
  app.get('/batches/:batchId', hub, async (req, res) => { res.json(await scoring.batchState(id.parse(req.params.batchId))); });
  app.put('/batches/:batchId/sheets/:serial', hub, async (req, res) => {
    const { imageBase64 } = z.object({ imageBase64: z.string().max(10_000_000) }).parse(req.body);
    res.json({ status: await scoring.receiveSheet(id.parse(req.params.batchId), serial.parse(req.params.serial), Buffer.from(imageBase64, 'base64')) });
  });
  app.post('/exams/:examId/attendance', hub, async (req, res) => {
    res.json(await scoring.recordAttendance(id.parse(req.params.examId), records.parse(req.body).records));
  });

  const reader = allow('reviewer', 'controller');
  app.get('/exams/:examId/reviews', reader, async (req, res) => { res.json(await scoring.listReviews(id.parse(req.params.examId))); });
  app.post('/reviews/:reviewId/resolve', reader, async (req, res) => {
    res.json(await scoring.resolve(id.parse(req.params.reviewId), resolution.parse(req.body), userOf(req).subject));
  });

  app.get('/exams/:examId/missing-sheets', allow('controller', 'approver'), async (req, res) => { res.json(await scoring.missing(id.parse(req.params.examId))); });
  app.post('/exams/:examId/exclusions/:applicationId', allow('controller'), async (req, res) => {
    const { reason } = z.object({ reason: z.string().trim().min(5).max(500) }).parse(req.body);
    await scoring.proposeExclusion(id.parse(req.params.examId), id.parse(req.params.applicationId), reason, userOf(req).subject);
    res.status(201).json({ proposed: true });
  });
  app.post('/exams/:examId/exclusions/:applicationId/approve', allow('approver'), async (req, res) => {
    await scoring.approveExclusion(id.parse(req.params.examId), id.parse(req.params.applicationId), userOf(req).subject);
    res.json({ approved: true });
  });

  app.post('/exams/:examId/keys', allow('expert'), async (req, res) => {
    const k = key.parse(req.body);
    res.status(202).json(await scoring.releaseKey(id.parse(req.params.examId), k.kind, k.shifts, k.reason, userOf(req).subject));
  });
  const staff = allow('reviewer', 'expert', 'controller', 'approver');
  app.get('/exams/:examId/readiness', staff, async (req, res) => { res.json(await scoring.readiness(id.parse(req.params.examId))); });
  app.get('/exams/:examId/releases', staff, async (req, res) => { res.json(await scoring.scoreCounts(id.parse(req.params.examId))); });
  app.get('/exams/:examId/sheets/:applicationId', reader, async (req, res) => { res.json(await scoring.sheetOf(id.parse(req.params.applicationId))); });

  app.put('/exams/:examId/objection-window', allow('controller'), async (req, res) => {
    const { closesAt } = z.object({ closesAt: z.coerce.date() }).parse(req.body);
    res.json(await objections.openWindow(id.parse(req.params.examId), closesAt, userOf(req).subject));
  });
  app.post('/exams/:examId/objections', allow('candidate'), async (req, res) => {
    const examId = id.parse(req.params.examId);
    const applicationId = userOf(req).subject;
    const wanted = objection.parse(req.body);
    await objections.file(examId, [{ applicationId, ...wanted }]);
    res.status(201).json((await objections.mine(examId, applicationId)).find((o) => o.question === wanted.question));
  });
  /** Files many made-up objections at once, through the same path as a real one. */
  app.post('/exams/:examId/demo-objections', allow('controller'), async (req, res) => {
    const list = z.array(objection.extend({ applicationId: id })).min(1).max(5000).parse(req.body);
    res.status(201).json((await objections.file(id.parse(req.params.examId), list)).map((o) => ({ id: o.id, applicationId: o.applicationId, shift: o.shift, question: o.question })));
  });
  app.get('/exams/:examId/my-objections', allow('candidate'), async (req, res) => { res.json(await objections.mine(id.parse(req.params.examId), userOf(req).subject)); });
  app.get('/exams/:examId/objections', allow('expert', 'controller', 'finance'), async (req, res) => { res.json(await objections.summary(id.parse(req.params.examId))); });
  app.post('/exams/:examId/objections/decide', allow('expert'), async (req, res) => {
    res.json(await objections.decide(id.parse(req.params.examId), decision.parse(req.body), userOf(req).subject));
  });
}
