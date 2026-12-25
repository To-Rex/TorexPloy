/**
 * TorexAi's tools (and through them MCP's) on a Kubernetes cluster: commands
 * and logs go to the application's pods, and what needs Docker or a machine
 * the cluster does not have is refused before anyone is asked to approve it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { kubePanel } from '../http/kube-apps.fixture.ts';
import { projectNamespace } from '../kube/names.ts';
import { AppError } from '../lib/errors.ts';
import { dockerHostShell } from './host.ts';
import { findTool, type ToolEnv } from './tools.ts';

type Panel = Awaited<ReturnType<typeof kubePanel>>;

/** The tools as the team's owner, who is also the instance administrator, would use them. */
function toolsOf(h: Panel) {
  const env = {
    ctx: h.ctx,
    actor: { userId: h.user.id, teamId: h.team.id, sessionId: null, ip: '127.0.0.1', origin: '', chatId: 'chat' },
    chat: { id: 'chat', kind: 'ai', title: '' },
    api: { auth: () => ({ role: 'owner', user: h.user }) },
    host: dockerHostShell(h.ctx),
  } as unknown as ToolEnv;
  const never = new AbortController().signal;
  return async (name: string, input: Record<string, unknown>): Promise<string> => (await (await findTool(name)!.plan(input, env)).run(never)).output;
}

const kubernetes = (error: unknown): boolean => {
  assert.ok(error instanceof AppError, `an AppError, not ${String(error)}`);
  assert.deepEqual([error.code, error.params?.reason], ['bad_request', 'kubernetes']);
  return true;
};

test('exec and logs reach the pods of a cluster application; the map names the cluster for what it is', async () => {
  const h = await kubePanel();
  try {
    const tool = toolsOf(h);
    const app = h.application('API');
    const [pod] = h.deploy(app) as [string];
    h.fake.exec = (session) => ({ stdout: `ran ${session.command.at(-1)}\n`, code: 4 });
    h.fake.log(projectNamespace(app.projectId), pod, 'listening on 8080');

    assert.equal(await tool('exec', { target: `app:${app.id}`, command: 'ls /srv' }), 'exit code 4\nran ls /srv');
    assert.deepEqual([h.fake.execs[0]!.pod, h.fake.execs[0]!.command, h.fake.execs[0]!.tty], [pod, ['sh', '-c', 'ls /srv'], false]);
    assert.match(await tool('logs', { target: `app:${app.id}` }), /^\S+Z listening on 8080$/);
    assert.match(await tool('platform_map', {}), new RegExp(`${h.cluster.id} "Cluster" kubernetes ready`));

    const idle = h.application('Idle');
    await assert.rejects(tool('logs', { target: `app:${idle.id}` }), /Idle has no running containers/);
    await assert.rejects(tool('exec', { target: `app:${idle.id}`, command: 'true' }), /Could not run the command in Idle: Idle has no running containers/);
    assert.deepEqual(h.errors, []);
  } finally {
    await h.close();
  }
});

test('the file tools in a pod and the host of a cluster added by its kubeconfig are refused with the reason kubernetes', async () => {
  const h = await kubePanel();
  try {
    const tool = toolsOf(h);
    const app = h.application('API');
    h.deploy(app);
    await assert.rejects(tool('file_read', { where: `app:${app.id}`, path: '/etc/hosts' }), kubernetes);
    await assert.rejects(tool('file_write', { where: `app:${app.id}`, path: '/tmp/x', content: 'x' }), kubernetes);
    await assert.rejects(tool('shell', { server: h.cluster.id, command: 'uptime' }), kubernetes);
    await assert.rejects(tool('file_list', { where: `server:${h.cluster.id}` }), kubernetes);
    // Underneath the tools too: whatever asks for a command on that host is told the same.
    await assert.rejects(dockerHostShell(h.ctx)(h.cluster.id, 'uptime', { timeoutMs: 1_000 }), kubernetes);
    assert.equal(h.fake.execs.length, 0);
  } finally {
    await h.close();
  }
});
