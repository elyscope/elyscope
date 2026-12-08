/**
 * The public data API, version 1: /api/v1/...
 *
 * Read-only, free, no key. Every answer is JSON in one envelope:
 *   { "data": ..., "meta": { "generatedAt": <unix seconds>, "docs": "https://elyscope.fun/docs/api" } }
 * and every error is { "error": "<plain words>" } with a 4xx status.
 *
 * Nothing here waits on another service: launch data comes from our own database,
 * the Elysium market data from in-memory snapshots refreshed in the background
 * (src/api/elysium.ts). A number we do not know is "unknown" (or null where the
 * field documents it), never 0.
 *
 * The server (src/web/server.ts) gives these routes the same rate limit, cache,
 * ETag and CORS as the older /*.json endpoints, which stay as they are.
 */
import { now } from '../db.js';
import { perpsJson } from '../perps/web.js';
import { topWalletsJson } from '../web/copy-data.js';
import {
  activityJson,
  buildersJson,
  burnsJson,
  currentMode,
  decisionsJson,
  elysiumTokenRow,
  pulseJson,
  scannerSummary,
  settlementsJson,
  signalCounts,
  signalsJson,
  stateJson,
  tradesJson,
  type ModeFilter,
  type PageQuery,
  type SignalsChain,
  type SignalsStatus,
} from '../web/data.js';
import { elysiumSnapshot, type ElysiumPart } from './elysium.js';
import { WALLET_RE, WalletBusyError, walletJson, walletTxJson } from './wallets.js';
import { scoreJson } from './score.js';
import { locksJson, tokenJson, tokenTradesJson } from './tokens.js';
import { launchFeedJson, launchpadsJson, parseCursor } from './launches.js';
import { LAUNCHPAD_IDS } from '../launchpads/registry.js';

export const API_PREFIX = '/api/v1';
export const API_DOCS_URL = 'https://elyscope.fun/docs/api';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface ApiRequest {
  /** Cache key: the route plus only the parameters it reads, normalized. */
  key: string;
  build: () => unknown | Promise<unknown>;
}

/** One documented endpoint: what the index at /api/v1 lists. */
interface Endpoint {
  path: string;
  about: string;
  params?: Record<string, string>;
}

