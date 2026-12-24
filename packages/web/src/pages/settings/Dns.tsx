/** DNS accounts: whose records follow an application to the standby server when its server dies. */
import { useState } from 'react';
import { ExternalLink, Plus, ShieldCheck, Trash2, Waypoints } from 'lucide-react';
import { createDnsAccountSchema, type DnsAccountDto } from '@ploy/shared';
import { Dialog, useConfirm } from '../../components/Dialog.tsx';
import { FrameActions } from '../../components/Frame.tsx';
import { useToast } from '../../components/Toast.tsx';
import { Button, ButtonLink, EmptyState, Field, Input, Skeleton } from '../../components/ui.tsx';
import { useI18n } from '../../i18n/index.tsx';
import { api } from '../../lib/api.ts';
import { fieldErrors } from '../../lib/errors.ts';
import { useAction } from '../../lib/mutate.ts';
import { keys, useDnsAccounts } from '../../lib/queries.ts';
import { validate } from '../../lib/validate.ts';

/** Cloudflare's own form for a new token, with the two permissions chosen already. */
const NEW_TOKEN_URL = `https://dash.cloudflare.com/profile/api-tokens?${new URLSearchParams({ permissionGroupKeys: JSON.stringify([{ key: 'zone', type: 'read' }, { key: 'dns', type: 'edit' }]), accountId: '*', zoneId: 'all', name: 'TorexPloy' })}`;

function AddDialog({ onClose }: { onClose: () => void }) {
  const { m } = useI18n();
  const d = m.dns;
  const [draft, setDraft] = useState({ name: d.name, token: '' });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const save = useAction((payload: typeof draft) => api.post('/api/dns-accounts', payload), { success: d.saved, invalidate: [keys.dnsAccounts], inlineValidation: true, onSuccess: onClose });
  const submit = () => {
    const result = validate(m, createDnsAccountSchema, draft);
    setErrors(result.errors ?? {});
    if (result.errors === null) save.mutate(draft, { onError: (error) => setErrors(fieldErrors(m, error)) });
  };
  return (
    <Dialog
      open
      onClose={onClose}
      title={d.addTitle}
      description={d.dialogHint}
      onSubmit={submit}
      footer={
        <>
          <Button onClick={onClose}>{m.common.cancel}</Button>
          <Button type="submit" variant="primary" icon={<ShieldCheck />} busy={save.isPending}>
            {m.registries.checkAndSave}
          </Button>
        </>
      }
    >
      <div className="stack" style={{ gap: 16 }}>
        <div>
          <ButtonLink href={NEW_TOKEN_URL} external size="sm" icon={<ExternalLink />}>
            {d.createToken}
          </ButtonLink>
        </div>
        <Field label={d.token} hint={d.tokenHint} error={errors.token}>
          <Input mono type="password" value={draft.token} onChange={(event) => setDraft({ ...draft, token: event.target.value.trim() })} spellCheck={false} autoComplete="new-password" data-autofocus />
        </Field>
        <Field label={m.registries.name} error={errors.name}>
          <Input value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
        </Field>
      </div>
    </Dialog>
  );
}

export function DnsPage() {
  const { m } = useI18n();
  const d = m.dns;
  const confirm = useConfirm();
  const toast = useToast();
  const accounts = useDnsAccounts();
  const [adding, setAdding] = useState(false);
  const problem = (error: string) => (error === 'no_zones' ? d.noZones : error);
  const test = useAction((id: string) => api.post<DnsAccountDto>(`/api/dns-accounts/${id}/test`), {
    invalidate: [keys.dnsAccounts],
    onSuccess: ({ error }) => (error === null ? toast.success(d.testOk) : toast.failure(d.testFailed, problem(error))),
  });
  const remove = useAction((id: string) => api.delete(`/api/dns-accounts/${id}`), { success: d.deleted, invalidate: [keys.dnsAccounts] });

  return (
    <>
      <FrameActions>
        <Button variant="primary" icon={<Plus />} onClick={() => setAdding(true)}>
          {d.add}
        </Button>
      </FrameActions>
      {accounts.data === undefined ? (
        <Skeleton height={100} />
      ) : accounts.data.length === 0 ? (
        <EmptyState icon={<Waypoints />} title={d.emptyTitle}>
          {d.emptyText}
        </EmptyState>
      ) : (
        <div className="list">
          {accounts.data.map((account) => (
            <div key={account.id} className="list__row">
              <span className="channel-icon" aria-hidden="true">
                <Waypoints />
              </span>
              <div className="grow" style={{ minWidth: 0 }}>
                <div className="list__title truncate">{account.name}</div>
                <div className="list__meta">
                  {account.error !== null && <span style={{ color: 'var(--bad)' }}>{problem(account.error)}</span>}
                  {account.zones.map((zone) => (
                    <code key={zone}>{zone}</code>
                  ))}
                </div>
              </div>
              <Button size="sm" icon={<ShieldCheck />} busy={test.isPending && test.variables === account.id} onClick={() => test.mutate(account.id)}>
                {m.registries.test}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                iconOnly
                icon={<Trash2 />}
                onClick={async () => {
                  const result = await confirm({ title: d.deleteTitle, text: d.deleteText, confirmLabel: m.common.delete, danger: true });
                  if (result.confirmed) remove.mutate(account.id);
                }}
              >
                {m.common.delete}
              </Button>
            </div>
          ))}
        </div>
      )}
      {adding && <AddDialog onClose={() => setAdding(false)} />}
    </>
  );
}
