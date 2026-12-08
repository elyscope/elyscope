/**
 * The public terminal: a read-only HTTP server on node:http.
 *
 * - GET and HEAD only; any other method answers 405. There is no write endpoint.
 * - JSON: /signals.json /state.json /trades.json /decisions.json /burns.json /settlements.json
 *   /builders.json (the Builders List) /activity.json (latest decisions in plain words)
 *   /pulse.json (new launches per hour) /wallets.json (copy trading: the followed top wallets)
 *   /perps.json (Hyperliquid perps: calls, outcomes, positions, liquidations, whale positions)
 * - Live market caps (the launch feed's "MCap now" and multiple) come from an
 *   in-memory cache refreshed in the background by startWebServer (src/web/live-market.ts):
 *   a request never waits on the Montra API.
 * - Pages: / (home), /terminal, /builders (the Builders List) and /signals, plus a fixed list of static files loaded at start
 *   (no path from the URL ever reaches the filesystem). Any other path answers 404: a friendly
 *   HTML page for browsers, JSON for .json paths and JSON clients.
 * - Per-IP token bucket (about 60 requests a minute), a short in-memory cache per
 *   endpoint (and one computation at a time per endpoint), security headers with a
 *   CSP that allows no inline script or style, nosniff and frame-ancestors none.
 * - Never imports `secrets`, never reads .env (this module and src/web/data.ts).
 *   Behind nginx/Caddy on 127.0.0.1: the client IP comes from X-Real-IP or the last
 *   X-Forwarded-For entry, trusted only when the peer is loopback.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';
import { errMsg, logger } from '../log.js';
import { getToken, listTokens } from '../montra/api.js';
import {
  activityJson,
  buildersJson,
  burnsJson,
  currentMode,
  decisionsJson,
  liveFeedTokens,
  pulseJson,
  settlementsJson,
  signalsJson,
  stateJson,
  tradesJson,
  type ModeFilter,
  type PageQuery,
} from './data.js';
import { topWalletsJson } from './copy-data.js';
import { perpsJson } from '../perps/web.js';
import { LiveMarket, setLiveMarket } from './live-market.js';
import { ApiError, apiV1Request, isApiV1Path } from '../api/v1.js';
import { BADGE_PATH, badgeFor } from '../api/badge.js';
import { startElysiumData } from '../api/elysium.js';

const log = logger('web');

export const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy': CSP,
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()',
  'cross-origin-opener-policy': 'same-origin',
  'x-dns-prefetch-control': 'off',
};

export interface WebOptions {
  /** Requests per minute per client IP (token bucket, same burst). Default 60. */
  rateLimitPerMin?: number;
  /** JSON cache lifetime per endpoint in ms. Default 8000. */
  cacheTtlMs?: number;
  /** Trust X-Real-IP / X-Forwarded-For when the peer is loopback. Default true. */
  trustProxy?: boolean;
  /** Folder with the static pages. Default: src/web/public. */
  publicDir?: string;
}

// ---------------------------------------------------------------------------
// static files (a fixed list, loaded once)

interface StaticFile {
  body: Buffer;
  type: string;
  etag: string;
  cacheControl: string;
}

const STATIC_ROUTES: Record<string, string> = {
  '/': 'index.html',
  '/signals': 'signals.html',
  '/signals/': 'signals.html',
  '/terminal': 'terminal.html',
  '/terminal/': 'terminal.html',
  '/builders': 'builders.html',
  '/builders/': 'builders.html',
  // Short links to docs pages (the docs themselves are added from public/docs, see loadStatic).
  '/tokenomics': 'docs/tokenomics.html',
  '/tokenomics/': 'docs/tokenomics.html',
  '/roadmap': 'docs/roadmap.html',
  '/roadmap/': 'docs/roadmap.html',
  '/wallet': 'docs/agent-wallet.html',
  '/wallet/': 'docs/agent-wallet.html',
  '/api': 'docs/api.html',
  '/token': 'token.html',
  '/token.js': 'token.js',
  '/score': 'docs/score.html',
  '/wallet.js': 'wallet.js',
  '/docs.js': 'docs.js',
  '/docs.css': 'docs.css',
  '/app.css': 'app.css',
  '/common.js': 'common.js',
  '/home.js': 'home.js',
  '/terminal.js': 'terminal.js',
  '/builders.js': 'builders.js',
  '/signals.js': 'signals.js',
  '/perps.js': 'perps.js',
  '/logo.png': 'logo.png',
  '/hero-eye.png': 'hero-eye.png',
  '/favicon-32.png': 'favicon-32.png',
  '/favicon.ico': 'favicon-32.png',
  '/icon-192.png': 'icon-192.png',
  '/icon-512.png': 'icon-512.png',
  '/robots.txt': 'robots.txt',
};

