/**
 * Control-plane entry point.
 */
import { serve, type ServerType } from '@hono/node-server';
import type { Server } from 'node:http';
import { AiManager } from './ai/manager.ts';
import { McpManager } from './mcp/manager.ts';
import { detectBuilders } from './build/tools.ts';
import { ComposeEngine } from './compose/engine.ts';
import { DbConsole } from './database/console.ts';
import { openDatabase } from './db/database.ts';
import { Deployer } from './deploy/deployer.ts';
import { Reconciler } from './deploy/reconciler.ts';
import { DomainChecker } from './domains/checker.ts';
import { DnsSwitch } from './domains/dns.ts';
import { GithubApp } from './github/app.ts';
import { createHttpApp } from './http/app.ts';
import { StepUps } from './http/stepup.ts';
import { CronRunner } from './jobs/cron.ts';
import { Maintenance } from './jobs/maintenance.ts';
import { Scheduler } from './jobs/scheduler.ts';
import { loadConfig } from './lib/config.ts';
import { errorMessage } from './lib/errors.ts';
import { createLogger } from './lib/logger.ts';
import { eachLimit } from './lib/pool.ts';
import { Secrets } from './lib/secrets.ts';
import { applyRestore, PanelBackup } from './jobs/panel-backup.ts';
import { ResourceAlerts } from './metrics/alerts.ts';
import { MetricsCollector } from './metrics/collector.ts';
import { Notifier } from './notifications/notifier.ts';
import { PreviewManager } from './previews/manager.ts';
import { KubeClusters } from './kube/cluster.ts';
import { KubeDisks } from './kube/disks.ts';
import { KubePods } from './kube/pods.ts';
import { KubeProxy } from './kube/proxy.ts';
import { KubeWorkloads } from './kube/workloads.ts';
import { ProxyManager } from './proxy/manager.ts';
import { EventBus } from './realtime/bus.ts';
import { ConnectionManager } from './servers/connections.ts';
import { Failover } from './servers/failover.ts';
import { PanelStandby, installationId, standBy } from './servers/standby.ts';
import { ServerManager } from './servers/manager.ts';
import { clearLeftSessions } from './servers/ssh.ts';
import { LiveCopies } from './services/live-copy.ts';
import { ServiceManager } from './services/manager.ts';
import { StorageManager } from './storage/manager.ts';
import { TransferManager } from './transfer/manager.ts';
import { createStores } from './store/index.ts';
import { TerminalGateway } from './terminal/gateway.ts';
import { UpdateChecker } from './updates/checker.ts';
import { VolumeBackups } from './volumes/backups.ts';
import { GitProviders } from './git/service.ts';
import type { Context } from './context.ts';

/** Upper bound for a graceful stop (deployments in flight get this long to wind down). */
const SHUTDOWN_GRACE_MS = 20_000;

