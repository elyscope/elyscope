/**
 * The Elyscope Score: one 0 to 100 trust score for any ERC-20 token on Elysium,
 * built from the same data as /api/v1/elysium/tokens/{address} plus a contract
 * check and the lock and burn check. Every part shows its points, its maximum and
 * why, so the number can always be checked.
 *
 *   contract   15  source verified on the explorer or the standard Montra token (10), no owner or owner renounced (5)
 *   holders    25  top 10 holders outside pools and contracts (15), number of holders (10)
 *   liquidity  20  liquidity in USD (10), liquidity against market cap (10)
 *   locks      20  liquidity locked or burned (15), supply burned or locked (5)
 *   builder    20  the Elyscope builder check (GitHub), when the token was scanned
 *
 * The score is the points of the parts we could read, scaled to 100: a part we could
 * not read neither helps nor hurts and is left out of `coverage`. Below 50% coverage
 * there is no score (null, "not enough data"), never a low number that only means
 * "unknown". Caps: a builder red flag, removal from the Builders List or a
 * refused on-chain scan caps the score at 20; one wallet holding more than half the
 * supply caps it at 30.
 */
import { parseAbi, type Address } from 'viem';
import { publicClient } from '../chain.js';
import { now } from '../db.js';
import { tokenAddress, tokenJson } from './tokens.js';
import type { LockSummary } from './sources/locks.js';

const EXPLORER_API = 'https://elysium.kinetiq.xyz/api';

export interface ScorePart {
  key: 'contract' | 'holders' | 'liquidity' | 'locks' | 'builder';
  label: string;
  points: number;
  max: number;
  /** False when we could not read this part: it adds nothing and is not in coverage. */
  known: boolean;
  /** The points of this part we could read (its max when all of it was read): what counts to coverage. */
  read: number;
  why: string[];
}

export type Grade = 'strong' | 'fair' | 'caution' | 'high risk' | 'not enough data';

export interface ScoreOut {
  score: number | null;
  grade: Grade;
  coveragePct: number;
  caps: string[];
  parts: ScorePart[];
}

