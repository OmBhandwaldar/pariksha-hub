import { hostname } from 'node:os';
import Docker from 'dockerode';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

/** The runner uses only the public address, as a reviewer would. The Docker socket is used only to kill and restart. */
const BASE = process.env.BASE_URL ?? 'http://localhost:8080';
const tokens = new Map<string, string>();
export { sleep };

export class ApiError extends Error {
  status: number; body: any;
  constructor(status: number, body: any, where: string) { super(`${where} -> ${status} ${JSON.stringify(body).slice(0, 300)}`); this.status = status; this.body = body; }
}
type Options = { as?: string; token?: string; headers?: Record<string, string> };

/** While parts are being killed on purpose, the runner keeps asking, as a person reloading a page would. */
let patienceMs = 0;
export const setPatience = (ms: number) => { patienceMs = ms; };

export async function call(method: string, path: string, body?: unknown, o: Options = {}): Promise<any> {
  const end = Date.now() + patienceMs;
  for (let attempt = 0; ; attempt++) {
    try { return await callOnce(method, path, body, o); } catch (error) {
      // Asked again after a lost answer, "already done" means the first try worked.
      if (attempt > 0 && error instanceof ApiError && error.status === 409) return error.body;
      if ((error instanceof ApiError && error.status < 500) || Date.now() > end) throw error;
      await sleep(300);
    }
  }
}
async function callOnce(method: string, path: string, body?: unknown, o: Options = {}): Promise<any> {
  const token = o.token ?? (o.as ? await login(o.as) : undefined);
  const response = await fetch(BASE + path, {
    method,
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(token ? { authorization: `Bearer ${token}` } : {}), ...o.headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await response.text();
  let parsed: any = text;
  try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  if (!response.ok) throw new ApiError(response.status, parsed, `${method} ${path}`);
  return parsed;
}
export const get = (path: string, o?: Options) => call('GET', path, undefined, o);
export const post = (path: string, body: unknown = {}, o?: Options) => call('POST', path, body, o);

async function login(username: string) {
  let token = tokens.get(username);
  if (!token) {
    token = (await call('POST', '/api/applications/login', { username, password: process.env.DEMO_PASSWORD ?? 'demo1234' })).token as string;
    tokens.set(username, token);
  }
  return token;
}

export const SIMULATORS = ['gateway', 'sms', 'whatsapp', 'hub', 'department'] as const;
export const setFaults = (sim: string, faults: object) => call('PUT', `/sim/${sim}/faults`, faults);
export const resetFaults = () => Promise.all(SIMULATORS.map((s) => setFaults(s, {})));
export const now = async () => new Date((await get('/api/lookup/clock')).now);
/** Every service picks up the new time within 200 ms, so wait a little longer than that. */
export async function advanceClock(byMs: number) {
  await post('/api/lookup/clock/advance', { byMs: Math.ceil(byMs) }, { as: 'controller' });
  await sleep(400);
}

export async function waitFor<T>(what: string, check: () => Promise<T | false | null | undefined>, timeoutMs = 60_000, everyMs = 200): Promise<T> {
  const end = Date.now() + timeoutMs;
  let last = '';
  for (;;) {
    try { const value = await check(); if (value) return value; } catch (error) { last = String(error); }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}${last ? ` (${last})` : ''}`);
    await sleep(everyMs);
  }
}

/** Runs a task for every item, a fixed number at a time. */
export async function each<T, R>(items: T[], atOnce: number, task: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(atOnce, items.length) }, async () => { while (next < items.length) { const i = next++; results[i] = await task(items[i]!, i); } }));
  return results;
}

/** Opens a signed link. Links are signed for the address a browser uses, so inside Docker we connect to storage but keep that Host. */
export function download(url: string): Promise<{ status: number; body: Buffer }> {
  const { pathname, search, host } = new URL(url);
  const at = new URL(process.env.S3_ENDPOINT ?? 'http://localhost:8333');
  return new Promise((resolve, reject) => {
    http.get({ hostname: at.hostname, port: at.port, path: pathname + search, headers: { host } }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (d) => parts.push(d)).on('end', () => resolve({ status: res.statusCode!, body: Buffer.concat(parts) }));
    }).on('error', reject);
  });
}

const docker = new Docker();
let project = '';
/** Only ever touches containers of the Compose project this runner belongs to, whatever it is called. */
async function ownProject() {
  project ||= await docker.getContainer(hostname()).inspect().then((c) => c.Config.Labels['com.docker.compose.project'] ?? '', () => '') || 'pariksha';
  return project;
}
async function containers(service: string) {
  const list = await docker.listContainers({ all: true, filters: { label: [`com.docker.compose.project=${await ownProject()}`, `com.docker.compose.service=${service}`] } });
  if (list.length === 0) throw new Error(`no container for ${service}`);
  return list.map((c) => docker.getContainer(c.Id));
}
/** SIGKILL: no chance to clean up. All copies die at the same moment. */
export async function kill(service: string, copies = Infinity) {
  await Promise.all((await containers(service)).slice(0, copies).map((c) => c.kill({ signal: 'SIGKILL' }).catch(() => {})));
}
export async function stop(service: string) { for (const c of await containers(service)) await c.stop({ t: 5 }).catch(() => {}); }
export async function start(service: string) { for (const c of await containers(service)) await c.start().catch(() => {}); }

/** Starts a second copy of a container with a different setting, to run two versions side by side. */
export async function startTwin(service: string, env: Record<string, string>) {
  const [original] = await containers(service);
  const { Config, HostConfig, NetworkSettings } = await original!.inspect();
  const [network] = Object.keys(NetworkSettings.Networks);
  const twin = await docker.createContainer({
    Image: Config.Image, Cmd: Config.Cmd, Entrypoint: Config.Entrypoint, WorkingDir: Config.WorkingDir,
    Env: [...(Config.Env ?? []), ...Object.entries(env).map(([k, v]) => `${k}=${v}`)], HostConfig: { NetworkMode: HostConfig.NetworkMode }, NetworkingConfig: { EndpointsConfig: { [network!]: {} } },
  });
  await twin.start();
  return { logs: async () => (await twin.logs({ stdout: true, stderr: true })).toString(), remove: () => twin.remove({ force: true }) };
}
