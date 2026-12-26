/**
 * General: everything needed to ship the app, top to bottom. The next step
 * when something needs attention; deploy settings (deploy, reload, rebuild,
 * stop, terminal, auto deploy) with the live facts; where the code comes
 * from; and how it is built — or the compose file for a stack.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronRight, Container, Database, ExternalLink, FileArchive, Folder, FolderUp, GitBranch, Hammer, KeyRound, LoaderCircle, Play, RefreshCw, Rocket, RotateCcw, ScrollText, Square, SquareTerminal, TriangleAlert, Variable, Webhook } from 'lucide-react';
import { updateApplicationSchema, type ApplicationDto, type ContainerDto, type SourceInput } from '@ploy/shared';
import { CopyButton } from '../../components/Copy.tsx';
import { useConfirm } from '../../components/Dialog.tsx';
import { Card, SaveFooter } from '../../components/Frame.tsx';
import { Menu, MenuItem } from '../../components/Menu.tsx';
import { useReasonText } from '../../components/Reason.tsx';
import { githubAccounts, providerAccounts, RepoField, type RepoChoice } from '../../components/RepoPicker.tsx';
import { ManualWebhookDialog } from '../settings/GitProviders.tsx';
import { RelativeTime } from '../../components/Time.tsx';
import { useToast } from '../../components/Toast.tsx';
import { UploadDrop, uploadErrorText } from '../../components/UploadDrop.tsx';
import { BitbucketMark, Button, Callout, Field, GithubMark, GitlabMark, Input, Skeleton, Switch } from '../../components/ui.tsx';
import { useI18n } from '../../i18n/index.tsx';
import { api } from '../../lib/api.ts';
import { fieldErrors } from '../../lib/errors.ts';
import { useAction } from '../../lib/mutate.ts';
import { keys, useAppContainers, useAppMetrics, useDeployKey, useDeployment, useGithub, useGitProviders, useLinks, useProject, useRole, useTemplates } from '../../lib/queries.ts';
import { isZipName, useArchiveUpload, type Picked } from '../../lib/upload.ts';
import { validate } from '../../lib/validate.ts';
import { TemplateMark } from '../projects/TemplatesDialog.tsx';
import { useAppContext, useAppTerminal } from './AppLayout.tsx';
import { BuildCard } from './BuildCard.tsx';
import { ComposeFileCard } from './Compose.tsx';

/** The single most useful thing to do next, or nothing when all is well. */
function NextStep({ app, containers }: { app: ApplicationDto; containers: ContainerDto[] | undefined }) {
  const { m } = useI18n();
  const reason = useReasonText();
  const latest = app.latestDeployment;
  const failed = useDeployment(latest !== null && latest.status === 'failed' ? latest.id : '');
  const base = `/apps/${app.id}`;
  const link = (to: string, label: string) => (
    <Link className="btn btn--sm" to={to} style={{ textDecoration: 'none' }}>
      {label}
    </Link>
  );

  if (app.source.type === 'upload' && app.source.upload === null) return <Callout tone="info" title={m.appOverview.next.noUploadTitle}>{m.appOverview.next.noUploadText}</Callout>;
  if (latest === null) return <Callout tone="info" title={m.appOverview.next.neverDeployedTitle}>{m.appOverview.next.neverDeployedText}</Callout>;
  if (app.status === 'stopped') return <Callout tone="idle" title={m.appOverview.next.stoppedTitle}>{m.appOverview.next.stoppedText}</Callout>;
  if (latest.status === 'failed') {
    const detail = failed.data === undefined ? null : reason('deploy', failed.data.errorCode, failed.data.errorMessage ?? '');
    return (
      <Callout tone="bad" title={m.appOverview.next.failedTitle} action={link(`/deployments/${latest.id}`, m.appOverview.next.openLog)}>
        {detail}
        {app.activeDeployment !== null && <> {m.appOverview.next.failedServing}</>}
      </Callout>
    );
  }
  if (app.status === 'crashed') {
    return (
      <Callout tone="bad" title={m.appOverview.next.crashedTitle} action={link(`${base}/logs`, m.appOverview.next.openLogs)}>
        {m.appOverview.next.crashedText}
      </Callout>
    );
  }
  if (containers?.some((container) => container.oomKilled) === true) {
    return (
      <Callout tone="work" title={m.appOverview.next.oomTitle} action={link(`${base}/advanced`, m.appOverview.next.openSettings)}>
        {m.appOverview.next.oomText}
      </Callout>
    );
  }
  if ((app.kind === 'web' || app.kind === 'compose') && app.url === null && app.activeDeployment !== null) {
    return (
      <Callout tone="info" title={m.appOverview.next.noDomainTitle} action={link(`${base}/domains`, m.appOverview.addDomain)}>
        {m.appOverview.next.noDomainText}
      </Callout>
    );
  }
  return null;
}

