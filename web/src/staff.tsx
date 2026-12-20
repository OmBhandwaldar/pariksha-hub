import { useState } from 'react';
import { get, post, session } from './api.ts';
import { Result } from './public.tsx';
import { Action, ExamPicker, Facts, Panel, Table, useLoad } from './ui.tsx';

export function StaffPage() {
  const [examId, setExam] = useState('');
  const { role } = session.get()!;
  const views: Record<string, () => React.ReactNode> = {
    controller: () => <><Controller examId={examId} /><Revisions examId={examId} role="controller" /><Alerts /></>,
    approver: () => <><Revisions examId={examId} role="approver" /><Alerts /></>,
    helpdesk: () => <Helpdesk examId={examId} />,
    reviewer: () => <Reviews examId={examId} />,
    expert: () => <Expert examId={examId} />,
    finance: () => <Finance examId={examId} />,
    department: () => <Department examId={examId} />,
    scanner: () => <Panel title="Scanning"><p>Hubs upload through the API. See docs/openapi.yaml, or use the simulated hub at /sim/hub/batches.</p></Panel>,
  };
  return <><h1>{role[0]!.toUpperCase() + role.slice(1)}</h1><Panel title="Choose an exam"><ExamPicker value={examId} onChange={setExam} /></Panel>{examId && <div key={examId}>{views[role]?.()}</div>}</>;
}

function Controller({ examId }: { examId: string }) {
  const seats = useLoad(`/allocation/exams/${examId}/summary`, 5000);
  const cards = useLoad(`/admitcards/exams/${examId}/progress`, 5000);
  const scoring = useLoad(`/scoring/exams/${examId}/readiness`, 5000);
  const messages = useLoad(`/notifications/exams/${examId}/progress`, 5000);
  const clock = useLoad('/lookup/clock', 5000);
  const [centre, setCentre] = useState('');
  return <>
    <Panel title="System clock"><p>{clock.data && new Date(clock.data.now).toLocaleString('en-IN')} <span className="muted">(demo control: it can only move forward)</span></p><Action label="Move forward 1 hour" run={() => post('/lookup/clock/advance', { byMs: 3_600_000 })} done={clock.reload} /></Panel>
    <Panel title="Seats">{seats.data && <><Facts of={seats.data.candidates} /><Action label="Run allocation" run={() => post(`/allocation/exams/${examId}/runs`, { seed: 1 })} done={seats.reload} />
      <label>Centre code<input value={centre} onChange={(e) => setCentre(e.target.value)} /></label><Action label="Cancel this centre" run={async () => { if (!confirm(`Cancel ${centre} and move everyone in it?`)) return 'Nothing changed'; const r = await post(`/allocation/exams/${examId}/centres/${encodeURIComponent(centre)}/cancel`, { reason: 'Cancelled by the controller' }); return `${r.moved} moved`; }} done={seats.reload} />
      <Table rows={seats.data.rooms} /></>}</Panel>
    <Panel title="Admit cards">{cards.data && <Facts of={cards.data} />}<Action label="Start making cards" run={() => post(`/admitcards/exams/${examId}/start`)} done={cards.reload} /></Panel>
    <Panel title="Scoring">{scoring.data && <Facts of={scoring.data} />}</Panel>
    <Panel title="Messages">{messages.data && <><Table rows={messages.data.told} /><Table rows={messages.data.tries} /></>}</Panel>
  </>;
}