export const ENDPOINTS: Endpoint[] = [
  { path: '/api/v1', about: 'This list.' },
  {
    path: '/api/v1/launches',
    about: 'Montra launches on Elysium (and Hyperliquid tokens we check), newest first, with the on-chain checks, the builder check and live market caps.',
    params: {
      status: 'all | pass | signal | potential | trending | hot | safe (default pass)',
      chain: 'all | elysium | hyperliquid (default all)',
      limit: '1 to 100 (default 50)',
    },
  },
  { path: '/api/v1/tokens/{address}', about: 'One scanned Elysium token: checks, numbers, builder, links.' },
  { path: '/api/v1/builders', about: 'The Builders List: tokens with an on-chain pass and a verified GitHub builder.', params: { limit: '1 to 100 (default 100)' } },
  { path: '/api/v1/stats', about: 'Launch statistics: launches per hour for 24 hours, totals, what the scanner did in the last hour.' },
  { path: '/api/v1/activity', about: 'The latest agent decisions in plain words.', params: { limit: '1 to 25 (default 10)' } },
  { path: '/api/v1/agent', about: "The trading agent: wallet, open positions, profit and loss, safety switches." },
  { path: '/api/v1/agent/trades', about: 'Every agent trade, newest first.', params: PAGE_PARAMS() },
  { path: '/api/v1/agent/decisions', about: 'Every buy and sell decision, including the ones refused.', params: PAGE_PARAMS() },
  { path: '/api/v1/wallets', about: 'The top Montra wallets the copy-trading check follows.' },
  { path: '/api/v1/escope/burns', about: '$ESCOPE buybacks and burns.', params: PAGE_PARAMS() },
  { path: '/api/v1/escope/settlements', about: 'The weekly profit settlements (60% buyback, 30% stays, 10% costs).', params: PAGE_PARAMS() },
  { path: '/api/v1/perps', about: 'Hyperliquid perps: hourly scores, calls and their outcomes, liquidations.' },
  { path: '/api/v1/elysium', about: 'Elysium chain overview: block, gas, HYPE price, total value locked, and when each part was last read.' },
  { path: '/api/v1/elysium/pools', about: 'Elysium DEX pools: price, liquidity, volume.', params: { sort: 'liquidity | volume | new (default liquidity)', limit: '1 to 100 (default 50)' } },
  { path: '/api/v1/elysium/lending', about: 'Elysium lending markets: supplied, borrowed, utilization, supply and borrow APY per asset.' },
  { path: '/api/v1/elysium/staking', about: 'Liquid staking and vaults on Elysium: exchange rate and total value.' },
  { path: '/api/v1/elysium/protocols', about: 'DeFi protocols on Elysium with their total value locked.' },
  {
    path: '/api/v1/elysium/wallets/{address}',
    about: 'Any Elysium wallet in one call: HYPE and token balances with USD values, staked HYPE (kHYPE), Kinlend lending positions, Montra launches and trades.',
  },
  {
    path: '/api/v1/elysium/wallets/{address}/transactions',
    about: "A wallet's latest transactions and token transfers, newest first.",
    params: { limit: '1 to 100 (default 25)', page: '1 to 50 (default 1)' },
  },
  {
    path: '/api/v1/elysium/score/{address}',
    about: 'The Elyscope Score of any Elysium token: 0 to 100, a grade, and every part with its points and reasons (contract, holders, liquidity, locks and burns, builder). Badge: /badge/{address}.svg',
  },
  {
    path: '/api/v1/elysium/tokens/{address}',
    about: 'Any ERC-20 token on Elysium in one call: name, symbol, decimals and supply read on chain, price, market cap, volume and pools, holder count and top 20 holders, Montra data, the lock and burn check (locks) and our scan when there is one. Each part names its source.',
  },
  {
    path: '/api/v1/elysium/locks/{address}',
    about:
      'Lock and burn check of any ERC-20 on Elysium: supply at the burn addresses, liquidity held for good by a verified launchpad lock (Montra, Ascend, Volta, PerpMe, Kleos v5, BoxaLocker) or burned v2 LP, per pool, with a summary (lockedLiquidityPct, earliestUnlockAt, burnedPct, lockedSupplyPct). Unknown is null, never 0.',
  },
  { path: '/api/v1/elysium/tokens/{address}/trades', about: "The latest trades of any Elysium token: Montra's for a Montra token, else its deepest pool's.", params: { limit: '1 to 100 (default 50)' } },
  {
    path: '/api/v1/elysium/launches',
    about: 'Every new token on the Elysium launchpads (Montra, Ascend, Volta, Boxa, ElysPump, Kleos, PerpMe) in one feed, newest first, with links and our scan result when Elyscope scanned it.',
    params: {
      launchpad: `all | ${LAUNCHPAD_IDS.join(' | ')} (default all)`,
      limit: '1 to 100 (default 50)',
      before: 'cursor: pass nextBefore of a page to get the next one',
    },
  },
  { path: '/api/v1/elysium/launchpads', about: 'The Elysium launchpads we index: contracts, how far we have read, launches in the last hour, day and week.' },
];

function PAGE_PARAMS(): Record<string, string> {
  return {
    limit: '1 to 500 (default 100)',
    before: 'id cursor: pass the last id of a page to get the next one',
    mode: 'live | dry_run | all (default: the mode the agent runs in)',
  };
}

function intParam(v: string | null, def: number, min: number, max: number): number {
  if (v === null || !/^\d{1,9}$/.test(v)) return def;
  return Math.min(max, Math.max(min, Number(v)));
}

function oneOf<T extends string>(v: string | null, allowed: readonly T[], def: T): T {
  return v !== null && (allowed as readonly string[]).includes(v) ? (v as T) : def;
}

function pageQuery(p: URLSearchParams): PageQuery {
  const mode = oneOf<ModeFilter>(p.get('mode'), ['live', 'dry_run', 'all'], currentMode());
  const b = p.get('before');
  return { mode, limit: intParam(p.get('limit'), 100, 1, 500), before: b !== null && /^\d{1,12}$/.test(b) && Number(b) > 0 ? Number(b) : null };
}

const pageKey = (q: PageQuery) => `mode=${q.mode}&limit=${q.limit}&before=${q.before ?? ''}`;

async function envelope(data: unknown | Promise<unknown>): Promise<unknown> {
  return { data: await data, meta: { generatedAt: now(), docs: API_DOCS_URL } };
}

/** The data of one Elysium snapshot part, or a 503 while it was never read yet. */
function elysiumPart(part: ElysiumPart): unknown {
  const snap = elysiumSnapshot(part);
  if (!snap) throw new ApiError(503, 'this data is still loading, try again in a minute');
  return snap;
}

const TOKEN_PATH = /^\/api\/v1\/tokens\/(0x[0-9a-fA-F]{40})\/?$/;
const WALLET_PATH = /^\/api\/v1\/elysium\/wallets\/([^/]{1,100})(\/transactions)?\/?$/;