function Facts({ app, containers }: { app: ApplicationDto; containers: ContainerDto[] | undefined }) {
  const { m, t, formatBytes, formatNumber } = useI18n();
  const live = app.activeDeployment !== null && app.status !== 'stopped';
  const metrics = useAppMetrics(app.id, '1h');
  const last = metrics.data?.points.at(-1);
  const running = containers?.filter((container) => container.state === 'running').length ?? 0;
  const total = containers?.length ?? 0;
  const active = app.activeDeployment;
  const metric = (content: string) => (!live ? '—' : metrics.data === undefined ? <Skeleton width={50} /> : last === undefined ? '—' : content);
  return (
    <dl className="facts-strip">
      <div>
        <dt>{m.appOverview.health}</dt>
        <dd>{active === null ? '—' : containers === undefined ? <Skeleton width={60} /> : t(m.appOverview.replicasRunning, { running, total })}</dd>
      </div>
      <div>
        <dt>{m.appOverview.version}</dt>
        <dd>
          {active === null ? (
            '—'
          ) : (
            <Link to={`/deployments/${active.id}`}>
              {active.commitSha !== null ? <code>{active.commitSha.slice(0, 7)}</code> : active.upload !== null ? active.upload.name : m.trigger[active.trigger]}{' '}
              <span className="faint" style={{ fontWeight: 400 }}><RelativeTime value={active.finishedAt ?? active.createdAt} /></span>
            </Link>
          )}
        </dd>
      </div>
      <div>
        <dt>{m.metrics.cpu}</dt>
        <dd>{metric(`${formatNumber(last?.cpu ?? 0, { maximumFractionDigits: (last?.cpu ?? 0) < 10 ? 1 : 0 })}%`)}</dd>
      </div>
      <div>
        <dt>{m.metrics.memory}</dt>
        <dd>{metric(formatBytes(last?.mem ?? 0))}</dd>
      </div>
      {app.internalUrl !== null && (
        <div>
          <dt>{m.appOverview.internalUrl}</dt>
          <dd className="row" style={{ gap: 2 }}>
            <code className="truncate">{app.internalUrl}</code>
            <CopyButton value={app.internalUrl} />
          </dd>
        </div>
      )}
    </dl>
  );
}

