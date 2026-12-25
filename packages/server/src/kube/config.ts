/**
 * A kubeconfig, reduced to what the client needs.
 *
 * The platform keeps a cluster's credentials itself: it runs no login program
 * and reads no file a kubeconfig points at, so a kubeconfig that needs either
 * is refused here with a reason the dashboard can explain. Every refusal has a
 * fixed text: a parser's own message would quote lines of the kubeconfig.
 */
import { createPrivateKey, X509Certificate } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import type { KubeServerReason } from '@ploy/shared';
import { parse } from 'yaml';
import { AppError } from '../lib/errors.ts';
import type { KubeAccess } from './types.ts';

/** Taken from the shared list, so every refusal here has a translation in the dashboard. */
export type KubeconfigReason = Extract<KubeServerReason, `kubeconfig_${string}`>;

const TEXT: Record<KubeconfigReason, string> = {
  kubeconfig_invalid: 'This is not a kubeconfig the platform can use',
  kubeconfig_exec: 'This kubeconfig signs in by running a program, which the platform does not do',
  kubeconfig_files: 'This kubeconfig points at files instead of carrying its certificates and token itself',
  kubeconfig_address: 'The address of the cluster in this kubeconfig cannot be used',
  kubeconfig_expiring: 'The credentials in this kubeconfig end within a day',
};

const LIMIT_BYTES = 256 * 1024;
const DAY_MS = 24 * 3_600_000;

/** This machine and link-local addresses, where a cloud keeps its metadata service. Private networks are not in it: clusters live there. */
const LOCAL = new BlockList();
LOCAL.addSubnet('127.0.0.0', 8);
LOCAL.addSubnet('0.0.0.0', 8);
LOCAL.addSubnet('169.254.0.0', 16);
LOCAL.addAddress('::1', 'ipv6');
LOCAL.addAddress('::', 'ipv6');
LOCAL.addSubnet('fe80::', 10, 'ipv6');

type Entry = Record<string, unknown>;

function refuse(reason: KubeconfigReason): AppError {
  return new AppError('validation_failed', TEXT[reason], { params: { reason } });
}

function isEntry(value: unknown): value is Entry {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function present(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '';
}

/** `clusters`, `users` and `contexts` are lists of `{ name, <kind>: { … } }`. */
function named(list: unknown, name: unknown, kind: string): Entry | undefined {
  if (!Array.isArray(list) || typeof name !== 'string') return undefined;
  const found: unknown = list.find((item) => isEntry(item) && item.name === name);
  return isEntry(found) && isEntry(found[kind]) ? found[kind] : undefined;
}

/**
 * What the name of a cluster resolves to must not be this machine either: asked before connecting.
 * shortcut: the connection resolves the name again, so an answer that changes in between is not caught; pin the lookup in KubeClient if people who are not team admins may ever add clusters.
 */
export async function refuseLocalAddress(server: string, resolve: (host: string) => Promise<{ address: string }[]> = (host) => lookup(host, { all: true })): Promise<void> {
  const host = new URL(server).hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) !== 0) return;
  // A name that resolves to nothing fails as unreachable when the connection is made.
  const found = await resolve(host).catch(() => []);
  if (found.some((entry) => isLocalHost(entry.address))) throw refuse('kubeconfig_address');
}

/** A name is judged as it is written (`localhost`, `*.localhost`): what it resolves to belongs to connecting. */
function isLocalHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  const family = isIP(host);
  if (family === 0) return host === 'localhost' || host.endsWith('.localhost');
  return LOCAL.check(host, family === 6 ? 'ipv6' : 'ipv4');
}

