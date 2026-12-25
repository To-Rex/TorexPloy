/**
 * Kubernetes API client.
 *
 * Speaks the REST API directly, as the Docker client speaks the Engine API:
 * `node:http(s)` with a keep-alive agent, and a WebSocket for exec. A cluster
 * is reached with what its kubeconfig boils down to (`KubeAccess`); nothing is
 * read from disk and no login program is run.
 *
 * Whatever goes wrong becomes a `KubeError`, once, here: callers never see a
 * socket error or a response body.
 */
import { Agent as HttpAgent, request as httpRequest, type IncomingMessage } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { WebSocket, type RawData } from 'ws';
import { AppError } from '../lib/errors.ts';
import { FIELD_MANAGER } from './names.ts';
import type { KubeAccess } from './types.ts';

const REQUEST_TIMEOUT_MS = 30_000;
/** Newest first: the server picks. v5 can close stdin and is the one the API server speaks itself; v4 reaches older clusters. */
const EXEC_PROTOCOLS = ['v5.channel.k8s.io', 'v4.channel.k8s.io'];
/** Often enough that a load balancer between the panel and the cluster never sees an idle session. */
const EXEC_PING_MS = 20_000;

export class KubeError extends AppError {
  /**
   * What the API server answered, so 404 and 409 stay readable; 502, the status of any server that
   * cannot be reached, when it did not answer. Not the status the panel should answer with: for a
   * cluster's 401 that is the 502 of `server_unreachable`, never a 401 of its own.
   */
  override readonly status: number;
  /** `kube_unreachable`, `kube_unauthorized`, `kube_forbidden` or `kube_api`; `params.reason` holds it too, so `reasonOf` finds it. */
  readonly reason: string;

  constructor(code: 'server_unreachable' | 'bad_request', message: string, reason: string, status = 502, cause?: unknown) {
    super(code, message, { params: { reason }, ...(cause === undefined ? {} : { cause }) });
    this.name = 'KubeError';
    this.status = status;
    this.reason = reason;
  }
}

export type KubeQuery = Record<string, string | number | boolean | undefined>;

export interface KubeRequestOptions {
  body?: unknown;
  contentType?: string;
  query?: KubeQuery;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** A command running in a container. */
export interface KubeExec {
  /** With a tty: everything the command prints. */
  stdout: Readable;
  /**
   * Like a child's pipes, both outputs have to be read (or `resume()`d): one that fills up holds the
   * whole session back, `exit` included.
   */
  stderr: Readable;
  /** `done` is called once the bytes have left this process, for a writer that must not run ahead of the connection. */
  write(data: Buffer, done?: (error?: Error | null) => void): void;
  /** Ends stdin. Only protocol v5 can say so; an older server keeps stdin open until `close()`. */
  end(): void;
  resize(cols: number, rows: number): void;
  /**
   * The exit code, once all output is in the two streams; `null` when the session ended without one:
   * the connection was lost, or the command could not be run (the server's reason is then the last
   * thing on `stderr`, or on `stdout` with a tty).
   */
  exit: Promise<number | null>;
  close(): void;
}

/** A request path from its segments, each one escaped: `kubePath('api', 'v1', 'namespaces', namespace, 'pods', name, 'log')`. */
export function kubePath(...segments: string[]): string {
  return `/${segments.map(encodeURIComponent).join('/')}`;
}

function encodeQuery(query: KubeQuery | undefined): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined) params.set(key, String(value));
  }
  const text = params.toString();
  return text === '' ? '' : `?${text}`;
}

