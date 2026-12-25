import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KUBE_ACCESS_SCRIPT, KUBE_DEPLOY_REASONS, KUBE_ISSUES, KUBE_NODE_REASONS, KUBE_REFUSALS, KUBE_REVOKE_COMMAND, KUBE_SERVER_REASONS } from './kube.ts';
import { addKubeNodeSchema, createK3sServerSchema, createKubeServerSchema, updateApplicationSchema, updateServerSchema } from './schemas.ts';

test('every cluster code is written once, in the form the catalogues key on', () => {
  const codes: string[] = [...KUBE_SERVER_REASONS, ...KUBE_NODE_REASONS, ...KUBE_DEPLOY_REASONS, ...KUBE_REFUSALS, ...KUBE_ISSUES];
  assert.equal(new Set(codes).size, codes.length);
  for (const code of codes) assert.match(code, /^[a-z0-9]+(_[a-z0-9]+)*$/);
  // Codes the platform had before clusters keep their own entry in the catalogues.
  for (const old of ['proxy', 'pull_failed', 'health_timeout', 'crash', 'oom', 'not_responding', 'in_use']) assert.ok(!codes.includes(old), old);
});

/** A `kubectl` that answers what the script asks: the token appears on the second look at the Secret. */
const KUBECTL = `#!/bin/sh
printf '%s\\n' "$*" >> "$STATE/calls"
case "$*" in
  'apply -f -') cat > "$STATE/manifest"; printf '%s\\n' 'serviceaccount/torexploy created' ;;
  *'get secret torexploy-token'*)
    looks=$(cat "$STATE/looks")
    printf '%s\\n' $((looks + 1)) > "$STATE/looks"
    if [ "$looks" -ge 1 ]; then printf '%s' "$TOKEN_B64"; fi ;;
  'config view --minify --flatten --raw'*'cluster.server}') printf '%s' "$SERVER" ;;
  'config view --minify --flatten --raw'*'certificate-authority-data}') printf '%s' "$CA" ;;
  *) printf '%s\\n' "unexpected: $*" >&2; exit 1 ;;
esac
`;

