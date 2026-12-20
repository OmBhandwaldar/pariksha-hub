import type { Express } from 'express';
import { z } from 'zod';
import { allow, userOf } from '../../shared/auth.ts';
import type { Results } from './domain.ts';

const id = z.uuid();
const reason = z.string().trim().min(5).max(500);
const decimal = z.string().regex(/^-?\d{1,6}(\.\d{1,45})?$/);
const spread = z.string().regex(/^\d{1,6}(\.\d{1,45})?$/);
const postList = z.object({ posts: z.array(z.object({ code: z.string().max(20), title: z.string().max(100), department: z.string().regex(/^[A-Z0-9]{1,20}$/), vacancies: z.number().int().min(0) })).min(1).max(1000) });
const correction = z.object({ reason, shifts: z.record(z.string().regex(/^\d$/), z.object({ mean: decimal, sd: spread })).optional() });

export function routes(app: Express, results: Results) {
  const controller = allow('controller');
  const staff = allow('controller', 'approver');
  app.post('/exams/:examId/posts', controller, async (req, res) => {
    await results.setPosts(id.parse(req.params.examId), postList.parse(req.body).posts, userOf(req).subject);
    res.status(201).json({ saved: true });
  });
  app.get('/exams/:examId/revisions', staff, async (req, res) => { res.json(await results.list(id.parse(req.params.examId))); });
  app.get('/exams/:examId/normalisations', staff, async (req, res) => { res.json(await results.normalisation(id.parse(req.params.examId))); });
  app.get('/revisions/:id/rows', staff, async (req, res) => {
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(100_000).default(100) }).parse(req.query);
    res.json(await results.rows(id.parse(req.params.id), limit));
  });
  app.post('/exams/:examId/corrections', controller, async (req, res) => {
    const c = correction.parse(req.body);
    res.status(202).json(await results.requestCorrection(id.parse(req.params.examId), c.reason, c.shifts, userOf(req).subject));
  });
  app.post('/revisions/:id/propose', controller, async (req, res) => {
    const { publishAt } = z.object({ publishAt: z.coerce.date() }).parse(req.body);
    res.json(await results.propose(id.parse(req.params.id), publishAt, userOf(req).subject));
  });
  app.post('/revisions/:id/approve', allow('approver'), async (req, res) => {
    const { checksum } = z.object({ checksum: z.string() }).parse(req.body);
    res.json(await results.approve(id.parse(req.params.id), checksum, userOf(req).subject));
  });
  app.post('/revisions/:id/rebuild', controller, async (req, res) => {
    const { deleteFirst } = z.object({ deleteFirst: z.boolean().default(false) }).parse(req.body ?? {});
    res.json(await results.rebuild(id.parse(req.params.id), deleteFirst, userOf(req).subject));
  });
  /** A department sees only its own posts, and only what has been published. */
  app.get('/departments/me/exams/:examId/selected', allow('department'), async (req, res) => {
    res.json(await results.selectedFor(id.parse(req.params.examId), userOf(req).subject));
  });
}
