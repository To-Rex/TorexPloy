/**
 * What a pod's status says, in the platform's words.
 *
 * Pure: the rollout, the reconciler and the cluster check all decide on the
 * same reading of a pod, and none of them looks at the raw object.
 */
import { LABEL_DEPLOYMENT } from '../docker/naming.ts';
import { APP_CONTAINER } from './names.ts';
import type { KubePod } from './types.ts';

interface RawState {
  waiting?: { reason?: string };
  running?: { startedAt?: string };
  terminated?: { exitCode?: number; reason?: string };
}

interface RawPod {
  metadata?: { name?: string; uid?: string; creationTimestamp?: string; labels?: Record<string, string> };
  spec?: { nodeName?: string; containers?: { name?: string; image?: string }[] };
  status?: {
    phase?: string;
    conditions?: { type?: string; status?: string; reason?: string }[];
    containerStatuses?: { name?: string; restartCount?: number; state?: RawState; lastState?: RawState }[];
  };
}

export function readPod(raw: unknown): KubePod {
  const pod = raw as RawPod;
  // The application's container; a pod laid out another way (the proxy) is read by its first one.
  const pick = <T extends { name?: string }>(list: T[] | undefined): T | undefined => list?.find((entry) => entry.name === APP_CONTAINER) ?? list?.[0];
  const condition = (type: string) => pod.status?.conditions?.find((entry) => entry.type === type);
  const container = pick(pod.status?.containerStatuses);
  const exit = container?.state?.terminated ?? container?.lastState?.terminated;
  const scheduled = condition('PodScheduled');
  return {
    name: pod.metadata?.name ?? '',
    uid: pod.metadata?.uid ?? '',
    node: pod.spec?.nodeName ?? null,
    phase: pod.status?.phase ?? 'Unknown',
    ready: condition('Ready')?.status === 'True',
    startedAt: container?.state?.running?.startedAt ?? null,
    createdAt: pod.metadata?.creationTimestamp ?? '',
    restartCount: container?.restartCount ?? 0,
    waiting: container?.state?.waiting?.reason ?? null,
    lastExit: exit === undefined ? null : { code: exit.exitCode ?? 0, reason: exit.reason ?? '' },
    deployment: pod.metadata?.labels?.[LABEL_DEPLOYMENT] ?? null,
    unschedulable: scheduled?.status === 'False' && scheduled.reason === 'Unschedulable',
    image: pick(pod.spec?.containers)?.image ?? '',
  };
}

export type PodProblemReason = 'pull_failed' | 'crash' | 'oom' | 'unschedulable';

const PULL_FAILURES = ['ImagePullBackOff', 'ErrImagePull', 'InvalidImageName'];
/** A pod waits for a node while the cluster makes room; only after this long is it a failure. */
const UNSCHEDULABLE_MS = 30_000;

/** Why waiting longer will not make a pod ready; `null` while it may still start, and for a pod that is ready. */
export function podProblem(pod: KubePod, now: number): { reason: PodProblemReason; text: string } | null {
  // Restarts and an old exit stay in the status of a pod that runs well again (a node that rebooted).
  if (pod.ready) return null;
  if (pod.waiting !== null && PULL_FAILURES.includes(pod.waiting)) return { reason: 'pull_failed', text: `The image ${pod.image} could not be pulled (${pod.waiting})` };
  // Before the crash rule: a container killed for its memory restarts too, and this says why.
  if (pod.lastExit?.reason === 'OOMKilled') return { reason: 'oom', text: 'The container was stopped for using more memory than its limit' };
  if (pod.waiting === 'CrashLoopBackOff' || pod.restartCount >= 2) {
    const exit = pod.lastExit === null ? '' : ` (exit code ${pod.lastExit.code})`;
    return { reason: 'crash', text: `The container keeps stopping right after it starts${exit}` };
  }
  if (pod.unschedulable && now - Date.parse(pod.createdAt) >= UNSCHEDULABLE_MS) return { reason: 'unschedulable', text: 'No node of the cluster has room for the pod' };
  return null;
}

const DECIMAL: Record<string, number> = { n: -9, u: -6, m: -3, k: 3, M: 6, G: 9, T: 12, P: 15, E: 18 };
const BINARY: Record<string, number> = { Ki: 10, Mi: 20, Gi: 30, Ti: 40, Pi: 50, Ei: 60 };

/** A Kubernetes quantity as a plain number: CPU in cores (`250m` is 0.25), memory in bytes (`64Mi` is 67108864); 0 for what is not a quantity. */
export function parseQuantity(value: string): number {
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)(n|u|m|k|M|G|T|P|E|Ki|Mi|Gi|Ti|Pi|Ei)?$/.exec(value.trim());
  if (match === null) return 0;
  const number = Number(match[1]);
  const suffix = match[2] ?? '';
  const binary = BINARY[suffix];
  if (binary !== undefined) return number * 2 ** binary;
  const power = DECIMAL[suffix] ?? 0;
  // Dividing is exact where multiplying by 0.001 is not: `100m` is 0.1.
  return power < 0 ? number / 10 ** -power : number * 10 ** power;
}