function DeployCard({ app, containers }: { app: ApplicationDto; containers: ContainerDto[] | undefined }) {
  const { m } = useI18n();
  const d = m.deploySettings;
  const confirm = useConfirm();
  const openTerminal = useAppTerminal();
  const invalidate = [keys.app(app.id), keys.appPart(app.id, 'deployments')];
  const deploy = useAction((clearCache: boolean) => api.post(`/api/applications/${app.id}/deploy`, { clearCache }), { success: m.app.deployQueued, invalidate });
  const reload = useAction(() => api.post(`/api/applications/${app.id}/restart`), { success: m.app.restartQueued, invalidate });
  const stop = useAction(() => api.post(`/api/applications/${app.id}/stop`), { success: m.app.stopped, invalidate });
  const start = useAction(() => api.post(`/api/applications/${app.id}/start`), { success: m.app.started, invalidate });
  const autoDeploy = useAction((value: boolean) => api.patch(`/api/applications/${app.id}`, { autoDeploy: value }), { success: m.appSettings.saved, invalidate: [keys.app(app.id)] });
  const busy = ['queued', 'building', 'deploying'].includes(app.status);
  const live = app.activeDeployment !== null && app.status !== 'stopped';
  const image = app.source.type === 'image';

  return (
    <Card title={d.title} description={app.kind === 'compose' ? d.composeDescription : d.description}>
      <div className="action-row">
        <span className="btn-split">
          <Button variant="primary" icon={<Rocket />} busy={deploy.isPending} onClick={() => deploy.mutate(false)} title={d.deployHint}>
            {m.app.deploy}
          </Button>
          {!image && (
            <Menu
              trigger={(props) => (
                <Button {...props} variant="primary" iconOnly icon={<ChevronDown />} disabled={deploy.isPending}>
                  {m.common.more}
                </Button>
              )}
            >
              <MenuItem icon={<Hammer />} onSelect={() => deploy.mutate(true)}>
                <span className="menu__rich">
                  <span>{d.rebuild}</span>
                  <small>{d.rebuildHint}</small>
                </span>
              </MenuItem>
            </Menu>
          )}
        </span>
        <Button icon={<RotateCcw />} disabled={!live || busy} busy={reload.isPending} onClick={() => reload.mutate()} title={d.reloadHint}>
          {d.reload}
        </Button>
        {app.status === 'stopped' ? (
          <Button icon={<Play />} busy={start.isPending} onClick={() => start.mutate()} title={d.startHint}>
            {m.app.start}
          </Button>
        ) : (
          <Button
            icon={<Square />}
            disabled={app.activeDeployment === null || busy}
            busy={stop.isPending}
            title={d.stopHint}
            onClick={async () => {
              const result = await confirm({ title: m.app.stopConfirmTitle, text: m.app.stopConfirmText, confirmLabel: m.app.stop, danger: true });
              if (result.confirmed) stop.mutate();
            }}
          >
            {m.app.stop}
          </Button>
        )}
        <span className="action-row__spacer" />
        <Button variant="ghost" icon={<SquareTerminal />} disabled={!live} onClick={openTerminal} title={d.terminalHint}>
          {d.terminal}
        </Button>
      </div>
      {(app.source.type === 'github' || app.source.type === 'gitlab' || app.source.type === 'bitbucket') && app.parentApplicationId === null && (
        <div className="toggle-row">
          <Switch checked={app.autoDeploy} disabled={autoDeploy.isPending} onChange={(value) => autoDeploy.mutate(value)} label={m.appSettings.autoDeploy} hint={m.appSettings.autoDeployHint} />
        </div>
      )}
      <Facts app={app} containers={containers} />
    </Card>
  );
}

