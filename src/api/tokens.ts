/**
 * Any ERC-20 token on Elysium, on demand: /api/v1/elysium/tokens/{address} and
 * /api/v1/elysium/tokens/{address}/trades.
 *
 * The address comes from the URL, so every lookup is guarded:
 * - the address must be 0x + 40 hex before it is used anywhere;
 * - each part (token, market, holders, Montra, trades) is cached per address
 *   (about 60 s for market and trades, 10 minutes for the token and holders),
 *   a failed read only for a few seconds;
 * - concurrent lookups of one part share one read;
 * - at most NEW_LOOKUPS_PER_MIN addresses that are not cached start reads in any minute;
 * - every read has a time limit: a request waits at most a few seconds for a part,
 *   then answers without it (the read goes on and fills the cache for the next one).
 * A part whose source is busy or down is null, and `sources` says why. Never a 500
 * for a source problem; a 404 only when the chain says the address is not an ERC-20.
 * Read-only: no key, no wallet, no transaction.
 */
import { formatUnits, HttpRequestError, parseAbi, TimeoutError, BaseError, type Address } from 'viem';
import { addressUrl, publicClient } from '../chain.js';
import { config } from '../config.js';
import { errMsg } from '../log.js';
import { getHolders, getToken, getTradesPage, type ApiHolders, type ApiToken } from '../montra/api.js';
import { elysiumTokenRow } from '../web/data.js';
import { readHolderCount, readTopHolders } from './sources/explorer-holders.js';
import { readLocks, type LockReport } from './sources/locks.js';
import { GtBusyError } from './sources/gt-gate.js';
import { readPoolTrades, readTokenMarket, type PoolTrade, type TokenMarket } from './sources/gt-token.js';
import { ApiError } from './v1.js';

export const ADDRESS_RE = /^0x[0-9a-f]{40}$/;

const MIN = 60_000;
const TTL = { token: 10 * MIN, market: MIN, holders: 10 * MIN, montra: 10 * MIN, montraMissing: MIN, trades: MIN, locks: MIN, failed: 15_000 } as const;
/** How long a request waits for the token read, then for the other parts together. */
const WAIT_TOKEN_MS = 4_000;
const WAIT_PART_MS = 5_000;
/** The lock check reads many pools one explorer call at a time: its own route waits longer. */
const WAIT_LOCKS_MS = 20_000;
export const NEW_LOOKUPS_PER_MIN = 30;
const MAX_ENTRIES = 4_000;
const TOP_HOLDERS = 20;

// ---------------------------------------------------------------------------
// A small per-key cache with shared in-flight reads and a wait limit.

type Result<T> = { ok: true; value: T; at: number } | { ok: false; error: string; at: number };

interface Entry {
  result: Result<unknown>;
  until: number;
}

const store = new Map<string, Entry>();
const inflight = new Map<string, Promise<Result<unknown>>>();
const lookups: number[] = [];

function remember(key: string, result: Result<unknown>, ttlMs: number): void {
  store.delete(key);
  store.set(key, { result, until: Date.now() + ttlMs });
  while (store.size > MAX_ENTRIES) store.delete(store.keys().next().value!);
}

function plainError(e: unknown): string {
  if (e instanceof GtBusyError) return 'busy: the free GeckoTerminal budget is used up for this minute, try again shortly';
  if (/^geckoterminal .*: http 429$/.test(errMsg(e))) return 'busy: GeckoTerminal is rate limiting, try again shortly';
  return errMsg(e).split('\n')[0]!.slice(0, 160);
}

/**
 * The cached result of `key`, or a new read of it. Waits at most `waitMs`; past
 * that the answer is a timeout error, while the read goes on and is cached when it ends.
 */
