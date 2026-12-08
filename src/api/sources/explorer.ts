/**
 * The Elysium explorer's Etherscan-style API (https://elysium.kinetiq.xyz/api), free
 * and keyless. Checked on 2026-12-08: account/balance, account/addresstokenbalance
 * (every token with a balance, paged), account/tokentx, account/txlist and
 * account/tokenbalance answer; account/tokenlist does not exist there. The /api/v2
 * REST sits behind a Vercel checkpoint and is not used.
 *
 * Every call has a timeout and no retry; a failure throws (the caller turns it into
 * null plus a note). "No ... found" with an empty list is an empty answer, not an error.
 */
import { formatUnits } from 'viem';

export const EXPLORER_API = 'https://elysium.kinetiq.xyz/api';
const TIMEOUT_MS = 12_000;
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const UINT_RE = /^\d{1,78}$/;

type Row = Record<string, unknown>;

/** One explorer call: the `result` list, [] for "No ... found", throws on anything else. */
export async function explorerList(params: Record<string, string | number>): Promise<Row[]> {
  const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();
  const r = await fetch(`${EXPLORER_API}?${qs}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!r.ok) throw new Error(`explorer ${String(params.action)}: http ${r.status}`);
  const j = (await r.json()) as { status?: unknown; message?: unknown; result?: unknown };
  if (Array.isArray(j.result)) {
    if (j.status === '1') return j.result.filter((x): x is Row => typeof x === 'object' && x !== null);
    if (typeof j.message === 'string' && /^no .*found/i.test(j.message)) return [];
  }
  throw new Error(`explorer ${String(params.action)}: ${typeof j.message === 'string' ? j.message.slice(0, 80) : 'bad answer'}`);
}

/** The native HYPE balance in wei from the explorer (the RPC is the first choice). */
export async function explorerHypeBalance(address: string): Promise<bigint> {
  const r = await fetch(`${EXPLORER_API}?module=account&action=balance&address=${address}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!r.ok) throw new Error(`explorer balance: http ${r.status}`);
  const j = (await r.json()) as { status?: unknown; result?: unknown };
  if (j.status !== '1' || typeof j.result !== 'string' || !UINT_RE.test(j.result)) throw new Error('explorer balance: bad answer');
  return BigInt(j.result);
}

