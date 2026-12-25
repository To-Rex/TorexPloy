/**
 * The files on an application's disk, read and written from outside the application.
 *
 * Nothing runs in the application's own pods, whose image may have no shell or tar. A throwaway pod from the proxy
 * image (which every cluster pulls anyway) mounts the disk at /volume, and `tar` in it hands the files over or takes
 * them: owners, permissions and links are kept, and nothing is buffered in memory. It goes to the node the
 * application's pods are on, where the disk is.
 */
import { Writable, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { LABEL_APP, LABEL_ROLE, idPart } from '../docker/naming.ts';
import type { AppConfig } from '../lib/config.ts';
import { AppError } from '../lib/errors.ts';
import { randomId } from '../lib/ids.ts';
import type { ConnectionManager } from '../servers/connections.ts';
import { kubePath, type KubeClient, type KubeExec } from './client.ts';
import { managedLabels, projectNamespace } from './names.ts';
import { podProblem, readPod } from './podstate.ts';

/** Where the helper sees the disk; the archive holds `volume/…`, as one that Docker hands over does. */
const MOUNT = '/volume';
const CONTAINER = 'helper';
const START_MS = 180_000;
const POLL_MS = 1_000;
/** After the last byte of an archive went in: how long `tar` may take to finish with it. */
const SETTLE_MS = 120_000;

export interface DiskHelper {
  /** The files as a tar stream, handed to `consume`; it fails when `tar` did. */
  archive<T>(consume: (tar: Readable) => Promise<T>, signal?: AbortSignal): Promise<T>;
  /** Removes everything on the disk. */
  empty(): Promise<void>;
  /** Unpacks a tar of `bytes` bytes over what is there. */
  unpack(tar: Readable, bytes: number): Promise<void>;
}

interface App {
  id: string;
  projectId: string;
  serverId: string;
}

const failed = (message: string): AppError => new AppError('bad_request', message, { params: { reason: 'volume_helper' } });

function collect(stream: Readable): Promise<string> {
  return new Promise((resolve) => {
    let text = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      if (text.length < 4_000) text += chunk;
    });
    stream.on('end', () => resolve(text.trim()));
  });
}

export class KubeDisks {
  private readonly connections: ConnectionManager;
  private readonly image: string;
  private readonly startMs: number;
  private readonly pollMs: number;

  constructor(deps: { connections: ConnectionManager; config: AppConfig; startMs?: number; pollMs?: number }) {
    this.connections = deps.connections;
    this.image = deps.config.proxyImage;
    this.startMs = deps.startMs ?? START_MS;
    this.pollMs = deps.pollMs ?? POLL_MS;
  }

  async exists(app: App, claim: string): Promise<boolean> {
    const client = await this.connections.kube(app.serverId);
    return (await client.get(kubePath('api', 'v1', 'namespaces', projectNamespace(app.projectId), 'persistentvolumeclaims', claim))) !== null;
  }

