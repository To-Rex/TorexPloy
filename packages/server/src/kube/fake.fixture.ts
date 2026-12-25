/**
 * A Kubernetes API server for the tests.
 *
 * Plain HTTP on 127.0.0.1, stateful, and general on purpose: every module that
 * talks to a cluster is tested against this one file, without editing it. It
 * keeps objects of any resource it serves, answers the verbs the client uses
 * (server-side apply included), runs small controllers that turn a Deployment
 * into a ReplicaSet, pods and a status, streams pod logs, speaks the exec
 * channel protocol over WebSocket and serves the metrics API.
 *
 * It refuses what a real API server refuses where a module could get it wrong
 * (a namespace that does not exist, a Service name that starts with a digit,
 * Secret data that is not base64, an immutable field). Where it is simpler
 * than a real cluster, a comment that starts with "simplified:" says how.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, STATUS_CODES, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isIP, type AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { parse } from 'yaml';
import type { KubeAccess } from './types.ts';

// The fake keeps whatever JSON it is given and does not know every kind, so its documents are untyped on purpose.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

/** A stored object, as the API serves it. */
export interface FakeObject {
  apiVersion: string;
  kind: string;
  metadata: {
    name: string;
    namespace?: string;
    uid: string;
    resourceVersion: string;
    generation: number;
    creationTimestamp: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
    ownerReferences?: { apiVersion: string; kind: string; name: string; uid: string; controller?: boolean }[];
    [key: string]: Json;
  };
  spec?: Json;
  status?: Json;
  [key: string]: Json;
}

/** What a test hands to `put`: the server fills in the rest. */
export type FakeInput = { apiVersion?: string; kind: string; metadata: { name: string; namespace?: string; [key: string]: Json }; [key: string]: Json };

export interface FakeCall {
  method: string;
  path: string;
  /** A parameter given more than once (`command` of an exec) keeps its last value here. */
  query: Record<string, string>;
  /** Parsed when it is JSON (or YAML), else the text; `undefined` without a body. */
  body: Json;
  headers: IncomingHttpHeaders;
}

/** `body` is sent as JSON, `text` as plain text. */
export interface FakeAnswer {
  status: number;
  body?: unknown;
  text?: string;
}

/** A test's own answer for a path; `undefined` lets the fake answer as usual. */
export type FakeHandler = (call: FakeCall) => FakeAnswer | undefined | Promise<FakeAnswer | undefined>;

/** How the pods a rule fits go wrong: never ready, image not pulled, crash loop, killed for memory, no node. */
export type PodFault = 'unready' | 'pull' | 'crash' | 'oom' | 'unschedulable';
export type PodMatch = { namespace?: string; deployment?: string; image?: string; labels?: Record<string, string> } | ((pod: FakeObject) => boolean);

export interface FakeUsage {
  cpu: string;
  memory: string;
}

/** One exec, as the server side of it. */
export interface FakeExecSession {
  namespace: string;
  pod: string;
  container: string | undefined;
  command: string[];
  tty: boolean;
  stdin: boolean;
  /** The channel protocol the upgrade settled on. */
  protocol: string;
  /** What arrived on stdin, frame by frame. */
  input: Buffer[];
  resizes: { cols: number; rows: number }[];
  /** The client closed stdin, which only protocol v5 can say. */
  inputEnded: boolean;
  closed: boolean;
  onInput: ((data: Buffer) => void) | null;
  onInputEnd: (() => void) | null;
  stdout(data: string | Buffer): void;
  /** With a tty there is one output, so this arrives where `stdout` does. */
  stderr(data: string | Buffer): void;
  /** Ends the command: the status frame, then the connection, as the API server does. */
  exit(code: number): void;
  /** Ends it with a failure that is not an exit code: a command that could not be started. */
  fail(message: string): void;
  /** Cuts the connection without a status. */
  drop(): void;
}

export interface FakeExecResult {
  stdout?: string;
  stderr?: string;
  code?: number;
}

/** Plays the command. A result ends the session with it; nothing returned leaves the session open for the handler to drive. */
export type FakeExecHandler = (session: FakeExecSession) => FakeExecResult | void | Promise<FakeExecResult | void>;

export interface FakeNodeOptions {
  ready?: boolean;
  /** In Go's words: `amd64`, `arm64`. */
  arch?: string;
  controlPlane?: boolean;
  cpus?: number;
  memory?: string;
  address?: string;
  labels?: Record<string, string>;
}

export interface FakeClusterOptions {
  /** `gitVersion` of the API server. */
  version?: string;
  /** How many ready nodes the cluster starts with (the first is the control plane); default 1. */
  nodes?: number;
  /** Whether a default StorageClass exists; default true. */
  storageClass?: boolean;
  /** How often the controllers run by themselves, in ms (default 20); 0 leaves them to `tick()` and `settle()`. */
  tickMs?: number;
}

interface Resource {
  group: string;
  version: string;
  name: string;
  kind: string;
  namespaced: boolean;
}

const SERVED: [group: string, version: string, name: string, kind: string, namespaced: boolean][] = [
  ['', 'v1', 'namespaces', 'Namespace', false],
  ['', 'v1', 'nodes', 'Node', false],
  ['', 'v1', 'persistentvolumes', 'PersistentVolume', false],
  ['', 'v1', 'pods', 'Pod', true],
  ['', 'v1', 'services', 'Service', true],
  ['', 'v1', 'configmaps', 'ConfigMap', true],
  ['', 'v1', 'secrets', 'Secret', true],
  ['', 'v1', 'persistentvolumeclaims', 'PersistentVolumeClaim', true],
  ['', 'v1', 'serviceaccounts', 'ServiceAccount', true],
  ['', 'v1', 'events', 'Event', true],
  ['', 'v1', 'endpoints', 'Endpoints', true],
  ['apps', 'v1', 'deployments', 'Deployment', true],
  ['apps', 'v1', 'replicasets', 'ReplicaSet', true],
  ['apps', 'v1', 'daemonsets', 'DaemonSet', true],
  ['apps', 'v1', 'statefulsets', 'StatefulSet', true],
  ['autoscaling', 'v2', 'horizontalpodautoscalers', 'HorizontalPodAutoscaler', true],
  ['networking.k8s.io', 'v1', 'networkpolicies', 'NetworkPolicy', true],
  ['networking.k8s.io', 'v1', 'ingresses', 'Ingress', true],
  ['discovery.k8s.io', 'v1', 'endpointslices', 'EndpointSlice', true],
  ['storage.k8s.io', 'v1', 'storageclasses', 'StorageClass', false],
  ['rbac.authorization.k8s.io', 'v1', 'clusterroles', 'ClusterRole', false],
  ['rbac.authorization.k8s.io', 'v1', 'clusterrolebindings', 'ClusterRoleBinding', false],
  ['authorization.k8s.io', 'v1', 'selfsubjectaccessreviews', 'SelfSubjectAccessReview', false],
  // k3s serves v1beta1 only, so that is what a client has to find here.
  ['metrics.k8s.io', 'v1beta1', 'pods', 'PodMetrics', true],
  ['metrics.k8s.io', 'v1beta1', 'nodes', 'NodeMetrics', false],
];

const REASONS: Record<number, string> = {
  400: 'BadRequest',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'NotFound',
  409: 'Conflict',
  415: 'UnsupportedMediaType',
  422: 'Invalid',
  429: 'TooManyRequests',
  500: 'InternalError',
  503: 'ServiceUnavailable',
};

const APPLY = 'application/apply-patch+yaml';
const MERGE_PATCH = 'application/merge-patch+json';
const JSON_PATCH = 'application/json-patch+json';
const REVISION = 'deployment.kubernetes.io/revision';
const TEMPLATE_HASH = 'pod-template-hash';
const DEFAULT_CLASS = 'storageclass.kubernetes.io/is-default-class';
/** The letters Kubernetes makes generated names from: no vowels, so no words. */
const NAME_ALPHABET = 'bcdfghjklmnpqrstvwxz2456789';
const SCALABLE = ['Deployment', 'ReplicaSet', 'StatefulSet'];

function failure(status: number, message: string, reason = REASONS[status] ?? 'InternalError'): FakeAnswer {
  return { status, body: { kind: 'Status', apiVersion: 'v1', metadata: {}, status: 'Failure', message, reason, code: status } };
}

const UNHANDLED = failure(404, 'fake cluster: unhandled');
const ok = (body: unknown): FakeAnswer => ({ status: 200, body });

/** Thrown anywhere below a request to answer it with a refusal. */
class Refused extends Error {
  readonly answer: FakeAnswer;

  constructor(answer: FakeAnswer) {
    super('refused');
    this.answer = answer;
  }
}

function isPlain(value: unknown): value is Record<string, Json> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const clone = <T>(value: T): T => structuredClone(value);
const matches = (pattern: string | RegExp, path: string): boolean => (typeof pattern === 'string' ? pattern === path : pattern.test(path));
const apiVersion = (resource: Resource): string => (resource.group === '' ? resource.version : `${resource.group}/${resource.version}`);
/** A resource the way the API names it in a message: `pods`, `deployments.apps`. */
const plural = (resource: Resource): string => (resource.group === '' ? resource.name : `${resource.name}.${resource.group}`);
const missing = (resource: Resource, name: string): FakeAnswer => failure(404, `${plural(resource)} "${name}" not found`);
const isReady = (pod: FakeObject): boolean => (pod.status?.conditions ?? []).some((entry: Json) => entry.type === 'Ready' && entry.status === 'True');
const ownerRef = (owner: FakeObject) => ({ apiVersion: owner.apiVersion, kind: owner.kind, name: owner.metadata.name, uid: owner.metadata.uid, controller: true, blockOwnerDeletion: true });
const ownedBy = (object: FakeObject, owner: FakeObject): boolean => (object.metadata.ownerReferences ?? []).some((ref) => ref.uid === owner.metadata.uid);

