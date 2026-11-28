import type { FastifyInstance } from 'fastify';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fetch } from 'undici';
import { requireUser, type AppContext } from '../app.ts';
import { sha256 } from '../lib/crypto.ts';
import { logger } from '../lib/log.ts';

const log = logger('icons');

/**
 * Service icons come from the dashboard-icons collection (homarr-labs/dashboard-icons),
 * "mdi-*" names from Material Design Icons. Both are downloaded once and cached in
 * /config/cache/icons, so the dashboard works offline afterwards.
 */
const SOURCES = (name: string) =>
  name.startsWith('mdi-')
    ? [{ url: `https://cdn.jsdelivr.net/npm/@mdi/svg@7.4.47/svg/${name.slice(4)}.svg`, ext: 'svg' }]
    : [
        { url: `https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/${name}.svg`, ext: 'svg' },
        { url: `https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/png/${name}.png`, ext: 'png' },
        { url: `https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/webp/${name}.webp`, ext: 'webp' },
      ];

const TYPES: Record<string, string> = { svg: 'image/svg+xml', png: 'image/png', webp: 'image/webp' };
const MISSING_TTL = 24 * 3600_000;
const FAVICON_TTL = 7 * 24 * 3600_000;

/**
 * Icon links of a page, best first: the large touch icon, then SVG, then the biggest declared size.
 * Only icons on the service's own host are used.
 */
export function faviconCandidates(html: string, pageUrl: string): string[] {
  const origin = new URL(pageUrl).origin;
  const found: { href: string; score: number }[] = [];
  for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
    const attr = (name: string) => {
      const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
      return m?.[1] ?? m?.[2] ?? m?.[3] ?? '';
    };
    const rel = attr('rel').toLowerCase();
    if (!/icon/.test(rel) || /mask-icon/.test(rel)) continue;
    let href: string;
    try {
      href = new URL(attr('href'), pageUrl).toString();
    } catch {
      continue;
    }
    if (new URL(href).origin !== origin) continue;
    const size = Math.max(0, ...attr('sizes').split(/\s+/).map((x) => parseInt(x, 10) || 0));
    const score = /apple-touch-icon/.test(rel) ? 1000 : /\.svg(\?|$)/i.test(href) ? 900 : size;
    found.push({ href, score });
  }
  return [...found.sort((a, b) => b.score - a.score).map((f) => f.href), new URL('/favicon.ico', pageUrl).toString()];
}


