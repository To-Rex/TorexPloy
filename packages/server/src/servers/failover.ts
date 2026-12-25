/**
 * What ran on a server that died starts on its standby server.
 *
 * A server counts as dead when, for some minutes on end, the panel cannot reach it, its SSH does not even greet, and
 * its proxy answers nothing to the standby server, which looks from another place. One of these alone is a fault on
 * the way there, and moving because of it would leave everything running twice.
 *
 * Applications are deployed again from the same commit, archive or image. Databases and volumes go along only when
 * the owner allowed it, because they come from their last backup and what was written since is not in it. A database
 * with a live copy on the standby server (`LiveCopies`) needs no such permission: it continues on that copy.
 *
 * What uses each other moves together or stays together. Everything a group needs is made ready beside the original,
 * in volumes of its own, and one transaction then says it lives there now: a panel that restarts in the middle starts
 * the group again, a group that cannot be made ready stays where it was, and a server that returns before the end
 * keeps it with nothing lost. A server that returns later loses the containers of what moved (the reconciler removes
 * them) but never the volumes.
 */
import { connect, isIP } from 'node:net';
import { parse } from 'yaml';
import { emit, type Context } from '../context.ts';
import { resolveAppEnv } from '../deploy/env.ts';
import { appVolume, idPart, LABEL_APP, LABEL_MANAGED, serviceVolume } from '../docker/naming.ts';
import { generateDomain } from '../domains/generate.ts';
import { errorMessage } from '../lib/errors.ts';
import { eachLimit } from '../lib/pool.ts';
import type { ApplicationRecord, BackupRecord, MoveRecord, ServerRecord, ServiceRecord, Stores } from '../store/index.ts';

const PROBE_MS = 5_000;
const ATTEMPTS = 3;
const CONCURRENCY = 3;
/** Engines that hold what can be made again: they start empty rather than keep an application from moving. */
const DISPOSABLE = new Set(['redis', 'rabbitmq']);
/** Holds the time of the outage that was dealt with, so that what could not move is not tried forever. */
const doneKey = (serverId: string): string => `failover.${serverId}`;

export interface MoveReport {
  moved: string[];
  /** What has its data from a backup or, when `live`, from its live copy, and from when. */
  restored: { name: string; at: string; live?: true }[];
  stayed: string[];
  /** Domains whose DNS records point to the new server already. */
  switched: string[];
  /** Domains that the owner has to point there. */
  hosts: string[];
}

/** Whether a stack keeps files of its own. What a repository's compose file says is not known here, so it counts as yes. */
function keepsFiles(app: ApplicationRecord): boolean {
  if (app.composeFile === null) return true;
  try {
    const { services = {} } = parse(app.composeFile) as { services?: Record<string, { volumes?: unknown[] } | null> };
    return Object.values(services).some((service) => (service?.volumes?.length ?? 0) > 0);
  } catch {
    return true;
  }
}

/** Newest first; a copy made only to undo a restore is not what the owner wants back. */
const serviceBackups = (stores: Stores, id: string) => stores.backups.listForService(id).filter((backup) => backup.status === 'succeeded');
const volumeBackups = (stores: Stores, id: string) => stores.volumeBackups.listForVolume(id).filter((backup) => backup.status === 'succeeded' && backup.trigger !== 'before_restore');
/** The last try takes the backup before the newest, in case that one is damaged. */
const pick = <T>(backups: T[], attempt: number): T | undefined => (attempt === ATTEMPTS ? backups[1] : undefined) ?? backups[0];

/** A live copy that was in step this shortly before its server was last seen has all but the last moments. */
const IN_STEP_MS = 10 * 60_000;
const followed = (stores: Stores, server: ServerRecord, to: string | null, id: string): boolean => {
  const copy = stores.liveCopies.get(id);
  return copy !== undefined && copy.serverId === to && (copy.status === 'promoted' || (copy.status === 'live' && copy.syncedAt !== null && Date.parse(copy.syncedAt) > Date.parse(server.lastSeenAt ?? '') - IN_STEP_MS));
};

/** What the database `id` of a dead server starts with on the server `to`: its live copy, a backup, or nothing. */
function dataOf(stores: Stores, server: ServerRecord, to: string | null, id: string, attempt = 1): 'copy' | BackupRecord | undefined {
  const backup = server.standbyData ? pick(serviceBackups(stores, id), attempt) : undefined;
  if (backup !== undefined && attempt === ATTEMPTS) return backup;
  const copy = stores.liveCopies.get(id);
  // One that had fallen behind long before is worth no more than a backup, and only the newer of the two is.
  const newer = copy?.status === 'live' && copy.serverId === to && server.standbyData && (copy.syncedAt ?? '') > (backup?.startedAt ?? '');
  return newer || followed(stores, server, to, id) ? 'copy' : backup;
}

