/**
 * Response shapes.
 *
 * These are what the API serializes and what the dashboard renders. They are
 * deliberately not the database rows: secrets are absent or masked, booleans
 * are booleans, and related data the UI always needs is embedded so a page
 * renders from one request.
 */
import type { KubeIssue } from './kube.ts';
import type { TokenAccess, TokenKind } from './mcp.ts';
import type {
  AppKind,
  AppStatus,
  BackupStatus,
  BuildType,
  CronRunStatus,
  DeploymentStatus,
  DeploymentTrigger,
  DeployStrategy,
  DnsStatus,
  GitProviderKind,
  Locale,
  NotificationEvent,
  NotificationKind,
  ServerKind,
  ServerStatus,
  ServiceStatus,
  ServiceType,
  SourceType,
  StepUpMethod,
  StoragePermission,
  TeamRole,
  TemplateCategory,
  Theme,
  TlsStatus,
  UpdateStage,
} from './constants.ts';

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

export interface UserDto {
  id: string;
  email: string;
  name: string;
  avatarUrl: string | null;
  locale: Locale;
  theme: Theme;
  isInstanceAdmin: boolean;
  twoFactorEnabled: boolean;
  hasPassword: boolean;
  githubLogin: string | null;
  createdAt: string;
}

export interface TeamDto {
  id: string;
  name: string;
  slug: string;
  role: TeamRole;
  memberCount: number;
  createdAt: string;
}

export interface BootstrapDto {
  version: string;
  setupRequired: boolean;
  /** The instance's time zone (IANA); dates in the panel are shown in it. */
  timezone: string;
  /** The server's clock when this response was made, so the dashboard can show server time without trusting the browser's. */
  serverTime: string;
  user: UserDto | null;
  teams: TeamDto[];
  currentTeamId: string | null;
  features: {
    githubLogin: boolean;
    /** Builders whose CLI is installed on the control plane (TorexBuilder, Dockerfile and static need none). */
    builders: BuildType[];
    /** A newer TorexPloy is published (shown to administrators; details at `GET /api/updates`). */
    updateAvailable: boolean;
    /** Passkeys can be used at the address this response was asked from (the panel's HTTPS domain, or localhost in development). */
    passkeys: boolean;
  };
}

// ---------------------------------------------------------------------------
// Self-update
// ---------------------------------------------------------------------------

/** How the panel replaces itself: build from the repository, pull a prebuilt image, or not at all (not in Docker). */
export type UpdateMode = 'source' | 'image' | 'manual';
export type UpdateState = 'idle' | 'checking' | 'updating' | 'failed';

/** How far a running (or just finished) update got, as the updater last reported. */
export interface UpdateProgressDto {
  stage: UpdateStage;
  /** 0–100 across the whole update. */
  percent: number;
  /** What is happening right now (`RUN npm ci`, `Starting ploy-control`). */
  message: string;
}

export interface UpdateCommitDto {
  sha: string;
  message: string;
  date: string;
  author: string | null;
  url: string;
}

/** `GET /api/updates`: the running version against the tracked branch, and the updater's state. */
export interface UpdateStatusDto {
  current: { version: string; commit: string | null; builtAt: string | null };
  latest: { commit: string; message: string; date: string; url: string } | null;
  /** The tracked branch is ahead of the running commit (or the running commit is unknown). */
  available: boolean;
  checkedAt: string | null;
  /** Why the last check failed, if it did. */
  checkError: string | null;
  /** Commits between the running one and the latest, newest first (at most 30). */
  commits: UpdateCommitDto[];
  mode: UpdateMode;
  /** `owner/name` on GitHub and the branch followed. */
  repository: string;
  branch: string;
  /** Prebuilt image reference in `image` mode. */
  image: string | null;
  state: UpdateState;
  /** The updater's last output when it failed. */
  error: string | null;
  /** The updater's last reported step while updating, or where a failed run stopped. */
  progress: UpdateProgressDto | null;
  /** Only the instance administrator can start an update, and only when the panel runs in Docker. */
  canApply: boolean;
}

export interface LoginResultDto {
  twoFactorRequired: boolean;
  ticket?: string;
}

export interface SessionDto {
  id: string;
  current: boolean;
  userAgent: string | null;
  ip: string | null;
  createdAt: string;
  lastUsedAt: string;
}

/** Whether this session has freshly confirmed its owner, and the ways it could. */
export interface StepUpDto {
  /** A confirmation is in force: sensitive changes do not ask for the password. */
  active: boolean;
  method: StepUpMethod | null;
  expiresAt: string | null;
  /** How this account can confirm itself here besides the password. */
  methods: { github: boolean; passkey: boolean };
}

/** Where to send the browser to confirm its owner with GitHub. */
export interface StepUpStartDto {
  url: string;
}