function Revisions({ examId, role }: { examId: string; role: string }) {
  const { data, reload } = useLoad<any[]>(`/results/exams/${examId}/revisions`, 4000);
  const [minutes, setMinutes] = useState('5');
  return <Panel title="Results">
    <p className="muted">The controller proposes a list and a minute. A different person approves exactly that list.</p>
    {role === 'controller' && <label>Publish in how many minutes<input value={minutes} onChange={(e) => setMinutes(e.target.value)} inputMode="numeric" /></label>}
    {data?.length === 0 && <p>No result has been prepared yet.</p>}
    {data?.map((r) => <div key={r.id}><h3>{r.number ? `Revision ${r.number}` : 'Draft'}: {r.status}</h3>
      <Facts of={{ Reason: r.reason, Candidates: r.candidates, 'Key release': r.keyRelease, 'Normalisation version': r.normalisationVersion, 'Publishes at': r.publishAt, 'Proposed by': r.proposedBy, 'Approved by': r.approvedBy, Checksum: r.checksum }} />
      {role === 'controller' && r.status === 'draft' && <Action label="Propose" run={async () => { const { now } = await get('/lookup/clock'); await post(`/results/revisions/${r.id}/propose`, { publishAt: new Date(new Date(now).getTime() + Number(minutes) * 60_000) }); }} done={reload} />}
      {role === 'approver' && r.status === 'proposed' && <Action label="Approve this list" run={() => post(`/results/revisions/${r.id}/approve`, { checksum: r.checksum })} done={reload} />}
    </div>)}
  </Panel>;
}

const SERVICES = ['applications', 'payments', 'allocation', 'admitcards', 'scoring', 'results', 'notifications', 'lookup'];
export function Alerts() {
  const [rows, setRows] = useState<any[] | null>(null);
  const [trace, setTrace] = useState('');
  const load = async () => setRows((await Promise.all(SERVICES.map(async (s) => (await get<any[]>(`/${s}/ops/alerts`).catch(() => [])).map((a) => ({ service: s, ...a }))))).flat().sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)));
  const [path, setPath] = useState<any[] | null>(null);
  const follow = async () => setPath((await Promise.all(SERVICES.map(async (service) => { const t = await get(`/${service}/ops/trace/${trace.trim()}`).catch(() => ({ sent: [], handled: [], audited: [] })); return [...t.sent.map((x: any) => ({ at: x.at, service, what: `sent ${x.name}` })), ...t.handled.map((x: any) => ({ at: x.at, service, what: `handled ${x.name}` })), ...t.audited.map((x: any) => ({ at: x.at, service, what: `${x.actor}: ${x.name}` }))]; }))).flat().sort((a, b) => (a.at < b.at ? -1 : 1)));
  return <><Panel title="Staff alerts"><Action label="Load alerts" run={load} />{rows && <Table rows={rows} columns={['createdAt', 'service', 'kind', 'summary', 'traceId']} />}</Panel>
    <Panel title="Follow one request everywhere"><label>Trace ID<input value={trace} onChange={(e) => setTrace(e.target.value)} /></label><Action label="Show its path" run={follow} />{path && <Table rows={path} />}</Panel></>;
}

function Helpdesk({ examId }: { examId: string }) {
  const [number, setNumber] = useState('');
  const [found, setFound] = useState<any>(null);
  const list = useLoad<any[]>(`/notifications/exams/${examId}/helpdesk`, 5000);
  const search = async () => {
    const n = Number(number.replace(/\D/g, ''));
    const [a] = await get<any[]>(`/applications/exams/${examId}/applications?after=${n - 1}&limit=1`);
    if (a?.number !== n) throw new Error('No such application in this exam');
    const part = (p: Promise<any>) => p.catch((e) => ({ problem: e.message }));
    const [person, fee, seat, card, messages, result] = await Promise.all([part(get(`/applications/applications/${a.id}`)), part(get(`/payments/fees/exam_fee/${a.id}`)), part(get(`/allocation/applications/${a.id}/seat`)), part(get(`/lookup/cards/${a.id}`)), get(`/notifications/applications/${a.id}/notifications`).catch(() => []), part(post('/lookup/results/lookup', { examId, applicationNo: `SRB${n}`, dob: a.dob }))]);
    setFound({ person, fee, seat, card, messages, result });
  };
  return <>
    <Panel title="Find a candidate"><label>Application number<input value={number} onChange={(e) => setNumber(e.target.value)} placeholder="SRB100001" /></label><Action label="Find" run={search} /></Panel>
    {found && <><Panel title="Where things are"><Facts of={{ Name: found.person.name, Application: found.person.status ?? found.person.problem, Fee: found.fee.status ?? found.fee.problem, Centre: found.seat.centre ?? found.seat.problem, Shift: found.seat.shift, 'Admit card': found.card.status ?? found.card.problem, Result: found.result.status ?? found.result.problem }} /><Table rows={found.messages} /></Panel>{found.result.status === 'published' && <Result r={found.result} />}</>}
    <Panel title="Call these people: no message reached them"><Table rows={list.data} empty="Everyone was reached." /></Panel>
  </>;
}

