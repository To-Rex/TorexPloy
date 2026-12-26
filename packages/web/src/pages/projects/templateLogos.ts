/**
 * Template logos: one 128 px WebP per template in `public/template-logos/<id>.webp`, drawn on a white tile so that a
 * dark logo stays visible in the dark theme. They ship with the panel: a dashboard does not call other sites to draw
 * itself, and works on a server without internet access.
 */

/** Templates whose project has no logo in the collections the files come from; they keep the lettermark. */
export const NO_LOGO: ReadonlySet<string> = new Set([
  '4ga-boards', 'big-agi', 'elasticvue', 'evolution-api', 'go-whatsapp', 'graphite', 'hollama', 'httpbin', 'imagor',
  'imgcompress', 'kdenlive', 'krita', 'lhci', 'lms', 'mediatracker', 'one-api', 'pghero', 'pgweb', 'remark42',
  'restfox', 'shotcut', 'shynet', 'smtp4dev', 'tinyfilemanager', 'titra', 'ttyd', 'whoami', 'zentao',
]);

export const templateLogo = (id: string): string | null => (NO_LOGO.has(id) ? null : `/template-logos/${id}.webp`);
