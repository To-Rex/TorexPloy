/**
 * Building on another server than the one that runs the application.
 *
 * The build server only builds: the finished image goes straight from its Docker to the other one (`docker save` into
 * `docker load`, through the panel) and is removed there, while the build cache stays. No registry is involved.
 *
 * Most of an image is the same as last time: its base, its dependencies. What a server received is remembered, and
 * the parts of images it still has are left out of the next one. If Docker turns out to miss one of them after all,
 * the whole image is sent.
 *
 * A cluster has no Docker to load an image into: it pulls what it runs. Its build server (the panel's own machine
 * when none is chosen) pushes the finished image to the registry the cluster is pointed at.
 */
import { pipeline } from 'node:stream/promises';
import type { Context } from '../context.ts';
import type { DockerClient } from '../docker/client.ts';
import { registryAuthHeader } from '../docker/registry.ts';
import { goArch } from '../kube/names.ts';
import { AppError, errorMessage } from '../lib/errors.ts';
import { dropFromTar } from '../lib/tar.ts';
import type { ApplicationRecord, RegistryRecord, ServerRecord } from '../store/index.ts';
import type { LogWriter } from './logs.ts';
import { humanBytes } from './uploads.ts';

/** Parts smaller than this always travel: descriptions of the image, which must, and layers not worth the trouble. */
const PART_BYTES = 256 * 1024;

/** The server whose Docker pulls and builds for a cluster: its build server, else the panel's own machine. */
export function clusterBuilder(ctx: Context, cluster: ServerRecord, app: ApplicationRecord): ServerRecord {
  const { servers } = ctx.stores;
  const chosen = cluster.buildServerId === null ? undefined : servers.get(cluster.buildServerId);
  const builder = chosen === undefined || (chosen.teamId !== null && chosen.teamId !== app.teamId) ? servers.getLocal() : chosen;
  if (builder === undefined || builder.status !== 'ready') {
    throw new AppError('server_unreachable', `The build server ${builder?.name ?? 'of the panel'} is not ready, and ${cluster.name} has no Docker of its own. Bring it back, or choose another one on the page of ${cluster.name}`);
  }
  return builder;
}

/** Where the images built for a cluster go: the registry it is pointed at, and the repository inside it. */
function clusterRegistry(ctx: Context, cluster: ServerRecord): { registry: RegistryRecord; repository: string } {
  const registry = cluster.registryId === null ? undefined : ctx.stores.registries.get(cluster.registryId);
  if (registry === undefined || cluster.registryRepository === null) {
    throw new AppError('bad_request', `${cluster.name} has no registry for built images: a cluster pulls what it runs. Connect a registry on its page, or deploy an image`, { params: { reason: 'kube_registry_missing' } });
  }
  return { registry, repository: `${registry.serverAddress}/${cluster.registryRepository}` };
}

/** The Docker of the server that builds for the application's own; null when it builds there itself. */
export async function builderFor(ctx: Context, app: ApplicationRecord, log: LogWriter): Promise<DockerClient | null> {
  const { servers } = ctx.stores;
  const target = servers.get(app.serverId)!;
  if (target.kind === 'kubernetes') {
    const builder = clusterBuilder(ctx, target, app);
    // Said before the build, not after it: both would end a finished image.
    clusterRegistry(ctx, target);
    const arch = builder.dockerInfo === null ? null : goArch(builder.dockerInfo.arch);
    const nodes = [...new Set((target.kubeInfo?.nodes ?? []).map((node) => node.arch))];
    if (arch !== null && !nodes.includes(arch)) {
      throw new AppError('bad_request', `The build server ${builder.name} builds for ${arch} and the nodes of ${target.name} are ${nodes.join(', ') || 'unknown'}: an image built there would not start here`, { params: { reason: 'kube_arch_mismatch' } });
    }
    log.info(`Building on ${builder.name}`);
    return ctx.connections.docker(builder.id);
  }
  const builder = target.buildServerId === null ? undefined : servers.get(target.buildServerId);
  if (builder === undefined) return null;
  // The shared host may name a build server of one team; the code and variables of another never go there.
  if (builder.teamId !== null && builder.teamId !== app.teamId) return null;
  // Said, not worked around: the build server exists because this one is too small to build.
  if (builder.status !== 'ready') throw new AppError('server_unreachable', `The build server ${builder.name} is not ready. Bring it back, or choose another one on the page of ${target.name}`);
  if (builder.dockerInfo !== null && target.dockerInfo !== null && builder.dockerInfo.arch !== target.dockerInfo.arch) {
    throw new AppError('bad_request', `The build server ${builder.name} is ${builder.dockerInfo.arch} and ${target.name} is ${target.dockerInfo.arch}: an image built there would not start here`);
  }
  log.info(`Building on ${builder.name}`);
  return ctx.connections.docker(builder.id);
}

