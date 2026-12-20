import { desc, sql } from 'drizzle-orm';
import type { Express } from 'express';
import { z } from 'zod';
import { allow, HttpError, ownOrStaff, signToken } from '../../shared/auth.ts';
import type { Db } from '../../shared/db.ts';
import type { FailureLimiter } from '../../shared/limiter.ts';
import { demoForms, demoPortraits } from './demo.ts';
import { type Applications, formatNumber, formSchema } from './domain.ts';
import { exams } from './schema.ts';
import { checkStaffLogin } from './staff.ts';

const staffLogin = z.object({ username: z.string().max(100), password: z.string().max(200) });
const candidateLogin = z.object({ applicationNo: z.string().max(30), dob: z.iso.date() });
const exam = z.object({ name: z.string().min(1), feePaise: z.number().int().positive().default(50_000), applyBy: z.coerce.date(), payBy: z.coerce.date() });
const demo = z.object({
  count: z.number().int().min(1).max(1_000_000), seed: z.number().int().default(1), districts: z.number().int().min(3).max(30).default(30),
  posts: z.number().int().min(1).max(200).default(40), needShare: z.number().min(0).max(1).default(0.03), waived: z.boolean().default(true),
});
const id = z.uuid();
const CHUNK = 2000;

export function routes(app: Express, db: Db, applications: Applications, limiter: FailureLimiter) {
  app.post('/login', (req, res) => {
    const { username, password } = staffLogin.parse(req.body);
    const user = checkStaffLogin(username, password);
    if (!user) throw new HttpError(401, 'wrong_login', 'Wrong username or password');
    res.json({ token: signToken(user), role: user.role });
  });

  app.post('/candidate-login', async (req, res) => {
    const { applicationNo, dob } = candidateLogin.parse(req.body);
    if (await limiter.blocked(`login:${applicationNo}`)) throw new HttpError(429, 'slow_down', 'Too many wrong attempts. Wait a minute and try again');
    const found = await applications.login(applicationNo, dob);
    if (!found) { await limiter.failed(`login:${applicationNo}`); throw new HttpError(401, 'wrong_login', 'Application number and date of birth do not match'); }
    res.json({ token: signToken({ subject: found, role: 'candidate' }), applicationId: found });
  });

  app.post('/exams', allow('controller'), async (req, res) => { res.status(201).json(await applications.createExam(exam.parse(req.body))); });
  // Exams made by the scenario runner are listed last.
  app.get('/exams', async (_req, res) => { res.json(await db.select().from(exams).orderBy(sql`${exams.name} like 'Scenario %'`, desc(exams.applyBy)).limit(200)); });

  app.post('/exams/:examId/applications', async (req, res) => {
    const [a] = await applications.submit(id.parse(req.params.examId), [formSchema.parse(req.body)]);
    res.status(201).json({ id: a!.id, applicationNo: formatNumber(a!.number), status: a!.status, token: signToken({ subject: a!.id, role: 'candidate' }) });
  });

  /** Fills an exam with made-up people, through the same path as a real application. */
  app.post('/exams/:examId/demo-applicants', allow('controller'), async (req, res) => {
    const examId = id.parse(req.params.examId);
    const forms = demoForms(demo.parse(req.body));
    const photoKeys = await applications.demoPhotos(demoPortraits());
    let created = 0;
    for (let i = 0; i < forms.length; i += CHUNK) created += (await applications.submit(examId, forms.slice(i, i + CHUNK), photoKeys)).length;
    res.status(201).json({ created });
  });

  app.get('/exams/:examId/applications', allow('controller', 'helpdesk'), async (req, res) => {
    const { after, limit } = z.object({ after: z.coerce.number().int().default(0), limit: z.coerce.number().int().min(1).max(10_000).default(1000) }).parse(req.query);
    res.json(await applications.list(id.parse(req.params.examId), after, limit));
  });

  app.get('/applications/:id', async (req, res) => {
    const applicationId = id.parse(req.params.id);
    ownOrStaff(req, applicationId, 'helpdesk', 'controller');
    res.json(await applications.find(applicationId));
  });

  app.put('/applications/:id/photo', async (req, res) => {
    const applicationId = id.parse(req.params.id);
    ownOrStaff(req, applicationId);
    const { imageBase64 } = z.object({ imageBase64: z.string().max(2_000_000) }).parse(req.body);
    res.json(await applications.updatePhoto(applicationId, Buffer.from(imageBase64, 'base64')));
  });
}
