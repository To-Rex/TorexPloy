/**
 * Database and infrastructure services: provisioning, lifecycle, backups.
 *
 * A service is one container from the catalog's official image with a named
 * volume, joined to its project's network under its slug — so a linked app
 * reaches PostgreSQL at `postgres:5432` and nothing outside the project can.
 * Exposing a public port is an explicit, per-service opt-in.
 *
 * Backups stream straight from `docker exec` stdout to a file on the control
 * plane (gzip where the engine does not compress itself); nothing is buffered
 * in memory, so multi-gigabyte databases are fine.
 *
 * An engine that keeps plain files and only ever replaces them whole (MinIO)
 * is copied through a helper container instead: it stands still for as long
 * as it takes to hard-link every file, and the links are read while it goes
 * on working. A restore unpacks beside the data and swaps the two by name.
 */
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import type { CreateServiceInput } from '@ploy/shared';
import { emit, type Context } from '../context.ts';
import type { DockerClient } from '../docker/client.ts';
import { CHECK_ROLE, idPart, LABEL_MANAGED, LABEL_PROJECT, LABEL_ROLE, LABEL_SERVICE, LABEL_TEAM, projectNetwork, serviceContainer, serviceVolume } from '../docker/naming.ts';
import { isCluster, refusal } from '../kube/pods.ts';
import { AppError, errorMessage, reasonOf } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { S3Client } from '../lib/s3.ts';
import { createTar, tarSingleFile, type TarEntry } from '../lib/tar.ts';
import type { BackupRecord, ProjectRecord, ServiceRecord } from '../store/index.ts';
import { APP_CAPABILITIES } from '../deploy/deployer.ts';
import { HELPER_MOUNT, withVolumeHelper } from '../volumes/backups.ts';
import { catalogEntry, credentialFields, type ContainerTemplate } from './catalog.ts';

const HEALTH_TIMEOUT_MS = 4 * 60_000;
const DAY_MS = 24 * 3_600_000;
/** How often a scheduled backup is proven by restoring it; one that did not restore is followed up the next day. */
const CHECK_EVERY_MS = 7 * DAY_MS;
const GIB = 1024 ** 3;
const TRANSFER_TIMEOUT_MS = 6 * 3_600_000;
// shortcut: an engine stands still while its files are linked (a minute for about a million), upgrade by linking before the freeze and again only what changed.
const FREEZE_TIMEOUT_MS = 5 * 60_000;
/** `each <command> <from> <to>`: hand everything in a directory to `cp -al` or `mv`, except the platform's own directories. */
const EACH_FILE = 'each() { for f in "$2"/* "$2"/.[!.]*; do case "$f" in */.ploy-*) continue ;; esac; [ -e "$f" ] || [ -L "$f" ] || continue; $1 "$f" "$3/" || return 1; done; }; ';

export class ServiceManager {
  private readonly ctx: Context;
  private readonly busy = new Set<string>();
  /** Restore checks run one after another: they come in a bunch, at the hour backups are scheduled for. */
  private checks: Promise<void> = Promise.resolve();
  /** Containers that a backup or a restore of files holds still right now: nobody else may start or resume them. */
  private readonly held = new Set<string>();

  constructor(ctx: Context) {
    this.ctx = ctx;
  }

  private setStatus(service: ServiceRecord, status: ServiceRecord['status'], message: string | null = null, reason: string | null = null): void {
    this.ctx.stores.services.setStatus(service.id, status, message, reason);
    emit(this.ctx, service.teamId, { type: 'service.updated', id: service.id, projectId: service.projectId, status });
    // A service with domains (a file store) is routed only while it runs: keep the proxy in step.
    if (this.ctx.stores.domains.listForService(service.id).length > 0) void this.ctx.proxy.requestSync(service.serverId).catch(() => undefined);
  }

