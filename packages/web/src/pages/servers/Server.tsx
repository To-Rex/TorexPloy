import { useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { Brush, Download, Pencil, RefreshCw, Server as ServerIcon, Trash2 } from 'lucide-react';
import { updateServerSchema, type ServerDto, type UpdateServerInput } from '@ploy/shared';
import { CopyButton } from '../../components/Copy.tsx';
import { useConfirm, Dialog } from '../../components/Dialog.tsx';
import { Card } from '../../components/Frame.tsx';
import { usePageMeta } from '../../components/PageMeta.tsx';
import { Status } from '../../components/Status.tsx';
import { RelativeTime } from '../../components/Time.tsx';
import { Badge, Button, Callout, Field, Input, Select, Skeleton, Switch, Textarea } from '../../components/ui.tsx';
import { useI18n } from '../../i18n/index.tsx';
import { api, ApiError } from '../../lib/api.ts';
import { errorText, fieldErrors } from '../../lib/errors.ts';
import { useAction } from '../../lib/mutate.ts';
import { keys, useBootstrap, useRole, useServer, useServerDocker, useServers } from '../../lib/queries.ts';
import { ServerContainers } from './ServerContainers.tsx';
import { validate } from '../../lib/validate.ts';
import { NotFound } from '../../app/RouteError.tsx';
import { HostCharts } from './HostCharts.tsx';
import { goArch, K3S_UNINSTALL, KubeCallouts, KubeNodesCard, KubeRegistryCard, nodeTotals } from './Kube.tsx';
import { Reason } from '../../components/Reason.tsx';
import { authPayload, emptyAuth, ServerAuthFields, type AuthForm } from './ServerAuthFields.tsx';

export function ServerPage() {
  const { serverId = '' } = useParams();
  const { m, t, plural, formatBytes } = useI18n();
  const confirm = useConfirm();
  const navigate = useNavigate();
  const server = useServer(serverId);
  const data = server.data;
  const cluster = data?.kubernetes ?? null;
  // A cluster has no Docker to ask.
  const docker = useServerDocker(serverId, data?.status === 'ready' && cluster === null);
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState({ name: '', host: '', port: '', username: '', kubeconfig: '', address: '' });
  const [auth, setAuth] = useState<AuthForm>(emptyAuth('keep'));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<{ reason: string | null; message: string } | null>(null);
  const [installOutput, setInstallOutput] = useState<string | null>(null);
  const bootstrap = useBootstrap();
  const role = useRole();
  usePageMeta([{ label: m.servers.title, to: '/servers' }, { label: data?.name ?? '…' }]);

  const invalidate = [keys.server(serverId), keys.servers];
  const verify = useAction(() => api.post<{ status: string }>(`/api/servers/${serverId}/verify`), {
    invalidate,
    success: (result) => (result.status === 'ready' ? m.servers.verified : null),
  });
  // A machine gets what its row is for: k3s for a cluster, Docker otherwise.
  const install = useAction(() => api.post<{ ok: boolean; output: string }>(`/api/servers/${serverId}/install-${cluster === null ? 'docker' : 'k3s'}`), {
    invalidate,
    onSuccess: (result) => setInstallOutput(result.output),
    success: (result) => (result.ok ? (cluster === null ? m.servers.dockerInstalled : m.kube.server.k3sInstalled) : null),
  });
  const takeOver = useAction(() => api.post<ServerDto>(`/api/servers/${serverId}/take-over`), { invalidate, success: (result) => (result.status === 'ready' ? m.servers.verified : null) });
  const cleanup = useAction(() => api.post<{ reclaimedBytes: number }>(`/api/servers/${serverId}/cleanup`), {
    invalidate: [keys.serverPart(serverId, 'docker')],
    success: (result) => t(m.servers.cleanupDone, { size: formatBytes(result.reclaimedBytes) }),
  });
  const update = useAction((input: UpdateServerInput) => api.patch(`/api/servers/${serverId}`, input), { invalidate, inlineErrors: true, onSuccess: () => setEditing(false) });
  const servers = useServers();
  const buildOn = useAction((buildServerId: string | null) => api.patch(`/api/servers/${serverId}`, { buildServerId } satisfies UpdateServerInput), { invalidate, success: m.servers.buildOnSaved });
  const standby = useAction((input: Pick<UpdateServerInput, 'standbyServerId' | 'standbyData'>) => api.patch(`/api/servers/${serverId}`, input), { invalidate, success: m.servers.standbySaved });
  const remove = useAction(() => api.delete<{ cleaned?: boolean }>(`/api/servers/${serverId}`), {
    success: m.servers.deleted,
    invalidate: [keys.servers],
    // A cluster that did not answer keeps what the panel made in it: said on the list, where it stays longer than a toast.
    onSuccess: (result) => void navigate('/servers', result.cleaned === false ? { state: { uncleaned: data?.name } } : undefined),
  });

  if (server.isError) return <NotFound />;
  if (data === undefined) return <div className="page"><Skeleton height={300} /></div>;

  const authorizeCommand = data.publicKey === null ? null : `mkdir -p ~/.ssh && echo "${data.publicKey}" >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys`;
  const needsDocker = data.statusReason === 'docker_missing';
  const needsK3s = data.statusReason === 'k3s_missing';
  /** Reached over SSH: a Docker server, or the machine the panel put k3s on. */
  const machine = data.kind === 'ssh' || cluster?.install === 'k3s';
  // The manual step only matters while the key is not on the server yet: never verified, or SSH refused the key.
  const needsKey = machine && authorizeCommand !== null && (data.status === 'pending' || data.statusReason === 'ssh_auth');

  const canManage = data.kind === 'local' ? bootstrap.data?.user?.isInstanceAdmin === true : role === 'admin' || role === 'owner';
  const canSeeContainers = data.status === 'ready' && canManage && cluster === null;
  // A cluster builds nothing and stands by for nothing: only Docker servers are offered.
  const others = (servers.data ?? []).filter((item) => item.id !== serverId && item.kind !== 'kubernetes');
  // Only servers whose images would start here: the same type of processor, or one not known yet. For a cluster, one of its machines must have it; the panel's own server is the empty choice.
  const builders = others.filter(
    (item) =>
      item.id === data.buildServerId ||
      (cluster === null ? item.docker === null || data.docker === null || item.docker.arch === data.docker.arch : item.kind === 'ssh' && item.docker !== null && cluster.nodes.some((node) => node.arch === goArch(item.docker!.arch))),
  );
  const totals = nodeTotals(cluster?.nodes ?? []);
  const deleteText =
    cluster === null ? (
      m.servers.deleteText
    ) : cluster.install === 'k3s' ? (
      <>
        {m.kube.server.deleteText} {m.kube.server.deleteK3s} <code>{K3S_UNINSTALL}</code>
      </>
    ) : (
      m.kube.server.deleteText
    );

  return (
    <div className="page">
      <section className="frame">
        <div className="frame__sheet resource">
          <header className="resource__head">
            <span className="resource__icon">
              <ServerIcon />
            </span>
            <div className="grow" style={{ minWidth: 0 }}>
              <div className="resource__title">
                <h1>{data.name}</h1>
                <Status kind="server" status={data.status} />
                {data.kind === 'local' && <Badge tone="info">{m.servers.local}</Badge>}
                {cluster !== null && <Badge tone="info">{m.kube.name}</Badge>}
              </div>
              <div className="resource__meta">
                {machine && <code>{`${data.username}@${data.host}:${data.port}`}</code>}
                {data.publicIp !== null && <span>{m.servers.publicIp}: {data.publicIp}</span>}
                {data.lastSeenAt !== null && (
                  <span>
                    {t(m.servers.lastSeen, { time: '' })}
                    <RelativeTime value={data.lastSeenAt} />
                  </span>
                )}
              </div>
            </div>
            <div className="resource__actions">
              <Button icon={<RefreshCw />} busy={verify.isPending} onClick={() => verify.mutate()}>
                {data.status === 'ready' ? m.servers.reconnect : m.servers.verify}
              </Button>
              {data.kind !== 'local' && (
                <Button
                  iconOnly
                  icon={<Pencil />}
                  onClick={() => {
                    setForm({ name: data.name, host: data.host ?? '', port: String(data.port ?? 22), username: data.username ?? 'root', kubeconfig: '', address: cluster?.manualAddress ?? '' });
                    setAuth(emptyAuth('keep'));
                    setErrors({});
                    setFailure(null);
                    setEditing(true);
                  }}
                >
                  {m.servers.edit}
                </Button>
              )}
            </div>
          </header>

          <div className="resource__body" style={{ paddingTop: 4 }}>
            {data.status !== 'ready' && (data.statusMessage !== null || data.statusReason !== null) && (
              <Callout
                tone={data.status === 'connecting' ? 'work' : 'bad'}
                action={
                  needsDocker || needsK3s ? (
                    <Button size="sm" icon={<Download />} busy={install.isPending} onClick={() => install.mutate()}>
                      {needsK3s ? m.kube.server.installK3s : m.servers.installDocker}
                    </Button>
                  ) : data.statusReason === 'kube_other_panel' ? (
                    <Button
                      size="sm"
                      busy={takeOver.isPending}
                      onClick={async () => {
                        const result = await confirm({ title: m.kube.server.takeOver, text: m.kube.server.takeOverText, confirmLabel: m.kube.server.takeOver, danger: true });
                        if (result.confirmed) takeOver.mutate();
                      }}
                    >
                      {m.kube.server.takeOver}
                    </Button>
                  ) : undefined
                }
              >
                <Reason kind="server" code={data.statusReason} message={data.statusMessage} />
              </Callout>
            )}
            {/* A cluster says what it is waiting for itself (k3s being installed, the proxy starting): the general line only when it says nothing. */}
            {data.status === 'connecting' && (cluster === null || data.statusReason === null) && <Callout tone="work">{cluster === null ? m.servers.connecting : m.kube.server.connecting}</Callout>}
            {install.isPending && <Callout tone="work">{cluster === null ? m.servers.installingDocker : m.kube.server.installingK3s}</Callout>}
            {installOutput !== null && <div className="codeblock" style={{ maxHeight: 240, overflow: 'auto' }}>{installOutput}</div>}

            {needsKey && (
              <Card
                title={m.servers.keyTitle}
                description={m.servers.keyText}
                footer={
                  <Button variant="primary" icon={<RefreshCw />} busy={verify.isPending} onClick={() => verify.mutate()}>
                    {m.servers.verify}
                  </Button>
                }
              >
                <div className="codeblock">
                  {authorizeCommand}
                  <CopyButton value={authorizeCommand} />
                </div>
              </Card>
            )}

            {cluster !== null && cluster.version !== null && (
              <div className="stat-grid">
                <div className="stat">
                  <div className="stat__label">{m.kube.name}</div>
                  <div className="stat__value" style={{ fontSize: 'var(--text-lg)' }}>{cluster.version}</div>
                  <div className="stat__foot">{cluster.install === 'k3s' ? m.kube.server.k3s : m.kube.server.pasted}</div>
                </div>
                <div className="stat">
                  <div className="stat__label">{m.kube.server.nodes}</div>
                  <div className="stat__value" style={{ fontSize: 'var(--text-lg)' }}>{t(m.kube.nodesReady, { ready: totals.ready, total: cluster.nodes.length })}</div>
                  <div className="stat__foot">{[...new Set(cluster.nodes.map((node) => node.arch))].join(', ')}</div>
                </div>
                <div className="stat">
                  <div className="stat__label">{m.servers.proxy}</div>
                  <div className="stat__value" style={{ fontSize: 'var(--text-lg)' }}>{data.proxy?.running ? t(m.servers.proxyRunning, { version: data.proxy.version ?? '' }) : m.servers.proxyDown}</div>
                  <div className="stat__foot">{data.publicIp ?? cluster.address ?? ''}</div>
                </div>
                <div className="stat">
                  <div className="stat__label">{m.servers.resources}</div>
                  <div className="stat__value" style={{ fontSize: 'var(--text-lg)' }}>{`${plural(m.units.cores, totals.cpus)}, ${formatBytes(totals.memoryBytes, 0)}`}</div>
                  <div className="stat__foot">{plural(m.projects.apps, data.applicationCount)}</div>
                </div>
              </div>
            )}
            {cluster !== null && <KubeCallouts server={data} cluster={cluster} />}

            {data.status !== 'pending' && cluster === null && (
              <div className="stat-grid">
                <div className="stat">
                  <div className="stat__label">{m.servers.docker}</div>
                  <div className="stat__value" style={{ fontSize: 'var(--text-lg)' }}>{data.docker?.version ?? '—'}</div>
                  <div className="stat__foot">{data.docker === null ? '' : `${data.docker.os}, ${data.docker.arch}`}</div>
                </div>
                <div className="stat">
                  <div className="stat__label">{m.servers.proxy}</div>
                  <div className="stat__value" style={{ fontSize: 'var(--text-lg)' }}>{data.proxy?.running ? t(m.servers.proxyRunning, { version: data.proxy.version ?? '' }) : m.servers.proxyDown}</div>
                </div>
                <div className="stat">
                  <div className="stat__label">{m.servers.resources}</div>
                  <div className="stat__value" style={{ fontSize: 'var(--text-lg)' }}>{data.docker === null ? '—' : `${plural(m.units.cores, data.docker.cpus)}, ${formatBytes(data.docker.memoryBytes, 0)}`}</div>
                </div>
                <div className="stat">
                  <div className="stat__label">{m.servers.applications}</div>
                  <div className="stat__value" style={{ fontSize: 'var(--text-lg)' }}>
                    {data.applicationCount} / {data.serviceCount}
                  </div>
                  <div className="stat__foot">
                    {m.servers.applications} / {m.servers.services}
                  </div>
                </div>
              </div>
            )}

            {data.hostKeyFingerprint !== null && (
              <p className="field__hint">
                {m.servers.fingerprint}: <code>{data.hostKeyFingerprint}</code>
              </p>
            )}

            {cluster !== null && cluster.version !== null && <KubeNodesCard server={data} cluster={cluster} canManage={canManage} />}

            {/* A cluster added by its kubeconfig has no machine to read: without the metrics API there is nothing to draw. */}
            {data.status !== 'pending' && (cluster === null || cluster.install === 'k3s' || cluster.metrics) && (
              <Card title={m.monitoring.serverTitle} description={m.monitoring.serverHint}>
                <HostCharts serverId={serverId} cluster={cluster !== null} />
              </Card>
            )}

            {cluster !== null && canManage && <KubeRegistryCard server={data} cluster={cluster} />}

            {canManage && (cluster !== null || builders.length > 0) && (
              <Card title={m.servers.buildOn} description={cluster === null ? m.servers.buildOnHint : m.kube.server.buildHint}>
                <div className="stack">
                  {cluster?.builds === 'arch_mismatch' && <Callout tone="work">{m.reasons.kube.kube_arch_mismatch}</Callout>}
                  <Select aria-label={m.servers.buildOn} value={data.buildServerId ?? ''} disabled={buildOn.isPending} onChange={(event) => buildOn.mutate(event.target.value === '' ? null : event.target.value)}>
                    <option value="">{cluster === null ? m.servers.buildHere : m.kube.server.buildOnPanel}</option>
                    {builders.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name}
                        {item.docker !== null && ` (${item.docker.cpus} CPU, ${formatBytes(item.docker.memoryBytes)})`}
                      </option>
                    ))}
                  </Select>
                </div>
              </Card>
            )}

            {canManage && cluster === null && others.length > 0 && (
              <Card title={m.servers.standby} description={data.kind === 'local' ? `${m.servers.standbyHint} ${m.servers.standbyPanelHint}` : m.servers.standbyHint}>
                <div className="stack">
                  <Select aria-label={m.servers.standby} value={data.standbyServerId ?? ''} disabled={standby.isPending} onChange={(event) => standby.mutate({ standbyServerId: event.target.value === '' ? null : event.target.value })}>
                    <option value="">{m.servers.standbyNone}</option>
                    {others.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name}
                      </option>
                    ))}
                  </Select>
                  {data.standbyServerId !== null && <Switch checked={data.standbyData} disabled={standby.isPending} onChange={(standbyData) => standby.mutate({ standbyData })} label={m.servers.standbyData} hint={m.servers.standbyDataHint} />}
                  {data.panelStandby !== null && (
                    <>
                      <p className="field__hint">{data.panelStandby.at === null ? m.servers.standbyPanelNever : <>{m.servers.standbyPanelLast} <RelativeTime value={data.panelStandby.at} /></>}</p>
                      {data.panelStandby.error !== null && <Callout tone="bad">{data.panelStandby.error}</Callout>}
                    </>
                  )}
                </div>
              </Card>
            )}

            {data.status === 'ready' && cluster === null && (
              <Card
                title={m.servers.diskUsage}
                description={m.servers.cleanupHint}
                actions={
                  <Button icon={<Brush />} busy={cleanup.isPending} onClick={() => cleanup.mutate()}>
                    {m.servers.cleanup}
                  </Button>
                }
              >
                {docker.data === undefined ? (
                  <Skeleton height={80} />
                ) : (
                  <div className="stat-grid">
                    {[
                      { label: m.servers.images, bytes: docker.data.images.bytes, extra: docker.data.images.reclaimableBytes },
                      { label: m.servers.containers, bytes: docker.data.containers.bytes, extra: 0 },
                      { label: m.servers.volumes, bytes: docker.data.volumes.bytes, extra: 0 },
                      { label: m.servers.buildCache, bytes: docker.data.buildCache.bytes, extra: docker.data.buildCache.reclaimableBytes },
                    ].map((item) => (
                      <div className="stat" key={item.label}>
                        <div className="stat__label">{item.label}</div>
                        <div className="stat__value" style={{ fontSize: 'var(--text-lg)' }}>{formatBytes(item.bytes)}</div>
                        <div className="stat__foot">{item.extra > 0 ? t(m.servers.reclaimable, { size: formatBytes(item.extra) }) : ''}</div>
                      </div>
                    ))}
                  </div>
                )}
              </Card>
            )}

            {canSeeContainers && (
              <Card title={m.containers.title} description={m.containers.subtitle}>
                <ServerContainers serverId={serverId} />
              </Card>
            )}

            {data.kind !== 'local' && (
              <Card
                tone="bad"
                title={cluster === null ? m.servers.delete : m.kube.server.delete}
                description={deleteText}
                actions={
                  <Button
                    variant="danger"
                    icon={<Trash2 />}
                    onClick={async () => {
                      const result = await confirm({ title: cluster === null ? m.servers.delete : m.kube.server.delete, text: deleteText, confirmLabel: m.common.remove, danger: true, typeToConfirm: data.name });
                      if (result.confirmed) remove.mutate();
                    }}
                  >
                    {cluster === null ? m.servers.delete : m.kube.server.delete}
                  </Button>
                }
              />
            )}
          </div>
        </div>
      </section>

      <Dialog
        open={editing}
        onClose={() => setEditing(false)}
        title={m.servers.edit}
        onSubmit={() => {
          const credentials = authPayload(auth);
          const address = form.address.trim();
          const payload: UpdateServerInput = {
            name: form.name.trim(),
            ...(machine ? { host: form.host.trim(), port: Number(form.port), username: form.username.trim(), ...(credentials === undefined ? {} : { auth: credentials }) } : form.kubeconfig.trim() === '' ? {} : { kubeconfig: form.kubeconfig }),
            // Sent only when it changed: a new address makes the panel read the cluster again.
            ...(cluster !== null && address !== (cluster.manualAddress ?? '') ? { address: address === '' ? null : address } : {}),
          };
          const result = validate(m, updateServerSchema, payload);
          setFailure(null);
          if (result.errors !== null) {
            setErrors(result.errors);
            return;
          }
          setErrors({});
          update.mutate(payload, {
            onError: (error) => {
              setErrors(fieldErrors(m, error));
              if (error instanceof ApiError && error.code === 'validation_failed' && error.issues.length > 0) return;
              setFailure({ reason: error instanceof ApiError && typeof error.params.reason === 'string' ? error.params.reason : null, message: errorText(m, error) });
            },
          });
        }}
        footer={
          <>
            <Button onClick={() => setEditing(false)}>{m.common.cancel}</Button>
            <Button type="submit" variant="primary" busy={update.isPending}>
              {m.common.save}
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
          <Field label={m.servers.name} error={errors.name}>
            <Input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} />
          </Field>
          {machine ? (
            <>
              <div className="form-grid" style={{ gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 1fr)' }}>
                <Field label={m.servers.host} error={errors.host}>
                  <Input mono value={form.host} onChange={(event) => setForm({ ...form, host: event.target.value })} />
                </Field>
                <Field label={m.servers.port} error={errors.port}>
                  <Input value={form.port} onChange={(event) => setForm({ ...form, port: event.target.value.replace(/\D/g, '') })} inputMode="numeric" />
                </Field>
              </div>
              <Field label={m.servers.username} error={errors.username}>
                <Input mono value={form.username} onChange={(event) => setForm({ ...form, username: event.target.value })} />
              </Field>
              <ServerAuthFields form={auth} onChange={setAuth} errors={errors} editing />
            </>
          ) : (
            <Field label={m.kube.server.newKubeconfig} optional={m.common.optional} hint={m.kube.server.newKubeconfigHint} error={errors.kubeconfig}>
              <Textarea mono rows={8} value={form.kubeconfig} onChange={(event) => setForm({ ...form, kubeconfig: event.target.value })} spellCheck={false} autoComplete="off" style={{ fontSize: 'var(--text-sm)' }} />
            </Field>
          )}
          {cluster !== null && (
            <Field label={m.kube.server.address} optional={m.common.optional} hint={m.kube.server.addressHint} error={errors.address}>
              <Input mono value={form.address} onChange={(event) => setForm({ ...form, address: event.target.value })} placeholder="203.0.113.10" spellCheck={false} />
            </Field>
          )}
        </div>
      </Dialog>
    </div>
  );
}
