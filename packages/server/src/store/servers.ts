/**
 * Servers: the local host and SSH-managed machines.
 */
import type { ServerKind, ServerStatus } from '@ploy/shared';
import type { Database } from '../db/database.ts';
import { newId, nowIso } from '../lib/ids.ts';
import { bool, int01, json, num, numOrNull, str, strOrNull, type Row } from './util.ts';

export interface DockerInfo {
  version: string;
  apiVersion: string;
  os: string;
  arch: string;
  cpus: number;
  memoryBytes: number;
}

export interface ProxyInfo {
  running: boolean;
  version: string | null;
  containerId: string | null;
}

export interface ServerRecord {
  id: string;
  teamId: string | null;
  name: string;
  kind: ServerKind;
  host: string | null;
  port: number | null;
  username: string | null;
  sshPrivateKey: string | null;
  sshPublicKey: string | null;
  hostKey: string | null;
  hostKeyFingerprint: string | null;
  status: ServerStatus;
  statusMessage: string | null;
  /** Stable reason code for the status (translated in the dashboard). */
  statusReason: string | null;
  publicIp: string | null;
  dockerInfo: DockerInfo | null;
  proxyInfo: ProxyInfo | null;
  /** The server that builds images for this one; null when it builds them itself. */
  buildServerId: string | null;
  /** The server that takes over when this one dies; null leaves everything where it is. */
  standbyServerId: string | null;
  /** Whether databases and volumes go along, from their last backup. */
  standbyData: boolean;
  lastSeenAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** What moves together from a dead server to the one that takes over: applications and the services they use. */
export interface MoveRecord {
  id: string;
  fromServerId: string;
  toServerId: string;
  services: string[];
  applications: string[];
}

/** An image a server received from its build server. */
export interface MovedImage {
  image: string;
  /** What Docker calls it on the server: an image built there later under the same name is another one. */
  imageId: string;
  /** Digests of its layers, the base first. */
  layers: string[];
  /** The large files of the `docker save` archive it came in. */
  parts: string[];
}

function mapServer(row: Row): ServerRecord {
  return {
    id: str(row.id),
    teamId: strOrNull(row.team_id),
    name: str(row.name),
    kind: str(row.kind) as ServerKind,
    host: strOrNull(row.host),
    port: numOrNull(row.port),
    username: strOrNull(row.username),
    sshPrivateKey: strOrNull(row.ssh_private_key),
    sshPublicKey: strOrNull(row.ssh_public_key),
    hostKey: strOrNull(row.host_key),
    hostKeyFingerprint: strOrNull(row.host_key_fingerprint),
    status: str(row.status) as ServerStatus,
    statusMessage: strOrNull(row.status_message),
    statusReason: strOrNull(row.status_reason),
    publicIp: strOrNull(row.public_ip),
    dockerInfo: json<DockerInfo | null>(row.docker_info, null),
    proxyInfo: json<ProxyInfo | null>(row.proxy_info, null),
    buildServerId: strOrNull(row.build_server_id),
    standbyServerId: strOrNull(row.standby_server_id),
    standbyData: bool(row.standby_data),
    lastSeenAt: strOrNull(row.last_seen_at),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

export class ServerStore {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  /** The control plane's own host. Created once, at setup. */
  ensureLocal(name: string): ServerRecord {
    const existing = this.getLocal();
    if (existing !== undefined) return existing;
    const id = newId('srv');
    const now = nowIso();
    this.db.run(
      "INSERT INTO servers (id, team_id, name, kind, status, created_at, updated_at) VALUES (?, NULL, ?, 'local', 'pending', ?, ?)",
      id,
      name,
      now,
      now,
    );
    return this.get(id)!;
  }

  getLocal(): ServerRecord | undefined {
    const row = this.db.get("SELECT * FROM servers WHERE kind = 'local'");
    return row === undefined ? undefined : mapServer(row);
  }

  createSsh(input: {
    /** Chosen by the caller when it needs the id before the row exists (an SSH session keyed by it). */
    id?: string;
    teamId: string;
    name: string;
    host: string;
    port: number;
    username: string;
    sealedPrivateKey: string;
    publicKey: string;
    /** Already recorded when the key was installed over a password session. */
    hostKey?: string | null;
    hostKeyFingerprint?: string | null;
  }): ServerRecord {
    const id = input.id ?? newId('srv');
    const now = nowIso();
    this.db.run(
      `INSERT INTO servers (id, team_id, name, kind, host, port, username, ssh_private_key, ssh_public_key, host_key, host_key_fingerprint, status, created_at, updated_at)
       VALUES (?, ?, ?, 'ssh', ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      id,
      input.teamId,
      input.name,
      input.host,
      input.port,
      input.username,
      input.sealedPrivateKey,
      input.publicKey,
      input.hostKey ?? null,
      input.hostKeyFingerprint ?? null,
      now,
      now,
    );
    return this.get(id)!;
  }

  get(id: string): ServerRecord | undefined {
    const row = this.db.get('SELECT * FROM servers WHERE id = ?', id);
    return row === undefined ? undefined : mapServer(row);
  }

  /** A server a team may use: its own SSH servers plus the shared local host. */
  getForTeam(teamId: string, id: string): ServerRecord | undefined {
    const row = this.db.get('SELECT * FROM servers WHERE id = ? AND (team_id = ? OR team_id IS NULL)', id, teamId);
    return row === undefined ? undefined : mapServer(row);
  }

  listForTeam(teamId: string): ServerRecord[] {
    return this.db
      .all("SELECT * FROM servers WHERE team_id = ? OR team_id IS NULL ORDER BY kind = 'local' DESC, created_at", teamId)
      .map(mapServer);
  }

  listAll(): ServerRecord[] {
    return this.db.all('SELECT * FROM servers ORDER BY created_at').map(mapServer);
  }

  update(id: string, patch: { name?: string; host?: string; port?: number; username?: string; buildServerId?: string | null; standbyServerId?: string | null; standbyData?: boolean }): void {
    const current = this.get(id);
    if (current === undefined) return;
    const connectionChanged =
      (patch.host !== undefined && patch.host !== current.host) ||
      (patch.port !== undefined && patch.port !== current.port) ||
      (patch.username !== undefined && patch.username !== current.username);
    this.db.run(
      `UPDATE servers SET build_server_id = ?, standby_server_id = ?, standby_data = ?, name = ?, host = ?, port = ?, username = ?, updated_at = ?,
              host_key = CASE WHEN ? THEN NULL ELSE host_key END,
              host_key_fingerprint = CASE WHEN ? THEN NULL ELSE host_key_fingerprint END,
              status = CASE WHEN ? THEN 'pending' ELSE status END
        WHERE id = ?`,
      patch.buildServerId === undefined ? current.buildServerId : patch.buildServerId,
      patch.standbyServerId === undefined ? current.standbyServerId : patch.standbyServerId,
      int01(patch.standbyData ?? current.standbyData),
      patch.name ?? current.name,
      patch.host ?? current.host,
      patch.port ?? current.port,
      patch.username ?? current.username,
      nowIso(),
      connectionChanged ? 1 : 0,
      connectionChanged ? 1 : 0,
      connectionChanged ? 1 : 0,
      id,
    );
  }

  setStatus(id: string, status: ServerStatus, message: string | null, reason: string | null = null): void {
    const seen = status === 'ready' ? nowIso() : null;
    this.db.run(
      'UPDATE servers SET status = ?, status_message = ?, status_reason = ?, last_seen_at = COALESCE(?, last_seen_at), updated_at = ? WHERE id = ?',
      status,
      message,
      message === null ? null : reason,
      seen,
      nowIso(),
      id,
    );
  }

  /** The panel stands on `here` now, and the server it stood on is one reached over SSH, which it cannot be yet. */
  swapLocal(old: string, here: string, access: { host: string | null; sealedPrivateKey: string; publicKey: string }): void {
    const now = nowIso();
    this.db.run(
      `UPDATE servers SET kind = 'ssh', team_id = (SELECT team_id FROM servers WHERE id = ?), host = ?, port = 22, username = 'root', ssh_private_key = ?, ssh_public_key = ?, host_key = NULL, host_key_fingerprint = NULL,
              status = 'offline', status_message = 'The server stopped responding', status_reason = 'not_responding', last_seen_at = COALESCE(last_seen_at, ?), updated_at = ? WHERE id = ?`,
      here, access.host, access.sealedPrivateKey, access.publicKey, now, now, old,
    );
    this.db.run(
      `UPDATE servers SET kind = 'local', team_id = NULL, host = NULL, port = NULL, username = NULL, ssh_private_key = NULL, ssh_public_key = NULL, host_key = NULL, host_key_fingerprint = NULL,
              standby_server_id = NULL, updated_at = ? WHERE id = ?`,
      now, here,
    );
  }

  // --------------------------------------------------- moves away from a dead server

  moves(): MoveRecord[] {
    return this.db.all('SELECT * FROM moves ORDER BY rowid').map((row) => ({
      id: str(row.id),
      fromServerId: str(row.from_server_id),
      toServerId: str(row.to_server_id),
      services: json<string[]>(row.services, []),
      applications: json<string[]>(row.applications, []),
    }));
  }

  addMove(move: Omit<MoveRecord, 'id'>): void {
    this.db.run('INSERT INTO moves (id, from_server_id, to_server_id, services, applications, created_at) VALUES (?, ?, ?, ?, ?, ?)', newId('mov'), move.fromServerId, move.toServerId, JSON.stringify(move.services), JSON.stringify(move.applications), nowIso());
  }

  endMove(id: string): void {
    this.db.run('DELETE FROM moves WHERE id = ?', id);
  }

  // --------------------------------------------------- images from a build server

  movedImages(serverId: string): MovedImage[] {
    return this.db
      .all('SELECT * FROM moved_images WHERE server_id = ?', serverId)
      .map((row) => ({ image: str(row.image), imageId: str(row.image_id), layers: json<string[]>(row.layers, []), parts: json<string[]>(row.parts, []) }));
  }

  rememberMoved(serverId: string, moved: MovedImage): void {
    this.db.run('INSERT OR REPLACE INTO moved_images (server_id, image, image_id, layers, parts) VALUES (?, ?, ?, ?, ?)', serverId, moved.image, moved.imageId, JSON.stringify(moved.layers), JSON.stringify(moved.parts));
  }

  forgetMoved(serverId: string, image: string): void {
    this.db.run('DELETE FROM moved_images WHERE server_id = ? AND image = ?', serverId, image);
  }

  /** Replace the server's key pair (a pasted key, or a regenerated panel key). */
  setSshKey(id: string, sealedPrivateKey: string, publicKey: string): void {
    this.db.run('UPDATE servers SET ssh_private_key = ?, ssh_public_key = ?, updated_at = ? WHERE id = ?', sealedPrivateKey, publicKey, nowIso(), id);
  }

  setHostKey(id: string, hostKey: string, fingerprint: string): void {
    this.db.run('UPDATE servers SET host_key = ?, host_key_fingerprint = ? WHERE id = ?', hostKey, fingerprint, id);
  }

  setDockerInfo(id: string, info: DockerInfo): void {
    this.db.run('UPDATE servers SET docker_info = ? WHERE id = ?', JSON.stringify(info), id);
  }

  setProxyInfo(id: string, info: ProxyInfo): void {
    this.db.run('UPDATE servers SET proxy_info = ? WHERE id = ?', JSON.stringify(info), id);
  }

  setPublicIp(id: string, ip: string | null): void {
    this.db.run('UPDATE servers SET public_ip = ? WHERE id = ?', ip, id);
  }

  usage(id: string): { applications: number; services: number } {
    return {
      // Previews run beside their parent on the same server; they are not counted on their own.
      applications: num(this.db.scalar('SELECT COUNT(*) FROM applications WHERE server_id = ? AND parent_application_id IS NULL', id)),
      services: num(this.db.scalar('SELECT COUNT(*) FROM services WHERE server_id = ?', id)),
    };
  }

  delete(id: string): void {
    this.db.run('DELETE FROM servers WHERE id = ?', id);
  }
}
