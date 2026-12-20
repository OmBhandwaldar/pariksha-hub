import { useEffect, useState, type FormEvent } from 'react';
import { api, get, post, session } from './api.ts';
import { Action, ExamPicker, Facts, Panel, Table, useLoad } from './ui.tsx';

export function ApplyPage({ onLogin }: { onLogin: () => void }) {
  const [examId, setExam] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState<any>(null);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    try {
      const a = await post(`/applications/exams/${examId}/applications`, {
        name: f.name, dob: f.dob, phone: f.phone, idNumber: f.idNumber, waiver: f.waiver, need: f.need,
        districts: [f.d1, f.d2, f.d3], posts: f.posts!.split(',').map((p) => p.trim()).filter(Boolean),
      });
      session.set({ token: a.token, role: 'candidate', applicationId: a.id });
      setDone(a);
    } catch (x) { setError((x as Error).message); }
  };
  if (done) return <Panel title="Application received"><p className="big">Your application number is {done.applicationNo}</p><p>Keep it safe. You need it with your date of birth to log in.</p><button onClick={onLogin}>Continue</button></Panel>;
  const district = (name: string, label: string, first: number) => <label>{label}<select name={name} defaultValue={`D0${first}`}>{Array.from({ length: 30 }, (_, i) => `D${String(i + 1).padStart(2, '0')}`).map((d) => <option key={d}>{d}</option>)}</select></label>;
  return <Panel title="Apply"><form onSubmit={submit}>
    <ExamPicker value={examId} onChange={setExam} />
    <label>Full name<input name="name" required minLength={2} /></label>
    <label>Date of birth<input name="dob" type="date" required /></label>
    <label>Mobile number<input name="phone" required pattern="\d{10}" placeholder="10 digits" /></label>
    <label>ID number (use a made-up one)<input name="idNumber" required minLength={6} /></label>
    <label>Fee waiver<select name="waiver"><option value="none">None, I will pay ₹500</option><option value="disability">Disability</option><option value="economic">Economic</option><option value="ex_service">Ex-service</option></select></label>
    <label>Seating need<select name="need"><option value="none">None</option><option value="ground_floor">Ground floor</option><option value="scribe">Scribe</option></select></label>
    {district('d1', 'First district choice', 1)}{district('d2', 'Second district choice', 2)}{district('d3', 'Third district choice', 3)}
    <label>Posts, best first<input name="posts" defaultValue="P1, P2, P3" required /></label>
    <button>Apply</button> <span role="alert" className="error">{error}</span>
  </form></Panel>;
}

const toBase64 = (file: File) => new Promise<string>((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result).split(',')[1]!); r.onerror = () => reject(r.error); r.readAsDataURL(file); });
const CARD: Record<string, string> = {
  no_seat_yet: 'You do not have an exam centre yet.', waiting: 'You have a seat. Your admit card has not been started yet.', being_made: 'Your admit card is being made now.',
  ready: 'Your admit card is ready.', ready_update_coming: 'Your card is ready. A new one with your latest photo is being made.',
};

export function CandidatePage() {
  const id = session.get()!.applicationId!;
  const application = useLoad(`/applications/applications/${id}`);
  const fee = useLoad(`/payments/fees/exam_fee/${id}`, 3000);
  const seat = useLoad(`/allocation/applications/${id}/seat`, 5000);
  const card = useLoad(`/lookup/cards/${id}`, 3000);
  const messages = useLoad<any[]>(`/notifications/applications/${id}/notifications`, 5000);
  const a = application.data;
  // Payments records the money first and tells Applications through an event, so look again until it arrives.
  const { reload } = application;
  const confirming = a?.status === 'payment_pending' && fee.data?.status !== 'due';
  useEffect(() => {
    if (!confirming) return;
    const timer = setInterval(reload, 3000);
    return () => clearInterval(timer);
  }, [confirming, reload]);
  const photo = async () => {
    const file = (document.getElementById('photo') as HTMLInputElement).files?.[0];
    if (!file) throw new Error('Choose a photo first');
    await api('PUT', `/applications/applications/${id}/photo`, { imageBase64: await toBase64(file) });
  };
  return <>
    <Panel title="Your application">{a ? <Facts of={{ Number: a.applicationNo, Name: a.name, Status: a.status, 'Seating need': a.need, Districts: a.districts.join(', '), Posts: a.posts.join(', ') }} /> : <p>{application.error || 'Loading…'}</p>}
      {a?.photoUrl && <p><img src={a.photoUrl} alt="Your photo" height="120" /></p>}
      <label>New photo (PNG or JPEG)<input id="photo" type="file" accept="image/png,image/jpeg" /></label><Action label="Upload photo" run={photo} done={application.reload} />
    </Panel>
    <Panel title="Exam fee">{fee.data ? <><p>₹{fee.data.amountPaise / 100}: <strong>{fee.data.status}</strong>{fee.data.status === 'checking' && '. We are checking with the payment gateway. Do not pay again.'}</p>
      {fee.data.status === 'due' && <Action label="Pay" run={async () => `Payment ${(await post(`/payments/fees/exam_fee/${id}/pay`)).status}`} done={() => { fee.reload(); application.reload(); }} />}</> : <p>{fee.error}</p>}</Panel>
    <Panel title="Exam centre and admit card">{seat.data && <Facts of={{ Centre: seat.data.centre, Shift: seat.data.shift }} />}
      <p>{card.data ? CARD[card.data.status] : 'Your admit card will appear here after your seat is allotted.'}</p>
      {card.data?.status.startsWith('ready') && <Action label="Download admit card" run={async () => { window.open((await get(`/lookup/cards/${id}/download`)).url, '_blank', 'noopener'); }} />}</Panel>
    {a && <Objections examId={a.examId} />}
    <Panel title="Messages sent to you"><Table rows={messages.data} columns={['createdAt', 'text', 'status']} /></Panel>
  </>;
}

function Objections({ examId }: { examId: string }) {
  const mine = useLoad<any[]>(`/scoring/exams/${examId}/my-objections`, 4000);
  const [question, setQuestion] = useState('');
  const [claim, setClaim] = useState('');
  return <Panel title="Answer key objections">
    <p className="muted">₹100 for each question, returned if the objection is upheld.</p>
    <label>Question number<input value={question} onChange={(e) => setQuestion(e.target.value)} inputMode="numeric" /></label>
    <label>What is wrong with the key?<input value={claim} onChange={(e) => setClaim(e.target.value)} /></label>
    <Action label="File objection" run={() => post(`/scoring/exams/${examId}/objections`, { question: Number(question), claim })} done={mine.reload} />
    <div className="scroll"><table><tbody>{mine.data?.map((o) => <tr key={o.id}><td>Question {o.question}</td><td>{o.payment}</td><td>{o.decision ?? 'not decided'}{o.refunded && ', refunded'}</td><td>{o.payment === 'awaiting' && <Action label="Pay ₹100" run={async () => `Payment ${(await post(`/payments/fees/objection/${o.id}/pay`)).status}`} done={mine.reload} />}</td></tr>)}</tbody></table></div>
  </Panel>;
}
