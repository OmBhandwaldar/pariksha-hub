import { z } from 'zod';
import { HttpError } from '../shared/auth.ts';
import { config } from '../shared/config.ts';
import { verify } from '../shared/signature.ts';
import { startSimulator } from './common.ts';

/** Every recruiting department's endpoint. It verifies signatures the way docs/events.md tells departments to. */
const faults = z.object({
  /** Department codes whose server is down. */
  down: z.array(z.string()).default([]),
  /** Departments that process an alert but answer too late, so it is sent again. */
  slow: z.array(z.string()).default([]),
});
type Alert = { id: string; department: string; revision: number; repeats: number; body: unknown };
const alerts = new Map<string, Alert>();
let badSignatures = 0;

await startSimulator('department', faults, (app, get) => {
  app.post('/departments/:code/alerts', async (req, res) => {
    const code = String(req.params.code);
    if (get().down.includes(code)) throw new HttpError(503, 'down', 'Department server is down');
    const raw = (req as typeof req & { rawBody?: Buffer }).rawBody ?? Buffer.alloc(0);
    if (!verify(`${config.departmentSecret}-${code}`, req.header('x-timestamp') ?? '', raw, req.header('x-signature') ?? '')) {
      badSignatures++;
      throw new HttpError(401, 'bad_signature', 'Signature does not match');
    }
    const id = String(req.body.id);
    const known = alerts.get(`${code}:${id}`);
    if (known) known.repeats++;
    else alerts.set(`${code}:${id}`, { id, department: code, revision: Number(req.body.revision), repeats: 0, body: req.body });
    if (get().slow.includes(code) && !known) await new Promise((r) => setTimeout(r, 6000));
    res.json({ received: true });
  });
  app.get('/ledger', (req, res) => {
    const exam = req.query.examId;
    const list = [...alerts.values()].filter((a) => !exam || (a.body as { examId?: string }).examId === exam);
    res.json({ alerts: list, badSignatures });
  });
});
