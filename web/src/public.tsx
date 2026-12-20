import { useState, type FormEvent } from 'react';
import { post } from './api.ts';
import { ExamPicker, Facts, Panel, Table, useLoad } from './ui.tsx';

const fields = (e: FormEvent<HTMLFormElement>) => { e.preventDefault(); return Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>; };

export function ResultPage() {
  const [examId, setExam] = useState('');
  const [answer, setAnswer] = useState<any>(null);
  const [error, setError] = useState('');
  const look = (e: FormEvent<HTMLFormElement>) => {
    const f = fields(e);
    setAnswer(null); setError('');
    post('/lookup/results/lookup', { examId, applicationNo: f.applicationNo!.trim(), dob: f.dob }).then(setAnswer, (x) => setError(x.message));
  };
  return <>
    <Panel title="See your result">
      <form onSubmit={look}>
        <ExamPicker value={examId} onChange={setExam} />
        <label>Application number<input name="applicationNo" required placeholder="SRB100001" /></label>
        <label>Date of birth<input name="dob" type="date" required /></label>
        <button>Show result</button>
      </form>
      <p role="status" className="error">{error}</p>
      {answer?.status === 'not_published' && <p>The result has not been published yet.</p>}
      {answer?.status === 'no_result' && <p>{answer.message}</p>}
    </Panel>
    {answer?.status === 'published' && <Result r={answer} />}
  </>;
}

export function Result({ r }: { r: any }) {
  return <>
    <Panel title={`Result for ${r.applicationNo}`}>
      <p className="big">{r.marks} marks, rank {r.rank} of {r.candidates}</p>
      <p>{r.post ? <>Selected for <strong>{r.postTitle}</strong> ({r.department}). <a href={`/verify-selection/${r.selectionCode}`}>Check this selection</a></> : 'Not selected for a post.'}</p>
      <Facts of={{ 'Marks on the paper': r.rawMarks, Shift: r.shift, Correct: r.correct, Wrong: r.wrong, Blank: r.blank, 'Dropped questions': r.dropped, 'Answer key release': r.madeFrom.keyRelease, 'Normalisation version': r.madeFrom.normalisationVersion }} />
    </Panel>
    {r.provisionalRawMarks !== null && <Panel title="Why your marks changed">
      <p>Provisional key: {r.provisionalRawMarks}. Final key: {r.rawMarks}. (Marks on the paper, before normalisation.)</p>
      <Table rows={r.changes} columns={['question', 'answer', 'before', 'after', 'reason']} empty="The final key did not change your marks." />
    </Panel>}
    <Panel title="Every published version"><Table rows={r.history} columns={['revision', 'publishedAt', 'reason', 'marks', 'rank', 'post']} /></Panel>
  </>;
}

export function VerifyPage({ kind, code }: { kind: 'card' | 'selection'; code: string }) {
  const { data, error } = useLoad(kind === 'card' ? `/lookup/verify/${encodeURIComponent(code)}` : `/lookup/verify-selection/${encodeURIComponent(code)}`);
  const words: Record<string, string> = { valid: 'This selection is valid.', withdrawn: 'This selection has been withdrawn or replaced.', not_genuine: 'This is not genuine.' };
  return <Panel title={kind === 'card' ? 'Admit card check' : 'Selection check'}>
    {data ? <p className={`big ${data.status === 'valid' ? 'ok' : 'error'}`}>{data.message ?? words[data.status]}</p> : <p>{error || 'Checking…'}</p>}
    <p className="muted">For privacy, this page never shows who it belongs to.</p>
  </Panel>;
}
