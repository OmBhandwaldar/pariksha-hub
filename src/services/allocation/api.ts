import type { Express } from 'express';
import { z } from 'zod';
import { allow, ownOrStaff, userOf } from '../../shared/auth.ts';
import type { Allocation } from './domain.ts';

const id = z.uuid();
const kinds = z.object({ upper: z.number().int().min(0), ground: z.number().int().min(0), scribe: z.number().int().min(0) });
const centreList = z.array(z.object({
  code: z.string().regex(/^[A-Z0-9-]{1,20}$/), name: z.string().min(1).max(100), district: z.string().regex(/^D\d{2}$/),
  shifts: z.array(z.number().int().min(1).max(9)).min(1), seats: kinds,
})).min(1).max(1000);
const reason = z.string().trim().min(5).max(500);

export function routes(app: Express, allocation: Allocation) {
  const staff = allow('controller');
  app.post('/exams/:examId/centres', staff, async (req, res) => {
    await allocation.addCentres(id.parse(req.params.examId), centreList.parse(req.body));
    res.status(201).json({ added: req.body.length });
  });
  app.post('/exams/:examId/runs', staff, async (req, res) => {
    const { seed } = z.object({ seed: z.number().int().min(0).max(2 ** 31 - 1).default(1) }).parse(req.body ?? {});
    res.status(202).json(await allocation.requestRun(id.parse(req.params.examId), seed, userOf(req).subject));
  });
  app.post('/runs/:runId/verify', staff, async (req, res) => { res.json(await allocation.verifyRun(id.parse(req.params.runId))); });
  app.get('/exams/:examId/summary', allow('controller', 'approver', 'helpdesk'), async (req, res) => { res.json(await allocation.summary(id.parse(req.params.examId))); });
  app.get('/exams/:examId/seat-event-versions', staff, async (req, res) => { res.json(await allocation.seatEventVersions(id.parse(req.params.examId))); });
  app.get('/exams/:examId/seated', allow('controller', 'scanner', 'helpdesk'), async (req, res) => {
    const { after, limit } = z.object({ after: z.coerce.number().int().default(0), limit: z.coerce.number().int().min(1).max(10_000).default(1000) }).parse(req.query);
    res.json(await allocation.seated(id.parse(req.params.examId), after, limit));
  });
  app.get('/exams/:examId/centres/:code/candidates', allow('controller', 'helpdesk'), async (req, res) => {
    res.json(await allocation.seatsOfCentre(id.parse(req.params.examId), String(req.params.code)));
  });
  app.post('/exams/:examId/centres/:code/cancel', staff, async (req, res) => {
    const body = z.object({ reason }).parse(req.body);
    res.json(await allocation.loseSeats(id.parse(req.params.examId), String(req.params.code), null, 'all', userOf(req).subject, body.reason));
  });
  app.post('/exams/:examId/centres/:code/lose-seats', staff, async (req, res) => {
    const body = z.object({ shift: z.number().int(), lost: kinds, reason }).parse(req.body);
    res.json(await allocation.loseSeats(id.parse(req.params.examId), String(req.params.code), body.shift, body.lost, userOf(req).subject, body.reason));
  });
  app.get('/applications/:id/seat', async (req, res) => {
    const applicationId = id.parse(req.params.id);
    ownOrStaff(req, applicationId, 'helpdesk', 'controller');
    res.json(await allocation.seatOf(applicationId));
  });
}
