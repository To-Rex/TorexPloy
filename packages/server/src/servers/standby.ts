/**
 * A second panel that takes over when the machine of the first one dies.
 *
 * It belongs to the standby server of the panel's own server. There the panel keeps a container like its own that does
 * nothing but wait, and sends it, through the tunnel it reaches that server by, everything a panel is made of: its key,
 * an encrypted copy of the database every five minutes, the files that go with it, and a sign of life every minute.
 *
 * The one that waits takes over when the signs of life have stopped, no port of the first machine answers it for some
 * minutes on end, and it can reach the internet itself. It then puts the copy in place, becomes the panel of the server
 * it stands on, and knows the machine it replaced as a server that is down, whose applications {@link Failover} moves.
 *
 * Two panels must never manage the same servers: each would remove what the other starts. So the new one leaves a mark
 * on every server it reaches, naming whom it replaced and signed with the key they share. A panel that finds itself
 * named hands its own machine over to the new one and stops being a panel.
 * shortcut: while the two machines cannot see each other but both are alive, both run until one of them reaches a
 * server with the mark; upgrade by asking a third server before taking over.
 */
import { createReadStream, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Context } from '../context.ts';
import { moveImage } from '../deploy/build-server.ts';
import type { LogWriter } from '../deploy/logs.ts';
import type { DockerClient } from '../docker/client.ts';
import { LABEL_MANAGED, LABEL_ROLE } from '../docker/naming.ts';
import { stageRestore, writePanelBackup } from '../jobs/panel-backup.ts';
import type { AppConfig } from '../lib/config.ts';
import { constantTimeEqual, hmac } from '../lib/crypto.ts';
import { AppError, errorMessage } from '../lib/errors.ts';
import { randomId } from '../lib/ids.ts';
import { createTar, tarSingleFile } from '../lib/tar.ts';
import { json } from '../store/util.ts';
import type { ServerRecord } from '../store/index.ts';
import type { SelfContainer } from '../updates/self.ts';
import { replacementSpec } from '../updates/replace.ts';
import { answers } from './failover.ts';
import { generateKeyPair } from './ssh.ts';

const ROLE = 'standby-panel';
const STATE_KEY = 'panel.standby';
const REPLACED_KEY = 'panel.replaced';
const MARK_VOLUME = 'ploy-replaced-';
/** A sign of life comes every minute; two missing ones are no hiccup. */
const LATE_MS = 150_000;

/** In the data directory: present while this panel only waits, and what it waits for. */
const waiting = (dataDir: string): string => join(dataDir, 'standby.json');
const folder = (dataDir: string): string => join(dataDir, 'standby');
const taken = (dataDir: string): string => join(dataDir, 'takeover.json');
const retired = (dataDir: string): string => join(dataDir, 'retired.json');

/** What the panel that waits knows about the one it waits for. */
interface Primary {
  /** Names the installation, not the database: a copy restored elsewhere is not the one that was replaced. */
  installation: string;
  publicIp: string | null;
}

export interface StandbyState {
  /** Where the second panel is, which is not the chosen server until it has moved. */
  serverId: string | null;
  /** When it last received everything. */
  at: string | null;
  error: string | null;
  /** Files it was sent besides the database. */
  sent: string[];
}

interface Replaced {
  installation: string;
  serverId: string;
  /** What the new panel signs in with on the machine it replaced. */
  publicKey: string;
}

/** Which installation this is: a file beside the database, because the database travels with backups and the standby copy. */
export function installationId(dataDir: string): string {
  const path = join(dataDir, 'installation');
  if (!existsSync(path)) writeFileSync(path, randomId(20), { mode: 0o600 });
  return readFileSync(path, 'utf8').trim();
}