/** Why passkeys cannot be used at the address the panel was opened at, when they cannot. */
export type PasskeyUnavailableReason =
  /** The panel has no domain: browsers only allow passkeys on an HTTPS domain. */
  | 'no_domain'
  /** The panel's configured address is plain HTTP. */
  | 'insecure'
  /** The panel has an HTTPS domain, but was opened at another address (an IP, say). */
  | 'other_origin';

export interface PasskeyDto {
  id: string;
  name: string;
  /** The host the passkey is bound to. */
  rpId: string;
  /** It can sign in at the address this list was asked from. */
  usableHere: boolean;
  /** The passkey is synced by its provider (iCloud Keychain, Google Password Manager…) rather than held by one device. */
  synced: boolean;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface PasskeyListDto {
  available: boolean;
  reason: PasskeyUnavailableReason | null;
  /** Where passkeys do work, when that is not here. */
  origin: string | null;
  limit: number;
  items: PasskeyDto[];
}

/** `PublicKeyCredentialCreationOptions` in JSON: binary fields are base64url. */
export interface PasskeyCreationOptionsDto {
  ticket: string;
  publicKey: {
    rp: { id: string; name: string };
    user: { id: string; name: string; displayName: string };
    challenge: string;
    pubKeyCredParams: { type: 'public-key'; alg: number }[];
    timeout: number;
    attestation: 'none';
    excludeCredentials: { type: 'public-key'; id: string; transports?: string[] }[];
    authenticatorSelection: { residentKey: 'required'; requireResidentKey: true; userVerification: 'required' };
  };
}

/** `PublicKeyCredentialRequestOptions` in JSON. No credential list: the passkey itself says whose it is. */
export interface PasskeyRequestOptionsDto {
  ticket: string;
  publicKey: {
    rpId: string;
    challenge: string;
    timeout: number;
    userVerification: 'required';
    /** Present when the account is already known (confirming its owner): only its own passkeys are offered. */
    allowCredentials?: { type: 'public-key'; id: string; transports?: string[] }[];
  };
}

export interface TwoFactorSetupDto {
  secret: string;
  otpauthUrl: string;
}

export interface RecoveryCodesDto {
  recoveryCodes: string[];
}

export interface MemberDto {
  userId: string;
  name: string;
  email: string;
  avatarUrl: string | null;
  role: TeamRole;
  joinedAt: string;
}

export interface InvitationDto {
  id: string;
  email: string;
  role: TeamRole;
  invitedBy: string | null;
  expiresAt: string;
  createdAt: string;
  /** Only present in the response that created the invitation. */
  link?: string;
}

export interface InvitationPreviewDto {
  teamName: string;
  email: string;
  role: TeamRole;
  invitedBy: string | null;
  userExists: boolean;
  expiresAt: string;
}

export interface ApiTokenDto {
  id: string;
  name: string;
  prefix: string;
  /** Made by hand, by `torex login`, or for an app connected over OAuth. */
  kind: TokenKind;
  access: TokenAccess;
  lastUsedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
  /** Only present in the response that created the token. */
  token?: string;
}

export interface AuditEntryDto {
  id: string;
  actor: { id: string; name: string } | null;
  action: string;
  targetType: string;
  targetId: string | null;
  targetName: string | null;
  ip: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Infrastructure
// ---------------------------------------------------------------------------

/** One machine of a cluster. */
export interface KubeNodeDto {
  name: string;
  ready: boolean;
  controlPlane: boolean;
  /** In Go's words: `amd64`, `arm64`. */
  arch: string;
  cpus: number;
  memoryBytes: number;
  address: string | null;
  version: string;
}

/** What a server of kind `kubernetes` is and has. The kubeconfig itself never leaves the panel. */
export interface KubeClusterDto {
  /** Version of the API server. Null until the cluster has answered once: until then `nodes` is empty and `metrics` and `storage` say nothing. */
  version: string | null;
  /** `k3s`: the panel installed it on a machine over SSH; null: a cluster added by its kubeconfig. */
  install: 'k3s' | null;
  nodes: KubeNodeDto[];
  /** What the load balancer of the proxy reports: an IP or a hostname. */
  address: string | null;
  /** The public address set by hand, when the cluster reports a private one or none. */
  manualAddress: string | null;
  /** Why domains cannot be served yet. */
  issue: KubeIssue | null;
  /** `kube_ports_taken`: `namespace/name` of the Service that holds ports 80 and 443. */
  issueDetail: string | null;
  /** The metrics API is served: without it there are no charts and no autoscaling. */
  metrics: boolean;
  /** Where the proxy keeps its certificates: on a volume, on a volume tied to one node, or nowhere that outlives its pod. */
  storage: 'volume' | 'node' | 'none';
  /** When the stored credentials end. */
  expiresAt: string | null;
  /** Where images built from source are pushed: a connected registry and the repository inside it. */
  registryId: string | null;
  registryRepository: string | null;
  /** Whether applications can be built from source for this cluster, and if not, what is missing: a registry, or a node of the build server's architecture. */
  builds: 'ok' | 'registry_missing' | 'arch_mismatch';
}

export interface ServerDto {
  id: string;
  name: string;
  kind: ServerKind;
  host: string | null;
  port: number | null;
  username: string | null;
  status: ServerStatus;
  statusMessage: string | null;
  /** Stable reason code for `statusMessage`, for translation. */
  statusReason: string | null;
  publicIp: string | null;
  /** The key the user must add to `~/.ssh/authorized_keys` (SSH servers only). */
  publicKey: string | null;
  hostKeyFingerprint: string | null;
  docker: { version: string; os: string; arch: string; cpus: number; memoryBytes: number } | null;
  /** The cluster (kind `kubernetes`); null for every other kind. */
  kubernetes: KubeClusterDto | null;
  proxy: { running: boolean; version: string | null } | null;
  /** The server that builds images for this one; null when it builds them itself. */
  buildServerId: string | null;
  /** The server that takes over when this one dies; null leaves everything where it is. */
  standbyServerId: string | null;
  /** Whether databases and volumes go along, from their last backup. */
  standbyData: boolean;
  /** On the panel's own server: when the second panel on its standby server last received everything. Null without one. */
  panelStandby: { at: string | null; error: string | null } | null;
  applicationCount: number;
  serviceCount: number;
  lastSeenAt: string | null;
  createdAt: string;
}

export interface HostMetricPoint {
  t: number;
  cpu: number;
  memUsed: number;
  memTotal: number;
  diskUsed: number;
  diskTotal: number;
  load1: number;
}

export interface AppMetricPoint {
  t: number;
  cpu: number;
  mem: number;
  memLimit: number;
  rx: number;
  tx: number;
}

export interface DockerDiskUsageDto {
  images: { count: number; bytes: number; reclaimableBytes: number };
  containers: { count: number; bytes: number };
  volumes: { count: number; bytes: number };
  buildCache: { bytes: number; reclaimableBytes: number };
}

export interface S3DestinationDto {
  id: string;
  name: string;
  endpoint: string;
  region: string;
  bucket: string;
  pathPrefix: string;
  accessKeyId: string;
  forcePathStyle: boolean;
  /** Services that copy their backups here. */
  services: { id: string; name: string }[];
  createdAt: string;
}

export interface RegistryDto {
  id: string;
  name: string;
  /** Registry host as Docker names it: `ghcr.io`, `registry.gitlab.com`, `docker.io`, `registry.example.uz:5000`. */
  serverAddress: string;
  username: string;
  /** Applications (image source) whose image lives on this registry. */
  applications: { id: string; name: string }[];
  createdAt: string;
  updatedAt: string;
}

/** Result of checking stored credentials against the registry again. */
export interface RegistryTestDto {
  ok: boolean;
  /** The registry's (or Docker's) own message when the check failed. */
  error: string | null;
}

/** Access to the provider that keeps the DNS records of some domains (Cloudflare). The token never leaves the server. */
export interface DnsAccountDto {
  id: string;
  name: string;
  /** Domains whose records the token may change. */
  zones: string[];
  /** Why the last check failed: `no_zones`, or the provider's own words. */
  error: string | null;
  checkedAt: string;
  createdAt: string;
}

/** Every container on a server, with what owns it. */
export interface ServerContainerDto {
  id: string;
  name: string;
  image: string;
  state: string;
  /** Docker's own summary, e.g. "Up 2 hours". */
  status: string;
  createdAt: string;
  ports: string[];
  owner:
    | { kind: 'application' | 'compose'; id: string; name: string; projectId: string }
    | { kind: 'service'; id: string; name: string; projectId: string }
    | { kind: 'proxy' | 'platform' | 'cron' | 'build' }
    /** Platform-managed, but owned by another team. */
    | { kind: 'other-team' }
    /** Started outside TorexPloy. */
    | { kind: 'external' };
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

export interface ProjectDto {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  applicationCount: number;
  serviceCount: number;
  /** Status rollup used by the project card. */
  statusSummary: { running: number; failed: number; building: number; total: number };
  createdAt: string;
  updatedAt: string;
}

export interface EnvVarDto {
  key: string;
  value: string;
}

export interface VariablesDto {
  variables: EnvVarDto[];
  /** Variables injected from linked services; read-only in the editor. */
  inherited: { key: string; source: string }[];
  /** The variables as the `.env` text they were last saved as, comments included; null when never saved as text. */
  text: string | null;
  updatedAt: string | null;
}

// ---------------------------------------------------------------------------
// Applications
// ---------------------------------------------------------------------------

/** An uploaded source archive: what it is called, how big it is and what it unpacks to. */
export interface UploadInfoDto {
  /** The zip file's name, or the folder's when the dashboard packed one. */
  name: string;
  /** Archive bytes as uploaded. */
  size: number;
  /** Regular files inside (system files and symlinks are not counted). */
  files: number;
  /** Bytes once unpacked. */
  bytes: number;
  uploadedAt: string;
}

/** Whether pushes reach the panel: the webhook on the repository, as last set up or checked. */
export interface GitHookStatusDto {
  /** pending: not set up yet (or being set up); failed: the panel could not create it, see `message`. */
  status: 'ok' | 'failed' | 'pending';
  message: string | null;
  /** Why it failed, as a code the dashboard can explain (`no_public_url`, `permission`, `unreachable`…). */
  reason: string | null;
  /** The address the repository should call. */
  url: string | null;
  updatedAt: string | null;
}

export type ProviderSourceDto<K extends GitProviderKind = GitProviderKind> = {
  type: K;
  providerId: string;
  /** The connection's name; null when it was removed. */
  providerName: string | null;
  /** Where the repository lives (`https://gitlab.com`, a GitLab of your own, `https://bitbucket.org`). */
  webUrl: string;
  repository: string;
  branch: string;
  webhook: GitHookStatusDto;
};

export type SourceDto =
  | { type: 'github'; installationId: number; repository: string; branch: string }
  // One member per host, so that checking `type` tells the members apart.
  | ProviderSourceDto<'gitlab'>
  | ProviderSourceDto<'bitbucket'>
  | { type: 'git'; url: string; branch: string }
  | { type: 'image'; image: string }
  /** Compose file kept in the panel. */
  | { type: 'raw' }
  /** A folder or zip uploaded to the panel; null until the first upload. */
  | { type: 'upload'; upload: UploadInfoDto | null };

export interface DeploymentSummaryDto {
  id: string;
  status: DeploymentStatus;
  trigger: DeploymentTrigger;
  commitSha: string | null;
  commitMessage: string | null;
  /** The archive this deployment was built from (upload sources). */
  upload: UploadInfoDto | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface ApplicationDto {
  id: string;
  projectId: string;
  serverId: string;
  serverName: string;
  /** What the application runs on: a cluster offers autoscaling and has no volumes, schedules or links. */
  serverKind: ServerKind;
  name: string;
  slug: string;
  description: string | null;
  kind: AppKind;
  status: AppStatus;
  source: SourceDto;
  sourceType: SourceType;
  buildType: BuildType;
  dockerfilePath: string;
  rootDirectory: string;
  installCommand: string | null;
  buildCommand: string | null;
  startCommand: string | null;
  outputDirectory: string | null;
  /** Dockerfile builds: the stage to build (`--target`), or the final one. */
  buildStage: string | null;
  /** Buildpack builds: the builder image, or the vendor's default when null. */
  buildpackBuilder: string | null;
  /** TorexBuilder: extra apt packages, as typed. */
  systemPackages: string | null;
  port: number | null;
  replicas: number;
  /** On a cluster: replicas grow with the load up to this many (`replicas` is the fewest); null keeps them fixed. */
  autoscaleMax: number | null;
  cpuLimit: number | null;
  memoryLimitMb: number | null;
  healthCheckPath: string | null;
  healthCheckTimeoutSec: number;
  strategy: DeployStrategy;
  autoDeploy: boolean;
  /** Primary public URL, if any domain is attached. */
  url: string | null;
  /** Address other apps in the same project reach this one at (`http://<slug>:<port>`; on a cluster the name of its Service), once it has run. */
  internalUrl: string | null;
  /** The one-click template this app was installed from, if any. */
  templateId: string | null;
  /** Compose apps: the file's path in the repository (null for other kinds). */
  composePath: string | null;
  /** Compose apps: an administrator allowed host-reaching features. */
  hostAccess: boolean;
  activeDeployment: DeploymentSummaryDto | null;
  latestDeployment: DeploymentSummaryDto | null;
  /** Configuration changed since the active deployment started; a redeploy applies it. */
  pendingChanges: boolean;
  deployHookUrl: string | null;
  /** Pull request previews (GitHub web apps): whether pull requests get one, and how many may run at once. */
  previewsEnabled: boolean;
  previewLimit: number;
  /** Set on a preview: the application it previews. */
  parentApplicationId: string | null;
  /** Set on a preview: the pull request it deploys. */
  pullRequest: { number: number; title: string; url: string; author: string | null } | null;
  createdAt: string;
  updatedAt: string;
}

/** `POST /api/applications/:id/build-plan`: what a build of the current branch would do, without building. */
export interface BuildPlanDto {
  builder: BuildType;
  /** `dockerfile`: the repository's file; `generated`: TorexBuilder's; `external`: the builder CLI decides. */
  mode: 'dockerfile' | 'generated' | 'external';
  /** Stack id such as `node`, `python`, `go`. */
  stack: string;
  /** Human-readable summary, e.g. "Next.js · pnpm · Node 22". */
  label: string;
  /** The Dockerfile that would be used (null for external builders). */
  dockerfile: string | null;
  /** Commit the plan was made from. */
  commit: { sha: string; message: string } | null;
  /** Things worth fixing before deploying. */
  warnings: string[];
}

/** `GET /api/applications/:id/preview-settings`. */
export interface PreviewSettingsDto {
  enabled: boolean;
  limit: number;
  /** Variables applied over the parent's in every preview, as `.env` text. */
  env: string;
  /** GitHub is connected and can reach this panel's webhook URL. */
  webhookReady: boolean;
}

/** One pull request preview of an application. `id` is the preview application's own id. */
export interface PreviewDto {
  id: string;
  number: number;
  title: string;
  /** The pull request on GitHub. */
  url: string;
  author: string | null;
  /** The pull request's head branch, which the preview deploys. */
  branch: string;
  status: AppStatus;
  /** Where the preview is served, when it has an address. */
  appUrl: string | null;
  latestDeployment: DeploymentSummaryDto | null;
  createdAt: string;
  updatedAt: string;
}

export interface DeploymentDto extends DeploymentSummaryDto {
  applicationId: string;
  projectId: string;
  commitAuthor: string | null;
  branch: string | null;
  imageTag: string | null;
  isActive: boolean;
  errorMessage: string | null;
  /** Stable reason code for `errorMessage`, for translation. */
  errorCode: string | null;
  /** What TorexAi makes of the failure, when the administrator lets it explain them. */
  explanation: string | null;
  sourceDeploymentId: string | null;
  createdBy: { id: string; name: string } | null;
  startedAt: string | null;
  buildDurationMs: number | null;
  durationMs: number | null;
  /** True when this deployment's image still exists and it can be rolled back to. */
  canRollback: boolean;
  /** Per-application number (#1, #2, …). */
  number: number;
}

/** What a history clean-up would remove, and the deployments it keeps (by number). */
export interface DeploymentCleanupDto {
  removable: number;
  keptActive: number | null;
  keptNewest: number | null;
}

/** A deployment in a team-wide list, with the application and project it belongs to. */
export interface TeamDeploymentDto extends DeploymentDto {
  applicationName: string;
  applicationKind: AppKind;
  projectName: string;
}

export interface NotificationChannelDto {
  id: string;
  name: string;
  kind: NotificationKind;
  locale: Locale;
  events: NotificationEvent[];
  enabled: boolean;
  /** Where messages go, with secrets elided (`chat -1001…890`, `hooks.slack.com/…/x7Kq`). */
  target: string;
  lastStatus: 'ok' | 'failed' | null;
  lastError: string | null;
  lastSentAt: string | null;
  createdAt: string;
}

/** How a person gets into a freshly installed template. */
export type TemplateAccess =
  /** The first visit creates the owner account (optionally at `path`); `database` when the wizard asks for the linked database's address and credentials. */
  | { kind: 'setup'; path?: string; database?: boolean }
  /** Credentials were generated at install time; they live in the app's variables. */
  | { kind: 'login'; user: string | { key: string }; passwordKey: string; path?: string }
  /** The image seeds a fixed first account that must be changed right away. */
  | { kind: 'default'; user: string; password: string; path?: string }
  /** An API key, stored in the app's variables. */
  | { kind: 'key'; key: string }
  /** Only a password (no user name), stored in the app's variables. */
  | { kind: 'password'; key: string }
  /** The image prints the first password in its log on the first start. */
  | { kind: 'logs' }
  /** The image writes the first password to a file inside the container. */
  | { kind: 'file'; path: string }
  /** A database client: sign in with a database's own credentials. */
  | { kind: 'database' }
  /** No web page to sign in to: it is run from the terminal, and the template's own guide says how. */
  | { kind: 'terminal' }
  /** No sign-in at all. */
  | { kind: 'open' };

export interface TemplateDto {
  id: string;
  name: string;
  category: TemplateCategory;
  website: string;
  image: string;
  /** The port the address leads to; 0 when the application has no web page and gets no address. */
  port: number;
  /** How many containers the application is made of; more than one is installed as a Compose application. */
  containers: number;
  /** Ports it opens on the server itself, past the proxy (`51820/udp`): a VPN server. Installing one takes a team administrator. */
  hostPorts: string[];
  /** Databases created and linked alongside the app. */
  services: ServiceType[];
  volumes: number;
  needsUrl: boolean;
  memoryMb: number;
  access: TemplateAccess;
  /** Shown first in the gallery. */
  featured: boolean;
}

export interface ComposeDto {
  /** The file: stored (raw source) or as last fetched from the repository; null before the first deploy. */
  content: string | null;
  /** Path in the repository; null for a stored file. */
  path: string | null;
  services: string[];
  hostAccess: boolean;
  /** Host-reaching features the current file uses (`service: feature`). */
  hostAccessNeeded: string[];
}

/** One running replica of an application's active deployment, as Docker reports it (on a cluster: a pod, in Docker's words). */
export interface ContainerDto {
  replica: number;
  name: string;
  /** The machine of the cluster the replica runs on; null on a Docker server and for a pod that has no place yet. */
  node: string | null;
  /** Compose service the container belongs to; null for ordinary apps. */
  service: string | null;
  /** Docker state (`running`, `restarting`, `exited`, …), or `missing` when the container is gone. */
  state: string;
  /** Docker health check result when the image defines one. */
  health: string | null;
  startedAt: string | null;
  restartCount: number;
  exitCode: number | null;
  oomKilled: boolean;
}

export interface DomainDto {
  id: string;
  /** The application served, or null for a domain on a service (file store). */
  applicationId: string | null;
  /** The service served (file store S3 endpoint), or null for an application domain. */
  serviceId: string | null;
  host: string;
  /** Path prefix ('/' for the whole host). */
  path: string;
  stripPath: boolean;
  https: boolean;
  port: number | null;
  /** Compose service receiving the traffic. */
  serviceName: string | null;
  /** Redirect-only domain target origin. */
  redirectTo: string | null;
  isGenerated: boolean;
  /** `record`: the kind of record that points the name at `expected`: `CNAME` when a cluster is reached by a hostname, else `A`. */
  dns: { status: DnsStatus; records: string[]; expected: string | null; record: 'A' | 'CNAME'; checkedAt: string | null };
  tls: { status: TlsStatus; issuer: string | null; expiresAt: string | null; message: string | null };
  createdAt: string;
}

export interface VolumeDto {
  id: string;
  applicationId: string;
  name: string;
  mountPath: string;
  /** The size of the disk asked of a Kubernetes cluster, in GiB; null on a Docker server, where a volume has none. */
  sizeGb: number | null;
  createdAt: string;
  /** Cron expression in the instance time zone; null: backed up by hand only. */
  backupSchedule: string | null;
  backupRetention: number;
  backupDestinationId: string | null;
  /** The application's containers are paused while a copy is taken. */
  backupPause: boolean;
  /** When the schedule next fires; null without one. */
  nextBackupAt: string | null;
  /** The newest backup, whatever became of it; null when there is none. */
  lastBackup: VolumeBackupDto | null;
  /** Backups that succeeded and are kept. */
  backupCount: number;
}

export interface VolumeBackupDto {
  id: string;
  volumeId: string;
  applicationId: string;
  status: BackupStatus;
  trigger: 'manual' | 'schedule' | 'before_restore';
  /** Size of the archive. */
  sizeBytes: number | null;
  /** Size of the files before compression. */
  rawBytes: number | null;
  errorMessage: string | null;
  remote: { destinationId: string; destinationName: string | null; key: string } | null;
  onServer: boolean;
  /** When it was restored as a check and came back whole. */
  checkedAt: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface LinkDto {
  id: string;
  applicationId: string;
  serviceId: string;
  serviceName: string;
  serviceType: ServiceType;
  prefix: string;
  /** Variable names this link injects. */
  keys: string[];
  createdAt: string;
}

export interface CronJobDto {
  id: string;
  applicationId: string;
  name: string;
  schedule: string;
  command: string;
  enabled: boolean;
  timeoutSec: number;
  nextRunAt: string | null;
  lastRun: CronRunDto | null;
  createdAt: string;
}

export interface CronRunDto {
  id: string;
  cronJobId: string;
  status: CronRunStatus;
  exitCode: number | null;
  trigger: 'schedule' | 'manual';
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
}

/** A scheduled job in the team-wide list, with where it runs. */
export interface TeamCronJobDto extends CronJobDto {
  applicationName: string;
  projectId: string;
  projectName: string;
  serverName: string;
}

// ---------------------------------------------------------------------------
// Database services
// ---------------------------------------------------------------------------

export type ServiceCredentialField = 'username' | 'password' | 'database' | 'rootPassword';

export interface ServiceCatalogEntryDto {
  type: ServiceType;
  label: string;
  versions: string[];
  defaultVersion: string;
  port: number;
  supportsBackup: boolean;
  /** Default memory ceiling of a new service, in MB. */
  memoryMb: number;
  /** Credentials this engine has, and so the ones that can be chosen by hand when creating it. */
  credentialFields: ServiceCredentialField[];
}

export interface ServiceDto {
  id: string;
  projectId: string;
  serverId: string;
  serverName: string;
  name: string;
  slug: string;
  type: ServiceType;
  version: string;
  status: ServiceStatus;
  statusMessage: string | null;
  statusReason: string | null;
  internalHost: string;
  internalPort: number;
  publicPort: number | null;
  cpuLimit: number | null;
  memoryLimitMb: number | null;
  backupSchedule: string | null;
  backupRetention: number;
  backupDestinationId: string | null;
  liveCopy: boolean;
  /** Null for an engine that cannot have one. */
  liveCopyState: LiveCopyStateDto | null;
  linkedApplications: { id: string; name: string }[];
  createdAt: string;
  updatedAt: string;
}

/** The copy of a database that follows it on the standby server of its server. */
export interface LiveCopyStateDto {
  /** `waiting`: no standby server is chosen, or the database does not run. */
  status: 'off' | 'waiting' | 'copying' | 'live' | 'behind';
  /** The standby server of the database's server. */
  server: { id: string; name: string } | null;
  /** How much of the first copy has arrived, 0 to 1. */
  progress: number | null;
  /** When it last had everything the database had. */
  syncedAt: string | null;
  error: string | null;
}

// ---------------------------------------------------------------------------
// File store (S3-compatible object storage)
// ---------------------------------------------------------------------------

export interface StorageBucketDto {
  name: string;
  /** Anyone may read objects (the bucket is served without credentials). */
  public: boolean;
  /** Counts are from the engine's statistics and may lag a few seconds. */
  objects: number | null;
  bytes: number | null;
  createdAt: string | null;
}

export interface StorageObjectDto {
  /** Full key, e.g. `avatars/2026/01.png`. */
  key: string;
  /** Last path segment, for display. */
  name: string;
  size: number;
  lastModified: string;
  etag: string | null;
  contentType: string | null;
}

/** One page of a bucket listing: folders (common prefixes) first, then objects. */
export interface StorageListingDto {
  bucket: string;
  prefix: string;
  folders: string[];
  objects: StorageObjectDto[];
  nextCursor: string | null;
}

export interface StorageKeyDto {
  id: string;
  name: string;
  accessKeyId: string;
  /** Buckets the key may use; null means every bucket, now and later. */
  buckets: string[] | null;
  permission: StoragePermission;
  /** Keys the panel made for its own use (backup destinations) cannot be edited, only revoked with their destination. */
  managedBy: 'user' | 'backups';
  createdAt: string;
  lastUsedAt: string | null;
}

/** `POST /api/services/:id/storage/keys` answers with the secret, once. */
export interface StorageKeyCreatedDto extends StorageKeyDto {
  secretAccessKey: string;
}

/** How to reach the file store from outside and inside, for the connection guide. */
export interface StorageOverviewDto {
  /** `https://files.example.uz` when a domain is set, else the public port, else null. */
  endpoint: string | null;
  /** Reachable only from applications in the same project. */
  internalEndpoint: string;
  region: string;
  /** Always path-style (`endpoint/bucket/key`). */
  forcePathStyle: true;
  /** Root credentials are shown on request through `GET /api/services/:id/credentials`, as for databases. */
  rootAccessKeyId: string;
  buckets: number;
  keys: number;
  /** The S3 backup destination that writes into this store, if one was set up. */
  backupDestinationId: string | null;
  /** Totals from the engine, when it reports them. */
  usage: { objects: number; bytes: number } | null;
}

export interface ServiceCredentialsDto {
  username: string | null;
  password: string;
  database: string | null;
  internalUrl: string;
  publicUrl: string | null;
  /** Variables a linked application receives (unprefixed). */
  env: Record<string, string>;
}

export interface BackupDto {
  id: string;
  serviceId: string;
  status: BackupStatus;
  trigger: 'manual' | 'schedule';
  sizeBytes: number | null;
  errorMessage: string | null;
  /** The copy off the server, when one was uploaded. */
  remote: { destinationId: string; destinationName: string | null; key: string } | null;
  /** Whether the file is still on the server (false: only the S3 copy is left). */
  onServer: boolean;
  /** When it was restored into a throwaway container and came back whole; null when it was not tried. */
  checkedAt: string | null;
  startedAt: string;
  finishedAt: string | null;
}

// ---------------------------------------------------------------------------
// GitHub
// ---------------------------------------------------------------------------

export interface GithubStatusDto {
  configured: boolean;
  app: GithubAppDto | null;
  installations: GithubInstallationDto[];
  /**
   * Installations GitHub reported that no team has claimed yet (an organization owner approved an install request
   * after the panel's link expired, or the app was installed straight from GitHub). Team admins only; empty otherwise.
   */
  pending: GithubInstallationDto[];
  /** Base URL GitHub must be able to reach for webhooks; null until configured. */
  webhookUrl: string | null;
  publicUrlReady: boolean;
}

export interface GithubAppDto {
  id: number;
  slug: string;
  name: string;
  htmlUrl: string;
  owner: string;
  /** Whether `owner` is a user or an organization; null for apps created before this was recorded. */
  ownerType: 'User' | 'Organization' | null;
  /**
   * A public app can be installed on any account the user administers; a private one only on `owner`.
   * Null for apps created before visibility was recorded (those were private).
   */
  public: boolean | null;
  /** The app's settings page on GitHub (its visibility is changed there under "Advanced"). */
  settingsUrl: string;
}

/** A GitLab or Bitbucket account connected with a token. The token itself never leaves the server. */
export interface GitProviderDto {
  id: string;
  kind: GitProviderKind;
  name: string;
  /** API and web origin: `https://gitlab.com`, a GitLab of your own, or `https://bitbucket.org`. */
  baseUrl: string;
  account: { login: string; name: string | null; avatarUrl: string | null };
  /** Bitbucket: the one workspace this connection is limited to. */
  workspace: string | null;
  /** Bitbucket: the token is sent with an Atlassian account email (Basic auth). */
  hasEmail: boolean;
  /** Where repositories send pushes; null until the panel has a public address. */
  webhookUrl: string | null;
  /** Applications and stacks using it (a connection in use cannot be removed). */
  usedBy: number;
  createdAt: string;
  updatedAt: string;
}

/** A repository on any connected host, as the repository chooser lists it. */
export interface GitRepositoryDto {
  id: string;
  fullName: string;
  private: boolean;
  defaultBranch: string;
  description: string | null;
  updatedAt: string | null;
  language: string | null;
}

/** For setting a webhook up by hand: the address and the secret to give it (administrators only). */
export interface GitProviderWebhookDto {
  url: string | null;
  secret: string;
}

export interface GithubInstallationDto {
  id: number;
  accountLogin: string;
  accountType: 'User' | 'Organization';
  avatarUrl: string | null;
  repositorySelection: 'all' | 'selected';
  createdAt: string;
}

export interface GithubRepositoryDto {
  id: number;
  fullName: string;
  private: boolean;
  defaultBranch: string;
  description: string | null;
  updatedAt: string | null;
  language: string | null;
}

export interface GithubManifestDto {
  /** Form action the browser must POST `manifest` to. */
  action: string;
  manifest: string;
}

// ---------------------------------------------------------------------------
// Platform
// ---------------------------------------------------------------------------

export interface PlatformSettingsDto {
  /** IANA time zone every clock in the panel and every container (`TZ`) uses. */
  timezone: string;
  platformDomain: string | null;
  appsDomain: string | null;
  acmeEmail: string | null;
  buildConcurrency: number;
  imageRetention: number;
  metricsRetentionDays: number;
  panelBackupDestinationId: string | null;
  /** The panel's own nightly backup: when the last good one was made, what went wrong since, and whether it is in S3. */
  panelBackup: { at: string | null; error: string | null; remote: boolean };
  allowGithubSignup: boolean;
  publicUrl: string | null;
  publicIp: string | null;
  /** A hostname that already points at this server (`<ip>.sslip.io`), for a panel without a domain of its own. Null when the server has no public IPv4 address. */
  suggestedDomain: string | null;
  /** Passkeys bound to the current panel domain: they stop working if it changes. */
  domainPasskeys: number;
}

/** The panel domain as a visitor would find it right now: where it resolves, and what certificate it serves. */
export interface PanelDomainStatusDto {
  host: string | null;
  /** The name is under a wildcard DNS service (sslip.io, nip.io). */
  wildcard: boolean;
  dns: { status: DnsStatus; records: string[]; expected: string | null } | null;
  tls: { status: TlsStatus; issuer: string | null; expiresAt: string | null; message: string | null } | null;
  /** The proxy that terminates HTTPS is running on this server. */
  proxyRunning: boolean;
  checkedAt: string;
}

export interface OverviewDto {
  projects: number;
  applications: { total: number; running: number; failed: number; building: number };
  services: { total: number; running: number };
  servers: { total: number; ready: number };
  recentDeployments: TeamDeploymentDto[];
}

export interface HealthDto {
  status: 'ok' | 'degraded';
  version: string;
  /** Git commit the running build was made from (null for local or untagged builds). */
  commit: string | null;
  uptimeSec: number;
  checks: Record<string, { ok: boolean; detail?: string }>;
}

// ---------------------------------------------------------------------------
// Proxy
// ---------------------------------------------------------------------------

/** One route the proxy on a server serves. */
export interface ProxyRouteDto {
  host: string;
  path: string;
  stripPath: boolean;
  https: boolean;
  /** `container:port` addresses; empty while nothing healthy is serving. */
  upstreams: string[];
  /** Redirect-only route: where requests are sent. */
  redirectTo: string | null;
  /** The application (or the panel) the route belongs to. */
  label: string;
}

/** What the proxy on a server is doing, with the exact configuration it was given. */
export interface ProxyOverviewDto {
  running: boolean;
  version: string | null;
  /** The configuration below is the one the proxy has loaded. */
  inSync: boolean;
  routes: ProxyRouteDto[];
  /** Caddy's JSON configuration, generated from the database (read-only). */
  config: string;
}
