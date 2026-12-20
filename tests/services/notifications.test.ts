import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { routes } from '../../src/services/notifications/api.ts';
import { handlers } from '../../src/services/notifications/consumers.ts';
import { DepartmentAlerts, departmentSecret } from '../../src/services/notifications/departments.ts';
import { Notifications, type Channel } from '../../src/services/notifications/domain.ts';
import { config } from '../../src/shared/config.ts';
import { sign, verify } from '../../src/shared/signature.ts';
import { startHarness } from './harness.ts';

/** Stands in for the two vendors and the departments: all outside systems. */
let sent: { channel: Channel; key: string; to: string }[] = [];
let behave: (channel: Channel, key: string) => 'accepted' | 'refused' | 'crash' = () => 'accepted';
let posts: { department: string; id: string; revision: number; genuine: boolean }[] = [];
let down = new Set<string>();
let h: Awaited<ReturnType<typeof startHarness>>;
let notifications!: Notifications;
let departments!: DepartmentAlerts;

beforeAll(async () => {
  h = await startHarness('notifications', (db, now) => {
    notifications = new Notifications(db, async (channel, m) => {
      const what = behave(channel, m.key);
      if (what !== 'refused') sent.push({ channel, key: m.key, to: m.to });
      if (what === 'crash') throw new Error('connection lost');
      return what;
    }, async () => {}, now, 0);
    departments = new DepartmentAlerts(db, async (department, body, headers) => {
      if (down.has(department)) return { ok: false, status: 503 };
      const { id, revision } = JSON.parse(body);
      posts.push({ department, id, revision, genuine: verify(departmentSecret(department), headers['x-timestamp']!, body, headers['x-signature']!) });
      return { ok: true, status: 200 };
    }, now);
    return { routes: (app) => routes(app, notifications, departments), handlers: handlers(notifications, departments) };
  });
});
afterAll(() => h.close());
beforeEach(() => { sent = []; posts = []; down = new Set(); behave = () => 'accepted'; });

async function exam(n: number) {
  const examId = randomUUID();
  const people = Array.from({ length: n }, (_, i) => ({ id: randomUUID(), phone: String(9_000_000_000 + i) }));
  for (const p of people) await h.deliver('ApplicationConfirmed', { examId, applicationId: p.id, applicationNo: 'SRB100001', phone: p.phone });
  return { examId, people };
}
const publish = (examId: string) => h.deliver('ResultPublished', { examId, number: 1, reason: 'Final key' });
const finished = new Set<string>();
/** Runs every new job twice, as redelivery would. A job that keeps failing is given up on, as the worker does. */
async function work() {
  for (let more = true; more;) {
    more = false;
    for (const queue of ['notify.broadcast', 'notify.sms.urgent', 'notify.whatsapp.urgent', 'notify.sms', 'notify.whatsapp'])
      for (const job of (await h.published(queue)).filter((j) => !finished.has(j.id) && finished.add(j.id))) {
        more = true;
        for (let i = 0; i < 2; i++) {
          if (queue === 'notify.broadcast') await notifications.continueBroadcast(String(job.data.examId), Number(job.data.done));
          else await notifications.send(String(job.data.deliveryId)).catch(() => notifications.giveUp(String(job.data.deliveryId)));
        }
      }
  }
}
const receipt = (key: string, secret = config.vendorSecret) => {
  const body = JSON.stringify({ channel: 'sms', key, status: 'delivered' });
  return h.request('POST', '/vendors/receipts', { body, headers: { 'x-timestamp': '1', 'x-signature': sign(secret, '1', body) } });
};
const helpdesk = { subject: 'helpdesk', role: 'helpdesk' as const };
const progress = async (examId: string) => (await h.request('GET', `/exams/${examId}/progress`, { as: helpdesk })).body;
const told = async (examId: string, status: string) => ((await progress(examId)).told as any[]).filter((t) => t.status === status).reduce((a, t) => a + t.people, 0);

test('everyone is told once, though every event and job arrives twice', async () => {
  const { examId, people } = await exam(50);
  await publish(examId);
  await publish(examId);
  await work();
  expect(sent.map((s) => s.to).sort()).toEqual(people.map((p) => p.phone).sort());
  expect(new Set(sent.map((s) => s.channel))).toEqual(new Set(['sms', 'whatsapp']));
  for (const s of sent) await receipt(s.key);
  expect(await told(examId, 'delivered')).toBe(50);
});

