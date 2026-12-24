/**
 * A second copy of a PostgreSQL database that follows the original from the standby server of its server. When that
 * server dies, {@link Failover} starts the database on the copy, and what is lost is seconds, not everything since the
 * last backup.
 *
 * It is PostgreSQL's own streaming replication. The original needs neither a restart nor an open port: the official
 * image lets replication in from inside its own container, so an `nc` there, another one in the copy's container and
 * the panel between them carry the connection, over Docker's API and the SSH the panel already has. The copy has no
 * network at all, and nobody can read from it (`hot_standby` is off): that way no later setting of the original stops it.
 *
 * While the copy is away the original keeps its log for it, up to a quarter of the disk that was free; if that was not
 * enough, the copy is made anew. A copy is given up only while the very database it follows is running and can be
 * copied again: after a disaster it may be all that is left.
 */
import { once } from 'node:events';
import { Transform, type Duplex } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import type { LiveCopyStateDto } from '@ploy/shared';
import { emit, type Context } from '../context.ts';
import { DockerStreamDemuxer, type ContainerSummary, type DockerClient } from '../docker/client.ts';
import { LABEL_COPY_OF, LABEL_MANAGED, LABEL_ROLE, LABEL_SERVICE, LIVE_COPY_ROLE, liveCopyContainer, serviceVolume } from '../docker/naming.ts';
import { AppError, errorMessage } from '../lib/errors.ts';
import { randomId } from '../lib/ids.ts';
import { eachLimit } from '../lib/pool.ts';
import type { LiveCopyRecord, ServerRecord, ServiceRecord } from '../store/index.ts';
import { catalogEntry } from './catalog.ts';

const GIB = 1024 ** 3;
const SLOT = 'ploy_live_copy';
/** Where the copy finds the original: a port on its own loopback, which nothing outside its container reaches. */
const PORT = 6432;
const FROM = `host=127.0.0.1 port=${PORT} sslmode=disable gssencmode=disable`;
const COPY_TIMEOUT_MS = 12 * 3_600_000;
const COPIES_AT_ONCE = 2;
/** A copy that was in step this recently is shown as live. */
const LIVE_MS = 90_000;
/** Being behind is reported after this long; a restart of anything on the way takes less. */
const REPORT_MS = 15 * 60_000;
const RETRY_MS = [5, 10, 30, 60, 360].map((minutes) => minutes * 60_000);

const Q = 'q() { psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -XAtq -v ON_ERROR_STOP=1 -c "$1"; }\n';
/** Take the original's log-keeping for a copy away. A copy that is still connected is cut off first. */
const DETACH = `${Q}i=0
until q "SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = '${SLOT}'" >/dev/null; do
  [ $((i += 1)) -le 15 ] || exit 1
  q "SELECT pg_terminate_backend(active_pid) FROM pg_replication_slots WHERE slot_name = '${SLOT}' AND active_pid IS NOT NULL" >/dev/null
  sleep 1
done`;
/** Have the original keep its log from this moment on. A limit the owner has set stays; ours has no effect without a copy. */
const ATTACH = `${DETACH}
set -e
if [ "$(q 'SHOW max_slot_wal_keep_size')" = -1 ]; then
  q "ALTER SYSTEM SET max_slot_wal_keep_size = '$(df -Pk "$PGDATA" | awk 'NR == 2 { print int($4 / 4096) }')MB'"
  q 'SELECT pg_reload_conf()' >/dev/null
fi
q "SELECT pg_create_physical_replication_slot('${SLOT}', true)" >/dev/null`;
/** One connection carries the whole copy: the log written meanwhile is fetched at its end, the slot keeps it until then. */
const COPY = `i=0
until said=$(pg_basebackup -d '${FROM}' -D "$PGDATA" -X fetch -c fast --no-password 2>&1); do
  case "$said" in *'Connection refused'*) [ $((i += 1)) -le 30 ] && sleep 1 && continue ;; esac
  echo "$said" >&2
  exit 1
done
touch "$PGDATA/standby.signal"`;
/** \`standby.signal\` goes when a copy has become a database of its own, so this can be run again. */
const PROMOTE = `${Q}i=0
until said=$(pg_ctl promote -D "$PGDATA" -w -t 3600 2>&1) || [ ! -e "$PGDATA/standby.signal" ]; do
  [ $((i += 1)) -le 30 ] || { echo "$said" >&2; exit 1; }
  sleep 2
done
i=0
until q 'SELECT extract(epoch FROM pg_last_xact_replay_timestamp())' 2>/dev/null; do [ $((i += 1)) -le 30 ] || exit 1; sleep 1; done`;
const SETTINGS = 'postgresql.conf postgresql.auto.conf pg_hba.conf pg_ident.conf';