function Reviews({ examId }: { examId: string }) {
  const { data, reload } = useLoad<any[]>(`/scoring/exams/${examId}/reviews`);
  const [form, setForm] = useState({ applicationNo: '', shift: '1', answers: '' });
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: e.target.value });
  return <Panel title="Sheets that need a person">{data?.length === 0 && <p>The queue is empty.</p>}{data?.slice(0, 5).map((r) => <div key={r.id}><h3>{r.serial}: {r.reason}</h3><p><a href={r.imageUrl} target="_blank" rel="noreferrer">Open the image</a></p>
    {r.reason === 'different_image' ? <Action label="Use the new image" run={() => post(`/scoring/reviews/${r.id}/resolve`, { action: 'use_new' })} done={reload} /> : <>
      <label>Application number<input value={form.applicationNo} onChange={set('applicationNo')} /></label><label>Shift<input value={form.shift} onChange={set('shift')} /></label>
      <label>150 answers (A to D, . for blank, * for two marks)<input value={form.answers} onChange={set('answers')} /></label>
      <Action label="Save what I read" run={() => post(`/scoring/reviews/${r.id}/resolve`, { action: 'read', applicationNo: form.applicationNo, shift: Number(form.shift), answers: form.answers })} done={reload} /></>}
    <Action label="Reject" run={() => post(`/scoring/reviews/${r.id}/resolve`, { action: 'reject' })} done={reload} /></div>)}</Panel>;
}

function Expert({ examId }: { examId: string }) {
  const { data, reload } = useLoad<any[]>(`/scoring/exams/${examId}/objections`);
  const releases = useLoad<any[]>(`/scoring/exams/${examId}/releases`);
  const decide = (o: any, outcome: string) => () => post(`/scoring/exams/${examId}/objections/decide`, { shift: o.shift, question: o.question, outcome, reason: `Objection ${outcome} by the expert panel` });
  return <><Panel title="Answer key releases"><Table rows={releases.data} /></Panel><Panel title="Objections"><div className="scroll"><table><tbody>{data?.map((o) => <tr key={`${o.shift}-${o.question}`}><td>Shift {o.shift}, question {o.question}</td><td>{o.filed} filed, {o.paid} paid, {o.refunded} refunded</td><td>{o.decision ?? <><Action label="Uphold" run={decide(o, 'upheld')} done={reload} /><Action label="Reject" run={decide(o, 'rejected')} done={reload} /></>}</td></tr>)}</tbody></table></div></Panel></>;
}

function Finance({ examId }: { examId: string }) {
  const { data } = useLoad(`/payments/finance/exams/${examId}`, 5000);
  const odd = useLoad<any[]>('/payments/finance/disagreements');
  return <><Panel title="Fees"><Table rows={data?.fees ?? null} /></Panel><Panel title="Refunds"><Table rows={data?.refunds ?? null} /></Panel><Panel title="The gateway gave two different answers"><Table rows={odd.data} columns={['id', 'status', 'disagreement', 'paidAt']} /></Panel></>;
}

function Department({ examId }: { examId: string }) {
  const { data } = useLoad(`/results/departments/me/exams/${examId}/selected`);
  const alerts = useLoad<any[]>('/notifications/departments/me/alerts');
  return <><Panel title="Selected for your posts"><p>{data?.revision ? `Revision ${data.revision}: ${data.reason}` : 'Nothing has been published yet.'}</p><Table rows={data?.selected ?? null} /></Panel>
    <Panel title="Every alert sent to you"><Table rows={alerts.data?.map((a) => ({ revision: a.revision, reason: a.reason, selected: a.selected?.length, added: a.added?.length, removed: a.removed?.length, changed: a.changed?.length })) ?? null} /></Panel></>;
}