async function part<T>(key: string, waitMs: number, ttl: (v: T) => number, read: () => Promise<T>): Promise<Result<T>> {
  const hit = store.get(key);
  if (hit && hit.until > Date.now()) return hit.result as Result<T>;
  let p = inflight.get(key) as Promise<Result<T>> | undefined;
  if (!p) {
    p = (async (): Promise<Result<T>> => {
      try {
        const value = await read();
        const r: Result<T> = { ok: true, value, at: Math.floor(Date.now() / 1000) };
        remember(key, r, ttl(value));
        return r;
      } catch (e) {
        const r: Result<T> = { ok: false, error: plainError(e), at: Math.floor(Date.now() / 1000) };
        remember(key, r, TTL.failed);
        return r;
      } finally {
        inflight.delete(key);
      }
    })();
    inflight.set(key, p);
  }
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<Result<T>>((ok) => {
    timer = setTimeout(() => ok({ ok: false, error: `no answer within ${Math.round(waitMs / 1000)} s, try again shortly`, at: Math.floor(Date.now() / 1000) }), waitMs);
    timer.unref();
  });
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Counts a lookup of an address that is not cached; a 429 past the per-minute cap. */
function admit(token: string): void {
  const key = `token:${token}`;
  const hit = store.get(key);
  if ((hit && hit.until > Date.now()) || inflight.has(key)) return;
  const t = Date.now();
  while (lookups.length && t - lookups[0]! > MIN) lookups.shift();
  if (lookups.length >= NEW_LOOKUPS_PER_MIN) throw new ApiError(429, 'too many new token lookups right now, try again in a minute');
  lookups.push(t);
}

/** Tests only: forget every cached part and the lookup count. */
export function resetTokenCacheForTest(): void {
  store.clear();
  inflight.clear();
  lookups.length = 0;
}

/** A strict, lowercase token address from the URL, or a 404. */
export function tokenAddress(raw: string): string {
  const a = raw.toLowerCase();
  if (!ADDRESS_RE.test(a)) throw new ApiError(404, 'not a token address (0x and 40 hex characters)');
  return a;
}

// ---------------------------------------------------------------------------
// The parts

const ERC20 = parseAbi([
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function totalSupply() view returns (uint256)',
]);

type TokenRead = { erc20: true; name: string | null; symbol: string | null; decimals: number; totalSupply: bigint } | { erc20: false; reason: string };

/** A network problem (rethrown) rather than a call the contract refused (null). */
function isTransport(e: unknown): boolean {
  if (!(e instanceof BaseError)) return false;
  return !!e.walk((x) => x instanceof HttpRequestError || x instanceof TimeoutError);
}

async function readOr<T>(p: Promise<T>): Promise<T | null> {
  try {
    return await p;
  } catch (e) {
    if (isTransport(e)) throw e;
    return null;
  }
}

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64) : null);

async function readToken(token: string): Promise<TokenRead> {
  const address = token as Address;
  const code = await publicClient.getCode({ address });
  if (!code || code === '0x') return { erc20: false, reason: 'no contract at this address on Elysium' };
  const [totalSupply, decimals, name, symbol] = await Promise.all([
    readOr(publicClient.readContract({ address, abi: ERC20, functionName: 'totalSupply' })),
    readOr(publicClient.readContract({ address, abi: ERC20, functionName: 'decimals' })),
    readOr(publicClient.readContract({ address, abi: ERC20, functionName: 'name' })),
    readOr(publicClient.readContract({ address, abi: ERC20, functionName: 'symbol' })),
  ]);
  if (typeof totalSupply !== 'bigint' || typeof decimals !== 'number' || decimals > 77) return { erc20: false, reason: 'this contract is not an ERC-20 token (no totalSupply or decimals)' };
  return { erc20: true, name: text(name), symbol: text(symbol), decimals, totalSupply };
}

const tokenPart = (token: string) =>
  part<TokenRead>(`token:${token}`, WAIT_TOKEN_MS, (v) => (v.erc20 ? TTL.token : TTL.market), () => readToken(token));

const montraPart = (token: string) =>
  part<ApiToken | null>(`montra:${token}`, WAIT_PART_MS, (v) => (v ? TTL.montra : TTL.montraMissing), () => getToken(token as Address));

