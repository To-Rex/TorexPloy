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
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import type { ApplicationDto, DeploymentDto, DomainDto, ServerDto, TemplateDto } from '../../packages/shared/src/index.ts';
import { api, CONTROL, docker, logOf, step, until } from './panel.ts';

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
      return `HTTP ${answer.status} at ${domain.host}${path}`;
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
