import { useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { post, session } from './api.ts';
import { ApplyPage, CandidatePage } from './candidate.tsx';
import { ResultPage, VerifyPage } from './public.tsx';
import { StaffPage } from './staff.tsx';
import { Panel } from './ui.tsx';
import './style.css';

function LoginPage({ onLogin }: { onLogin: () => void }) {
  const [error, setError] = useState('');
  const login = (path: string, role?: string) => async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(e.currentTarget));
    try { const s = await post(path, body); session.set({ token: s.token, role: role ?? s.role, applicationId: s.applicationId }); onLogin(); } catch (x) { setError((x as Error).message); }
  };
  return <><p role="alert" className="error">{error}</p>
    <Panel title="Candidate login"><form onSubmit={login('/applications/candidate-login', 'candidate')}><label>Application number<input name="applicationNo" required placeholder="SRB100001" /></label><label>Date of birth<input name="dob" type="date" required /></label><button>Log in</button></form></Panel>
    <Panel title="Staff and department login"><form onSubmit={login('/applications/login')}><label>Username<input name="username" required autoComplete="username" /></label><label>Password<input name="password" type="password" required autoComplete="current-password" /></label><button>Log in</button></form></Panel></>;
}

function App() {
  const [path, setPath] = useState(location.pathname);
  const go = (to: string) => { history.pushState(null, '', to); setPath(to); };
  window.onpopstate = () => setPath(location.pathname);
  const link = (to: string, text: string) => <a href={to} onClick={(e) => { e.preventDefault(); go(to); }}>{text}</a>;
  const who = session.get();
  const [, first, code] = path.split('/');
  const page = first === 'verify' && code ? <VerifyPage kind="card" code={code} />
    : first === 'verify-selection' && code ? <VerifyPage kind="selection" code={code} />
    : first === 'result' ? <ResultPage />
    : first === 'apply' ? <ApplyPage onLogin={() => go('/me')} />
    : who && first === 'me' ? (who.role === 'candidate' ? <CandidatePage /> : <StaffPage />)
    : <LoginPage onLogin={() => go('/me')} />;
  return <><header><strong>ParikshaHub</strong>{link('/result', 'Results')}{link('/apply', 'Apply')}{link(who ? '/me' : '/', who ? `My page (${who.role})` : 'Log in')}{who && <a href="/" onClick={() => session.set(null)}>Log out</a>}</header><main>{page}</main></>;
}
createRoot(document.getElementById('root')!).render(<App />);
