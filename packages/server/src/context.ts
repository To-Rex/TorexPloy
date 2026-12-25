/**
 * The process-wide dependency graph.
 *
 * Built once in `main.ts`. Modules receive the whole context and reach their
 * collaborators through it lazily, which keeps construction order simple
 * (the deployer needs GitHub tokens; the GitHub webhook needs the deployer).
 */
import type { PlatformEvent } from '@ploy/shared';
import type { AiManager } from './ai/manager.ts';
import type { McpManager } from './mcp/manager.ts';
import type { ComposeEngine } from './compose/engine.ts';
import type { Deployer } from './deploy/deployer.ts';
import type { DbConsole } from './database/console.ts';
import type { Reconciler } from './deploy/reconciler.ts';
import type { DomainChecker } from './domains/checker.ts';
import type { DnsSwitch } from './domains/dns.ts';
import type { GitProviders } from './git/service.ts';
import type { GithubApp } from './github/app.ts';
import type { StepUps } from './http/stepup.ts';
import type { CronRunner } from './jobs/cron.ts';
import type { Maintenance } from './jobs/maintenance.ts';
import type { AppConfig } from './lib/config.ts';
import type { Logger } from './lib/logger.ts';
import type { Secrets } from './lib/secrets.ts';
import type { ResourceAlerts } from './metrics/alerts.ts';
import type { PanelBackup } from './jobs/panel-backup.ts';
import type { MetricsCollector } from './metrics/collector.ts';
import type { Notifier } from './notifications/notifier.ts';
import type { PreviewManager } from './previews/manager.ts';
import type { KubeClusters } from './kube/cluster.ts';
import type { KubeDisks } from './kube/disks.ts';
import type { KubePods } from './kube/pods.ts';
import type { KubeProxy } from './kube/proxy.ts';
import type { KubeWorkloads } from './kube/workloads.ts';
import type { ProxyManager } from './proxy/manager.ts';
import type { EventBus } from './realtime/bus.ts';
import type { Failover } from './servers/failover.ts';
import type { PanelStandby } from './servers/standby.ts';
import type { ConnectionManager } from './servers/connections.ts';
import type { ServerManager } from './servers/manager.ts';
import type { LiveCopies } from './services/live-copy.ts';
import type { ServiceManager } from './services/manager.ts';
import type { StorageManager } from './storage/manager.ts';
import type { TransferManager } from './transfer/manager.ts';
import type { Stores } from './store/index.ts';
import type { UpdateChecker } from './updates/checker.ts';
import type { VolumeBackups } from './volumes/backups.ts';

export interface Context {
  config: AppConfig;
  logger: Logger;
  stores: Stores;
  secrets: Secrets;
  bus: EventBus;
  connections: ConnectionManager;
  proxy: ProxyManager;
  /** Kubernetes clusters as a place to run applications: what the Docker client is for the other servers. */
  kube: { workloads: KubeWorkloads; pods: KubePods; disks: KubeDisks; proxy: KubeProxy; clusters: KubeClusters };
  servers: ServerManager;
  failover: Failover;
  panelStandby: PanelStandby;
  deployer: Deployer;
  compose: ComposeEngine;
  reconciler: Reconciler;
  services: ServiceManager;
  liveCopies: LiveCopies;
  storage: StorageManager;
  github: GithubApp;
  gitProviders: GitProviders;
  metrics: MetricsCollector;
  alerts: ResourceAlerts;
  panelBackup: PanelBackup;
  domains: DomainChecker;
  dns: DnsSwitch;
  cron: CronRunner;
  maintenance: Maintenance;
  notifier: Notifier;
  previews: PreviewManager;
  updates: UpdateChecker;
  volumeBackups: VolumeBackups;
  /** The database console's connections. */
  dbConsole: DbConsole;
  /** TorexAi: its settings and the conversations being answered. */
  ai: AiManager;
  /** The MCP server outside agents connect to, OAuth for them, and the command line's sign-ins. */
  mcp: McpManager;
  /** Projects moving between panels: exports, imports, transfer links. */
  transfers: TransferManager;
  /** Fresh confirmations of a session's owner (GitHub or a passkey), which stand in for the password for a few minutes. */
  stepUps: StepUps;
  startedAt: number;
}

/** Publish to every team that can see a resource. `null` broadcasts (server events on the shared host). */
export function emit(ctx: Context, teamId: string | null, event: PlatformEvent): void {
  if (teamId !== null) {
    ctx.bus.emit(teamId, event);
    return;
  }
  for (const team of ctx.stores.db.all('SELECT id FROM teams')) ctx.bus.emit(String(team.id), event);
}
