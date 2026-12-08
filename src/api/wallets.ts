/**
 * Any wallet on Elysium in one call: /api/v1/elysium/wallets/{address} and
 * /api/v1/elysium/wallets/{address}/transactions.
 *
 * These are on-demand lookups (not background snapshots), so:
 * - the address is checked first (0x and 40 hex characters);
 * - each answer is cached per address for 60 seconds (10 seconds when a part failed);
 * - concurrent lookups of the same thing share one read;
 * - at most LOOKUPS_PER_MIN uncached lookups a minute for everyone, then WalletBusyError;
 * - every outside call has a timeout, and each part has a deadline;
 * - a part that fails is null with a short note in `notes`, never a 500.
 * Values nobody gives stay null, never 0. Read-only: no key, no transaction.
 */
import { formatUnits, getAddress, parseAbi, type Address } from 'viem';
import { publicClient } from '../chain.js';
import { config } from '../config.js';
import { getWalletLaunchCount, getWalletTrades } from '../montra/api.js';
import { hypeUsd } from '../price.js';
import {
  explorerHypeBalance,
  explorerTokenBalances,
  explorerTokenTransfers,
  explorerTxList,
  type NormalTx,
  type TokenBalance,
  type TokenTransfer,
} from './sources/explorer.js';
import { MULTICALL3, readLendingPositions, type LendingPosition } from './sources/lending.js';
import { tokenPricesUsd } from './sources/prices.js';
import { hypePerKhype, KHYPE_ELYSIUM } from './sources/staking.js';

export const WALLET_RE = /^0x[0-9a-fA-F]{40}$/;
const CACHE_MS = 60_000;
const FAILED_CACHE_MS = 10_000;
const PART_DEADLINE_MS = 22_000;
export const LOOKUPS_PER_MIN = 30;
const CACHE_MAX = 2_000;

export class WalletBusyError extends Error {
  constructor() {
    super('too many new wallet lookups right now, try again in a minute');
  }
}

// ---------------------------------------------------------------------------
// cache, dedupe, lookup budget

const lookups: number[] = [];

function takeLookup(): void {
  const t = Date.now();
  while (lookups.length && t - lookups[0]! > 60_000) lookups.shift();
  if (lookups.length >= LOOKUPS_PER_MIN) throw new WalletBusyError();
  lookups.push(t);
}

interface Entry {
  at: number;
  ttl: number;
  data: unknown;
}
const cache = new Map<string, Entry>();
const inflight = new Map<string, Promise<unknown>>();

async function cachedLookup<T extends { notes: string[] }>(key: string, read: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.data as T;
  const pending = inflight.get(key);
  if (pending) return pending as Promise<T>;
  takeLookup();
  const p = read().then((data) => {
    if (cache.size >= CACHE_MAX) {
      for (const [k, v] of cache) if (Date.now() - v.at >= v.ttl) cache.delete(k);
      if (cache.size >= CACHE_MAX) cache.clear();
    }
    cache.set(key, { at: Date.now(), ttl: data.notes.length ? FAILED_CACHE_MS : CACHE_MS, data });
    return data;
  });
  inflight.set(key, p);
  try {
    return await p;
  } finally {
    inflight.delete(key);
  }
}

/** Tests only: forget the cache and the lookup budget. */
export function resetWalletLookupsForTest(): void {
  cache.clear();
  inflight.clear();
  lookups.length = 0;
}

/** The value of `p`, or a rejection after `ms`. */
function deadline<T>(p: Promise<T>, ms = PART_DEADLINE_MS): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  const timer = new Promise<never>((_, reject) => {
    t = setTimeout(() => reject(new Error('timed out')), ms);
    t.unref();
  });
  return Promise.race([p, timer]).finally(() => clearTimeout(t));
}

/** Settles a part: its value, or null plus a note. */
async function part<T>(name: string, p: () => Promise<T>, notes: string[]): Promise<T | null> {
  try {
    return await deadline(p());
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    notes.push(`${name}: not available right now (${why.slice(0, 80)})`);
    return null;
  }
}

