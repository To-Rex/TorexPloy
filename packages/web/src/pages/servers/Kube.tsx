/**
 * What only a Kubernetes cluster has on a server's page: what needs attention
 * before domains and builds work, its machines, and the registry built images
 * travel through.
 */
import { useEffect, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { addKubeNodeSchema, updateServerSchema, type AddKubeNodeInput, type KubeClusterDto, type KubeNodeDto, type ServerDto, type UpdateServerInput } from '@ploy/shared';
import { CopyButton } from '../../components/Copy.tsx';
import { Dialog } from '../../components/Dialog.tsx';
import { Card, SaveFooter } from '../../components/Frame.tsx';
import { Reason } from '../../components/Reason.tsx';
import { Rich } from '../../components/Rich.tsx';
import { StatusMark } from '../../components/Status.tsx';
import { Badge, Button, Callout, Field, Input, Select } from '../../components/ui.tsx';
import { useI18n } from '../../i18n/index.tsx';
import { api, ApiError } from '../../lib/api.ts';
import { errorText, fieldErrors } from '../../lib/errors.ts';
import { useAction } from '../../lib/mutate.ts';
import { keys, useRegistries } from '../../lib/queries.ts';
import { validate } from '../../lib/validate.ts';
import { authPayload, emptyAuth, ServerAuthFields, type AuthForm } from './ServerAuthFields.tsx';

/** What k3s leaves on a machine to take itself off again: the server, and a machine that joined. */
export const K3S_UNINSTALL = '/usr/local/bin/k3s-uninstall.sh';
const K3S_AGENT_UNINSTALL = '/usr/local/bin/k3s-agent-uninstall.sh';

/** An address the internet cannot reach: private, shared between customers of a provider, link-local or loopback. */
const PRIVATE_ADDRESS = /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:)/i;

/** What the machines of a cluster add up to. */
export function nodeTotals(nodes: KubeNodeDto[]): { ready: number; cpus: number; memoryBytes: number } {
  return nodes.reduce((sum, node) => ({ ready: sum.ready + (node.ready ? 1 : 0), cpus: sum.cpus + node.cpus, memoryBytes: sum.memoryBytes + node.memoryBytes }), { ready: 0, cpus: 0, memoryBytes: 0 });
}

/** Docker names a processor as the kernel does, a node as Go does: the table of `goArch` in the control plane. */
export const goArch = (arch: string): string => ({ x86_64: 'amd64', aarch64: 'arm64', armv7l: 'arm', armhf: 'arm' } as Record<string, string>)[arch] ?? arch;

export function Notes({ items }: { items: readonly string[] }) {
  return (
    <ul className="guide__list muted" style={{ fontSize: 'var(--text-sm)' }}>
      {items.map((item) => (
        <li key={item}>{item}</li>
      ))}
    </ul>
  );
}

/** Why domains, certificates, charts or the connection itself are about to stop working, each with what to do. */
export function KubeCallouts({ server, cluster }: { server: ServerDto; cluster: KubeClusterDto }) {
  const { m, t, formatDate } = useI18n();
  const k = m.kube.server;
  const [address, setAddress] = useState('');
  const [error, setError] = useState<string | undefined>(undefined);
  const save = useAction((input: UpdateServerInput) => api.patch(`/api/servers/${server.id}`, input), { invalidate: [keys.server(server.id), keys.servers], success: k.addressSaved, inlineErrors: true });
  // Until the cluster has answered once, nothing is known about it.
  if (cluster.version === null) return null;
  const ready = server.status === 'ready';
  const reported = server.publicIp ?? cluster.address;
  const expiring = cluster.expiresAt !== null && Date.parse(cluster.expiresAt) - Date.now() < 14 * 24 * 3_600_000;
  return (
    <>
      {ready && cluster.issue !== null && (
        <Callout tone="work">
          {m.reasons.kube[cluster.issue]}
          {cluster.issueDetail !== null && (
            <>
              {' '}
              <code>{cluster.issueDetail}</code>
            </>
          )}
        </Callout>
      )}
      {ready && reported !== null && PRIVATE_ADDRESS.test(reported) && (
        <Callout tone="work">
          <p>{t(k.privateAddress, { address: reported })}</p>
          <form
            className="stack"
            style={{ gap: 8, marginTop: 8, maxWidth: 320 }}
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              const payload = { address: address.trim() };
              const result = validate(m, updateServerSchema, payload);
              setError(result.errors?.address);
              if (result.errors === null) save.mutate(payload, { onError: (failure) => setError(fieldErrors(m, failure).address ?? errorText(m, failure)) });
            }}
          >
            <Field label={k.address} error={error}>
              <Input mono value={address} onChange={(event) => setAddress(event.target.value)} placeholder="203.0.113.10" spellCheck={false} />
            </Field>
            <div>
              <Button type="submit" size="sm" busy={save.isPending}>
                {m.common.save}
              </Button>
            </div>
          </form>
        </Callout>
      )}
      {ready && cluster.storage === 'node' && <Callout tone="info">{k.storageNode}</Callout>}
      {ready && cluster.storage === 'none' && <Callout tone="work">{k.storageNone}</Callout>}
      {ready && !cluster.metrics && (
        <Callout tone="info">
          <Rich text={k.noMetrics} />
        </Callout>
      )}
      {expiring && <Callout tone="work">{t(cluster.install === 'k3s' ? k.expiringK3s : k.expiring, { date: formatDate(cluster.expiresAt!, { dateStyle: 'medium' }) })}</Callout>}
    </>
  );
}