const STATE_SQL = `SELECT s.wal_status, r.state, coalesce(extract(epoch FROM r.flush_lag), 0)
  FROM pg_replication_slots s LEFT JOIN pg_stat_replication r ON r.pid = s.active_pid WHERE s.slot_name = '${SLOT}'`;

/** Carries one connection after another from a program that listens to the one it wants to reach. */
export class Relay {
  error: string | null = null;
  private stopped = false;
  private readonly open = new Set<Duplex>();
  private readonly listen: () => Promise<Duplex>;
  private readonly dial: () => Promise<Duplex>;

  constructor(listen: () => Promise<Duplex>, dial: () => Promise<Duplex>) {
    this.listen = listen;
    this.dial = dial;
    void this.run();
  }

  stop(): void {
    this.stopped = true;
    for (const socket of this.open) socket.destroy();
  }

  private async run(): Promise<void> {
    while (!this.stopped) {
      const began = Date.now();
      try {
        await this.carry();
        this.error = null;
      } catch (error) {
        this.error = errorMessage(error);
      }
      // What breaks at once is not tried in a tight loop.
      if (!this.stopped) await sleep(Date.now() - began < 10_000 ? 3_000 : 200, undefined, { ref: false });
    }
  }

  private async take(open: () => Promise<Duplex>): Promise<Duplex> {
    const socket = await open();
    this.open.add(socket);
    socket.setMaxListeners(30); // it is the source of one pipeline and the end of another
    socket.once('close', () => this.open.delete(socket));
    socket.on('error', () => undefined); // whoever reads it hears of it
    if (this.stopped) socket.destroy();
    return socket;
  }

  private async carry(): Promise<void> {
    const near = await this.take(this.listen);
    let far: Duplex | undefined;
    let said = '';
    const bytes = (): Transform =>
      new Transform({
        writableObjectMode: true,
        transform(chunk: { stream: string; data: Buffer }, _encoding, done) {
          if (chunk.stream === 'stdout') return done(null, chunk.data);
          said = `${said}${chunk.data.toString('utf8')}`.slice(-300);
          done();
        },
      });
    try {
      // PostgreSQL's client speaks first; until it does, nobody has connected.
      if (!near.destroyed) await Promise.race([once(near, 'readable'), once(near, 'close')]);
      if (this.stopped || near.readableLength === 0) return;
      far = await this.take(this.dial);
      const ways = [pipeline(near, new DockerStreamDemuxer({ raw: true }), bytes(), far), pipeline(far, new DockerStreamDemuxer({ raw: true }), bytes(), near)];
      const both = Promise.allSettled(ways);
      await Promise.race(ways).catch(() => undefined);
      // One side has hung up; the other gets a moment to say its last words.
      await Promise.race([both, sleep(3_000, undefined, { ref: false })]);
    } finally {
      near.destroy();
      far?.destroy();
    }
    if (said.trim() !== '') throw new Error(said.trim());
  }
}

export class LiveCopies {
  private readonly ctx: Context;
  private busy = false;
  private readonly relays = new Map<string, Relay>();
  /** Copies being made right now, with how much of each has arrived (0 to 1). */
  private readonly making = new Map<string, number>();
  private readonly retries = new Map<string, { at: number; failed: number }>();
  /** Since when a copy has been behind, and whether its owner was told. */
  private readonly behind = new Map<string, { since: number; told: boolean }>();
  /** The settings each copy was given last. */
  private readonly settings = new Map<string, string>();

  constructor(ctx: Context) {
    this.ctx = ctx;
  }

  stop(): void {
    for (const id of [...this.relays.keys()]) this.disconnect(id);
  }