const num = (s: string | null): number | null => {
  if (s === null) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};

// ---------------------------------------------------------------------------
// token balances: the explorer first, then on chain from the token transfers

const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)']);

/** Fallback: the tokens the wallet ever moved (tokentx), and balanceOf of each on chain in one multicall. */
export async function balancesFromTransfers(wallet: Address): Promise<{ tokens: TokenBalance[]; truncated: boolean }> {
  const transfers = await explorerTokenTransfers(wallet.toLowerCase(), 1, 1000);
  const seen = new Map<string, TokenTransfer['token']>();
  for (const t of transfers) if (!seen.has(t.token.address)) seen.set(t.token.address, t.token);
  const list = [...seen.values()].slice(0, 300);
  if (list.length === 0) return { tokens: [], truncated: false };
  const res = await publicClient.multicall({
    contracts: list.map((t) => ({ address: t.address as Address, abi: ERC20, functionName: 'balanceOf' as const, args: [wallet] as const })),
    multicallAddress: MULTICALL3,
    allowFailure: true,
  });
  const tokens: TokenBalance[] = [];
  list.forEach((t, i) => {
    const r = res[i];
    if (r?.status === 'success' && typeof r.result === 'bigint' && r.result > 0n) {
      tokens.push({ address: t.address, symbol: t.symbol, name: null, decimals: t.decimals, balanceRaw: r.result.toString(), explorerPriceUsd: null });
    }
  });
  return { tokens, truncated: transfers.length >= 1000 || seen.size > list.length };
}

async function readBalances(wallet: Address): Promise<{ tokens: TokenBalance[]; truncated: boolean; source: string }> {
  try {
    return { ...(await explorerTokenBalances(wallet.toLowerCase())), source: 'Elysium explorer (addresstokenbalance)' };
  } catch {
    return { ...(await balancesFromTransfers(wallet)), source: 'Elysium chain (balanceOf of every token in the wallet transfers)' };
  }
}

// ---------------------------------------------------------------------------
// the wallet

export interface WalletToken {
  address: string;
  symbol: string | null;
  name: string | null;
  decimals: number | null;
  balance: string | null;
  balanceRaw: string;
  priceUsd: number | null;
  priceSource: 'geckoterminal' | 'explorer' | null;
  valueUsd: number | null;
  /** True for kHYPE (Kinetiq staked HYPE). */
  stakedHype: boolean;
}

export interface WalletData {
  address: string;
  chainId: number;
  hype: { balance: string; balanceWei: string; priceUsd: number | null; valueUsd: number | null; source: string } | null;
  tokens: { source: string; count: number; truncated: boolean; unpriced: number; items: WalletToken[] } | null;
  staking: { protocol: 'Kinetiq'; token: 'kHYPE'; address: string; balance: string | null; hypePerToken: number | null; valueHype: number | null; valueUsd: number | null } | null;
  lending: { protocol: 'Kinlend'; source: string; note: string; positions: Array<LendingPosition & { suppliedUsd: number | null; borrowedUsd: number | null; collateralUsd: number | null }> } | null;
  montra: {
    launches: number | null;
    trades: { count: number; complete: boolean; buys: number; sells: number; tokens: number; lastTradeAt: number | null } | null;
    note: string;
  } | null;
  portfolio: { totalUsd: number | null; pricedItems: number; unpricedItems: number; note: string };
  notes: string[];
  readAt: number;
}

