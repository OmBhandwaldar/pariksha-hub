import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { get } from './api.ts';

/** Loads something now and, if asked, again every few seconds. */
export function useLoad<T = any>(path: string | null, everyMs = 0) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  const reload = useCallback(() => {
    if (path) get<T>(path).then((d) => { setData(d); setError(''); }, (e) => setError(e.message));
  }, [path]);
  useEffect(() => {
    setData(null);
    reload();
    if (!everyMs) return;
    const timer = setInterval(reload, everyMs);
    return () => clearInterval(timer);
  }, [reload, everyMs]);
  return { data, error, reload };
}

/** A button that runs once at a time and shows what happened. */
export function Action({ label, run, done }: { label: string; run: () => Promise<unknown>; done?: () => void }) {
  const [state, setState] = useState({ busy: false, text: '', bad: false });
  const click = async () => {
    setState({ busy: true, text: '', bad: false });
    try { const r = await run(); setState({ busy: false, text: typeof r === 'string' ? r : 'Done', bad: false }); done?.(); } catch (e) { setState({ busy: false, text: (e as Error).message, bad: true }); }
  };
  return <span><button type="button" disabled={state.busy} onClick={click}>{label}</button> <span role="status" className={state.bad ? 'error' : 'ok'}>{state.text}</span></span>;
}

export const show = (v: unknown): ReactNode => (v === null || v === undefined || v === '' ? '-' : typeof v === 'object' ? JSON.stringify(v) : /^\d{4}-\d\d-\d\dT/.test(String(v)) ? new Date(String(v)).toLocaleString('en-IN') : String(v));

export function Table({ rows, columns, empty = 'Nothing here.' }: { rows: any[] | null; columns?: string[]; empty?: string }) {
  if (!rows) return <p className="muted">Loading…</p>;
  if (rows.length === 0) return <p className="muted">{empty}</p>;
  const names = columns ?? Object.keys(rows[0]);
  return <div className="scroll"><table><thead><tr>{names.map((c) => <th key={c}>{c}</th>)}</tr></thead>
    <tbody>{rows.slice(0, 100).map((r, i) => <tr key={r.id ?? i}>{names.map((c) => <td key={c}>{show(r[c])}</td>)}</tr>)}</tbody></table>{rows.length > 100 && <p className="muted">First 100 of {rows.length}.</p>}</div>;
}
export const Facts = ({ of }: { of: Record<string, unknown> }) => <dl>{Object.entries(of).map(([k, v]) => [<dt key={`${k}t`}>{k}</dt>, <dd key={k}>{show(v)}</dd>])}</dl>;
export const Panel = ({ title, children }: { title: string; children: ReactNode }) => <section><h2>{title}</h2>{children}</section>;

export function ExamPicker({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  const { data } = useLoad<any[]>('/applications/exams');
  useEffect(() => { if (!value && data?.length) onChange(data[0].id); }, [data, value, onChange]);
  return <label>Exam<select value={value} onChange={(e) => onChange(e.target.value)}>{data?.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></label>;
}