const marketPart = (token: string) => part<TokenMarket | null>(`market:${token}`, WAIT_PART_MS, () => TTL.market, () => readTokenMarket(token));

/** The lock and burn check (src/api/sources/locks.ts, cached there for 5 minutes), fed the market read above. */
const locksPart = (token: string, mk: Result<TokenMarket | null>, waitMs: number) =>
  part<LockReport>(`locks:${token}`, waitMs, () => TTL.locks, () => readLocks(token, mk.ok ? { market: mk.value } : { marketError: mk.error }));

const LOCKS = 'Elysium chain (launchpad lock contracts, Uniswap v4 PoolManager, burn addresses), see /api/v1/elysium/locks/{address}';

const EXPLORER = 'Elysium explorer API (elysium.kinetiq.xyz/api)';
const MONTRA = 'Montra API (api.montramarkets.xyz)';

interface HolderOut {
  address: string;
  /** Balance in token units (a decimal string), null when unknown. */
  balance: string | null;
  sharePct: number | null;
  isContract: boolean | null;
}

interface ExplorerHolders {
  count: number | null;
  top: HolderOut[] | null;
  errors: string[];
}

async function readExplorerHolders(token: string, decimals: number | null, supply: bigint | null): Promise<ExplorerHolders> {
  const [count, top] = await Promise.allSettled([readHolderCount(token), readTopHolders(token, TOP_HOLDERS, decimals, supply)]);
  const out: ExplorerHolders = { count: null, top: null, errors: [] };
  if (count.status === 'fulfilled') out.count = count.value;
  else out.errors.push(`count: ${plainError(count.reason)}`);
  if (top.status === 'fulfilled') out.top = top.value;
  else out.errors.push(`top holders: ${plainError(top.reason)}`);
  if (out.count === null && out.top === null) throw new Error(out.errors.join('; ') || 'no holder data');
  return out;
}

const explorerHoldersPart = (token: string, t: TokenRead | null) =>
  part<ExplorerHolders>(
    `holders:${token}`,
    WAIT_PART_MS,
    // Shares need the token read: without it, or with a half answer, read again soon.
    (v) => (v.errors.length || !t ? TTL.market : TTL.holders),
    () => readExplorerHolders(token, t && t.erc20 ? t.decimals : null, t && t.erc20 ? t.totalSupply : null),
  );

const montraHoldersPart = (token: string) =>
  part<ApiHolders | null>(`montra-holders:${token}`, WAIT_PART_MS, () => TTL.holders, async () => {
    const h = await getHolders(token as Address);
    if (!h) throw new Error('Montra holders did not answer');
    return h;
  });

/** The explorer's numbers first; Montra's for a Montra token where the explorer did not answer. */
function holdersJson(eh: Result<ExplorerHolders>, mh: Result<ApiHolders | null> | null, decimals: number | null) {
  const ex = eh.ok ? eh.value : null;
  const m = mh && mh.ok ? mh.value : null;
  let count = ex ? ex.count : null;
  let countSource: string | null = count !== null ? EXPLORER : null;
  let top: HolderOut[] | null = ex ? ex.top : null;
  let topSource: string | null = top !== null ? `${EXPLORER}, share of the total supply` : null;
  if (m && count === null && m.count !== null) {
    count = m.count;
    countSource = MONTRA;
  }
  if (m && top === null) {
    top = m.top.slice(0, TOP_HOLDERS).map((h) => ({
      address: h.address.toLowerCase(),
      balance: h.balance !== null && decimals !== null ? formatUnits(BigInt(h.balance), decimals) : null,
      sharePct: h.pct,
      isContract: h.isPool ? true : null,
    }));
    topSource = `${MONTRA}, share of the circulating supply, pool left out`;
  }
  const errors = [...(ex ? ex.errors : []), ...(!eh.ok ? [`explorer: ${eh.error}`] : []), ...(mh && !mh.ok ? [`montra: ${mh.error}`] : [])];
  const data =
    count === null && top === null
      ? null
      : { count, top, montra: m ? { count: m.count, top10Pct: m.top10Pct, inPoolPct: m.inPoolPct, creatorPct: m.creatorPct } : null };
  const source = [countSource && `count: ${countSource}`, topSource && `top holders: ${topSource}`, m && `montra: ${MONTRA}`].filter(Boolean).join('; ') || EXPLORER;
  return { data, note: { source, readAt: eh.at, error: errors.join('; ') || null } };
}

