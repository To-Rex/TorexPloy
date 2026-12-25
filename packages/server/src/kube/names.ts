/**
 * Names of every Kubernetes object the platform owns.
 *
 * Derived, never stored, like the Docker names: the platform finds its own
 * objects again after a crash, and they carry the same `ploy.*` labels.
 */
import { LABEL_APP, LABEL_MANAGED, LABEL_PROJECT, LABEL_TEAM, idPart } from '../docker/naming.ts';

export const SYSTEM_NAMESPACE = 'torexploy';
export const PROXY_NAME = 'ploy-proxy';
export const PROXY_DATA_CLAIM = 'ploy-proxy-data';
export const ISOLATION_POLICY = 'ploy-isolate';
export const FIELD_MANAGER = 'torexploy';
export const APP_CONTAINER = 'app';
export const APP_PORT_NAME = 'http';

/** On the system namespace: which panel and which server row the cluster belongs to. */
export const ANNOTATION_INSTALLATION = 'ploy.installation';
export const ANNOTATION_SERVER = 'ploy.server';
/** On an object whose content is derived: the hash of what it holds, so it is rewritten only when that changed. */
export const ANNOTATION_HASH = 'ploy.hash';

const DNS_LABEL = /^[a-z]([-a-z0-9]{0,61}[a-z0-9])?$/;

export function projectNamespace(projectId: string): string {
  return `ploy-${idPart(projectId)}`;
}

/** The name of an application's Deployment, Service and autoscaler: its slug, so `http://<slug>:<port>` works as on Docker. */
export function kubeName(app: { id: string; slug: string }): string {
  // A Service name must start with a letter and a slug may start with a digit; the id keeps the fallback apart from a real slug.
  return DNS_LABEL.test(app.slug) ? app.slug : `app-${app.slug}-${idPart(app.id, 6)}`;
}

/** One Secret per deployment: it is immutable, and a rollback gets the environment of its own time. */
export function envSecret(app: { id: string; slug: string }, deploymentId: string): string {
  return `${kubeName(app)}-env-${idPart(deploymentId, 8)}`;
}

export function pullSecret(app: { id: string; slug: string }): string {
  return `${kubeName(app)}-pull`;
}

/** The claim of a volume's disk, and its name in the pod: from the volume's id, since its own name may hold what a cluster does not take. */
export function diskClaim(volume: { id: string }): string {
  return volume.id.toLowerCase().replaceAll('_', '-');
}

/** What a volume asks for when it names no size. */
export const DISK_GB = 10;

/** A volume of an application as its cluster has it: a claim for a disk, and where the pods see it. */
export interface KubeDisk {
  claim: string;
  mountPath: string;
  sizeGb: number;
}

/** The size is asked for once, when the disk is made. */
export function kubeDisks(stores: { volumes: { listForApplication(id: string): { id: string; mountPath: string; sizeGb: number | null }[] } }, app: { id: string }): KubeDisk[] {
  return stores.volumes.listForApplication(app.id).map((volume) => ({ claim: diskClaim(volume), mountPath: volume.mountPath, sizeGb: volume.sizeGb ?? DISK_GB }));
}

/** Where the proxy finds an application; a pod's search path completes the name whatever the cluster domain is. */
export function upstreamHost(app: { id: string; slug: string; projectId: string }): string {
  return `${kubeName(app)}.${projectNamespace(app.projectId)}.svc`;
}

export function servicePortName(port: number): string {
  return `p${port}`;
}

export function managedLabels(): Record<string, string> {
  return { [LABEL_MANAGED]: 'true' };
}

export function appLabels(app: { id: string; projectId: string }, teamId: string): Record<string, string> {
  return { [LABEL_MANAGED]: 'true', [LABEL_APP]: app.id, [LABEL_PROJECT]: app.projectId, [LABEL_TEAM]: teamId };
}

/** Docker names an architecture as `uname -m` does, Kubernetes as Go does. */
export function goArch(arch: string): string {
  return ({ x86_64: 'amd64', aarch64: 'arm64', armv7l: 'arm', armhf: 'arm' } as Record<string, string>)[arch] ?? arch;
}

/** The kubelet expands `$(VAR)` and turns `$$` into `$` in a command; doubled, every `$` arrives as it was written. */
export function expandSafe(command: string[]): string[] {
  return command.map((part) => part.replaceAll('$', '$$$$'));
}
