import { randomUUID } from 'node:crypto';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { ZodError } from 'zod';
import { HttpError } from './auth.ts';
import { log, runWithTrace } from './trace.ts';

export function createApp(): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    const given = req.headers['x-trace-id'];
    const traceId = typeof given === 'string' && /^[\w-]{1,64}$/.test(given) ? given : randomUUID();
    res.setHeader('x-trace-id', traceId);
    runWithTrace({ traceId, causationId: null }, next);
  });
  app.use(express.json({
    limit: '20mb',
    // Signatures are checked against the exact bytes received.
    verify: (req, _res, buffer) => { (req as Request & { rawBody?: Buffer }).rawBody = buffer; },
  }));
  app.get('/health', (_req, res) => { res.json({ ok: true }); });
  return app;
}

/** Added after all routes. Internal errors are logged in full but never described to the caller. */
export function finishApp(app: Express) {
  app.use((_req, _res, next) => next(new HttpError(404, 'not_found', 'Not found')));
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof HttpError) { res.status(error.status).json({ error: error.code, message: error.message }); return; }
    if (error instanceof ZodError) {
      res.status(400).json({ error: 'invalid_request', issues: error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
      return;
    }
    const status = (error as { status?: number }).status;
    if (status && status < 500) { res.status(status).json({ error: 'invalid_request' }); return; }
    log.error({ err: error }, 'request failed');
    res.status(500).json({ error: 'internal', message: 'Something went wrong' });
  });
  return app;
}

/** Keeps idle connections open longer than nginx does, so nginx never reuses one we are just closing. */
export function listen(app: Express, port: number, ready: () => void) {
  const server = app.listen(port, ready);
  server.keepAliveTimeout = 65_000;
  return server;
}