export const iconRoutes = (ctx: AppContext) => async (app: FastifyInstance) => {
  const dir = join(ctx.configDir, 'cache', 'icons');
  const inflight = new Map<string, Promise<{ ext: string; data: Buffer } | null>>();

  let networkWarned = false;
  let offlineUntil = 0;
  async function download(name: string) {
    if (Date.now() < offlineUntil) return null; // CDN recently unreachable: don't wait for timeouts again
    let networkError: string | undefined;
    for (const src of SOURCES(name)) {
      try {
        const res = await fetch(src.url, { signal: AbortSignal.timeout(8000) });
        if (!res.ok) continue;
        const data = Buffer.from(await res.arrayBuffer());
        writeFileSync(join(dir, `${name}.${src.ext}`), data);
        log.debug(`Icon "${name}" heruntergeladen`, { source: src.url });
        networkWarned = false;
        return { ext: src.ext, data };
      } catch (err) {
        const e = err as any;
        networkError = e?.cause?.code ?? e?.name ?? e?.message;
      }
    }
    if (networkError) {
      // Do not cache as "missing": the icon may exist, we just could not reach the CDN.
      if (!networkWarned) log.warn(`Icons können nicht geladen werden – ist cdn.jsdelivr.net erreichbar? Es werden Buchstaben angezeigt, neuer Versuch in 5 min.`, { error: networkError });
      networkWarned = true;
      offlineUntil = Date.now() + 5 * 60_000;
      return null;
    }
    log.info(`Icon "${name}" gibt es nicht in dashboard-icons – im Dienst ein anderes Icon eintragen`);
    writeFileSync(join(dir, `${name}.missing`), '');
    return null;
  }

  // The favicon of a generic service's site, fetched once (with the service's TLS settings) and cached.
  const favDir = join(ctx.configDir, 'cache', 'favicons');
  mkdirSync(favDir, { recursive: true });
  const favInflight = new Map<string, Promise<{ type: string; data: Buffer } | null>>();
  async function fetchFavicon(id: string): Promise<{ type: string; data: Buffer } | null> {
    const s = ctx.services.get(id);
    if (!s?.url) return null;
    const http = ctx.services.context(s).http;
    const page = await http.request<Response>('/', { raw: true, headers: { Accept: 'text/html' }, timeout: 5000 }).catch(() => null);
    const html = page?.ok ? (await page.text()).slice(0, 200_000) : '';
    for (const url of faviconCandidates(html, page?.url || s.url)) {
      const res = await http.request<Response>(url, { raw: true, headers: { Accept: 'image/*' }, timeout: 5000 }).catch(() => null);
      const type = res?.headers.get('content-type')?.split(';')[0].trim() ?? '';
      if (!res?.ok || !/^image\//.test(type)) {
        await res?.body?.cancel();
        continue;
      }
      const data = Buffer.from(await res.arrayBuffer());
      if (data.length && data.length < 512_000) return { type, data };
    }
    return null;
  }

  app.get('/services/:id/favicon', { preHandler: requireUser }, async (req, reply) => {
    const s = ctx.services.get(String((req.params as any).id));
    if (!s) return reply.status(404).send();
    // keyed by address: a changed URL fetches the new site's icon
    const base = join(favDir, sha256(s.url).slice(0, 24));
    const send = (type: string, data: Buffer) =>
      reply
        .header('Content-Type', type)
        .header('Cache-Control', 'private, max-age=86400')
        // an SVG from someone else's site must never run anything here, even if opened directly
        .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
        .send(data);
    if (existsSync(`${base}.type`) && Date.now() - statSync(`${base}.type`).mtimeMs < FAVICON_TTL) {
      return send(readFileSync(`${base}.type`, 'utf8'), readFileSync(`${base}.bin`));
    }
    if (existsSync(`${base}.missing`) && Date.now() - statSync(`${base}.missing`).mtimeMs < MISSING_TTL) return reply.status(404).send();
    let p = favInflight.get(base);
    if (!p) {
      p = fetchFavicon(s.id).finally(() => favInflight.delete(base));
      favInflight.set(base, p);
    }
    const r = await p;
    if (!r) {
      writeFileSync(`${base}.missing`, '');
      return reply.status(404).send();
    }
    writeFileSync(`${base}.bin`, r.data);
    writeFileSync(`${base}.type`, r.type);
    return send(r.type, r.data);
  });

  app.get('/icons/:name', { preHandler: requireUser }, async (req, reply) => {
    const name = String((req.params as any).name).toLowerCase().replace(/\.(svg|png|webp)$/, '');
    if (!/^[a-z0-9][a-z0-9-]{0,80}$/.test(name)) return reply.status(400).send();
    for (const ext of ['svg', 'png', 'webp']) {
      const f = join(dir, `${name}.${ext}`);
      if (existsSync(f)) return reply.header('Content-Type', TYPES[ext]).header('Cache-Control', 'private, max-age=604800').send(readFileSync(f));
    }
    const missing = join(dir, `${name}.missing`);
    if (existsSync(missing) && Date.now() - statSync(missing).mtimeMs < MISSING_TTL) return reply.status(404).send();
    let p = inflight.get(name);
    if (!p) {
      p = download(name).finally(() => inflight.delete(name));
      inflight.set(name, p);
    }
    const r = await p;
    if (!r) return reply.status(404).header('Cache-Control', 'private, max-age=3600').send();
    return reply.header('Content-Type', TYPES[r.ext]).header('Cache-Control', 'private, max-age=604800').send(r.data);
  });
};