/** What of a server can start elsewhere, in groups that use each other, and the names of what cannot. */
export function planMoves(stores: Stores, server: ServerRecord): { groups: Pick<MoveRecord, 'services' | 'applications'>[]; stayed: string[] } {
  const services = stores.services.listForServer(server.id);
  const groups: { services: ServiceRecord[]; applications: ApplicationRecord[] }[] = services.map((service) => ({ services: [service], applications: [] }));
  for (const app of stores.applications.listForServer(server.id)) {
    const linked = new Set(stores.links.listForApplication(app.id).map((link) => link.serviceId));
    // An address written by hand reaches a database just as a link does.
    const values = Object.values(resolveAppEnv(stores, app).env);
    const uses = (service: ServiceRecord): boolean => linked.has(service.id) || (service.projectId === app.projectId && values.some((value) => value.includes(`${service.slug}:${service.internalPort}`)));
    const joined = groups.filter((group) => group.services.some(uses));
    for (const group of joined) groups.splice(groups.indexOf(group), 1);
    groups.push({ services: joined.flatMap((group) => group.services), applications: [...joined.flatMap((group) => group.applications), app] });
  }
  const movable = (group: (typeof groups)[number]): boolean =>
    group.services.every((service) => dataOf(stores, server, server.standbyServerId, service.id) !== undefined || (DISPOSABLE.has(service.type) && (server.standbyData || group.services.some(({ id }) => followed(stores, server, server.standbyServerId, id))))) &&
    group.applications.every((app) => (app.kind !== 'compose' || !keepsFiles(app)) && stores.volumes.listForApplication(app.id).every((volume) => server.standbyData && volumeBackups(stores, volume.id).length > 0));
  const ids = (records: { id: string }[]): string[] => records.map((record) => record.id);
  return {
    // What has nothing to restore is back within a minute, so it goes first.
    groups: groups.filter(movable).sort((a, b) => a.services.length - b.services.length).map((group) => ({ services: ids(group.services), applications: ids(group.applications) })),
    stayed: groups.filter((group) => !movable(group)).flatMap((group) => [...group.services, ...group.applications].map((record) => record.name)),
  };
}

/** Whether something at this address speaks first (`greets`: an SSH server does) or at least accepts a connection. */
export function answers(host: string, port: number, greets: boolean, timeoutMs = PROBE_MS): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (result: boolean): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    socket.once(greets ? 'data' : 'connect', () => done(true));
    socket.once('error', () => done(false));
    socket.once('close', () => done(false));
  });
}

export class Failover {
  private readonly ctx: Context;
  /** Since when a server has given no sign of life, by its id. */
  private readonly silent = new Map<string, number>();
  private readonly attempts = new Map<string, number>();
  /** By the server that died; kept until everything planned has moved. */
  private readonly reports = new Map<string, MoveReport>();

  constructor(ctx: Context) {
    this.ctx = ctx;
  }

  /** The owner chose differently: what stayed because of the old choice gets another look. */
  reconsider(serverId: string): void {
    this.ctx.stores.settings.setRaw(doneKey(serverId), null);
  }

  /** The standby panel has watched this server be silent long enough before it took over. */
  waitedFor(serverId: string): void {
    this.silent.set(serverId, 0);
  }

  async tick(): Promise<void> {
    const { stores, logger } = this.ctx;
    await eachLimit(stores.servers.listAll(), 8, (server) =>
      this.watch(server).catch((error: unknown) => logger.warn('Could not tell what a dead server leaves behind', { serverId: server.id, error: errorMessage(error) })),
    );
    await eachLimit(stores.servers.moves(), CONCURRENCY, (move) => this.attempt(move));
    this.finish();
  }

  private async watch(server: ServerRecord): Promise<void> {
    const { stores, config } = this.ctx;
    const target = server.standbyServerId === null ? undefined : stores.servers.get(server.standbyServerId);
    // Only a Docker server reached over SSH moves: the panel's own machine has its standby panel, and a cluster looks after its nodes itself.
    if (server.kind !== 'ssh' || server.lastSeenAt === null || target?.status !== 'ready' || this.returned(server.id) || stores.settings.getRaw(doneKey(server.id)) === server.lastSeenAt || (await this.alive(server, target))) {
      this.silent.delete(server.id);
      return;
    }
    const since = this.silent.get(server.id) ?? Date.now();
    this.silent.set(server.id, since);
    if (Date.now() - since < config.failoverAfterMs) return;
    this.silent.delete(server.id);
    this.begin(server, target);
  }