export async function createContext(overrides: Parameters<typeof loadConfig>[1] = {}): Promise<Context> {
  const config = loadConfig(process.env, overrides);
  const logger = createLogger({ level: config.logLevel, json: config.env === 'production', bindings: { service: 'torexploy' } });
  const db = openDatabase(config.databasePath);
  const secrets = new Secrets(config.secretKey);
  const stores = createStores(db, secrets);
  // The time zone is a setting; `PLOY_TIMEZONE` only seeds it (a fresh install, or one from before the setting existed).
  stores.settings.seedPlatform({ timezone: config.timezone });
  const bus = new EventBus();
  const connections = new ConnectionManager(config, stores, secrets, logger);
  const kubeDeps = { stores, connections, config, logger };
  const kubeProxy = new KubeProxy({ ...kubeDeps, installation: installationId(config.dataDir) });
  const kube = {
    workloads: new KubeWorkloads(kubeDeps),
    pods: new KubePods(kubeDeps),
    disks: new KubeDisks(kubeDeps),
    proxy: kubeProxy,
    clusters: new KubeClusters({ ...kubeDeps, secrets, bus, proxy: kubeProxy, ensureProxy: async (serverId) => void (await proxy.ensureProxy(serverId)) }),
  };
  const proxy = new ProxyManager(config, stores, connections, logger, kube);
  // Which builder CLIs this control plane has (nixpacks, railpack, pack) decides what the dashboard offers.
  logger.debug('Builders available', { builders: await detectBuilders() });

  // Collaborators reference each other through the context, so it is assembled in two steps.
  const ctx = { config, logger, stores, secrets, bus, connections, proxy, kube, stepUps: new StepUps(), startedAt: Date.now() } as Context;
  ctx.servers = new ServerManager(ctx);
  ctx.failover = new Failover(ctx);
  ctx.panelStandby = new PanelStandby(ctx);
  ctx.deployer = new Deployer(ctx);
  ctx.compose = new ComposeEngine(ctx);
  ctx.reconciler = new Reconciler(ctx);
  ctx.services = new ServiceManager(ctx);
  ctx.liveCopies = new LiveCopies(ctx);
  ctx.storage = new StorageManager(ctx);
  ctx.github = new GithubApp(ctx);
  ctx.gitProviders = new GitProviders(ctx);
  ctx.metrics = new MetricsCollector(ctx);
  ctx.alerts = new ResourceAlerts(ctx);
  ctx.panelBackup = new PanelBackup(ctx);
  ctx.domains = new DomainChecker(ctx);
  ctx.dns = new DnsSwitch(ctx);
  ctx.cron = new CronRunner(ctx);
  ctx.maintenance = new Maintenance(ctx);
  ctx.notifier = new Notifier(ctx);
  ctx.previews = new PreviewManager(ctx);
  ctx.updates = new UpdateChecker(ctx);
  ctx.volumeBackups = new VolumeBackups(ctx);
  ctx.dbConsole = new DbConsole(ctx);
  ctx.ai = new AiManager(ctx);
  ctx.mcp = new McpManager(ctx);
  ctx.transfers = new TransferManager(ctx);
  return ctx;
}

function schedule(ctx: Context): Scheduler {
  const scheduler = new Scheduler(ctx.logger);
  const minute = 60_000;
  scheduler.every('metrics', 15_000, () => ctx.metrics.collect(), 5_000);
  scheduler.every('alerts', 5 * minute, () => ctx.alerts.check(), 3 * minute);
  scheduler.every('servers', 30_000, () => ctx.servers.refresh());
  scheduler.every('live-copies', 15_000, () => ctx.liveCopies.tick(), 30_000);
  scheduler.every('failover', 30_000, () => ctx.failover.tick(), 90_000);
  scheduler.every('panel-standby', 5 * minute, () => ctx.panelStandby.tick(), minute);
  scheduler.every('panel-alive', minute, () => ctx.panelStandby.beat());
  scheduler.every('reconcile', minute, () => ctx.reconciler.reconcileAll(), 20_000);
  scheduler.every('cron', 15_000, () => ctx.cron.tick());
  scheduler.every('backups', 30_000, () => ctx.maintenance.runBackups());
  scheduler.every('panel-backup', 10 * minute, () => ctx.panelBackup.tick(), minute);
  scheduler.every('dns', 5 * minute, () => ctx.dns.tick(), minute);
  scheduler.every('domains', 5 * minute, () => ctx.domains.sweep(), 2 * minute);
  scheduler.every('auth-prune', 10 * minute, () => ctx.maintenance.pruneAuth());
  scheduler.every('retention', 60 * minute, () => ctx.maintenance.pruneRetention(), 5 * minute);
  scheduler.every('workspaces', 30 * minute, () => ctx.maintenance.pruneWorkspaces(), 10 * minute);
  scheduler.every('docker-prune', 24 * 60 * minute, () => ctx.maintenance.pruneDocker(), 60 * minute);
  scheduler.every('ai-workspaces', 6 * 60 * minute, () => ctx.ai.prune(), 15 * minute);
  scheduler.every('ai-skills', 3 * 60 * minute, () => ctx.ai.skills.syncDue(), 2 * minute);
  scheduler.every('oauth-prune', 60 * minute, () => ctx.mcp.oauth.prune(), 20 * minute);
  scheduler.every('transfers-prune', 60 * minute, () => ctx.transfers.prune(), 10 * minute);
  scheduler.every('wal-checkpoint', 30 * minute, () => ctx.stores.db.checkpoint());
  return scheduler;
}