/** How to get into an app installed from a template: generated credentials, setup page, or nothing to do. */
function TemplateAccessCard({ app }: { app: ApplicationDto }) {
  const { m, t } = useI18n();
  const templates = useTemplates(app.templateId !== null);
  const project = useProject(app.projectId);
  const links = useLinks(app.id);
  const openTerminal = useAppTerminal();
  const template = templates.data?.find((candidate) => candidate.id === app.templateId);
  if (template === undefined) return null;
  const access = template.access;
  // The database an installer asks about is the one linked at install time; any service is a fair example for a client.
  const linked = project.data?.services.find((service) => links.data?.some((link) => link.serviceId === service.id));
  const firstService = linked ?? project.data?.services[0];
  const example = firstService === undefined ? 'postgres:5432' : `${firstService.internalHost}:${firstService.internalPort}`;
  const lines: string[] = [];
  let path: string | undefined;
  if (access.kind === 'setup') {
    lines.push(m.templates.access.setup);
    if (access.database === true) lines.push(t(m.templates.access.setupDatabase, { example, service: firstService?.name ?? '' }));
    if (access.path !== undefined) lines.push(t(m.templates.access.setupPath, { path: access.path }));
    path = access.path;
  } else if (access.kind === 'login') {
    lines.push(typeof access.user === 'string' ? t(m.templates.access.login, { user: access.user }) : t(m.templates.access.loginVar, { key: access.user.key }));
    lines.push(t(m.templates.access.password, { key: access.passwordKey }));
    if (access.path !== undefined) lines.push(t(m.templates.access.loginPath, { path: access.path }));
    path = access.path;
  } else if (access.kind === 'default') {
    lines.push(t(m.templates.access.defaultLogin, { user: access.user, password: access.password }));
    if (access.path !== undefined) lines.push(t(m.templates.access.loginPath, { path: access.path }));
    path = access.path;
  } else if (access.kind === 'key') {
    lines.push(t(m.templates.access.key, { key: access.key }));
  } else if (access.kind === 'password') {
    lines.push(t(m.templates.access.passwordOnly, { key: access.key }));
  } else if (access.kind === 'logs') {
    lines.push(m.templates.access.logs);
  } else if (access.kind === 'file') {
    lines.push(t(m.templates.access.file, { path: access.path }));
  } else if (access.kind === 'database') {
    lines.push(t(m.templates.access.database, { example }));
  } else if (access.kind === 'terminal') {
    lines.push(m.templates.access.guides[template.id as keyof typeof m.templates.access.guides] ?? '');
  } else {
    lines.push(m.templates.access.open);
  }
  const siteUrl = app.url === null ? null : `${app.url}${path ?? ''}`;
  const usesVariables = access.kind === 'login' || access.kind === 'key' || access.kind === 'password';
  return (
    <Card
      icon={<TemplateMark template={template} size={34} />}
      title={m.templates.access.title}
      description={lines.join(' ')}
      actions={
        <>
          {siteUrl !== null && app.activeDeployment !== null && (
            <a className="btn btn--sm" href={siteUrl} target="_blank" rel="noreferrer noopener" style={{ textDecoration: 'none' }}>
              <ExternalLink width={14} height={14} aria-hidden="true" />
              {m.templates.access.openSite}
            </a>
          )}
          {usesVariables && (
            <Link className="btn btn--sm" to={`/apps/${app.id}/environment`} style={{ textDecoration: 'none' }}>
              <Variable width={14} height={14} aria-hidden="true" />
              {m.templates.access.openVariables}
            </Link>
          )}
          {access.kind === 'logs' && (
            <Link className="btn btn--sm" to={`/apps/${app.id}/logs`} style={{ textDecoration: 'none' }}>
              <ScrollText width={14} height={14} aria-hidden="true" />
              {m.templates.access.openLogs}
            </Link>
          )}
          {(access.kind === 'file' || access.kind === 'terminal') && (
            <Button size="sm" icon={<SquareTerminal />} onClick={openTerminal}>
              {m.deploySettings.terminal}
            </Button>
          )}
          {(access.kind === 'setup' && access.database === true) && linked !== undefined && (
            <Link className="btn btn--sm" to={`/services/${linked.id}/general`} style={{ textDecoration: 'none' }}>
              <Database width={14} height={14} aria-hidden="true" />
              {m.templates.access.openService}
            </Link>
          )}
        </>
      }
    />
  );
}

type Provider = 'github' | 'gitlab' | 'bitbucket' | 'git' | 'image' | 'upload';
type RepoProvider = 'github' | 'gitlab' | 'bitbucket';

interface ProviderDraft {
  type: Provider;
  /** The repository chosen for each host, so switching tabs back and forth loses nothing. */
  repos: Record<RepoProvider, RepoChoice>;
  url: string;
  branch: string;
  image: string;
}

const EMPTY_REPO: RepoChoice = { accountId: null, repository: null, branch: '' };

function draftFrom(app: ApplicationDto): ProviderDraft {
  const source = app.source;
  const repos: Record<RepoProvider, RepoChoice> = { github: EMPTY_REPO, gitlab: EMPTY_REPO, bitbucket: EMPTY_REPO };
  if (source.type === 'github') repos.github = { accountId: String(source.installationId), repository: source.repository, branch: source.branch };
  if (source.type === 'gitlab' || source.type === 'bitbucket') repos[source.type] = { accountId: source.providerId, repository: source.repository, branch: source.branch };
  return {
    type: source.type === 'raw' ? 'git' : source.type,
    repos,
    url: source.type === 'git' ? source.url : '',
    branch: source.type === 'git' ? source.branch : 'main',
    image: source.type === 'image' ? source.image : '',
  };
}