  /** `offline` when it was lost while the panel ran, `error` when the panel started without it. */
  private returned(serverId: string): boolean {
    return !['offline', 'error'].includes(this.ctx.stores.servers.get(serverId)?.status ?? '');
  }

  private async alive(server: ServerRecord, target: ServerRecord): Promise<boolean> {
    const host = server.host!;
    const [ssh, seen, online] = await Promise.all([
      answers(host, server.port ?? 22, true),
      // A look that could not be taken proves nothing.
      this.ctx.proxy.probe(target.id, host.includes(':') ? `[${host}]` : host, null).then((result) => result.healthy, () => true),
      // The panel's own network may be what is down; a standby server it reaches over that network shows it is not.
      target.kind === 'ssh' || Promise.all([answers('1.1.1.1', 443, false), answers('8.8.8.8', 443, false)]).then((results) => results.includes(true)),
    ]);
    return ssh || seen || !online;
  }

  private begin(server: ServerRecord, target: ServerRecord): void {
    const { stores, logger } = this.ctx;
    const { groups, stayed } = planMoves(stores, server);
    stores.db.transaction(() => {
      for (const group of groups) stores.servers.addMove({ ...group, fromServerId: server.id, toServerId: target.id });
      stores.settings.setRaw(doneKey(server.id), server.lastSeenAt);
    });
    this.report(server.id).stayed.push(...stayed);
    logger.warn('A server is dead: what ran there moves to its standby server', { serverId: server.id, to: target.id, groups: groups.length, stayed });
    stores.audit.record({ teamId: server.teamId, userId: null, action: 'server.failover', targetType: 'server', targetId: server.id, targetName: server.name, metadata: { to: target.name } });
  }

  private report(serverId: string): MoveReport {
    const report = this.reports.get(serverId) ?? { moved: [], restored: [], stayed: [], switched: [], hosts: [] };
    this.reports.set(serverId, report);
    return report;
  }

  private async attempt(move: MoveRecord): Promise<void> {
    const { stores, logger } = this.ctx;
    const target = stores.servers.get(move.toServerId);
    if (target?.status !== 'ready' && !this.returned(move.fromServerId)) return; // it waits for the standby server
    const attempt = (this.attempts.get(move.id) ?? 0) + 1;
    this.attempts.set(move.id, attempt);
    try {
      if (await this.move(move, attempt)) return;
      logger.info('A server returned before its applications had moved', { serverId: move.fromServerId });
    } catch (error) {
      logger.warn('Could not move a group to the standby server', { serverId: move.fromServerId, services: move.services, applications: move.applications, attempt, error: errorMessage(error) });
      if (attempt < ATTEMPTS) return;
      const names = [...move.services.map((id) => stores.services.get(id)), ...move.applications.map((id) => stores.applications.get(id))].flatMap((record) => record?.name ?? []);
      this.report(move.fromServerId).stayed.push(...names);
    }
    await this.discard(move).catch((error: unknown) => logger.warn('Could not clean up after a move', { serverId: move.toServerId, error: errorMessage(error) }));
    stores.servers.endMove(move.id);
  }

  /** Records as they will be on the standby server. The volumes are named after the move, so every try uses the same ones. */
  private copies(move: MoveRecord) {
    const { stores } = this.ctx;
    const mark = idPart(move.id, 8);
    return {
      services: move.services.flatMap((id) => stores.services.get(id) ?? []).map((service) => ({
        ...service,
        serverId: move.toServerId,
        volumeName: `${serviceVolume(service)}-${mark}`,
        publicPort: service.publicPort !== null && stores.services.isPublicPortTaken(move.toServerId, service.publicPort, service.id) ? null : service.publicPort,
      })),
      applications: move.applications.flatMap((id) => stores.applications.get(id) ?? []).map((app) => ({
        app,
        volumes: stores.volumes.listForApplication(app.id).map((volume) => ({ ...volume, dockerVolume: `${appVolume(app, volume.name)}-${mark}` })),
      })),
    };
  }

  /** What an unfinished move left on the standby server; the originals are untouched. */
  private async discard(move: MoveRecord): Promise<void> {
    const docker = await this.ctx.connections.docker(move.toServerId);
    const { services, applications } = this.copies(move);
    for (const service of services) await docker.removeContainer(service.containerName, { force: true });
    for (const name of [...services.map((service) => service.volumeName), ...applications.flatMap(({ volumes }) => volumes.map((volume) => volume.dockerVolume))]) await docker.removeVolume(name);
  }