const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  png: 'image/png',
  txt: 'text/plain; charset=utf-8',
};

export function defaultPublicDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(here, 'public'), join(config.root, 'src', 'web', 'public'), join(config.root, '..', 'src', 'web', 'public')];
  return candidates.find((d) => existsSync(join(d, 'index.html'))) ?? candidates[0]!;
}

/**
 * The generated docs (scripts/build-docs.ts): docs/<slug>.html at /docs/<slug>
 * (index.html at /docs) and docs/search.js. Only names of the fixed pattern
 * [a-z0-9-] are served, nothing else in that folder.
 */
function docsRoutes(dir: string): Record<string, string> {
  const routes: Record<string, string> = {};
  const docs = join(dir, 'docs');
  if (!existsSync(docs)) return routes;
  for (const n of readdirSync(docs)) {
    const m = /^([a-z0-9-]+)\.(html|js)$/.exec(n);
    if (!m) continue;
    if (m[2] === 'js') routes[`/docs/${n}`] = `docs/${n}`;
    else if (m[1] === 'index') Object.assign(routes, { '/docs': `docs/${n}`, '/docs/': `docs/${n}` });
    else Object.assign(routes, { [`/docs/${m[1]}`]: `docs/${n}`, [`/docs/${m[1]}/`]: `docs/${n}` });
  }
  return routes;
}

function loadStatic(dir: string): Map<string, StaticFile> {
  const files = new Map<string, StaticFile>();
  const byName = new Map<string, StaticFile>();
  for (const [route, name] of Object.entries({ ...STATIC_ROUTES, ...docsRoutes(dir) })) {
    let f = byName.get(name);
    if (!f) {
      const path = join(dir, name);
      if (!existsSync(path)) continue;
      const body = readFileSync(path);
      const ext = name.slice(name.lastIndexOf('.') + 1);
      f = {
        body,
        type: TYPES[ext] ?? 'application/octet-stream',
        etag: `"${createHash('sha256').update(body).digest('base64url').slice(0, 22)}"`,
        // Pages, styles and scripts revalidate every time (a cheap 304), so a deploy never mixes
        // an old cached script with a new one. Images may be cached.
        cacheControl: ext === 'png' ? 'public, max-age=86400' : 'no-cache',
      };
      byName.set(name, f);
    }
    files.set(route, f);
  }
  return files;
}

/** The friendly 404 page for browsers (not a route of its own), or null when it is missing. */
function loadNotFound(dir: string): { body: Buffer; type: string } | null {
  const path = join(dir, '404.html');
  return existsSync(path) ? { body: readFileSync(path), type: TYPES.html! } : null;
}

/** True when the client asks for JSON and not for a page (an API client, not a browser). */
function prefersJson(req: IncomingMessage): boolean {
  const accept = (headerValue(req, 'accept') ?? '').toLowerCase();
  return accept.includes('application/json') && !accept.includes('text/html');
}

// ---------------------------------------------------------------------------
// rate limiting

