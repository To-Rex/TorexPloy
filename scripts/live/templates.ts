/**
 * Every template really starts: the panel installs it on a real Docker server, it deploys, and it answers through
 * the proxy. The unit tests only check that a template is well formed.
 *
 *   node scripts/live/templates.ts <id> [id ...]
 *
 * Expects a freshly installed panel on this machine (`sudo sh deploy/install.sh`), as live.ts does, and sets up its
 * administrator: for a throwaway machine (CI), never for a panel in use. One template at a time, each removed with
 * its data before the next, so that a small machine holds them all. A template that fails does not stop the rest:
 * the run ends by naming them.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import type { ApplicationDto, DeploymentDto, DomainDto, ServerDto, TemplateDto } from '../../packages/shared/src/index.ts';
import { api, CONTROL, docker, logOf, step, terminal, until } from './panel.ts';

/** Applications that refuse to start at an http:// address; the test machine has no certificate to give them. */
const HTTPS_ONLY = new Set(['ocis']);
const ids = process.argv.slice(2).filter((id) => !HTTPS_ONLY.has(id));
assert.ok(process.argv.length > 2, 'Name the templates to install');
for (const id of process.argv.slice(2)) if (HTTPS_ONLY.has(id)) console.log(`skip  ${id} (starts only at an https:// address)`);