  /** False when the server returned in the meantime: everything is still there, newer than any backup. */
  private async move(move: MoveRecord, attempt: number): Promise<boolean> {
    const { stores, deployer, connections } = this.ctx;
    if (this.returned(move.fromServerId)) return false;
    const { services, applications } = this.copies(move);
    const docker = await connections.docker(move.toServerId);
    const restored: MoveReport['restored'] = [];

    const lost = stores.servers.get(move.fromServerId)!;
    for (const service of services) {
      const data = dataOf(stores, lost, move.toServerId, service.id, attempt);
      if (data === 'copy') {
        const { volume, at } = await this.ctx.liveCopies.promote(service, move.toServerId);
        service.volumeName = volume;
        restored.push({ name: service.name, at, live: true });
      }
      await this.ctx.services.bringUp(service);
      if (typeof data === 'object') {
        await this.ctx.services.restoreFresh(service, data);
        restored.push({ name: service.name, at: data.startedAt });
      } else if (data === undefined && !DISPOSABLE.has(service.type)) throw new Error(`${service.name} has no backup any more`);
      if (service.status === 'stopped') await docker.stopContainer(service.containerName, 60);
    }
    for (const { app, volumes } of applications) {
      for (const volume of volumes) {
        const backup = pick(volumeBackups(stores, volume.id), attempt);
        if (backup === undefined) throw new Error(`The volume ${volume.name} of ${app.name} has no backup any more`);
        await docker.ensureVolume(volume.dockerVolume, { [LABEL_MANAGED]: 'true', [LABEL_APP]: app.id });
        await this.ctx.volumeBackups.replace(app, volume, backup, docker);
        restored.push({ name: app.name, at: backup.startedAt });
      }
    }
    // A deployment to the dead server is given up; it takes a moment to notice.
    for (const open of stores.deployments.listOpen()) if (move.applications.includes(open.applicationId)) deployer.cancel(open.id);
    for (let waited = 0; move.applications.some((id) => deployer.isRunning(id)); waited += 1) {
      if (waited === 60) throw new Error('A deployment to the dead server does not end');
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    if (this.returned(move.fromServerId)) return false;

    const hosts: string[] = [];
    const from = lost.publicIp ?? (isIP(lost.host ?? '') === 0 ? null : lost.host);
    stores.db.transaction(() => {
      for (const service of services) {
        stores.services.moveTo(service.id, move.toServerId, service.volumeName, service.publicPort);
        stores.liveCopies.delete(service.id); // it is the database now, or older than the backup that is
        if (service.status !== 'stopped') stores.services.setStatus(service.id, 'running');
      }
      for (const { app: { id }, volumes } of applications) {
        const before = stores.applications.get(id);
        if (before === undefined) continue; // deleted meanwhile
        const active = before.activeDeploymentId === null ? undefined : stores.deployments.get(before.activeDeploymentId);
        for (const volume of volumes) stores.volumes.setDockerVolume(volume.id, volume.dockerVolume);
        stores.applications.moveTo(id, move.toServerId);
        const app = stores.applications.get(id)!;
        for (const domain of stores.domains.listForApplication(id)) {
          if (domain.isGenerated && /\.(sslip\.io|localhost)$/.test(domain.host)) {
            // Such a name spells the address of the server.
            stores.domains.delete(domain.id);
            generateDomain(this.ctx, app, stores.projects.get(app.projectId)!);
          } else {
            stores.domains.setMovedFrom(domain.id, from);
            hosts.push(domain.host);
          }
        }
        if (active !== undefined && app.status !== 'stopped') deployer.enqueue({ app, trigger: 'restart', createdBy: null, commitSha: active.commitSha, upload: active.upload });
      }
      stores.servers.endMove(move.id);
    });
    const switched = await this.ctx.dns.follow();
    const report = this.report(move.fromServerId);
    report.switched.push(...hosts.filter((host) => switched.has(host)));
    report.moved.push(...services.map((service) => service.name), ...applications.map(({ app }) => app.name));
    report.restored.push(...restored);
    report.hosts.push(...hosts.filter((host) => !switched.has(host)));
    for (const service of services) emit(this.ctx, service.teamId, { type: 'service.updated', id: service.id, projectId: service.projectId, status: stores.services.get(service.id)?.status ?? service.status });
    return true;
  }

  /** One message per server, once nothing of it is on its way any more. */
  private finish(): void {
    const { stores, notifier } = this.ctx;
    for (const [serverId, report] of this.reports) {
      if (stores.servers.moves().some((move) => move.fromServerId === serverId)) continue;
      this.reports.delete(serverId);
      const server = stores.servers.get(serverId);
      const target = server?.standbyServerId == null ? undefined : stores.servers.get(server.standbyServerId);
      if (server === undefined || target === undefined || report.moved.length + report.stayed.length === 0) continue;
      notifier.serverMoved(server, target, report);
      for (const { id, teamId, status } of [server, target]) emit(this.ctx, teamId, { type: 'server.updated', id, status });
    }
  }
}
