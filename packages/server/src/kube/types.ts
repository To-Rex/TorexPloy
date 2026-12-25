/**
 * What the platform keeps and passes around about a Kubernetes cluster.
 *
 * Pure shapes: the client, the stores and the DTOs all meet here, so this file imports nothing.
 */

/** How to reach an API server: what a kubeconfig boils down to. */
export interface KubeAccess {
  server: string;
  ca?: string;
  clientCert?: string;
  clientKey?: string;
  token?: string;
  servername?: string;
  insecure?: boolean;
}

export interface KubeNode {
  name: string;
  ready: boolean;
  controlPlane: boolean;
  /** In Go's words (`amd64`, `arm64`), as the `kubernetes.io/arch` label has it. */
  arch: string;
  cpus: number;
  memoryBytes: number;
  address: string | null;
  version: string;
}

/** Why a cluster that works cannot serve domains yet. */
export type KubeIssue = 'kube_no_address' | 'kube_ports_taken';

/** Where the proxy keeps its certificates: on a volume, on a volume tied to one node, or nowhere that outlives its pod. */
export type KubeStorage = 'volume' | 'node' | 'none';

export interface KubeInfo {
  /** `gitVersion` of the API server. */
  version: string;
  nodes: KubeNode[];
  /** What the proxy's load balancer reports: an IP or a hostname. */
  address: string | null;
  issue: KubeIssue | null;
  /** For `kube_ports_taken`: `namespace/name` of the Service that holds 80/443. */
  issueDetail: string | null;
  /** `metrics.k8s.io` is served: without it there are no charts and no autoscaling. */
  metrics: boolean;
  storage: KubeStorage;
  /** When the stored credentials end: `notAfter` of the client certificate, or `exp` of the token. */
  expiresAt: string | null;
}

/** One pod of an application, reduced to what the platform decides on. */
export interface KubePod {
  name: string;
  uid: string;
  node: string | null;
  phase: string;
  ready: boolean;
  startedAt: string | null;
  createdAt: string;
  restartCount: number;
  /** The reason the container waits (`ImagePullBackOff`, `CrashLoopBackOff`, …). */
  waiting: string | null;
  lastExit: { code: number; reason: string } | null;
  /** The `ploy.deployment` label: which deployment of the application this pod belongs to. */
  deployment: string | null;
  unschedulable: boolean;
  image: string;
}