// ---------------------------------------------------------------------------
// The answers

interface SourceNote {
  source: string;
  readAt: number | null;
  error: string | null;
}

const note = (source: string, r: Result<unknown> | null, error: string | null = null): SourceNote => ({
  source,
  readAt: r ? r.at : null,
  error: error ?? (r && !r.ok ? r.error : null),
});

/** The token read, or a 404 when the chain says it is not an ERC-20. Null when the chain did not answer. */
async function requireToken(token: string): Promise<{ r: Result<TokenRead>; t: Extract<TokenRead, { erc20: true }> | null }> {
  admit(token);
  const r = await tokenPart(token);
  if (r.ok && !r.value.erc20) throw new ApiError(404, r.value.reason);
  return { r, t: r.ok && r.value.erc20 ? r.value : null };
}

function montraJson(m: ApiToken) {
  return {
    name: m.name,
    symbol: m.symbol,
    creator: m.creator,
    launchedAt: m.launchedAt,
    stage: m.stage,
    poolId: m.poolId,
    quote: m.quote ? { address: m.quote.address, symbol: m.quote.symbol, usd: m.quote.usd } : null,
    priceUsd: m.priceUsd,
    marketCapUsd: m.marketCapUsd,
    holders: m.holders,
    swaps: m.swaps,
    website: m.links.website,
    twitter: m.links.twitter,
    telegram: m.links.telegram,
    github: m.links.github,
  };
}

function scanned(token: string): unknown {
  try {
    return elysiumTokenRow(token);
  } catch {
    return null;
  }
}

/** Everything about one ERC-20 token on Elysium, in one answer. */
export async function tokenJson(raw: string) {
  const token = tokenAddress(raw);
  const { r: tr, t } = await requireToken(token);
  const [mr, mk, eh] = await Promise.all([montraPart(token), marketPart(token), explorerHoldersPart(token, t)]);
  const montra = mr.ok ? mr.value : null;
  // Montra's holder view (pool left out) only for a Montra token, once we know it is one;
  // the lock check alongside it, fed the market read.
  const [mh, lk] = await Promise.all([montra ? montraHoldersPart(token) : null, locksPart(token, mk, WAIT_PART_MS)]);
  const holders = holdersJson(eh, mh, t ? t.decimals : null);
  const market = mk.ok ? mk.value : null;
  return {
    address: token,
    chainId: config.chainId,
    token: t ? { name: t.name, symbol: t.symbol, decimals: t.decimals, totalSupply: t.totalSupply.toString(), totalSupplyUnits: formatUnits(t.totalSupply, t.decimals) } : null,
    market,
    holders: holders.data,
    montra: montra ? montraJson(montra) : null,
    elyscope: scanned(token),
    locks: lk.ok ? lk.value : null,
    links: {
      explorer: addressUrl(token),
      geckoterminal: market ? `https://www.geckoterminal.com/elysium/tokens/${token}` : null,
      montra: montra ? `https://montramarkets.xyz/token/${token}` : null,
    },
    sources: {
      token: note('Elysium RPC (name, symbol, decimals, totalSupply read on chain)', tr),
      market: note('GeckoTerminal (geckoterminal.com), network elysium', mk, mk.ok && mk.value === null ? 'not listed on GeckoTerminal' : null),
      holders: holders.note,
      montra: note(MONTRA, mr, mr.ok && mr.value === null ? 'not a Montra token (or Montra did not answer)' : null),
      elyscope: { source: 'Elyscope scan (our own database), null when we never scanned this token', readAt: null, error: null },
      locks: note(LOCKS, lk),
    },
  };
}

