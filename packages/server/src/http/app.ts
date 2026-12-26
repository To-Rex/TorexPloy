/**
 * The HTTP application: middleware, routes, the dashboard's static files and
 * error mapping.
 */
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { Readable } from 'node:stream';
import { Hono } from 'hono';
import type { ApiErrorBody } from '@ploy/shared';
import type { Context } from '../context.ts';
import { randomId } from '../lib/ids.ts';
import { DockerUnavailableError } from '../docker/client.ts';
import { AppError, httpStatus, isAppError } from '../lib/errors.ts';
import { authMiddleware, csrfMiddleware, tokenReachMiddleware, isHttps, requestOrigin, type Env } from './core.ts';
import { registerAccountRoutes } from './routes/account.ts';
import { AI_UPLOAD, registerAiRoutes } from './routes/ai.ts';
import { registerTransferRoutes } from './routes/transfers.ts';
import { registerMcpRoutes } from './routes/mcp.ts';
import { registerCliRoutes } from '../mcp/cli.ts';
import { registerMcpEndpoint } from '../mcp/http.ts';
import { registerOAuthRoutes } from '../mcp/oauth.ts';
import { registerApplicationRoutes } from './routes/applications.ts';
import { registerAuthRoutes } from './routes/auth.ts';
import { registerPasskeyRoutes } from './routes/passkeys.ts';
import { registerComposeRoutes } from './routes/composes.ts';
import { registerDeploymentRoutes } from './routes/deployments.ts';
import { registerGithubRoutes } from './routes/github.ts';
import { registerGitProviderRoutes } from './routes/gitProviders.ts';
import { registerPlatformRoutes } from './routes/platform.ts';
import { registerNotificationRoutes } from './routes/notifications.ts';
import { registerPreviewRoutes } from './routes/previews.ts';
import { registerProjectRoutes } from './routes/projects.ts';
import { registerDnsRoutes } from './routes/dns.ts';
import { registerRegistryRoutes } from './routes/registries.ts';
import { registerS3Routes } from './routes/s3.ts';
import { registerServerRoutes } from './routes/servers.ts';
import { registerServiceRoutes } from './routes/services.ts';
import { registerStorageRoutes } from './routes/storage.ts';
import { registerTemplateRoutes } from './routes/templates.ts';
import { registerUpdateRoutes } from './routes/updates.ts';
import { registerVolumeRoutes } from './routes/volumes.ts';
import { registerDatabaseRoutes } from './routes/database.ts';

const MAX_JSON_BYTES = 1024 * 1024;
/** Scripts and batches of edited rows sent to the database console can be larger than an ordinary request. */
const DB_CONSOLE_BODY = /^\/api\/services\/[^/]+\/db\/(run|changes)$/;
const MAX_DB_CONSOLE_BYTES = 32 * 1024 * 1024;

/** Object uploads into a file store are raw bodies with their own (much larger) limit. */
const OBJECT_UPLOAD = /^\/api\/services\/[^/]+\/storage\/buckets\/[^/]+\/objects\//;
/** Source archives of upload applications: raw zip bodies, bounded by `LIMITS.uploadMax` in their route. */
const SOURCE_UPLOAD = /^\/api\/applications\/[^/]+\/upload$/;
/** A project archive being imported: a raw body of any size, bounded by the disk in its route. */
const TRANSFER_UPLOAD = /^\/api\/transfers\/import\/upload$/;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

/** Strict CSP: everything is self-hosted, inline scripts are not allowed (the theme bootstrap is a file). */
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  // `blob:` is a picture the page itself holds: the preview of a file about to be attached to a TorexAi message.
  "img-src 'self' data: blob: https://avatars.githubusercontent.com",
  "font-src 'self'",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "form-action 'self' https://github.com",
  "base-uri 'none'",
  "object-src 'none'",
].join('; ');