export function gradeOf(score: number | null): Grade {
  if (score === null) return 'not enough data';
  if (score >= 75) return 'strong';
  if (score >= 55) return 'fair';
  if (score >= 35) return 'caution';
  return 'high risk';
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
/** 0 at `lo`, `max` at `hi`, linear in between (`hi` < `lo` for "lower is better"). */
function lin(x: number, lo: number, hi: number, max: number): number {
  return clamp((x - lo) / (hi - lo), 0, 1) * max;
}
/** The same on a log scale (both ends above 0). */
function logLin(x: number, lo: number, hi: number, max: number): number {
  if (!(x > 0)) return 0;
  return lin(Math.log10(x), Math.log10(lo), Math.log10(hi), max);
}
const round1 = (x: number) => Math.round(x * 10) / 10;
const pct = (x: number) => `${x >= 10 ? Math.round(x) : round1(x)}%`;
const usd = (x: number) => (x >= 1e6 ? `$${round1(x / 1e6)}M` : x >= 1e3 ? `$${round1(x / 1e3)}K` : `$${Math.round(x)}`);

// ---------------------------------------------------------------------------
// The input: what the score reads. Pure from here on, so it is easy to test.

export interface ScoreInput {
  contract: { verified: boolean | null; ownerRenounced: boolean | null; montraStandard?: boolean };
  holders: {
    count: number | null;
    /** Top 10 share of the total supply outside the pool (Montra) or outside pools and contracts (explorer), in percent. */
    top10Pct: number | null;
    /** How the top 10 was counted, for the reason text. */
    top10Basis?: string;
    /** The biggest single non-contract holder, in percent. */
    topOnePct: number | null;
  };
  liquidity: { usd: number | null; marketCapUsd: number | null };
  locks: LockSummary | null;
  /** True when lockedLiquidityPct is the launch pool's alone (the other pools could not be read). */
  locksLaunchPoolOnly?: boolean;
  builder: { scanned: boolean; verdict: string | null; score: number | null; listStatus: string | null; onchainStatus: string | null; onchainWhy: string | null };
}

export function computeScore(i: ScoreInput): ScoreOut {
  const parts: ScorePart[] = [];
  const caps: string[] = [];

  // contract (15)
  {
    const why: string[] = [];
    let pts = 0;
    const read = (i.contract.montraStandard || i.contract.verified !== null ? 10 : 0) + (i.contract.ownerRenounced !== null ? 5 : 0);
    const known = read > 0;
    if (i.contract.montraStandard) {
      pts += 10;
      why.push('standard token contract of the Montra launch factory');
    } else if (i.contract.verified === true) {
      pts += 10;
      why.push('source code verified on the explorer');
    } else if (i.contract.verified === false) why.push('source code not verified');
    if (i.contract.ownerRenounced === true) {
      pts += 5;
      why.push('no owner (renounced or none)');
    } else if (i.contract.ownerRenounced === false) why.push('an owner can still call admin functions');
    parts.push({ key: 'contract', label: 'Contract', points: pts, max: 15, known, read, why });
  }

  // holders (25)
  {
    const why: string[] = [];
    let pts = 0;
    const h = i.holders;
    const read = (h.top10Pct !== null ? 15 : 0) + (h.count !== null ? 10 : 0);
    const known = read > 0;
    if (h.top10Pct !== null) {
      // 20% or less in the top 10 is full marks, 60% or more is none.
      pts += lin(h.top10Pct, 60, 20, 15);
      why.push(`top 10 wallets ${h.top10Basis ?? 'outside pools and contracts'} hold ${pct(h.top10Pct)} of the supply`);
    }
    if (h.count !== null) {
      pts += logLin(h.count, 20, 1000, 10);
      why.push(`${h.count.toLocaleString('en-US')} holders`);
    }
    if (h.topOnePct !== null && h.topOnePct > 50) caps.push(`one wallet holds ${pct(h.topOnePct)} of the supply`);
    parts.push({ key: 'holders', label: 'Holders', points: pts, max: 25, known, read, why });
  }

  // liquidity (20)
  {
    const why: string[] = [];
    let pts = 0;
    const l = i.liquidity;
    const read = l.usd === null ? 0 : l.marketCapUsd !== null && l.marketCapUsd > 0 ? 20 : 10;
    const known = read > 0;
    if (l.usd !== null) {
      pts += logLin(l.usd, 1_000, 100_000, 10);
      why.push(`${usd(l.usd)} liquidity`);
      if (l.marketCapUsd !== null && l.marketCapUsd > 0) {
        const r = (l.usd / l.marketCapUsd) * 100;
        pts += lin(r, 1, 15, 10);
        why.push(`liquidity is ${pct(r)} of the market cap`);
      }
    }
    parts.push({ key: 'liquidity', label: 'Liquidity', points: pts, max: 20, known, read, why });
  }

  // locks (20)
  {
    const why: string[] = [];
    let pts = 0;
    const k = i.locks;
    const read = k === null ? 0 : (k.lockedLiquidityPct !== null ? 15 : 0) + (k.burnedPct !== null || k.lockedSupplyPct !== null ? 5 : 0);
    const known = read > 0;
    if (k) {
      if (k.lockedLiquidityPct !== null) {
        // Locked for less than 30 days counts half.
        const soon = k.earliestUnlockAt !== null && k.earliestUnlockAt - now() < 30 * 86_400;
        pts += lin(k.lockedLiquidityPct, 0, 90, 15) * (soon ? 0.5 : 1);
        const forever = k.lockedLiquidityForever === true && k.lockedLiquidityPct > 0 ? ', for good' : '';
        why.push(`${pct(k.lockedLiquidityPct)} of the ${i.locksLaunchPoolOnly ? 'launch pool' : 'liquidity'} locked or burned${forever}${soon && k.lockedLiquidityPct > 0 ? ', unlocking within 30 days' : ''}`);
      }
      const held = (k.burnedPct ?? 0) + (k.lockedSupplyPct ?? 0);
      if (k.burnedPct !== null || k.lockedSupplyPct !== null) {
        pts += lin(held, 0, 30, 5);
        why.push(`${pct(held)} of the supply burned or locked`);
      }
    }
    if (k && k.lockedLiquidityPct === null) why.push('liquidity locks could not be read right now');
    parts.push({ key: 'locks', label: 'Locks and burns', points: pts, max: 20, known, read, why });
  }

  // builder (20)
  {
    const b = i.builder;
    const why: string[] = [];
    let pts = 0;
    const known = b.scanned && b.verdict !== null;
    if (known) {
      if (b.verdict === 'ok') {
        pts = b.score !== null ? lin(b.score, 40, 90, 20) : 10;
        why.push(`builder check ok${b.score !== null ? `, score ${b.score}` : ''}`);
      } else if (b.verdict === 'weak') {
        pts = 5;
        why.push('weak builder: little real work on GitHub');
      } else if (b.verdict === 'red_flag') {
        why.push('builder red flag');
        caps.push('builder red flag');
      } else why.push('no GitHub builder found');
    }
    if (b.listStatus === 'removed') caps.push('removed from the Builders List');
    if (b.onchainStatus === 'refused') caps.push(`refused by the on-chain checks${b.onchainWhy ? `: ${b.onchainWhy}` : ''}`);
    parts.push({ key: 'builder', label: 'Builder', points: pts, max: 20, known, read: known ? 20 : 0, why: known ? why : ['not checked by Elyscope (only Montra launches are)'] });
  }

  const coverage = parts.reduce((s, p) => s + p.read, 0);
  // Scaled to the parts we could read: an unread part neither helps nor hurts.
  const got = parts.filter((p) => p.known).reduce((s, p) => s + p.points, 0);
  let score: number | null = coverage >= 50 ? Math.round((got / coverage) * 100) : null;
  if (score !== null) {
    const hard = caps.some((c) => /red flag|removed|refused/.test(c));
    if (hard) score = Math.min(score, 20);
    else if (caps.length) score = Math.min(score, 30);
  }
  for (const p of parts) p.points = round1(p.points);
  return { score, grade: gradeOf(score), coveragePct: coverage, caps, parts };
}

// ---------------------------------------------------------------------------
// Reading the input

const contractCache = new Map<string, { at: number; v: ScoreInput['contract'] }>();

async function readContract(token: string): Promise<ScoreInput['contract']> {
  const hit = contractCache.get(token);
  if (hit && Date.now() - hit.at < 3_600_000) return hit.v;
  const [src, owner] = await Promise.allSettled([
    fetch(`${EXPLORER_API}?module=contract&action=getsourcecode&address=${token}`, { signal: AbortSignal.timeout(6_000) }).then((r) => (r.ok ? r.json() : null)),
    publicClient.readContract({ address: token as Address, abi: parseAbi(['function owner() view returns (address)']), functionName: 'owner' }),
  ]);
  let verified: boolean | null = null;
  if (src.status === 'fulfilled' && src.value) {
    const res = (src.value as { result?: Array<{ SourceCode?: unknown; ABI?: unknown }> }).result;
    if (Array.isArray(res) && res[0]) verified = typeof res[0].SourceCode === 'string' && res[0].SourceCode.length > 0;
  }
  let ownerRenounced: boolean | null = null;
  if (owner.status === 'fulfilled') ownerRenounced = /^0x0{40}$/i.test(owner.value) || owner.value.toLowerCase() === '0x000000000000000000000000000000000000dead';
  // A revert means there is no owner() at all: nobody owns it. A network error stays unknown.
  else if (/revert|returned no data|not a function/i.test(String((owner.reason as Error)?.message ?? ''))) ownerRenounced = true;
  const v = { verified, ownerRenounced };
  contractCache.set(token, { at: Date.now(), v });
  if (contractCache.size > 5000) contractCache.clear();
  return v;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

type TokenAnswer = Awaited<ReturnType<typeof tokenJson>>;

function holdersInput(t: TokenAnswer): ScoreInput['holders'] {
  const h = t.holders;
  if (!h) return { count: null, top10Pct: null, topOnePct: null };
  // Montra's own view leaves the pool out and is share of the circulating supply: best for Montra tokens.
  if (h.montra && num(h.montra.top10Pct) !== null) {
    const first = h.top?.find((x) => x.isContract !== true);
    return { count: num(h.count), top10Pct: num(h.montra.top10Pct), top10Basis: 'outside the pool', topOnePct: first ? num(first.sharePct) : null };
  }
  const people = (h.top ?? []).filter((x) => x.isContract === false && x.sharePct !== null);
  const known = h.top !== null && h.top.every((x) => x.isContract !== null);
  const top10 = people.slice(0, 10).reduce((s, x) => s + (x.sharePct ?? 0), 0);
  return { count: num(h.count), top10Pct: known ? top10 : null, topOnePct: people[0] ? num(people[0].sharePct) : null };
}

interface ScannedRow {
  onchain?: { status?: string };
  why?: string;
  builder?: { checked?: boolean; verdict?: string | null; score?: unknown; listStatus?: string | null };
}

export async function scoreJson(raw: string) {
  const token = tokenAddress(raw);
  const [t, contract] = await Promise.all([tokenJson(token), readContract(token).catch(() => ({ verified: null, ownerRenounced: null }))]);
  let locks: LockSummary | null = t.locks ? { ...t.locks.summary } : null;
  let locksLaunchPoolOnly = false;
  // Without GeckoTerminal the share over all pools is unknown; the launch pool (read first, on chain) still is.
  const launchPool = t.locks?.liquidity?.pools?.[0];
  if (locks && locks.lockedLiquidityPct === null && launchPool && typeof launchPool.lockedOrBurnedPct === 'number') {
    locks = { ...locks, lockedLiquidityPct: launchPool.lockedOrBurnedPct };
    locksLaunchPoolOnly = true;
  }
  const m = t.market;
  const row = (t.elyscope ?? null) as ScannedRow | null;
  const input: ScoreInput = {
    contract: { ...contract, montraStandard: t.montra !== null },
    holders: holdersInput(t),
    liquidity: { usd: m ? num(m.liquidityUsd) : null, marketCapUsd: m ? (num(m.marketCapUsd) ?? num(m.fdvUsd)) : null },
    locks,
    locksLaunchPoolOnly,
    builder: {
      scanned: row !== null,
      verdict: row?.builder?.verdict ?? null,
      score: num(row?.builder?.score),
      listStatus: row?.builder?.listStatus ?? null,
      onchainStatus: row?.onchain?.status ?? null,
      onchainWhy: typeof row?.why === 'string' && row.why ? row.why : null,
    },
  };
  const s = computeScore(input);
  return {
    address: token,
    name: t.token?.name ?? null,
    symbol: t.token?.symbol ?? null,
    ...s,
    badge: `https://elyscope.fun/badge/${token}.svg`,
    page: `https://elyscope.fun/token/${token}`,
    method: 'https://elyscope.fun/docs/score',
  };
}
