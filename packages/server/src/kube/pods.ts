/**
 * An application's pods while it runs: what the containers card, the logs,
 * the terminal, the AI tools, the reconciler and the metrics read.
 *
 * A pod stands where a container does on a Docker server, and every answer
 * here has the shape those callers already take from Docker. Kubernetes
 * replaces pods by itself, so none is ever stored: each call lists the live
 * ones, and a replica is a pod's place in that list.
 */
import { Duplex, type Readable } from 'node:stream';
import type { ContainerDto } from '@ploy/shared';
import { LABEL_APP, LABEL_DEPLOYMENT, LABEL_MANAGED } from '../docker/naming.ts';
import type { AppConfig } from '../lib/config.ts';
import { AppError } from '../lib/errors.ts';
import type { Logger } from '../lib/logger.ts';
import type { ConnectionManager } from '../servers/connections.ts';
import type { ApplicationRecord, AppSample, ServerRecord, Stores } from '../store/index.ts';
import { KubeError, kubePath, type KubeClient, type KubeExec } from './client.ts';
import { APP_CONTAINER, kubeName, projectNamespace } from './names.ts';
import { parseQuantity, readPod } from './podstate.ts';
import type { KubePod } from './types.ts';

/** One endless line must not grow in memory: what a line has beyond this is dropped. */
const LINE_LIMIT = 64 * 1024;
/** What the AI's exec tool keeps of each output on a Docker server. */
const OUTPUT_LIMIT = 2_000_000;
const RUN_TIMEOUT_MS = 60_000;
/** An exec takes no environment: a shell sets the terminal's and then becomes the command, whose arguments it never reads. */
const WITH_TERMINAL = ['sh', '-c', 'export TERM=xterm-256color COLORTERM=truecolor; exec "$@"', 'sh'];

export interface KubeLogOptions {
  follow: boolean;
  tail: number | 'all';
  /** Epoch seconds, as `logWindow` gives it and Docker takes it. */
  since?: number;
  /** The time a line began with: everything after that line, whatever `tail` says. For opening a stream again where it ended. */
  sinceTime?: string;
  signal: AbortSignal;
}

/** A shell in a pod, with what the terminal gateway needs of a Docker exec: the bytes, the size and how it ended. */
export interface KubeTty {
  /** Raw terminal bytes both ways. It closes when the command ends; destroying it ends the command. */
  socket: Duplex;
  resize(cols: number, rows: number): void;
  /** `null` when the session ended without an exit code: the connection was lost, or the command could not be started. */
  exitCode(): Promise<number | null>;
}

/** What the reconciler decides on. */
export interface KubeAppState {
  /** Whether the Deployment is there at all. */
  exists: boolean;
  /** The deployment its pod template belongs to (`ploy.deployment`). */
  deployment: string | null;
  replicas: number;
  available: number;
  /** Since when the Deployment has had fewer pods available than it needs; `null` while it has enough. */
  unavailableSince: string | null;
  /** A pod waits in a crash loop, or one restarted since the last call. */
  crashing: boolean;
}

interface RawDeployment {
  spec?: { replicas?: number; template?: { metadata?: { labels?: Record<string, string> } } };
  status?: { availableReplicas?: number; conditions?: { type?: string; status?: string; lastTransitionTime?: string }[] };
}

interface RawPodMetrics {
  metadata?: { labels?: Record<string, string> };
  containers?: { usage?: { cpu?: string; memory?: string } }[];
}

/** Whether a server is a Kubernetes cluster: what runs there has pods, and nothing can be asked of a Docker it does not have. */
export const isCluster = (stores: Stores, serverId: string): boolean => stores.servers.get(serverId)?.kind === 'kubernetes';

/** A refusal on one field of a request, with the reason the dashboard translates; `kubernetes` is what only a Docker server does. */
export function refusal(path: string, message: string, reason = 'kubernetes'): AppError {
  return new AppError('validation_failed', message, { params: { reason }, issues: [{ path, code: 'custom', message, params: { reason } }] });
}

const podsPath = (app: ApplicationRecord, ...rest: string[]): string => kubePath('api', 'v1', 'namespaces', projectNamespace(app.projectId), 'pods', ...rest);

const notRunning = (message: string): AppError => new AppError('conflict', message, { params: { reason: 'not_running' } });

