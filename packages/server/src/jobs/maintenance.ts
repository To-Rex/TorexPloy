/**
 * Housekeeping that keeps a long-running install healthy: expired sessions
 * and invitations, metric and audit retention, abandoned build workspaces,
 * unused BuildKit cache and dangling images, and scheduled database backups.
 */
import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Context } from '../context.ts';
import { nextRunFor } from '../lib/cron.ts';
import { isBareRecoveryHash, sealRecoveryHash } from '../lib/crypto.ts';
import { errorMessage } from '../lib/errors.ts';

const AUDIT_RETENTION_DAYS = 180;
const BUILD_CACHE_MAX_AGE_HOURS = 7 * 24;

export class Maintenance {
  private readonly ctx: Context;
  private readonly nextBackup = new Map<string, number>();

  constructor(ctx: Context) {
    this.ctx = ctx;
  }

  /**
   * Recovery codes stored before 0.13.5 are bare SHA-256 digests. Once, in the background at start, each gets the
   * slow hash on top; the codes themselves stay the same.
   */
  async sealRecoveryCodes(): Promise<number> {
    const { users } = this.ctx.stores;
    let sealed = 0;
    for (const id of users.listWithRecoveryCodes()) {
      const bare = (users.getById(id)?.recoveryCodes ?? []).filter(isBareRecoveryHash);
      if (bare.length === 0) continue;
      const replacement = new Map(await Promise.all(bare.map(async (entry) => [entry, await sealRecoveryHash(entry)] as const)));
      // Read again: a code used while the hashes were computed must stay used.
      const current = users.getById(id)?.recoveryCodes;
      if (current === undefined) continue;
      users.setRecoveryCodes(id, current.map((entry) => replacement.get(entry) ?? entry));
      sealed += current.filter((entry) => replacement.has(entry)).length;
    }
    return sealed;
  }

  pruneAuth(): void {
    this.ctx.stores.sessions.pruneExpired();
    this.ctx.stores.teams.pruneInvitations();
  }

  async pruneRetention(): Promise<void> {
    this.ctx.stores.audit.prune(new Date(Date.now() - AUDIT_RETENTION_DAYS * 24 * 3_600_000).toISOString());
    await this.ctx.metrics.prune();
  }

  /** Workspaces of builds that are no longer running (left behind by a crash). */
  async pruneWorkspaces(): Promise<void> {
    const dir = join(this.ctx.config.dataDir, 'builds');
    const open = new Set(this.ctx.stores.deployments.listOpen().map((deployment) => deployment.id));
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const id = entry.replace(/\.ploy$|\.key(\.known_hosts)?$/, '');
      if (open.has(id)) continue;
      const path = join(dir, entry);
      const info = await stat(path).catch(() => null);
      if (info !== null && Date.now() - info.mtimeMs > 3_600_000) await rm(path, { recursive: true, force: true });
    }
  }

  async pruneDocker(): Promise<void> {
    for (const server of this.ctx.stores.servers.listAll()) {
      // A cluster has no Docker: its nodes clean up their images themselves.
      if (server.status !== 'ready' || server.kind === 'kubernetes') continue;
      try {
        const docker = await this.ctx.connections.docker(server.id);
        const cache = await docker.pruneBuildCache(BUILD_CACHE_MAX_AGE_HOURS);
        const images = await docker.pruneDanglingImages();
        this.ctx.logger.info('Docker cleanup', { serverId: server.id, buildCacheBytes: cache, imageBytes: images });
      } catch (error) {
        this.ctx.logger.warn('Docker cleanup failed', { serverId: server.id, error: errorMessage(error) });
      }
    }
  }

  /**
   * Fire scheduled backups whose time has come: databases, and applications' volumes. Missed slots while the
   * process was down are skipped, not replayed.
   */
  runBackups(now: Date = new Date()): void {
    const services = this.ctx.stores.services.listWithBackupSchedule();
    const volumes = this.ctx.stores.volumes.listWithBackupSchedule();
    // Schedules are wall-clock times in the instance zone, read on every pass so a change applies without a restart.
    const timeZone = this.ctx.stores.settings.timezone();
    const known = new Set([...services.map((service) => service.id), ...volumes.map((volume) => volume.id)]);
    for (const id of this.nextBackup.keys()) if (!known.has(id)) this.nextBackup.delete(id);
    for (const volume of volumes) {
      const next = this.nextBackup.get(volume.id);
      try {
        if (next === undefined) {
          this.nextBackup.set(volume.id, nextRunFor(volume.backupSchedule!, now, timeZone).getTime());
          continue;
        }
        if (now.getTime() < next) continue;
        this.nextBackup.set(volume.id, nextRunFor(volume.backupSchedule!, now, timeZone).getTime());
      } catch {
        continue; // an invalid schedule is refused at input
      }
      try {
        this.ctx.volumeBackups.scheduled(volume);
      } catch (error) {
        this.ctx.logger.warn('Scheduled volume backup failed to start', { volumeId: volume.id, error: errorMessage(error) });
      }
    }
    for (const service of services) {
      let next = this.nextBackup.get(service.id);
      if (next === undefined) {
        try {
          this.nextBackup.set(service.id, nextRunFor(service.backupSchedule!, now, timeZone).getTime());
        } catch {
          // An invalid schedule is rejected at input; ignore anything that slipped through.
        }
        continue;
      }
      if (now.getTime() < next) continue;
      next = nextRunFor(service.backupSchedule!, now, timeZone).getTime();
      this.nextBackup.set(service.id, next);
      if (service.status !== 'running') continue;
      void this.ctx.services.backup(service, 'schedule').catch((error) =>
        this.ctx.logger.warn('Scheduled backup failed to start', { serviceId: service.id, error: errorMessage(error) }),
      );
    }
  }

  /** A schedule changed (or went): the next pass computes it afresh. Takes a service's or a volume's id. */
  forgetBackupSchedule(id: string): void {
    this.nextBackup.delete(id);
  }

  /** Forget every computed next backup; the next pass recomputes them (after a time-zone change). */
  rescheduleBackups(): void {
    this.nextBackup.clear();
  }
}