/** Take a built image from the build server to the server that runs it. */
export async function moveImage(ctx: Context, move: { image: string; from: DockerClient; to: DockerClient; serverId: string; log: LogWriter; signal: AbortSignal }): Promise<void> {
  const { image, from, to, serverId, log, signal } = move;
  const started = Date.now();
  try {
    const layers = (await from.inspectImage(image))?.RootFS?.Layers ?? [];
    const there = await partsThere(ctx, serverId, to, layers);
    log.info(`Moving ${image} to the server that runs it`);

    const transfer = async (skip: Set<string>): Promise<{ parts: string[]; sent: number; skipped: number }> => {
      const result = { parts: [] as string[], sent: 0, skipped: 0 };
      const filter = dropFromTar((name, size) => {
        const large = size >= PART_BYTES;
        if (large) result.parts.push(name);
        const drop = large && skip.has(name);
        result[drop ? 'skipped' : 'sent'] += size;
        return drop;
      });
      try {
        await Promise.all([pipeline(await from.saveImage(image, signal), filter, { signal }), to.loadImage(filter, signal)]);
      } finally {
        filter.destroy();
      }
      return result;
    };
    const { parts, sent, skipped } = await transfer(there).catch((error: unknown) => {
      if (there.size === 0 || signal.aborted) throw error;
      log.info(`Sending the whole image: ${errorMessage(error)}`);
      return transfer(new Set());
    });

    const arrived = await to.inspectImage(image);
    if (arrived === null) throw new AppError('bad_request', `The image ${image} did not arrive from the build server`);
    ctx.stores.servers.rememberMoved(serverId, { image, imageId: arrived.Id, layers, parts });
    log.info(`✓ Moved ${humanBytes(sent)} in ${((Date.now() - started) / 1000).toFixed(1)}s${skipped === 0 ? '' : ` (${humanBytes(skipped)} were there already)`}`);
  } finally {
    // The build cache stays there; the image itself is of no use on that server.
    await from.removeImage(image).catch(() => false);
  }
}

/** Take a built image from the build server to the registry of a cluster. Returns what the cluster pulls: the image by its digest. */
export async function deliverImage(ctx: Context, delivery: { image: string; from: DockerClient; cluster: ServerRecord; log: LogWriter; signal: AbortSignal }): Promise<string> {
  const { image, from, cluster, log, signal } = delivery;
  const { registry, repository } = clusterRegistry(ctx, cluster);
  // One repository holds every application of the cluster: `ploy/<application>:<deployment>` becomes the tag `<application>-<deployment>`.
  const tag = image.slice(image.indexOf('/') + 1).replace(':', '-');
  const started = Date.now();
  log.mask([registry.password]);
  try {
    await from.tagImage(image, repository, tag);
    log.info(`Pushing ${repository}:${tag} (signed in to ${registry.serverAddress} as ${registry.username})`);
    const digest = await from.pushImage(`${repository}:${tag}`, registryAuthHeader(registry), (line) => log.write(line, 'stdout'), signal);
    log.info(`✓ Pushed in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    // A tag can be moved by whoever may push; the digest names this image for good.
    return `${repository}@${digest}`;
  } catch (error) {
    if (signal.aborted) throw error;
    throw new AppError('bad_request', `Could not push ${repository}:${tag}: ${errorMessage(error)}`, { params: { reason: 'push_failed' } });
  } finally {
    // The build cache stays there; the image itself is of no use on that server.
    await from.removeImage(`${repository}:${tag}`).catch(() => false);
    await from.removeImage(image).catch(() => false);
  }
}

/** The parts of an image with these layers that the server still has, from images it received before. */
async function partsThere(ctx: Context, serverId: string, to: DockerClient, layers: string[]): Promise<Set<string>> {
  const moved = ctx.stores.servers.movedImages(serverId);
  if (moved.length === 0) return new Set();
  const ids = new Map((await to.listImages()).flatMap((image) => (image.RepoTags ?? []).map((tag): [string, string] => [tag, image.Id])));
  const parts = new Set<string>();
  let shared = 0;
  for (const earlier of moved) {
    if (ids.get(earlier.image) !== earlier.imageId) {
      ctx.stores.servers.forgetMoved(serverId, earlier.image);
      continue;
    }
    for (const part of earlier.parts) parts.add(part);
    let same = 0;
    while (same < layers.length && earlier.layers[same] === layers[same]) same += 1;
    shared = Math.max(shared, same);
  }
  // Docker's older storage knows a layer only together with everything beneath it: past the common beginning it needs
  // even one that it has elsewhere.
  for (const layer of layers.slice(shared)) parts.delete(`blobs/sha256/${layer.replace('sha256:', '')}`);
  return parts;
}