async function readWallet(wallet: Address): Promise<WalletData> {
  const notes: string[] = [];
  const lower = wallet.toLowerCase();
  const [hypeWei, balances, lending, launches, trades, hype, rate] = await Promise.all([
    part('hype balance', () => publicClient.getBalance({ address: wallet }).catch(() => explorerHypeBalance(lower)), notes),
    part('token balances', () => readBalances(wallet), notes),
    part('lending', () => readLendingPositions(wallet), notes),
    part('montra launches', async () => {
      const n = await getWalletLaunchCount(wallet);
      if (n === null) throw new Error('montra api did not answer');
      return n;
    }, notes),
    part('montra trades', async () => {
      const t = await getWalletTrades(wallet);
      if (t === null) throw new Error('montra api did not answer');
      return t;
    }, notes),
    hypeUsd().catch(() => null),
    hypePerKhype(),
  ]);
  const hypePrice = hype ? hype.usd : null;

  // Prices: GeckoTerminal for every token held and every lending token, the explorer's price as a fallback.
  const lendingTokens = (lending ?? []).flatMap((p) => [p.loanToken.address, p.collateralToken.address]);
  const priceAsk = [...(balances?.tokens ?? []).map((t) => t.address), ...lendingTokens];
  const pr = priceAsk.length ? await part('prices', () => tokenPricesUsd(priceAsk), notes) : { prices: new Map<string, number>(), notAsked: 0, error: null };
  if (pr?.error) notes.push(`prices: GeckoTerminal not available right now (${pr.error.slice(0, 80)})`);
  const explorerPrice = new Map((balances?.tokens ?? []).filter((t) => t.explorerPriceUsd !== null).map((t) => [t.address, t.explorerPriceUsd!]));
  const priceOf = (a: string): { usd: number | null; source: WalletToken['priceSource'] } => {
    const g = pr?.prices.get(a);
    if (g !== undefined) return { usd: g, source: 'geckoterminal' };
    const e = explorerPrice.get(a);
    return e !== undefined ? { usd: e, source: 'explorer' } : { usd: null, source: null };
  };

  let priced = 0;
  let unpriced = 0;
  let total = 0;
  const count = (v: number | null, sign = 1) => {
    if (v === null) unpriced++;
    else {
      priced++;
      total += sign * v;
    }
  };

  const hypeOut =
    hypeWei === null
      ? null
      : (() => {
          const balance = formatUnits(hypeWei, 18);
          const valueUsd = hypePrice === null ? null : Number(balance) * hypePrice;
          count(valueUsd);
          return { balance, balanceWei: hypeWei.toString(), priceUsd: hypePrice, valueUsd, source: hype ? `HYPE price: ${hype.source}` : 'HYPE price unknown' };
        })();

  const items: WalletToken[] = (balances?.tokens ?? []).map((t) => {
    const balance = t.decimals === null ? null : formatUnits(BigInt(t.balanceRaw), t.decimals);
    const p = priceOf(t.address);
    const amount = num(balance);
    const valueUsd = p.usd !== null && amount !== null ? amount * p.usd : null;
    count(valueUsd);
    return { address: t.address, symbol: t.symbol, name: t.name, decimals: t.decimals, balance, balanceRaw: t.balanceRaw, priceUsd: p.usd, priceSource: p.source, valueUsd, stakedHype: t.address === KHYPE_ELYSIUM.toLowerCase() };
  });
  items.sort((a, b) => (b.valueUsd ?? -1) - (a.valueUsd ?? -1));

  const kh = balances ? (items.find((t) => t.stakedHype) ?? null) : null;
  // Not in a complete list means none held; not in a cut-off list means unknown.
  const khAmount = kh ? num(kh.balance) : balances?.truncated ? null : 0;
  const staking = !balances
    ? null
    : {
        protocol: 'Kinetiq' as const,
        token: 'kHYPE' as const,
        address: KHYPE_ELYSIUM.toLowerCase(),
        balance: kh ? kh.balance : khAmount === 0 ? '0' : null,
        hypePerToken: rate,
        valueHype: khAmount === 0 ? 0 : khAmount === null || rate === null ? null : khAmount * rate,
        valueUsd: khAmount === 0 ? 0 : khAmount === null || rate === null || hypePrice === null ? null : khAmount * rate * hypePrice,
      };
  if (balances && rate === null && kh) notes.push('staking: the kHYPE rate is not available right now');

  const positions = (lending ?? []).map((p) => {
    const loanP = priceOf(p.loanToken.address).usd;
    const collP = priceOf(p.collateralToken.address).usd;
    const usd = (amount: string | null, price: number | null) => {
      const a = num(amount);
      if (a === null) return null;
      if (a === 0) return 0;
      return price === null ? null : a * price;
    };
    const suppliedUsd = usd(p.supplied, loanP);
    const borrowedUsd = usd(p.borrowed, loanP);
    const collateralUsd = usd(p.collateral, collP);
    if (p.supplied !== '0') count(suppliedUsd);
    if (p.collateral !== '0') count(collateralUsd);
    if (p.borrowed !== '0') count(borrowedUsd, -1);
    return { ...p, suppliedUsd, borrowedUsd, collateralUsd };
  });

  const montra =
    launches === null && trades === null
      ? null
      : {
          launches,
          trades:
            trades === null
              ? null
              : {
                  count: trades.length,
                  complete: trades.length < 100,
                  buys: trades.filter((t) => t.side === 'buy').length,
                  sells: trades.filter((t) => t.side === 'sell').length,
                  tokens: new Set(trades.map((t) => t.token).filter(Boolean)).size,
                  lastTradeAt: trades.reduce<number | null>((m, t) => (t.timestamp !== null && (m === null || t.timestamp > m) ? t.timestamp : m), null),
                },
          note: 'Montra keeps the last 100 trades of a wallet: when complete is false the counts cover those 100 only. Realized profit is left out: it cannot be worked out exactly from this data (tokens can come in by transfer, and older trades are not listed).',
        };

  const anyPart = hypeOut !== null || balances !== null || lending !== null;
  return {
    address: lower,
    chainId: config.chainId,
    hype: hypeOut,
    tokens: balances ? { source: balances.source, count: items.length, truncated: balances.truncated, unpriced: items.filter((t) => t.valueUsd === null).length, items } : null,
    staking,
    lending: lending === null ? null : { protocol: 'Kinlend', source: 'Elysium chain (Kinlend, Morpho Blue), position(id, user) per market', note: 'Amounts are in token units, as of each market\'s last update (interest since then is not added).', positions },
    montra,
    portfolio: {
      totalUsd: anyPart && priced > 0 ? total : null,
      pricedItems: priced,
      unpricedItems: unpriced,
      note: 'Sum of the known USD values only: HYPE, tokens held, and Kinlend supply and collateral minus borrow. Items without a price are left out of the total and counted in unpricedItems.',
    },
    notes,
    readAt: Math.floor(Date.now() / 1000),
  };
}

