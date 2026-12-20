import { get, kill, start, waitFor } from './client.ts';
import type { Scenario } from './types.ts';

export default {
  id: '0',
  title: 'Smoke: everything answers, and one killed service does not take down the others',
  async run({ step, check }) {
    step('kill Applications');
    await kill('applications');
    const down = await get('/api/applications/health').then(() => false, () => true);
    check('Applications is down', down);
    check('Lookup still answers', (await get('/api/lookup/health')).ok);
    step('start it again');
    await start('applications');
    await waitFor('Applications to return', async () => (await get('/api/applications/health')).ok);
    return { examIds: [] };
  },
} satisfies Scenario;