export function createHttpApp(ctx: Context): Hono<Env> {
  const app = new Hono<Env>();

  app.use('*', async (c, next) => {
    const requestId = randomId(10);
    c.set('requestId', requestId);
    const started = performance.now();
    await next();
    c.header('X-Request-Id', requestId);
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    c.header('X-Frame-Options', 'DENY');
    c.header('Cross-Origin-Opener-Policy', 'same-origin');
    c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    if (isHttps(c)) c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    // 'self' covers same-origin WebSockets in current browsers; the explicit ws(s) origin keeps older Safari working for the terminal.
    if (!c.req.path.startsWith('/api/')) c.header('Content-Security-Policy', CSP.replace("connect-src 'self'", `connect-src 'self' ${requestOrigin(c).replace(/^http/, 'ws')}`));
    const ms = Math.round(performance.now() - started);
    const contentType = c.res.headers.get('content-type') ?? '';
    if (!contentType.includes('event-stream') && c.req.path.startsWith('/api/') && c.req.path !== '/api/health') {
      ctx.logger.debug('request', { method: c.req.method, path: c.req.path, status: c.res.status, ms, requestId });
    }
  });

  app.use('/api/*', async (c, next) => {
    const length = Number(c.req.header('content-length') ?? 0);
    const rawUpload = (c.req.method === 'PUT' && OBJECT_UPLOAD.test(c.req.path)) || (c.req.method === 'POST' && (SOURCE_UPLOAD.test(c.req.path) || TRANSFER_UPLOAD.test(c.req.path)));
    const consoleBody = c.req.method === 'POST' && DB_CONSOLE_BODY.test(c.req.path);
    // A file attached to a TorexAi conversation: a raw body, bounded in its route.
    const aiUpload = c.req.method === 'POST' && AI_UPLOAD.test(c.req.path);
    if (consoleBody && length > MAX_DB_CONSOLE_BYTES) throw new AppError('payload_too_large', 'Request body too large');
    if (length > MAX_JSON_BYTES && !c.req.path.startsWith('/api/webhooks/') && !rawUpload && !consoleBody && !aiUpload) {
      throw new AppError('payload_too_large', 'Request body too large');
    }
    c.header('Cache-Control', 'no-store');
    await next();
  });
  app.use('/api/*', authMiddleware(ctx));
  app.use('/api/*', csrfMiddleware());
  app.use('/api/*', tokenReachMiddleware());

  registerAuthRoutes(app, ctx);
  registerPasskeyRoutes(app, ctx);
  registerAccountRoutes(app, ctx);
  registerPlatformRoutes(app, ctx);
  registerUpdateRoutes(app, ctx);
  registerServerRoutes(app, ctx);
  registerProjectRoutes(app, ctx);
  registerApplicationRoutes(app, ctx);
  registerVolumeRoutes(app, ctx);
  registerPreviewRoutes(app, ctx);
  registerComposeRoutes(app, ctx);
  registerDeploymentRoutes(app, ctx);
  registerServiceRoutes(app, ctx);
  registerDatabaseRoutes(app, ctx);
  registerStorageRoutes(app, ctx);
  registerTemplateRoutes(app, ctx);
  registerNotificationRoutes(app, ctx);
  registerS3Routes(app, ctx);
  registerRegistryRoutes(app, ctx);
  registerDnsRoutes(app, ctx);
  registerGithubRoutes(app, ctx);
  registerGitProviderRoutes(app, ctx);
  registerAiRoutes(app, ctx);
  registerMcpRoutes(app, ctx);
  registerTransferRoutes(app, ctx);
  registerCliRoutes(app, ctx, ctx.mcp.cli);
  registerOAuthRoutes(app, ctx, ctx.mcp.oauth);
  // TorexAi reaches the platform through this same application, as the person it acts for.
  ctx.ai.api.attach(app);
  // Outside agents: the MCP endpoint, beside the API rather than under it (bearer tokens only, no cookies, no CSRF rules).
  registerMcpEndpoint(app, ctx, ctx.mcp);

  app.all('/api/*', () => {
    throw new AppError('not_found', 'No such endpoint', { params: { resource: 'endpoint' } });
  });

  // ------------------------------------------------------------- dashboard

  const dist = ctx.config.webDist;
  app.get('*', async (c) => {
    if (dist === null) {
      return c.text('TorexPloy API is running. The dashboard has not been built (npm run build).', 503);
    }
    const requested = normalize(decodeURIComponent(c.req.path)).replace(/^([/\\])+/, '');
    let file = join(dist, requested);
    if (!file.startsWith(dist + sep) && file !== dist) return c.text('Not found', 404);
    let info = await stat(file).catch(() => null);
    const isAsset = requested.startsWith('assets/');
    if (info === null || info.isDirectory()) {
      if (isAsset || extname(requested) !== '') return c.text('Not found', 404);
      // Client-side routes all render the SPA shell.
      file = join(dist, 'index.html');
      info = await stat(file).catch(() => null);
      if (info === null) return c.text('Not found', 404);
    }
    const headers: Record<string, string> = {
      'Content-Type': MIME[extname(file)] ?? 'application/octet-stream',
      'Content-Length': String(info.size),
      // Hashed assets never change; the shell must always be revalidated to pick up a new release. Template logos keep
      // their names across releases and there are hundreds of them: a day of reuse spares the gallery those requests.
      'Cache-Control': isAsset ? 'public, max-age=31536000, immutable' : requested.startsWith('template-logos/') ? 'public, max-age=86400' : 'no-cache',
    };
    return new Response(Readable.toWeb(createReadStream(file)) as ReadableStream, { headers });
  });

  // ---------------------------------------------------------------- errors

  app.onError((caught, c) => {
    const requestId = c.get('requestId');
    // A server whose Docker daemon is down is an expected state, not a bug: report it as such.
    const error = caught instanceof DockerUnavailableError ? new AppError('docker_unavailable', caught.message) : caught;
    if (isAppError(error)) {
      const status = httpStatus(error);
      if (status >= 500) ctx.logger.error(error.message, { requestId, code: error.code, cause: error.cause });
      const payload: ApiErrorBody = {
        error: {
          code: error.code,
          message: error.message,
          ...(error.params === undefined ? {} : { params: error.params }),
          ...(error.issues === undefined ? {} : { issues: error.issues }),
          requestId,
        },
      };
      return c.json(payload, status as 400);
    }
    ctx.logger.error('Unhandled error', { requestId, method: c.req.method, path: c.req.path, error });
    const payload: ApiErrorBody = { error: { code: 'internal_error', message: 'Something went wrong. The error was logged.', requestId } };
    return c.json(payload, 500);
  });

  return app;
}