const addr = (v: unknown): string | null => (typeof v === 'string' && ADDRESS_RE.test(v) ? v.toLowerCase() : null);
const uint = (v: unknown): string | null => (typeof v === 'string' && UINT_RE.test(v) ? v : null);
const text = (v: unknown, max = 40): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim().slice(0, max) : null);
function decimals(v: unknown): number | null {
  const n = typeof v === 'string' && /^\d{1,2}$/.test(v) ? Number(v) : NaN;
  return Number.isInteger(n) && n <= 36 ? n : null;
}
function unixSec(v: unknown): number | null {
  const n = typeof v === 'string' && /^\d{1,13}$/.test(v) ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** A base-unit amount as a decimal string in token units, or null when decimals are unknown. */
export function units(raw: string | null, dec: number | null): string | null {
  return raw === null || dec === null ? null : formatUnits(BigInt(raw), dec);
}

export interface TokenBalance {
  address: string;
  symbol: string | null;
  name: string | null;
  decimals: number | null;
  /** Base units. */
  balanceRaw: string;
  /** The explorer's own USD price, when it gives one above 0. */
  explorerPriceUsd: number | null;
}

const BAL_PAGE = 100;
const BAL_PAGES = 5;

/** Every token the wallet holds (balance above 0), up to 500. `truncated` when there may be more. */
export async function explorerTokenBalances(address: string): Promise<{ tokens: TokenBalance[]; truncated: boolean }> {
  const tokens: TokenBalance[] = [];
  for (let page = 1; page <= BAL_PAGES; page++) {
    const rows = await explorerList({ module: 'account', action: 'addresstokenbalance', address, page, offset: BAL_PAGE });
    for (const r of rows) {
      const a = addr(r.TokenAddress);
      const q = uint(r.TokenQuantity);
      if (!a || q === null || q === '0') continue;
      const p = typeof r.TokenPriceUSD === 'string' ? Number(r.TokenPriceUSD) : NaN;
      tokens.push({ address: a, symbol: text(r.TokenSymbol, 24), name: text(r.TokenName, 60), decimals: decimals(r.TokenDivisor), balanceRaw: q, explorerPriceUsd: Number.isFinite(p) && p > 0 ? p : null });
    }
    if (rows.length < BAL_PAGE) return { tokens, truncated: false };
  }
  return { tokens, truncated: true };
}

export type Direction = 'in' | 'out' | 'self';

function direction(wallet: string, from: string | null, to: string | null): Direction {
  if (from === wallet && to === wallet) return 'self';
  return from === wallet ? 'out' : 'in';
}

export interface TokenTransfer {
  time: number | null;
  hash: string;
  block: number | null;
  from: string | null;
  to: string | null;
  token: { address: string; symbol: string | null; decimals: number | null };
  /** Token units as a decimal string; null when the decimals are unknown. */
  amount: string | null;
  amountRaw: string | null;
  direction: Direction;
}

export function mapTokenTransfer(wallet: string, r: Row): TokenTransfer | null {
  const hash = typeof r.hash === 'string' && HASH_RE.test(r.hash) ? r.hash.toLowerCase() : null;
  const token = addr(r.contractAddress);
  if (!hash || !token) return null;
  const from = addr(r.from);
  const to = addr(r.to);
  const dec = decimals(r.tokenDecimal);
  const raw = uint(r.value);
  const block = typeof r.blockNumber === 'string' && /^\d{1,12}$/.test(r.blockNumber) ? Number(r.blockNumber) : null;
  return { time: unixSec(r.timeStamp), hash, block, from, to, token: { address: token, symbol: text(r.tokenSymbol, 24), decimals: dec }, amount: units(raw, dec), amountRaw: raw, direction: direction(wallet, from, to) };
}

export interface NormalTx {
  time: number | null;
  hash: string;
  block: number | null;
  from: string | null;
  /** Null for a contract creation (see `created`). */
  to: string | null;
  created: string | null;
  /** HYPE sent with the transaction, decimal string. */
  value: string | null;
  method: string | null;
  status: 'ok' | 'failed' | null;
  feeHype: string | null;
  direction: Direction;
}

export function mapNormalTx(wallet: string, r: Row): NormalTx | null {
  const hash = typeof r.hash === 'string' && HASH_RE.test(r.hash) ? r.hash.toLowerCase() : null;
  if (!hash) return null;
  const from = addr(r.from);
  const to = addr(r.to);
  const value = uint(r.value);
  const gasUsed = uint(r.gasUsed);
  const gasPrice = uint(r.gasPrice);
  const block = typeof r.blockNumber === 'string' && /^\d{1,12}$/.test(r.blockNumber) ? Number(r.blockNumber) : null;
  return {
    time: unixSec(r.timeStamp),
    hash,
    block,
    from,
    to,
    created: addr(r.contractAddress),
    value: units(value, 18),
    method: typeof r.methodId === 'string' && /^0x[0-9a-f]{8}$/i.test(r.methodId) ? r.methodId.toLowerCase() : null,
    status: r.isError === '1' || r.txreceipt_status === '0' ? 'failed' : r.isError === '0' ? 'ok' : null,
    feeHype: gasUsed !== null && gasPrice !== null ? formatUnits(BigInt(gasUsed) * BigInt(gasPrice), 18) : null,
    direction: direction(wallet, from, to),
  };
}

/** One page of the wallet's token transfers, newest first. */
export async function explorerTokenTransfers(address: string, page: number, offset: number): Promise<TokenTransfer[]> {
  const rows = await explorerList({ module: 'account', action: 'tokentx', address, page, offset, sort: 'desc' });
  return rows.map((r) => mapTokenTransfer(address, r)).filter((t): t is TokenTransfer => t !== null);
}

/** One page of the wallet's normal transactions, newest first. */
export async function explorerTxList(address: string, page: number, offset: number): Promise<NormalTx[]> {
  const rows = await explorerList({ module: 'account', action: 'txlist', address, page, offset, sort: 'desc' });
  return rows.map((r) => mapNormalTx(address, r)).filter((t): t is NormalTx => t !== null);
}