function sandbox(): { dir: string; run: (shell: string, env: Record<string, string>) => { status: number | null; stdout: string; stderr: string } } {
  const dir = mkdtempSync(join(tmpdir(), 'ploy-kube-script-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'kubectl'), KUBECTL);
  chmodSync(join(bin, 'kubectl'), 0o755);
  // The only programs on the path are the ones the script may use.
  for (const tool of ['base64', 'sleep', 'cat']) symlinkSync(['/bin', '/usr/bin'].map((at) => join(at, tool)).find((path) => existsSync(path))!, join(bin, tool));
  writeFileSync(join(dir, 'looks'), '0\n');
  return {
    dir,
    run: (shell, env) => {
      const result = spawnSync(shell, ['-c', KUBE_ACCESS_SCRIPT], { env: { PATH: bin, STATE: dir, ...env }, encoding: 'utf8', timeout: 30_000 });
      return { status: result.status, stdout: result.stdout, stderr: result.stderr };
    },
  };
}

const SHELLS = ['/bin/sh', '/bin/dash'].filter((shell) => existsSync(shell));

test('the access script prints a kubeconfig and nothing else, waits for the token, and can be run again', () => {
  const token = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJzeXN0ZW06c2VydmljZWFjY291bnQ6a3ViZS1zeXN0ZW06dG9yZXhwbG95In0.c2lnbmF0dXJl-_';
  const env = { TOKEN_B64: Buffer.from(token).toString('base64'), SERVER: 'https://203.0.113.10:6443', CA: 'LS0tLS1CRUdJTi+/PT0=' };
  const expected = [
    'apiVersion: v1',
    'kind: Config',
    'clusters:',
    '- name: torexploy',
    '  cluster:',
    '    server: https://203.0.113.10:6443',
    '    certificate-authority-data: LS0tLS1CRUdJTi+/PT0=',
    'contexts:',
    '- name: torexploy',
    '  context:',
    '    cluster: torexploy',
    '    user: torexploy',
    'current-context: torexploy',
    'users:',
    '- name: torexploy',
    '  user:',
    `    token: ${token}`,
    '',
  ].join('\n');
  for (const shell of SHELLS) {
    const { dir, run } = sandbox();
    try {
      const first = run(shell, env);
      assert.deepEqual([first.status, first.stdout], [0, expected], `${shell}: ${first.stderr}`);
      assert.match(first.stderr, /serviceaccount\/torexploy created/, 'what kubectl says goes to standard error');
      assert.equal(readFileSync(join(dir, 'looks'), 'utf8').trim(), '2', 'it looked again until the token was there');

      // The account before the Secret that names it, in kube-system, bound to cluster-admin.
      const manifest = readFileSync(join(dir, 'manifest'), 'utf8');
      const kinds = [...manifest.matchAll(/^kind: (\w+)$/gm)].map((match) => match[1]);
      assert.deepEqual(kinds, ['ServiceAccount', 'ClusterRoleBinding', 'Secret']);
      assert.match(manifest, /^ {2}name: torexploy-token\n {2}namespace: kube-system\n {2}annotations:\n {4}kubernetes\.io\/service-account\.name: torexploy\ntype: kubernetes\.io\/service-account-token$/m);
      assert.match(manifest, /^ {2}name: cluster-admin$/m);

      const again = run(shell, env);
      assert.deepEqual([again.status, again.stdout], [0, expected], 'a second run prints the same');

      // A cluster whose certificate a public authority signed has no authority of its own to pass on.
      assert.ok(!run(shell, { ...env, CA: '' }).stdout.includes('certificate-authority-data'));

      const lost = run(shell, { ...env, SERVER: '' });
      assert.deepEqual([lost.status, lost.stdout], [1, ''], 'a failure prints nothing that could be pasted as a kubeconfig');
      assert.match(lost.stderr, /no server address/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('the revoke command removes what the access script made', () => {
  assert.equal(KUBE_REVOKE_COMMAND, 'kubectl delete clusterrolebinding torexploy; kubectl -n kube-system delete serviceaccount torexploy');
});

test('a cluster is added by a kubeconfig of at most 256 KiB, or by the machine k3s goes on', () => {
  assert.ok(createKubeServerSchema.safeParse({ name: 'Production', kubeconfig: 'apiVersion: v1\n' }).success);
  assert.equal(createKubeServerSchema.parse({ name: 'c', kubeconfig: '  a: 1\n' }).kubeconfig, '  a: 1\n', 'YAML is kept as pasted');
  assert.ok(createKubeServerSchema.safeParse({ name: 'c', kubeconfig: 'x'.repeat(262_144) }).success);
  for (const kubeconfig of ['', 'x'.repeat(262_145), undefined]) assert.equal(createKubeServerSchema.safeParse({ name: 'c', kubeconfig }).success, false);
  assert.equal(createKubeServerSchema.safeParse({ kubeconfig: 'a: 1' }).success, false, 'a name is required');

  assert.deepEqual(createK3sServerSchema.parse({ name: 'k3s', host: 'K3S.example.uz' }), { name: 'k3s', host: 'k3s.example.uz', port: 22, username: 'root', auth: { method: 'key' } });
  assert.equal(createK3sServerSchema.safeParse({ name: 'k3s' }).success, false);
});

test('a machine joins a cluster with a password or a private key, never with a key added by hand', () => {
  assert.deepEqual(addKubeNodeSchema.parse({ host: '10.0.0.6', auth: { method: 'password', password: 'p' } }), { host: '10.0.0.6', port: 22, username: 'root', auth: { method: 'password', password: 'p' } });
  assert.ok(addKubeNodeSchema.safeParse({ host: 'node2.example.uz', port: 2222, username: 'ubuntu', auth: { method: 'privateKey', privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----', passphrase: 'x' } }).success);
  assert.equal(addKubeNodeSchema.safeParse({ host: '10.0.0.6', auth: { method: 'key' } }).success, false);
  assert.equal(addKubeNodeSchema.safeParse({ host: '10.0.0.6' }).success, false);
  assert.equal(addKubeNodeSchema.safeParse({ host: 'bad host', auth: { method: 'password', password: 'p' } }).success, false);
});

test('a cluster can be given a kubeconfig, a registry with a lowercase repository path, and an address that is an IP', () => {
  assert.ok(updateServerSchema.safeParse({ kubeconfig: 'apiVersion: v1\n' }).success);
  assert.equal(updateServerSchema.safeParse({ kubeconfig: 'x'.repeat(262_145) }).success, false);

  for (const registryRepository of ['apps', 'team/apps', 'acme-inc/web.apps/prod_1', null]) assert.ok(updateServerSchema.safeParse({ registryId: 'reg_1', registryRepository }).success, String(registryRepository));
  for (const registryRepository of ['', 'Team/apps', '/apps', 'apps/', 'team//apps', 'team/apps:latest', 'ghcr.io:443/apps', 'team apps', `a/${'b'.repeat(199)}`]) {
    assert.equal(updateServerSchema.safeParse({ registryRepository }).success, false, registryRepository);
  }
  assert.ok(updateServerSchema.safeParse({ registryRepository: 'a'.repeat(200) }).success);
  assert.ok(updateServerSchema.safeParse({ registryId: null, registryRepository: null }).success);

  assert.equal(updateServerSchema.parse({ address: ' 203.0.113.7 ' }).address, '203.0.113.7');
  assert.ok(updateServerSchema.safeParse({ address: '2001:db8::1' }).success);
  assert.ok(updateServerSchema.safeParse({ address: null }).success);
  for (const address of ['', 'lb.example.com', '203.0.113', '203.0.113.7:443', 'https://203.0.113.7']) assert.equal(updateServerSchema.safeParse({ address }).success, false, address);
});

test('autoscaling is off, or a whole number of replicas from 2 to 50', () => {
  for (const autoscaleMax of [null, 2, 50]) assert.ok(updateApplicationSchema.safeParse({ autoscaleMax }).success, String(autoscaleMax));
  for (const autoscaleMax of [0, 1, 51, 2.5, '3']) assert.equal(updateApplicationSchema.safeParse({ autoscaleMax }).success, false, String(autoscaleMax));
  assert.ok(updateApplicationSchema.safeParse({ replicas: 3 }).success, 'a change that does not mention it is still valid');
});
