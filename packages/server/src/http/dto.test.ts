/**
 * What a Kubernetes cluster adds to the API shapes: the cluster facts of a
 * server (never its kubeconfig), and what an application and a domain say
 * when they live on one.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { KubeInfo } from '../kube/types.ts';
import { createContext } from '../main.ts';
import { applicationDto, domainDto, serverDto } from './dto.ts';

const KUBECONFIG = 'apiVersion: v1\nkind: Config\nusers:\n- name: admin\n  user:\n    token: very-secret-token\n    client-key-data: c2VjcmV0LWtleQ==\n';

const node = (name: string, arch: string, controlPlane = false) => ({ name, ready: true, controlPlane, arch, cpus: 4, memoryBytes: 8_000_000_000, address: '10.0.0.5', version: 'v1.37.4+k3s1' });

const INFO: KubeInfo = {
  version: 'v1.37.4+k3s1',
  nodes: [node('node-1', 'arm64', true)],
  address: 'lb.example.com',
  issue: 'kube_ports_taken',
  issueDetail: 'kube-system/traefik',
  metrics: true,
  storage: 'node',
  expiresAt: '2027-12-01T00:00:00.000Z',
};

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ploy-dto-'));
  process.env.PLOY_RUN_DIR = join(dir, 'run');
  const ctx = await createContext({ dataDir: join(dir, 'data'), databasePath: join(dir, 'data', 'test.db'), dockerSocket: join(dir, 'none.sock'), logLevel: 'error' });
  const { stores } = ctx;
  const team = stores.teams.create('Acme');
  const local = stores.servers.ensureLocal('local');
  stores.servers.setDockerInfo(local.id, { version: '29.1.0', apiVersion: '1.52', os: 'linux', arch: 'x86_64', cpus: 4, memoryBytes: 8_000_000_000 });
  const cluster = stores.servers.createKube({ teamId: team.id, name: 'Production', sealedKubeconfig: ctx.secrets.seal(KUBECONFIG, 'kube') });
  const project = stores.projects.create(team.id, 'Shop', null);
  const createApp = (serverId: string, slug: string) =>
    stores.applications.create({ projectId: project.id, teamId: team.id, serverId, name: slug, slug, kind: 'web', sourceType: 'image', githubInstallationId: null, repository: null, gitUrl: null, branch: null, image: 'nginx:alpine', sealedHookToken: ctx.secrets.seal('hook', 'hook') });
  const cleanup = async () => {
    await ctx.connections.closeAll();
    stores.db.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { ctx, stores, team, local, cluster, createApp, cleanup };
}

test('a cluster is described without its kubeconfig, and says whether images can be built for it', async () => {
  const { ctx, stores, team, local, cluster, cleanup } = await setup();
  try {
    const dto = () => serverDto(ctx, stores.servers.get(cluster.id)!);

    // Added a moment ago: nothing has been read from it yet.
    const fresh = dto();
    assert.deepEqual(fresh.kubernetes, {
      version: null,
      install: null,
      nodes: [],
      address: null,
      manualAddress: null,
      issue: null,
      issueDetail: null,
      metrics: false,
      storage: 'none',
      expiresAt: null,
      registryId: null,
      registryRepository: null,
      builds: 'registry_missing',
    });
    assert.deepEqual([fresh.kind, fresh.docker, fresh.host, fresh.publicKey], ['kubernetes', null, null, null]);
    assert.equal(serverDto(ctx, stores.servers.get(local.id)!).kubernetes, null, 'only a cluster has cluster facts');

    const registry = stores.registries.create(team.id, { name: 'GitHub', serverAddress: 'ghcr.io', username: 'robot', password: 'p' });
    stores.servers.setRegistry(cluster.id, registry.id, 'acme/apps');
    assert.equal(dto().kubernetes!.builds, 'ok', 'nodes not known yet: nothing to hold against it');

    // Images are built on the panel's machine (x86_64), and the only node is arm64.
    stores.servers.setKubeInfo(cluster.id, INFO);
    stores.servers.setKubeAddress(cluster.id, '203.0.113.7');
    const seen = dto().kubernetes!;
    assert.deepEqual(seen, { ...INFO, install: null, manualAddress: '203.0.113.7', registryId: registry.id, registryRepository: 'acme/apps', builds: 'arch_mismatch' });

    // A second node of the builder's architecture is enough.
    stores.servers.setKubeInfo(cluster.id, { ...INFO, nodes: [...INFO.nodes, node('node-2', 'amd64')] });
    assert.equal(dto().kubernetes!.builds, 'ok');

    // A build server takes the place of the panel's machine.
    stores.servers.setKubeInfo(cluster.id, INFO);
    const builder = stores.servers.createSsh({ teamId: team.id, name: 'Builder', host: '203.0.113.9', port: 22, username: 'root', sealedPrivateKey: 'sealed', publicKey: 'ssh-ed25519 AAAA' });
    stores.servers.update(cluster.id, { buildServerId: builder.id });
    assert.equal(dto().kubernetes!.builds, 'ok', 'a builder that has not answered yet is not a mismatch');
    stores.servers.setDockerInfo(builder.id, { version: '29.1.0', apiVersion: '1.52', os: 'linux', arch: 'aarch64', cpus: 8, memoryBytes: 16_000_000_000 });
    assert.equal(dto().kubernetes!.builds, 'ok', 'aarch64 is what Kubernetes calls arm64');
    stores.servers.setDockerInfo(builder.id, { version: '29.1.0', apiVersion: '1.52', os: 'linux', arch: 'x86_64', cpus: 8, memoryBytes: 16_000_000_000 });
    assert.equal(dto().kubernetes!.builds, 'arch_mismatch');
    stores.servers.setRegistry(cluster.id, null, null);
    assert.equal(dto().kubernetes!.builds, 'registry_missing', 'without a registry nothing built can reach the cluster');

    // A k3s cluster says so, and shows the key to authorize like an SSH server.
    const k3s = stores.servers.createK3s({ teamId: team.id, name: 'k3s', host: '203.0.113.20', port: 22, username: 'root', sealedPrivateKey: ctx.secrets.seal('private', 'ssh'), publicKey: 'ssh-ed25519 AAAA' });
    stores.servers.setKubeconfig(k3s.id, ctx.secrets.seal(KUBECONFIG, 'kube'));
    const installed = serverDto(ctx, stores.servers.get(k3s.id)!);
    assert.deepEqual([installed.kubernetes!.install, installed.host, installed.publicKey], ['k3s', '203.0.113.20', 'ssh-ed25519 AAAA']);

    // Nothing of the kubeconfig leaves: not as text, not sealed, not under any name.
    for (const id of [cluster.id, k3s.id]) {
      const record = stores.servers.get(id)!;
      const sent = JSON.stringify(serverDto(ctx, record));
      assert.ok(record.kubeconfig !== null && !sent.includes(record.kubeconfig), 'the sealed kubeconfig');
      for (const secret of ['very-secret-token', 'c2VjcmV0LWtleQ==', 'client-key-data', 'kubeconfig']) assert.ok(!sent.includes(secret), secret);
    }
  } finally {
    await cleanup();
  }
});

test('an application on a cluster says so, with its autoscaling and the name of its Service', async () => {
  const { ctx, stores, local, cluster, createApp, cleanup } = await setup();
  try {
    const run = (appId: string, port: number) => {
      const deployment = stores.deployments.create({ application: stores.applications.get(appId)!, trigger: 'manual', createdBy: null });
      stores.deployments.setContainers(deployment.id, ['x'], port);
      stores.applications.setActiveDeployment(appId, deployment.id);
    };
    const web = createApp(cluster.id, 'web');
    const game = createApp(cluster.id, '2048-game');
    const docker = createApp(local.id, '2048-docker');
    assert.equal(applicationDto(ctx, web).internalUrl, null, 'nothing runs yet');
    for (const app of [web, game, docker]) run(app.id, 8080);
    stores.applications.update(web.id, { autoscaleMax: 6 });

    const onCluster = applicationDto(ctx, stores.applications.get(web.id)!);
    assert.deepEqual([onCluster.serverKind, onCluster.serverName, onCluster.replicas, onCluster.autoscaleMax, onCluster.internalUrl], ['kubernetes', 'Production', 1, 6, 'http://web:8080']);
    // A Service name cannot start with a digit, so the address is not the slug there.
    assert.equal(applicationDto(ctx, stores.applications.get(game.id)!).internalUrl, `http://app-2048-game-${game.id.split('_')[1]!.slice(0, 6)}:8080`);

    const onDocker = applicationDto(ctx, stores.applications.get(docker.id)!);
    assert.deepEqual([onDocker.serverKind, onDocker.autoscaleMax, onDocker.internalUrl], ['local', null, 'http://2048-docker:8080']);
  } finally {
    await cleanup();
  }
});

test('a domain on a cluster points at an address with an A record and at a name with a CNAME', async () => {
  const { ctx, stores, team, local, cluster, createApp, cleanup } = await setup();
  try {
    const domain = (serverId: string, host: string) => {
      const app = createApp(serverId, host.split('.')[0]!);
      return stores.domains.create({ applicationId: app.id, teamId: team.id, host, https: true, port: null, isGenerated: false });
    };
    const onCluster = domain(cluster.id, 'shop.example.uz');
    const onDocker = domain(local.id, 'blog.example.uz');
    const dns = (id: string) => (({ expected, record }) => ({ expected, record }))(domainDto(ctx, stores.domains.get(id)!).dns);

    assert.deepEqual(dns(onCluster.id), { expected: null, record: 'A' }, 'nothing known about the cluster yet');
    assert.deepEqual(dns(onDocker.id), { expected: null, record: 'A' });

    // A cloud load balancer has a name, not an address.
    stores.servers.setKubeInfo(cluster.id, INFO);
    assert.deepEqual(dns(onCluster.id), { expected: 'lb.example.com', record: 'CNAME' });
    // An address the cluster has, or one set by hand, comes first.
    stores.servers.setPublicIp(cluster.id, '203.0.113.7');
    assert.deepEqual(dns(onCluster.id), { expected: '203.0.113.7', record: 'A' });

    stores.servers.setPublicIp(local.id, '203.0.113.1');
    assert.deepEqual(dns(onDocker.id), { expected: '203.0.113.1', record: 'A' }, 'a Docker server is as before');
  } finally {
    await cleanup();
  }
});
