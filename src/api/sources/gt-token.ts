/**
 * One token's market from GeckoTerminal's free API (network "elysium"), for the
 * on-demand /api/v1/elysium/tokens/{address} lookups. Every call goes through
 * gtFetch with a reserve, so the background readers keep their budget.
 *
 * - /tokens/{addr}?include=top_pools: price, FDV, market cap, 24h volume, total
 *   liquidity and the top 3 pools, in one call.
 * - /tokens/{addr}/pools: up to 20 pools, only when the budget has room to spare.
 * - /pools/{pool}/trades: the latest trades of one pool (up to 300).
 * Checked 2026-12-08. A number GeckoTerminal does not give stays null.
 */
import { gtFetch } from './gt-gate.js';
import { mapPool, type PoolOut } from './geckoterminal.js';

const NET = '/networks/elysium';
/** Calls kept free for the background readers. */
export const GT_RESERVE = 8;
/** The optional second call (more pools) only runs while more than this is left. */
const GT_RESERVE_EXTRA = 11;

function n(v: unknown): number | null {
  const x = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(x) ? x : null;
}

export interface TokenPool {
  address: string;
  name: string | null;
  dex: string | null;
  baseToken: string | null;
  quoteToken: string | null;
  liquidityUsd: number | null;
  volume24hUsd: number | null;
  /** 24h change of the pool's base token price. */
  baseTokenPriceChange24hPct: number | null;
  createdAt: number | null;
  url: string;
}

export interface TokenMarket {
  priceUsd: number | null;
  /** GeckoTerminal's market cap; for coins listed on CoinGecko it can count every chain. */
  marketCapUsd: number | null;
  fdvUsd: number | null;
  volume24hUsd: number | null;
  priceChange24hPct: number | null;
  liquidityUsd: number | null;
  coingeckoId: string | null;
  pools: TokenPool[];
}

const toPool = (p: PoolOut): TokenPool => ({
  address: p.address,
  name: p.name,
  dex: p.dex,
  baseToken: p.baseToken,
  quoteToken: p.quoteToken,
  liquidityUsd: p.liquidityUsd,
  volume24hUsd: p.volume24hUsd,
  baseTokenPriceChange24hPct: p.priceChange24hPct,
  createdAt: p.createdAt,
  url: p.url,
});

/** True when gtFetch failed with a 404: GeckoTerminal does not list the token. */
export const isGtNotFound = (e: unknown): boolean => e instanceof Error && /: http 404$/.test(e.message);

/** Pure: the token answer (with included top pools) plus an optional longer pool list. */
export function mapTokenMarket(token: string, raw: unknown, poolsRaw: unknown = null): TokenMarket | null {
  const j = raw as { data?: { attributes?: Record<string, unknown> }; included?: unknown[] } | null;
  const a = j?.data?.attributes;
  if (!a || typeof a.address !== 'string' || a.address.toLowerCase() !== token) return null;
  const extra = (poolsRaw as { data?: unknown[] } | null)?.data;
  const list = Array.isArray(extra) && extra.length ? extra : Array.isArray(j.included) ? j.included.filter((i) => (i as { type?: unknown })?.type === 'pool') : [];
  const seen = new Set<string>();
  const pools: PoolOut[] = [];
  for (const raw of list) {
    const p = mapPool(raw);
    if (p && !seen.has(p.address)) {
      seen.add(p.address);
      pools.push(p);
    }
  }
  pools.sort((x, y) => (y.liquidityUsd ?? -1) - (x.liquidityUsd ?? -1));
  // The 24h change of the token itself: from its deepest pool where it is the base token.
  const asBase = pools.find((p) => p.baseToken === token && p.priceChange24hPct !== null);
  const vol = (a.volume_usd ?? {}) as Record<string, unknown>;
  return {
    priceUsd: n(a.price_usd),
    marketCapUsd: n(a.market_cap_usd),
    fdvUsd: n(a.fdv_usd),
    volume24hUsd: n(vol.h24),
    priceChange24hPct: asBase ? asBase.priceChange24hPct : null,
    liquidityUsd: n(a.total_reserve_in_usd),
    coingeckoId: typeof a.coingecko_coin_id === 'string' ? a.coingecko_coin_id.slice(0, 80) : null,
    pools: pools.slice(0, 20).map(toPool),
  };
}

/** The token's market, or null when GeckoTerminal does not list it. Throws when GeckoTerminal fails or is busy. */
export async function readTokenMarket(token: string): Promise<TokenMarket | null> {
  if (!/^0x[0-9a-f]{40}$/.test(token)) throw new Error('bad address');
  let raw: unknown;
  try {
    raw = await gtFetch(`${NET}/tokens/${token}?include=top_pools`, { reserve: GT_RESERVE });
  } catch (e) {
    if (isGtNotFound(e)) return null;
    throw e;
  }
  const pools = await gtFetch(`${NET}/tokens/${token}/pools?page=1`, { reserve: GT_RESERVE_EXTRA }).catch(() => null);
  return mapTokenMarket(token, raw, pools);
}

export interface PoolTrade {
  time: number | null;
  side: 'buy' | 'sell';
  tokenAmount: string | null;
  quoteToken: string | null;
  quoteAmount: string | null;
  usd: number | null;
  wallet: string | null;
  tx: string;
  block: number | null;
}

/** Pure: one GeckoTerminal trade, seen from `token` (a buy receives it, a sell gives it). Null when the trade does not involve it. */
export function mapPoolTrade(token: string, raw: unknown): PoolTrade | null {
  const a = (raw as { attributes?: Record<string, unknown> } | null)?.attributes;
  if (!a || typeof a.tx_hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(a.tx_hash)) return null;
  const from = typeof a.from_token_address === 'string' ? a.from_token_address.toLowerCase() : null;
  const to = typeof a.to_token_address === 'string' ? a.to_token_address.toLowerCase() : null;
  const side = to === token ? 'buy' : from === token ? 'sell' : null;
  if (!side) return null;
  const amt = (v: unknown) => (typeof v === 'string' && /^\d{1,60}(\.\d{1,60})?$/.test(v) ? v : null);
  const t = typeof a.block_timestamp === 'string' ? Date.parse(a.block_timestamp) : NaN;
  const wallet = typeof a.tx_from_address === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a.tx_from_address) ? a.tx_from_address.toLowerCase() : null;
  return {
    time: Number.isFinite(t) ? Math.floor(t / 1000) : null,
    side,
    tokenAmount: amt(side === 'buy' ? a.to_token_amount : a.from_token_amount),
    quoteToken: side === 'buy' ? from : to,
    quoteAmount: amt(side === 'buy' ? a.from_token_amount : a.to_token_amount),
    usd: n(a.volume_in_usd),
    wallet,
    tx: a.tx_hash.toLowerCase(),
    block: n(a.block_number),
  };
}

/** The latest trades of one pool that involve `token`, newest first. Throws when GeckoTerminal fails or is busy. */
export async function readPoolTrades(pool: string, token: string): Promise<PoolTrade[]> {
  if (!/^0x[0-9a-f]{40}([0-9a-f]{24})?$/.test(pool) || !/^0x[0-9a-f]{40}$/.test(token)) throw new Error('bad address');
  const j = await gtFetch<{ data?: unknown[] }>(`${NET}/pools/${pool}/trades`, { reserve: GT_RESERVE });
  if (!Array.isArray(j.data)) throw new Error('geckoterminal trades: no data');
  return j.data.map((r) => mapPoolTrade(token, r)).filter((x): x is PoolTrade => x !== null);
}