function generated(length: number, bytes: Uint8Array = randomBytes(length)): string {
  return Array.from(bytes.subarray(0, length), (byte) => NAME_ALPHABET[byte % NAME_ALPHABET.length]).join('');
}

/** `25%` or a number, of `total`. */
function share(value: unknown, total: number, round: (value: number) => number): number {
  return typeof value === 'string' && value.endsWith('%') ? round((Number(value.slice(0, -1)) / 100) * total) : Number(value);
}

/** The fields of a document as an apply sees them: a map is walked, a list or a value is one field. */
function leaves(value: Json, path: string[] = [], out = new Map<string, string>()): Map<string, string> {
  if (isPlain(value) && Object.keys(value).length > 0) {
    for (const [key, item] of Object.entries(value)) leaves(item, [...path, key], out);
  } else if (path.length > 0) {
    out.set(JSON.stringify(path), JSON.stringify(value));
  }
  return out;
}

function unset(target: Json, path: string[]): void {
  const [key, ...rest] = path;
  if (key === undefined || !isPlain(target) || !(key in target)) return;
  if (rest.length === 0) {
    delete target[key];
    return;
  }
  unset(target[key], rest);
  // A map that lost its last entry goes with it, as `labels` or `nodeSelector` do in the API.
  if (isPlain(target[key]) && Object.keys(target[key]).length === 0) delete target[key];
}

/** simplified: a list is replaced as a whole. The API merges some lists by key (containers by name, ports by port and protocol), which shows only when two writers share a list. */
function merge(target: Record<string, Json>, source: Record<string, Json>): void {
  for (const [key, value] of Object.entries(source)) {
    if (isPlain(value) && isPlain(target[key])) merge(target[key], value);
    else target[key] = clone(value);
  }
}

/** simplified: a `null` in an apply counts as a field left out. */
function withoutNulls(value: Json): Json {
  if (!isPlain(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== null).map(([key, item]) => [key, withoutNulls(item)]));
}

/** RFC 7386. */
function mergePatch(target: Json, patch: Json): Json {
  if (!isPlain(patch)) return patch;
  const out: Record<string, Json> = isPlain(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete out[key];
    else out[key] = mergePatch(out[key], value);
  }
  return out;
}

/** RFC 6902: `add`, `remove`, `replace` and `test`. */
function jsonPatch(document: Json, operations: Json): Json {
  const bad = (text: string): never => {
    throw new Refused(failure(422, `the server rejected our request due to an error in our request: ${text}`));
  };
  if (!Array.isArray(operations)) bad('a JSON patch is a list of operations');
  for (const operation of operations as Json[]) {
    const path: string[] = String(operation.path ?? '')
      .split('/')
      .slice(1)
      .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'));
    const last = path.pop();
    if (last === undefined) bad('the path of an operation is empty');
    let parent = document;
    for (const part of path) {
      parent = parent?.[part];
      if (parent === undefined || parent === null) bad(`the path ${operation.path} does not exist`);
    }
    const key = last as string;
    const index = Array.isArray(parent) ? (key === '-' ? parent.length : Number(key)) : -1;
    const exists = Array.isArray(parent) ? index < parent.length : key in parent;
    if (operation.op === 'add') {
      if (Array.isArray(parent)) parent.splice(index, 0, operation.value);
      else parent[key] = operation.value;
    } else if (operation.op === 'replace' || operation.op === 'remove' || operation.op === 'test') {
      if (!exists) bad(`the path ${operation.path} does not exist`);
      if (operation.op === 'test') {
        if (!isDeepStrictEqual(Array.isArray(parent) ? parent[index] : parent[key], operation.value)) bad(`the test of ${operation.path} failed`);
      } else if (operation.op === 'replace') {
        if (Array.isArray(parent)) parent[index] = operation.value;
        else parent[key] = operation.value;
      } else if (Array.isArray(parent)) {
        parent.splice(index, 1);
      } else {
        delete parent[key];
      }
    } else {
      bad(`the operation ${String(operation.op)} is not served`);
    }
  }
  return document;
}

/** `a=b,c!=d,e,!f`. simplified: no set-based terms (`in`, `notin`): they are refused rather than misread. */
function labelSelector(text: string | undefined): (labels: Record<string, string>) => boolean {
  if (text === undefined || text.trim() === '') return () => true;
  if (/[()]/.test(text)) throw new Refused(failure(400, 'fake cluster: set-based label selectors are not served'));
  const terms = text.split(',').map((term) => {
    const match = /^(!)?\s*([^=!\s]+)\s*(?:(==|=|!=)\s*(.*))?$/.exec(term.trim());
    if (match === null) throw new Refused(failure(400, `unable to parse requirement: ${term}`));
    const [, not, key = '', operator, value = ''] = match;
    if (operator === undefined) return (labels: Record<string, string>) => (key in labels) !== (not === '!');
    return (labels: Record<string, string>) => (labels[key] === value.trim()) !== (operator === '!=');
  });
  return (labels) => terms.every((term) => term(labels));
}

/** Only the fields the API itself can select by; anything else is refused there too. */
function fieldSelector(text: string | undefined, resource: Resource): (object: FakeObject) => boolean {
  if (text === undefined || text.trim() === '') return () => true;
  const served = ['metadata.name', 'metadata.namespace', ...(resource.kind === 'Pod' ? ['spec.nodeName', 'status.phase'] : [])];
  const terms = text.split(',').map((term) => {
    const match = /^([^=!]+)(==|=|!=)(.*)$/.exec(term.trim());
    const field = match?.[1]?.trim() ?? '';
    if (match === null || !served.includes(field)) throw new Refused(failure(400, `field label not supported: ${field === '' ? term : field}`));
    const read = (object: FakeObject): unknown => field.split('.').reduce<Json>((value, part) => value?.[part], object);
    return (object: FakeObject) => (String(read(object) ?? '') === (match[3] ?? '').trim()) !== (match[2] === '!=');
  });
  return (object) => terms.every((term) => term(object));
}

export class FakeCluster {
  // ------------------------------------------------------------------ what a test sets

  /** When set, every request needs `Authorization: Bearer <token>` and gets a 401 without it. */
  token: string | null = null;
  /** The answer to a SelfSubjectAccessReview. */
  allowed = true;
  /** Whether `metrics.k8s.io` is served at all. */
  metrics = true;
  /** The address a Service of type LoadBalancer is given: an IP, a host name, or `null` for a load balancer that never comes. */
  loadBalancer: string | null | ((service: FakeObject) => string | null) = '203.0.113.10';
  /** Every answer waits this long first. */
  delayMs = 0;
  /** The exec protocols the server speaks, the one it prefers first; `['v4.channel.k8s.io']` is a cluster older than 1.30. */
  execProtocols = ['v5.channel.k8s.io', 'v4.channel.k8s.io'];
  /** Plays every exec; the default command prints nothing and exits 0. */
  exec: FakeExecHandler = () => ({ code: 0 });
  /** What the metrics API reports; `null` leaves a pod or a node out, as one without a sample is. */
  usage: { pod: (pod: FakeObject) => FakeUsage | null; node: (node: FakeObject) => FakeUsage | null } = { pod: () => null, node: () => null };

  // ------------------------------------------------------------------ what a test reads

  /** Every request that arrived, upgrades included, in order. */
  readonly calls: FakeCall[] = [];
  /** Every exec that was opened, in order. */
  readonly execs: FakeExecSession[] = [];
  /** `http://127.0.0.1:<port>`, once it listens. */
  url = '';

  private readonly gitVersion: string;
  private readonly tickMs: number;
  private readonly server: Server;
  private readonly sockets = new WebSocketServer({ noServer: true, handleProtocols: (offered) => this.execProtocols.find((protocol) => offered.has(protocol)) ?? false });
  private readonly resources: Resource[] = SERVED.map(([group, version, name, kind, namespaced]) => ({ group, version, name, kind, namespaced }));
  private readonly objects = new Map<string, FakeObject>();
  /** Per object, the fields each field manager applied. */
  private readonly owners = new Map<string, Map<string, Set<string>>>();
  private readonly hooks: { method: string; path: string | RegExp; handler: FakeHandler }[] = [];
  private readonly failures: { path: string | RegExp; status: number; times: number; method: string | undefined; message: string }[] = [];
  private readonly faults: { kind: PodFault; match: (pod: FakeObject) => boolean }[] = [];
  private readonly logLines = new Map<string, { time: string; text: string }[]>();
  private readonly followers = new Map<string, Set<{ res: ServerResponse; stamped: boolean }>>();
  /** Where the controllers left each object: its state, the status they worked out, its restarts, its progress. */
  private readonly stages = new Map<string, string>();
  private readonly derived = new Map<string, Json>();
  private readonly restarts = new Map<string, number>();
  private readonly progress = new Map<string, { signature: string; at: number }>();
  private readonly settled = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private revision = 0;
  /** Versions spent on a crash loop's restarts: they change objects for ever, so `settle` does not wait for them. */
  private noise = 0;
  private addresses = 0;