  /**
   * Record a service and provision it in the background. An import keeps the slug it had (applications reach it by
   * that name) and provisions it itself, after its files are in place.
   */
  create(project: ProjectRecord, input: CreateServiceInput, options: { slug?: string; provision?: boolean } = {}): ServiceRecord {
    const { stores } = this.ctx;
    if (isCluster(stores, input.serverId)) throw refusal('serverId', 'Databases and storage run on Docker servers only');
    const entry = catalogEntry(input.type);
    const version = input.version ?? entry.defaultVersion;
    if (!entry.versions.includes(version)) {
      throw new AppError('validation_failed', `Unsupported ${entry.label} version ${version}`, {
        issues: [{ path: 'version', code: 'invalid_value', message: `Choose one of ${entry.versions.join(', ')}` }],
      });
    }
    const id = newId('svc');
    // Generated credentials, with whatever the person chose on top; an engine without the field refuses it.
    const credentials = entry.credentials();
    const supported = credentialFields(input.type);
    for (const [field, value] of Object.entries(input.credentials ?? {})) {
      if (value === undefined) continue;
      if (!supported.includes(field as (typeof supported)[number])) {
        throw new AppError('validation_failed', `${entry.label} has no ${field}`, {
          issues: [{ path: `credentials.${field}`, code: 'custom', message: `${entry.label} does not use this field`, params: { reason: 'unsupported' } }],
        });
      }
      credentials[field as keyof typeof credentials] = value;
    }
    if (input.publicPort !== undefined) {
      if ([22, 80, 443].includes(input.publicPort)) {
        throw new AppError('validation_failed', 'This port is reserved', { issues: [{ path: 'publicPort', code: 'custom', message: 'Reserved port' }] });
      }
      if (stores.services.isPublicPortTaken(input.serverId, input.publicPort, id)) throw new AppError('conflict', 'Another service already uses this public port', { params: { reason: 'port_taken' } });
    }
    const slug = stores.projects.uniqueResourceSlug(project.id, options.slug ?? input.name, input.type);
    const created = stores.services.create({
      id,
      projectId: project.id,
      teamId: project.teamId,
      serverId: input.serverId,
      name: input.name,
      slug,
      type: input.type,
      version,
      credentials,
      internalPort: entry.port,
      containerName: serviceContainer({ id, slug }),
      volumeName: serviceVolume({ id }),
      memoryLimitMb: input.memoryLimitMb ?? entry.memoryMb,
    });
    const service = input.publicPort === undefined ? created : stores.services.update(id, { publicPort: input.publicPort });
    if (options.provision !== false) void this.provision(service.id);
    return service;
  }

  /** What every container of an engine has in common: a service, its live copy, and the throwaway one its backup is tried in. */
  containerBase(template: ContainerTemplate) {
    return {
      Image: template.image,
      // The instance time zone first, so a template that sets its own TZ keeps it.
      Env: Object.entries({ TZ: this.ctx.stores.settings.timezone(), ...template.env }).map(([key, value]) => `${key}=${value}`),
      ...(template.entrypoint === undefined ? {} : { Entrypoint: template.entrypoint }),
      ...(template.cmd === undefined ? {} : { Cmd: template.cmd }),
      Healthcheck: { Test: ['CMD', ...template.healthcheck], Interval: 10e9, Timeout: 5e9, Retries: 5, StartPeriod: 30e9 },
      HostConfig: {
        PidsLimit: 4096,
        CapDrop: ['ALL'],
        CapAdd: APP_CAPABILITIES,
        SecurityOpt: ['no-new-privileges:true'],
        ShmSize: 256 * 1024 * 1024,
        LogConfig: { Type: 'json-file', Config: { 'max-size': '20m', 'max-file': '3' } },
      },
    };
  }

  /** (Re)create the service container from its record. Data lives on the volume and survives. */
  async provision(serviceId: string): Promise<void> {
    if (this.busy.has(serviceId)) return;
    this.busy.add(serviceId);
    const { stores, logger } = this.ctx;
    let service = stores.services.get(serviceId);
    try {
      if (service === undefined) return;
      this.setStatus(service, 'provisioning');
      await this.bringUp(service);
      service = stores.services.get(serviceId);
      if (service !== undefined) this.setStatus(service, 'running');
    } catch (error) {
      const message = errorMessage(error);
      logger.warn('Service provisioning failed', { serviceId, error: message });
      service = stores.services.get(serviceId);
      if (service !== undefined) {
        const portTaken = /port is already allocated|address already in use/i.test(message);
        this.setStatus(service, 'failed', portTaken ? `Port ${service.publicPort} is already in use on this server` : message, portTaken ? 'port_taken' : reasonOf(error));
      }
    } finally {
      this.busy.delete(serviceId);
    }
  }