  /** Every copy that is wanted exists and follows; every other one goes. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const { stores, logger } = this.ctx;
      const moving = new Set(stores.servers.moves().flatMap((move) => move.services));
      const services = stores.services.listAll().filter((service) => !moving.has(service.id) && (service.liveCopy || stores.liveCopies.get(service.id) !== undefined));
      await eachLimit(services, 4, (service) =>
        this.look(service).catch((error: unknown) => {
          logger.warn('A live copy could not be looked after', { serviceId: service.id, error: errorMessage(error) });
          this.trouble(service, errorMessage(error));
        }),
      );
    } finally {
      this.busy = false;
    }
  }

  describe(service: ServiceRecord): LiveCopyStateDto | null {
    if (service.type !== 'postgres') return null;
    const { stores } = this.ctx;
    const standby = stores.servers.get(service.serverId)?.standbyServerId ?? null;
    const row = stores.liveCopies.get(service.id);
    const status = !service.liveCopy ? 'off' : row === undefined || service.status !== 'running' ? 'waiting' : row.status !== 'live' || row.syncedAt === null ? 'copying' : this.inStep(row) ? 'live' : 'behind';
    return {
      status,
      server: standby === null ? null : { id: standby, name: stores.servers.get(standby)?.name ?? '' },
      progress: status === 'copying' ? (this.making.get(service.id) ?? null) : null,
      syncedAt: row?.syncedAt ?? null,
      error: row?.error ?? null,
    };
  }

  private inStep(row: LiveCopyRecord): boolean {
    return row.syncedAt !== null && Date.now() - Date.parse(row.syncedAt) < LIVE_MS;
  }

  private changed(service: ServiceRecord): void {
    emit(this.ctx, service.teamId, { type: 'service.updated', id: service.id, projectId: service.projectId, status: this.ctx.stores.services.get(service.id)?.status ?? service.status });
  }

  private trouble(service: ServiceRecord, problem: string, afterMs = 60_000): void {
    const { stores, notifier } = this.ctx;
    const state = this.behind.get(service.id) ?? { since: Date.now(), told: false };
    this.behind.set(service.id, state);
    const late = Date.now() - state.since;
    const row = stores.liveCopies.get(service.id);
    if (late >= afterMs && row !== undefined && row.error !== problem) {
      stores.liveCopies.setError(service.id, problem);
      this.changed(service);
    }
    if (late < REPORT_MS || state.told) return;
    state.told = true;
    notifier.liveCopyBehind(service, problem);
  }

  // ------------------------------------------------------------------ one copy

  private async look(service: ServiceRecord): Promise<void> {
    const { stores, connections } = this.ctx;
    const source = stores.servers.get(service.serverId);
    // While the original is out of reach the copy keeps what it has, whatever the owner chooses meanwhile.
    if (source?.status !== 'ready') return this.disconnect(service.id);
    const target = source.standbyServerId === null ? undefined : stores.servers.get(source.standbyServerId);
    const row = stores.liveCopies.get(service.id);
    if (row !== undefined && (!service.liveCopy || row.serverId !== target?.id || row.status === 'promoted')) return this.drop(service, row, !service.liveCopy);
    if (!service.liveCopy || target === undefined || service.status !== 'running') {
      this.behind.delete(service.id);
      return this.disconnect(service.id);
    }

    if (this.making.has(service.id)) {
      const part = Number(await this.sql(service, 'SELECT backup_streamed::float8 / nullif(backup_total, 0) FROM pg_stat_progress_basebackup LIMIT 1'));
      if (part > 0 && this.making.has(service.id)) this.making.set(service.id, Math.min(part, 1));
      return;
    }
    if (target.status !== 'ready') return this.trouble(service, `${target.name} is out of reach`);
    if (row?.status !== 'live') {
      if (Date.now() >= (this.retries.get(service.id)?.at ?? 0) && this.making.size < COPIES_AT_ONCE) void this.make(service, source, target);
      return;
    }

    const docker = await connections.docker(target.id);
    const name = liveCopyContainer(service.id);
    const container = await docker.inspectContainer(name);
    if (container === null) {
      if (!(await docker.volumeExists(row.volume))) return this.drop(service, row, true);
      await this.start(docker, service, row.volume);
    } else if (!container.State.Running && !container.State.Restarting) await docker.startContainer(name);
    let relay = this.relays.get(service.id);
    if (relay === undefined) this.relays.set(service.id, (relay = this.connect(service, target.id, name)));

    const [log = '', state = '', lag = '0'] = (await this.sql(service, STATE_SQL)).split('|');
    // The original no longer has what the copy needs next.
    if (log === '' || log === 'lost') return this.drop(service, row);
    if (state !== 'streaming' || Number(lag) > 10) return this.trouble(service, relay.error ?? (state === '' ? await this.complaint(docker, name) : 'The copy is catching up'));
    const wasInStep = this.inStep(row) && row.error === null;
    this.behind.delete(service.id);
    stores.liveCopies.setSynced(service.id);
    if (!wasInStep) this.changed(service);
    await this.giveSettings(service, docker, name);
  }

  private connect(service: ServiceRecord, targetId: string, name: string): Relay {
    const { connections } = this.ctx;
    return new Relay(
      // One that waits already was left by a panel that stopped.
      async () => (await connections.docker(targetId)).execPipe(name, ['sh', '-c', `pkill -x nc; exec nc -l -s 127.0.0.1 -p ${PORT}`]),
      async () => (await connections.docker(service.serverId)).execPipe(service.containerName, ['nc', '127.0.0.1', String(service.internalPort)]),
    );
  }

  private disconnect(serviceId: string): void {
    this.relays.get(serviceId)?.stop();
    this.relays.delete(serviceId);
  }

  private async sh(docker: DockerClient, container: string, script: string, options: { user?: string; env?: string[]; timeoutMs?: number } = {}): Promise<string> {
    const { exitCode, stdout, stderr } = await docker.exec(container, ['sh', '-c', script], { timeoutMs: 60_000, ...options });
    if (exitCode !== 0) throw new AppError('bad_request', stderr.trim().split('\n').slice(-3).join(' ').slice(0, 500) || `exit ${exitCode}`);
    return stdout.trim();
  }

  /** Ask the original. */
  private async sql(service: ServiceRecord, query: string): Promise<string> {
    return this.sh(await this.ctx.connections.docker(service.serverId), service.containerName, `${Q}q "$SQL"`, { env: [`SQL=${query}`] });
  }