function readServer(cluster: Entry, allowLocal: boolean): string {
  if (typeof cluster.server !== 'string' || cluster.server === '') throw refuse('kubeconfig_invalid');
  // The platform dials the cluster itself: a proxy in between is not something it can honour.
  if (present(cluster['proxy-url'])) throw refuse('kubeconfig_address');
  let url: URL;
  try {
    url = new URL(cluster.server);
  } catch {
    throw refuse('kubeconfig_address');
  }
  const scheme = url.protocol === 'https:' || (allowLocal && url.protocol === 'http:');
  if (!scheme || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') throw refuse('kubeconfig_address');
  if (!allowLocal && isLocalHost(url.hostname)) throw refuse('kubeconfig_address');
  // A path stays (Rancher serves a cluster under one); the client puts it in front of every request.
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

function pem(value: unknown): string {
  if (typeof value !== 'string') throw refuse('kubeconfig_invalid');
  return Buffer.from(value, 'base64').toString('utf8');
}

/** `exp` of a token that is a JWT, as a ServiceAccount token is; null for any other token. */
function tokenExpiry(token: string): number | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const claims: unknown = JSON.parse(Buffer.from(parts[1] ?? '', 'base64url').toString('utf8'));
    return isEntry(claims) && typeof claims.exp === 'number' ? claims.exp * 1000 : null;
  } catch {
    return null;
  }
}

export function parseKubeconfig(text: string, options: { allowLocal: boolean }): { access: KubeAccess; expiresAt: string | null } {
  if (Buffer.byteLength(text) > LIMIT_BYTES) throw refuse('kubeconfig_invalid');
  let config: unknown;
  try {
    // Not even a warning: the parser prints one to the panel's own output, and it names a tag of the kubeconfig.
    config = parse(text, { prettyErrors: false, logLevel: 'error' });
  } catch {
    throw refuse('kubeconfig_invalid');
  }
  if (!isEntry(config)) throw refuse('kubeconfig_invalid');

  const contexts: unknown[] = Array.isArray(config.contexts) ? config.contexts : [];
  const only = contexts.length === 1 && isEntry(contexts[0]) ? contexts[0].name : undefined;
  const context = named(contexts, present(config['current-context']) ? config['current-context'] : only, 'context');
  const cluster = named(config.clusters, context?.cluster, 'cluster');
  const user = named(config.users, context?.user, 'user');
  if (cluster === undefined || user === undefined) throw refuse('kubeconfig_invalid');

  if (present(user.exec) || present(user['auth-provider'])) throw refuse('kubeconfig_exec');
  // Inline data wins over a path, as in kubectl; a token file wins over a token, so it is refused either way.
  const path = (holder: Entry, key: string): boolean => present(holder[key]) && !present(holder[`${key}-data`]);
  if (path(cluster, 'certificate-authority') || path(user, 'client-certificate') || path(user, 'client-key') || present(user.tokenFile)) throw refuse('kubeconfig_files');

  const access: KubeAccess = { server: readServer(cluster, options.allowLocal) };
  const ends: number[] = [];
  try {
    if (present(cluster['certificate-authority-data'])) {
      access.ca = pem(cluster['certificate-authority-data']);
      new X509Certificate(access.ca);
    }
    if (present(user['client-certificate-data']) || present(user['client-key-data'])) {
      access.clientCert = pem(user['client-certificate-data']);
      access.clientKey = pem(user['client-key-data']);
      const certificate = new X509Certificate(access.clientCert);
      if (!certificate.checkPrivateKey(createPrivateKey(access.clientKey))) throw refuse('kubeconfig_invalid');
      ends.push(Date.parse(certificate.validTo));
    }
  } catch {
    // Not a certificate, not a key, or a key of another certificate: node's message would name the bytes.
    throw refuse('kubeconfig_invalid');
  }
  if (present(user.token)) {
    // A header value: anything but visible characters would be a second header.
    if (typeof user.token !== 'string' || !/^[\x21-\x7e]+$/.test(user.token)) throw refuse('kubeconfig_invalid');
    access.token = user.token;
    const expiry = tokenExpiry(user.token);
    if (expiry !== null) ends.push(expiry);
  }
  if (access.clientCert === undefined && access.token === undefined) throw refuse('kubeconfig_invalid');
  if (cluster['insecure-skip-tls-verify'] === true) access.insecure = true;
  if (present(cluster['tls-server-name'])) {
    if (typeof cluster['tls-server-name'] !== 'string') throw refuse('kubeconfig_invalid');
    access.servername = cluster['tls-server-name'];
  }

  if (ends.length === 0) return { access, expiresAt: null };
  const expires = Math.min(...ends);
  if (Number.isNaN(expires)) throw refuse('kubeconfig_invalid');
  if (expires - Date.now() < DAY_MS) throw refuse('kubeconfig_expiring');
  return { access, expiresAt: new Date(expires).toISOString() };
}