/** The lock and burn check of one ERC-20 on Elysium: /api/v1/elysium/locks/{address}. */
export async function locksJson(raw: string) {
  const token = tokenAddress(raw);
  await requireToken(token);
  const mk = await marketPart(token);
  const lk = await locksPart(token, mk, WAIT_LOCKS_MS);
  if (!lk.ok) throw new ApiError(503, `the lock check did not finish: ${lk.error}`);
  return lk.value;
}

interface TradeOut {
  time: number | null;
  side: 'buy' | 'sell';
  tokenAmount: string | null;
  quoteToken: string | null;
  quoteSymbol: string | null;
  quoteAmount: string | null;
  usd: number | null;
  wallet: string | null;
  tx: string;
  txUrl: string;
}

const txUrl = (h: string) => `https://elysium.kinetiq.xyz/explorer/tx/${h}`;

async function readMontraTrades(token: string, m: ApiToken, decimals: number | null): Promise<TradeOut[]> {
  const rows = await getTradesPage(token as Address, null, 100);
  if (!rows) throw new Error('Montra trades did not answer');
  const q = m.quote;
  return rows.map((x) => {
    const quoteAmount = x.quoteAmount !== null && q ? formatUnits(BigInt(x.quoteAmount), q.decimals) : null;
    return {
      time: x.timestamp,
      side: x.side,
      tokenAmount: x.tokenAmount !== null && decimals !== null ? formatUnits(BigInt(x.tokenAmount), decimals) : null,
      quoteToken: q ? q.address : null,
      quoteSymbol: q ? q.symbol : null,
      quoteAmount,
      usd: quoteAmount !== null && q && q.usd !== null ? Number(quoteAmount) * q.usd : null,
      wallet: x.trader,
      tx: x.txHash,
      txUrl: txUrl(x.txHash),
    };
  });
}

const fromPool = (x: PoolTrade): TradeOut => ({ ...x, quoteSymbol: null, txUrl: txUrl(x.tx) });

/** The latest trades of a token: Montra's for a Montra token, else its deepest GeckoTerminal pool's. */
export async function tokenTradesJson(raw: string, limit: number) {
  const token = tokenAddress(raw);
  const { t } = await requireToken(token);
  const mr = await montraPart(token);
  const montra = mr.ok ? mr.value : null;
  let source: string;
  let pool: string | null = null;
  let tr: Result<TradeOut[]>;
  let usdNote: string;
  if (montra) {
    source = MONTRA;
    usdNote = "usd is the quote amount at the quote token's current USD price (from Montra), not the price at the time of the trade";
    tr = await part(`trades:${token}`, WAIT_PART_MS, () => TTL.trades, () => readMontraTrades(token, montra, t ? t.decimals : null));
  } else {
    source = 'GeckoTerminal (geckoterminal.com), the deepest pool of the token';
    usdNote = 'usd is the trade value GeckoTerminal reports';
    const mk = await marketPart(token);
    if (!mk.ok) tr = { ok: false, error: `market: ${mk.error}`, at: mk.at };
    else if (!mk.value || !mk.value.pools.length) tr = { ok: false, error: 'no pool found for this token on GeckoTerminal', at: mk.at };
    else {
      const p = mk.value.pools[0]!.address;
      pool = p;
      tr = await part(`trades:${token}`, WAIT_PART_MS, () => TTL.trades, async () => (await readPoolTrades(p, token)).slice(0, 100).map(fromPool));
    }
  }
  const trades = tr.ok ? tr.value.slice(0, limit) : null;
  return {
    address: token,
    symbol: t ? t.symbol : null,
    pool,
    count: trades ? trades.length : null,
    trades,
    source: { source, readAt: tr.at, error: tr.ok ? null : tr.error, note: usdNote },
  };
}
