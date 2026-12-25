import { useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { Cloud, Plus, Server as ServerIcon } from 'lucide-react';
import { createKubeServerSchema, createServerSchema, KUBE_ACCESS_SCRIPT, KUBE_REVOKE_COMMAND, type ServerDto } from '@ploy/shared';
import { CopyButton } from '../../components/Copy.tsx';
import { Fold, Frame } from '../../components/Frame.tsx';
import { Dialog } from '../../components/Dialog.tsx';
import { usePageMeta } from '../../components/PageMeta.tsx';
import { Reason } from '../../components/Reason.tsx';
import { Rich } from '../../components/Rich.tsx';
import { Status } from '../../components/Status.tsx';
import { Badge, Button, Callout, Field, Input, Segmented, SkeletonRows, Textarea } from '../../components/ui.tsx';
import { useI18n } from '../../i18n/index.tsx';
import { api, ApiError } from '../../lib/api.ts';
import { errorText, fieldErrors } from '../../lib/errors.ts';
import { useAction } from '../../lib/mutate.ts';
import { keys, useServers } from '../../lib/queries.ts';
import { validate } from '../../lib/validate.ts';
import { nodeTotals, Notes } from './Kube.tsx';
import { authPayload, emptyAuth, ServerAuthFields, type AuthForm } from './ServerAuthFields.tsx';

export function ServersPage() {
  const { m, t, plural, formatBytes } = useI18n();
  usePageMeta([{ label: m.servers.title }]);
  const navigate = useNavigate();
  // A cluster that was removed here but could not be cleaned: said once, where the user lands.
  const uncleaned = (useLocation().state as { uncleaned?: string } | null)?.uncleaned;
  const servers = useServers();
  const [adding, setAdding] = useState(false);
  const [kind, setKind] = useState<'docker' | 'kubernetes'>('docker');
  const [mode, setMode] = useState<'kubeconfig' | 'k3s'>('kubeconfig');
  const [kubeconfig, setKubeconfig] = useState('');
  const [cloud, setCloud] = useState(false);
  const pasted = kind === 'kubernetes' && mode === 'kubeconfig';
  const [form, setForm] = useState({ name: '', host: '', port: '22', username: 'root' });
  const [auth, setAuth] = useState<AuthForm>(emptyAuth('password'));
  const [errors, setErrors] = useState<Record<string, string>>({});
  /** A failure past validation (unreachable host, host key changed…), shown in the dialog. */
  const [failure, setFailure] = useState<{ reason: string | null; message: string } | null>(null);
  const create = useAction(({ path, body }: { path: string; body: object }) => api.post<ServerDto>(path, body), {
    invalidate: [keys.servers],
    inlineErrors: true,
    onSuccess: (server) => {
      setAdding(false);
      void navigate(`/servers/${server.id}`);
    },
  });
  const open = (): void => {
    setErrors({});
    setFailure(null);
    setAuth(emptyAuth('password'));
    setKubeconfig('');
    setAdding(true);
  };

  return (
    <div className="page">
      <Frame
        icon={<ServerIcon />}
        title={m.servers.title}
        description={m.servers.subtitle}
        actions={
          <Button variant="primary" icon={<Plus />} onClick={open}>
            {m.servers.add}
          </Button>
        }
      >
      {uncleaned !== undefined && (
        <Callout tone="work">
          <Rich text={t(m.kube.server.uncleaned, { name: uncleaned })} />
        </Callout>
      )}
      {servers.isPending ? (
        <SkeletonRows rows={2} />
      ) : (
        <div className="list">
          {servers.data!.map((server) => {
            // A cluster is its machines; until it has answered once, it is where it was added from.
            const nodes = server.kubernetes?.nodes ?? [];
            const totals = nodeTotals(nodes);
            return (
            <Link key={server.id} className="list__row" to={`/servers/${server.id}`}>
              <ServerIcon width={20} height={20} className="faint" aria-hidden="true" />
              <div className="grow">
                <div className="row">
                  <span className="list__title truncate">{server.name}</span>
                  {server.kind === 'local' && <Badge tone="info">{m.servers.local}</Badge>}
                  {server.kind === 'kubernetes' && <Badge tone="info">{m.kube.name}</Badge>}
                </div>
                <div className="list__meta">
                  <span>
                    {nodes.length > 0
                      ? t(m.kube.nodesReady, { ready: totals.ready, total: nodes.length })
                      : server.kind === 'local'
                        ? (server.publicIp ?? m.servers.localHint)
                        : server.host === null
                          ? m.kube.server.pasted
                          : `${server.username}@${server.host}`}
                  </span>
                  {server.docker !== null && (
                    <span className="tabular">
                      {plural(m.units.cores, server.docker.cpus)}, {formatBytes(server.docker.memoryBytes, 0)}
                    </span>
                  )}
                  {nodes.length > 0 && (
                    <span className="tabular">
                      {plural(m.units.cores, totals.cpus)}, {formatBytes(totals.memoryBytes, 0)}
                    </span>
                  )}
                  <span>
                    {plural(m.projects.apps, server.applicationCount)}
                    {server.kubernetes === null && `, ${plural(m.projects.services, server.serviceCount)}`}
                  </span>
                </div>
              </div>
              <Status kind="server" status={server.status} />
            </Link>
            );
          })}
        </div>
      )}
      </Frame>
      <Dialog
        open={adding}
        onClose={() => setAdding(false)}
        title={m.servers.add}
        onSubmit={() => {
          const name = form.name.trim();
          const ssh = { name, host: form.host.trim(), port: Number(form.port), username: form.username.trim(), auth: authPayload(auth) };
          // A machine for k3s is described exactly as a Docker server is.
          const result = pasted ? validate(m, createKubeServerSchema, { name, kubeconfig }) : validate(m, createServerSchema, ssh);
          setFailure(null);
          if (result.errors !== null) {
            setErrors(result.errors);
            return;
          }
          setErrors({});
          create.mutate(pasted ? { path: '/api/servers/kubernetes', body: { name, kubeconfig } } : { path: kind === 'kubernetes' ? '/api/servers/k3s' : '/api/servers', body: ssh }, {
            onError: (error) => {
              setErrors(fieldErrors(m, error));
              if (error instanceof ApiError && error.code === 'validation_failed' && error.issues.length > 0) return;
              setFailure({ reason: error instanceof ApiError && typeof error.params.reason === 'string' ? error.params.reason : null, message: errorText(m, error) });
            },
          });
        }}
        footer={
          <>
            <Button onClick={() => setAdding(false)}>{m.common.cancel}</Button>
            <Button type="submit" variant="primary" busy={create.isPending}>
              {!pasted && auth.method === 'key' ? m.common.continue : m.servers.add}
            </Button>
          </>
        }
      >
        <div className="stack">
          {failure !== null && (
            <Callout tone="bad">
              <Reason kind="server" code={failure.reason} message={failure.message} />
            </Callout>
          )}
          <div className="field">
            <span className="field__label">{m.kube.add.kind}</span>
            <Segmented
              label={m.kube.add.kind}
              value={kind}
              onChange={setKind}
              options={[
                { value: 'docker', label: m.kube.add.docker },
                { value: 'kubernetes', label: m.kube.name },
              ]}
            />
          </div>
          {kind === 'kubernetes' && (
            <>
              <Notes items={m.kube.add.notes} />
              <div className="field">
                <span className="field__label">{m.kube.add.mode}</span>
                <Segmented
                  label={m.kube.add.mode}
                  value={mode}
                  onChange={setMode}
                  options={[
                    { value: 'kubeconfig', label: m.kube.add.kubeconfig },
                    { value: 'k3s', label: m.kube.add.k3s },
                  ]}
                />
                {mode === 'k3s' && <p className="field__hint">{m.kube.add.k3sHint}</p>}
              </div>
            </>
          )}
          <Field label={m.servers.name} error={errors.name}>
            <Input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} placeholder="hetzner-1" autoFocus />
          </Field>
          {pasted ? (
            <>
              <Field
                label={m.kube.add.kubeconfigLabel}
                error={errors.kubeconfig}
                hint={
                  <>
                    {m.kube.add.kubeconfigHint} <code>kubectl config view --minify --flatten --raw</code>
                  </>
                }
              >
                <Textarea mono rows={8} value={kubeconfig} onChange={(event) => setKubeconfig(event.target.value)} placeholder={'apiVersion: v1\nkind: Config\n…'} spellCheck={false} autoComplete="off" style={{ fontSize: 'var(--text-sm)' }} />
              </Field>
              <Fold icon={<Cloud />} title={m.kube.add.cloudTitle} hint={m.kube.add.cloudHint} open={cloud} onToggle={setCloud}>
                <div className="stack">
                  <p className="muted">
                    <Rich text={m.kube.add.cloudText} />
                  </p>
                  <div className="codeblock" style={{ maxHeight: 240, overflow: 'auto' }}>
                    {KUBE_ACCESS_SCRIPT}
                    <CopyButton value={KUBE_ACCESS_SCRIPT} />
                  </div>
                  <p className="muted">{m.kube.add.cloudRevoke}</p>
                  <div className="codeblock">
                    {KUBE_REVOKE_COMMAND}
                    <CopyButton value={KUBE_REVOKE_COMMAND} />
                  </div>
                </div>
              </Fold>
            </>
          ) : (
            <>
              <div className="form-grid" style={{ gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 1fr)' }}>
                <Field label={m.servers.host} error={errors.host}>
                  <Input mono value={form.host} onChange={(event) => setForm({ ...form, host: event.target.value })} placeholder="203.0.113.10" spellCheck={false} />
                </Field>
                <Field label={m.servers.port} error={errors.port}>
                  <Input value={form.port} onChange={(event) => setForm({ ...form, port: event.target.value.replace(/\D/g, '') })} inputMode="numeric" />
                </Field>
              </div>
              <Field label={m.servers.username} hint={kind === 'kubernetes' ? m.kube.add.usernameHint : m.servers.usernameHint} error={errors.username}>
                <Input mono value={form.username} onChange={(event) => setForm({ ...form, username: event.target.value })} spellCheck={false} />
              </Field>
              <ServerAuthFields form={auth} onChange={setAuth} errors={errors} editing={false} />
            </>
          )}
        </div>
      </Dialog>
    </div>
  );
}