/** The pod is gone (404) or has no container to reach yet or any more (400). */
const unavailable = (error: unknown): boolean => error instanceof KubeError && (error.status === 404 || error.status === 400);

/** A pod's state in the words Docker has for a container, which the dashboard already shows. */
function dockerState(pod: KubePod): string {
  if (pod.phase === 'Succeeded' || pod.phase === 'Failed') return 'exited';
  if (pod.startedAt !== null) return 'running';
  // It ran before and the kubelet will start it again: Docker's restart policy at work.
  if (pod.waiting === 'CrashLoopBackOff' || pod.restartCount > 0 || pod.lastExit !== null) return 'restarting';
  return 'created';
}

/** A time as the log API prints it, as numbers that compare: whole seconds, then nanoseconds, which a Date would lose. */
function instant(stamp: string): [seconds: number, nanoseconds: number] {
  const fraction = /\.(\d+)/.exec(stamp)?.[1] ?? '';
  return [Math.floor(Date.parse(stamp) / 1000), Number(fraction.padEnd(9, '0').slice(0, 9))];
}

/** One output of a command as text, cut at the limit; read to its end either way, or the session would stall. */
function collect(stream: Readable): Promise<string> {
  return new Promise((resolve) => {
    let text = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      if (text.length < OUTPUT_LIMIT) text = (text + chunk).slice(0, OUTPUT_LIMIT);
    });
    stream.on('end', () => resolve(text));
  });
}

export class KubePods {
  private readonly stores: Stores;
  private readonly connections: ConnectionManager;
  /** Per application, the restart count each pod had at the last `state`, by pod uid. */
  private readonly restarts = new Map<string, Map<string, number>>();
  /** The version of the metrics API each cluster serves. */
  private readonly metricsVersions = new WeakMap<KubeClient, string>();

  constructor(deps: { stores: Stores; connections: ConnectionManager; config: AppConfig; logger: Logger }) {
    this.stores = deps.stores;
    this.connections = deps.connections;
  }

