import { kill, start, waitFor } from './client.ts';
import { draftRevision, everyoneTold, makeKey, markAttendance, messageProgress, publish, releaseKey, scoringComplete, seatedExam, uploadSheets, vendorLedgers } from './helpers.ts';
import type { Scenario } from './types.ts';

export default {
  id: '13',
  title: 'The SMS vendor is slow and silently loses messages: everyone is still told, nobody twice',
  async run({ seed, scale, random, step, check }) {
    const count = Math.round(3000 * scale);
    const { examId, people } = await seatedExam('Scenario 13', count, { seed, random });
    // Most are absent, which keeps the scan short. Everyone who applied is still told.
    const sat = people.slice(0, 90);
    await markAttendance(examId, sat);
    await markAttendance(examId, people.slice(90), false);
    await uploadSheets(examId, sat, seed);
    await releaseKey(examId, 'final', makeKey(seed));
    await scoringComplete(examId, 1);
    const before = await vendorLedgers();
    step(`publish, then kill the SMS worker while it is sending to its share of ${count}`);
    await publish(await draftRevision(examId));
    const sent = async (channel: string) => ((await messageProgress(examId)).tries as any[]).filter((t) => t.kind === 'result' && t.channel === channel && t.status !== 'queued').reduce((n, t) => n + t.messages, 0);
    await waitFor('some SMS to go', async () => (await sent('sms')) > 50, 60_000, 50);
    await kill('sms-worker');
    try {
      const shared = await waitFor('WhatsApp to finish its share', async () => {
        const p = await messageProgress(examId);
        const queued = (channel: string) => p.tries.find((t: any) => t.kind === 'result' && t.channel === channel && t.status === 'queued')?.messages ?? 0;
        return p.broadcast?.done === count && queued('whatsapp') === 0 && { smsWaiting: queued('sms'), whatsapp: await sent('whatsapp') };
      });
      check(`WhatsApp finished its ${shared.whatsapp} messages while ${shared.smsWaiting} SMS waited for their worker`, shared.smsWaiting > 0, shared);
    } finally { await start('sms-worker'); }
    const progress = await everyoneTold(examId, 'result', count);
    const after = await vendorLedgers();
    const tries: any[] = progress.tries.filter((t: any) => t.kind === 'result');
    const of = (channel: string, status: string) => tries.find((t) => t.channel === channel && t.status === status)?.messages ?? 0;
    const lost = after.sms.messages.slice(before.sms.messages.length).filter((m: any) => !m.delivered).length;
    check(`the vendor silently lost ${lost} SMS; all were noticed by the missing receipt`, lost > 0 && of('sms', 'no_receipt') >= lost, tries);
    check('every one of them was then reached on WhatsApp', of('whatsapp', 'delivered') >= of('sms', 'no_receipt'), tries);
    const told = progress.told.filter((t: any) => t.kind === 'result');
    check(`all ${count} were told`, told.length === 1 && told[0].status === 'delivered' && told[0].people === count, told);
    for (const channel of ['sms', 'whatsapp'] as const) check(`no ${channel} message was sent twice, and the vendor's limit was never hit`, after[channel].requests === after[channel].messages.length && after[channel].rejected === before[channel].rejected, { requests: after[channel].requests, rejected: after[channel].rejected });
    return { examIds: [examId] };
  },
} satisfies Scenario;
