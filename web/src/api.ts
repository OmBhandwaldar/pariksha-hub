export type Session = { token: string; role: string; applicationId?: string };
export const session = {
  get: (): Session | null => JSON.parse(sessionStorage.getItem('session') ?? 'null'),
  set: (s: Session | null) => { if (s) sessionStorage.setItem('session', JSON.stringify(s)); else sessionStorage.removeItem('session'); },
};

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const token = session.get()?.token;
  const response = await fetch(`/api${path}`, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
  const answer = await response.json().catch(() => ({ message: 'This part of the system is not answering. Please try again shortly.' }));
  if (!response.ok) throw new Error(answer.message ?? answer.issues?.map((i: any) => `${i.path}: ${i.message}`).join('; ') ?? 'Something went wrong');
  return answer;
}
export const get = <T = any>(path: string) => api<T>('GET', path);
export const post = <T = any>(path: string, body: unknown = {}) => api<T>('POST', path, body);