async function readText(response: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of response) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function parseBody(text: string): unknown {
  if (text === '') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** An answer that is a refusal. Only the `message` of the API's own Status is passed on, never a body. */
function refusal(status: number, text: string): KubeError {
  const body = parseBody(text) as { message?: unknown } | null | undefined;
  const said = typeof body === 'object' && body !== null && typeof body.message === 'string' ? body.message : '';
  const message = said === '' ? `The Kubernetes API answered ${status}` : said.slice(0, 300);
  if (status === 401) return new KubeError('server_unreachable', message, 'kube_unauthorized', status);
  if (status === 403) return new KubeError('server_unreachable', message, 'kube_forbidden', status);
  return new KubeError('bad_request', message, 'kube_api', status);
}

/** No answer at all. The caller's own abort passes through as it is; anything else is a cluster out of reach. */
function noAnswer(error: unknown, signal: AbortSignal | undefined, timedOut: boolean): unknown {
  if (signal?.aborted === true) return signal.reason;
  const code = timedOut ? 'timeout' : (error as NodeJS.ErrnoException).code;
  // The cause keeps node's own code (`CERT_HAS_EXPIRED`, `ECONNREFUSED`, …) for a caller that tells a certificate apart from silence.
  return new KubeError('server_unreachable', `The Kubernetes API did not answer${code === undefined ? '' : ` (${code})`}`, 'kube_unreachable', 502, error);
}

function isMissing(error: unknown): boolean {
  return error instanceof KubeError && error.status === 404;
}

/** How a command ended, out of the Status the server sends last. */
function readExit(text: string): { code: number | null; said?: string } {
  if (text === '') return { code: null };
  try {
    const status = JSON.parse(text) as { status?: string; reason?: string; message?: string; details?: { causes?: { reason?: string; message?: string }[] } };
    if (status.status === 'Success') return { code: 0 };
    const cause = status.reason === 'NonZeroExitCode' ? status.details?.causes?.find((entry) => entry.reason === 'ExitCode') : undefined;
    if (cause?.message !== undefined && /^\d+$/.test(cause.message)) return { code: Number(cause.message) };
    return typeof status.message === 'string' ? { code: null, said: status.message } : { code: null };
  } catch {
    return { code: null };
  }
}

export class KubeClient {
  private readonly secure: boolean;
  private readonly origin: string;
  private readonly host: string;
  private readonly port: number;
  /** The path of `server` (Rancher: `/k8s/clusters/<id>`), in front of every request, stream and exec. */
  private readonly prefix: string;
  private readonly tls: { ca?: string; cert?: string; key?: string; servername?: string; rejectUnauthorized: boolean };
  private readonly auth: Record<string, string>;
  private readonly agent: HttpAgent;
  private readonly sessions = new Set<WebSocket>();

  constructor(access: KubeAccess) {
    const url = new URL(access.server);
    this.secure = url.protocol === 'https:';
    this.origin = url.origin;
    this.host = url.hostname.replace(/^\[|\]$/g, '');
    this.port = url.port === '' ? (this.secure ? 443 : 80) : Number(url.port);
    this.prefix = url.pathname.replace(/\/+$/, '');
    this.tls = { ca: access.ca, cert: access.clientCert, key: access.clientKey, servername: access.servername, rejectUnauthorized: access.insecure !== true };
    // Always a header, never part of an address: a URL ends up in logs.
    this.auth = access.token === undefined ? {} : { Authorization: `Bearer ${access.token}` };
    const pool = { keepAlive: true, maxSockets: 32, keepAliveMsecs: 10_000 };
    this.agent = this.secure ? new HttpsAgent({ ...pool, ...this.tls }) : new HttpAgent(pool);
  }

  /** Ends what is still open: idle connections and running exec sessions. */
  close(): void {
    for (const socket of this.sessions) socket.terminate();
    this.agent.destroy();
  }

  private open(method: string, path: string, options: KubeRequestOptions, signal: AbortSignal | undefined, pooled: boolean, retried = false): Promise<IncomingMessage> {
    const headers: Record<string, string> = { Accept: 'application/json, */*', ...this.auth };
    let payload: Buffer | undefined;
    if (options.body !== undefined) {
      payload = Buffer.from(JSON.stringify(options.body), 'utf8');
      headers['Content-Type'] = options.contentType ?? 'application/json';
      headers['Content-Length'] = String(payload.length);
    }
    return new Promise((resolve, reject) => {
      const req = (this.secure ? httpsRequest : httpRequest)(
        {
          ...this.tls,
          host: this.host,
          port: this.port,
          // A stream holds its connection for as long as it lasts, so it does not take one of the pool's.
          agent: pooled ? this.agent : false,
          method,
          path: `${this.prefix}${path}${encodeQuery(options.query)}`,
          headers,
          signal,
        },
        resolve,
      );
      req.once('error', (error: NodeJS.ErrnoException) => {
        // A kept connection the other side closed in the meantime: the request never arrived, so it is sent again. Not a POST, which may have.
        if (req.reusedSocket && error.code === 'ECONNRESET' && method !== 'POST' && !retried) {
          this.open(method, path, options, signal, pooled, true).then(resolve, reject);
        } else {
          reject(error);
        }
      });
      req.end(payload);
    });
  }

  /** One request, answered with the parsed body. The timeout covers it to the last byte. */
  async request<T>(method: string, path: string, options: KubeRequestOptions = {}): Promise<T> {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS);
    let response: IncomingMessage;
    let text: string;
    try {
      response = await this.open(method, path, options, options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]), true);
      text = await readText(response);
    } catch (error) {
      throw noAnswer(error, options.signal, timeout.aborted);
    }
    const status = response.statusCode ?? 0;
    if (status < 200 || status >= 300) throw refusal(status, text);
    return parseBody(text) as T;
  }

  /** `null` when there is no such object. */
  async get<T>(path: string, query?: KubeQuery): Promise<T | null> {
    try {
      return await this.request<T>('GET', path, { query });
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  /** Server-side apply: creates the object or makes it what `object` says, taking over fields another writer set. */
  apply<T>(path: string, object: unknown): Promise<T> {
    // JSON is YAML, and this is the content type the API takes for either.
    return this.request<T>('PATCH', path, { body: object, contentType: 'application/apply-patch+yaml', query: { fieldManager: FIELD_MANAGER, force: true } });
  }

  patch<T>(path: string, body: unknown, type: 'merge' | 'json' = 'merge'): Promise<T> {
    return this.request<T>('PATCH', path, { body, contentType: type === 'merge' ? 'application/merge-patch+json' : 'application/json-patch+json' });
  }

  /** `false` when there was nothing to delete. */
  async delete(path: string, query?: KubeQuery): Promise<boolean> {
    try {
      await this.request('DELETE', path, { query });
      return true;
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }

  /** A response that is read as it comes (logs). Only the wait for its first byte is limited; after that it lasts until `signal` ends it. */
  async stream(path: string, query: KubeQuery | undefined, signal: AbortSignal): Promise<IncomingMessage> {
    const timeout = new AbortController();
    // A followed log sends nothing, not even its headers, until the container prints its next line: only the caller ends that wait.
    const timer = query?.follow ? undefined : setTimeout(() => timeout.abort(), REQUEST_TIMEOUT_MS);
    let response: IncomingMessage;
    try {
      response = await this.open('GET', path, { query }, AbortSignal.any([signal, timeout.signal]), false);
    } catch (error) {
      throw noAnswer(error, signal, timeout.signal.aborted);
    } finally {
      clearTimeout(timer);
    }
    const status = response.statusCode ?? 0;
    if (status >= 200 && status < 300) return response;
    throw refusal(status, await readText(response).catch(() => ''));
  }

  /** Runs a command in a container; `path` is the pod's `exec` path. */
  exec(path: string, command: string[], options: { container?: string; tty: boolean; stdin: boolean }): Promise<KubeExec> {
    const query = new URLSearchParams();
    for (const part of command) query.append('command', part);
    if (options.container !== undefined) query.set('container', options.container);
    query.set('stdin', String(options.stdin));
    query.set('stdout', 'true');
    // A terminal has one output: the runtime refuses stderr beside it.
    query.set('stderr', String(!options.tty));
    query.set('tty', String(options.tty));
    const socket = new WebSocket(`${this.origin}${this.prefix}${path}?${query.toString()}`, EXEC_PROTOCOLS, {
      ...this.tls,
      headers: this.auth,
      perMessageDeflate: false,
      handshakeTimeout: REQUEST_TIMEOUT_MS,
    });
    return new Promise((resolve, reject) => {
      // Stays for the life of the socket: after the session opened, an error is followed by `close`, which ends it.
      socket.on('error', (error) => reject(noAnswer(error, undefined, false)));
      socket.once('unexpected-response', (_request, response) => {
        void readText(response)
          .catch(() => '')
          .then((text) => {
            reject(refusal(response.statusCode ?? 0, text));
            socket.terminate();
          });
      });
      socket.once('open', () => resolve(this.session(socket, options.tty)));
    });
  }

  private session(socket: WebSocket, tty: boolean): KubeExec {
    this.sessions.add(socket);
    const v5 = socket.protocol === EXEC_PROTOCOLS[0];
    const full = new Set<Readable>();
    const output = (): Readable => {
      const stream: Readable = new Readable({
        read() {
          // The reader caught up with this output: frames may come again once neither is full.
          if (full.delete(stream) && full.size === 0) socket.resume();
        },
      });
      return stream;
    };
    const stdout = output();
    const stderr = output();
    const deliver = (stream: Readable, data: Buffer): void => {
      if (data.length > 0 && !stream.push(data)) {
        full.add(stream);
        socket.pause();
      }
    };
    const status: Buffer[] = [];
    const ping = setInterval(() => socket.ping(), EXEC_PING_MS);
    ping.unref();

    // The first byte of a frame is its channel; a frame of that byte alone is legal and arrives first.
    socket.on('message', (raw: RawData) => {
      const data = raw as Buffer;
      const payload = data.subarray(1);
      if (data[0] === 1) deliver(stdout, payload);
      else if (data[0] === 2) deliver(stderr, payload);
      else if (data[0] === 3) status.push(payload);
    });
    const exit = new Promise<number | null>((resolve) => {
      socket.once('close', () => {
        clearInterval(ping);
        this.sessions.delete(socket);
        const { code, said } = readExit(Buffer.concat(status).toString('utf8'));
        if (said !== undefined) (tty ? stdout : stderr).push(Buffer.from(`${said}\n`));
        stdout.push(null);
        stderr.push(null);
        resolve(code);
      });
    });
    const send = (channel: number, data: Buffer, done?: (error?: Error | null) => void): void => {
      if (socket.readyState === WebSocket.OPEN) socket.send(Buffer.concat([Buffer.from([channel]), data]), done);
      else done?.(new Error('The session has ended'));
    };
    return {
      stdout,
      stderr,
      exit,
      write: (data, done) => send(0, data, done),
      end: () => {
        if (v5) send(255, Buffer.from([0]));
      },
      resize: (cols, rows) => send(4, Buffer.from(JSON.stringify({ Width: cols, Height: rows }))),
      close: () => socket.terminate(),
    };
  }
}