/** Answers like a panel as far as Docker's health check goes, and tells people where the real one is. */
async function notice(config: AppConfig, text: string): Promise<{ close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const health = req.url === '/api/health';
    res.writeHead(health ? 200 : 503, { 'content-type': health ? 'application/json' : 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(health ? '{"status":"standby"}' : `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>TorexPloy</title><body style="font:16px/1.6 system-ui;max-width:36rem;margin:20vh auto;padding:0 1rem"><h1>TorexPloy</h1><p>${text}</p>`);
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(config.port, config.host, resolve));
  return { close: () => new Promise((resolve) => (server.closeAllConnections(), server.close(() => resolve()))) };
}

export interface WaitOptions {
  pollMs?: number;
  lateMs?: number;
  /** Whether anything of the first machine answers, null when this machine cannot tell. */
  look?: (address: string) => Promise<boolean | null>;
}

async function lookAt(address: string): Promise<boolean | null> {
  const [ssh, ...rest] = await Promise.all([answers(address, 22, true), answers(address, 80, false), answers(address, 443, false), answers(address, 3000, false)]);
  if (ssh || rest.includes(true)) return true;
  const online = await Promise.all([answers('1.1.1.1', 443, false), answers('8.8.8.8', 443, false)]);
  return online.includes(true) ? false : null;
}

/** Nothing to do for a panel in use. A second panel stays in here until it has to take over, a replaced one for good. */
export async function standBy(config: AppConfig, options: WaitOptions = {}): Promise<void> {
  const { dataDir } = config;
  if (existsSync(retired(dataDir))) {
    const { successor } = json<{ successor: string }>(readFileSync(retired(dataDir), 'utf8'), { successor: '' });
    const url = `http://${successor}:3000`;
    await notice(config, `Panel endi boshqa serverda ishlaydi. This panel now runs on another server: <a href="${url}">${url}</a>`);
    await new Promise(() => setInterval(() => undefined, 3_600_000));
  }
  if (!existsSync(waiting(dataDir))) return;
  const page = await notice(config, 'Bu zaxira panel: asosiy panel ishlamay qolsa, uning ishini oʻzi davom ettiradi. This is the standby panel: it takes over when the main one dies.');
  const file = (name: string): string => join(folder(dataDir), name);
  const read = (name: string): string | null => (existsSync(file(name)) ? readFileSync(file(name), 'utf8').trim() : null);
  let sign = read('alive');
  let signAt = Date.now();
  let silentSince: number | null = null;
  for (;;) {
    await sleep(options.pollMs ?? 15_000);
    const latest = read('alive');
    if (latest !== sign) [sign, signAt] = [latest, Date.now()];
    const primary = json<Partial<Primary>>(read('primary.json'), {});
    const key = read('secret.key');
    if (key === null || primary.installation === undefined || !existsSync(file('panel.backup'))) continue;
    // Asked for by hand (`cli.ts take-over`): the machine may well be alive.
    if (!existsSync(file('now'))) {
      const answer = Date.now() - signAt < (options.lateMs ?? LATE_MS) || primary.publicIp == null ? true : await (options.look ?? lookAt)(primary.publicIp);
      if (answer !== false) {
        silentSince = null;
        continue;
      }
      silentSince ??= Date.now();
      if (Date.now() - silentSince < config.failoverAfterMs) continue;
    }
    await stageRestore(file('panel.backup'), key, dataDir);
    writeFileSync(taken(dataDir), JSON.stringify(primary), { mode: 0o600 });
    rmSync(waiting(dataDir));
    rmSync(folder(dataDir), { recursive: true, force: true });
    await page.close();
    return;
  }
}

/** The installations this panel has taken over from: what they owned is this panel's now. */
export function replacedInstallations(settings: { getRaw(key: string): string | null }): string[] {
  return json<Replaced[]>(settings.getRaw(REPLACED_KEY), []).map((entry) => entry.installation);
}

export class PanelStandby {
  private readonly ctx: Context;
  private busy = false;

  constructor(ctx: Context) {
    this.ctx = ctx;
  }

  state(): StandbyState {
    return { serverId: null, at: null, error: null, sent: [], ...json<Partial<StandbyState>>(this.ctx.stores.settings.getRaw(STATE_KEY), {}) };
  }

  private save(patch: Partial<StandbyState>): void {
    this.ctx.stores.settings.setRaw(STATE_KEY, JSON.stringify({ ...this.state(), ...patch }));
  }

  private replaced(): Replaced[] {
    return json<Replaced[]>(this.ctx.stores.settings.getRaw(REPLACED_KEY), []);
  }

  private get name(): string {
    return this.ctx.config.updates.container ?? 'ploy-control';
  }

  // ------------------------------------------------------------ the first panel

  /** The sign of life, apart from the copies: a large file under way must not look like a death. */
  async beat(): Promise<void> {
    const { serverId, at } = this.state();
    if (serverId === null || at === null) return;
    const docker = await this.ctx.connections.docker(serverId);
    await this.fence(docker);
    await this.put(docker, [{ name: 'standby/alive', content: String(Date.now()) }]);
  }

  /** Bring the second panel up to date, or away from a server that is no longer chosen. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.meetReplaced();
      const { stores } = this.ctx;
      const chosen = stores.servers.getLocal()?.standbyServerId ?? null;
      const { serverId } = this.state();
      if (serverId !== null && serverId !== chosen) await this.leave(serverId);
      if (chosen === null || stores.servers.get(chosen)?.status !== 'ready') return;
      try {
        await this.copy(chosen);
        this.save({ at: new Date().toISOString(), error: null });
      } catch (error) {
        this.ctx.logger.warn('The standby panel is not up to date', { serverId: chosen, error: errorMessage(error) });
        this.save({ error: errorMessage(error) });
      }
    } finally {
      this.busy = false;
    }
  }

  private put(docker: DockerClient, files: { name: string; content: string }[]): Promise<void> {
    return docker.putArchive(this.name, this.ctx.config.dataDir, createTar(files.map((file) => ({ ...file, mode: 0o600 }))));
  }

  private async run(docker: DockerClient, script: string): Promise<string> {
    const result = await docker.exec(this.name, ['sh', '-c', `cd "$DIR" && ${script}`], { env: [`DIR=${this.ctx.config.dataDir}`] });
    if (result.exitCode !== 0) throw new Error(result.stderr.trim().slice(0, 300) || `exit ${result.exitCode}`);
    return result.stdout;
  }

  private async copy(serverId: string): Promise<void> {
    const { config, stores, panelBackup, updates } = this.ctx;
    const self = await updates.self.locate();
    if (self === null) throw new AppError('bad_request', 'The panel does not run in Docker, so it cannot have a standby panel');
    const local = stores.servers.getLocal()!;
    if (local.publicIp === null) throw new AppError('bad_request', 'The public address of the panel is not known, so the standby panel could not tell whether it is alive');
    const docker = await this.ctx.connections.docker(serverId);
    await this.fence(docker);
    await this.ensureContainer(docker, serverId, self);

    const send = async (from: string, to: string): Promise<void> => {
      const { size } = await stat(from);
      await docker.putArchive(this.name, config.dataDir, Readable.from(tarSingleFile(`${to}.part`, size, createReadStream(from))), { timeoutMs: 6 * 3_600_000 });
      await this.run(docker, `mv '${to}.part' '${to}'`);
    };
    // Files first: a database must not speak of what has not arrived.
    const { sent } = this.state();
    const files = panelBackup.files().filter((path) => existsSync(join(config.dataDir, path)) && !path.includes("'"));
    const there = new Set((await this.run(docker, 'find uploads backups -type f 2>/dev/null || true')).split('\n'));
    for (const path of files) {
      if (there.has(path)) continue;
      await send(join(config.dataDir, path), path);
      this.save({ sent: [...new Set([...this.state().sent, path])] });
    }
    const snapshot = await writePanelBackup(config, join(config.dataDir, 'standby.part'));
    try {
      await send(snapshot, 'standby/panel.backup');
    } finally {
      await rm(snapshot, { force: true });
    }
    const primary: Primary = { installation: installationId(config.dataDir), publicIp: local.publicIp };
    await this.put(docker, [
      { name: 'standby/secret.key', content: config.secretKey },
      { name: 'standby/primary.json', content: JSON.stringify(primary) },
      { name: 'standby/alive', content: String(Date.now()) },
    ]);
    const old = sent.filter((path) => !files.includes(path));
    if (old.length > 0) await this.run(docker, `rm -f ${old.map((path) => `'${path}'`).join(' ')}`);
    this.save({ sent: files });
  }

  /** A container like this panel's own on the standby server, of the same image, told to wait before it starts. */
  private async ensureContainer(docker: DockerClient, serverId: string, self: SelfContainer): Promise<void> {
    const here = await this.ctx.connections.docker(this.ctx.stores.servers.getLocal()!.id);
    const image = `ploy-standby:${self.inspect.Image.replace('sha256:', '').slice(0, 12)}`;
    const existing = await docker.inspectContainer(this.name);
    if (existing !== null) {
      if (existing.Config.Labels?.[LABEL_ROLE] !== ROLE) throw new AppError('conflict', `Another panel is on this server. If it is not needed any more, remove it there: docker rm -f ${this.name} && rm -f ${retired(this.ctx.config.dataDir)}`);
      if (existing.Config.Image === image) {
        if (!existing.State.Running) await docker.startContainer(this.name);
        return;
      }
    }
    this.save({ serverId });
    if ((await docker.inspectImage(image)) === null) {
      await here.tagImage(self.inspect.Image, 'ploy-standby', image.split(':')[1]!);
      const log = { info: (line: string) => this.ctx.logger.debug(line) } as LogWriter;
      await moveImage(this.ctx, { image, from: here, to: docker, serverId, log, signal: AbortSignal.timeout(3_600_000) });
    }
    const { spec } = replacementSpec(self.inspect, await here.inspectImage(self.inspect.Image), image);
    if (existing !== null) await docker.removeContainer(this.name, { force: true });
    await docker.createContainer(this.name, { ...spec, Labels: { [LABEL_MANAGED]: 'true', [LABEL_ROLE]: ROLE } });
    await this.put(docker, [{ name: 'standby.json', content: '{}' }]);
    await docker.startContainer(this.name);
    if (existing !== null) await docker.removeImage(existing.Config.Image).catch(() => false);
  }

  /** Take the second panel and everything it was given off a server. */
  async leave(serverId: string): Promise<void> {
    const { stores, connections } = this.ctx;
    if (this.state().serverId !== serverId) return;
    if (stores.servers.get(serverId) !== undefined) {
      const docker = await connections.docker(serverId);
      await this.fence(docker);
      const existing = await docker.inspectContainer(this.name);
      if (existing?.Config.Labels?.[LABEL_ROLE] === ROLE) {
        const files = this.state().sent.map((path) => `'${path}'`).join(' ');
        if (existing.State.Running) await this.run(docker, `rm -rf standby standby.json ${files}`);
        await docker.removeContainer(this.name, { force: true });
      }
    }
    this.save({ serverId: null, at: null, error: null, sent: [] });
  }

  // --------------------------------------------------- one panel at a time

  /** Called whenever a server has been reached, before anything is done there. */
  async fence(docker: DockerClient): Promise<void> {
    const { config, stores } = this.ctx;
    for (const { installation, publicKey } of this.replaced()) {
      const successor = stores.servers.getLocal()?.publicIp ?? '';
      await docker.ensureVolume(`${MARK_VOLUME}${installation}`, { 'ploy.installation': installation, 'ploy.successor': successor, 'ploy.key': publicKey, 'ploy.signature': this.sign(installation, successor, publicKey) });
    }
    if (this.state().serverId === null) return; // nobody could have replaced it
    const installation = installationId(config.dataDir);
    const mark = (await docker.listVolumes(`ploy.installation=${installation}`))[0]?.Labels ?? null;
    if (mark === null) return;
    const successor = mark['ploy.successor'] ?? '';
    const key = mark['ploy.key'] ?? '';
    // Whoever administers a server could leave a mark there; only a panel with the same key can sign one.
    if (!constantTimeEqual(mark['ploy.signature'] ?? '', this.sign(installation, successor, key))) return;
    await this.retire(successor, key);
    throw new AppError('conflict', 'Another panel has taken over from this one');
  }

  /** Before a panel that has a second one resumes any work: it may have been away long enough to be replaced. */
  async fenceAtStart(): Promise<void> {
    const { serverId } = this.state();
    if (serverId === null) return;
    const look = this.ctx.connections.docker(serverId).then((docker) => this.fence(docker));
    await Promise.race([look, sleep(10_000, undefined, { ref: false })]).catch((error: unknown) => this.ctx.logger.warn('The standby panel could not be asked whether it has taken over', { error: errorMessage(error) }));
  }

  private sign(installation: string, successor: string, publicKey: string): string {
    return hmac(this.ctx.config.secretKey, `standby:${installation}:${successor}:${publicKey}`);
  }

  private async retire(successor: string, publicKey: string): Promise<void> {
    const { config, logger, connections, stores } = this.ctx;
    if (existsSync(retired(config.dataDir))) return;
    logger.warn('Another panel has taken over from this one, which stops now', { successor });
    writeFileSync(`${retired(config.dataDir)}.part`, JSON.stringify({ successor }), { mode: 0o600 });
    renameSync(`${retired(config.dataDir)}.part`, retired(config.dataDir));
    // The new panel manages this machine too, over SSH as it does the others.
    try {
      const docker = await connections.docker(stores.servers.getLocal()!.id);
      const name = `ploy-handover-${randomId(6)}`;
      const script = 'f=/ssh/authorized_keys; touch $f; grep -qF "$KEY" $f || { [ -z "$(tail -c 1 $f)" ] || echo >> $f; echo "$KEY" >> $f; }; chmod 700 /ssh; chmod 600 $f';
      await docker.createContainer(name, { Image: config.proxyImage, Entrypoint: ['sh', '-c'], Cmd: [script], User: '0:0', Env: [`KEY=${publicKey}`], NetworkDisabled: true, Labels: { [LABEL_MANAGED]: 'true' }, HostConfig: { Binds: ['/root/.ssh:/ssh'], NetworkMode: 'none', AutoRemove: true } });
      await docker.startContainer(name);
    } catch (error) {
      logger.warn('The new panel has to be let into this machine by hand', { error: errorMessage(error) });
    }
    this.stop();
  }

  /** Ends the process the orderly way; Docker starts it again, and it finds that it is retired. */
  stop = (): void => void process.kill(process.pid, 'SIGTERM');

  // ----------------------------------------------------------- the second panel

  /** The database of the panel that died is in place: make it the database of a panel that stands here. */
  async takeOver(): Promise<ServerRecord | null> {
    const { stores, config, secrets, logger, notifier } = this.ctx;
    if (!existsSync(taken(config.dataDir))) return null;
    const primary = JSON.parse(readFileSync(taken(config.dataDir), 'utf8')) as Primary;
    const old = stores.servers.getLocal();
    const here = old?.standbyServerId == null ? undefined : stores.servers.get(old.standbyServerId);
    if (old === undefined || here === undefined) throw new Error('The copy of the database does not name this server as its standby');
    // This machine may have been the panel before and been replaced: the marks that name it are still on the servers.
    rmSync(join(config.dataDir, 'installation'), { force: true });
    const keys = await generateKeyPair(`torexploy-${old.name.replace(/\s+/g, '-').toLowerCase()}`);
    stores.db.transaction(() => {
      stores.servers.swapLocal(old.id, here.id, { host: primary.publicIp, sealedPrivateKey: secrets.seal(keys.privateKey, 'ssh'), publicKey: keys.publicKey });
      stores.settings.setRaw(REPLACED_KEY, JSON.stringify([...this.replaced(), { installation: primary.installation, serverId: old.id, publicKey: keys.publicKey } satisfies Replaced]));
      stores.settings.setRaw(STATE_KEY, null);
      this.ctx.dns.panelMoved(primary.publicIp);
      stores.audit.record({ teamId: here.teamId, userId: null, action: 'server.failover', targetType: 'server', targetId: old.id, targetName: old.name, metadata: { to: here.name, panel: true } });
    });
    rmSync(taken(config.dataDir));
    logger.warn('This panel has taken over from the one that died', { from: old.name, to: here.name });
    // The panel starts meanwhile: a DNS provider that does not answer must not keep it.
    void this.ctx.dns.follow().then((switched) => notifier.panelTookOver(stores.servers.get(old.id)!, stores.servers.get(here.id)!, switched));
    return stores.servers.get(old.id)!;
  }

  /** The machine that was replaced lets the new panel in once it is back; until then nothing says when to try. */
  private async meetReplaced(): Promise<void> {
    const { stores, servers } = this.ctx;
    for (const { serverId } of this.replaced()) {
      const server = stores.servers.get(serverId);
      if (server?.kind === 'ssh' && server.hostKey === null && server.host !== null && (await answers(server.host, server.port ?? 22, true))) await servers.verify(serverId);
    }
  }
}
