/**
 * The data layer, assembled once per process.
 */
import type { Database } from '../db/database.ts';
import type { Secrets } from '../lib/secrets.ts';
import { AiStore } from './ai.ts';
import { ApplicationStore, DeploymentStore, ProjectStore } from './apps.ts';
import { ApiTokenStore, PasskeyStore, SessionStore, UserStore } from './identity.ts';
import { BackupStore, CronStore, DomainStore, EnvStore, InstallationStore, LinkStore, MetricStore, ServiceStore, VolumeBackupStore, VolumeStore } from './resources.ts';
import { GitProviderStore } from './git.ts';
import { NotificationStore } from './notifications.ts';
import { DnsAccountStore } from './dns.ts';
import { LiveCopyStore } from './live-copies.ts';
import { RegistryStore } from './registries.ts';
import { S3DestinationStore } from './s3.ts';
import { ServerStore } from './servers.ts';
import { SkillStore } from './skills.ts';
import { OAuthStore } from './oauth.ts';
import { StorageBucketStore, StorageKeyStore } from './storage.ts';
import { AuditStore, SettingsStore, TeamStore } from './teams.ts';
import { TransferStore } from './transfers.ts';

export interface Stores {
  db: Database;
  users: UserStore;
  sessions: SessionStore;
  passkeys: PasskeyStore;
  tokens: ApiTokenStore;
  teams: TeamStore;
  audit: AuditStore;
  settings: SettingsStore;
  servers: ServerStore;
  projects: ProjectStore;
  applications: ApplicationStore;
  deployments: DeploymentStore;
  env: EnvStore;
  domains: DomainStore;
  volumes: VolumeStore;
  volumeBackups: VolumeBackupStore;
  services: ServiceStore;
  links: LinkStore;
  backups: BackupStore;
  liveCopies: LiveCopyStore;
  cron: CronStore;
  installations: InstallationStore;
  gitProviders: GitProviderStore;
  metrics: MetricStore;
  notifications: NotificationStore;
  s3: S3DestinationStore;
  registries: RegistryStore;
  dnsAccounts: DnsAccountStore;
  storageKeys: StorageKeyStore;
  storageBuckets: StorageBucketStore;
  ai: AiStore;
  skills: SkillStore;
  oauth: OAuthStore;
  transfers: TransferStore;
}

export function createStores(db: Database, secrets: Secrets): Stores {
  return {
    db,
    users: new UserStore(db),
    sessions: new SessionStore(db),
    passkeys: new PasskeyStore(db),
    tokens: new ApiTokenStore(db),
    teams: new TeamStore(db),
    audit: new AuditStore(db),
    settings: new SettingsStore(db),
    servers: new ServerStore(db),
    projects: new ProjectStore(db),
    applications: new ApplicationStore(db),
    deployments: new DeploymentStore(db),
    env: new EnvStore(db, secrets),
    domains: new DomainStore(db),
    volumes: new VolumeStore(db),
    volumeBackups: new VolumeBackupStore(db),
    services: new ServiceStore(db, secrets),
    links: new LinkStore(db),
    backups: new BackupStore(db),
    liveCopies: new LiveCopyStore(db),
    cron: new CronStore(db),
    installations: new InstallationStore(db),
    gitProviders: new GitProviderStore(db, secrets),
    metrics: new MetricStore(db),
    notifications: new NotificationStore(db, secrets),
    s3: new S3DestinationStore(db, secrets),
    registries: new RegistryStore(db, secrets),
    dnsAccounts: new DnsAccountStore(db, secrets),
    storageKeys: new StorageKeyStore(db, secrets),
    storageBuckets: new StorageBucketStore(db),
    ai: new AiStore(db),
    skills: new SkillStore(db),
    oauth: new OAuthStore(db),
    transfers: new TransferStore(db),
  };
}

export type * from './ai.ts';
export type * from './apps.ts';
export type * from './git.ts';
export type * from './identity.ts';
export type * from './notifications.ts';
export type * from './dns.ts';
export type * from './live-copies.ts';
export type * from './registries.ts';
export type * from './s3.ts';
export type * from './resources.ts';
export type * from './servers.ts';
export type * from './skills.ts';
export type * from './oauth.ts';
export type * from './storage.ts';
export type * from './teams.ts';
export type * from './transfers.ts';
