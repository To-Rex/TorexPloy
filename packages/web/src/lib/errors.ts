/** Turn API errors and validation issues into localized text. */
import type { ValidationIssue } from '@ploy/shared';
import { interpolate, type Messages } from '../i18n/index.tsx';
import { ApiError } from './api.ts';

/** The text of a reason code a cluster adds (`KUBE_*` in shared), wherever it arrives: a status, a refused request, a field. */
export function kubeReason(m: Messages, code: unknown): string | undefined {
  return typeof code === 'string' && Object.hasOwn(m.reasons.kube, code) ? (m.reasons.kube as Record<string, string>)[code] : undefined;
}

export function errorText(m: Messages, error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'network') return m.errors.network;
    // A refusal about a cluster says what to do next, also when it came as an issue on a field no form shows.
    const kube = kubeReason(m, error.params.reason) ?? error.issues.map((issue) => kubeReason(m, issue.params?.reason)).find((text) => text !== undefined);
    if (kube !== undefined) return kube;
    // Prefer the specific server message for codes whose generic text would hide useful detail.
    const detailed = ['git_error', 'docker_unavailable', 'server_unreachable', 'proxy_error', 'github_error', 'git_provider_error', 'bad_request', 'conflict', 'forbidden', 'database_error', 'database_unreachable'] as const;
    if ((detailed as readonly string[]).includes(error.code) && error.message.length > 0 && error.message.length < 400) return error.message;
    return interpolate(m.errors.codes[error.code] ?? m.errors.unknown, error.params);
  }
  return m.errors.unknown;
}

export function issueText(m: Messages, issue: ValidationIssue): string {
  const params = issue.params ?? {};
  const v = m.validation;
  if (params.reason === 'duplicate') return v.duplicate;
  if (params.reason === 'domain_required') return v.domainRequired;
  if (params.reason === 'acme_email_required') return v.acmeEmailRequired;
  if (params.reason === 'ssh_auth') return v.sshPassword;
  if (params.reason === 'ssh_password_disabled') return v.sshPasswordDisabled;
  if (params.reason === 'ssh_key_invalid') return v.sshKey;
  if (params.reason === 'ssh_key_passphrase') return v.sshPassphrase;
  const kube = kubeReason(m, params.reason);
  if (kube !== undefined) return kube;
  // A server that cannot take what is being created says why in the words of its own status.
  if (issue.path === 'serverId' && typeof params.reason === 'string' && Object.hasOwn(m.reasons.server, params.reason)) return (m.reasons.server as Record<string, string>)[params.reason]!;
  switch (issue.code) {
    case 'too_small':
      if (params.origin === 'string' && params.minimum === 1) return v.required;
      return interpolate(params.origin === 'string' ? v.tooShort : v.tooSmall, params);
    case 'too_big':
      return interpolate(params.origin === 'string' ? v.tooLong : v.tooBig, params);
    case 'invalid_format':
      if (params.format === 'email') return v.email;
      if (issue.path.endsWith('host') || issue.path.endsWith('Domain')) return v.hostname;
      if (issue.path.endsWith('key')) return v.envKey;
      return v.format;
    case 'invalid_type':
      return params.expected === 'int' || params.expected === 'number' ? v.integer : v.required;
    default:
      return issue.message.length > 0 && issue.code === 'custom' ? issue.message : v.invalid;
  }
}

/** Localized text for a server/deployment/service failure reason, with the raw message as detail. */
export function reasonText(m: Messages, kind: 'server' | 'deploy' | 'service', code: string | null, message: string | null): { text: string; detail: string | null } {
  const table = m.reasons[kind] as Record<string, string>;
  const known = code === null ? undefined : (table[code] ?? kubeReason(m, code));
  if (known === undefined) return { text: message ?? table.unknown!, detail: null };
  return { text: known, detail: message !== null && message !== known ? message : null };
}

/** Map issues to `{ field: message }`, keeping the first message per field. */
export function fieldErrors(m: Messages, error: unknown): Record<string, string> {
  if (!(error instanceof ApiError)) return {};
  const out: Record<string, string> = {};
  for (const issue of error.issues) if (out[issue.path] === undefined) out[issue.path] = issueText(m, issue);
  return out;
}
