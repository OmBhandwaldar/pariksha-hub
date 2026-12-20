import { z } from 'zod';
import { allow, userOf } from '../../shared/auth.ts';
import { subscribe } from '../../shared/inbox.ts';
import { startService } from '../../shared/service.ts';
import { build } from './build.ts';
import { handlers } from './consumers.ts';

const id = z.uuid();
await startService('admitcards', {
  routes: (app, ctx) => {
    const cards = build(ctx);
    app.post('/exams/:examId/start', allow('controller'), async (req, res) => { res.status(202).json(await cards.startExam(id.parse(req.params.examId), userOf(req).subject)); });
    app.get('/exams/:examId/progress', allow('controller', 'helpdesk'), async (req, res) => { res.json(await cards.progress(id.parse(req.params.examId))); });
  },
  consumers: (ctx) => {
    const table = handlers(build(ctx));
    return subscribe(ctx.db, ctx.broker, { queue: 'admitcards.events', events: Object.keys(table), handlers: table, prefetch: 20 });
  },
});