/** The machines of the cluster; on one the panel installed itself, machines join and leave here. */
export function KubeNodesCard({ server, cluster, canManage }: { server: ServerDto; cluster: KubeClusterDto; canManage: boolean }) {
  const { m, plural, formatBytes } = useI18n();
  const k = m.kube.nodes;
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<KubeNodeDto | null>(null);
  const [form, setForm] = useState({ host: '', port: '22', username: 'root' });
  const [auth, setAuth] = useState<AuthForm>(emptyAuth('password'));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<{ reason: string | null; message: string } | null>(null);
  const invalidate = [keys.server(server.id), keys.servers];
  const failed = (error: unknown): void => {
    setErrors(fieldErrors(m, error));
    if (error instanceof ApiError && error.code === 'validation_failed' && error.issues.length > 0) return;
    setFailure({ reason: error instanceof ApiError && typeof error.params.reason === 'string' ? error.params.reason : null, message: errorText(m, error) });
  };
  const add = useAction((input: AddKubeNodeInput) => api.post<{ ok: boolean; reason: string | null; output: string }>(`/api/servers/${server.id}/nodes`, input), {
    invalidate,
    inlineErrors: true,
    success: (result) => (result.ok ? k.added : null),
    // A machine that was refused answers 200 with the reason and what the installer printed.
    onSuccess: (result) => (result.ok ? setAdding(false) : setFailure({ reason: result.reason, message: result.output })),
  });
  const remove = useAction((name: string) => api.delete(`/api/servers/${server.id}/nodes/${encodeURIComponent(name)}`), { invalidate, inlineErrors: true, success: k.removed, onSuccess: () => setRemoving(null) });
  const manage = canManage && cluster.install === 'k3s';
  const open = (): void => {
    setErrors({});
    setFailure(null);
  };

  return (
    <Card
      title={m.kube.server.nodes}
      description={manage && cluster.registryId === null ? `${k.hint} ${k.needsRegistry}` : k.hint}
      flush
      actions={
        manage ? (
          <Button
            icon={<Plus />}
            disabled={cluster.registryId === null}
            onClick={() => {
              open();
              setForm({ host: '', port: '22', username: 'root' });
              setAuth(emptyAuth('password'));
              setAdding(true);
            }}
          >
            {k.add}
          </Button>
        ) : undefined
      }
    >
      <div className="list">
        {cluster.nodes.map((node) => (
          <div key={node.name} className="list__row">
            <StatusMark tone={node.ready ? 'ok' : 'bad'} label={node.ready ? k.ready : k.notReady} />
            <div className="grow">
              <div className="row">
                <code className="list__title truncate">{node.name}</code>
                {node.controlPlane && <Badge tone="info">{k.controlPlane}</Badge>}
              </div>
              <div className="list__meta">
                {node.address !== null && <span>{node.address}</span>}
                <span className="tabular">
                  {plural(m.units.cores, node.cpus)}, {formatBytes(node.memoryBytes, 0)}
                </span>
                <span>{node.arch}</span>
                <span>{node.version}</span>
              </div>
            </div>
            {manage && !node.controlPlane && (
              <Button
                size="sm"
                variant="ghost"
                iconOnly
                icon={<Trash2 />}
                onClick={() => {
                  open();
                  setRemoving(node);
                }}
              >
                {m.common.remove}
              </Button>
            )}
          </div>
        ))}
      </div>

      <Dialog
        open={adding}
        // The installer runs on the other machine for minutes: closing would only hide how it ends.
        onClose={() => {
          if (!add.isPending) setAdding(false);
        }}
        title={k.add}
        description={k.addText}
        onSubmit={() => {
          const payload = { host: form.host.trim(), port: Number(form.port), username: form.username.trim(), auth: authPayload(auth) } as AddKubeNodeInput;
          const result = validate(m, addKubeNodeSchema, payload);
          setFailure(null);
          setErrors(result.errors ?? {});
          if (result.errors === null) add.mutate(payload, { onError: failed });
        }}
        footer={
          <>
            <Button onClick={() => setAdding(false)} disabled={add.isPending}>
              {m.common.cancel}
            </Button>
            <Button type="submit" variant="primary" busy={add.isPending}>
              {k.add}
            </Button>
          </>
        }
      >
        <div className="stack">
          <Notes items={k.ports} />
          {add.isPending && <Callout tone="work">{k.adding}</Callout>}
          {failure !== null && (
            <Callout tone="bad">
              <Reason kind="server" code={failure.reason} message={failure.message} />
            </Callout>
          )}
          <div className="form-grid" style={{ gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 1fr)' }}>
            <Field label={m.servers.host} error={errors.host}>
              <Input mono value={form.host} onChange={(event) => setForm({ ...form, host: event.target.value })} placeholder="203.0.113.11" spellCheck={false} data-autofocus />
            </Field>
            <Field label={m.servers.port} error={errors.port}>
              <Input value={form.port} onChange={(event) => setForm({ ...form, port: event.target.value.replace(/\D/g, '') })} inputMode="numeric" />
            </Field>
          </div>
          <Field label={m.servers.username} hint={m.kube.add.usernameHint} error={errors.username}>
            <Input mono value={form.username} onChange={(event) => setForm({ ...form, username: event.target.value })} spellCheck={false} />
          </Field>
          <ServerAuthFields form={auth} onChange={setAuth} errors={errors} editing={false} once />
        </div>
      </Dialog>

      <Dialog
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title={k.removeTitle}
        description={k.removeText}
        footer={
          <>
            <Button onClick={() => setRemoving(null)}>{m.common.cancel}</Button>
            <Button variant="danger" busy={remove.isPending} onClick={() => removing !== null && remove.mutate(removing.name, { onError: failed })}>
              {m.common.remove}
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
          <div className="codeblock">
            {K3S_AGENT_UNINSTALL}
            <CopyButton value={K3S_AGENT_UNINSTALL} />
          </div>
          <p className="muted">
            {m.kube.server.nodes}: <code>{removing?.name}</code>
          </p>
        </div>
      </Dialog>
    </Card>
  );
}

/** Where images built from source are pushed, so the machines of the cluster can pull them. */
export function KubeRegistryCard({ server, cluster }: { server: ServerDto; cluster: KubeClusterDto }) {
  const { m } = useI18n();
  const k = m.kube.registry;
  const registries = useRegistries();
  const saved = { registryId: cluster.registryId ?? '', repository: cluster.registryRepository ?? '' };
  const [form, setForm] = useState(saved);
  const [errors, setErrors] = useState<Record<string, string>>({});
  useEffect(() => setForm(saved), [saved.registryId, saved.repository]); // eslint-disable-line react-hooks/exhaustive-deps
  const save = useAction((input: UpdateServerInput) => api.patch(`/api/servers/${server.id}`, input), { invalidate: [keys.server(server.id), keys.servers], success: k.saved, inlineValidation: true });
  const submit = (): void => {
    // Both or neither: a registry without a repository inside it names no image.
    const payload: UpdateServerInput = form.registryId === '' ? { registryId: null, registryRepository: null } : { registryId: form.registryId, registryRepository: form.repository.trim() };
    const result = validate(m, updateServerSchema, payload);
    setErrors(result.errors ?? {});
    if (result.errors === null) save.mutate(payload, { onError: (error) => setErrors(fieldErrors(m, error)) });
  };
  return (
    <Card
      title={k.title}
      description={k.hint}
      footer={
        <SaveFooter
          dirty={form.registryId !== saved.registryId || (form.registryId !== '' && form.repository.trim() !== saved.repository)}
          saving={save.isPending}
          onSave={submit}
          onReset={() => {
            setForm(saved);
            setErrors({});
          }}
        />
      }
    >
      <div className="stack">
        {registries.data?.length === 0 ? (
          <p className="muted">
            <Rich text={k.empty} />
          </p>
        ) : (
          <div className="form-grid">
            <Field label={k.registry} error={errors.registryId}>
              <Select value={form.registryId} onChange={(event) => setForm({ ...form, registryId: event.target.value })}>
                <option value="">{k.none}</option>
                {(registries.data ?? []).map((registry) => (
                  <option key={registry.id} value={registry.id}>
                    {registry.name} ({registry.serverAddress})
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={k.repository} error={errors.registryRepository} hint={<Rich text={k.repositoryHint} />}>
              <Input mono value={form.repository} disabled={form.registryId === ''} onChange={(event) => setForm({ ...form, repository: event.target.value })} placeholder="mycompany/apps" spellCheck={false} />
            </Field>
          </div>
        )}
        <Notes items={k.notes} />
      </div>
    </Card>
  );
}