export class RateLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();
  constructor(private readonly perMin: number) {}

  take(key: string, cost = 1, nowMs = Date.now()): { ok: boolean; retryAfterSec: number } {
    const rate = this.perMin / 60_000;
    let b = this.buckets.get(key);
    if (!b) {
      if (this.buckets.size >= 100_000) this.prune(nowMs);
      if (this.buckets.size >= 100_000) this.buckets.clear();
      b = { tokens: this.perMin, at: nowMs };
      this.buckets.set(key, b);
    }
    b.tokens = Math.min(this.perMin, b.tokens + (nowMs - b.at) * rate);
    b.at = nowMs;
    if (b.tokens >= cost) {
      b.tokens -= cost;
      return { ok: true, retryAfterSec: 0 };
    }
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil((cost - b.tokens) / rate / 1000)) };
  }

  /** Drops buckets that have refilled completely (idle clients). */
  prune(nowMs = Date.now()): void {
    const rate = this.perMin / 60_000;
    for (const [k, b] of this.buckets) {
      if (b.tokens + (nowMs - b.at) * rate >= this.perMin) this.buckets.delete(k);
    }
  }

  get size(): number {
    return this.buckets.size;
  }
}

function isLoopback(ip: string): boolean {
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1' || ip.startsWith('127.');
}

function normalizeIp(ip: string): string {
  const v4 = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (v4) return v4[1]!;
  if (isIP(ip) === 6) {
    // One bucket per /64, the usual size of one IPv6 client.
    const full = ip.includes('::') ? expandV6(ip) : ip;
    return `${full.split(':').slice(0, 4).join(':')}::/64`;
  }
  return ip;
}

function expandV6(ip: string): string {
  const [head, tail] = ip.split('::') as [string, string?];
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const fill = new Array(Math.max(0, 8 - h.length - t.length)).fill('0');
  return [...h, ...fill, ...t].join(':');
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[v.length - 1] : v;
}

export function clientIp(req: IncomingMessage, trustProxy: boolean): string {
  const remote = req.socket.remoteAddress ?? 'unknown';
  if (trustProxy && isLoopback(remote)) {
    const real = headerValue(req, 'x-real-ip')?.trim();
    if (real && isIP(real)) return normalizeIp(real);
    const xff = headerValue(req, 'x-forwarded-for');
    const last = xff
      ?.split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .pop();
    if (last && isIP(last)) return normalizeIp(last);
  }
  return normalizeIp(remote);
}

// ---------------------------------------------------------------------------
// JSON endpoints

type ApiRoute =
  | '/signals.json'
  | '/state.json'
  | '/trades.json'
  | '/decisions.json'
  | '/burns.json'
  | '/settlements.json'
  | '/builders.json'
  | '/activity.json'
  | '/pulse.json'
  | '/wallets.json'
  | '/perps.json';
const API_ROUTES: ReadonlySet<string> = new Set<ApiRoute>([
  '/builders.json',
  '/activity.json',
  '/pulse.json',
  '/wallets.json',
  '/perps.json',
  '/signals.json',
  '/state.json',
  '/trades.json',
  '/decisions.json',
  '/burns.json',
  '/settlements.json',
]);

function intParam(v: string | null, def: number, min: number, max: number): number {
  if (v === null || !/^\d{1,9}$/.test(v)) return def;
  return Math.min(max, Math.max(min, Number(v)));
}

function pageQuery(p: URLSearchParams, defLimit: number, maxLimit: number): PageQuery {
  const m = p.get('mode');
  const mode: ModeFilter = m === 'live' || m === 'dry_run' || m === 'all' ? m : currentMode();
  const b = p.get('before');
  return {
    mode,
    limit: intParam(p.get('limit'), defLimit, 1, maxLimit),
    before: b !== null && /^\d{1,12}$/.test(b) && Number(b) > 0 ? Number(b) : null,
  };
}

