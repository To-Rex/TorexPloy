/** The second copy of a database that follows it on the standby server. */
import { Link } from 'react-router';
import type { LiveCopyStateDto, ServiceDto, UpdateServiceInput } from '@ploy/shared';
import { useConfirm } from '../../components/Dialog.tsx';
import { Card } from '../../components/Frame.tsx';
import { StatusMark } from '../../components/Status.tsx';
import { RelativeTime } from '../../components/Time.tsx';
import { Callout, Switch, type Tone } from '../../components/ui.tsx';
import { useI18n } from '../../i18n/index.tsx';
import { api } from '../../lib/api.ts';
import { useAction } from '../../lib/mutate.ts';
import { keys } from '../../lib/queries.ts';

const TONES: Record<Exclude<LiveCopyStateDto['status'], 'off'>, Tone> = { waiting: 'idle', copying: 'work', live: 'ok', behind: 'bad' };

export function LiveCopyCard({ service, state }: { service: ServiceDto; state: LiveCopyStateDto }) {
  const { m, t } = useI18n();
  const l = m.services.liveCopy;
  const confirm = useConfirm();
  const save = useAction((liveCopy: boolean) => api.patch(`/api/services/${service.id}`, { liveCopy } satisfies UpdateServiceInput), {
    success: service.liveCopy ? l.stopped : l.started,
    invalidate: [keys.service(service.id)],
  });
  const { status, server } = state;
  return (
    <Card title={l.title} description={l.hint}>
      <div className="stack">
        {server === null && (
          <Callout tone={service.liveCopy ? 'work' : 'info'} action={<Link className="btn btn--sm" to={`/servers/${service.serverId}`} style={{ textDecoration: 'none' }}>{l.openServer}</Link>}>
            {l.needsStandby}
          </Callout>
        )}
        {(server !== null || service.liveCopy) && (
          <Switch
            checked={service.liveCopy}
            disabled={save.isPending}
            label={t(l.keep, { server: server?.name ?? '—' })}
            onChange={async (liveCopy) => {
              if (liveCopy || (await confirm({ title: l.offTitle, text: t(l.offText, { server: server?.name ?? '—' }), confirmLabel: l.off, danger: true })).confirmed) save.mutate(liveCopy);
            }}
          />
        )}
        {status !== 'off' && (
          <div className="row wrap">
            <StatusMark tone={TONES[status]} label={state.progress === null ? l[status] : `${l[status]} ${Math.floor(state.progress * 100)}%`} />
            {state.syncedAt !== null && (
              <span className="muted" style={{ fontSize: 'var(--text-sm)' }}>
                {l.synced} <RelativeTime value={state.syncedAt} />
              </span>
            )}
          </div>
        )}
        {state.error !== null && <Callout tone="bad">{state.error}</Callout>}
      </div>
    </Card>
  );
}