  /** The container of `service` on its server, from the image to the first healthy answer. */
  async bringUp(service: ServiceRecord): Promise<void> {
    const template = catalogEntry(service.type).container(service.version, service.credentials);
    const docker = await this.ctx.connections.docker(service.serverId);

    if ((await docker.inspectImage(template.image)) === null) await docker.pullImage(template.image);
    const network = projectNetwork(service.projectId);
    await docker.ensureNetwork(network, { [LABEL_MANAGED]: 'true', [LABEL_PROJECT]: service.projectId });
    await docker.ensureVolume(service.volumeName, { [LABEL_MANAGED]: 'true', [LABEL_SERVICE]: service.id });
    await docker.removeContainer(service.containerName, { force: true });

    const portKey = `${service.internalPort}/tcp`;
    const base = this.containerBase(template);
    const containerId = await docker.createContainer(service.containerName, {
      ...base,
      Labels: {
        [LABEL_MANAGED]: 'true',
        [LABEL_ROLE]: 'service',
        [LABEL_SERVICE]: service.id,
        [LABEL_PROJECT]: service.projectId,
        [LABEL_TEAM]: service.teamId,
      },
      ExposedPorts: { [portKey]: {} },
      StopTimeout: 60,
      HostConfig: {
        ...base.HostConfig,
        RestartPolicy: { Name: 'unless-stopped' },
        ...(service.memoryLimitMb === null ? {} : { Memory: service.memoryLimitMb * 1024 * 1024 }),
        ...(service.cpuLimit === null ? {} : { NanoCpus: Math.round(service.cpuLimit * 1e9) }),
        Mounts: [{ Type: 'volume', Source: service.volumeName, Target: template.mountPath }],
        ...(service.publicPort === null ? {} : { PortBindings: { [portKey]: [{ HostPort: String(service.publicPort) }] } }),
        NetworkMode: network,
      },
      NetworkingConfig: { EndpointsConfig: { [network]: { Aliases: [service.slug] } } },
    });
    // Configuration the engine reads from disk (the file store's identities) goes in before the first start.
    const seeds = new Map<string, TarEntry[]>();
    for (const file of template.files ?? []) seeds.set(file.dir, [...(seeds.get(file.dir) ?? []), { name: file.name, content: file.content, ...(file.mode === undefined ? {} : { mode: file.mode }) }]);
    for (const [dir, entries] of seeds) await docker.putArchive(containerId, dir, createTar(entries));
    await docker.startContainer(service.containerName);
    await this.waitHealthy(service);
  }

