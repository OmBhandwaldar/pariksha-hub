import type { Express } from 'express';
import { z } from 'zod';
import { allow, HttpError } from '../../shared/auth.ts';
import type { Context } from '../../shared/service.ts';

export function routes(app: Express, { clock }: Context) {
  /**
   * System time. It lives on Lookup because Lookup is the service that must stay up,
   * and the publication minute is decided here.
   */
  app.get('/clock', (_req, res) => { res.json({ now: clock.now().toISOString() }); });
  app.post('/clock/advance', allow('controller'), async (req, res) => {
    const body = z.union([z.object({ to: z.iso.datetime() }), z.object({ byMs: z.number().int().positive() })]).parse(req.body);
    const target = 'to' in body ? new Date(body.to) : new Date(clock.now().getTime() + body.byMs);
    try { res.json({ now: (await clock.advanceTo(target)).toISOString() }); } catch (error) {
      if (error instanceof RangeError) throw new HttpError(409, 'clock_backwards', 'The clock cannot move backwards');
      throw error;
    }
  });
}