  /** Until none of the application's pods is left, so that nothing writes to a disk that is being replaced. */
  async idle(app: App, timeoutMs: number): Promise<void> {
    const client = await this.connections.kube(app.serverId);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const pods = await client.get<{ items?: unknown[] }>(kubePath('api', 'v1', 'namespaces', projectNamespace(app.projectId), 'pods'), { labelSelector: `${LABEL_APP}=${app.id}` });
      if ((pods?.items ?? []).length === 0) return;
      if (Date.now() >= deadline) throw failed('The pods of the application did not stop in time');
      await sleep(this.pollMs);
    }
  }

  /**
   * Run `work` with a throwaway pod that has the disk of `claim` at /volume; without a claim it gets an empty
   * directory of up to `scratchBytes` that goes with it. The pod is removed whatever happens.
   */
  async withHelper<T>(app: App, options: { claim: string | null; mode: 'ro' | 'rw'; name: string; scratchBytes?: number }, work: (helper: DiskHelper) => Promise<T>): Promise<T> {
    const client = await this.connections.kube(app.serverId);
    const namespace = projectNamespace(app.projectId);
    const pods = kubePath('api', 'v1', 'namespaces', namespace, 'pods');
    const name = `${options.name}-${randomId(6).toLowerCase()}`;
    const path = `${pods}/${encodeURIComponent(name)}`;
    // Where the application runs is where its disk is; a stopped one leaves the choice to the cluster, which knows where the disk can go.
    const running = options.claim === null ? [] : ((await client.get<{ items?: unknown[] }>(pods, { labelSelector: `${LABEL_APP}=${app.id}` }))?.items ?? []).map(readPod);
    const node = running.find((pod) => pod.node !== null && pod.startedAt !== null)?.node ?? null;
    const scratch = options.scratchBytes === undefined ? {} : { sizeLimit: String(options.scratchBytes) };
    await client.apply(path, {
      apiVersion: 'v1',
      kind: 'Pod',
      // Not the application's label: its Service and its Deployment would take the helper for one of its pods.
      metadata: { name, namespace, labels: { ...managedLabels(), [LABEL_ROLE]: 'volume-helper' } },
      spec: {
        restartPolicy: 'Never',
        terminationGracePeriodSeconds: 0,
        enableServiceLinks: false,
        automountServiceAccountToken: false,
        ...(node === null ? {} : { nodeName: node }),
        containers: [
          {
            name: CONTAINER,
            image: this.image,
            imagePullPolicy: 'IfNotPresent',
            command: ['sleep', '86400'],
            // As root with what a container has by default: it reads and restores the files of every owner.
            securityContext: { runAsUser: 0, runAsGroup: 0 },
            resources: { requests: { cpu: '10m', memory: '32Mi', ...(options.scratchBytes === undefined ? {} : { 'ephemeral-storage': String(options.scratchBytes) }) } },
            volumeMounts: [{ name: 'disk', mountPath: MOUNT, ...(options.mode === 'ro' ? { readOnly: true } : {}) }],
          },
        ],
        volumes: [options.claim === null ? { name: 'disk', emptyDir: scratch } : { name: 'disk', persistentVolumeClaim: { claimName: options.claim, ...(options.mode === 'ro' ? { readOnly: true } : {}) } }],
      },
    });
    try {
      await this.started(client, path);
      return await work(this.helper(client, `${path}/exec`));
    } finally {
      await client.delete(path, { gracePeriodSeconds: 0 }).catch(() => undefined);
    }
  }

  private async started(client: KubeClient, path: string): Promise<void> {
    const deadline = Date.now() + this.startMs;
    for (;;) {
      const raw = await client.get(path);
      if (raw === null) throw failed('The helper pod for the disk was removed before it started');
      const pod = readPod(raw);
      if (pod.startedAt !== null) return;
      const problem = podProblem(pod, Date.now());
      if (problem !== null) throw failed(`The helper pod for the disk could not start: ${problem.text}`);
      if (Date.now() >= deadline) throw failed('The helper pod for the disk did not start in time: the disk may be in use on another node');
      await sleep(this.pollMs);
    }
  }

  private helper(client: KubeClient, execPath: string): DiskHelper {
    const start = (command: string[], stdin: boolean): Promise<KubeExec> => client.exec(execPath, command, { container: CONTAINER, tty: false, stdin });
    const run = async (command: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> => {
      const exec = await start(command, false);
      const [code, stdout, stderr] = await Promise.all([exec.exit, collect(exec.stdout), collect(exec.stderr)]);
      return { code, stdout, stderr };
    };
    return {
      archive: async (consume, signal) => {
        const exec = await start(['tar', '-C', '/', '-cf', '-', MOUNT.slice(1)], false);
        const stop = (): void => exec.close();
        signal?.addEventListener('abort', stop, { once: true });
        try {
          const said = collect(exec.stderr);
          const result = await consume(exec.stdout).catch((error: unknown) => {
            exec.close();
            throw error;
          });
          const code = await exec.exit;
          signal?.throwIfAborted();
          if (code !== 0) throw failed(`The files could not be read from the disk: ${(await said) || `tar ended with ${code ?? 'no exit code'}`}`);
          return result;
        } finally {
          signal?.removeEventListener('abort', stop);
        }
      },
      empty: async () => {
        const emptied = await run(['find', MOUNT, '-mindepth', '1', '-delete']);
        const left = await run(['ls', '-A', MOUNT]);
        if (left.code !== 0 || left.stdout.length > 0) throw failed(`The disk could not be emptied: ${(emptied.stderr || left.stderr || left.stdout).split('\n').slice(0, 3).join(' ')}`);
      },
      unpack: async (tar, bytes) => {
        // An exec cannot say that its input is over on every cluster: `head` stops reading at the size the archive has.
        const exec = await start(['sh', '-c', `head -c ${bytes} | tar -C / -xpf - --numeric-owner`], true);
        const said = collect(exec.stderr);
        exec.stdout.resume();
        let sent = 0;
        const sink = new Writable({
          write: (chunk: Buffer, _encoding, done) => {
            sent += chunk.length;
            exec.write(chunk, done);
          },
        });
        try {
          await pipeline(tar, sink);
        } catch (error) {
          exec.close();
          throw error;
        }
        exec.end();
        let late = false;
        const timer = setTimeout(() => {
          late = true;
          exec.close();
        }, SETTLE_MS);
        const code = await exec.exit;
        clearTimeout(timer);
        if (sent !== bytes || late) throw failed(`The archive has ${sent} bytes where ${bytes} were saved`);
        if (code !== 0) throw failed(`The files could not be written to the disk: ${(await said) || `tar ended with ${code ?? 'no exit code'}`}`);
      },
    };
  }
}

/** The name a helper pod of a volume begins with. */
export const diskHelperName = (kind: 'volume' | 'check', volumeId: string): string => `ploy-${kind}-${idPart(volumeId, 10).toLowerCase()}`;