  private async waitHealthy(service: ServiceRecord): Promise<void> {
    const docker = await this.ctx.connections.docker(service.serverId);
    const deadline = Date.now() + HEALTH_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const inspect = await docker.inspectContainer(service.containerName);
      if (inspect === null) throw new AppError('bad_request', 'The service container disappeared', { params: { reason: 'disappeared' } });
      const health = inspect.State.Health?.Status;
      if (health === 'healthy') return;
      if (health === 'unhealthy') throw new AppError('bad_request', 'The service reported itself unhealthy', { params: { reason: 'unhealthy' } });
      if (!inspect.State.Running && !inspect.State.Restarting) {
        throw new AppError('bad_request', `The service exited with code ${inspect.State.ExitCode}${inspect.State.OOMKilled ? ' (out of memory)' : ''}`, {
          params: { reason: inspect.State.OOMKilled ? 'oom' : 'exited' },
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
    throw new AppError('bad_request', 'The service did not become healthy in time', { params: { reason: 'timeout' } });
  }

  async stop(service: ServiceRecord): Promise<void> {
    const docker = await this.ctx.connections.docker(service.serverId);
    await docker.stopContainer(service.containerName, 60);
    this.setStatus(service, 'stopped');
  }

  async start(service: ServiceRecord): Promise<void> {
    const docker = await this.ctx.connections.docker(service.serverId);
    if ((await docker.inspectContainer(service.containerName)) === null) {
      await this.provision(service.id);
      return;
    }
    this.setStatus(service, 'restarting');
    await docker.startContainer(service.containerName);
    try {
      await this.waitHealthy(service);
      this.setStatus(service, 'running');
    } catch (error) {
      this.setStatus(service, 'failed', errorMessage(error), reasonOf(error));
    }
  }

  async restart(service: ServiceRecord): Promise<void> {
    const docker = await this.ctx.connections.docker(service.serverId);
    this.setStatus(service, 'restarting');
    try {
      await docker.restartContainer(service.containerName, 60);
      await this.waitHealthy(service);
      this.setStatus(service, 'running');
    } catch (error) {
      this.setStatus(service, 'failed', errorMessage(error), reasonOf(error));
    }
  }

  async destroy(service: ServiceRecord, removeData: boolean): Promise<void> {
    await this.ctx.liveCopies.forget(service).catch((error: unknown) => this.ctx.logger.warn('The live copy of a deleted database is still on its server', { serviceId: service.id, error: errorMessage(error) }));
    try {
      const docker = await this.ctx.connections.docker(service.serverId);
      await docker.removeContainer(service.containerName, { force: true });
      if (removeData) await docker.removeVolume(service.volumeName);
    } catch (error) {
      this.ctx.logger.warn('Could not clean up service container', { serviceId: service.id, error: errorMessage(error) });
    }
    await rm(this.backupDir(service.id), { recursive: true, force: true });
  }

  // --------------------------------------------------------------- backups

  backupDir(serviceId: string): string {
    return join(this.ctx.config.dataDir, 'backups', serviceId);
  }

  backupFile(service: ServiceRecord, backup: BackupRecord): string | null {
    return backup.filePath === null ? null : join(this.backupDir(service.id), backup.filePath);
  }

  async backup(service: ServiceRecord, trigger: 'manual' | 'schedule'): Promise<BackupRecord> {
    const { stores } = this.ctx;
    const entry = catalogEntry(service.type);
    if (entry.backup === null) throw new AppError('bad_request', `${entry.label} does not support backups`);
    if (stores.backups.isRunning(service.id)) throw new AppError('conflict', 'A backup is already running for this service');
    if (service.status !== 'running') throw new AppError('conflict', 'The service must be running to back it up');

    const record = stores.backups.create(service.id, trigger);
    emit(this.ctx, service.teamId, { type: 'backup.updated', id: record.id, serviceId: service.id });
    void this.runBackup(service, record);
    return record;
  }

  /**
   * Stream the engine's dump into a file (gzipped where the engine does not compress itself) and return its size.
   * Backups and exports both come through here.
   */
  async dumpToFile(service: ServiceRecord, path: string, signal?: AbortSignal): Promise<number> {
    const spec = catalogEntry(service.type).backup;
    if (spec === null) throw new AppError('bad_request', `${catalogEntry(service.type).label} does not support backups`);
    const docker = await this.ctx.connections.docker(service.serverId);
    if (spec.files === true) {
      await this.withSnapshot(service, docker, async (helper, directory) => {
        const limit = signal ?? AbortSignal.timeout(TRANSFER_TIMEOUT_MS);
        await pipeline(await docker.getArchive(helper, directory, limit), createGzip({ level: 6 }), createWriteStream(path, { mode: 0o600 }), { signal: limit });
      });
      return (await stat(path)).size;
    }
    const { execId, output } = await docker.execStream(service.containerName, spec.dump(service.credentials), undefined, signal);
    let stderr = '';
    const stdoutOnly = new Transform({
      readableObjectMode: false,
      writableObjectMode: true,
      transform(chunk: { stream: string; data: Buffer }, _encoding, callback) {
        if (chunk.stream === 'stderr') {
          if (stderr.length < 4_000) stderr += chunk.data.toString('utf8');
          callback();
          return;
        }
        callback(null, chunk.data);
      },
    });
    const sink = createWriteStream(path, { mode: 0o600 });
    const options = signal === undefined ? {} : { signal };
    if (spec.gzip) await pipeline(output, stdoutOnly, createGzip({ level: 6 }), sink, options);
    else await pipeline(output, stdoutOnly, sink, options);
    const exitCode = await docker.execExitCode(execId);
    if (exitCode !== 0) throw new AppError('bad_request', `Backup command failed (exit ${exitCode}): ${stderr.trim().slice(0, 500)}`);
    return (await stat(path)).size;
  }

  private async runBackup(service: ServiceRecord, record: BackupRecord): Promise<void> {
    const { stores } = this.ctx;
    const spec = catalogEntry(service.type).backup!;
    const fileName = `${record.startedAt.replace(/[:.]/g, '-')}.${spec.extension}${spec.gzip ? '.gz' : ''}`;
    const dir = this.backupDir(service.id);
    const path = join(dir, fileName);
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const size = await this.dumpToFile(service, path);
      // Of the file as it lies on the disk: a restore refuses one that is no longer this.
      const hash = createHash('sha256');
      await pipeline(createReadStream(path), hash);
      stores.backups.finish(record.id, { status: 'succeeded', filePath: fileName, sizeBytes: size, sha256: hash.digest('hex') });
      await this.uploadBackup(service, record.id, path, size, fileName);
      await this.pruneBackups(service);
      if (record.trigger === 'schedule') this.checks = this.checks.then(() => this.checkBackup(service, record.id));
    } catch (error) {
      await rm(path, { force: true });
      stores.backups.finish(record.id, { status: 'failed', error: errorMessage(error) });
      this.ctx.notifier.backupFailed(service, errorMessage(error));
    }
    emit(this.ctx, service.teamId, { type: 'backup.updated', id: record.id, serviceId: service.id });
  }

  /** Copy a finished backup to the service's S3 destination, when it has one. A failed upload keeps the local file. */
  private async uploadBackup(service: ServiceRecord, backupId: string, path: string, size: number, fileName: string): Promise<void> {
    const fresh = this.ctx.stores.services.get(service.id) ?? service;
    const destination = fresh.backupDestinationId === null ? undefined : this.ctx.stores.s3.get(fresh.backupDestinationId);
    if (destination === undefined) return;
    const key = [destination.pathPrefix, `${service.slug}-${idPart(service.id, 6)}`, fileName].filter((part) => part.length > 0).join('/');
    try {
      // A destination inside one of the team's file stores is reached by whatever path exists right now.
      await new S3Client(await this.ctx.storage.destinationTarget(destination)).put(key, createReadStream(path), size);
      this.ctx.stores.backups.setRemote(backupId, destination.id, key);
    } catch (error) {
      const message = `Stored on the server, but the upload to ${destination.name} failed: ${errorMessage(error)}`;
      this.ctx.stores.backups.setWarning(backupId, message);
      this.ctx.notifier.backupFailed(service, message);
    }
  }

  /** Remove the off-server copy of a backup; best effort (the destination may be gone). */
  private async deleteRemote(backup: BackupRecord): Promise<void> {
    if (backup.remoteDestinationId === null || backup.remoteKey === null) return;
    const destination = this.ctx.stores.s3.get(backup.remoteDestinationId);
    if (destination === undefined) return;
    await this.ctx.storage
      .destinationTarget(destination)
      .then((target) => new S3Client(target).delete(backup.remoteKey!))
      .catch((error: unknown) => this.ctx.logger.warn('Could not delete remote backup', { backupId: backup.id, error: errorMessage(error) }));
  }

  private async pruneBackups(service: ServiceRecord): Promise<void> {
    const { stores } = this.ctx;
    const succeeded = stores.backups.listForService(service.id).filter((backup) => backup.status === 'succeeded');
    for (const old of succeeded.slice(service.backupRetention)) {
      const file = this.backupFile(service, old);
      if (file !== null) await rm(file, { force: true });
      await this.deleteRemote(old);
      stores.backups.delete(old.id);
    }
  }

  async deleteBackup(service: ServiceRecord, backup: BackupRecord): Promise<void> {
    const file = this.backupFile(service, backup);
    if (file !== null) await rm(file, { force: true });
    await this.deleteRemote(backup);
    this.ctx.stores.backups.delete(backup.id);
  }

  /** The backup's bytes: the local file, or the S3 copy when the server no longer has it. */
  async openBackup(service: ServiceRecord, backup: BackupRecord): Promise<{ stream: Readable; size: number | null } | null> {
    const file = this.backupFile(service, backup);
    if (file !== null && existsSync(file)) return { stream: createReadStream(file), size: (await stat(file)).size };
    if (backup.remoteDestinationId === null || backup.remoteKey === null) return null;
    const destination = this.ctx.stores.s3.get(backup.remoteDestinationId);
    if (destination === undefined) return null;
    const response = await new S3Client(await this.ctx.storage.destinationTarget(destination)).get(backup.remoteKey);
    const length = Number(response.headers['content-length']);
    return { stream: response, size: Number.isFinite(length) ? length : null };
  }

  /** Upload a backup into the container and run the engine's restore command. */
  async restore(service: ServiceRecord, backup: BackupRecord): Promise<void> {
    const spec = catalogEntry(service.type).backup;
    if (spec === null) throw new AppError('bad_request', 'This service type does not support restore');
    if (backup.status !== 'succeeded') throw new AppError('bad_request', 'This backup cannot be restored');
    const source = await this.openBackup(service, backup);
    if (source === null || source.size === null) throw new AppError('bad_request', 'The backup file is no longer available on the server or in S3');
    await this.restoreStream(service, source.stream as AsyncIterable<Buffer>, source.size, backup.sha256);
  }

  /**
   * Once a week, prove that a scheduled backup restores: into a throwaway container of the same image, without a
   * network and with a volume of its own. The copy is then dumped again, because an engine can report success after
   * reading half a file. Never rejects: a backup that does not restore is marked and reported.
   */
  async checkBackup(service: ServiceRecord, backupId: string): Promise<void> {
    const { stores, connections, logger, notifier } = this.ctx;
    const backup = stores.backups.get(backupId);
    if (backup === undefined || backup.sizeBytes === null || !stores.backups.isCheckDue(service.id)) return;
    // shortcut: the unpacked size is guessed at ten times the backup's, upgrade by asking the engine for its data size.
    const host = stores.metrics.latestHost(service.serverId);
    const memory = (service.memoryLimitMb ?? 1024) * 1024 ** 2;
    const unpacked = backup.sizeBytes * (catalogEntry(service.type).backup?.files === true ? 2 : 10);
    if (host === undefined || host.memTotal - host.memUsed < memory || host.diskTotal - host.diskUsed < unpacked + 5 * GIB) {
      logger.info('A backup was not tried out: the server has too little free memory or disk for it', { serviceId: service.id });
      return;
    }
    // The volume is its own as well: a restore of files works on the volume, and that must never be the service's.
    const name = `ploy-check-${idPart(service.id, 10)}`;
    const copy = { ...service, containerName: name, volumeName: name };
    const again = join(this.backupDir(service.id), `${backupId}.check`);
    try {
      const docker = await connections.docker(service.serverId);
      const template = catalogEntry(service.type).container(service.version, service.credentials);
      const base = this.containerBase(template);
      const clear = async (): Promise<void> => {
        await docker.removeContainer(name, { force: true, volumes: true });
        await docker.removeVolume(name);
      };
      await clear();
      try {
        await docker.ensureVolume(name, { [LABEL_MANAGED]: 'true', [LABEL_ROLE]: CHECK_ROLE });
        await docker.createContainer(copy.containerName, {
          ...base,
          Labels: { [LABEL_MANAGED]: 'true', [LABEL_ROLE]: CHECK_ROLE },
          // It gives way to everything else on the server.
          HostConfig: { ...base.HostConfig, Memory: memory, NanoCpus: 1e9, CpuShares: 128, NetworkMode: 'none', Mounts: [{ Type: 'volume', Source: name, Target: template.mountPath }] },
        });
        await docker.startContainer(copy.containerName);
        await this.waitHealthy(copy);
        await this.restoreFresh(copy, backup);
        const size = await this.dumpToFile(copy, again);
        if (size < backup.sizeBytes / 2) throw new Error(`only ${size} of ${backup.sizeBytes} bytes came back`);
      } finally {
        await rm(again, { force: true });
        await clear();
      }
      stores.backups.setChecked(backupId);
      stores.backups.setCheckDue(service.id, Date.now() + CHECK_EVERY_MS);
      logger.info('A backup was restored as a check', { serviceId: service.id, backupId });
    } catch (error) {
      const message = `Restoring this backup as a check failed: ${errorMessage(error)}`;
      logger.warn(message, { serviceId: service.id, backupId });
      stores.backups.setWarning(backupId, message);
      stores.backups.setCheckDue(service.id, Date.now() + DAY_MS);
      notifier.backupFailed(service, message);
    }
    emit(this.ctx, service.teamId, { type: 'backup.updated', id: backupId, serviceId: service.id });
  }

  /**
   * Restore into a service that has only just been set up. Some engines answer once while they still do that and then
   * restart: a first failure is not the verdict.
   */
  async restoreFresh(service: ServiceRecord, backup: BackupRecord): Promise<void> {
    await this.restore(service, backup).catch(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15_000));
      await this.waitHealthy(service);
      await this.restore(service, backup);
    });
  }

  /**
   * Hand a dump of `size` bytes to the container and run the engine's restore command on it (restores and imports).
   * With `sha256`, the bytes that arrived must be the ones the backup was saved with, or the engine is never asked:
   * not every engine notices a damaged file (ClickHouse attaches the parts of one without reading them).
   */
  async restoreStream(service: ServiceRecord, stream: AsyncIterable<Buffer>, size: number, sha256: string | null = null): Promise<void> {
    const spec = catalogEntry(service.type).backup;
    if (spec === null) throw new AppError('bad_request', 'This service type does not support restore');
    const docker = await this.ctx.connections.docker(service.serverId);
    if (spec.files === true) return this.restoreFiles(service, docker, stream);
    const name = `ploy-restore.${spec.extension}${spec.gzip ? '.gz' : ''}`;
    const hash = createHash('sha256');
    const seen = (async function* () {
      for await (const chunk of stream) {
        hash.update(chunk);
        yield chunk;
      }
    })();
    const archive = tarSingleFile(name, size, seen);
    await docker.putArchive(service.containerName, '/tmp', Readable.from(archive), { timeoutMs: TRANSFER_TIMEOUT_MS });
    if (sha256 !== null && hash.digest('hex') !== sha256) {
      await docker.exec(service.containerName, ['rm', '-f', `/tmp/${name}`]).catch(() => undefined);
      throw new AppError('bad_request', 'Restore failed: the backup file is damaged (it is no longer what was saved), and nothing was changed', { params: { reason: 'backup_damaged' } });
    }
    const result = await docker.exec(service.containerName, spec.restore(service.credentials, `/tmp/${name}`), { timeoutMs: TRANSFER_TIMEOUT_MS });
    await docker.exec(service.containerName, ['rm', '-f', `/tmp/${name}`]).catch(() => undefined);
    if (result.exitCode !== 0) {
      throw new AppError('bad_request', `Restore failed: ${(result.stderr || result.stdout).trim().split('\n').slice(-3).join(' ')}`);
    }
    if (spec.restart === true) {
      await docker.restartContainer(service.containerName, 60);
      await this.waitHealthy(service);
    }
  }

  // ------------------------------------ engines that are backed up by their files

  isHeld(service: ServiceRecord): boolean {
    return this.held.has(service.containerName);
  }

  /** Run `work` while nothing else may touch the service's container. */
  private async hold(service: ServiceRecord, work: () => Promise<void>): Promise<void> {
    if (this.held.has(service.containerName)) throw new AppError('conflict', 'A backup or a restore of this service is running', { params: { reason: 'backup_running' } });
    this.held.add(service.containerName);
    try {
      await work();
    } finally {
      this.held.delete(service.containerName);
    }
  }

  /** Resume a container that a backup froze: right after, or from the reconciler when that failed or the panel stopped in between. */
  async thaw(service: ServiceRecord, docker: DockerClient): Promise<void> {
    const mark = `frozen:${service.containerName}`;
    if (this.ctx.stores.settings.getRaw(mark) === null) return;
    await docker.unpauseContainer(service.containerName);
    this.ctx.stores.settings.setRaw(mark, null);
  }

  /** A shell whose working directory is the service's volume; a script that fails throws. */
  private withVolume(service: ServiceRecord, docker: DockerClient, work: (helper: string, run: (script: string, timeoutMs?: number) => Promise<void>) => Promise<void>): Promise<void> {
    return withVolumeHelper(this.ctx, docker, { source: service.volumeName, mode: 'rw', name: `ploy-files-${idPart(service.id, 10)}` }, (helper) =>
      work(helper, async (script, timeoutMs = TRANSFER_TIMEOUT_MS) => {
        const { exitCode, stderr } = await docker.exec(helper, ['sh', '-c', `set -e; cd ${HELPER_MOUNT}; ${script}`], { timeoutMs });
        if (exitCode !== 0) throw new AppError('bad_request', `The files of the service could not be prepared: ${stderr.trim().slice(0, 500)}`);
      }),
    );
  }

  /** Hand `work` a directory with every file of the service as of one moment. */
  private withSnapshot(service: ServiceRecord, docker: DockerClient, work: (helper: string, directory: string) => Promise<void>): Promise<void> {
    return this.withVolume(service, docker, async (helper, run) => {
      await run('rm -rf .ploy-snapshot; mkdir -p .ploy-snapshot/data');
      try {
        await this.hold(service, async () => {
          if ((await docker.inspectContainer(service.containerName))?.State.Paused === true) throw new AppError('conflict', 'The container of this service is paused');
          this.ctx.stores.settings.setRaw(`frozen:${service.containerName}`, 'true');
          try {
            await docker.pauseContainer(service.containerName);
            await run(`${EACH_FILE}each 'cp -al' . .ploy-snapshot/data`, FREEZE_TIMEOUT_MS);
          } finally {
            await this.thaw(service, docker).catch((error: unknown) =>
              this.ctx.logger.warn('Could not resume a service after its backup; trying again within a minute', { serviceId: service.id, error: errorMessage(error) }),
            );
          }
        });
        await work(helper, `${HELPER_MOUNT}/.ploy-snapshot/data`);
      } finally {
        await run('rm -rf .ploy-snapshot').catch(() => undefined);
      }
    });
  }

  /**
   * Put a backup's files in place of the service's. The engine is down only for the renames; if it does not start on
   * the new files, the old ones come back. If the server dies in between, they are in `.ploy-replaced-*` on the volume
   * and stay there until a restore succeeds.
   */
  private restoreFiles(service: ServiceRecord, docker: DockerClient, stream: AsyncIterable<Buffer>): Promise<void> {
    return this.withVolume(service, docker, (helper, run) =>
      this.hold(service, async () => {
        const old = `.ploy-replaced-${Date.now()}`;
        try {
          await run(`rm -rf .ploy-restore; mkdir .ploy-restore ${old}`);
          await docker.putArchive(helper, `${HELPER_MOUNT}/.ploy-restore`, Readable.from(stream), { timeoutMs: TRANSFER_TIMEOUT_MS });
          await run('[ -n "$(ls -A .ploy-restore/data)" ]');
          await docker.stopContainer(service.containerName, 60);
          let emptied = false;
          try {
            await run(`${EACH_FILE}each mv . ${old}`);
            emptied = true;
            await run(`${EACH_FILE}each mv .ploy-restore/data .`);
            await docker.startContainer(service.containerName);
            await this.waitHealthy(service);
          } catch (error) {
            await docker.stopContainer(service.containerName, 60);
            // Until every old file was out of the way, what still lies in place is an old one too.
            await run(`${EACH_FILE}${emptied ? 'mkdir .ploy-restore/failed; each mv . .ploy-restore/failed; ' : ''}each mv ${old} .`);
            await docker.startContainer(service.containerName);
            await this.waitHealthy(service);
            throw error;
          }
          await run('rm -rf .ploy-replaced-*');
        } finally {
          // `rmdir` only takes it when nothing of the service is left in it.
          await run(`rm -rf .ploy-restore; rmdir ${old}`).catch(() => undefined);
        }
      }),
    );
  }
}
