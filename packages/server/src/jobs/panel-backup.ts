/**
 * The panel's own backup: its database, every night, encrypted with the instance key, kept on the server and, when a
 * destination is chosen in the platform settings, in S3. Losing the machine the panel runs on then costs the panel
 * itself nothing but an installation: servers, projects, domains, variables and schedules come back, and what runs on
 * other servers never noticed.
 *
 * The file is a `.torexploy`-format archive whose passphrase is the instance key, so a copy in a bucket gives nothing
 * away. The key is therefore not in it, and has to be kept somewhere else.
 *
 * shortcut: uploaded source archives and files of volumes are not in it, upgrade by adding them as further entries.
 */
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Worker } from 'node:worker_threads';
import { createGunzip, createGzip } from 'node:zlib';
import { emit, type Context } from '../context.ts';
import { nextRunFor } from '../lib/cron.ts';
import { sha256 } from '../lib/crypto.ts';
import { AppError, errorMessage } from '../lib/errors.ts';
import { S3Client } from '../lib/s3.ts';
import { json } from '../store/util.ts';
import { ArchiveReader, ArchiveWriter, MANIFEST_PATH } from '../transfer/archive.ts';

const SCHEDULE = '0 3 * * *';
const RETRY_MS = 3_600_000;
const LOCAL_COPIES = 7;
const REMOTE_COPIES = 30;
const STATE_KEY = 'panel.backup';
const KIND = 'panel-backup';
const DATABASE_ENTRY = 'database.gz';

export interface PanelBackupState {
  /** The last backup that succeeded. */
  at: string | null;
  tried: string | null;
  error: string | null;
  /** Whether that backup is also off the server. */
  remote: boolean;
}

const panelBackupDir = (dataDir: string): string => join(dataDir, 'backups', 'panel');

/** Write one backup and return its path. Needs no running panel: the command line uses it too. */
export async function writePanelBackup(options: { dataDir: string; databasePath: string; secretKey: string; version: string }): Promise<string> {
  const dir = panelBackupDir(options.dataDir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const createdAt = new Date().toISOString();
  const path = join(dir, `panel-${createdAt.replace(/[:.]/g, '-')}.backup`);
  const copy = `${path}.db`;
  const packed = `${path}.gz`;
  try {
    await new Promise<void>((resolve, reject) => {
      const worker = new Worker(new URL('./snapshot.ts', import.meta.url), { workerData: { source: options.databasePath, target: copy } });
      worker.once('error', reject);
      worker.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`Copying the database ended with code ${code}`))));
    });
    await pipeline(createReadStream(copy), createGzip(), createWriteStream(packed, { mode: 0o600 }));
    const archive = await ArchiveWriter.create(path, options.secretKey, { panelVersion: options.version, createdAt });
    try {
      await archive.addJson(MANIFEST_PATH, { kind: KIND, version: options.version, createdAt });
      await archive.add({ path: DATABASE_ENTRY, size: (await stat(packed)).size }, createReadStream(packed));
      await archive.finish();
    } catch (error) {
      await archive.abort();
      throw error;
    }
    return path;
  } finally {
    await rm(copy, { force: true });
    await rm(packed, { force: true });
  }
}

const pending = (dataDir: string): string => join(dataDir, 'restore');

/** Unpack a backup beside the database in use; {@link applyRestore} puts it in place at the next start. */
export async function stageRestore(file: string, key: string, dataDir: string): Promise<{ createdAt: string; version: string }> {
  const archive = await ArchiveReader.open(file, key);
  const dir = pending(dataDir);
  const part = join(dir, 'database.part');
  let whole = false;
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    let manifest: { kind?: string } = {};
    for await (const entry of archive.entries()) {
      if (entry.path === MANIFEST_PATH) manifest = JSON.parse(Buffer.concat(await Readable.from(entry.body).toArray()).toString('utf8')) as typeof manifest;
      else if (entry.path === DATABASE_ENTRY && manifest.kind === KIND) {
        await pipeline(Readable.from(entry.body), createGunzip(), createWriteStream(part, { mode: 0o600 }));
        whole = true;
      }
    }
    if (!whole) throw new AppError('bad_request', 'This archive is not a backup of a panel');
    // Named last: a start in the middle of this must not find half a database.
    writeFileSync(join(dir, 'secret.key'), `${key}\n`, { mode: 0o600 });
    renameSync(part, join(dir, 'database'));
    return { createdAt: archive.info.createdAt, version: archive.info.panelVersion };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  } finally {
    await archive.close();
  }
}