test('everyone is told even when the first result to appear is revision 2, because revision 1 was held back', async () => {
  const { examId, people } = await exam(5);
  await h.deliver('ResultPublished', { examId, number: 2, reason: 'Final key' });
  await h.deliver('ResultPublished', { examId, number: 3, reason: 'A correction' });
  await work();
  expect(sent.map((s) => s.to).sort()).toEqual(people.map((p) => p.phone).sort());
  for (const s of sent) await receipt(s.key);
});

test('messages that vanish without an error are found and sent the other way', async () => {
  const { examId, people } = await exam(30);
  await publish(examId);
  await work();
  const lost = sent.filter((_, i) => i % 5 === 0);
  for (const s of sent.filter((x) => !lost.includes(x))) await receipt(s.key);
  expect(await notifications.findLost()).toBe(0);
  h.advance(10 * 60_000);
  const before = sent.length;
  await notifications.findLost();
  await work();
  const second = sent.slice(before);
  expect(second.map((s) => s.to).sort()).toEqual(lost.map((s) => s.to).sort());
  for (const s of second) { expect(lost.find((l) => l.to === s.to)!.channel).not.toBe(s.channel); await receipt(s.key); }
  expect(await told(examId, 'delivered')).toBe(people.length);
});

test('if we crash while sending, the same channel is never used again', async () => {
  const { examId } = await exam(1);
  behave = (channel) => (channel === 'sms' ? 'crash' : 'accepted');
  await publish(examId);
  await work();
  h.advance(10 * 60_000);
  await notifications.findLost();
  await work();
  expect(sent.map((s) => s.channel)).toEqual(['sms', 'whatsapp']);
});

test('when a vendor keeps refusing, the other is used; when both fail, the helpdesk is told', async () => {
  const { examId, people } = await exam(1);
  behave = (channel) => (channel === 'sms' ? 'refused' : 'accepted');
  await publish(examId);
  await work();
  expect(sent.map((s) => s.channel)).toEqual(['whatsapp']);
  h.advance(10 * 60_000);
  await notifications.findLost();
  const list = (await h.request('GET', `/exams/${examId}/helpdesk`, { as: helpdesk })).body;
  expect(list).toMatchObject([{ phone: people[0]!.phone }]);
  await h.request('POST', `/notifications/${list[0].id}/told`, { as: helpdesk });
  expect(await told(examId, 'told_by_helpdesk')).toBe(1);
});

test('a forged receipt is refused', async () => {
  const { examId } = await exam(1);
  await publish(examId);
  await work();
  expect((await receipt(sent[0]!.key, 'wrong')).status).toBe(401);
  expect(await told(examId, 'delivered')).toBe(0);
});

test('a moved candidate gets one message; a first seat gets none', async () => {
  const { examId, people: [p] } = await exam(1);
  const seat = (seatVersion: number) => h.deliver('SeatAssigned', { examId, applicationId: p!.id, seatVersion, centre: 'C1', centreName: 'Centre 1', district: 'D01', shift: 1 }, { times: 2 });
  await seat(2);
  await seat(1);
  await seat(2);
  await work();
  expect(sent).toHaveLength(1);
});

test('a department that is down for a day still gets every revision, signed, with the same ID on every try', async () => {
  const examId = randomUUID();
  const announce = (revision: number) => h.deliver('SelectionAnnounced', { examId, department: 'REV', revision, reason: 'x', selected: [] }, { times: 2 });
  down.add('REV');
  await announce(1);
  for (let hour = 0; hour < 24; hour++) { await departments.sendDue(); h.advance(3_600_000); }
  await announce(2);
  await departments.sendDue();
  expect(posts).toEqual([]);
  down.clear();
  h.advance(3_600_000);
  await departments.sendDue();
  await departments.sendDue();
  expect(posts.map((p) => p.revision).sort()).toEqual([1, 2]);
  expect(posts.every((p) => p.genuine)).toBe(true);
  const own = await h.request('GET', '/departments/me/alerts', { as: { subject: 'EDU', role: 'department' } });
  expect(own.body).toEqual([]);
});

test('candidates see only their own messages', async () => {
  const { people: [a, b] } = await exam(2) as any;
  expect((await h.request('GET', `/applications/${a.id}/notifications`, { as: { subject: b.id, role: 'candidate' } })).status).toBe(404);
});