  /** The application's live pods, oldest first: a pod's place here is its replica index. */
  async list(app: ApplicationRecord): Promise<KubePod[]> {
    const client = await this.connections.kube(app.serverId);
    const found = await client.get<{ items?: { metadata?: { deletionTimestamp?: string } }[] }>(podsPath(app), { labelSelector: `${LABEL_APP}=${app.id}` });
    return (found?.items ?? [])
      // A pod that is being deleted is still listed for a while; `KubePod` has no word for it, so it is told here.
      .filter((raw) => raw.metadata?.deletionTimestamp === undefined)
      .map(readPod)
      // One that ended (evicted, its node shut down) stays in the API beside its replacement, and is no replica.
      .filter((pod) => pod.phase !== 'Failed' && pod.phase !== 'Succeeded')
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.name < b.name ? -1 : 1));
  }

  /** The pods as the containers of a Docker server are reported. */
  async containers(app: ApplicationRecord): Promise<ContainerDto[]> {
    return (await this.list(app)).map((pod, replica) => {
      const state = dockerState(pod);
      return {
        replica,
        name: pod.name,
        node: pod.node,
        service: null,
        state,
        // A pod that runs without being ready gets no requests: what Docker calls unhealthy.
        health: state !== 'running' ? null : pod.ready ? 'healthy' : 'unhealthy',
        startedAt: pod.startedAt,
        restartCount: pod.restartCount,
        exitCode: state === 'running' ? null : (pod.lastExit?.code ?? null),
        oomKilled: pod.lastExit?.reason === 'OOMKilled',
      };
    });
  }

  /**
   * A pod's log as whole lines, each beginning with its RFC 3339 time and a space and ending with a
   * newline: the text a Docker log stream gives with `timestamps`.
   *
   * It ends when the stream does: the container stopped, the pod is gone or has not started, the
   * connection broke, or the signal was aborted. Whoever still wants the log opens it again with
   * `sinceTime`. Only a cluster that cannot be reached is an error.
   */
  async *logs(app: ApplicationRecord, pod: string, options: KubeLogOptions): AsyncGenerator<{ stream: 'stdout'; text: string }, void, undefined> {
    const client = await this.connections.kube(app.serverId);
    const query = {
      container: APP_CONTAINER,
      timestamps: true,
      follow: options.follow,
      tailLines: options.tail === 'all' || options.sinceTime !== undefined ? undefined : options.tail,
      sinceTime: options.sinceTime ?? (options.since === undefined ? undefined : new Date(options.since * 1000).toISOString()),
    };
    let response;
    for (;;) {
      try {
        response = await client.stream(podsPath(app, pod, 'log'), query, options.signal);
        break;
      } catch (error) {
        if (options.signal.aborted || unavailable(error)) return;
        // A followed container that prints nothing sends nothing, not even the start of an answer, until its next line; asking again loses none.
        if (!(options.follow && error instanceof KubeError && error.message.endsWith('(timeout)'))) throw error;
      }
    }
    // The API sends the whole second `sinceTime` falls in again, the line it names included.
    let seen = options.sinceTime === undefined ? null : instant(options.sinceTime);
    let carry = '';
    /** The lines `text` completes that the caller has not had; what it leaves unfinished waits in `carry`. */
    const whole = (text: string): string[] => {
      const lines = (carry + text).split('\n');
      carry = (lines.pop() ?? '').slice(0, LINE_LIMIT);
      return lines.filter((line) => {
        const from = seen;
        if (line === '' || from === null) return line !== '';
        const [seconds, nanoseconds] = instant(line.slice(0, line.indexOf(' ')));
        if (seconds < from[0] || (seconds === from[0] && nanoseconds <= from[1])) return false;
        // Lines come in order: after the first new one, all are new.
        seen = null;
        return true;
      });
    };
    response.setEncoding('utf8');
    try {
      for await (const chunk of response as AsyncIterable<string>) {
        for (const line of whole(chunk)) yield { stream: 'stdout', text: `${line.slice(0, LINE_LIMIT)}\n` };
      }
    } catch {
      // Aborted, or the connection broke. Half a line is not passed on: whoever opens the log again from the last line gets it whole.
      return;
    }
    // A container that stopped in the middle of a line: that is its last one.
    for (const line of whole('\n')) yield { stream: 'stdout', text: `${line}\n` };
  }

  /** A command with a terminal in one pod. */
  async tty(app: ApplicationRecord, pod: string, command: string[], size: { cols: number; rows: number }): Promise<KubeTty> {
    const exec = await this.exec(app, pod, [...WITH_TERMINAL, ...command], true);
    exec.resize(size.cols, size.rows);
    const socket = new Duplex({
      read: () => void exec.stdout.resume(),
      write: (chunk: Buffer, _encoding, done) => {
        exec.write(chunk);
        done();
      },
      destroy: (error, done) => {
        exec.close();
        done(error);
      },
    });
    exec.stdout.on('data', (chunk: Buffer) => {
      if (!socket.push(chunk)) exec.stdout.pause();
    });
    exec.stdout.on('end', () => socket.push(null));
    // The session has one end: when the output is over the socket closes, as Docker's hijacked connection does.
    socket.on('end', () => socket.destroy());
    exec.stderr.resume();
    return { socket, resize: (cols, rows) => exec.resize(cols, rows), exitCode: () => exec.exit };
  }

  /**
   * Runs a command in the application: in the replica that was named, else in a ready pod, else in one that at least runs.
   * The exit code is -1 when the session ended without one. No such pod, and a command that
   * outlives the timeout, are an `AppError` (reasons `not_running` and `timeout`).
   */
  async run(app: ApplicationRecord, command: string[], options: { timeoutMs?: number; signal?: AbortSignal; replica?: number } = {}): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    options.signal?.throwIfAborted();
    const pods = await this.list(app);
    // A replica past the last one is the last one, as on a Docker server.
    const pod = options.replica !== undefined ? pods[Math.min(options.replica, pods.length - 1)] : (pods.find((entry) => entry.ready) ?? pods.find((entry) => entry.startedAt !== null));
    if (pod === undefined) throw notRunning(`${app.name} has no running containers (status: ${app.status})`);
    const exec = await this.exec(app, pod.name, command, false);
    const timeoutMs = options.timeoutMs ?? RUN_TIMEOUT_MS;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      exec.close();
    }, timeoutMs);
    const stop = (): void => exec.close();
    if (options.signal?.aborted === true) stop();
    else options.signal?.addEventListener('abort', stop, { once: true });
    const [code, stdout, stderr] = await Promise.all([exec.exit, collect(exec.stdout), collect(exec.stderr)]);
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', stop);
    options.signal?.throwIfAborted();
    if (timedOut) throw new AppError('bad_request', `The command timed out after ${Math.round(timeoutMs / 1000)} s`, { params: { reason: 'timeout' } });
    return { exitCode: code ?? -1, stdout, stderr };
  }

  /** What the reconciler needs of an application, in two requests. */
  async state(app: ApplicationRecord): Promise<KubeAppState> {
    const client = await this.connections.kube(app.serverId);
    const [deployment, pods] = await Promise.all([
      client.get<RawDeployment>(kubePath('apis', 'apps', 'v1', 'namespaces', projectNamespace(app.projectId), 'deployments', kubeName(app))),
      this.list(app),
    ]);
    const before = this.restarts.get(app.id);
    // Only the pods of this call are kept: one that is gone is forgotten.
    this.restarts.set(app.id, new Map(pods.map((pod) => [pod.uid, pod.restartCount])));
    const available = deployment?.status?.conditions?.find((condition) => condition.type === 'Available');
    return {
      exists: deployment !== null,
      deployment: deployment?.spec?.template?.metadata?.labels?.[LABEL_DEPLOYMENT] ?? null,
      replicas: deployment?.spec?.replicas ?? 0,
      available: deployment?.status?.availableReplicas ?? 0,
      unavailableSince: available?.status === 'False' ? (available.lastTransitionTime ?? null) : null,
      // At the first look what a pod did before is history. A pod that came since the last look began at nothing: its restart is a crash too.
      crashing: pods.some((pod) => pod.waiting === 'CrashLoopBackOff' || pod.restartCount > (before === undefined ? pod.restartCount : (before.get(pod.uid) ?? 0))),
    };
  }

  /** Start over with the application's restarts: what its pods do while a deployment replaces them is the deployment's to judge. */
  forget(applicationId: string): void {
    this.restarts.delete(applicationId);
  }

  /** What every application of the cluster uses now, summed over its pods; nothing without the metrics API. */
  async sample(server: ServerRecord): Promise<AppSample[]> {
    const client = await this.connections.kube(server.id);
    let version = this.metricsVersions.get(client);
    if (version === undefined) {
      const group = await client.get<{ preferredVersion?: { version?: string }; versions?: { version?: string }[] }>(kubePath('apis', 'metrics.k8s.io'));
      version = group?.preferredVersion?.version ?? group?.versions?.[0]?.version;
      // Not remembered: a metrics server installed later is found at the next sample.
      if (version === undefined) return [];
      this.metricsVersions.set(client, version);
    }
    const found = await client.get<{ items?: RawPodMetrics[] }>(kubePath('apis', 'metrics.k8s.io', version, 'pods'), { labelSelector: `${LABEL_MANAGED}=true` });
    const now = Date.now();
    const totals = new Map<string, AppSample>();
    const pods = new Map<string, number>();
    for (const item of found?.items ?? []) {
      const owner = item.metadata?.labels?.[LABEL_APP];
      if (owner === undefined) continue;
      // shortcut: the metrics API has no network counters; the dashboard hides the network chart for a cluster application
      const total = totals.get(owner) ?? { ownerId: owner, t: now, cpu: 0, mem: 0, memLimit: 0, rx: 0, tx: 0 };
      for (const container of item.containers ?? []) {
        // In percent of one core, as Docker's samples are.
        total.cpu += parseQuantity(container.usage?.cpu ?? '') * 100;
        total.mem += parseQuantity(container.usage?.memory ?? '');
      }
      totals.set(owner, total);
      pods.set(owner, (pods.get(owner) ?? 0) + 1);
    }
    return [...totals.values()].map((sample) => ({
      ...sample,
      cpu: Math.round(sample.cpu * 10) / 10,
      mem: Math.round(sample.mem),
      // Without a limit it is 0, as for a container Docker reports none for: the gauge then goes by the peak.
      memLimit: (pods.get(sample.ownerId) ?? 0) * (this.stores.applications.get(sample.ownerId)?.memoryLimitMb ?? 0) * 1024 * 1024,
    }));
  }

  private async exec(app: ApplicationRecord, pod: string, command: string[], tty: boolean): Promise<KubeExec> {
    const client = await this.connections.kube(app.serverId);
    try {
      return await client.exec(podsPath(app, pod, 'exec'), command, { container: APP_CONTAINER, tty, stdin: tty });
    } catch (error) {
      throw unavailable(error) ? notRunning('The container is not running') : error;
    }
  }
}