function sourceFrom(draft: ProviderDraft): SourceInput | null {
  if (draft.type === 'github' || draft.type === 'gitlab' || draft.type === 'bitbucket') {
    const repo = draft.repos[draft.type];
    if (repo.accountId === null || repo.repository === null) return null;
    if (draft.type === 'github') return { type: 'github', installationId: Number(repo.accountId), repository: repo.repository, branch: repo.branch };
    return { type: draft.type, providerId: repo.accountId, repository: repo.repository, branch: repo.branch };
  }
  if (draft.type === 'git') return { type: 'git', url: draft.url.trim(), branch: draft.branch.trim() };
  if (draft.type === 'upload') return { type: 'upload' };
  return { type: 'image', image: draft.image.trim() };
}

function sameSource(next: SourceInput, current: ApplicationDto['source']): boolean {
  if (next.type === 'github' && current.type === 'github') return next.installationId === current.installationId && next.repository === current.repository && next.branch === current.branch;
  if ((next.type === 'gitlab' || next.type === 'bitbucket') && current.type === next.type) {
    return next.providerId === current.providerId && next.repository === current.repository && next.branch === current.branch;
  }
  if (next.type === 'git' && current.type === 'git') return next.url === current.url && next.branch === current.branch;
  if (next.type === 'image' && current.type === 'image') return next.image === current.image;
  if (next.type === 'upload' && current.type === 'upload') return true;
  return false;
}

/**
 * Whether pushes reach the panel: the webhook the panel set up on a GitLab or Bitbucket repository, or why it
 * could not, with a way to try again and, for administrators, what to enter to set it up by hand.
 */
function WebhookStatus({ app }: { app: ApplicationDto }) {
  const { m, t } = useI18n();
  const g = m.gitProviders;
  const role = useRole();
  const [manual, setManual] = useState(false);
  const source = app.source;
  const retry = useAction(() => api.post(`/api/applications/${app.id}/webhook`), { invalidate: [keys.app(app.id)] });
  if (source.type !== 'gitlab' && source.type !== 'bitbucket') return null;
  const hook = source.webhook;
  const admin = role === 'admin' || role === 'owner';
  const reason = hook.reason === null ? null : ((g.webhookReasons as Record<string, string>)[hook.reason] ?? null);
  return (
    <div className="hook-status" data-state={hook.status}>
      <span className="hook-status__mark" aria-hidden="true">
        {hook.status === 'ok' ? <Webhook /> : hook.status === 'pending' ? <LoaderCircle className="spin" /> : <TriangleAlert />}
      </span>
      <div className="hook-status__text">
        <strong>{hook.status === 'ok' ? t(g.webhookOk, { request: g.requestWord[source.type] }) : hook.status === 'pending' ? g.webhookPending : g.webhookFailed}</strong>
        {hook.status === 'failed' && <span>{reason ?? hook.message}</span>}
      </div>
      {hook.status !== 'ok' && (
        <div className="hook-status__actions">
          <Button size="sm" icon={<RefreshCw />} busy={retry.isPending} onClick={() => retry.mutate()}>
            {g.retry}
          </Button>
          {admin && hook.reason !== 'no_connection' && (
            <Button size="sm" variant="ghost" onClick={() => setManual(true)}>
              {g.manual}
            </Button>
          )}
        </div>
      )}
      {admin && <ManualWebhookDialog open={manual} onClose={() => setManual(false)} providerId={source.providerId} kind={source.type} />}
    </div>
  );
}

/**
 * Upload sources: the current archive, a drop zone for the next one (it
 * deploys as soon as it lands; on another source it also switches the
 * source), and the address CI can send archives to.
 */
