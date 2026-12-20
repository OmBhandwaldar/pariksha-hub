import { createHash } from 'node:crypto';
import { z } from 'zod';
import { HttpError } from '../shared/auth.ts';
import { config } from '../shared/config.ts';
import { demoAnswers } from '../shared/demo-key.ts';
import { drawSheet } from '../shared/sheet-image.ts';
import { tracedFetch } from '../shared/trace.ts';
import { startSimulator } from './common.ts';

/** A district scanning hub: draws answer sheets and uploads them in a batch, over a network that can break. */
const faults = z.object({
  /** The connection drops after this many sheets. Send the same batch again to resume. */
  breakAfterSheets: z.number().int().positive().nullable().default(null),
  /** Share of uploads cut short the first time. They are sent again, as a real client would. */
  truncateRate: z.number().min(0).max(1).default(0),
});
const problem = z.enum(['faint', 'corrupt', 'unknown_roll']);
const batch = z.object({
  examId: z.uuid(), hub: z.string(), name: z.string(), seed: z.number().int(),
  sheets: z.array(z.object({ roll: z.number().int(), shift: z.number().int(), serial: z.string().optional(), answers: z.string().length(150).optional(), problem: problem.optional() })).min(1).max(20_000),
});

async function api(method: string, path: string, body: unknown, token?: string) {
  const response = await tracedFetch(config.internalUrl + path, {
    method, timeoutMs: 30_000, body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
  if (!response.ok) throw Object.assign(new Error(`${path} answered ${response.status}`), { status: response.status });
  return response.json() as Promise<any>;
}

function makeImage(sheet: z.infer<typeof batch>['sheets'][number], seed: number) {
  const image = drawSheet({ roll: sheet.problem === 'unknown_roll' ? 999_999_999 : sheet.roll, shift: sheet.shift, answers: sheet.answers ?? demoAnswers(seed, sheet.shift, sheet.roll) }, { faint: sheet.problem === 'faint' });
  return sheet.problem === 'corrupt' ? image.slice(0, 300) : image;
}

await startSimulator('hub', faults, (app, get) => {
  app.post('/batches', async (req, res) => {
    const b = batch.parse(req.body);
    const { breakAfterSheets, truncateRate } = get();
    const { token } = await api('POST', '/api/applications/login', { username: 'scanner', password: process.env.DEMO_PASSWORD ?? 'demo1234' });
    const images = new Map(b.sheets.map((s) => [s.serial ?? `A${s.roll}`, makeImage(s, b.seed)]));
    const list = [...images].map(([serial, image]) => ({ serial, sha256: createHash('sha256').update(image).digest('hex') }));
    const started = await api('POST', `/api/scoring/exams/${b.examId}/batches`, { hub: b.hub, name: b.name, sheets: list }, token);

    let sent = 0;
    let cut = 0;
    const toSend: string[] = started.missing.slice(0, breakAfterSheets ?? undefined);
    const send = (serial: string, image: Uint8Array) => api('PUT', `/api/scoring/batches/${started.batchId}/sheets/${serial}`, { imageBase64: Buffer.from(image).toString('base64') }, token);
    await Promise.all(Array.from({ length: 12 }, async () => {
      for (let serial = toSend.shift(); serial; serial = toSend.shift()) {
        const image = images.get(serial)!;
        if (createHash('md5').update(serial).digest()[0]! / 256 < truncateRate) {
          await send(serial, image.slice(0, image.length / 2)).catch((e) => { if (e.status !== 422) throw e; });
          cut++;
        }
        await send(serial, image);
        sent++;
      }
    })).catch((error) => { throw new HttpError(502, 'upload_failed', String(error)); });
    res.json({ batchId: started.batchId, alreadyThere: list.length - started.missing.length, sent, cutShort: cut, stillMissing: started.missing.length - sent });
  });
});