/** Put an unpacked backup in place of the database, before anything opens it. What was there is kept; returns where. */
export function applyRestore(dataDir: string, databasePath: string): string | null {
  const dir = pending(dataDir);
  if (!existsSync(join(dir, 'database'))) return null;
  const kept = join(dataDir, `before-restore-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  mkdirSync(kept, { recursive: true, mode: 0o700 });
  const keyPath = join(dataDir, 'secret.key');
  // The database moves last: until it does, a start that was cut short begins again and finds the rest done.
  for (const path of [`${databasePath}-wal`, `${databasePath}-shm`]) if (existsSync(path)) renameSync(path, join(kept, basename(path)));
  if (existsSync(join(dir, 'secret.key'))) {
    if (existsSync(keyPath)) renameSync(keyPath, join(kept, 'secret.key'));
    renameSync(join(dir, 'secret.key'), keyPath);
  }
  mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 });
  if (existsSync(databasePath)) renameSync(databasePath, join(kept, basename(databasePath)));
  renameSync(join(dir, 'database'), databasePath);
  rmSync(dir, { recursive: true, force: true });
  return kept;
}

export class PanelBackup {
  private readonly ctx: Context;
  private running: Promise<string> | null = null;

  constructor(ctx: Context) {
    this.ctx = ctx;
  }

  state(): PanelBackupState {
    return { at: null, tried: null, error: null, remote: false, ...json<Partial<PanelBackupState>>(this.ctx.stores.settings.getRaw(STATE_KEY), {}) };
  }

  /** Every night at three by the instance's clock. A missed one, or one that made no file, is made up for within the hour; a copy to S3 that failed waits for the next night. */
  async tick(now = new Date()): Promise<void> {
    const { settings, users } = this.ctx.stores;
    if (users.count() === 0) return;
    const { at, tried } = this.state();
    if (at !== null && nextRunFor(SCHEDULE, new Date(at), settings.timezone()) > now) return;
    if (tried !== null && now.getTime() - Date.parse(tried) < RETRY_MS) return;
    await this.run().catch(() => undefined);
  }

  /** Back up now, or join the one under way. Rejects when it failed; the state says why. */
  run(): Promise<string> {
    this.running ??= this.backup().finally(() => (this.running = null));
    return this.running;
  }

  private async backup(): Promise<string> {
    const { config, stores, notifier, logger } = this.ctx;
    const tried = new Date().toISOString();
    const chosen = stores.settings.platform().panelBackupDestinationId;
    const destination = chosen === null ? undefined : stores.s3.get(chosen);
    let at = this.state().at;
    let remote = false;
    try {
      const path = await writePanelBackup(config);
      at = tried;
      const dir = panelBackupDir(config.dataDir);
      const copies = (await readdir(dir)).filter((name) => name.endsWith('.backup')).sort();
      for (const old of copies.slice(0, -LOCAL_COPIES)) await rm(join(dir, old), { force: true });
      if (chosen !== null) {
        if (destination === undefined) throw new Error('Stored on the server only: the S3 destination it was copied to no longer exists');
        try {
          const s3 = new S3Client(await this.ctx.storage.destinationTarget(destination));
          // Panels that share a bucket keep apart, and the folder tells which key opens what is in it.
          const folder = `${[destination.pathPrefix, `torexploy-panel-${sha256(`panel:${config.secretKey}`).slice(0, 8)}`].filter((part) => part.length > 0).join('/')}/`;
          await s3.put(`${folder}${basename(path)}`, createReadStream(path), (await stat(path)).size);
          remote = true;
          const stored = (await s3.listObjects({ prefix: folder })).objects.map((object) => object.key).sort();
          for (const old of stored.slice(0, -REMOTE_COPIES)) await s3.delete(old);
        } catch (error) {
          throw new Error(`Stored on the server, but the copy to ${destination.name} failed: ${errorMessage(error)}`);
        }
      }
      this.save({ at, tried, error: null, remote });
      return path;
    } catch (error) {
      const message = errorMessage(error);
      logger.warn('The backup of the panel failed', { error: message });
      this.save({ at, tried, error: message, remote });
      if (destination !== undefined) notifier.panelBackupFailed(destination.teamId, message);
      throw error;
    }
  }

  private save(state: PanelBackupState): void {
    this.ctx.stores.settings.setRaw(STATE_KEY, JSON.stringify(state));
    emit(this.ctx, null, { type: 'settings.updated' });
  }
}