async function start(): Promise<void> {
  // A backup unpacked by `cli.ts restore` takes the database's place before anything has opened it.
  const found = loadConfig();
  // A second panel waits here until the first one dies.
  await standBy(found);
  const kept = applyRestore(found.dataDir, found.databasePath);
  clearLeftSessions();
  const ctx = await createContext();
  const { config, logger, stores } = ctx;
  if (kept !== null) logger.info('The panel was restored from a backup', { previousDatabase: kept });

  const replaced = await ctx.panelStandby.takeOver();
  if (replaced !== null) ctx.failover.waitedFor(replaced.id);
  await ctx.panelStandby.fenceAtStart();

  // Recovery before accepting work: interrupted deployments, runs and backups are closed out.
  ctx.deployer.recover();
  ctx.cron.initialize();
  stores.backups.failInterrupted();
  await ctx.volumeBackups.recover();
  await ctx.transfers.recover();

  const app = createHttpApp(ctx);
  const server: ServerType = serve({ fetch: app.fetch, hostname: config.host, port: config.port }, (info) => {
    logger.info('TorexPloy is listening', { url: `http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${info.port}`, version: config.version, dataDir: config.dataDir });
  });
  // Source archives and file-store objects arrive as one body, which on a slow uplink takes longer than Node's
  // default five minutes for a whole request. Headers still have to arrive within the default minute.
  (server as Server).requestTimeout = 60 * 60_000;

  const terminals = new TerminalGateway(ctx);
  terminals.attach(server as Server);

  // Bring servers up in the background; the API is usable immediately.
  void (async () => {
    if (stores.users.count() > 0) await ctx.servers.bootstrapLocal().catch(() => undefined);
    // Side by side: one server that is down costs its whole connection timeout, and the rest must not wait for it.
    const rows = stores.servers.listAll();
    // A cluster can take minutes (its nodes, its proxy), and is watched by its own verification once it is ready: the Docker servers do not wait for it.
    for (const record of rows) if (record.kind === 'kubernetes' && !ctx.servers.waitsForPerson(record)) void ctx.servers.verify(record.id).catch(() => undefined);
    const remote = rows.filter((record) => record.kind === 'ssh' && record.hostKey !== null);
    await eachLimit(remote, 8, (record) => ctx.servers.verify(record.id).then(
      () => undefined,
      () => undefined,
    ));
    for (const record of stores.servers.listAll()) {
      if (stores.servers.get(record.id)?.status === 'ready') ctx.reconciler.watch(record.id);
    }
    await ctx.reconciler.reconcileAll();
  })().catch((error) => logger.warn('Startup reconciliation failed', { error: errorMessage(error) }));
  void ctx.maintenance
    .sealRecoveryCodes()
    .then((sealed) => sealed > 0 && logger.info('Recovery codes stored before now have the slow hash', { codes: sealed }))
    .catch((error) => logger.warn('Sealing recovery codes failed', { error: errorMessage(error) }));

  const scheduler = schedule(ctx);
  ctx.updates.start();
  ctx.dbConsole.start();
  ctx.ai.start();

  let stopping = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) {
      // A second Ctrl+C means "now".
      logger.warn('Forced exit', { signal });
      process.exit(1);
    }
    stopping = true;
    logger.info('Shutting down', { signal });
    // Never hang: whatever is still running after the grace period is abandoned.
    setTimeout(() => {
      logger.error('Shutdown took too long; exiting');
      process.exit(1);
    }, SHUTDOWN_GRACE_MS).unref();
    scheduler.stop();
    ctx.updates.stop();
    ctx.reconciler.stopAll();
    ctx.liveCopies.stop();
    ctx.domains.stop();
    terminals.close();
    ctx.ai.stop();
    await ctx.dbConsole.stop().catch(() => undefined);
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    // Open dashboards hold SSE streams forever; close() alone would wait for them indefinitely.
    (server as Server).closeAllConnections();
    await closed;
    await ctx.cron.stopAll();
    await ctx.deployer.shutdown();
    await ctx.notifier.flush();
    await ctx.connections.closeAll();
    stores.db.checkpoint();
    stores.db.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('unhandledRejection', (error) => logger.error('Unhandled rejection', { error }));
}

if (import.meta.main) {
  start().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
