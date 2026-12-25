/**
 * The terminal gateway for an application on a Kubernetes cluster: a real
 * WebSocket client, and the fake API server playing the exec in the pod.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { WebSocket } from 'ws';
import { kubePanel, until } from '../http/kube-apps.fixture.ts';
import { TerminalGateway } from './gateway.ts';

async function harness() {
  const h = await kubePanel();
  const http = createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  const gateway = new TerminalGateway(h.ctx);
  gateway.attach(http);
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const { port } = http.address() as { port: number };
  const headers = { origin: `http://127.0.0.1:${port}`, cookie: `ploy_session=${h.ctx.stores.sessions.create(h.user.id, null, null).token}` };
  return {
    ...h,
    open: (appId: string, query = ''): WebSocket => new WebSocket(`ws://127.0.0.1:${port}/api/applications/${appId}/terminal${query}`, { headers }),
    close: async () => {
      gateway.close();
      await new Promise<void>((resolve) => http.close(() => resolve()));
      await h.close();
    },
  };
}

test('a terminal in a pod: keystrokes reach the shell, the size follows the window, and the exit code comes back', async () => {
  const h = await harness();
  try {
    const app = h.application('API');
    const pods = h.deploy(app, 2);
    // A shell that answers in capitals and leaves with code 3 when told to.
    h.fake.exec = (session) => {
      session.stdout('$ ');
      session.onInput = (data) => {
        const text = data.toString('utf8');
        if (text.includes('exit')) session.exit(3);
        else session.stdout(text.toUpperCase());
      };
    };

    const ws = h.open(app.id, '?replica=1&shell=sh&cols=100&rows=30');
    const control: { type: string; container?: string; code?: number | null }[] = [];
    let output = '';
    ws.on('message', (data: Buffer, isBinary: boolean) => {
      if (isBinary) output += data.toString('utf8');
      else control.push(JSON.parse(data.toString('utf8')));
    });
    const closed = new Promise<number>((resolve) => ws.on('close', resolve));

    await until(() => control.length === 1 && output === '$ ', 'the shell is ready and prompts');
    assert.deepEqual(control[0], { type: 'ready', container: pods[1] });
    const session = h.fake.execs[0]!;
    assert.deepEqual([session.pod, session.container, session.tty, session.stdin], [pods[1], 'app', true, true]);
    assert.deepEqual(session.command, ['sh', '-c', 'export TERM=xterm-256color COLORTERM=truecolor; exec "$@"', 'sh', 'sh'], 'the terminal type travels in the command: an exec takes no environment');
    assert.deepEqual(session.resizes, [{ cols: 100, rows: 30 }]);

    ws.send(Buffer.from('ls\n'), { binary: true });
    await until(() => output === '$ LS\n', 'what was typed reaches the shell and its answer comes back');
    ws.send(JSON.stringify({ type: 'resize', cols: 140, rows: 50 }));
    await until(() => session.resizes.length === 2, 'the resize reaches the pod');
    assert.deepEqual(session.resizes[1], { cols: 140, rows: 50 });

    ws.send(Buffer.from('exit\n'), { binary: true });
    assert.equal(await closed, 1000);
    assert.deepEqual(control[1], { type: 'exit', code: 3 });
    assert.deepEqual(h.ctx.stores.db.all("SELECT metadata FROM audit_log WHERE action = 'terminal.opened'").map((row) => JSON.parse(String(row.metadata))), [{ container: pods[1], shell: 'sh' }]);
    assert.deepEqual(h.errors, []);
  } finally {
    await h.close();
  }
});

test('a terminal on a cluster is refused while the application has no pod, and says so when the pod is gone before the shell starts', async () => {
  const h = await harness();
  try {
    const app = h.application('API');
    const status = await new Promise<number>((resolve) => {
      const ws = h.open(app.id);
      ws.on('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0);
        res.resume();
      });
      ws.on('error', () => undefined);
    });
    assert.equal(status, 404);

    h.deploy(app);
    h.fake.failNext(/\/exec$/, 404);
    const ws = h.open(app.id);
    const control: { type: string; code?: string }[] = [];
    ws.on('message', (data: Buffer) => control.push(JSON.parse(data.toString('utf8'))));
    assert.equal(await new Promise<number>((resolve) => ws.on('close', resolve)), 1011);
    assert.deepEqual(control.map((message) => [message.type, message.code]), [['error', 'not_running']]);
    assert.equal(h.fake.execs.length, 0);
  } finally {
    await h.close();
  }
});
