/** What the tests against real servers share: the panel's API with a session, waiting, and telling what took how long. */
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { concatZip, createZip, type ApplicationDto, type DeploymentDto } from '../../packages/shared/src/index.ts';

export const PANEL = process.env.LIVE_PANEL ?? 'http://127.0.0.1:3000';
export const CONTROL = 'ploy-control';
/** Which panel is spoken to: the one on this machine, until a standby panel has taken over. */
export const session = { panel: PANEL, cookie: '' };

export const docker = (...args: string[]): string => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** What the panel logged as an error. It writes warnings and errors to stderr, which `docker logs` keeps apart from the rest: both are read. */
export const loggedErrors = (): string[] =>
  execFileSync('sh', ['-c', `docker logs ${CONTROL} 2>&1`], { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 })
    .split('\n')
    .filter((line) => /"level":"error"|\bunhandled/i.test(line));

export async function api<T>(method: string, path: string, body?: unknown, raw?: Uint8Array): Promise<T> {
  const response = await fetch(`${session.panel}${path}`, {
    method,
    headers: { 'x-ploy-request': '1', cookie: session.cookie, ...(raw === undefined ? (body === undefined ? {} : { 'content-type': 'application/json' }) : { 'content-type': 'application/zip' }) },
    ...(raw !== undefined ? { body: raw as BodyInit } : body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const set = response.headers.getSetCookie().map((entry) => entry.split(';')[0]!);
  if (set.length > 0) session.cookie = set.join('; ');
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} -> ${response.status} ${text.slice(0, 400)}`);
  return JSON.parse(text) as T;
}

export async function until<T>(what: string, seconds: number, probe: () => Promise<T | undefined | false> | T | undefined | false): Promise<T> {
  const deadline = Date.now() + seconds * 1000;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined && value !== false) return value;
    } catch (error) {
      last = error;
    }
    await sleep(1_000);
  }
  throw new Error(`Timed out after ${seconds} s waiting for ${what}${last === undefined ? '' : `: ${String(last)}`}`);
}

export async function step<T>(name: string, run: () => Promise<T>): Promise<T> {
  const started = performance.now();
  const value = await run().catch((error: unknown) => {
    console.error(`FAIL ${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${name}`);
    throw error;
  });
  console.log(`ok   ${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${name}${typeof value === 'string' ? `: ${value}` : ''}`);
  return value;
}

export async function deployed(app: ApplicationDto, deploymentId: string): Promise<DeploymentDto> {
  return until(`the deployment of ${app.name}`, 420, async () => {
    const deployment = await api<DeploymentDto>('GET', `/api/deployments/${deploymentId}`);
    if (deployment.status === 'failed' || deployment.status === 'cancelled') {
      console.error(`Deployment of ${app.name} ${deployment.status}: ${deployment.errorMessage}\n${(await logOf(deployment)).split('\n').slice(-60).join('\n')}`);
      process.exit(1);
    }
    return deployment.status === 'succeeded' && deployment;
  });
}

export async function logOf(deployment: DeploymentDto): Promise<string> {
  return (await fetch(`${session.panel}/api/deployments/${deployment.id}/log.txt`, { headers: { cookie: session.cookie } })).text();
}

/** An image starts deploying as it is created; an upload waits for its archive (`deploymentId` null). */
export const create = (project: string, input: Record<string, unknown>) => api<{ application: ApplicationDto; deploymentId: string | null }>('POST', `/api/projects/${project}/applications`, { kind: 'web', ...input });

/** Type into a real terminal and give back everything it printed. */
export async function terminal(app: ApplicationDto, input: string[], done: RegExp): Promise<{ output: string; exit: number | null }> {
  const socket = new WebSocket(`${PANEL.replace('http', 'ws')}/api/applications/${app.id}/terminal?cols=100&rows=40&shell=sh`, { headers: { cookie: session.cookie, origin: PANEL } });
  let output = '';
  let ready = false;
  let exit: number | null | undefined;
  let failure = '';
  socket.on('error', (error: Error) => (failure = error.message));
  socket.on('message', (data: Buffer, binary: boolean) => {
    if (binary) output += data.toString('utf8');
    else {
      const message = JSON.parse(data.toString('utf8')) as { type: string; code?: number | string; message?: string };
      if (message.type === 'ready') ready = true;
      if (message.type === 'exit') exit = message.code as number;
      if (message.type === 'error') failure = `${message.code} ${message.message}`;
    }
  });
  try {
    await until('the terminal to open', 20, () => (failure ? Promise.reject(new Error(failure)) : ready));
    for (const line of input) socket.send(Buffer.from(line));
    await until(`${done} in the terminal`, 20, () => done.test(output));
    socket.send(JSON.stringify({ type: 'resize', cols: 132, rows: 50 }));
    await sleep(500);
    socket.send(Buffer.from('stty size\n'));
    await until('the new size in the terminal', 20, () => /50 132/.test(output));
    socket.send(Buffer.from('exit 7\n'));
    await until('the shell to end', 20, () => exit !== undefined);
  } catch (error) {
    throw new Error(`${String(error)}\nTerminal output so far: ${JSON.stringify(output.slice(-600))}`);
  } finally {
    socket.terminate();
  }
  return { output, exit: exit ?? null };
}

/** Upload a Node application that answers `<word> v24…`; `build` is its build script, when it has one. */
export async function uploadNode(app: ApplicationDto, word = 'built', build?: string): Promise<DeploymentDto> {
  const text = (value: string): Uint8Array => new TextEncoder().encode(value);
  const archive = concatZip(
    await createZip([
      { path: 'package.json', data: text(JSON.stringify({ name: 'live', version: '1.0.0', private: true, scripts: { ...(build === undefined ? {} : { build }), start: 'node server.js' } })) },
      { path: 'package-lock.json', data: text(JSON.stringify({ name: 'live', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'live', version: '1.0.0' } } })) },
      { path: 'server.js', data: text(`require('http').createServer((_q, r) => r.end('${word} ' + process.version)).listen(process.env.PORT || 3000, '0.0.0.0');`) },
    ]),
  );
  return (await api<{ deployment: DeploymentDto }>('POST', `/api/applications/${app.id}/upload?name=live.zip`, undefined, archive)).deployment;
}