  /** The last thing the copy logged as wrong. */
  private async complaint(docker: DockerClient, name: string): Promise<string> {
    let text = '';
    for await (const chunk of (await docker.containerLogs(name, { follow: false, tail: 40 })) as AsyncIterable<{ text: string }>) text += chunk.text;
    return text.split('\n').findLast((line) => /FATAL|PANIC|ERROR/.test(line))?.slice(0, 500) ?? 'The copy is not connected to the database';
  }

  /** What is streamed does not include the settings, which are files: a database that takes over needs those of today. */
  private async giveSettings(service: ServiceRecord, docker: DockerClient, name: string): Promise<void> {
    const files = await this.sh(await this.ctx.connections.docker(service.serverId), service.containerName, `cd "$PGDATA" && tar -c -f - ${SETTINGS} | base64 | tr -d '\\n'`);
    if (this.settings.get(service.id) === files) return;
    await this.sh(docker, name, 'cd "$PGDATA" && printf %s "$FILES" | base64 -d | tar -x -f -', { user: 'postgres', env: [`FILES=${files}`] });
    this.settings.set(service.id, files);
  }

  private spec(service: ServiceRecord, volume: string) {
    const template = catalogEntry(service.type).container(service.version, service.credentials);
    const base = this.ctx.services.containerBase(template);
    return {
      ...base,
      // Should the owner have closed the door that is open to the inside, the password opens it.
      Env: [...base.Env, `PGUSER=${service.credentials.username}`, `PGPASSWORD=${service.credentials.password}`],
      Healthcheck: { Test: ['NONE'] },
      Labels: { [LABEL_MANAGED]: 'true', [LABEL_ROLE]: LIVE_COPY_ROLE, [LABEL_COPY_OF]: service.id },
      StopTimeout: 60,
      HostConfig: {
        ...base.HostConfig,
        ...(service.memoryLimitMb === null ? {} : { Memory: service.memoryLimitMb * 1024 * 1024 }),
        Mounts: [{ Type: 'volume', Source: volume, Target: template.mountPath }],
        NetworkMode: 'none',
      },
    };
  }

  /** The container that follows. What belongs to a copy is said on its command line, so the settings beside its data stay those of the original. */
  private async start(docker: DockerClient, service: ServiceRecord, volume: string): Promise<void> {
    const spec = this.spec(service, volume);
    const name = liveCopyContainer(service.id);
    await docker.createContainer(name, {
      ...spec,
      Cmd: ['postgres', ...[`primary_conninfo=${FROM}`, `primary_slot_name=${SLOT}`, 'hot_standby=off', 'shared_buffers=128MB'].flatMap((setting) => ['-c', setting])],
      HostConfig: { ...spec.HostConfig, RestartPolicy: { Name: 'unless-stopped' } },
    });
    await docker.startContainer(name);
  }