function UploadSection({ app }: { app: ApplicationDto }) {
  const { m, plural, formatBytes } = useI18n();
  const u = m.upload;
  const toast = useToast();
  const client = useQueryClient();
  const archive = useArchiveUpload();
  const [picked, setPicked] = useState<Picked | null>(null);
  const current = app.source.type === 'upload' ? app.source.upload : null;
  const send = async (next: Picked | null) => {
    setPicked(next);
    if (next === null) return;
    try {
      if (app.source.type !== 'upload') await api.patch(`/api/applications/${app.id}`, { source: { type: 'upload' } });
      await archive.run(app.id, next);
      toast.success(u.done);
      for (const key of [keys.app(app.id), keys.appPart(app.id, 'deployments'), keys.project(app.projectId)]) void client.invalidateQueries({ queryKey: key });
      window.setTimeout(() => {
        setPicked(null);
        archive.reset();
      }, 2_000);
    } catch (error) {
      toast.failure(uploadErrorText(m, error));
    }
  };
  const curl = [
    `curl -X POST "${window.location.origin}/api/applications/${app.id}/upload?name=site.zip" \\`,
    '  -H "Authorization: Bearer <API_TOKEN>" -H "Content-Type: application/zip" \\',
    '  --data-binary @site.zip',
  ].join('\n');
  return (
    <div className="stack" style={{ gap: 14 }}>
      {current !== null && (
        <div className="upload-summary">
          {isZipName(current.name) ? <FileArchive aria-hidden="true" /> : <Folder aria-hidden="true" />}
          <div className="grow" style={{ minWidth: 0 }}>
            <div className="upload-summary__name truncate">{current.name}</div>
            <div className="upload-summary__meta">
              {u.current} · {plural(u.files, current.files)} · {formatBytes(current.bytes)} ({formatBytes(current.size)} zip) · {u.uploadedAt} <RelativeTime value={current.uploadedAt} />
            </div>
          </div>
        </div>
      )}
      <Field label={current === null ? u.title : u.replaceTitle} hint={app.source.type === 'upload' ? u.replaceHint : u.switchNote}>
        <UploadDrop picked={picked} onPick={(next) => void send(next)} state={archive.state} title={current === null ? undefined : u.replaceTitle} />
      </Field>
      {/* The same upload from a terminal or CI: there for those who need it, out of the way for those who drop a folder. */}
      <details className="disclosure">
        <summary>
          <ChevronRight aria-hidden="true" />
          {u.curlTitle}
        </summary>
        <div className="disclosure__body" style={{ gap: 6 }}>
          <div className="codeblock">
            {curl}
            <CopyButton value={curl} />
          </div>
          <p className="field__hint">{u.curlHint}</p>
        </div>
      </details>
    </div>
  );
}