/** A wallet lookup: a busy lookup budget answers 429. */
async function walletLookup<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (e) {
    if (e instanceof WalletBusyError) throw new ApiError(429, e.message);
    throw e;
  }
}
const SCORE_PATH = /^\/api\/v1\/elysium\/score\/(0x[0-9a-fA-F]{40})\/?$/;
const ELYSIUM_TOKEN_PATH = /^\/api\/v1\/elysium\/tokens\/(0x[0-9a-fA-F]{40})(\/trades)?\/?$/;
const ELYSIUM_LOCKS_PATH = /^\/api\/v1\/elysium\/locks\/(0x[0-9a-fA-F]{40})\/?$/;

/** True for any path under /api/v1 (known or not: unknown ones answer a JSON 404). */
export function isApiV1Path(path: string): boolean {
  return path === API_PREFIX || path === API_PREFIX + '/' || path.startsWith(API_PREFIX + '/');
}

/**
 * The cache key and builder of one /api/v1 request, or an ApiError (404 for an
 * unknown path). Builders return the full envelope.
 */
export function apiV1Request(rawPath: string, p: URLSearchParams): ApiRequest {
  const path = rawPath.length > 1 && rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath;
  const wrap = (key: string, build: () => unknown | Promise<unknown>): ApiRequest => ({ key, build: () => envelope(build()) });

  const tm = TOKEN_PATH.exec(rawPath);
  if (tm) {
    const token = tm[1]!.toLowerCase();
    return wrap(`${API_PREFIX}/tokens/${token}`, () => {
      const row = elysiumTokenRow(token);
      if (!row) throw new ApiError(404, 'this token was never scanned');
      return row;
    });
  }

  const wm = WALLET_PATH.exec(rawPath);
  if (wm) {
    const addr = wm[1]!;
    if (!WALLET_RE.test(addr)) throw new ApiError(400, 'not a wallet address: expected 0x and 40 hex characters');
    const wallet = addr.toLowerCase();
    if (wm[2]) {
      const limit = intParam(p.get('limit'), 25, 1, 100);
      const page = intParam(p.get('page'), 1, 1, 50);
      return wrap(`${API_PREFIX}/elysium/wallets/${wallet}/transactions?limit=${limit}&page=${page}`, () => walletLookup(() => walletTxJson(wallet, page, limit)));
    }
    return wrap(`${API_PREFIX}/elysium/wallets/${wallet}`, () => walletLookup(() => walletJson(wallet)));
  }

  // Any ERC-20 on Elysium, read on demand (src/api/tokens.ts caches and limits the reads).
  const sm = SCORE_PATH.exec(rawPath);
  if (sm) {
    const token = sm[1]!.toLowerCase();
    return wrap(`${API_PREFIX}/elysium/score/${token}`, () => scoreJson(token));
  }

  const em = ELYSIUM_TOKEN_PATH.exec(rawPath);
  if (em) {
    const token = em[1]!.toLowerCase();
    if (em[2]) {
      const limit = intParam(p.get('limit'), 50, 1, 100);
      return wrap(`${API_PREFIX}/elysium/tokens/${token}/trades?limit=${limit}`, () => tokenTradesJson(token, limit));
    }
    return wrap(`${API_PREFIX}/elysium/tokens/${token}`, () => tokenJson(token));
  }

  // The lock and burn check of any ERC-20 (src/api/sources/locks.ts caches it per token).
  const lm = ELYSIUM_LOCKS_PATH.exec(rawPath);
  if (lm) {
    const token = lm[1]!.toLowerCase();
    return wrap(`${API_PREFIX}/elysium/locks/${token}`, () => locksJson(token));
  }

  switch (path) {
    case API_PREFIX:
      return wrap(path, () => ({
        name: 'Elyscope API',
        version: 1,
        about: 'Free, read-only data on Elysium launches, builders, the Elyscope agent and Elysium DeFi. No key needed.',
        rateLimit: 'about 60 requests a minute per IP; answers are cached for a few seconds',
        unknown: 'A value we do not know is the string "unknown" (or null where noted), never 0.',
        times: 'unix seconds',
        endpoints: ENDPOINTS,
      }));
    case `${API_PREFIX}/launches`: {
      const status = oneOf<SignalsStatus>(p.get('status'), ['all', 'pass', 'signal', 'potential', 'trending', 'hot', 'safe'], 'pass');
      const chain = oneOf<SignalsChain>(p.get('chain'), ['all', 'elysium', 'hyperliquid'], 'all');
      const limit = intParam(p.get('limit'), 50, 1, 100);
      return wrap(`${path}?status=${status}&chain=${chain}&limit=${limit}`, () => {
        const j = signalsJson({ status, chain, limit });
        return { status: j.status, chain: j.chain, count: j.count, counts: j.chainCounts, launches: j.signals };
      });
    }
    case `${API_PREFIX}/builders`: {
      const limit = intParam(p.get('limit'), 100, 1, 100);
      return wrap(`${path}?limit=${limit}`, () => buildersJson(limit));
    }
    case `${API_PREFIX}/stats`:
      return wrap(path, () => ({ pulse: pulseJson(), counts: signalCounts(), lastHour: scannerSummary() }));
    case `${API_PREFIX}/activity`: {
      const limit = intParam(p.get('limit'), 10, 1, 25);
      return wrap(`${path}?limit=${limit}`, () => activityJson(limit));
    }
    case `${API_PREFIX}/agent`:
      return wrap(path, () => stateJson());
    case `${API_PREFIX}/agent/trades`: {
      const q = pageQuery(p);
      return wrap(`${path}?${pageKey(q)}`, () => tradesJson(q));
    }
    case `${API_PREFIX}/agent/decisions`: {
      const q = pageQuery(p);
      return wrap(`${path}?${pageKey(q)}`, () => decisionsJson(q));
    }
    case `${API_PREFIX}/wallets`:
      return wrap(path, () => topWalletsJson(20));
    case `${API_PREFIX}/escope/burns`: {
      const q = pageQuery(p);
      return wrap(`${path}?${pageKey(q)}`, () => burnsJson(q));
    }
    case `${API_PREFIX}/escope/settlements`: {
      const q = pageQuery(p);
      return wrap(`${path}?${pageKey(q)}`, () => settlementsJson(q));
    }
    case `${API_PREFIX}/perps`:
      return wrap(path, () => perpsJson());
    case `${API_PREFIX}/elysium`:
      return wrap(path, () => {
        const chain = elysiumPart('chain') as Record<string, unknown>;
        const tvl = elysiumSnapshot('protocols');
        const parts = (['chain', 'pools', 'newPools', 'lending', 'staking', 'protocols'] as const).map((part) => {
          const s = elysiumSnapshot(part);
          return { part, readAt: s ? s.readAt : null, stale: s ? s.stale : null };
        });
        return { ...chain, tvlUsd: tvl && typeof tvl.totalTvlUsd === 'number' ? tvl.totalTvlUsd : null, tvlSource: tvl ? tvl.source : null, parts };
      });
    case `${API_PREFIX}/elysium/pools`: {
      const sort = oneOf(p.get('sort'), ['liquidity', 'volume', 'new'] as const, 'liquidity');
      const limit = intParam(p.get('limit'), 50, 1, 100);
      return wrap(`${path}?sort=${sort}&limit=${limit}`, () => {
        const snap = elysiumPart(sort === 'new' ? 'newPools' : 'pools') as { pools: Array<Record<string, unknown>> } & Record<string, unknown>;
        const pools = [...snap.pools];
        if (sort === 'volume') pools.sort((a, b) => (Number(b.volume24hUsd) || 0) - (Number(a.volume24hUsd) || 0));
        else if (sort === 'liquidity') pools.sort((a, b) => (Number(b.liquidityUsd) || 0) - (Number(a.liquidityUsd) || 0));
        return { ...snap, sort, count: Math.min(limit, pools.length), pools: pools.slice(0, limit) };
      });
    }
    case `${API_PREFIX}/elysium/lending`:
      return wrap(path, () => elysiumPart('lending'));
    case `${API_PREFIX}/elysium/staking`:
      return wrap(path, () => elysiumPart('staking'));
    case `${API_PREFIX}/elysium/protocols`:
      return wrap(path, () => elysiumPart('protocols'));
    case `${API_PREFIX}/elysium/launches`: {
      const pad = oneOf<string>(p.get('launchpad'), ['all', ...LAUNCHPAD_IDS], 'all');
      const limit = intParam(p.get('limit'), 50, 1, 100);
      const before = parseCursor(p.get('before'));
      const cur = before ? `${before.block}-${before.logIndex}` : '';
      return wrap(`${path}?launchpad=${pad}&limit=${limit}&before=${cur}`, () => launchFeedJson({ launchpad: pad === 'all' ? null : pad, limit, before }));
    }
    case `${API_PREFIX}/elysium/launchpads`:
      return wrap(path, () => launchpadsJson());
    default:
      throw new ApiError(404, 'unknown endpoint, see /api/v1 for the list');
  }
}