/** The normalized key (only known parameters) and the builder for one API request. */
function apiRequest(path: ApiRoute, params: URLSearchParams): { key: string; build: () => unknown | Promise<unknown> } {
  switch (path) {
    case '/signals.json': {
      const s = params.get('status');
      const status = s === 'all' || s === 'signal' || s === 'trending' || s === 'safe' || s === 'hot' || s === 'potential' ? s : 'pass';
      const limit = intParam(params.get('limit'), 100, 1, 100);
      const c = params.get('chain');
      const chain = c === 'elysium' || c === 'hyperliquid' ? c : 'all';
      return { key: `${path}?status=${status}&limit=${limit}&chain=${chain}`, build: () => signalsJson({ status, limit, chain }) };
    }
    case '/state.json':
      return { key: path, build: () => stateJson() };
    case '/builders.json': {
      const limit = intParam(params.get('limit'), 100, 1, 100);
      return { key: `${path}?limit=${limit}`, build: () => buildersJson(limit) };
    }
    case '/pulse.json':
      return { key: path, build: () => pulseJson() };
    case '/wallets.json':
      return { key: path, build: () => topWalletsJson(20) };
    case '/perps.json':
      return { key: path, build: () => perpsJson() };
    case '/activity.json': {
      const limit = intParam(params.get('limit'), 10, 1, 25);
      return { key: `${path}?limit=${limit}`, build: () => activityJson(limit) };
    }
    default: {
      const q = pageQuery(params, 100, 500);
      const key = `${path}?mode=${q.mode}&limit=${q.limit}&before=${q.before ?? ''}`;
      const build =
        path === '/trades.json'
          ? () => tradesJson(q)
          : path === '/decisions.json'
            ? () => decisionsJson(q)
            : path === '/burns.json'
              ? () => burnsJson(q)
              : () => settlementsJson(q);
      return { key, build };
    }
  }
}

interface CacheEntry {
  at: number;
  body: Buffer;
  etag: string;
}

// ---------------------------------------------------------------------------
// the server

function send(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  headers: Record<string, string | number>,
  body: Buffer | string,
): void {
  const buf = typeof body === 'string' ? Buffer.from(body) : body;
  res.writeHead(status, { ...SECURITY_HEADERS, ...headers, 'content-length': buf.length });
  if (req.method === 'HEAD' || status === 304) res.end();
  else res.end(buf);
}

function sendJsonError(req: IncomingMessage, res: ServerResponse, status: number, error: string, extra: Record<string, string> = {}): void {
  send(req, res, status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra }, JSON.stringify({ error }));
}

export interface WebServer {
  server: Server;
  limiter: RateLimiter;
}