/** Where the code comes from: a GitHub, GitLab or Bitbucket repository, any Git URL, a ready image, or uploaded files. */
function ProviderCard({ app }: { app: ApplicationDto }) {
  const { m } = useI18n();
  const p = m.provider;
  const github = useGithub();
  const providers = useGitProviders();
  const [draft, setDraft] = useState<ProviderDraft>(() => draftFrom(app));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const signature = JSON.stringify(app.source);
  useEffect(() => setDraft(draftFrom(app)), [signature]); // eslint-disable-line react-hooks/exhaustive-deps
  const deployKey = useDeployKey(app.id, app.source.type === 'git' && app.source.url.startsWith('git@'));
  const save = useAction((source: SourceInput) => api.patch(`/api/applications/${app.id}`, { source }), {
    success: m.appSettings.saved,
    invalidate: [keys.app(app.id), keys.project(app.projectId), keys.appPart(app.id, 'deploy-key')],
    inlineValidation: true,
  });
  const next = sourceFrom(draft);
  const dirty = next !== null && !sameSource(next, app.source);
  const submit = () => {
    if (next === null) return;
    const result = validate(m, updateApplicationSchema, { source: next });
    if (result.errors !== null) return setErrors(result.errors);
    setErrors({});
    save.mutate(next, { onError: (error) => setErrors(fieldErrors(m, error)) });
  };
  const choices: { value: Provider; label: string; icon: ReactNode }[] = [
    { value: 'github', label: 'GitHub', icon: <GithubMark size={16} /> },
    { value: 'gitlab', label: 'GitLab', icon: <GitlabMark size={16} /> },
    { value: 'bitbucket', label: 'Bitbucket', icon: <BitbucketMark size={16} /> },
    { value: 'git', label: 'Git', icon: <GitBranch aria-hidden="true" /> },
    { value: 'image', label: 'Docker', icon: <Container aria-hidden="true" /> },
    { value: 'upload', label: m.newApp.sourceUpload, icon: <FolderUp aria-hidden="true" /> },
  ];

  return (
    <Card
      title={p.title}
      description={draft.type === 'upload' ? p.uploadHint : p.description}
      footer={<SaveFooter dirty={dirty} saving={save.isPending} onSave={submit} onReset={() => { setDraft(draftFrom(app)); setErrors({}); }} note={dirty && draft.type !== 'upload' ? p.redeployNote : undefined} />}
    >
      <div className="picker" role="group" aria-label={p.title}>
        {choices.map((choice) => (
          <button key={choice.value} type="button" aria-pressed={draft.type === choice.value} onClick={() => setDraft({ ...draft, type: choice.value })}>
            {choice.icon}
            {choice.label}
          </button>
        ))}
      </div>
      {draft.type === 'github' &&
        (github.data === undefined ? (
          <Skeleton height={66} />
        ) : (
          <RepoField
            host="github"
            accounts={githubAccounts(github.data.installations)}
            value={draft.repos.github}
            onChange={(repo) => setDraft((current) => ({ ...current, repos: { ...current.repos, github: repo } }))}
            onConnect={() => undefined}
            errors={errors}
          />
        ))}
      {(draft.type === 'gitlab' || draft.type === 'bitbucket') &&
        (providers.data === undefined ? (
          <Skeleton height={66} />
        ) : (
          <RepoField
            host={draft.type}
            accounts={providerAccounts(providers.data, draft.type)}
            value={draft.repos[draft.type]}
            onChange={(repo) => setDraft((current) => (current.type === 'gitlab' || current.type === 'bitbucket' ? { ...current, repos: { ...current.repos, [current.type]: repo } } : current))}
            onConnect={() => undefined}
            errors={errors}
            // How the saved repository's webhook is doing: only while the draft still is that repository.
            below={!dirty && app.source.type === draft.type ? <WebhookStatus app={app} /> : undefined}
          />
        ))}
      {draft.type === 'git' && (
        <>
          <div className="form-grid" style={{ gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 1fr)' }}>
            <Field label={m.newApp.gitUrl} hint={p.gitHint} error={errors['source.url']}>
              <Input mono value={draft.url} onChange={(event) => setDraft({ ...draft, url: event.target.value })} placeholder="https://gitlab.com/team/app.git" spellCheck={false} />
            </Field>
            <Field label={m.newApp.branch} error={errors['source.branch']}>
              <Input mono value={draft.branch} onChange={(event) => setDraft({ ...draft, branch: event.target.value })} spellCheck={false} />
            </Field>
          </div>
          {deployKey.data?.publicKey != null && (
            <Field
              label={
                <span className="row" style={{ gap: 6 }}>
                  <KeyRound width={14} height={14} aria-hidden="true" />
                  {m.appSettings.deployKey}
                </span>
              }
              hint={m.newApp.deployKeyText}
            >
              <div className="codeblock">
                {deployKey.data.publicKey}
                <CopyButton value={deployKey.data.publicKey} />
              </div>
            </Field>
          )}
        </>
      )}
      {draft.type === 'image' && (
        <Field label={m.newApp.image} hint={p.imageHint} error={errors['source.image']}>
          <Input mono value={draft.image} onChange={(event) => setDraft({ ...draft, image: event.target.value })} placeholder="ghcr.io/team/app:latest" spellCheck={false} />
        </Field>
      )}
      {draft.type === 'upload' && <UploadSection app={app} />}
    </Card>
  );
}

export function GeneralTab() {
  const app = useAppContext();
  const containers = useAppContainers(app.id);
  const containerList = app.activeDeployment === null ? [] : containers.data;
  const compose = app.kind === 'compose';
  const preview = app.parentApplicationId !== null;
  return (
    <>
      <NextStep app={app} containers={containerList} />
      <DeployCard app={app} containers={containerList} />
      {preview ? null : (
        <>
      {app.templateId !== null && <TemplateAccessCard app={app} />}
      {compose ? <ComposeFileCard app={app} /> : <ProviderCard app={app} />}
      {!compose && app.source.type !== 'image' && <BuildCard app={app} />}
        </>
      )}
    </>
  );
}
