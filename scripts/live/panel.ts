/** What the tests against real servers share: the panel's API with a session, waiting, and telling what took how long. */
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

export const PANEL = process.env.LIVE_PANEL ?? 'http://127.0.0.1:3000';
export const CONTROL = 'ploy-control';
/** Which panel is spoken to: the one on this machine, until a standby panel has taken over. */
export const session = { panel: PANEL, cookie: '' };

export const docker = (...args: string[]): string => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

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