  /** Copy the whole database while it is in use. Never rejects. */
  private async make(service: ServiceRecord, source: ServerRecord, target: ServerRecord): Promise<void> {
    const { stores, connections, logger } = this.ctx;
    const volume = `${serviceVolume(service)}-live-${randomId(6).toLowerCase()}`;
    const helper = `${liveCopyContainer(service.id)}-copy`;
    const wanted = (): boolean => stores.liveCopies.get(service.id)?.volume === volume;
    this.making.set(service.id, 0);
    let relay: Relay | undefined;
    let docker: DockerClient | undefined;
    try {
      docker = await connections.docker(target.id);
      const before = stores.liveCopies.get(service.id);
      stores.liveCopies.begin(service.id, target.id, volume);
      await this.keep(service, docker, null);
      await this.clear(docker, service.id, before?.serverId === target.id ? before.volume : null);
      this.changed(service);
      if (source.dockerInfo?.arch !== target.dockerInfo?.arch) throw new Error(`${source.name} and ${target.name} have different processors (${source.dockerInfo?.arch}, ${target.dockerInfo?.arch}), and PostgreSQL cannot follow across them`);
      const [elsewhere, size] = (await this.sql(service, "SELECT (SELECT count(*) FROM pg_tablespace WHERE spcname NOT IN ('pg_default', 'pg_global')), (SELECT sum(pg_database_size(oid)) FROM pg_database)")).split('|').map(Number);
      if (elsewhere! > 0) throw new Error('The database has tablespaces of its own, which are outside of its volume');
      const host = stores.metrics.latestHost(target.id);
      if (host !== undefined && host.diskTotal - host.diskUsed < size! * 1.2 + 2 * GIB) throw new Error(`${target.name} has not enough free disk for a copy of ${(size! / GIB).toFixed(1)} GB`);

      await this.sh(await connections.docker(source.id), service.containerName, ATTACH);
      const spec = this.spec(service, volume);
      if ((await docker.inspectImage(spec.Image)) === null) await docker.pullImage(spec.Image);
      await docker.ensureVolume(volume, { [LABEL_MANAGED]: 'true', [LABEL_SERVICE]: service.id });
      await docker.createContainer(helper, { ...spec, Entrypoint: ['sleep'], Cmd: [String(COPY_TIMEOUT_MS / 1000)] });
      await docker.startContainer(helper);
      await this.sh(docker, helper, 'mkdir -p "$PGDATA" && chown postgres:postgres "$PGDATA" && chmod 700 "$PGDATA"');
      relay = this.connect(service, target.id, helper);
      await this.sh(docker, helper, COPY, { user: 'postgres', timeoutMs: COPY_TIMEOUT_MS });
      relay.stop();
      await docker.removeContainer(helper, { force: true });
      if (!wanted()) throw new Error('The copy is not wanted any more');
      await this.start(docker, service, volume);
      stores.liveCopies.setStatus(service.id, 'live');
      this.retries.delete(service.id);
      this.settings.delete(service.id);
      logger.info('A live copy of a database was made', { serviceId: service.id, serverId: target.id, bytes: size });
    } catch (error) {
      relay?.stop();
      const { failed } = this.retries.get(service.id) ?? { failed: 0 };
      this.retries.set(service.id, { failed: failed + 1, at: Date.now() + RETRY_MS[Math.min(failed, RETRY_MS.length - 1)]! });
      logger.warn('Could not make a live copy of a database', { serviceId: service.id, serverId: target.id, error: errorMessage(error) });
      await docker?.removeContainer(helper, { force: true }).then(() => docker?.removeVolume(volume)).catch(() => undefined);
      if (wanted()) this.trouble(service, errorMessage(error), 0);
    } finally {
      this.making.delete(service.id);
      this.changed(service);
    }
    void this.tick();
  }

  // -------------------------------------------------------------- giving one up

  private async clear(docker: DockerClient, serviceId: string, volume: string | null): Promise<void> {
    const name = liveCopyContainer(serviceId);
    const mounted = (await docker.inspectContainer(name))?.Mounts?.find((mount) => mount.Type === 'volume')?.Name;
    for (const container of [`${name}-copy`, name]) await docker.removeContainer(container, { force: true });
    for (const left of new Set([mounted, volume])) if (left != null) await docker.removeVolume(left);
  }

