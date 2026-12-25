/**
 * One cluster, one owner.
 *
 * The system namespace carries who the cluster belongs to: the installation of
 * the panel and the server row. Two rows, or two panels, that each keep
 * "their" applications in one cluster would delete each other's as orphans, so
 * a cluster that carries somebody else's mark is not touched.
 */
import type { AppConfig } from '../lib/config.ts';
import { AppError } from '../lib/errors.ts';
import { installationId, replacedInstallations } from '../servers/standby.ts';
import type { Stores } from '../store/index.ts';
import type { ServerRecord } from '../store/servers.ts';
import { kubePath, type KubeClient } from './client.ts';
import { ANNOTATION_INSTALLATION, ANNOTATION_SERVER, SYSTEM_NAMESPACE } from './names.ts';

export interface OwnerDeps {
  /** This panel's installation id. */
  installation: string;
  /** The installations this panel has taken over from. */
  replaced: string[];
  /** Whether a server row still exists. */
  exists(serverId: string): boolean;
}

export function ownerDeps(config: AppConfig, stores: Stores): OwnerDeps {
  return { installation: installationId(config.dataDir), replaced: replacedInstallations(stores.settings), exists: (serverId) => stores.servers.get(serverId) !== undefined };
}

/** Throws a `conflict` when the cluster carries the mark of another server row or of another panel; a cluster without a mark is free. */
export async function checkOwner(client: KubeClient, server: ServerRecord, deps: OwnerDeps): Promise<void> {
  const namespace = await client.get<{ metadata?: { annotations?: Record<string, string> } }>(kubePath('api', 'v1', 'namespaces', SYSTEM_NAMESPACE));
  const marks = namespace?.metadata?.annotations ?? {};
  const installation = marks[ANNOTATION_INSTALLATION];
  if (installation === undefined) return;
  if (installation === deps.installation) {
    const owner = marks[ANNOTATION_SERVER];
    // A row that is gone left its mark behind: the next `ensureProxy` writes this row's over it.
    if (owner === undefined || owner === server.id || !deps.exists(owner)) return;
    throw new AppError('conflict', 'This cluster already belongs to another server of this panel', { params: { reason: 'kube_in_use' } });
  }
  // What a panel this one took over from owned is this panel's now.
  if (deps.replaced.includes(installation)) return;
  throw new AppError('conflict', 'This cluster belongs to another TorexPloy panel', { params: { reason: 'kube_other_panel' } });
}