export function createWebServer(opts: WebOptions = {}): WebServer {
  const perMin = opts.rateLimitPerMin ?? 60;
  const ttl = opts.cacheTtlMs ?? 8_000;
  const trustProxy = opts.trustProxy ?? true;
  const publicDir = opts.publicDir ?? defaultPublicDir();
  const files = loadStatic(publicDir);
  if (!files.has('/')) log.warn('index.html not found: the terminal page will answer 404');
  const notFoundPage = loadNotFound(publicDir);
  const limiter = new RateLimiter(perMin);
  const cache = new Map<string, CacheEntry>();
  const inflight = new Map<string, Promise<CacheEntry>>();

  async function cached(key: string, build: () => unknown | Promise<unknown>): Promise<CacheEntry> {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < ttl) return hit;
    const pending = inflight.get(key);
    if (pending) return pending;
    const p = (async () => {
      const body = Buffer.from(JSON.stringify(await build()));
      const entry: CacheEntry = {
        at: Date.now(),
        body,
        etag: `"${createHash('sha256').update(body).digest('base64url').slice(0, 22)}"`,
      };
      if (cache.size >= 500) {
        for (const [k, v] of cache) if (Date.now() - v.at >= ttl) cache.delete(k);
        if (cache.size >= 500) cache.clear();
      }
      cache.set(key, entry);
      return entry;
    })();
    inflight.set(key, p);
    try {
      return await p;
    } finally {
      inflight.delete(key);
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = req.url ?? '/';
    let path: string;
    let params: URLSearchParams;
    if (raw.length > 2048) return sendJsonError(req, res, 414, 'uri too long');
    try {
      const u = new URL(raw, 'http://localhost');
      path = u.pathname;
      params = u.searchParams;
    } catch {
      return sendJsonError(req, res, 400, 'bad request');
    }
    const isV1 = isApiV1Path(path);
    const isApi = isV1 || API_ROUTES.has(path);

    const ip = clientIp(req, trustProxy);
    const rl = limiter.take(ip, isApi ? 1 : 0.5);
    if (!rl.ok) return sendJsonError(req, res, 429, 'rate limited', { 'retry-after': String(rl.retryAfterSec) });

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJsonError(req, res, 405, 'method not allowed: this server is read-only', { allow: 'GET, HEAD', connection: 'close' });
    }

    if (isApi) {
      let key: string;
      let build: () => unknown | Promise<unknown>;
      let entry: CacheEntry;
      try {
        ({ key, build } = isV1 ? apiV1Request(path, params) : apiRequest(path as ApiRoute, params));
        entry = await cached(key, build);
      } catch (err) {
        if (err instanceof ApiError) return sendJsonError(req, res, err.status, err.message, { 'access-control-allow-origin': '*' });
        throw err;
      }
      const headers = {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': `public, max-age=${Math.max(1, Math.floor(ttl / 1000) - 1)}`,
        'access-control-allow-origin': '*',
        etag: entry.etag,
      };
      if (headerValue(req, 'if-none-match') === entry.etag) return send(req, res, 304, headers, '');
      return send(req, res, 200, headers, entry.body);
    }

    // The score badge: an image any site may embed (so cross-origin), kept 10 minutes.
    const bm = BADGE_PATH.exec(path);
    if (bm) {
      const svg = await badgeFor(bm[1]!);
      return send(req, res, 200, { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=600', 'cross-origin-resource-policy': 'cross-origin', 'access-control-allow-origin': '*' }, svg);
    }

    // One token's score page: /token/0x... is the same page for every address (it reads the address from the URL).
    const f = files.get(/^\/token\/0x[0-9a-fA-F]{40}\/?$/.test(path) ? '/token' : path);
    if (!f) {
      // Browsers get a friendly page; .json paths and JSON clients keep the JSON error.
      if (notFoundPage && !path.endsWith('.json') && !prefersJson(req)) {
        return send(req, res, 404, { 'content-type': notFoundPage.type, 'cache-control': 'no-store' }, notFoundPage.body);
      }
      return sendJsonError(req, res, 404, 'not found');
    }
    const headers = { 'content-type': f.type, 'cache-control': f.cacheControl, etag: f.etag, 'cross-origin-resource-policy': 'same-origin' };
    if (headerValue(req, 'if-none-match') === f.etag) return send(req, res, 304, headers, '');
    return send(req, res, 200, headers, f.body);
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      log.error('request failed', { path: (req.url ?? '').slice(0, 120), error: errMsg(err) });
      if (!res.headersSent) sendJsonError(req, res, 500, 'internal error');
      else res.destroy();
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 64;
  server.maxRequestsPerSocket = 500;
  server.on('clientError', (_err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
    else socket.destroy();
  });
  const pruner = setInterval(() => limiter.prune(), 60_000);
  pruner.unref();
  server.on('close', () => clearInterval(pruner));
  return { server, limiter };
}

/**
 * Starts the server on WEB_HOST:WEB_PORT (or the given port), and the live
 * market cache (unless `liveMarket` is false), stopped when the server closes.
 */
export async function startWebServer(opts: WebOptions & { host?: string; port?: number; liveMarket?: boolean } = {}): Promise<WebServer> {
  const web = createWebServer(opts);
  const host = opts.host ?? config.web.host;
  const port = opts.port ?? config.web.port;
  await new Promise<void>((resolve, reject) => {
    web.server.once('error', reject);
    web.server.listen(port, host, () => {
      web.server.off('error', reject);
      resolve();
    });
  });
  log.info('web server listening', { host, port, mode: currentMode() });
  if (opts.liveMarket !== false) {
    const live = new LiveMarket({ api: { listTokens, getToken }, feed: () => liveFeedTokens(140) });
    setLiveMarket(live);
    live.start();
    web.server.once('close', () => {
      live.stop();
      setLiveMarket(null);
    });
    // The Elysium market snapshots of /api/v1/elysium/*: read in the background, never per request.
    const stopElysium = startElysiumData();
    web.server.once('close', stopElysium);
  }
  return web;
}