/** The wallet overview (throws WalletBusyError when the lookup budget is used up). */
export async function walletJson(address: string): Promise<WalletData> {
  if (!WALLET_RE.test(address)) throw new Error('bad address');
  const wallet = getAddress(address.toLowerCase());
  return cachedLookup(`w:${wallet.toLowerCase()}`, () => readWallet(wallet));
}

export interface WalletTxData {
  address: string;
  page: number;
  limit: number;
  source: string;
  transactions: NormalTx[] | null;
  tokenTransfers: TokenTransfer[] | null;
  notes: string[];
  readAt: number;
}

/** One page of the wallet's normal transactions and token transfers, newest first. */
export async function walletTxJson(address: string, page: number, limit: number): Promise<WalletTxData> {
  if (!WALLET_RE.test(address)) throw new Error('bad address');
  const lower = address.toLowerCase();
  return cachedLookup(`t:${lower}:${page}:${limit}`, async () => {
    const notes: string[] = [];
    const [transactions, tokenTransfers] = await Promise.all([
      part('transactions', () => explorerTxList(lower, page, limit), notes),
      part('token transfers', () => explorerTokenTransfers(lower, page, limit), notes),
    ]);
    return { address: lower, page, limit, source: 'Elysium explorer (txlist, tokentx)', transactions, tokenTransfers, notes, readAt: Math.floor(Date.now() / 1000) };
  });
}