  /**
   * Throws unless the database that runs is the very one a copy was made of, and could be copied again. It is not when
   * its machine was set up anew: then it is empty, and the copy may have the only data there is.
   */
  private async keep(service: ServiceRecord, docker: DockerClient, volume: string | null): Promise<void> {
    const name = liveCopyContainer(service.id);
    if ((await docker.inspectContainer(name)) !== null) await docker.startContainer(name);
    else if (volume !== null && (await docker.volumeExists(volume))) await this.start(docker, service, volume);
    else return;
    const [original, copy] = await Promise.all([
      this.sql(service, 'SELECT system_identifier FROM pg_control_system()'),
      this.sh(docker, name, 'LC_ALL=C pg_controldata "$PGDATA" | sed -n "s/^Database system identifier: *//p"'),
    ]);
    if (original === '' || original !== copy) throw new Error(`The database that runs now is not the one this copy was made of, so the copy is kept: container ${name} on its server. Switch the live copy off and on to start over`);
  }

  /** Take a copy away. Unless the owner switched it off (`asked`), only when the database can be copied again. */
  private async drop(service: ServiceRecord, row: LiveCopyRecord, asked = false): Promise<void> {
    const { stores, connections, logger } = this.ctx;
    this.disconnect(service.id);
    // One that is out of reach is found by `sweep` when its server returns.
    if (stores.servers.get(row.serverId)?.status === 'ready') {
      const docker = await connections.docker(row.serverId);
      if (!asked && row.status !== 'copying') await this.keep(service, docker, row.volume);
      await this.clear(docker, service.id, row.volume);
    }
    if (service.status === 'running' && stores.servers.get(service.serverId)?.status === 'ready') {
      const detach = connections.docker(service.serverId).then((docker) => this.sh(docker, service.containerName, DETACH));
      await detach.catch((error: unknown) => logger.warn('The original still keeps its log for a copy that is gone', { serviceId: service.id, error: errorMessage(error) }));
    }
    stores.liveCopies.delete(service.id);
    this.behind.delete(service.id);
    this.retries.delete(service.id);
    this.changed(service);
  }

  /** The database is being deleted, and its copy with it. */
  async forget(service: ServiceRecord): Promise<void> {
    const row = this.ctx.stores.liveCopies.get(service.id);
    if (row !== undefined) await this.drop({ ...service, status: 'stopped' }, row, true);
  }

  /** A server leaves the panel: the copies on it go. */
  async leave(serverId: string): Promise<void> {
    for (const row of this.ctx.stores.liveCopies.list()) {
      const service = row.serverId === serverId ? this.ctx.stores.services.get(row.serviceId) : undefined;
      if (service !== undefined) await this.drop(service, row, true);
    }
  }

  /**
   * A copy that was given up while its server was out of reach. What is not known here stays: this panel may have been
   * restored from an old backup, and the copy may be newer than anything it knows.
   */
  async sweep(serverId: string, docker: DockerClient, container: ContainerSummary): Promise<void> {
    const { stores } = this.ctx;
    const service = stores.services.get(container.Labels[LABEL_COPY_OF] ?? '');
    if (service === undefined || stores.liveCopies.get(service.id)?.serverId === serverId || this.making.has(service.id)) return;
    if (service.status !== 'running' || stores.servers.get(service.serverId)?.status !== 'ready') return;
    await this.keep(service, docker, null);
    await this.clear(docker, service.id, null);
  }

  // ------------------------------------------------------------- when it counts

  /**
   * The server of the original is dead: make the copy a database of its own, and say which volume it is in and up to
   * when it has everything. Can be called again after a failure at any point.
   */
  async promote(service: ServiceRecord, serverId: string): Promise<{ volume: string; at: string }> {
    const { stores, connections, logger } = this.ctx;
    const row = stores.liveCopies.get(service.id);
    const docker = await connections.docker(serverId);
    if (row === undefined || row.serverId !== serverId || row.status === 'copying' || !(await docker.volumeExists(row.volume))) throw new Error('The live copy is gone');
    this.disconnect(service.id);
    // An earlier try may have started the database on this volume already; two must never run on it.
    await docker.stopContainer(service.containerName, 60);
    await docker.removeContainer(service.containerName, { force: true });
    const name = liveCopyContainer(service.id);
    if ((await docker.inspectContainer(name)) === null) await this.start(docker, service, row.volume);
    else await docker.startContainer(name);
    const last = Number(await this.sh(docker, name, PROMOTE, { user: 'postgres', timeoutMs: 3_600_000 }));
    stores.liveCopies.setStatus(service.id, 'promoted');
    await docker.stopContainer(name, 60);
    await docker.removeContainer(name, { force: true });
    logger.info('A live copy became the database', { serviceId: service.id, serverId });
    return { volume: row.volume, at: new Date(Math.max(last * 1000, Date.parse(row.syncedAt ?? '') || 0)).toISOString() };
  }
}