  constructor(options: FakeClusterOptions = {}) {
    this.gitVersion = options.version ?? 'v1.37.4+k3s1';
    this.tickMs = options.tickMs ?? 20;
    this.server = createServer((req, res) => void this.serve(req, res).catch(() => res.destroy()));
    this.server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => void this.upgrade(req, socket, head).catch(() => socket.destroy()));
    for (const name of ['default', 'kube-system']) this.put({ kind: 'Namespace', metadata: { name }, status: { phase: 'Active' } });
    for (let index = 0; index < (options.nodes ?? 1); index++) this.addNode(`node-${index + 1}`, { controlPlane: index === 0 });
    if (options.storageClass !== false) {
      // As on k3s: one default class, whose volumes live on a node and are made when a pod first needs them.
      this.put({ kind: 'StorageClass', metadata: { name: 'local-path', annotations: { [DEFAULT_CLASS]: 'true' } }, provisioner: 'rancher.io/local-path', reclaimPolicy: 'Delete', volumeBindingMode: 'WaitForFirstConsumer' });
    }
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    if (this.tickMs > 0) {
      this.timer = setInterval(() => this.tick(), this.tickMs);
      this.timer.unref();
    }
  }

  /** How a `KubeClient` reaches this cluster, the token included when one is required. */
  get access(): KubeAccess {
    return this.token === null ? { server: this.url } : { server: this.url, token: this.token };
  }

  async close(): Promise<void> {
    if (this.timer !== null) clearInterval(this.timer);
    for (const client of this.sockets.clients) client.terminate();
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  // ------------------------------------------------------------------ the store, for a test

  /** Serves one more resource, for a kind this file does not list. */
  register(group: string, version: string, name: string, kind: string, namespaced: boolean): void {
    this.resources.push({ group, version, name, kind, namespaced });
  }

  /** A stored object by kind. It is the live object: what a test changes in it (a status, say) is what the API serves. */
  find(kind: string, namespace: string | null, name: string): FakeObject | undefined {
    return this.objects.get(this.key(this.byKind(kind), namespace ?? undefined, name));
  }

  /** The objects of a kind, in one namespace or in all, ordered as the API lists them. */
  all(kind: string, namespace?: string): FakeObject[] {
    return this.stored(this.byKind(kind), namespace);
  }

  /** Stores an object as it is given, status included, past the checks of the API: what a test sets up or changes by hand. */
  put(object: FakeInput): FakeObject {
    const resource = this.byKind(object.kind);
    const next = clone(object) as FakeObject;
    next.apiVersion = apiVersion(resource);
    if (!resource.namespaced) delete next.metadata.namespace;
    return this.keep(resource, next, this.objects.get(this.key(resource, next.metadata.namespace, next.metadata.name)));
  }

  /** Takes an object away, and what it owns with it. */
  remove(kind: string, namespace: string | null, name: string): void {
    const object = this.find(kind, namespace, name);
    if (object !== undefined) this.drop(object);
  }

  addNode(name: string, options: FakeNodeOptions = {}): FakeObject {
    const index = this.all('Node').length;
    const arch = options.arch ?? 'amd64';
    return this.put({
      kind: 'Node',
      metadata: {
        name,
        labels: {
          'kubernetes.io/hostname': name,
          'kubernetes.io/arch': arch,
          'kubernetes.io/os': 'linux',
          ...(options.controlPlane === true ? { 'node-role.kubernetes.io/control-plane': 'true' } : {}),
          ...options.labels,
        },
      },
      spec: { podCIDR: `10.42.${index}.0/24`, podCIDRs: [`10.42.${index}.0/24`] },
      status: {
        capacity: { cpu: String(options.cpus ?? 4), memory: options.memory ?? '8145440Ki', pods: '110' },
        allocatable: { cpu: String(options.cpus ?? 4), memory: options.memory ?? '8145440Ki', pods: '110' },
        conditions: [{ type: 'Ready', status: options.ready === false ? 'False' : 'True', reason: options.ready === false ? 'KubeletNotReady' : 'KubeletReady', lastTransitionTime: new Date().toISOString() }],
        addresses: [
          { type: 'InternalIP', address: options.address ?? `10.0.0.${index + 1}` },
          { type: 'Hostname', address: name },
        ],
        nodeInfo: { architecture: arch, operatingSystem: 'linux', kubeletVersion: this.gitVersion, osImage: 'Fake Linux', kernelVersion: '6.8.0', containerRuntimeVersion: 'containerd://2.3.8-k3s1' },
      },
    });
  }

  // ------------------------------------------------------------------ what a test makes go wrong

  /** Makes the pods that fit go wrong; every condition of `where` has to hold, and none means every pod. The returned function lifts it. */
  fault(kind: PodFault, where: PodMatch = {}): () => void {
    const match =
      typeof where === 'function'
        ? where
        : (pod: FakeObject): boolean =>
            (where.namespace === undefined || pod.metadata.namespace === where.namespace) &&
            (where.deployment === undefined || this.deploymentOf(pod)?.metadata.name === where.deployment) &&
            (where.image === undefined || (pod.spec?.containers ?? []).some((container: Json) => container.image === where.image)) &&
            Object.entries(where.labels ?? {}).every(([key, value]) => pod.metadata.labels?.[key] === value);
    const rule = { kind, match };
    this.faults.push(rule);
    return () => {
      const index = this.faults.indexOf(rule);
      if (index >= 0) this.faults.splice(index, 1);
    };
  }

  /** The next `times` requests to a path (the exact path, or a pattern) answer `status` instead of being served. */
  failNext(path: string | RegExp, status: number, options: { times?: number; method?: string; message?: string } = {}): void {
    this.failures.push({ path, status, times: options.times ?? 1, method: options.method, message: options.message ?? `fake cluster: asked to answer ${status}` });
  }

  /** A test's own handler for a path the fake does not know, or answers differently. It runs before the fake's own answer. */
  on(method: string, path: string | RegExp, handler: FakeHandler): void {
    this.hooks.push({ method, path, handler });
  }

  // ------------------------------------------------------------------ logs

  /** Adds a line to a pod's log; a stream that follows the pod gets it at once. */
  log(namespace: string, pod: string, text: string, time = new Date().toISOString()): void {
    const key = `${namespace}/${pod}`;
    const line = { time, text };
    this.logLines.set(key, [...(this.logLines.get(key) ?? []), line]);
    for (const follower of this.followers.get(key) ?? []) follower.res.write(`${follower.stamped ? `${time} ` : ''}${text}\n`);
  }

  /** Ends the streams that follow a pod's log, as a container that stopped does. */
  endLogs(namespace: string, pod: string): void {
    for (const follower of this.followers.get(`${namespace}/${pod}`) ?? []) follower.res.end();
  }

  // ------------------------------------------------------------------ the controllers

  /**
   * One pass of the controllers: Deployments, ReplicaSets, volume claims, pods, load balancers.
   * A pod takes two passes from nothing to ready, a rollout a few. Answers whether anything moved.
   *
   * A status is written only when what the controllers work out differs from what they worked out
   * last time, so a status a test sets by hand stays until the object's state moves on.
   */
  tick(): boolean {
    const before = this.revision - this.noise;
    for (const deployment of this.all('Deployment')) this.rollOut(deployment);
    for (const set of this.all('ReplicaSet')) this.replicate(set);
    this.bindClaims();
    for (const pod of this.all('Pod')) this.runPod(pod);
    for (const set of this.all('ReplicaSet')) {
      const pods = this.podsOf(set);
      const ready = pods.filter(isReady).length;
      this.derive(set, { replicas: pods.length, ...(ready > 0 ? { readyReplicas: ready, availableReplicas: ready } : {}), observedGeneration: set.metadata.generation });
    }
    for (const deployment of this.all('Deployment')) this.derive(deployment, this.deploymentStatus(deployment));
    for (const service of this.all('Service')) {
      const address = service.spec?.type !== 'LoadBalancer' ? null : typeof this.loadBalancer === 'function' ? this.loadBalancer(service) : this.loadBalancer;
      this.derive(service, { loadBalancer: address === null ? {} : { ingress: [isIP(address) === 0 ? { hostname: address } : { ip: address, ipMode: 'VIP' }] } });
    }
    return this.revision - this.noise !== before;
  }

  /** Runs the controllers until nothing moves any more: a rollout from its start to its end, or to where it is stuck. */
  settle(limit = 100): void {
    for (let pass = 0; pass < limit && this.tick(); pass++);
  }

  private rollOut(deployment: FakeObject): void {
    const spec = deployment.spec;
    const { name, namespace } = deployment.metadata;
    const desired: number = spec.replicas ?? 1;
    const hash = generated(10, createHash('sha256').update(JSON.stringify(spec.template)).digest());
    const sets = this.all('ReplicaSet', namespace).filter((set) => ownedBy(set, deployment));
    const newest = Math.max(0, ...sets.map((set) => Number(set.metadata.annotations?.[REVISION] ?? 0)));
    let current = sets.find((set) => set.metadata.labels?.[TEMPLATE_HASH] === hash);
    if (current === undefined) {
      const labels = { ...spec.template?.metadata?.labels, [TEMPLATE_HASH]: hash };
      current = this.put({
        kind: 'ReplicaSet',
        metadata: { name: `${name}-${hash}`, namespace, labels, annotations: { [REVISION]: String(newest + 1) }, ownerReferences: [ownerRef(deployment)] },
        spec: { replicas: 0, selector: { matchLabels: { ...spec.selector?.matchLabels, [TEMPLATE_HASH]: hash } }, template: { ...clone(spec.template), metadata: { ...spec.template?.metadata, labels } } },
      });
      sets.push(current);
      this.settled.delete(deployment.metadata.uid);
    } else if (Number(current.metadata.annotations?.[REVISION]) !== newest) {
      // A template that comes back (a rollback) gets its old ReplicaSet again, which becomes the newest revision.
      current.metadata.annotations = { ...current.metadata.annotations, [REVISION]: String(newest + 1) };
      this.touch(current);
      this.settled.delete(deployment.metadata.uid);
    }
    const revision = current.metadata.annotations?.[REVISION] ?? '1';
    if (deployment.metadata.annotations?.[REVISION] !== revision) {
      deployment.metadata.annotations = { ...deployment.metadata.annotations, [REVISION]: revision };
      this.touch(deployment);
    }

    const old = sets.filter((set) => set !== current).sort((a, b) => Number(a.metadata.annotations?.[REVISION]) - Number(b.metadata.annotations?.[REVISION]));
    const scale = (set: FakeObject, replicas: number): void => {
      if (set.spec.replicas === replicas) return;
      set.spec.replicas = replicas;
      set.metadata.generation += 1;
      this.touch(set);
    };
    if (spec.strategy?.type === 'Recreate') {
      for (const set of old) scale(set, 0);
      // The new pods start only when the old ones are gone.
      if (old.every((set) => this.podsOf(set).length === 0)) scale(current, desired);
    } else {
      const surge = share(spec.strategy?.rollingUpdate?.maxSurge ?? '25%', desired, Math.ceil);
      const total = (): number => sets.reduce((sum, set) => sum + (set.spec.replicas as number), 0);
      if (current.spec.replicas > desired) scale(current, desired);
      else scale(current, current.spec.replicas + Math.max(0, Math.min(desired - current.spec.replicas, desired + surge - total())));
      // Old pods go only as far as enough pods stay available: a new version that never gets ready keeps the old one running.
      // simplified: old pods that are themselves not ready are not removed first.
      let spare = total() - (desired - this.maxUnavailable(deployment)) - (current.spec.replicas - this.podsOf(current).filter(isReady).length);
      for (const set of old) {
        const cut = Math.max(0, Math.min(set.spec.replicas, spare));
        scale(set, set.spec.replicas - cut);
        spare -= cut;
      }
    }
    const idle = old.filter((set) => set.spec.replicas === 0 && this.podsOf(set).length === 0);
    for (const set of idle.slice(0, Math.max(0, idle.length - (spec.revisionHistoryLimit ?? 10)))) this.drop(set);
  }

  private maxUnavailable(deployment: FakeObject): number {
    const desired: number = deployment.spec.replicas ?? 1;
    if (deployment.spec.strategy?.type === 'Recreate' || desired === 0) return 0;
    const rolling = deployment.spec.strategy?.rollingUpdate;
    const unavailable = share(rolling?.maxUnavailable ?? '25%', desired, Math.floor);
    // Both at zero would never move; the API refuses that, and the controller's own fallback is one.
    return Math.min(desired, unavailable === 0 && share(rolling?.maxSurge ?? '25%', desired, Math.ceil) === 0 ? 1 : unavailable);
  }

  private replicate(set: FakeObject): void {
    const pods = this.podsOf(set);
    const template = set.spec.template ?? {};
    for (let count = pods.length; count < set.spec.replicas; count++) {
      this.put({
        kind: 'Pod',
        metadata: {
          name: `${set.metadata.name}-${generated(5)}`,
          generateName: `${set.metadata.name}-`,
          namespace: set.metadata.namespace,
          labels: { ...template.metadata?.labels },
          ...(template.metadata?.annotations === undefined ? {} : { annotations: { ...template.metadata.annotations } }),
          ownerReferences: [ownerRef(set)],
        },
        spec: clone(template.spec ?? {}),
        status: { phase: 'Pending' },
      });
    }
    // The ones that do not serve go first, then the youngest.
    const doomed = [...pods].sort((a, b) => Number(isReady(a)) - Number(isReady(b)) || b.metadata.creationTimestamp.localeCompare(a.metadata.creationTimestamp));
    for (const pod of doomed.slice(0, Math.max(0, pods.length - set.spec.replicas))) this.drop(pod);
  }

  private bindClaims(): void {
    const classes = this.all('StorageClass');
    for (const claim of this.all('PersistentVolumeClaim')) {
      // A bound claim stays bound, whatever happens to its class.
      if (claim.status?.phase === 'Bound') continue;
      const wanted = claim.spec?.storageClassName;
      const storage = classes.find((entry) => (wanted === undefined ? entry.metadata.annotations?.[DEFAULT_CLASS] === 'true' : entry.metadata.name === wanted));
      const used = this.all('Pod', claim.metadata.namespace).some((pod) => (pod.spec?.volumes ?? []).some((volume: Json) => volume.persistentVolumeClaim?.claimName === claim.metadata.name));
      if (storage === undefined || (storage.volumeBindingMode === 'WaitForFirstConsumer' && !used)) {
        this.derive(claim, { phase: 'Pending' });
        continue;
      }
      claim.spec = { ...claim.spec, storageClassName: storage.metadata.name, volumeName: `pvc-${claim.metadata.uid}` };
      this.derive(claim, { phase: 'Bound', accessModes: claim.spec.accessModes, capacity: { storage: claim.spec.resources?.requests?.storage } });
    }
  }

  private runPod(pod: FakeObject): void {
    const uid = pod.metadata.uid;
    const fault = this.faults.find((rule) => rule.match(pod))?.kind;
    const now = new Date().toISOString();
    if (pod.spec?.nodeName === undefined) {
      const claims: string[] = (pod.spec?.volumes ?? []).flatMap((volume: Json) => (volume.persistentVolumeClaim?.claimName === undefined ? [] : [volume.persistentVolumeClaim.claimName]));
      const bound = claims.every((claim) => this.find('PersistentVolumeClaim', pod.metadata.namespace ?? null, claim)?.status?.phase === 'Bound');
      const node = fault === 'unschedulable' || !bound ? undefined : this.nodeFor(pod);
      if (node === undefined) {
        const message = bound ? `0/${this.all('Node').length} nodes are available` : 'pod has unbound immediate PersistentVolumeClaims';
        this.stage(pod, 'unschedulable', () => ({ phase: 'Pending', conditions: [{ type: 'PodScheduled', status: 'False', reason: 'Unschedulable', message, lastTransitionTime: now }] }));
        return;
      }
      pod.spec = { ...pod.spec, nodeName: node.metadata.name };
      this.stage(pod, 'creating', () => this.podStatus(pod, 'Pending', { waiting: { reason: 'ContainerCreating' } }, false));
      return;
    }
    const stage = this.stages.get(uid) ?? '';
    if (fault === 'pull') {
      // The kubelet tries, fails, and from then on waits longer and longer between tries.
      const reason = stage.startsWith('pull') ? 'ImagePullBackOff' : 'ErrImagePull';
      const image: string = pod.spec.containers?.[0]?.image ?? '';
      this.stage(pod, `pull:${reason}`, () => this.podStatus(pod, 'Pending', { waiting: { reason, message: reason === 'ErrImagePull' ? `failed to pull and unpack image "${image}": not found` : `Back-off pulling image "${image}"` } }, false));
    } else if (fault === 'crash' || fault === 'oom') {
      const restarts = (this.restarts.get(uid) ?? 0) + 1;
      this.restarts.set(uid, restarts);
      const terminated = fault === 'oom' ? { exitCode: 137, reason: 'OOMKilled' } : { exitCode: 1, reason: 'Error' };
      const status = (): Json =>
        this.podStatus(pod, 'Running', { waiting: { reason: 'CrashLoopBackOff', message: `back-off restarting failed container in pod ${pod.metadata.name}` } }, false, { terminated: { ...terminated, startedAt: now, finishedAt: now } });
      this.stage(pod, `${fault}:${restarts}`, status, restarts > 1);
    } else {
      // A container that runs keeps the time it started at, whether or not it is ready yet.
      const startedAt: string = pod.status?.containerStatuses?.[0]?.state?.running?.startedAt ?? now;
      this.stage(pod, fault === 'unready' ? 'unready' : 'running', () => this.podStatus(pod, 'Running', { running: { startedAt } }, fault !== 'unready'));
    }
  }

  /** simplified: the node selector is the only thing that keeps a pod off a ready node (no taints, no resources); among those that fit, the emptiest wins. */
  private nodeFor(pod: FakeObject): FakeObject | undefined {
    const pods = this.all('Pod');
    const load = (node: FakeObject): number => pods.filter((other) => other.spec?.nodeName === node.metadata.name).length;
    return this.all('Node')
      .filter((node) => (node.status?.conditions ?? []).some((entry: Json) => entry.type === 'Ready' && entry.status === 'True'))
      .filter((node) => Object.entries(pod.spec?.nodeSelector ?? {}).every(([key, value]) => node.metadata.labels?.[key] === value))
      .sort((a, b) => load(a) - load(b))[0];
  }

  private podStatus(pod: FakeObject, phase: string, state: Json, ready: boolean, lastState: Json = {}): Json {
    const now = new Date().toISOString();
    const node = this.find('Node', null, pod.spec.nodeName);
    const podIP: string = pod.status?.podIP ?? this.address('10.42');
    const condition = (type: string, met: boolean): Json => ({ type, status: met ? 'True' : 'False', lastTransitionTime: now, ...(met ? {} : { reason: 'ContainersNotReady' }) });
    return {
      phase,
      conditions: [condition('PodScheduled', true), condition('Initialized', true), condition('ContainersReady', ready), condition('Ready', ready)],
      hostIP: node?.status?.addresses?.[0]?.address,
      podIP,
      podIPs: [{ ip: podIP }],
      startTime: pod.status?.startTime ?? now,
      containerStatuses: (pod.spec.containers ?? []).map((container: Json) => ({
        name: container.name,
        image: container.image,
        imageID: '',
        ready,
        started: state.running !== undefined,
        restartCount: this.restarts.get(pod.metadata.uid) ?? 0,
        state,
        lastState,
      })),
    };
  }

  private deploymentStatus(deployment: FakeObject): Json {
    const uid = deployment.metadata.uid;
    const sets = this.all('ReplicaSet', deployment.metadata.namespace).filter((set) => ownedBy(set, deployment));
    const current = sets.find((set) => set.metadata.annotations?.[REVISION] === deployment.metadata.annotations?.[REVISION]);
    const pods = sets.flatMap((set) => this.podsOf(set));
    const desired: number = deployment.spec.replicas ?? 1;
    const replicas = pods.length;
    const updated = current === undefined ? 0 : this.podsOf(current).length;
    const ready = pods.filter(isReady).length;
    // simplified: a ready pod is available at once; `minReadySeconds` is not waited for.
    const available = ready;
    const unavailable = Math.max(0, sets.reduce((sum, set) => sum + (set.spec.replicas as number), 0) - available);
    // What `kubectl rollout status` waits for, the observed generation aside.
    const complete = updated === desired && replicas === updated && available === updated;
    if (complete) this.settled.add(uid);

    const signature = `${deployment.metadata.generation}/${replicas}/${updated}/${available}`;
    if (this.progress.get(uid)?.signature !== signature) this.progress.set(uid, { signature, at: Date.now() });
    // simplified: a deadline of 0 is taken (a real API wants it above `minReadySeconds`), so a test reaches it without waiting.
    const stalled = Date.now() - (this.progress.get(uid)?.at ?? 0) > (deployment.spec.progressDeadlineSeconds ?? 600) * 1000;

    const before: Json[] = this.derived.get(uid)?.conditions ?? [];
    const condition = (type: string, status: string, reason: string, message: string): Json => {
      const was = before.find((entry) => entry.type === type);
      const now = new Date().toISOString();
      return { type, status, reason, message, lastUpdateTime: was?.reason === reason ? was.lastUpdateTime : now, lastTransitionTime: was?.status === status ? was.lastTransitionTime : now };
    };
    const set = current?.metadata.name ?? '';
    // A rollout that completed stays complete whatever happens to its pods later: only a new template moves this condition again.
    const progressing =
      this.settled.has(uid) && replicas === updated
        ? condition('Progressing', 'True', 'NewReplicaSetAvailable', `ReplicaSet "${set}" has successfully progressed.`)
        : stalled
          ? condition('Progressing', 'False', 'ProgressDeadlineExceeded', `ReplicaSet "${set}" has timed out progressing.`)
          : condition('Progressing', 'True', 'ReplicaSetUpdated', `ReplicaSet "${set}" is progressing.`);
    const enough = available >= desired - this.maxUnavailable(deployment);
    const status: Record<string, Json> = {
      observedGeneration: deployment.metadata.generation,
      replicas,
      updatedReplicas: updated,
      readyReplicas: ready,
      availableReplicas: available,
      unavailableReplicas: unavailable,
      conditions: [
        enough ? condition('Available', 'True', 'MinimumReplicasAvailable', 'Deployment has minimum availability.') : condition('Available', 'False', 'MinimumReplicasUnavailable', 'Deployment does not have minimum availability.'),
        progressing,
      ],
    };
    // The API leaves a count of zero out: a Deployment scaled to nothing has no `replicas` in its status at all.
    for (const key of ['replicas', 'updatedReplicas', 'readyReplicas', 'availableReplicas', 'unavailableReplicas']) {
      if (status[key] === 0) delete status[key];
    }
    return status;
  }

  private podsOf(set: FakeObject): FakeObject[] {
    return this.all('Pod', set.metadata.namespace).filter((pod) => ownedBy(pod, set));
  }

  private deploymentOf(pod: FakeObject): FakeObject | undefined {
    const set = this.all('ReplicaSet', pod.metadata.namespace).find((entry) => ownedBy(pod, entry));
    return set === undefined ? undefined : this.all('Deployment', pod.metadata.namespace).find((entry) => ownedBy(set, entry));
  }

  /** Moves a pod to another state and gives it the status of that state; a pod already there is left as it is. */
  private stage(pod: FakeObject, stage: string, status: () => Json, quiet = false): void {
    if (this.stages.get(pod.metadata.uid) === stage) return;
    this.stages.set(pod.metadata.uid, stage);
    pod.status = status();
    this.touch(pod, quiet);
  }

  private derive(object: FakeObject, status: Json): void {
    if (isDeepStrictEqual(this.derived.get(object.metadata.uid), status)) return;
    this.derived.set(object.metadata.uid, clone(status));
    object.status = status;
    this.touch(object);
  }

  private address(network: string): string {
    const next = ++this.addresses;
    return `${network}.${(next >> 8) & 255}.${next & 255}`;
  }

  private touch(object: FakeObject, quiet = false): void {
    object.metadata.resourceVersion = String(++this.revision);
    if (quiet) this.noise += 1;
  }

  // ------------------------------------------------------------------ the store

  private byKind(kind: string): Resource {
    const resource = this.resources.find((entry) => entry.kind === kind);
    if (resource === undefined) throw new Error(`fake cluster: no resource is served for kind ${kind}; register() it first`);
    return resource;
  }

  private key(resource: Resource, namespace: string | undefined, name: string): string {
    return `${resource.group}/${resource.name}/${resource.namespaced ? (namespace ?? '') : ''}/${name}`;
  }

  /** Ordered by namespace and name, as the API's own store is. */
  private stored(resource: Resource, namespace: string | undefined): FakeObject[] {
    const prefix = `${resource.group}/${resource.name}/${namespace === undefined ? '' : `${namespace}/`}`;
    return [...this.objects.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([, object]) => object);
  }

  /** Stores an object with the metadata only a server sets. The stored object keeps its identity, so a reference a test holds stays the live one. */
  private keep(resource: Resource, next: FakeObject, previous: FakeObject | undefined): FakeObject {
    next.kind = resource.kind;
    next.metadata.uid = previous?.metadata.uid ?? randomUUID();
    next.metadata.creationTimestamp = previous?.metadata.creationTimestamp ?? new Date().toISOString();
    next.metadata.generation = previous === undefined ? 1 : previous.metadata.generation + (isDeepStrictEqual(previous.spec, next.spec) ? 0 : 1);
    next.metadata.resourceVersion = previous?.metadata.resourceVersion ?? '';
    // A write that changes nothing makes no new version.
    if (previous !== undefined && isDeepStrictEqual(previous, next)) return previous;
    next.metadata.resourceVersion = String(++this.revision);
    if (previous === undefined) {
      this.objects.set(this.key(resource, next.metadata.namespace, next.metadata.name), next);
      return next;
    }
    for (const key of Object.keys(previous)) delete previous[key];
    return Object.assign(previous, next);
  }

  /**
   * simplified: an object is gone at once. In a cluster a namespace and a pod are first marked as
   * terminating and go a little later, and what an object owns is collected in the background.
   */
  private drop(object: FakeObject, cascade = true): void {
    const { uid, name, namespace } = object.metadata;
    if (!this.objects.delete(this.key(this.byKind(object.kind), namespace, name))) return;
    this.revision += 1;
    for (const memory of [this.owners, this.stages, this.derived, this.restarts, this.progress]) memory.delete(uid);
    this.settled.delete(uid);
    if (object.kind === 'Pod') this.endLogs(namespace ?? '', name);
    const others = [...this.objects.values()];
    if (object.kind === 'Namespace') {
      for (const other of others) if (other.metadata.namespace === name) this.drop(other, false);
    }
    if (cascade) {
      for (const other of others) if (ownedBy(other, object)) this.drop(other);
    }
  }

  // ------------------------------------------------------------------ requests

  private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const call = this.record(req, Buffer.concat(chunks).toString('utf8'));
    let answer: FakeAnswer | null;
    try {
      answer = (await this.gate(call)) ?? (await this.custom(call)) ?? this.route(call, res);
    } catch (error) {
      // Anything else is a bug of the fake or of a test's handler: say so, rather than leave the request hanging.
      answer = error instanceof Refused ? error.answer : failure(500, `fake cluster: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    }
    // A followed log has taken the response over.
    if (answer === null) return;
    if (answer.text !== undefined) res.writeHead(answer.status, { 'Content-Type': 'text/plain' }).end(answer.text);
    else res.writeHead(answer.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(answer.body ?? {}));
  }

  private record(req: IncomingMessage, text: string): FakeCall {
    const url = new URL(req.url ?? '/', 'http://fake');
    let body: Json;
    if (text !== '') {
      try {
        body = JSON.parse(text);
      } catch {
        try {
          body = parse(text);
        } catch {
          body = text;
        }
      }
    }
    const call: FakeCall = { method: req.method ?? 'GET', path: url.pathname, query: Object.fromEntries(url.searchParams), body, headers: req.headers };
    this.calls.push(call);
    return call;
  }

  /** What stands in front of every request: the delay, the token, a failure a test asked for. */
  private async gate(call: FakeCall): Promise<FakeAnswer | undefined> {
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    if (this.token !== null && call.headers.authorization !== `Bearer ${this.token}`) return failure(401, 'Unauthorized');
    const rule = this.failures.find((entry) => entry.times > 0 && (entry.method === undefined || entry.method === call.method) && matches(entry.path, call.path));
    if (rule === undefined) return undefined;
    rule.times -= 1;
    return failure(rule.status, rule.message);
  }

  private async custom(call: FakeCall): Promise<FakeAnswer | undefined> {
    for (const hook of this.hooks) {
      if (hook.method !== call.method || !matches(hook.path, call.path)) continue;
      const answer = await hook.handler(call);
      if (answer !== undefined) return answer;
    }
    return undefined;
  }

  private served(): Resource[] {
    return this.metrics ? this.resources : this.resources.filter((resource) => resource.group !== 'metrics.k8s.io');
  }

  private groups(): { name: string; versions: { groupVersion: string; version: string }[]; preferredVersion: { groupVersion: string; version: string } | undefined }[] {
    const versions = new Map<string, Set<string>>();
    for (const resource of this.served()) {
      if (resource.group !== '') versions.set(resource.group, (versions.get(resource.group) ?? new Set<string>()).add(resource.version));
    }
    return [...versions].map(([name, served]) => {
      const list = [...served].map((version) => ({ groupVersion: `${name}/${version}`, version }));
      return { name, versions: list, preferredVersion: list[0] };
    });
  }

  /** Which resource, namespace, object and subresource a path names; null for a path that is none of the served ones. */
  private target(parts: string[]): { resource: Resource; namespace: string | undefined; name: string | undefined; sub: string[] } | null {
    const core = parts[0] === 'api';
    if (!core && parts[0] !== 'apis') return null;
    const group = core ? '' : parts[1];
    const version = core ? parts[1] : parts[2];
    let rest = parts.slice(core ? 2 : 3);
    let namespace: string | undefined;
    // `/namespaces/<name>` is the namespace itself; a further segment names a resource inside it, unless it is the namespace's own subresource.
    if (rest[0] === 'namespaces' && rest.length >= 3 && !(core && rest.length === 3 && (rest[2] === 'status' || rest[2] === 'finalize'))) {
      namespace = rest[1];
      rest = rest.slice(2);
    }
    const resource = this.served().find((entry) => entry.group === group && entry.version === version && entry.name === rest[0]);
    if (resource === undefined) return null;
    // Outside a namespace, a namespaced resource can only be listed (across all of them).
    if (namespace === undefined ? resource.namespaced && rest.length > 1 : !resource.namespaced) return null;
    return { resource, namespace, name: rest[1], sub: rest.slice(2) };
  }

  private route(call: FakeCall, res: ServerResponse): FakeAnswer | null {
    const parts = call.path.split('/').filter((part) => part !== '').map(decodeURIComponent);
    const get = call.method === 'GET';
    if (get && call.path === '/version') {
      const [major = '1', minor = '0'] = this.gitVersion.replace(/^v/, '').split('.');
      return ok({ major, minor, gitVersion: this.gitVersion, gitCommit: 'fake', gitTreeState: 'clean', buildDate: '2026-12-16T00:00:00Z', goVersion: 'go1.26.0', compiler: 'gc', platform: 'linux/amd64' });
    }
    if (get && ['/readyz', '/livez', '/healthz'].includes(call.path)) return { status: 200, text: 'ok' };
    if (get && call.path === '/api') return ok({ kind: 'APIVersions', versions: ['v1'] });
    if (get && call.path === '/apis') return ok({ kind: 'APIGroupList', apiVersion: 'v1', groups: this.groups() });
    if (get && parts[0] === 'apis' && parts.length === 2) {
      const group = this.groups().find((entry) => entry.name === parts[1]);
      return group === undefined ? UNHANDLED : ok({ kind: 'APIGroup', apiVersion: 'v1', ...group });
    }
    if (get && ((parts[0] === 'api' && parts.length === 2) || (parts[0] === 'apis' && parts.length === 3))) {
      const group = parts.length === 2 ? '' : parts[1];
      const resources = this.served().filter((entry) => entry.group === group && entry.version === parts[parts.length - 1]);
      if (resources.length === 0) return UNHANDLED;
      return ok({ kind: 'APIResourceList', apiVersion: 'v1', groupVersion: parts.slice(1).join('/'), resources: resources.map((entry) => ({ name: entry.name, singularName: entry.kind.toLowerCase(), namespaced: entry.namespaced, kind: entry.kind })) });
    }

    const target = this.target(parts);
    if (target === null) return UNHANDLED;
    const { resource, namespace, name, sub } = target;
    if (resource.group === 'metrics.k8s.io') return get ? this.readMetrics(resource, namespace, name, call.query) : UNHANDLED;
    if (resource.kind === 'SelfSubjectAccessReview') {
      return call.method === 'POST' && name === undefined ? { status: 201, body: { ...call.body, status: { allowed: this.allowed } } } : UNHANDLED;
    }
    if (name === undefined) {
      if (get) return this.list(resource, namespace, call.query);
      if (call.method === 'POST') return this.create(resource, namespace, call.body);
      if (call.method === 'DELETE') {
        for (const object of this.selected(resource, namespace, call.query)) this.drop(object, call.query.propagationPolicy !== 'Orphan');
        return ok({ kind: 'Status', apiVersion: 'v1', metadata: {}, status: 'Success' });
      }
      return UNHANDLED;
    }
    const object = this.objects.get(this.key(resource, namespace, name));
    if (sub.length === 0) {
      // An apply makes the object when there is none, so it is looked at before the 404.
      if (call.method === 'PATCH') return this.patch(resource, namespace, name, object, call);
      if (object === undefined) return missing(resource, name);
      if (get) return ok(object);
      if (call.method === 'PUT') return this.written(resource, object, this.replacement(resource, object, call.body));
      if (call.method === 'DELETE') {
        this.drop(object, call.query.propagationPolicy !== 'Orphan');
        return ok({ kind: 'Status', apiVersion: 'v1', metadata: {}, status: 'Success', details: { name, kind: resource.name, uid: object.metadata.uid } });
      }
      return UNHANDLED;
    }
    // What is not served says so before the object is looked for: a test must not read a missing handler as a missing object.
    const part = sub.length === 1 ? sub[0] : undefined;
    const pod = resource.kind === 'Pod';
    if (!(part === 'status' || (part === 'scale' && SCALABLE.includes(resource.kind)) || (pod && part === 'log' && get) || (pod && part === 'exec'))) return UNHANDLED;
    if (object === undefined) return missing(resource, name);
    if (part === 'status') {
      if (get) return ok(object);
      if (call.method !== 'PUT' && call.method !== 'PATCH') return UNHANDLED;
      // The other half of the rule in `commit`: this path writes the status and nothing else.
      const wanted = call.method === 'PUT' ? call.body : this.patched(object, call);
      const next = clone(object);
      if (wanted?.status === undefined) delete next.status;
      else next.status = wanted.status;
      return ok(this.keep(resource, next, object));
    }
    if (part === 'scale') return this.scale(resource, object, call);
    if (part === 'log') return this.readLog(object, call.query, res);
    return failure(400, 'Upgrade request required');
  }

  /** simplified: a list is never cut into pages (`limit`, `continue`). */
  private selected(resource: Resource, namespace: string | undefined, query: Record<string, string>): FakeObject[] {
    const labels = labelSelector(query.labelSelector);
    const fields = fieldSelector(query.fieldSelector, resource);
    return this.stored(resource, namespace).filter((object) => labels(object.metadata.labels ?? {}) && fields(object));
  }

  private list(resource: Resource, namespace: string | undefined, query: Record<string, string>): FakeAnswer {
    return ok({ kind: `${resource.kind}List`, apiVersion: apiVersion(resource), metadata: { resourceVersion: String(this.revision) }, items: this.selected(resource, namespace, query) });
  }

  private create(resource: Resource, namespace: string | undefined, body: Json): FakeAnswer {
    if (!isPlain(body)) return failure(400, 'the body of the request is not an object');
    const next = clone(body) as FakeObject;
    next.metadata = isPlain(next.metadata) ? next.metadata : ({} as FakeObject['metadata']);
    if (!next.metadata.name && typeof next.metadata.generateName === 'string') next.metadata.name = `${next.metadata.generateName}${generated(5)}`;
    if (typeof next.metadata.name !== 'string' || next.metadata.name === '') return failure(422, `${resource.kind} "" is invalid: metadata.name: Required value: name or generateName is required`);
    if (this.objects.has(this.key(resource, namespace, next.metadata.name))) return failure(409, `${plural(resource)} "${next.metadata.name}" already exists`, 'AlreadyExists');
    return this.commit(resource, namespace, next, undefined);
  }

  private replacement(resource: Resource, previous: FakeObject, body: Json): FakeObject {
    const { name, resourceVersion } = previous.metadata;
    if (!isPlain(body) || !isPlain(body.metadata)) throw new Refused(failure(400, 'the body of the request is not an object'));
    if (body.metadata.name !== undefined && body.metadata.name !== name) throw new Refused(failure(400, `the name of the object (${String(body.metadata.name)}) does not match the name on the URL (${name})`));
    const based = body.metadata.resourceVersion;
    if (based !== undefined && based !== '' && based !== resourceVersion) {
      throw new Refused(failure(409, `Operation cannot be fulfilled on ${plural(resource)} "${name}": the object has been modified; please apply your changes to the latest version and try again`));
    }
    const next = clone(body) as FakeObject;
    next.metadata.name = name;
    return next;
  }

  /** A document after a merge patch or a JSON patch (an apply on a subresource is taken as a merge patch). */
  private patched(document: Json, call: FakeCall): Json {
    const type = String(call.headers['content-type'] ?? '').split(';')[0]?.trim();
    if (type === MERGE_PATCH || type === APPLY) return mergePatch(clone(document), call.body);
    if (type === JSON_PATCH) return jsonPatch(clone(document), call.body);
    // What `kubectl patch` sends by default is not served: the client never does.
    throw new Refused(failure(415, `the body of the request was in an unknown format - accepted media types include: ${JSON_PATCH}, ${MERGE_PATCH}, ${APPLY}`));
  }

  private patch(resource: Resource, namespace: string | undefined, name: string, previous: FakeObject | undefined, call: FakeCall): FakeAnswer {
    if (String(call.headers['content-type'] ?? '').startsWith(APPLY)) return this.apply(resource, namespace, name, previous, call);
    if (previous === undefined) return missing(resource, name);
    const next = this.patched(previous, call) as FakeObject;
    if (!isPlain(next) || !isPlain(next.metadata)) return failure(422, 'the patch leaves no object');
    next.metadata.name = name;
    return this.written(resource, previous, next);
  }

  /**
   * Server-side apply. The object becomes what the body says: a map is merged, and a field this field
   * manager applied before and leaves out now is removed, unless another manager applied it too. A
   * field another writer changed in between (a scale, a patch) is no longer this manager's, so
   * leaving it out leaves it alone.
   *
   * simplified: every apply is taken as forced. Without `force=true` the API answers 409 for a field
   * another manager owns; the client always forces.
   */
  private apply(resource: Resource, namespace: string | undefined, name: string, previous: FakeObject | undefined, call: FakeCall): FakeAnswer {
    const manager = call.query.fieldManager;
    if (manager === undefined || manager === '') return failure(400, 'PatchOptions.meta.k8s.io "" is invalid: fieldManager: Required value: is required for apply patch');
    const applied = withoutNulls(call.body);
    if (!isPlain(applied) || applied.apiVersion !== apiVersion(resource) || applied.kind !== resource.kind) return failure(400, `the object in the body is not a ${apiVersion(resource)} ${resource.kind}`);
    if (applied.metadata?.name !== undefined && applied.metadata.name !== name) return failure(400, `the name of the object (${String(applied.metadata.name)}) does not match the name on the URL (${name})`);
    if (applied.metadata?.managedFields !== undefined) return failure(400, 'metadata.managedFields must be nil');

    const owners = (previous === undefined ? undefined : this.owners.get(previous.metadata.uid)) ?? new Map<string, Set<string>>();
    const fields = new Set(leaves(applied).keys());
    const next = (previous === undefined ? { metadata: {} } : clone(previous)) as FakeObject;
    for (const path of owners.get(manager) ?? []) {
      const shared = [...owners].some(([other, paths]) => other !== manager && paths.has(path));
      if (!fields.has(path) && !shared) unset(next, JSON.parse(path) as string[]);
    }
    merge(next, applied);
    next.metadata.name = name;
    const answer = this.commit(resource, namespace, next, previous);
    if (answer.status >= 300) return answer;
    for (const [other, paths] of owners) {
      if (other !== manager) for (const path of fields) paths.delete(path);
    }
    owners.set(manager, fields);
    this.owners.set((answer.body as FakeObject).metadata.uid, owners);
    return answer;
  }

  /** A write that is not an apply: whoever applied a field this write changed no longer owns it. */
  private written(resource: Resource, previous: FakeObject, next: FakeObject): FakeAnswer {
    const before = leaves(previous);
    const answer = this.commit(resource, previous.metadata.namespace, next, previous);
    if (answer.status >= 300) return answer;
    const after = leaves(previous);
    for (const paths of this.owners.get(previous.metadata.uid)?.values() ?? []) {
      for (const path of [...paths]) if (before.get(path) !== after.get(path)) paths.delete(path);
    }
    return answer;
  }

  private scale(resource: Resource, object: FakeObject, call: FakeCall): FakeAnswer {
    const { name, namespace, uid, creationTimestamp } = object.metadata;
    const view = (): Json => ({
      kind: 'Scale',
      apiVersion: 'autoscaling/v1',
      metadata: { name, namespace, uid, creationTimestamp, resourceVersion: object.metadata.resourceVersion },
      spec: { replicas: object.spec?.replicas ?? 1 },
      status: { replicas: object.status?.replicas ?? 0, selector: Object.entries(object.spec?.selector?.matchLabels ?? {}).map(([key, value]) => `${key}=${String(value)}`).join(',') },
    });
    if (call.method === 'GET') return ok(view());
    if (call.method !== 'PUT' && call.method !== 'PATCH') return UNHANDLED;
    const replicas: unknown = (call.method === 'PUT' ? call.body : this.patched(view(), call))?.spec?.replicas;
    if (typeof replicas !== 'number' || !Number.isInteger(replicas) || replicas < 0) return failure(422, `Scale "${name}" is invalid: spec.replicas: Invalid value: ${String(replicas)}: must be greater than or equal to 0`);
    const next = clone(object);
    next.spec = { ...next.spec, replicas };
    const answer = this.written(resource, object, next);
    return answer.status >= 300 ? answer : ok(view());
  }

  /** Where every write through the API ends: the checks, what the server fills in, and a new version when something changed. */
  private commit(resource: Resource, namespace: string | undefined, next: FakeObject, previous: FakeObject | undefined): FakeAnswer {
    next.apiVersion = apiVersion(resource);
    if (namespace === undefined) delete next.metadata.namespace;
    else if (this.find('Namespace', null, namespace) === undefined) return failure(404, `namespaces "${namespace}" not found`);
    else next.metadata.namespace = namespace;
    // simplified: a write to an object never changes its status and only the status subresource does, for every kind.
    if (previous?.status === undefined) delete next.status;
    else next.status = previous.status;
    this.fill(next);
    const problem = this.problem(resource, next, previous);
    if (problem !== null) return failure(422, `${resource.kind} "${next.metadata.name}" is invalid: ${problem}`);
    return { status: previous === undefined ? 201 : 200, body: this.keep(resource, next, previous) };
  }

  /** What the API fills in by itself, as far as the platform reads it back. */
  private fill(object: FakeObject): void {
    if (object.kind === 'Namespace') {
      object.metadata.labels = { ...object.metadata.labels, 'kubernetes.io/metadata.name': object.metadata.name };
      object.status ??= { phase: 'Active' };
    }
    if (object.kind === 'Deployment' && isPlain(object.spec)) object.spec.replicas ??= 1;
    if (object.kind === 'Service' && isPlain(object.spec)) {
      object.spec.type ??= 'ClusterIP';
      object.spec.clusterIP ??= this.address('10.43');
    }
    if (object.kind === 'Secret') {
      object.type ??= 'Opaque';
      // `stringData` is a way to write only: it is stored as `data` and never served back.
      for (const [key, value] of Object.entries(object.stringData ?? {})) object.data = { ...object.data, [key]: Buffer.from(String(value)).toString('base64') };
      delete object.stringData;
    }
  }

  /** Why the API would refuse the object, in its own words; null when it would not. Only the rules a module could break. */
  private problem(resource: Resource, object: FakeObject, previous: FakeObject | undefined): string | null {
    const { name } = object.metadata;
    const label = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
    // A Service is a DNS name of its own and has to start with a letter; a namespace is one label; the rest may have dots.
    const named = resource.kind === 'Service' ? /^[a-z]/.test(name) && label.test(name) && name.length <= 63 : resource.kind === 'Namespace' ? label.test(name) && name.length <= 63 : /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/.test(name) && name.length <= 253;
    if (!named) return `metadata.name: Invalid value: "${name}": a lowercase RFC 1123 ${resource.kind === 'Service' ? 'label that starts with a letter' : 'name'} is required`;
    for (const [where, labels] of [['metadata.labels', object.metadata.labels], ['spec.template.metadata.labels', object.spec?.template?.metadata?.labels]] as const) {
      for (const [key, value] of Object.entries(labels ?? {})) {
        if (typeof value !== 'string' || value.length > 63 || !/^(([A-Za-z0-9][-A-Za-z0-9_.]*)?[A-Za-z0-9])?$/.test(value)) return `${where}: Invalid value: "${String(value)}" (of ${key}): a valid label must be an empty string or consist of alphanumeric characters, '-', '_' or '.'`;
      }
    }
    if (resource.kind === 'Secret' || resource.kind === 'ConfigMap') {
      for (const field of resource.kind === 'Secret' ? ['data'] : ['binaryData']) {
        for (const [key, value] of Object.entries(object[field] ?? {})) {
          if (typeof value !== 'string' || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return `${field}[${key}]: Invalid value: illegal base64 data`;
        }
      }
      const frozen = previous?.immutable === true && ['data', 'binaryData', 'immutable'].some((field) => !isDeepStrictEqual(previous[field], object[field]));
      if (frozen) return 'data: Forbidden: field is immutable when `immutable` is set';
    }
    if (resource.kind === 'Service') {
      const ports: Json[] = object.spec?.ports ?? [];
      const names = ports.map((port) => port.name);
      if (ports.length > 1 && (names.some((entry) => typeof entry !== 'string' || entry === '') || new Set(names).size !== names.length)) return 'spec.ports: Invalid value: every port of a Service with more than one needs a name of its own';
    }
    if (resource.kind === 'Deployment') {
      const selector: Record<string, string> | undefined = object.spec?.selector?.matchLabels;
      if (selector === undefined || Object.keys(selector).length === 0) return 'spec.selector: Required value';
      if (previous !== undefined && !isDeepStrictEqual(previous.spec?.selector, object.spec.selector)) return 'spec.selector: Invalid value: field is immutable';
      const labels = object.spec.template?.metadata?.labels ?? {};
      if (Object.entries(selector).some(([key, value]) => labels[key] !== value)) return 'spec.template.metadata.labels: Invalid value: `selector` does not match template `labels`';
    }
    return null;
  }

  // ------------------------------------------------------------------ logs, metrics, exec

  private readLog(pod: FakeObject, query: Record<string, string>, res: ServerResponse): FakeAnswer | null {
    const { name, namespace } = pod.metadata;
    if (pod.status?.phase === 'Pending') {
      const container: string = query.container ?? pod.spec?.containers?.[0]?.name ?? '';
      return failure(400, `container "${container}" in pod "${name}" is waiting to start: ${pod.status?.containerStatuses?.[0]?.state?.waiting?.reason ?? 'ContainerCreating'}`);
    }
    const key = `${namespace}/${name}`;
    let lines = this.logLines.get(key) ?? [];
    const since = query.sinceTime !== undefined ? Date.parse(query.sinceTime) : query.sinceSeconds !== undefined ? Date.now() - Number(query.sinceSeconds) * 1000 : null;
    if (since !== null) lines = lines.filter((line) => Date.parse(line.time) >= since);
    if (query.tailLines !== undefined) lines = lines.slice(Math.max(0, lines.length - Number(query.tailLines)));
    const stamped = query.timestamps === 'true';
    const text = lines.map((line) => `${stamped ? `${line.time} ` : ''}${line.text}\n`).join('');
    if (query.follow !== 'true') return { status: 200, text };
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.flushHeaders();
    res.write(text);
    const follower = { res, stamped };
    this.followers.set(key, (this.followers.get(key) ?? new Set<{ res: ServerResponse; stamped: boolean }>()).add(follower));
    res.once('close', () => this.followers.get(key)?.delete(follower));
    return null;
  }

  /** Like metrics-server: only pods that run and have a sample, each with its labels, so a selector works here too. */
  private readMetrics(resource: Resource, namespace: string | undefined, name: string | undefined, query: Record<string, string>): FakeAnswer {
    const nodes = resource.kind === 'NodeMetrics';
    const labels = labelSelector(query.labelSelector);
    const items = this.all(nodes ? 'Node' : 'Pod', namespace)
      .filter((object) => labels(object.metadata.labels ?? {}) && (nodes || object.status?.phase === 'Running'))
      .flatMap((object) => {
        const usage = nodes ? this.usage.node(object) : this.usage.pod(object);
        if (usage === null) return [];
        const { name: owner, namespace: where, labels: carried, creationTimestamp } = object.metadata;
        const head = { kind: resource.kind, apiVersion: apiVersion(resource), metadata: { name: owner, ...(where === undefined ? {} : { namespace: where }), labels: carried, creationTimestamp }, timestamp: new Date().toISOString(), window: '15s' };
        return [nodes ? { ...head, usage } : { ...head, containers: (object.spec?.containers ?? []).slice(0, 1).map((container: Json) => ({ name: container.name, usage })) }];
      });
    if (name === undefined) return ok({ kind: `${resource.kind}List`, apiVersion: apiVersion(resource), metadata: {}, items });
    const item = items.find((entry) => entry.metadata.name === name);
    return item === undefined ? missing(resource, name) : ok(item);
  }

  private async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const call = this.record(req, '');
    const refuse = (answer: FakeAnswer): void => {
      const body = JSON.stringify(answer.body ?? {});
      socket.end(`HTTP/1.1 ${answer.status} ${STATUS_CODES[answer.status] ?? ''}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    };
    const early = await this.gate(call);
    if (early !== undefined) return refuse(early);
    const target = this.target(call.path.split('/').filter((part) => part !== '').map(decodeURIComponent));
    if (target === null || target.resource.kind !== 'Pod' || target.name === undefined || target.sub.length !== 1 || target.sub[0] !== 'exec') return refuse(UNHANDLED);
    const pod = this.find('Pod', target.namespace ?? null, target.name);
    if (pod === undefined) return refuse(missing(target.resource, target.name));
    if (pod.status?.phase !== 'Running') return refuse(failure(400, `pod ${target.name} is not running: its phase is ${String(pod.status?.phase)}`));
    const query = new URL(req.url ?? '/', 'http://fake').searchParams;
    this.sockets.handleUpgrade(req, socket, head, (ws) => this.play(ws, pod, query));
  }

  /** The channel protocol: the first byte of a frame says what it carries (0 stdin, 1 stdout, 2 stderr, 3 status, 4 resize; 255 closes a channel in v5). */
  private play(ws: WebSocket, pod: FakeObject, query: URLSearchParams): void {
    const tty = query.get('tty') === 'true';
    const v5 = ws.protocol === 'v5.channel.k8s.io';
    const send = (channel: number, data: string | Buffer): void => {
      if (ws.readyState === ws.OPEN) ws.send(Buffer.concat([Buffer.from([channel]), Buffer.from(data)]));
    };
    // The status goes last and the server hangs up after it, as the API server does.
    const finish = (status: Json): void => {
      if (ws.readyState === ws.OPEN) ws.send(Buffer.concat([Buffer.from([3]), Buffer.from(JSON.stringify({ metadata: {}, ...status }))]), () => ws.close());
    };
    const session: FakeExecSession = {
      namespace: pod.metadata.namespace ?? '',
      pod: pod.metadata.name,
      container: query.get('container') ?? undefined,
      command: query.getAll('command'),
      tty,
      stdin: query.get('stdin') === 'true',
      protocol: ws.protocol,
      input: [],
      resizes: [],
      inputEnded: false,
      closed: false,
      onInput: null,
      onInputEnd: null,
      stdout: (data) => send(1, data),
      stderr: (data) => send(tty ? 1 : 2, data),
      exit: (code) =>
        finish(
          code === 0
            ? { status: 'Success' }
            : { status: 'Failure', message: `command terminated with non-zero exit code: exit status ${code}`, reason: 'NonZeroExitCode', details: { causes: [{ reason: 'ExitCode', message: String(code) }] } },
        ),
      fail: (message) => finish({ status: 'Failure', message, reason: 'InternalError', details: { causes: [{ message }] }, code: 500 }),
      drop: () => ws.terminate(),
    };
    this.execs.push(session);
    ws.on('message', (raw: RawData) => {
      const data = raw as Buffer;
      const payload = data.subarray(1);
      if (data[0] === 0) {
        session.input.push(payload);
        session.onInput?.(payload);
      } else if (data[0] === 4) {
        const size = JSON.parse(payload.toString('utf8')) as { Width: number; Height: number };
        session.resizes.push({ cols: size.Width, rows: size.Height });
      } else if (data[0] === 255 && v5 && payload[0] === 0) {
        session.inputEnded = true;
        session.onInputEnd?.();
      }
    });
    ws.on('close', () => {
      session.closed = true;
    });
    ws.on('error', () => undefined);
    // The server's first frame is an empty one on stdout: it tells the client the streams are up.
    send(1, '');
    void Promise.resolve()
      .then(() => this.exec(session))
      .then(
        (result) => {
          if (result === undefined) return;
          if (result.stdout !== undefined) session.stdout(result.stdout);
          if (result.stderr !== undefined) session.stderr(result.stderr);
          session.exit(result.code ?? 0);
        },
        (error: unknown) => session.fail(`fake cluster: the exec handler threw: ${error instanceof Error ? error.message : String(error)}`),
      );
  }
}

/** Starts a fake cluster; `cluster.access` is how a `KubeClient` reaches it. Close it when the test ends. */
export async function startFakeCluster(options: FakeClusterOptions = {}): Promise<FakeCluster> {
  const cluster = new FakeCluster(options);
  await cluster.listen();
  return cluster;
}