/** What the proxy of this machine says for `host` at `path`; status 0 when nothing answered at all. */
function visit(host: string, path = '/'): { status: number; body: string } {
  try {
    const out = execFileSync('curl', ['-sS', '--max-time', '20', '-w', '\n%{http_code}', '-H', `Host: ${host}`, `http://127.0.0.1${path}`], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    const at = out.lastIndexOf('\n');
    return { status: Number(out.slice(at + 1)), body: out.slice(0, at) };
  } catch {
    return { status: 0, body: '' };
  }
}

/** Layer-by-layer progress of an image pull: hundreds of lines that say nothing about a failure. */
const PULL_NOISE = /(Pulling fs layer|Download complete|Pull complete|Already exists|Verifying Checksum|Waiting|Extracting|Downloading|Pulling|Pulled)\s*$/;

/** The last lines of what every container of the applications said: the reason a template did not start is there. */
function containerLogs(): string {
  const names = docker('ps', '-a', '--format', '{{.Names}}\t{{.Status}}')
    .split('\n')
    .filter((line) => line !== '' && !line.startsWith(CONTROL) && !line.startsWith('ploy-proxy'));
  return names.map((line) => `--- ${line}\n${execFileSync('sh', ['-c', `docker logs --tail 40 "$1" 2>&1 || true`, 'sh', line.split('\t')[0]!], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })}`).join('\n');
}

/** A command of this machine that must work; what it printed is the reason when it does not. */
function run(what: string, command: string, args: string[]): string {
  const done = spawnSync(command, args, { encoding: 'utf8' });
  assert.equal(done.status, 0, `${what}: ${done.stderr || done.stdout}`);
  return done.stdout.trim();
}

/** One connection of a VPN server, as its owner would hand it to a phone. */
const VPN_CONNECTION: Record<string, (container: string, host: string | undefined) => Promise<string> | string> = {
  // The image writes five of them on its first start.
  wireguard: (container) => until('the first connection', 180, () => spawnSync('docker', ['exec', container, 'cat', '/config/peer1/peer1.conf'], { encoding: 'utf8' }).stdout.includes('PrivateKey') && docker('exec', container, 'cat', '/config/peer1/peer1.conf')),
  // Made through the web page's own API, signed in as the administrator the template set up.
  'wg-easy': (container, host) => {
    const call = (path: string, ...more: string[]) => run(`wg-easy ${path}`, 'curl', ['-sS', '--fail-with-body', '--max-time', '20', '-u', `admin:${docker('exec', container, 'printenv', 'INIT_PASSWORD')}`, '-H', `Host: ${host}`, ...more, `http://127.0.0.1${path}`]);
    call('/api/client', '-H', 'Content-Type: application/json', '-d', JSON.stringify({ name: 'live', expiresAt: null }));
    const [client] = JSON.parse(call('/api/client')) as { id: number }[];
    assert.ok(client !== undefined, 'the connection was made');
    return call(`/api/client/${client.id}/configuration`);
  },
};

/**
 * A VPN server is tried the way a phone uses it: a WireGuard client on this machine takes a connection the server
 * made, joins through the port the template published on the server, and reaches the internet through the tunnel.
 * Only what the client itself sends from its tunnel address goes that way (a rule and a table of its own): this
 * machine is the server too, and what the server sends on to the internet must not come back into the tunnel.
 */
function tunnel(connection: string, port: number): string {
  if (spawnSync('which', ['wg-quick']).status !== 0) run('installing the WireGuard client', 'sudo', ['apt-get', 'install', '-y', '-q', 'wireguard-tools']);
  const address = /^Address\s*=\s*(\d+\.\d+\.\d+\.\d+)/m.exec(connection)?.[1];
  assert.ok(address !== undefined, `the connection has an IPv4 address:\n${connection.replace(/Key\s*=.*/g, 'Key = …')}`);
  const gateway = address.replace(/\.\d+$/, '.1');
  // The machine's own address, not 127.0.0.1: the packets then take the path of a published port.
  const me = /src (\S+)/.exec(run('this machine\'s address', 'ip', ['-4', '-o', 'route', 'get', '1.1.1.1']))?.[1];
  assert.ok(me !== undefined, 'this machine has an address');
  const mine = connection
    .split('\n')
    .flatMap((line) => {
      const key = line.split('=')[0]!.trim();
      // No resolver to change on this machine, and no port of its own to take.
      if (key === 'DNS' || key === 'ListenPort') return [];
      if (key === 'Address') return [`Address = ${address}`, 'Table = off'];
      if (key === 'AllowedIPs') return ['AllowedIPs = 0.0.0.0/0'];
      if (key === 'Endpoint') return [`Endpoint = ${me}:${port}`];
      return [line];
    })
    .join('\n');
  const file = join(mkdtempSync(join(tmpdir(), 'vpn-')), 'live0.conf');
  writeFileSync(file, mine, { mode: 0o600 });
  // Ubuntu confines wg-quick to the configurations in /etc/wireguard.
  run('placing the connection', 'sudo', ['install', '-D', '-m', '600', file, '/etc/wireguard/live0.conf']);
  run('joining the VPN', 'sudo', ['wg-quick', 'up', 'live0']);
  try {
    run('routing the client', 'sudo', ['ip', 'rule', 'add', 'from', address, 'lookup', '4242']);
    run('routing the client', 'sudo', ['ip', 'route', 'add', 'default', 'dev', 'live0', 'table', '4242']);
    const state = () => spawnSync('sudo', ['wg', 'show', 'live0'], { encoding: 'utf8' }).stdout.replace(/key: .*/g, 'key: …');
    const reached = spawnSync('ping', ['-c', '5', '-W', '3', '-I', address, gateway], { encoding: 'utf8' });
    assert.equal(reached.status, 0, `the server's end of the tunnel (${gateway}) does not answer:\n${reached.stdout}\n${state()}`);
    const outside = spawnSync('curl', ['-sS', '--interface', address, '--max-time', '20', '-o', '/dev/null', '-w', '%{http_code}', 'http://1.1.1.1/'], { encoding: 'utf8' });
    assert.match(outside.stdout, /^[23]\d\d$/, `the internet does not answer through the tunnel: ${outside.stderr}\n${state()}`);
    return `a WireGuard client joined through UDP ${port} and reached the internet through the tunnel (HTTP ${outside.stdout} from 1.1.1.1)`;
  } finally {
    spawnSync('sudo', ['ip', 'rule', 'del', 'from', address, 'lookup', '4242']);
    spawnSync('sudo', ['wg-quick', 'down', 'live0']);
    spawnSync('sudo', ['rm', '-f', '/etc/wireguard/live0.conf']);
  }
}

await step('the panel answers and is set up', async () => {
  await until('the panel', 60, () => api('GET', '/api/health'));
  await api('POST', '/api/setup', { name: 'Live', email: 'live@example.com', password: randomBytes(18).toString('base64url'), teamName: 'Live' });
});
const local = await step('this machine becomes the first server', () => until('the local server', 180, async () => (await api<ServerDto[]>('GET', '/api/servers')).find((server) => server.status === 'ready' && server.proxy?.running === true)));
// Without an address of its own the panel cannot give an application one, and many templates insist on it.
assert.match(local.publicIp ?? '', /^\d+\.\d+\.\d+\.\d+$/, 'the server knows its public IPv4 address');
const catalog = await api<TemplateDto[]>('GET', '/api/catalog/templates');
const nobody = visit('nobody.invalid');

const failed: string[] = [];
for (const id of ids) {
  const template = catalog.find((entry) => entry.id === id);
  assert.ok(template !== undefined, `No template is called ${id}`);
  const project = await api<{ id: string }>('POST', '/api/projects', { name: `t ${id}` });
  let deployment: DeploymentDto | undefined;
  try {
    await step(`${id} (${template.containers} container${template.containers === 1 ? '' : 's'}${template.services.length === 0 ? '' : `, ${template.services.join(' + ')}`}) is installed, starts and answers`, async () => {
      const { application, deploymentId } = await api<{ application: ApplicationDto; deploymentId: string }>('POST', `/api/projects/${project.id}/templates`, { templateId: id, serverId: local.id });
      // The deployer has its own time limits; this one only ends a run that hangs.
      deployment = await until(`the deployment of ${id}`, 2400, async () => {
        const current = await api<DeploymentDto>('GET', `/api/deployments/${deploymentId}`);
        return ['succeeded', 'failed', 'cancelled'].includes(current.status) && current;
      });
      assert.equal(deployment.status, 'succeeded', deployment.errorMessage ?? `the deployment ${deployment.status}`);
      const [domain] = await api<DomainDto[]>('GET', `/api/applications/${application.id}/domains`);
      const said: string[] = [];
      // Port 0: no web page, so no address and nothing to ask over HTTP.
      if (template.port !== 0) {
        assert.ok(domain !== undefined, 'it was given an address');
        // An application with a health path is asked there (an API has no front page). Below 500, not "no such page",
        // and not what the proxy says for a host it does not know: the application itself answered.
        const path = application.healthCheckPath ?? '/';
        let got = { status: 0, body: '' };
        const answer = await until(`${id} to answer at ${domain.host}`, 300, () => {
          got = visit(domain.host, path);
          return got.status > 0 && got.status < 500 && got.status !== 404 && !(got.status === nobody.status && got.body === nobody.body) && got;
        }).catch((error: unknown) => {
          throw new Error(`${String(error)}; the last answer was HTTP ${got.status}: ${got.body.slice(0, 200)}`);
        });
        said.push(`HTTP ${answer.status} at ${domain.host}${path}`);
      }
      const connection = VPN_CONNECTION[id];
      if (connection !== undefined) {
        const container = docker('ps', '--filter', `label=com.docker.compose.service=${id}`, '--format', '{{.Names}}').split('\n')[0]!;
        assert.ok(container !== '', 'its container runs');
        said.push(tunnel(await connection(container, domain?.host), Number(template.hostPorts[0]!.split('/')[0])));
      }
      // Headscale has no web page: it is run with its own command line, in the terminal.
      if (id === 'headscale') {
        assert.equal((await terminal(application, ['headscale users create live >/dev/null && echo made-$((40 + 2))\n'], /made-42/)).exit, 7);
        said.push('a user was made from the terminal');
      }
      assert.ok(said.length > 0, 'something of it was tried');
      return said.join('; ');
    });
  } catch (error) {
    failed.push(id);
    console.error(String(error));
    if (deployment !== undefined) console.error((await logOf(deployment)).split('\n').filter((line) => !PULL_NOISE.test(line)).slice(-40).join('\n'));
    console.error(containerLogs());
  } finally {
    await api('DELETE', `/api/projects/${project.id}?removeData=true`).catch((error: unknown) => console.error(`Removing ${id}: ${String(error)}`));
    // The next template needs the room.
    execFileSync('sh', ['-c', 'docker image prune -af >/dev/null 2>&1; docker volume prune -af >/dev/null 2>&1; true']);
  }
}

if (failed.length > 0) {
  console.error(`\nFailed: ${failed.join(' ')}`);
  process.exit(1);
}
console.log(`\nAll ${ids.length} started and answered.`);
