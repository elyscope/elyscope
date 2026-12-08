/**
 * Read-only data for the public terminal: every JSON endpoint is built here
 * from the database, the chain and the Montra API, nothing else.
 *
 * NEVER import `secrets`, the sender, or anything that reads .env. Every
 * number must be re-derivable (chain, Montra API or the journal); anything
 * that is not known is the string "unknown", never 0.
 */
import { formatUnits } from 'viem';
import { addressUrl, montraTokenUrl, txUrl } from '../chain.js';
import { config, type Address } from '../config.js';
import { db, now } from '../db.js';
import { capitalInWei, paperBalanceWei, sellValueWei, takenOutWei, walletBalanceWei } from '../ledger.js';
import { dexscreenerPoolUrl } from '../montra/dexscreener.js';
import { asVerdict, extractNumbers, isUnconfirmedOk, parseReasons, scanPoolId, signalView, verdictLabel, type SignalRow, type SignalView } from '../posting/signal-view.js';
import { cleanText, defang, fmtAge, isAddress, isTxHash, num, safeGithubUrl, safeName, UNKNOWN } from '../posting/text.js';
import { hypeUsd } from '../price.js';
import { buildersConfig, loadRisk } from '../risk.js';
import { builderListStatuses, statusHistory, type BuilderListRow } from '../builder/list.js';
import { ciWord, parseSnapshot } from '../builder/snapshot.js';
import { isKilled, isPaused } from '../state.js';
import { liveMarket, marketMultiple, safeXUrl, type FeedToken } from './live-market.js';
import { copyWalletsByPosition } from './copy-data.js';
import { collapseJournal, EXIT_RULES_SINCE, plainExitReason, plainNote, plainReason, type JournalEntry, type JournalRow } from './plain.js';
import { publicText } from './sanitize.js';
import { hlCounts, hlSignalRows, hlVersion } from '../hl/web.js';

export { plainReason };

export type Unknown = typeof UNKNOWN;
export type Mode = 'live' | 'dry_run';
export type ModeFilter = Mode | 'all';

/** The trading mode the terminal shows: DRY_RUN as this web process read it at start. */
export const currentMode = (): Mode => (config.dryRun ? 'dry_run' : 'live');
const modeOf = (dryRun: number | boolean): Mode => (dryRun ? 'dry_run' : 'live');

const SCANNER_LIVE_SEC = 10 * 60;
const CHAIN_TIMEOUT_MS = 6_000;

// ---------------------------------------------------------------------------
// small helpers

const big = (v: unknown): bigint | null => {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return BigInt(v.trim());
  if (typeof v === 'number' && Number.isSafeInteger(v)) return BigInt(v);
  return null;
};
/** Base units (18 decimals) to an exact decimal string, "unknown" when not known. */
const dec = (v: unknown): string | Unknown => {
  const b = big(v);
  return b === null ? UNKNOWN : formatUnits(b, 18);
};
const decOrNull = (v: unknown): string | null => {
  const b = big(v);
  return b === null ? null : formatUnits(b, 18);
};
const numOr = (v: unknown): number | Unknown => num(v) ?? UNKNOWN;

function sumUnits(values: unknown[]): bigint {
  let s = 0n;
  for (const v of values) s += big(v) ?? 0n;
  return s;
}

async function withTimeout<T>(p: Promise<T>, ms = CHAIN_TIMEOUT_MS): Promise<T | null> {
  let t: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<null>((r) => (t = setTimeout(() => r(null), ms)))]);
  } catch {
    return null;
  } finally {
    if (t) clearTimeout(t);
  }
}

function modeClause(mode: ModeFilter, column = 'dry_run'): { sql: string; params: number[] } {
  if (mode === 'all') return { sql: '1 = 1', params: [] };
  return { sql: `${column} = ?`, params: [mode === 'dry_run' ? 1 : 0] };
}

/** Telegram post link: only for a public channel set as @username. */
function telegramLink(messageId: string | null): string | null {
  const chat = config.telegram.chatId?.trim();
  if (!messageId || !/^\d+$/.test(messageId) || !chat || !/^@[A-Za-z0-9_]{4,32}$/.test(chat)) return null;
  return `https://t.me/${chat.slice(1)}/${messageId}`;
}
const xLink = (id: string | null): string | null => (id && /^\d+$/.test(id) ? `https://x.com/i/web/status/${id}` : null);

interface PostLinkRow {
  ref: string;
  channel: string;
  dry_run: number;
  message_id: string | null;
  created_at: number;
}

export interface PostLinks {
  at: number;
  mode: Mode;
  telegramUrl: string | null;
  xUrl: string | null;
}

/** First post of `kind` per ref (live preferred over dry-run prints). */
function postLinks(kind: 'signal' | 'call' | 'confirmed', refs: string[]): Map<string, PostLinks> {
  const out = new Map<string, PostLinks>();
  const unique = [...new Set(refs.map((r) => r.toLowerCase()))];
  if (!unique.length) return out;
  const rows = db()
    .prepare(
      `select ref, channel, dry_run, message_id, created_at from posts
       where kind = ? and channel in ('telegram', 'x') and ref in (select value from json_each(?))
       order by dry_run asc, created_at asc`,
    )
    .all(kind, JSON.stringify(unique)) as PostLinkRow[];
  for (const r of rows) {
    const cur = out.get(r.ref) ?? { at: r.created_at, mode: modeOf(r.dry_run), telegramUrl: null, xUrl: null };
    if (modeOf(r.dry_run) !== cur.mode) continue;
    if (r.channel === 'telegram' && !cur.telegramUrl && !r.dry_run) cur.telegramUrl = telegramLink(r.message_id);
    if (r.channel === 'x' && !cur.xUrl && !r.dry_run) cur.xUrl = xLink(r.message_id);
    cur.at = Math.min(cur.at, r.created_at);
    out.set(r.ref, cur);
  }
  return out;
}

/** DexScreener links per token, from the pool id each token's stored scan read on chain. No pool id, no link. */
function dexscreenerLinks(tokens: string[]): Map<string, string> {
  const out = new Map<string, string>();
  const unique = [...new Set(tokens.map((t) => t.toLowerCase()))];
  if (!unique.length) return out;
  const rows = db()
    .prepare('select token, raw_json from signals where token in (select value from json_each(?))')
    .all(JSON.stringify(unique)) as Array<{ token: string; raw_json: string }>;
  for (const r of rows) {
    const url = dexscreenerPoolUrl(scanPoolId(r.raw_json));
    if (url) out.set(r.token.toLowerCase(), url);
  }
  return out;
}

/**
 * When each token launched, in unix seconds: the launch time Montra reported, else when the
 * watcher first saw it (the same reference time the scanner uses). Tokens with no launch row are left out.
 */
function launchTimes(tokens: string[]): Map<string, number> {
  const out = new Map<string, number>();
  const unique = [...new Set(tokens.map((t) => t.toLowerCase()))];
  if (!unique.length) return out;
  const rows = db()
    .prepare('select token, coalesce(launched_at, first_seen_at) t from launches where token in (select value from json_each(?))')
    .all(JSON.stringify(unique)) as Array<{ token: string; t: number | null }>;
  for (const r of rows) if (typeof r.t === 'number' && r.t > 0) out.set(r.token.toLowerCase(), r.t);
  return out;
}

/**
 * The project's X profile per token from the Montra card the scanner stored
 * (launches.api_json links.twitter), only a valid x.com or twitter.com profile link.
 */
function storedXLinks(tokens: string[]): Map<string, string> {
  const out = new Map<string, string>();
  const unique = [...new Set(tokens.map((t) => t.toLowerCase()))];
  if (!unique.length) return out;
  const rows = db()
    .prepare(
      `select token, case when json_valid(api_json) then json_extract(api_json, '$.links.twitter') end x
       from launches where token in (select value from json_each(?))`,
    )
    .all(JSON.stringify(unique)) as Array<{ token: string; x: unknown }>;
  for (const r of rows) {
    const url = safeXUrl(r.x);
    if (url) out.set(r.token.toLowerCase(), url);
  }
  return out;
}

/** The project's X profile: the live Montra card first, else the stored one. */
function xUrlOf(token: string, stored: Map<string, string>): string | null {
  return liveMarket()?.xUrl(token) ?? stored.get(token.toLowerCase()) ?? null;
}

/** How long back the agent's calls stay in the live market cache with priority. */
export const CALLED_TOKENS_SEC = 14 * 86_400;

/**
 * The tokens the live market cache keeps fresh, most important first, each with
 * whether the stored Montra card already has the project links (a detail card,
 * read with its metadata), so they are read once at most, and its priority:
 *
 * - priority 2: every token the agent still holds (open, parked, or a moonbag kept
 *   after the take-profit), in either mode;
 * - priority 1: every other token the agent ever bought (any position status), every
 *   token it called in the last 14 days, every token on the Builders List (not removed)
 *   and the on-chain passes of the last 24 h (the Signals page): older ones fall out of
 *   Montra's newest-launch pages, and with only the feed budget their value went stale
 *   and showed "unknown" (seen live: 10 of 44 signals);
 * - priority 0: the launch feed (the latest scans).
 *
 * Priority tokens are always in the list, whatever `limit`: `limit` caps only the
 * launch feed part, so a called token never drops out while new launches come in.
 */
export function liveFeedTokens(limit = 100, at = now()): FeedToken[] {
  const rows = db()
    .prepare(
      `select s.token token, s.priority priority,
              case when json_valid(l.api_json)
                then json_type(l.api_json, '$.raw.metadataUri') is not null or json_extract(l.api_json, '$.links.twitter') is not null
                else 0 end known
       from (
         select lower(p.token) token, 2 priority, max(p.opened_at) k from positions p
           where p.status in ('open','parked') or (p.status = 'closed' and p.tokens_left not in ('0', ''))
           group by lower(p.token)
         union all
         select lower(p.token), 1, max(p.opened_at) from positions p group by lower(p.token)
         union all
         select lower(d.token), 1, max(d.at) from decisions d
           where d.stage = 'post' and d.action = 'buy' and d.token is not null and d.at >= ? group by lower(d.token)
         union all
         select lower(b.token), 1, b.listed_at from builders_list b where b.status != 'removed'
         union all
         select * from (select lower(token), 1, scanned_at from signals
           where onchain_status = 'pass' and scanned_at >= ? - 86400 order by scanned_at desc limit ?)
         union all
         select * from (select token, 0, scanned_at from signals order by scanned_at desc, token asc limit ?)
       ) s
       left join launches l on l.token = s.token
       order by s.priority desc, s.k desc, s.token asc`,
    )
    .all(at - CALLED_TOKENS_SEC, at, limit, limit) as Array<{ token: string; priority: number; known: number | null }>;
  const seen = new Set<string>();
  const out: FeedToken[] = [];
  let feed = 0;
  for (const r of rows) {
    const token = r.token.toLowerCase();
    if (!isAddress(token) || seen.has(token)) continue;
    if (r.priority === 0 && feed >= limit) continue;
    seen.add(token);
    if (r.priority === 0) feed += 1;
    out.push({ token, linksKnown: r.known === 1, priority: r.priority });
  }
  return out;
}

/**
 * The lowest market cap in USD at the agent's calls, per token, in the mode the site shows.
 * A call carries no market cap, so it is worked out from the buy that followed the call
 * (the call always goes out first): the fill price, HYPE in over tokens out at the
 * stored HYPE/USD rate, times the token's supply less burned from the stored Montra
 * card (`marketCap` is "price times supply less burned" in the Montra API). A buy
 * without a fill, a USD rate or a stored supply gives no value: never guessed.
 */
export function callMarketCaps(tokens: string[], mode: Mode = currentMode()): Map<string, number> {
  const out = new Map<string, number>();
  const unique = [...new Set(tokens.map((t) => t.toLowerCase()))];
  if (!unique.length) return out;
  const dryRun = mode === 'dry_run' ? 1 : 0;
  // The market cap everyone saw when the call went out: the spot entry market cap
  // the agent stored with the call (pool price x circulating supply). Calls made
  // before that was stored have no value here, so the caller falls back to the
  // scan's market cap. Never the agent's own fill price: that includes the pool
  // fee and price impact and is the trade's result, not the call.
  const rows = db()
    .prepare(
      `select lower(d.token) token, json_extract(d.data_json, '$.entryMcapUsd') mcap
       from decisions d
       where d.stage = 'post' and d.action = 'buy' and d.dry_run = ? and json_valid(d.data_json)
         and lower(d.token) in (select value from json_each(?))`,
    )
    .all(dryRun, JSON.stringify(unique)) as Array<{ token: string; mcap: unknown }>;
  for (const r of rows) {
    const mcap = num(r.mcap);
    if (mcap === null || !Number.isFinite(mcap) || mcap <= 0) continue;
    const cur = out.get(r.token);
    out.set(r.token, cur === undefined ? mcap : Math.min(cur, mcap));
  }
  return out;
}

export interface MarketNow {
  /** Market cap in USD now, from the live cache, or "unknown" when no fresh value is known. */
  marketCapNowUsd: number | Unknown;
  /** The lowest market cap at the agent's calls for this token, or "unknown" (no call, or not derivable). */
  callMarketCapUsd: number | Unknown;
  /** What the multiple is measured from: the lowest call, else the scan; "unknown" when neither is known. */
  multipleBase: 'call' | 'scan' | Unknown;
  /** Market cap now over the base (lowest call, else the scan), or "unknown". */
  multiple: number | Unknown;
  /** Unix seconds when the market cap now was read, or "unknown". */
  mcapNowAt: number | Unknown;
  /** The highest market cap the cache saw since the web process started, over the same base, or "unknown". */
  peakMultiple: number | Unknown;
}

/**
 * The current market cap and the multiple from the lowest call (from the scan when the
 * agent never called the token), from the live cache only: never blocks, never guesses.
 */
export function marketNow(token: string, atScanUsd: unknown, callUsd: number | null = null): MarketNow {
  const live = liveMarket();
  const q = live?.quote(token) ?? null;
  const peak = live?.peak(token) ?? null;
  const scan = num(atScanUsd);
  const base = callUsd !== null && callUsd > 0 ? callUsd : scan !== null && scan > 0 ? scan : null;
  return {
    marketCapNowUsd: q ? q.marketCapUsd : UNKNOWN,
    callMarketCapUsd: callUsd !== null && callUsd > 0 ? callUsd : UNKNOWN,
    multipleBase: base === null ? UNKNOWN : base === callUsd ? 'call' : 'scan',
    multiple: (q ? marketMultiple(q.marketCapUsd, base) : null) ?? UNKNOWN,
    mcapNowAt: q ? q.at : UNKNOWN,
    peakMultiple: marketMultiple(peak, base) ?? UNKNOWN,
  };
}

/** About the live market cache, for the pages: when it started and last refreshed. "unknown" in a process without one. */
function liveMarketInfo() {
  const live = liveMarket();
  if (!live) return UNKNOWN;
  return {
    since: live.startedAt,
    refreshedAt: live.refreshedAt ?? UNKNOWN,
    refreshSec: Math.round(live.intervalMs / 1000),
    staleAfterSec: live.staleAfterSec,
  };
}

export interface BuilderJson {
  verdict: string | null;
  label: string;
  score: number | Unknown;
  reasons: string[];
  githubUrl: string | null;
}

function builderJson(verdict: unknown, score: unknown, reasons: unknown, githubUrl: unknown): BuilderJson {
  const v = asVerdict(verdict);
  return {
    verdict: v,
    label: verdictLabel(v),
    score: numOr(score),
    reasons: parseReasons(reasons, 3, 140),
    githubUrl: safeGithubUrl(githubUrl),
  };
}

// ---------------------------------------------------------------------------
// scanner heartbeat (shared with the /status command)

/** Unix seconds of the latest scanner activity found in the database, or null. */
export function lastScanAt(): number | null {
  const d = db();
  const a = (d.prepare('select max(at) v from scan_runs').get() as { v: number | null }).v;
  const b = (d.prepare('select max(scanned_at) v from signals').get() as { v: number | null }).v;
  const c = (
    d
      .prepare(
        `select max(updated_at) v from kv where k like 'scan%' or k like 'watch%' or k like 'launch%' or k like '%last_block%' or k like '%cursor%'`,
      )
      .get() as { v: number | null }
  ).v;
  const all = [a, b, c].filter((x): x is number => typeof x === 'number' && x > 0);
  return all.length ? Math.max(...all) : null;
}

// ---------------------------------------------------------------------------
// /signals.json

/**
 * status 'signal': the owner rule for what the site shows as a signal (no GitHub link,
 * no signal): an on-chain pass whose builder check is stored, with a GitHub link and
 * no builder red flag. 'pass': every on-chain pass. 'all': every scanned launch.
 * 'trending': launches running right now (see TRENDING_RULE). 'safe': signals with a
 * confirmed builder (see isConfirmedBuilderRow), what the agent buys. 'hot': the
 * strongest recent on-chain passes (see HOT_RULE).
 */
export type SignalsStatus = BaseSignalsStatus | 'trending' | 'safe' | 'hot' | 'potential';

/**
 * A potential signal (the terminal's New column, owner 2026-12-08): an on-chain pass
 * whose builder check is still running, or that has a GitHub link with no red flag
 * and is not removed from the Builders List. Passes without any GitHub link are left out.
 */
export function isPotentialRow(r: { builder: { verdict: string | null; githubUrl: string | null; listStatus: string | null } }): boolean {
  const b = r.builder;
  if (b.listStatus === 'removed' || b.verdict === 'red_flag') return false;
  if (b.verdict === null || b.verdict === undefined) return true;
  return typeof b.githubUrl === 'string' && b.githubUrl !== '';
}

/** The statuses read straight from the stored scans. */
type BaseSignalsStatus = 'signal' | 'pass' | 'all';

/** Which chains /signals.json lists: 'elysium' (Montra), 'hyperliquid' (HyperEVM and HyperCore spot, signals only) or both. */
export type SignalsChain = 'all' | 'elysium' | 'hyperliquid';

export interface SignalsQuery {
  status: SignalsStatus;
  /** Per chain: 'all' lists up to `limit` rows of each chain, newest launch first. */
  limit: number;
  chain?: SignalsChain;
}

type SignalFacts = Pick<SignalRow, 'onchain_status' | 'builder_verdict' | 'github_url'> & {
  /** builders_list.status of the token ('active' | 'flagged' | 'removed'), or null when it is not on the list. */
  list_status?: string | null;
};

/**
 * True when a stored scan counts as a signal on the site: pass, builder checked, GitHub link,
 * no red flag, and not removed from the Builders List since (a removal is final: liquidity
 * pulled, dev sold, repo gone). The builder verdict is stored at scan time; the list status is
 * what the scheduled re-checks found later, so it wins.
 */
export function isSiteSignal(row: SignalFacts): boolean {
  const verdict = asVerdict(row.builder_verdict);
  if (row.list_status === 'removed') return false;
  return row.onchain_status === 'pass' && verdict !== null && verdict !== 'red_flag' && safeGithubUrl(row.github_url) !== null;
}

/**
 * The terminal's Trending column: a launch of the last `windowSec` with a live market cap,
 * at least `minMultiple` times its market cap at the call (else at the scan), and not more
 * than `maxOffPeak` under the highest multiple seen (still running, not fading). Ranked by
 * that multiple. Unknown numbers are never ranked.
 */
export const TRENDING_RULE = { windowSec: 86_400, minMultiple: 1.05, maxOffPeak: 0.3 } as const;

/** How many of the newest passes and of the newest launches Trending ranks. */
const TRENDING_POOL = 100;

export interface TrendingFacts {
  token: string;
  launchedAt: unknown;
  scannedAt: unknown;
  numbers: { marketCapNowUsd: unknown; multiple: unknown; peakMultiple: unknown };
}

/** The multiple a row is ranked by in Trending, or null when it is not trending (see TRENDING_RULE). */
export function trendingMultiple(r: TrendingFacts, at: number): number | null {
  const born = num(r.launchedAt) ?? num(r.scannedAt);
  if (born === null || at - born > TRENDING_RULE.windowSec) return null;
  const cap = num(r.numbers.marketCapNowUsd);
  if (cap === null || cap <= 0) return null;
  const m = num(r.numbers.multiple);
  if (m === null || m < TRENDING_RULE.minMultiple) return null;
  const peak = num(r.numbers.peakMultiple);
  if (peak !== null && peak > 0 && m < peak * (1 - TRENDING_RULE.maxOffPeak)) return null;
  return m;
}

/** The trending rows, each token once, highest multiple first (newer launch first on a tie). */
export function rankTrending<T extends TrendingFacts>(rows: T[], at: number, limit: number): T[] {
  const seen = new Set<string>();
  const out: Array<{ r: T; m: number; born: number }> = [];
  for (const r of rows) {
    const key = r.token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const m = trendingMultiple(r, at);
    if (m !== null) out.push({ r, m, born: num(r.launchedAt) ?? num(r.scannedAt) ?? 0 });
  }
  out.sort((a, b) => b.m - a.m || b.born - a.born || a.r.token.localeCompare(b.r.token));
  return out.slice(0, limit).map((x) => x.r);
}

/**
 * The terminal's Hot column: Elysium launches that passed the on-chain checks within the last
 * `windowSec` (launch time, else scan time), ranked by their on-chain score, highest first.
 * A pass without a known score or launch time is never ranked.
 */
export const HOT_RULE = { windowSec: 12 * 3600 } as const;

export interface HotFacts {
  token: string;
  launchedAt: unknown;
  scannedAt: unknown;
  onchain: { status: unknown; score: unknown };
}

/** The hot rows, each token once, highest on-chain score first (newer launch first on a tie). */
export function rankHot<T extends HotFacts>(rows: T[], at: number, limit: number): T[] {
  const seen = new Set<string>();
  const out: Array<{ r: T; score: number; born: number }> = [];
  for (const r of rows) {
    const key = r.token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (r.onchain.status !== 'pass') continue;
    const score = num(r.onchain.score);
    const born = num(r.launchedAt) ?? num(r.scannedAt);
    if (score === null || born === null || at - born > HOT_RULE.windowSec) continue;
    out.push({ r, score, born });
  }
  out.sort((a, b) => b.score - a.score || b.born - a.born || a.r.token.localeCompare(b.r.token));
  return out.slice(0, limit).map((x) => x.r);
}

/** The least builder score of the terminal's Safe column (the owner's "confirmed builders"). */
export const SAFE_MIN_BUILDER_SCORE = 60;

export interface SafeFacts {
  isSignal: boolean;
  onchain: { status: unknown };
  builder: { verdict: unknown; score: unknown; confirmation?: unknown; listStatus?: unknown };
}

/**
 * The terminal's Safe column: a signal (on-chain pass, GitHub link, no red flag) whose builder
 * check is ok with a score of SAFE_MIN_BUILDER_SCORE or more, confirmed by the project itself,
 * and neither flagged nor removed on the Builders List since.
 */
export function isConfirmedBuilderRow(r: SafeFacts): boolean {
  const b = r.builder;
  const score = num(b.score);
  return (
    r.isSignal === true &&
    r.onchain.status === 'pass' &&
    b.verdict === 'ok' &&
    score !== null &&
    score >= SAFE_MIN_BUILDER_SCORE &&
    b.confirmation === 'confirmed' &&
    b.listStatus !== 'removed' &&
    b.listStatus !== 'flagged'
  );
}

/** "2 h", "40 min": a short duration for the confirmation lines. */
function shortDuration(sec: number): string {
  if (sec < 3600) return `${Math.max(1, Math.round(sec / 60))} min`;
  const h = sec / 3600;
  return `${Number.isInteger(h) ? h : h.toFixed(1)} h`;
}

/**
 * The late confirmation in plain words for a visitor (src/builder/confirm.ts), or
 * null when there is nothing to say. Unconfirmed: not confirmed by the project yet,
 * re-checked for confirmWindowHours after the launch. Confirmed later: when, and
 * that the on-chain checks ran again at that moment.
 */
export function confirmationText(
  b: SignalView['builder'],
  state: string | null | undefined,
  launchedAt: number | null,
  nowSec: number,
  cfg: { confirmWindowHours: number; confirmEveryMin: number },
): string | null {
  const windowSec = Math.round(cfg.confirmWindowHours * 3600);
  if (b.verdict === 'ok' && b.confirmation === 'unconfirmed') {
    const base = 'Not confirmed by the project yet: neither the repo nor its website names this token, so the agent does not buy it.';
    if (windowSec <= 0) return base;
    if (launchedAt !== null && nowSec - launchedAt >= windowSec) {
      return `Not confirmed by the project within ${shortDuration(windowSec)} of the launch: never bought.`;
    }
    return `${base} Checked again every ${shortDuration(Math.round(cfg.confirmEveryMin * 60))} until ${shortDuration(windowSec)} after the launch.`;
  }
  if (b.confirmation !== 'confirmed') return null;
  const how = b.confirmedWhy ? ` (${b.confirmedWhy})` : '';
  if (state === 'onchain_failed') return `Confirmed by the project${how}, but the on-chain checks failed when they ran again at that moment: not bought.`;
  if (b.confirmedAt !== null) {
    const after = launchedAt !== null && b.confirmedAt >= launchedAt ? ` ${fmtAge(b.confirmedAt - launchedAt)} after the launch` : '';
    return `Confirmed by the project${after}${how}. The on-chain checks ran again at that moment and passed.`;
  }
  return `Confirmed by the project${how}.`;
}

/** The Builders List status of every listed token in `tokens` (lowercase), from builders_list. */
function listStatuses(tokens: string[]): Map<string, { status: string; reason: string | null; at: number }> {
  if (!tokens.length) return new Map();
  const rows = db()
    .prepare(`select lower(token) token, status, status_reason, status_at from builders_list where lower(token) in (select value from json_each(?))`)
    .all(JSON.stringify(tokens.map((t) => t.toLowerCase()))) as Array<{ token: string; status: string; status_reason: string | null; status_at: number }>;
  return new Map(rows.map((r) => [r.token, { status: r.status, reason: r.status_reason, at: r.status_at }]));
}

export interface SignalCounts {
  /** Every launch the scanner stored. */
  scanned: number;
  /** On-chain passes. */
  passed: number;
  /** Passes that are signals (see isSiteSignal). */
  signals: number;
  /** Passes whose builder was removed from the Builders List after the scan (never a signal). */
  removed: number;
  /** Passes whose builder check found no usable GitHub link. */
  noGithub: number;
  /** Passes with a builder red flag. */
  redFlag: number;
  /** Passes whose builder check is not stored yet. */
  pending: number;
  /** Refused on chain. */
  refused: number;
  /** Skipped on chain (too early, too few holders, not in the Montra API yet). */
  skipped: number;
}

/** How every stored scan splits up, so the site can show one count line instead of mixing them into the list. */
export function signalCounts(): SignalCounts {
  const d = db();
  const by = d.prepare('select onchain_status s, count(*) n from signals group by onchain_status').all() as Array<{ s: string; n: number }>;
  const scanned = by.reduce((a, r) => a + r.n, 0);
  const passed = by.find((r) => r.s === 'pass')?.n ?? 0;
  const refused = by.find((r) => r.s === 'refused')?.n ?? 0;
  const passes = d
    .prepare(
      `select s.onchain_status, s.builder_verdict, s.github_url, b.status list_status from signals s
       left join builders_list b on lower(b.token) = lower(s.token) where s.onchain_status = 'pass'`,
    )
    .all() as SignalFacts[];
  let signals = 0;
  let removed = 0;
  let noGithub = 0;
  let redFlag = 0;
  let pending = 0;
  for (const r of passes) {
    const v = asVerdict(r.builder_verdict);
    if (v === 'red_flag') redFlag += 1;
    else if (r.list_status === 'removed') removed += 1;
    else if (v === null) pending += 1;
    else if (isSiteSignal(r)) signals += 1;
    else noGithub += 1;
  }
  return { scanned, passed, signals, removed, noGithub, redFlag, pending, refused, skipped: scanned - passed - refused };
}

const STATUS_WHERE: Record<BaseSignalsStatus, string> = {
  all: '',
  pass: "where s.onchain_status = 'pass'",
  signal: `where s.onchain_status = 'pass' and s.builder_verdict is not null and s.builder_verdict <> 'red_flag'
             and coalesce(s.github_url, '') <> '' and coalesce(b.status, '') <> 'removed'`,
};

/**
 * The on-chain score a visitor may see: "unknown" when the checks did not run yet
 * (a skip with nothing verified, for example a launch Montra has not listed yet),
 * never a 0 that reads like a failed score.
 */
export function shownOnchainScore(status: string, score: number | null, firstReason: string | undefined): number | Unknown {
  if (score === null) return UNKNOWN;
  if (status === 'skip' && (score === 0 || /not in the montra api yet/i.test(firstReason ?? ''))) return UNKNOWN;
  return score;
}

export function signalsJson(q: SignalsQuery) {
  const chain: SignalsChain = q.chain ?? 'all';
  let signals;
  if (q.status === 'trending') {
    // Only Elysium rows carry a live market cap (the Hyperliquid rows have no "now" figures).
    const pool = chain === 'hyperliquid' ? [] : [...elysiumSignalRows({ status: 'pass', limit: TRENDING_POOL }), ...elysiumSignalRows({ status: 'all', limit: TRENDING_POOL })];
    signals = rankTrending(pool, now(), q.limit);
  } else if (q.status === 'hot') {
    // Elysium only: the on-chain score is what the agent's checks give a Montra launch.
    signals = chain === 'hyperliquid' ? [] : rankHot(elysiumSignalRows({ status: 'pass', limit: TRENDING_POOL }), now(), q.limit);
  } else if (q.status === 'potential') {
    // Elysium only: passes with a builder still to check or a GitHub builder, newest first.
    signals = chain === 'hyperliquid' ? [] : elysiumSignalRows({ status: 'pass', limit: TRENDING_POOL }).filter(isPotentialRow).slice(0, q.limit);
  } else if (q.status === 'safe') {
    // What the agent buys: Elysium only, the agent never trades a Hyperliquid token.
    signals = chain === 'hyperliquid' ? [] : elysiumSignalRows({ status: 'signal', limit: 100 }).filter(isConfirmedBuilderRow).slice(0, q.limit);
  } else signals = mergedSignalRows(q.status, q.limit, chain);
  const elyCounts = signalCounts();
  return {
    generatedAt: now(),
    status: q.status,
    chain,
    count: signals.length,
    /** The Elysium (Montra) counts, as before; chainCounts has both chains. */
    counts: elyCounts,
    chainCounts: { elysium: elyCounts, hyperliquid: hlCounts() },
    liveMarket: liveMarketInfo(),
    signals,
  };
}

/** The rows of one stored status on the chosen chains, newest launch first. */
function mergedSignalRows(status: BaseSignalsStatus, limit: number, chain: SignalsChain) {
  const elysium = chain === 'hyperliquid' ? [] : elysiumSignalRows({ status, limit });
  // Hyperliquid rows (src/hl): signals only, the agent never trades them. Their post links by "hl:<chain>:<address>".
  const hlRows = chain === 'elysium' ? [] : hlSignalRows(status, limit);
  const hlPosts = postLinks(
    'signal',
    hlRows.map((r) => r.ref),
  );
  const hyperliquid = hlRows.map(({ ref, ...r }) => ({ ...r, post: hlPosts.get(ref) ?? null }));
  const when = (r: { launchedAt: unknown; scannedAt: unknown }): number => num(r.launchedAt) ?? num(r.scannedAt) ?? 0;
  // Merged newest launch first; with one chain the rows keep their own order.
  return elysium.length && hyperliquid.length ? [...elysium, ...hyperliquid].sort((a, b) => when(b) - when(a)) : [...elysium, ...hyperliquid];
}

/** One Elysium token's row as the signals list shows it, or null when it was never scanned. */
export function elysiumTokenRow(token: string) {
  if (!/^0x[0-9a-f]{40}$/.test(token)) return null;
  return elysiumSignalRows({ status: 'all', limit: 1, token })[0] ?? null;
}

function elysiumSignalRows(q: { status: BaseSignalsStatus; limit: number; token?: string }) {
  // Newest launch first: the launch time Montra reported, else when the watcher first saw
  // it, else the scan. Never the time of the latest re-scan, which moves old launches up.
  const rows = (
    db()
      .prepare(
        `select s.*, b.status list_status from signals s left join launches l on l.token = s.token
         left join builders_list b on lower(b.token) = lower(s.token) ${q.token ? 'where s.token = ?' : STATUS_WHERE[q.status]}
         order by coalesce(l.launched_at, l.first_seen_at, s.scanned_at) desc, s.token asc limit ?`,
      )
      .all(...(q.token ? [q.token, q.limit] : [q.limit])) as Array<SignalRow & { list_status: string | null }>
  ).filter((r) => q.status !== 'signal' || isSiteSignal(r));
  const listed = listStatuses(rows.map((r) => r.token));
  const posts = postLinks(
    'signal',
    rows.map((r) => r.token),
  );
  // A late confirmation can be the only post of a token (src/posting/loop.ts): its link stands in for the signal's.
  const confirmedPosts = postLinks(
    'confirmed',
    rows.filter((r) => r.confirm_state === 'confirmed').map((r) => r.token),
  );
  const launched = launchTimes(rows.map((r) => r.token));
  const xLinks = storedXLinks(rows.map((r) => r.token));
  const calls = callMarketCaps(rows.map((r) => r.token));
  let bcfg: ReturnType<typeof buildersConfig> | null = null;
  try {
    bcfg = buildersConfig(loadRisk());
  } catch {
    bcfg = null;
  }
  const t = now();
  return rows.map((row) => {
    const v = signalView(row);
    const launchedAt = num(launched.get(v.token) ?? null);
    const n = v.numbers;
    const isSignal = isSiteSignal(row);
    const m = marketNow(v.token, n.marketCapUsd, calls.get(v.token) ?? null);
    return {
      chain: 'elysium' as const,
      chainLabel: 'Elysium (Montra)',
      token: v.token,
      name: v.name,
      symbol: v.symbol,
      scannedAt: v.scannedAt,
      launchedAt: launched.get(v.token) ?? UNKNOWN,
      isSignal,
      /** The first failed check in plain words, empty for a signal or a pass with nothing against it. */
      why: isSignal || v.onchain.status === 'pass' ? '' : plainReason(v.onchain.reasons[0]),
      onchain: { status: v.onchain.status, score: shownOnchainScore(v.onchain.status, v.onchain.score, v.onchain.reasons[0]), reasons: v.onchain.reasons.slice(0, 5) },
      numbers: {
        holders: n.holders ?? UNKNOWN,
        top10Pct: n.top10Pct ?? UNKNOWN,
        creatorPct: n.creatorPct ?? UNKNOWN,
        liquidityUsd: n.liquidityUsd ?? UNKNOWN,
        liquidityHype: n.liquidityHype ?? UNKNOWN,
        marketCapUsd: n.marketCapUsd ?? UNKNOWN,
        marketCapNowUsd: m.marketCapNowUsd,
        callMarketCapUsd: m.callMarketCapUsd,
        multipleBase: m.multipleBase,
        multiple: m.multiple,
        mcapNowAt: m.mcapNowAt,
        peakMultiple: m.peakMultiple,
      },
      builder: {
        checked: v.builder.checked,
        /** The verdict of the builder check at scan time. */
        verdict: v.builder.verdict,
        label: listed.get(v.token)?.status === 'removed' ? 'removed from the Builders List' : verdictLabel(v.builder.verdict, v.builder.confirmation),
        /**
         * 'confirmed' (the repo or the project's website names the token), 'unconfirmed'
         * (an ok repo only the token points at: never bought, never shown as a plain ok),
         * or null.
         */
        confirmation: v.builder.confirmation,
        confirmedAt: v.builder.confirmedAt ?? null,
        /** The confirmation in plain words, null when there is nothing to say. */
        confirmText: bcfg ? confirmationText(v.builder, row.confirm_state ?? null, launchedAt, t, bcfg) : null,
        /** The Builders List status now (re-checked every few hours): 'active', 'flagged', 'removed', or null when not listed. */
        listStatus: listed.get(v.token)?.status ?? null,
        listStatusReason: publicText(listed.get(v.token)?.reason ?? null, 300),
        listStatusAt: listed.get(v.token)?.at ?? null,
        score: v.builder.score ?? UNKNOWN,
        reasons: v.builder.reasons.slice(0, 3),
        githubUrl: v.builder.githubUrl,
        checkedAt: v.builder.checkedAt ?? UNKNOWN,
      },
      montraUrl: montraTokenUrl(v.token),
      dexscreenerUrl: dexscreenerPoolUrl(v.poolId),
      /** The project's X profile (from its Montra card), not an Elyscope post. */
      xUrl: xUrlOf(v.token, xLinks),
      post: posts.get(v.token) ?? confirmedPosts.get(v.token) ?? null,
    };
  });
}

/** A cheap fingerprint of the signals table, to know when data/signals.json must be rewritten. */
export function signalsVersion(): string {
  const r = db().prepare('select count(*) n, max(updated_at) u, max(scanned_at) s from signals').get() as {
    n: number;
    u: number | null;
    s: number | null;
  };
  const p = db().prepare(`select count(*) n from posts where kind = 'signal'`).get() as { n: number };
  return `${r.n}:${r.u ?? 0}:${r.s ?? 0}:${p.n}:${hlVersion()}`;
}

// ---------------------------------------------------------------------------
// /builders.json: the Builders List, a read-only view derived from stored scans

/** True when a stored scan is on the Builders List: an on-chain pass with builder verdict 'ok' and a GitHub link. */
export function isVerifiedBuilder(row: SignalFacts): boolean {
  return row.onchain_status === 'pass' && asVerdict(row.builder_verdict) === 'ok' && safeGithubUrl(row.github_url) !== null;
}

/** The project's X profile, when the builder check stored a handle for it (builder_facts.context.handle). */
function xProfileUrl(facts: unknown): string | null {
  let v: unknown = null;
  try {
    v = typeof facts === 'string' ? JSON.parse(facts) : null;
  } catch {
    v = null;
  }
  const ctx = v && typeof v === 'object' ? (v as { context?: unknown }).context : null;
  const handle = ctx && typeof ctx === 'object' ? (ctx as { handle?: unknown }).handle : null;
  return typeof handle === 'string' && /^[A-Za-z0-9_]{1,15}$/.test(handle) ? `https://x.com/${handle}` : null;
}

export interface Counters {
  /** Every launch the scanner stored. */
  scanned: number;
  /** On-chain passes (with or without GitHub: the agent may buy a fresh pass without GitHub at a smaller size). */
  passed: number;
  /** Launches that did not pass on chain: refused, or skipped (too early, too few holders, not listed yet). */
  didNotPass: number;
  /** Entries on the Builders List. */
  buildersVerified: number;
  /** Launches the site shows as signals (see isSiteSignal). */
  signals: number;
}

/** The builder check steps in the order they run (mirrors BUILDER_ORDER in src/builder/checks.ts, without popularity). */
const BUILDER_STEPS = ['exists', 'matches', 'fork', 'age', 'commits', 'contributors', 'activity', 'readme', 'ci', 'license'] as const;

/** The first builder check that failed, from the stored builder facts (builder_facts.checks), or null. */
function firstFailedCheck(facts: unknown): string | null {
  let v: unknown = null;
  try {
    v = typeof facts === 'string' ? JSON.parse(facts) : null;
  } catch {
    v = null;
  }
  const checks = v && typeof v === 'object' ? (v as { checks?: unknown }).checks : null;
  if (!checks || typeof checks !== 'object') return null;
  for (const name of BUILDER_STEPS) {
    const c = (checks as Record<string, unknown>)[name];
    if (c && typeof c === 'object' && (c as { pass?: unknown }).pass === false) {
      const reason = publicText(defang(cleanText((c as { reason?: unknown }).reason, 160)), 160);
      if (reason) return reason;
    }
  }
  return null;
}

export interface NotListedRow {
  token: string;
  name: string | null;
  symbol: string | null;
  checkedAt: number | Unknown;
  /** The builder verdict as stored ('ok' only when the GitHub link was not usable). */
  verdict: string;
  /** Why it is not on the list, in plain words. */
  why: string;
  builderScore: number | Unknown;
  onchainScore: number | Unknown;
  githubUrl: string | null;
  montraUrl: string;
  dexscreenerUrl: string | null;
}

/** Why a checked on-chain pass is not on the Builders List, in plain words for a visitor. */
export function notListedReason(row: Pick<SignalRow, 'builder_verdict' | 'builder_reasons' | 'builder_facts' | 'github_url'>): string {
  const v = asVerdict(row.builder_verdict);
  if (v === 'none') return 'no GitHub link found';
  if (v === 'unknown') return 'GitHub could not be read, so the builder is not verified';
  if (v === 'red_flag') return publicText(parseReasons(row.builder_reasons, 1, 160)[0], 160) ?? 'builder red flag';
  if (v === 'weak') return firstFailedCheck(row.builder_facts) ?? 'too little builder evidence on GitHub';
  if (v === 'ok' && safeGithubUrl(row.github_url) === null) return 'no usable GitHub link';
  if (isUnconfirmedOk(row.builder_verdict, row.builder_facts)) return 'not confirmed by the project yet: neither the repo nor its website names this token';
  return UNKNOWN;
}

/**
 * The latest on-chain passes that reached the builder check but are not on the list, newest
 * check first, so a visitor sees the list is alive while it is empty.
 */
function recentlyNotListed(limit: number): NotListedRow[] {
  if (limit <= 0) return [];
  const rows = (
    db()
      .prepare(
        `select * from signals where onchain_status = 'pass' and builder_verdict is not null
         order by coalesce(builder_checked_at, scanned_at) desc, token asc limit ?`,
      )
      .all(limit * 4) as SignalRow[]
  )
    .filter((r) => asVerdict(r.builder_verdict) !== null && !isVerifiedBuilder(r))
    .slice(0, limit);
  const pools = dexscreenerLinks(rows.map((r) => r.token));
  return rows.map((row) => {
    const v = signalView(row);
    return {
      token: v.token,
      name: v.name,
      symbol: v.symbol,
      checkedAt: v.builder.checkedAt ?? UNKNOWN,
      verdict: v.builder.verdict ?? UNKNOWN,
      why: notListedReason(row),
      builderScore: v.builder.score ?? UNKNOWN,
      onchainScore: v.onchain.score ?? UNKNOWN,
      githubUrl: v.builder.githubUrl,
      montraUrl: montraTokenUrl(v.token),
      dexscreenerUrl: pools.get(v.token) ?? null,
    };
  });
}

/** A stored repo snapshot for the public page: every string re-cleaned (repo text is untrusted). */
function snapshotJson(raw: string | null): Record<string, unknown> | null {
  const snap = parseSnapshot(raw);
  if (!snap) return null;
  const str = (v: unknown, max: number): string | null => (typeof v === 'string' ? publicText(v, max) : null);
  const n = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    repo: str(snap.repo, 140),
    at: n(snap.at),
    languages: Array.isArray(snap.languages)
      ? snap.languages.slice(0, 6).map((l) => ({ name: str(l.name, 30), pct: n(l.pct) })).filter((l) => l.name && l.pct !== null)
      : null,
    top: Array.isArray(snap.top) ? snap.top.slice(0, 24).map((x) => ({ name: str(x.name, 60), dir: x.dir === true })).filter((x) => x.name) : null,
    topMore: n(snap.topMore) ?? 0,
    sizeKb: n(snap.sizeKb),
    readme: str(snap.readme, 400),
    commits: snap.commits.slice(0, 5).map((c) => ({ message: str(c.message, 90), date: typeof c.date === 'string' && Number.isFinite(Date.parse(c.date)) ? Math.floor(Date.parse(c.date) / 1000) : null, author: str(c.author, 40) })),
    commitsTotal: snap.commitsTotal && n(snap.commitsTotal.n) !== null ? { n: snap.commitsTotal.n, exact: snap.commitsTotal.exact === true } : null,
    lastCommitAt: n(snap.lastCommitAt),
    stars: n(snap.stars),
    forks: n(snap.forks),
    openIssues: n(snap.openIssues),
    license: str(snap.license, 40),
    latestRelease: snap.latestRelease ? { tag: str(snap.latestRelease.tag, 40), at: snap.latestRelease.at && Number.isFinite(Date.parse(snap.latestRelease.at)) ? Math.floor(Date.parse(snap.latestRelease.at) / 1000) : null } : null,
    ci: ciWord(snap.ci),
  };
}

/**
 * /builders.json: the Elysium Builders List (builders_list, src/builder/list.ts) with each
 * builder's status from the scheduled re-checks, its status history and what its repo
 * contains. Statuses: active, flagged (a warning sign, can clear), removed (final).
 */
export function buildersJson(limit = 100, notListedLimit = 6) {
  const listed = db()
    .prepare(`select * from builders_list order by case status when 'active' then 0 when 'flagged' then 1 else 2 end, listed_at desc, token asc`)
    .all() as BuilderListRow[];
  const rows = listed.filter((r) => safeGithubUrl(r.github_url) !== null);
  const c = signalCounts();
  const byStatus = (st: string): number => rows.filter((r) => r.status === st).length;
  const counters: Counters & { active: number; flagged: number; removed: number } = {
    scanned: c.scanned,
    passed: c.passed,
    didNotPass: c.refused + c.skipped,
    // Removed builders stay on the list for the record, but are not verified any more.
    buildersVerified: rows.filter((r) => r.status !== 'removed').length,
    signals: c.signals,
    active: byStatus('active'),
    flagged: byStatus('flagged'),
    removed: byStatus('removed'),
  };
  const shown = rows.slice(0, limit);
  const tokens = shown.map((r) => r.token);
  const sigs = new Map(
    (db().prepare('select * from signals where token in (select value from json_each(?))').all(JSON.stringify(tokens)) as SignalRow[]).map((r) => [r.token, r]),
  );
  const pools = dexscreenerLinks(tokens);
  const xLinks = storedXLinks(tokens);
  const calls = callMarketCaps(tokens);
  const history = statusHistory(tokens, 10);
  const builders = shown.map((row) => {
    const sig = sigs.get(row.token);
    const v = sig ? signalView(sig) : null;
    const scanCap = v?.numbers.marketCapUsd ?? row.base_mcap_usd ?? null;
    const m = marketNow(row.token, scanCap, calls.get(row.token) ?? null);
    const name = safeName(row.name, 60);
    const symbol = safeName(row.symbol?.replace(/^\$+/, ''), 20);
    return {
      token: row.token,
      name,
      symbol,
      githubUrl: safeGithubUrl(row.github_url),
      xUrl: safeXUrl(row.x_url) ?? (sig ? xProfileUrl(sig.builder_facts) : null) ?? xUrlOf(row.token, xLinks),
      marketCapUsd: scanCap ?? UNKNOWN,
      marketCapNowUsd: m.marketCapNowUsd,
      callMarketCapUsd: m.callMarketCapUsd,
      multipleBase: m.multipleBase,
      multiple: m.multiple,
      mcapNowAt: m.mcapNowAt,
      peakMultiple: m.peakMultiple,
      onchainScore: row.onchain_score ?? UNKNOWN,
      builderScore: row.builder_score ?? UNKNOWN,
      currentBuilderScore: row.current_score ?? UNKNOWN,
      checkedAt: row.checked_at ?? row.listed_at,
      listedAt: row.listed_at,
      evidence: publicText(row.evidence, 160) ?? UNKNOWN,
      status: row.status,
      statusReason: publicText(row.status_reason, 300),
      statusAt: row.status_at,
      lastRecheckedAt: row.rechecked_at ?? UNKNOWN,
      nextCheckAt: row.status === 'removed' ? null : row.next_check_at,
      history: (history.get(row.token) ?? []).map((h) => ({ at: h.at, from: h.from_status, to: h.to_status, reason: publicText(h.reason, 300) ?? UNKNOWN })),
      repo: snapshotJson(row.snapshot_json),
      montraUrl: montraTokenUrl(row.token),
      dexscreenerUrl: pools.get(row.token) ?? null,
    };
  });
  return {
    generatedAt: now(),
    count: builders.length,
    counters,
    liveMarket: liveMarketInfo(),
    recheckHours: recheckHoursOrNull(),
    builders,
    notListed: recentlyNotListed(notListedLimit),
  };
}

/** How often listed builders are re-checked (risk.builders.recheckHours), null when the config is unreadable. */
function recheckHoursOrNull(): number | null {
  try {
    return buildersConfig(loadRisk()).recheckHours;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// /activity.json: the agent's latest actions in plain words, plus one summary line for the scanner

export type ActivityKind = JournalEntry['kind'];

interface JournalDbRow extends JournalRow {
  onchain_score: number | null;
  builder_score: number | null;
  builder_verdict: string | null;
  github_url: string | null;
  name: string | null;
  symbol: string | null;
  builder_reasons: string | null;
  s_github: string | null;
}

/**
 * One page of the agent journal, collapsed to one line per buy attempt (and one per exit
 * step), newest first. `before` is a journal id: only lines older than it. A line is never
 * cut in half: when the fetched rows may end inside one, that line is left for the next page.
 */
function journalPage(mode: ModeFilter, limit: number, before: number | null): Array<{ entry: JournalEntry; row: JournalDbRow }> {
  const m = modeClause(mode, 'd.dry_run');
  const fetch = Math.min(6000, limit * 12 + 12);
  const rows = db()
    .prepare(
      `select d.id, d.at, d.token, d.action, d.stage, d.reason, d.dry_run, d.size_wei, d.size_usd, d.data_json,
              d.onchain_score, d.builder_score, d.builder_verdict, d.github_url,
              s.name, s.symbol, s.builder_reasons, s.github_url s_github
       from decisions d left join signals s on s.token = lower(d.token)
       where ${m.sql} and (? is null or d.id < ?)
       order by d.id desc limit ?`,
    )
    .all(...m.params, before, before, fetch) as JournalDbRow[];
  const byId = new Map(rows.map((r) => [r.id, r]));
  let entries = collapseJournal(rows.map((r) => ({ ...r, token: isAddress(r.token) ? r.token.toLowerCase() : null })));
  if (rows.length === fetch && entries.length > 1) entries = entries.slice(0, -1);
  return entries.slice(0, limit).map((entry) => ({ entry, row: byId.get(entry.id)! }));
}

export interface ActivityRow {
  at: number;
  token: string;
  name: string | null;
  symbol: string | null;
  kind: ActivityKind;
  /** "Bought", "Planned, not bought", "Sold", "Holding", ... */
  label: string;
  /** The reason or the result in plain words. */
  text: string;
  sizeHype: string | null;
  txUrl: string | null;
  /** An exit made under the older exit rules (before EXIT_RULES_SINCE). */
  oldRules: boolean;
  montraUrl: string;
  dexscreenerUrl: string | null;
}

export interface ScannerSummary {
  /** The window, in seconds, the counts cover (the last hour). */
  windowSec: number;
  scanned: number;
  passed: number;
  refused: number;
  skipped: number;
  /** The most common reasons a launch did not pass, in plain words. */
  topReasons: Array<{ why: string; count: number }>;
}

/** What the scanner decided in the last hour, as counts: the launches it skipped are one line, not a list. */
export function scannerSummary(at = now(), windowSec = 3600): ScannerSummary {
  const rows = db()
    .prepare('select onchain_status, onchain_reasons from signals where scanned_at > ?')
    .all(at - windowSec) as Array<{ onchain_status: string; onchain_reasons: string }>;
  const tally = new Map<string, number>();
  let passed = 0;
  let refused = 0;
  let skipped = 0;
  for (const r of rows) {
    if (r.onchain_status === 'pass') {
      passed += 1;
      continue;
    }
    if (r.onchain_status === 'refused') refused += 1;
    else skipped += 1;
    const why = plainReason(parseReasons(r.onchain_reasons, 1)[0]);
    if (why !== UNKNOWN) tally.set(why, (tally.get(why) ?? 0) + 1);
  }
  const topReasons = [...tally.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([why, count]) => ({ why, count }));
  return { windowSec, scanned: rows.length, passed, refused, skipped, topReasons };
}

export function activityJson(limit = 10) {
  const page = journalPage(currentMode(), limit, null).filter((x) => x.entry.token !== null);
  const pools = dexscreenerLinks(page.map((x) => x.entry.token!));
  const activity: ActivityRow[] = page.map(({ entry: e, row }) => ({
    at: e.at,
    token: e.token!,
    name: safeName(row.name, 60),
    symbol: safeName(row.symbol?.replace(/^\$+/, ''), 20),
    kind: e.kind,
    label: e.label,
    text: e.text,
    sizeHype: e.kind === 'bought' || e.kind === 'buy_sent' ? decOrNull(e.sizeWei) : null,
    txUrl: e.txHash ? txUrl(e.txHash) : null,
    oldRules: e.oldRules,
    montraUrl: montraTokenUrl(e.token!),
    dexscreenerUrl: pools.get(e.token!) ?? null,
  }));
  return { generatedAt: now(), count: activity.length, activity, scanner: scannerSummary() };
}

// ---------------------------------------------------------------------------
// /pulse.json: how busy Montra is, from the launches the watcher stored

export interface PulseHour {
  /** Unix seconds where this hour starts. */
  start: number;
  /** New launches in this hour, or "unknown" for an hour that ended before the watcher started. */
  launches: number | Unknown;
}

/**
 * New launches in the last hour and the last 24 hours, one bar per rolling hour (oldest
 * first, the last bar is the last 60 minutes), plus how many tokens passed the on-chain
 * checks in that window. A launch counts at its launch time, else when it was first seen.
 * Hours that ended before the watcher stored its first launch are "unknown", never 0, and
 * `windowSec` / `since` say how much of the 24 hours is really covered.
 *
 * The bars and the totals count the same launches: the known bars add up to launches24h
 * exactly and the last bar is launches1h (a public report found the clock-hour bars adding
 * up to more than the headline, because the first bar also held launches from before the
 * watcher started).
 */
export function pulseJson(at = now()) {
  const d = db();
  const from = at - 86_400;
  const firstSeen = (d.prepare('select min(first_seen_at) t from launches').get() as { t: number | null }).t;
  const times = (
    d.prepare('select coalesce(launched_at, first_seen_at) t from launches where coalesce(launched_at, first_seen_at) > ?').all(from) as Array<{
      t: number;
    }>
  ).map((r) => r.t);
  // The window the numbers really cover: 24 hours, or since the watcher's first stored launch.
  const since = firstSeen !== null && firstSeen > from ? firstSeen : from;
  const known = (start: number): boolean => firstSeen !== null && start + 3600 > firstSeen;
  // Bar i covers (start, start + 3600]: the last bar ends now.
  const hourly: PulseHour[] = Array.from({ length: 24 }, (_, i) => {
    const start = from + i * 3600;
    return { start, launches: known(start) ? 0 : UNKNOWN };
  });
  for (const t of times) {
    if (t <= since || t > at) continue;
    const h = hourly[Math.min(23, Math.max(0, Math.ceil((t - from) / 3600) - 1))]!;
    if (typeof h.launches === 'number') h.launches += 1;
  }
  const launches1h = times.filter((t) => t > Math.max(at - 3600, since) && t <= at).length;
  const launches24h = times.filter((t) => t > since && t <= at).length;
  const passed24h = (
    d.prepare(`select count(distinct token) n from scan_runs where status = 'pass' and at > ?`).get(since) as { n: number }
  ).n;
  const last = (d.prepare('select max(coalesce(launched_at, first_seen_at)) t from launches').get() as { t: number | null }).t;
  return {
    generatedAt: at,
    launches1h,
    launches24h,
    passed24h,
    /** Seconds the 24 hour numbers really cover (less than a day while the watcher is younger than that). */
    windowSec: firstSeen === null ? 0 : at - since,
    /** When the watcher stored its first launch, or "unknown". */
    watchingSince: firstSeen ?? UNKNOWN,
    lastLaunchAt: last ?? UNKNOWN,
    hourly,
  };
}

// ---------------------------------------------------------------------------
// /trades.json

export interface PageQuery {
  mode: ModeFilter;
  limit: number;
  before: number | null;
}

interface TradeRow {
  id: number;
  position_id: number | null;
  token: string;
  side: string;
  at: number;
  dry_run: number;
  amount_in: string;
  amount_out: string | null;
  usd_per_hype: number | null;
  usd_source: string | null;
  tx_hash: string | null;
  status: string;
  reason: string | null;
  name: string | null;
  symbol: string | null;
  onchain_score: number | null;
  builder_score: number | null;
  s_verdict: string | null;
  p_verdict: string | null;
  builder_reasons: string | null;
  github_url: string | null;
}

/** HYPE per whole token for a trade, exact to 18 decimals, or "unknown". */
function tradePrice(side: string, amountIn: string, amountOut: string | null): string | Unknown {
  const i = big(amountIn);
  const o = big(amountOut);
  if (i === null || o === null || i <= 0n || o <= 0n) return UNKNOWN;
  const [hypeWei, tokenUnits] = side === 'buy' ? [i, o] : [o, i];
  return formatUnits((hypeWei * 10n ** 18n) / tokenUnits, 18);
}

export async function tradesJson(q: PageQuery) {
  const m = modeClause(q.mode, 't.dry_run');
  const rows = db()
    .prepare(
      `select t.id, t.position_id, t.token, t.side, t.at, t.dry_run, t.amount_in, t.amount_out, t.usd_per_hype, t.usd_source,
              t.tx_hash, t.status, t.reason, s.name, s.symbol, s.onchain_score, s.builder_score,
              s.builder_verdict s_verdict, p.builder_verdict p_verdict, s.builder_reasons, s.github_url
       from trades t
       left join positions p on p.id = t.position_id
       left join signals s on s.token = lower(t.token)
       where ${m.sql} and (? is null or t.id < ?)
       order by t.id desc limit ?`,
    )
    .all(...m.params, q.before, q.before, q.limit) as TradeRow[];
  const calls = postLinks(
    'call',
    rows.map((r) => r.token),
  );
  const pools = dexscreenerLinks(rows.map((r) => r.token));

  // Each trade's position, with the same figures as /state.json (value, result, take-profit progress).
  const posIds = [...new Set(rows.map((r) => r.position_id).filter((x): x is number => typeof x === 'number'))];
  const posRows = posIds.length
    ? (db()
        .prepare(`select ${HOLDING_COLUMNS} from positions p left join signals s on s.token = lower(p.token) where p.id in (select value from json_each(?))`)
        .all(JSON.stringify(posIds)) as HoldingRow[])
    : [];
  const holding = (p: HoldingRow): boolean => (p.status !== 'closed' || isMoonbag(p)) && (big(p.tokens_left) ?? 0n) > 0n;
  const [price, quotes] = await Promise.all([
    withTimeout(hypeUsd()),
    Promise.all(posRows.map((p) => (holding(p) ? quoteValueWei(p.token, big(p.tokens_left) ?? 0n) : Promise.resolve(0n)))),
  ]);
  const usdNow = price ? price.usd : null;
  const ctx = holdingContext(posRows, q.mode === 'all' ? currentMode() : q.mode);
  const posById = new Map(posRows.map((p, i) => [p.id, holdingJson(p, quotes[i] ?? null, usdNow, ctx)]));
  const tokenCalls = callMarketCaps(rows.map((r) => r.token), q.mode === 'all' ? currentMode() : q.mode);
  const supplies = circulatingSupplies(rows.map((r) => r.token));

  const trades = rows.map((r) => {
    const token = r.token.toLowerCase();
    const isBuy = r.side === 'buy';
    const pos = r.position_id !== null ? (posById.get(r.position_id) ?? null) : null;
    const live = liveMarket()?.quote(token) ?? null;
    const callCap = tokenCalls.get(token) ?? null;
    const hypeWei = big(isBuy ? r.amount_in : r.amount_out);
    const tokenUnits = big(isBuy ? r.amount_out : r.amount_in);
    const figures = pos
      ? {
          callMcapUsd: pos.callMcapUsd,
          mcapNowUsd: pos.mcapNowUsd,
          multipleFromCall: pos.multipleFromCall,
          investedHype: pos.investedHype,
          investedUsd: pos.investedUsd,
          valueHype: pos.valueHype,
          valueUsd: pos.valueUsd,
          valueEstimated: pos.valueEstimated,
          pnlHype: pos.pnlHype,
          pnlUsd: pos.pnlUsd,
          pnlPct: pos.pnlPct,
          takeProfitProgress: pos.takeProfitProgress,
        }
      : {
          callMcapUsd: callCap ?? UNKNOWN,
          mcapNowUsd: live ? live.marketCapUsd : UNKNOWN,
          multipleFromCall: marketMultiple(live ? live.marketCapUsd : null, callCap) ?? UNKNOWN,
          investedHype: UNKNOWN,
          investedUsd: UNKNOWN,
          valueHype: UNKNOWN,
          valueUsd: UNKNOWN,
          valueEstimated: false,
          pnlHype: UNKNOWN,
          pnlUsd: UNKNOWN,
          pnlPct: UNKNOWN,
          takeProfitProgress: { targetMultiple: UNKNOWN, multiple: UNKNOWN, progress: UNKNOWN, basis: UNKNOWN, reached: false } as TakeProfitProgress,
        };
    const hypeSide = isBuy ? r.amount_in : r.amount_out;
    const tokenSide = isBuy ? r.amount_out : r.amount_in;
    const call = isBuy ? (calls.get(token) ?? null) : null;
    const sentAt = sendTime(r);
    return {
      id: r.id,
      /** When the agent's loop decided the trade (the journal's tick time). */
      at: r.at,
      /** When the send function recorded the transaction (the sends table), or "unknown". Show this one. */
      sentAt: sentAt ?? UNKNOWN,
      /** When the call for this buy was posted, or "unknown" (no call stored, or a sell). */
      callAt: call ? call.at : UNKNOWN,
      mode: modeOf(r.dry_run),
      status: r.status,
      positionId: r.position_id,
      token,
      name: safeName(r.name, 60),
      symbol: safeName(r.symbol?.replace(/^\$+/, ''), 20),
      side: isBuy ? 'buy' : 'sell',
      hype: dec(hypeSide),
      tokens: dec(tokenSide),
      priceHype: tradePrice(r.side, r.amount_in, r.amount_out),
      usdPerHype: numOr(r.usd_per_hype),
      usdSource: publicText(r.usd_source, 80) ?? UNKNOWN,
      txHash: isTxHash(r.tx_hash) ? r.tx_hash : null,
      txUrl: isTxHash(r.tx_hash) ? txUrl(r.tx_hash) : null,
      call,
      onchainScore: numOr(r.onchain_score),
      builder: builderJson(r.p_verdict ?? r.s_verdict, r.builder_score, r.builder_reasons, r.github_url),
      reason: plainNote(r.reason),
      /** The market cap at this trade's own fill price (fees and price impact included), or "unknown". */
      fillMcapUsd: fillMarketCapUsd(hypeWei, tokenUnits, supplies.get(token), num(r.usd_per_hype)) ?? UNKNOWN,
      /**
       * The figures of the trade's position (the same as on /state.json): investedHype/Usd,
       * valueHype/Usd, pnlHype/Usd/Pct and takeProfitProgress are the whole position's, not
       * this one trade's; "unknown" for a trade without a position.
       */
      ...figures,
      positionStatus: pos ? pos.status : UNKNOWN,
      montraUrl: montraTokenUrl(token),
      dexscreenerUrl: pools.get(token) ?? null,
    };
  });
  return { generatedAt: now(), mode: q.mode, count: trades.length, trades };
}

const SENT_OK = "('simulated', 'sent', 'confirmed')";

/**
 * When the send function recorded a trade's transaction (read-only, the sends table):
 * by its tx hash, else (a simulated trade has none) the first matching send of the same
 * token, side and mode at or after the trade's tick. Null when no send is found.
 */
function sendTime(t: { token: string; side: string; at: number; dry_run: number; tx_hash: string | null }): number | null {
  const d = db();
  if (isTxHash(t.tx_hash)) {
    const r = d.prepare(`select min(at) at from sends where lower(tx_hash) = ? and status in ${SENT_OK}`).get(t.tx_hash.toLowerCase()) as { at: number | null };
    if (typeof r.at === 'number') return r.at;
  }
  const r = d
    .prepare(
      `select min(at) at from sends where ref = ? and purpose = ? and dry_run = ? and status in ${SENT_OK} and at >= ? and at <= ?`,
    )
    .get(t.token.toLowerCase(), t.side === 'buy' ? 'trade_buy' : 'trade_sell', t.dry_run, t.at, t.at + 600) as { at: number | null };
  return typeof r.at === 'number' ? r.at : null;
}

// ---------------------------------------------------------------------------
// /decisions.json

/**
 * The agent journal, one line per buy attempt: the steps of one evaluation collapse
 * into one line, only a confirmed (or, in test mode, simulated) send reads "Bought",
 * every other attempt "Planned, not bought" or "Not bought" with the reason in plain
 * words. Exits are one line each, flagged when they ran under the older exit rules.
 * Transaction hashes are served as explorer links only.
 */
export function decisionsJson(q: PageQuery) {
  const page = journalPage(q.mode, q.limit, q.before);
  const decisions = page.map(({ entry: e, row: r }) => ({
    id: e.id,
    at: e.at,
    mode: modeOf(e.dryRun),
    token: e.token,
    name: safeName(r.name, 60),
    symbol: safeName(r.symbol?.replace(/^\$+/, ''), 20),
    kind: e.kind,
    label: e.label,
    text: e.text,
    oldRules: e.oldRules,
    txUrl: e.txHash ? txUrl(e.txHash) : null,
    onchainScore: numOr(r.onchain_score),
    builder: builderJson(r.builder_verdict, r.builder_score, r.builder_reasons, r.github_url ?? r.s_github),
    sizeHype: e.kind === 'bought' || e.kind === 'buy_sent' || e.kind === 'planned' ? decOrNull(e.sizeWei) : null,
    sizeUsd: e.kind === 'bought' || e.kind === 'buy_sent' || e.kind === 'planned' ? e.sizeUsd : null,
  }));
  const last = page[page.length - 1];
  return {
    generatedAt: now(),
    mode: q.mode,
    count: decisions.length,
    /** Pass as `before` for the next (older) page. */
    nextBefore: last ? last.entry.minId : null,
    exitRulesSince: EXIT_RULES_SINCE,
    decisions,
  };
}

// ---------------------------------------------------------------------------
// /burns.json

interface BurnRow {
  id: number;
  at: number;
  source: string;
  hype_in_wei: string;
  tokens_bought: string | null;
  tokens_burned: string | null;
  swap_tx: string | null;
  burn_tx: string | null;
  supply_before: string | null;
  supply_after: string | null;
  dry_run: number;
  status: string;
  note: string | null;
}

const BURN_OK = ['done', 'simulated'];

export function burnsJson(q: PageQuery) {
  const m = modeClause(q.mode);
  const rows = db()
    .prepare(`select * from burns where ${m.sql} and (? is null or id < ?) order by id desc limit ?`)
    .all(...m.params, q.before, q.before, q.limit) as BurnRow[];
  const totals = db()
    .prepare(`select tokens_burned, hype_in_wei from burns where ${m.sql} and status in ('done', 'simulated')`)
    .all(...m.params) as Array<{ tokens_burned: string | null; hype_in_wei: string }>;
  return {
    generatedAt: now(),
    mode: q.mode,
    token: config.token ?? UNKNOWN,
    /** False until $ESCOPE is launched: there is nothing to burn before that. */
    tokenLaunched: !!config.token,
    totalBurned: formatUnits(sumUnits(totals.map((t) => t.tokens_burned)), 18),
    totalHypeIn: formatUnits(sumUnits(totals.map((t) => t.hype_in_wei)), 18),
    count: rows.length,
    burns: rows.map((r) => ({
      id: r.id,
      at: r.at,
      mode: modeOf(r.dry_run),
      source: r.source === 'settlement' ? 'settlement' : 'buyback',
      status: publicText(r.status, 20) ?? UNKNOWN,
      counted: BURN_OK.includes(r.status),
      hypeIn: dec(r.hype_in_wei),
      tokensBought: dec(r.tokens_bought),
      tokensBurned: dec(r.tokens_burned),
      swapTx: isTxHash(r.swap_tx) ? r.swap_tx : null,
      swapTxUrl: isTxHash(r.swap_tx) ? txUrl(r.swap_tx) : null,
      burnTx: isTxHash(r.burn_tx) ? r.burn_tx : null,
      burnTxUrl: isTxHash(r.burn_tx) ? txUrl(r.burn_tx) : null,
      supplyBefore: dec(r.supply_before),
      supplyAfter: dec(r.supply_after),
      note: publicText(r.note, 200),
    })),
  };
}

// ---------------------------------------------------------------------------
// /settlements.json

interface SettlementRow {
  id: number;
  week: string;
  at: number;
  dry_run: number;
  status: string;
  wallet_value_wei: string | null;
  capital_in_wei: string | null;
  taken_out_wei: string | null;
  hwm_before_wei: string | null;
  profit_wei: string | null;
  buyback_wei: string | null;
  costs_wei: string | null;
  stays_wei: string | null;
  hwm_after_wei: string | null;
  wallet_after_wei: string | null;
  usd_per_hype: number | null;
  reason: string | null;
  txs_json: string | null;
}

const TX_LABELS: Record<string, string> = {
  costs: 'running costs transfer',
  buyback: 'transfer to the buyback wallet',
  swaps: 'buyback swap',
  burns: 'burn',
};

/**
 * Settlement transactions. The settlement job stores { costs, buyback, swaps[], burns[] };
 * a plain array of hashes is read too. Only well-formed tx hashes are served.
 */
function txList(json: string | null): Array<{ hash: string; url: string; label: string }> {
  let v: unknown = null;
  try {
    v = json ? JSON.parse(json) : null;
  } catch {
    v = null;
  }
  const out: Array<{ hash: string; url: string; label: string }> = [];
  const seen = new Set<string>();
  const push = (x: unknown, label: string): void => {
    const h = typeof x === 'string' ? x : x && typeof x === 'object' && 'hash' in x ? (x as { hash: unknown }).hash : null;
    if (!isTxHash(h) || seen.has(h.toLowerCase())) return;
    seen.add(h.toLowerCase());
    out.push({ hash: h, url: txUrl(h), label });
  };
  if (Array.isArray(v)) for (const x of v) push(x, 'transaction');
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      const label = TX_LABELS[k] ?? 'transaction';
      if (Array.isArray(x)) for (const y of x) push(y, label);
      else push(x, label);
    }
  }
  return out.slice(0, 20);
}

export function settlementsJson(q: PageQuery) {
  const m = modeClause(q.mode);
  const rows = db()
    .prepare(
      `select id, week, at, dry_run, status, wallet_value_wei, capital_in_wei, taken_out_wei, hwm_before_wei, profit_wei,
              buyback_wei, costs_wei, stays_wei, hwm_after_wei, wallet_after_wei, usd_per_hype, reason, txs_json
       from settlements where ${m.sql} and (? is null or id < ?) order by id desc limit ?`,
    )
    .all(...m.params, q.before, q.before, q.limit) as SettlementRow[];
  return {
    generatedAt: now(),
    mode: q.mode,
    count: rows.length,
    settlements: rows.map((r) => ({
      id: r.id,
      week: publicText(r.week, 40) ?? UNKNOWN,
      at: r.at,
      mode: modeOf(r.dry_run),
      status: publicText(r.status, 24) ?? UNKNOWN,
      walletValueHype: dec(r.wallet_value_wei),
      capitalInHype: dec(r.capital_in_wei),
      takenOutHype: dec(r.taken_out_wei),
      hwmBeforeHype: dec(r.hwm_before_wei),
      profitHype: dec(r.profit_wei),
      buybackHype: dec(r.buyback_wei),
      costsHype: dec(r.costs_wei),
      staysHype: dec(r.stays_wei),
      hwmAfterHype: dec(r.hwm_after_wei),
      walletAfterHype: dec(r.wallet_after_wei),
      usdPerHype: numOr(r.usd_per_hype),
      reason: publicText(r.reason, 300),
      txs: txList(r.txs_json),
    })),
  };
}

// ---------------------------------------------------------------------------
// holdings: what the agent bought, where each one stands, and the result

/** A sell quote per token and amount, shared for a few seconds by /state.json and /trades.json. */
const QUOTE_TTL_MS = 10_000;
const quoteMemo = new Map<string, { at: number; p: Promise<bigint | null> }>();

/** Tests only: forget the shared sell quotes. */
export function clearQuoteMemoForTest(): void {
  quoteMemo.clear();
}

/**
 * The sell-side value of `amount` tokens (LaunchRouter.quoteExactIn), bounded in time.
 * A quote still running when the time is up keeps running and serves the next request
 * within QUOTE_TTL_MS, so a slow RPC does not leave every page "unknown".
 */
async function quoteValueWei(token: string, amount: bigint): Promise<bigint | null> {
  if (amount <= 0n) return 0n;
  const key = `${token.toLowerCase()}:${amount}`;
  const t = Date.now();
  for (const [k, v] of quoteMemo) if (t - v.at > QUOTE_TTL_MS) quoteMemo.delete(k);
  let m = quoteMemo.get(key);
  if (!m) {
    m = { at: t, p: sellValueWei(token as Address, amount).catch(() => null) };
    quoteMemo.set(key, m);
  }
  return withTimeout(m.p);
}

/**
 * Circulating supply (supply less burned) in whole tokens per token, from the Montra
 * card the scanner stored (signals.raw_json card), the same supply the call's market
 * cap uses. Tokens without a stored supply are left out.
 */
function circulatingSupplies(tokens: string[]): Map<string, number> {
  const out = new Map<string, number>();
  const unique = [...new Set(tokens.map((t) => t.toLowerCase()))];
  if (!unique.length) return out;
  const rows = db()
    .prepare(
      `select token, case when json_valid(raw_json) then json_extract(raw_json, '$.card.supply') end supply,
              case when json_valid(raw_json) then json_extract(raw_json, '$.card.burned') end burned
       from signals where token in (select value from json_each(?))`,
    )
    .all(JSON.stringify(unique)) as Array<{ token: string; supply: unknown; burned: unknown }>;
  for (const r of rows) {
    const supply = big(r.supply);
    if (supply === null || supply <= 0n) continue;
    const circ = supply - (big(r.burned) ?? 0n);
    if (circ > 0n) out.set(r.token.toLowerCase(), Number(formatUnits(circ, 18)));
  }
  return out;
}

/** HYPE per whole token (both sides 18 decimals) as a float, or null. */
function priceHype(hypeWei: bigint | null, tokenUnits: bigint | null): number | null {
  if (hypeWei === null || tokenUnits === null || hypeWei <= 0n || tokenUnits <= 0n) return null;
  const p = Number((hypeWei * 10n ** 18n) / tokenUnits) / 1e18;
  return Number.isFinite(p) && p > 0 ? p : null;
}

/**
 * The market cap in USD at a trade's own fill price: HYPE per token times the circulating
 * supply times the trade's HYPE/USD rate. Fees and price impact are inside the fill
 * price, so it is the trade's result, close to but not the pool's spot market cap.
 */
export function fillMarketCapUsd(hypeWei: bigint | null, tokenUnits: bigint | null, circulating: number | null | undefined, usdPerHype: number | null): number | null {
  const p = priceHype(hypeWei, tokenUnits);
  if (p === null || !circulating || circulating <= 0 || !usdPerHype || !Number.isFinite(usdPerHype) || usdPerHype <= 0) return null;
  const mcap = p * circulating * usdPerHype;
  return Number.isFinite(mcap) && mcap > 0 ? Number(mcap.toFixed(2)) : null;
}

/** Price now over the position's entry price (cost over tokens bought), the multiple the take-profit uses. */
export function entryMultiple(valueWei: bigint, tokensLeft: bigint, costWei: bigint, tokensBought: bigint): number | null {
  if (tokensLeft <= 0n || costWei <= 0n || tokensBought <= 0n || valueWei < 0n) return null;
  const m = Number((valueWei * tokensBought * 1_000_000n) / (tokensLeft * costWei)) / 1e6;
  return Number.isFinite(m) ? m : null;
}

/** HYPE (a decimal string) times the HYPE/USD price, as "4.70"; "unknown" without either. */
function usdOf(hype: bigint | null, usdPerHype: number | null): string | Unknown {
  if (hype === null || !usdPerHype || !Number.isFinite(usdPerHype)) return UNKNOWN;
  return (Number(formatUnits(hype, 18)) * usdPerHype).toFixed(2);
}

const pctOf = (wei: bigint, cost: bigint): number => Number((wei * 1_000_000n) / cost) / 10_000;

export interface TakeProfitProgress {
  /** The take-profit target as a multiple of the entry price (3 for 3x), or "unknown". */
  targetMultiple: number | Unknown;
  /** The price now over the position's entry price, or "unknown". */
  multiple: number | Unknown;
  /** multiple / targetMultiple: 1 means the target is reached. "unknown" when either is unknown. */
  progress: number | Unknown;
  /**
   * Where `multiple` comes from: 'sell_quote' (the pool's sell quote for the tokens left, what
   * the exit rule uses), 'market_cap' (no sell quote right now: market cap now over the market
   * cap at the entry price, an estimate), or "unknown".
   */
  basis: 'sell_quote' | 'market_cap' | Unknown;
  /** True once the take-profit sale ran. */
  reached: boolean;
}

export interface PositionFigures {
  /** The market cap when the agent called the token (the call's entry market cap), or "unknown". */
  callMcapUsd: number | Unknown;
  /** The market cap now from the live cache, or "unknown". */
  mcapNowUsd: number | Unknown;
  /** mcapNowUsd over callMcapUsd, or "unknown". */
  multipleFromCall: number | Unknown;
  /** HYPE spent on the buy, fees included, and its USD at the HYPE price now. */
  investedHype: string | Unknown;
  investedUsd: string | Unknown;
  /** What the tokens still held are worth now (0 when none are left), and in USD at the HYPE price now. */
  valueHype: string | Unknown;
  valueUsd: string | Unknown;
  /** True when valueHype is an estimate from the market cap (no sell quote right now). */
  valueEstimated: boolean;
  /** HYPE already received from sales. */
  proceedsHype: string | Unknown;
  /** The position's result: value now plus sales, less the cost. In USD at the HYPE price now. */
  pnlHype: string | Unknown;
  pnlUsd: string | Unknown;
  pnlPct: number | Unknown;
  takeProfitProgress: TakeProfitProgress;
}

export interface FigureInput {
  cost_wei: string;
  tokens_bought: string;
  tokens_left: string;
  proceeds_wei: string;
  tp_done: string | null;
  status: string;
}

export interface FigureContext {
  /** The sell quote of the tokens left, null when not known. */
  quoteWei: bigint | null;
  /** HYPE/USD now, null when not known. */
  usdPerHype: number | null;
  callMcapUsd: number | null;
  mcapNowUsd: number | null;
  /** Circulating supply in whole tokens, null when not known. */
  circulating: number | null;
  /** The take-profit targets (exits.takeProfit atMultiple), lowest first. */
  targets: number[];
}

function parseTpDone(v: unknown): number[] {
  try {
    const a = typeof v === 'string' ? (JSON.parse(v) as unknown) : null;
    return Array.isArray(a) ? a.filter((x): x is number => typeof x === 'number' && Number.isFinite(x)) : [];
  } catch {
    return [];
  }
}

/**
 * Every number a visitor needs for one position: market cap at the call and now, what
 * went in, what it is worth now, the result and how far it is from the take-profit.
 * Never guesses a 0: anything not known is "unknown". The value is the pool's sell
 * quote; without one, an estimate from the market cap (flagged valueEstimated).
 */
export function positionFigures(p: FigureInput, c: FigureContext): PositionFigures {
  const cost = big(p.cost_wei);
  const bought = big(p.tokens_bought);
  const left = big(p.tokens_left) ?? 0n;
  const proceeds = big(p.proceeds_wei) ?? 0n;
  const done = parseTpDone(p.tp_done);
  const target = c.targets.find((t) => !done.includes(t)) ?? (c.targets.length ? c.targets[c.targets.length - 1]! : null);
  const reached = target !== null && done.includes(target);

  // The multiple from the entry price: the sell quote, else the market cap estimate.
  let multiple: number | null = null;
  let basis: TakeProfitProgress['basis'] = UNKNOWN;
  if (left > 0n && cost !== null && bought !== null && c.quoteWei !== null) {
    multiple = entryMultiple(c.quoteWei, left, cost, bought);
    if (multiple !== null) basis = 'sell_quote';
  }
  const entryPrice = priceHype(cost, bought);
  if (multiple === null && left > 0n && entryPrice !== null && c.mcapNowUsd !== null && c.usdPerHype && c.circulating) {
    const m = c.mcapNowUsd / c.usdPerHype / (entryPrice * c.circulating);
    if (Number.isFinite(m) && m > 0) {
      multiple = Number(m.toPrecision(4));
      basis = 'market_cap';
    }
  }

  let value: bigint | null = null;
  let estimated = false;
  if (left === 0n) value = 0n;
  else if (c.quoteWei !== null) value = c.quoteWei;
  else if (basis === 'market_cap' && multiple !== null && cost !== null && bought !== null && bought > 0n) {
    // The cost of the tokens left, times the multiple (4 significant digits, exact in millionths).
    value = (((cost * left) / bought) * BigInt(Math.round(multiple * 1_000_000))) / 1_000_000n;
    estimated = true;
  }
  const pnl = value !== null && cost !== null && cost > 0n ? value + proceeds - cost : null;
  const callMult = marketMultiple(c.mcapNowUsd, c.callMcapUsd);
  return {
    callMcapUsd: c.callMcapUsd ?? UNKNOWN,
    mcapNowUsd: c.mcapNowUsd ?? UNKNOWN,
    multipleFromCall: callMult ?? UNKNOWN,
    investedHype: dec(p.cost_wei),
    investedUsd: usdOf(cost, c.usdPerHype),
    valueHype: value === null ? UNKNOWN : formatUnits(value, 18),
    valueUsd: usdOf(value, c.usdPerHype),
    valueEstimated: estimated,
    proceedsHype: dec(p.proceeds_wei),
    pnlHype: pnl === null ? UNKNOWN : formatUnits(pnl, 18),
    pnlUsd: usdOf(pnl, c.usdPerHype),
    pnlPct: pnl === null || cost === null || cost <= 0n ? UNKNOWN : pctOf(pnl, cost),
    takeProfitProgress: {
      targetMultiple: target ?? UNKNOWN,
      multiple: multiple === null ? UNKNOWN : Number(multiple.toPrecision(4)),
      progress: multiple === null || target === null ? UNKNOWN : Number((multiple / target).toPrecision(4)),
      basis,
      reached,
    },
  };
}

/** The take-profit targets from the live limits (lowest first), [] when the limits cannot be read. */
function takeProfitTargets(): number[] {
  try {
    return loadRisk()
      .exits.takeProfit.map((r) => r.atMultiple)
      .filter((m) => typeof m === 'number' && Number.isFinite(m) && m > 0)
      .sort((a, b) => a - b);
  } catch {
    return [];
  }
}

interface TradeFacts {
  buyTx: string | null;
  buyAt: number | null;
  sellTx: string | null;
  sellAt: number | null;
  /** The last sale's HYPE out, tokens in and HYPE/USD rate (for the market cap it sold at). */
  sellHype: bigint | null;
  sellTokens: bigint | null;
  sellUsd: number | null;
}

/** The buy and the last sale of each position (sent and settled ones only), from the trades table. */
function tradeFacts(positionIds: number[]): Map<number, TradeFacts> {
  const out = new Map<number, TradeFacts>();
  if (!positionIds.length) return out;
  const rows = db()
    .prepare(
      `select position_id, side, at, amount_in, amount_out, usd_per_hype, tx_hash from trades
       where position_id in (select value from json_each(?)) and status in ('confirmed', 'simulated')
       order by id asc`,
    )
    .all(JSON.stringify(positionIds)) as Array<{
    position_id: number;
    side: string;
    at: number;
    amount_in: string;
    amount_out: string | null;
    usd_per_hype: number | null;
    tx_hash: string | null;
  }>;
  for (const r of rows) {
    const f = out.get(r.position_id) ?? { buyTx: null, buyAt: null, sellTx: null, sellAt: null, sellHype: null, sellTokens: null, sellUsd: null };
    if (r.side === 'buy' && f.buyAt === null) {
      f.buyAt = r.at;
      f.buyTx = isTxHash(r.tx_hash) ? r.tx_hash : null;
    }
    if (r.side === 'sell' && big(r.amount_out) !== null) {
      f.sellAt = r.at;
      f.sellTx = isTxHash(r.tx_hash) ? r.tx_hash : null;
      f.sellHype = big(r.amount_out);
      f.sellTokens = big(r.amount_in);
      f.sellUsd = num(r.usd_per_hype);
    }
    out.set(r.position_id, f);
  }
  return out;
}

interface HoldingRow {
  id: number;
  token: string;
  status: string;
  parked_at: number | null;
  opened_at: number;
  closed_at: number | null;
  cost_wei: string;
  tokens_bought: string;
  tokens_left: string;
  proceeds_wei: string;
  tp_done: string | null;
  exit_reason: string | null;
  builder_verdict: string | null;
  name: string | null;
  symbol: string | null;
  s_verdict: string | null;
  builder_score: number | null;
  builder_reasons: string | null;
  github_url: string | null;
  onchain_score: number | null;
  raw_json: string | null;
}

/** Closed positions /state.json lists. */
const CLOSED_LIMIT = 50;

const HOLDING_COLUMNS = `p.id, p.token, p.status, p.parked_at, p.opened_at, p.closed_at, p.cost_wei, p.tokens_bought, p.tokens_left,
  p.proceeds_wei, p.tp_done, p.exit_reason, p.builder_verdict,
  s.name, s.symbol, s.builder_verdict s_verdict, s.builder_score, s.builder_reasons, s.github_url, s.onchain_score, s.raw_json`;

/** A closed position that kept tokens: the take-profit sold enough to take out the initial + 10% and kept a moonbag. */
const isMoonbag = (p: { status: string; tokens_left: string }): boolean => p.status === 'closed' && (big(p.tokens_left) ?? 0n) > 0n;

/** Shared lookups for a set of positions: call market caps, supplies, links and trades. */
function holdingContext(rows: HoldingRow[], mode: Mode) {
  const tokens = rows.map((r) => r.token);
  return {
    calls: callMarketCaps(tokens, mode),
    supplies: circulatingSupplies(tokens),
    pools: dexscreenerLinks(tokens),
    trades: tradeFacts(rows.map((r) => r.id)),
    targets: takeProfitTargets(),
    copies: copyWalletsByPosition(rows.map((r) => r.id)),
  };
}

/** One position for the pages: identity, status, links and every figure (see positionFigures). */
function holdingJson(p: HoldingRow, quote: bigint | null, usdPerHype: number | null, ctx: ReturnType<typeof holdingContext>) {
  const token = p.token.toLowerCase();
  const live = liveMarket()?.quote(token) ?? null;
  const callCap = ctx.calls.get(token) ?? null;
  const f = positionFigures(p, {
    quoteWei: quote,
    usdPerHype,
    callMcapUsd: callCap,
    mcapNowUsd: live ? live.marketCapUsd : null,
    circulating: ctx.supplies.get(token) ?? null,
    targets: ctx.targets,
  });
  const t = ctx.trades.get(p.id);
  const moonbag = isMoonbag(p);
  const parked = p.status === 'parked';
  const status = moonbag ? ('moonbag' as const) : p.status === 'closed' ? ('closed' as const) : parked ? ('parked' as const) : ('open' as const);
  const left = big(p.tokens_left) ?? 0n;
  const proceeds = big(p.proceeds_wei) ?? 0n;
  const atScan = extractNumbers(null, p.raw_json).marketCapUsd;
  const m = marketNow(token, atScan, callCap);
  const cost = big(p.cost_wei);
  const realized = p.status === 'closed' ? proceeds - (cost ?? 0n) : null;
  return {
    id: p.id,
    token,
    name: safeName(p.name, 60),
    symbol: safeName(p.symbol?.replace(/^\$+/, ''), 20),
    /**
     * 'open' takes a slot of maxOpenPositions; 'parked' was open longer than
     * exits.parkAfterHours without its take-profit: no slot, still waits for the
     * take-profit, never sold at a loss. 'moonbag': the take-profit sold enough to take
     * out the initial + 10% and the rest is kept. 'closed': nothing left.
     */
    status,
    /** Some tokens were sold while the position is still open (older rules, or a partial sale). */
    partlySold: !moonbag && p.status !== 'closed' && proceeds > 0n && left > 0n,
    parkedAt: parked ? (p.parked_at ?? UNKNOWN) : null,
    openedAt: p.opened_at,
    closedAt: p.closed_at ?? null,
    /** Seconds since the buy. */
    ageSec: Math.max(0, now() - p.opened_at),
    costHype: dec(p.cost_wei),
    tokensBought: dec(p.tokens_bought),
    tokensLeft: dec(p.tokens_left),
    ...f,
    valueSource: quote !== null && left > 0n ? 'LaunchRouter.quoteExactIn (sell side)' : f.valueEstimated ? 'estimate: market cap now against the entry price' : left === 0n ? 'nothing left' : UNKNOWN,
    onchainScore: numOr(p.onchain_score),
    /** A copy buy: how many followed top wallets it followed; null for a signal buy. */
    copyWallets: ctx.copies.get(p.id) ?? null,
    builder: builderJson(p.builder_verdict ?? p.s_verdict, p.builder_score, p.builder_reasons, p.github_url),
    /** Market cap at scan, the base of the multiple when there was no call. */
    marketCapUsd: atScan ?? UNKNOWN,
    marketCapNowUsd: m.marketCapNowUsd,
    callMarketCapUsd: m.callMarketCapUsd,
    multipleBase: m.multipleBase,
    /** Market cap now over the base (the call, else the scan): the token's move, not the position's result. */
    multiple: m.multiple,
    peakMultiple: m.peakMultiple,
    /** The market cap at the last sale's own fill price, or "unknown" (no sale, or no supply stored). */
    soldMcapUsd: t ? (fillMarketCapUsd(t.sellHype, t.sellTokens, ctx.supplies.get(token), t.sellUsd) ?? UNKNOWN) : UNKNOWN,
    soldAt: t?.sellAt ?? null,
    /** Closed and moonbag only: sales less cost (a moonbag's tokens kept are not in it), else null. */
    realizedPnlHype: realized === null ? null : formatUnits(realized, 18),
    realizedPnlUsd: realized === null ? null : usdOf(realized, usdPerHype),
    realizedPnlPct: realized === null ? null : cost !== null && cost > 0n ? pctOf(realized, cost) : UNKNOWN,
    /** Why it closed, in plain words (closed and moonbag only). */
    exitReason: p.status === 'closed' ? plainExitReason(p.exit_reason, p.closed_at, moonbag) : null,
    /** An exit made under the older exit rules (before EXIT_RULES_SINCE). */
    oldRules: p.status === 'closed' && typeof p.closed_at === 'number' && p.closed_at < EXIT_RULES_SINCE,
    buyTxUrl: t?.buyTx ? txUrl(t.buyTx) : null,
    sellTxUrl: t?.sellTx ? txUrl(t.sellTx) : null,
    montraUrl: montraTokenUrl(token),
    dexscreenerUrl: ctx.pools.get(token) ?? null,
  };
}

export type HoldingJson = ReturnType<typeof holdingJson>;

/** Sums exact HYPE decimal strings (18 decimals) to wei; null when any is unknown. */
function sumExact(values: Array<string | Unknown>): bigint | null {
  let s = 0n;
  for (const v of values) {
    if (v === UNKNOWN || !/^-?\d+(\.\d+)?$/.test(v)) return null;
    const [i, f = ''] = v.replace('-', '').split('.') as [string, string?];
    const units = BigInt(i) * 10n ** 18n + BigInt((f + '0'.repeat(18)).slice(0, 18));
    s += v.startsWith('-') ? -units : units;
  }
  return s;
}

// ---------------------------------------------------------------------------
// /state.json

function limitsJson() {
  try {
    const r = loadRisk();
    return {
      maxTradeUsd: r.maxTradeUsd,
      maxOpenPositions: r.maxOpenPositions,
      maxTradesPerDay: r.maxTradesPerDay,
      dailyLossStopUsd: r.dailyLossStopUsd,
      totalDrawdownStopPct: r.totalDrawdownStopPct,
      gasReserveHype: r.gasReserveHype,
      slippageBps: r.slippageBps,
      minOnchainScore: r.minOnchainScore,
      buyWithoutGithub: r.buyWithoutGithub,
      noGithubSizePct: r.noGithubSizePct,
      weakBuilderSizePct: r.weakBuilderSizePct,
      maxSellImpactPct: r.maxSellImpactPct,
      buyMaxSignalAgeSec: r.buyMaxSignalAgeSec,
      /** The real-builder buy gate and the Builders List re-checks (risk.builders, with defaults). */
      builders: buildersConfig(r),
      exits: r.exits,
      /** Exits before this time (unix seconds) followed the older rules: stop loss -35%, trailing stop, liquidity break. */
      exitRulesSince: EXIT_RULES_SINCE,
      posting: r.posting,
      startingUsd: r.capital.startingUsd,
      buyback: { schedule: r.buyback.schedule, maxClipHype: r.buyback.maxClipHype, maxClipImpactPct: r.buyback.maxClipImpactPct },
      settlement: {
        schedule: r.settlement.schedule,
        minProfitUsd: r.settlement.minProfitUsd,
        buybackPct: r.settlement.buybackPct,
        costsPct: r.settlement.costsPct,
        staysPct: r.settlement.staysPct,
      },
      timezone: r.timezone,
    };
  } catch {
    return UNKNOWN;
  }
}

/** A position's result in HYPE and percent of its cost, or null when its value or cost is not known. */
export function positionPnl(valueWei: bigint | null, proceedsWei: unknown, costWei: unknown): { wei: bigint; pct: number } | null {
  const cost = big(costWei);
  const proceeds = big(proceedsWei) ?? 0n;
  if (valueWei === null || cost === null || cost <= 0n) return null;
  const wei = valueWei + proceeds - cost;
  return { wei, pct: Number((wei * 1_000_000n) / cost) / 10_000 };
}

export async function stateJson() {
  const mode = currentMode();
  const dryRun = mode === 'dry_run';
  const d = db();
  const agent = config.wallets.AGENT;
  let risk: ReturnType<typeof loadRisk> | null = null;
  try {
    risk = loadRisk();
  } catch {
    risk = null;
  }

  const flag = dryRun ? 1 : 0;
  // Every position that still holds tokens: open, parked, and the moonbags kept after a take-profit.
  const held = (
    d
      .prepare(
        `select ${HOLDING_COLUMNS} from positions p left join signals s on s.token = lower(p.token)
         where p.dry_run = ? and (p.status in ('open','parked') or (p.status = 'closed' and p.tokens_left not in ('0', '')))
         order by p.opened_at asc, p.id asc`,
      )
      .all(flag) as HoldingRow[]
  ).filter((p) => p.status !== 'closed' || isMoonbag(p));
  const closedRows = d
    .prepare(
      `select ${HOLDING_COLUMNS} from positions p left join signals s on s.token = lower(p.token)
       where p.dry_run = ? and p.status = 'closed' order by coalesce(p.closed_at, p.opened_at) desc, p.id desc limit ?`,
    )
    .all(flag, CLOSED_LIMIT) as HoldingRow[];

  // Chain and price reads, each bounded in time; failures are "unknown".
  const [chainBal, price, quotes] = await Promise.all([
    agent ? withTimeout(walletBalanceWei('AGENT', false)) : Promise.resolve(null),
    withTimeout(hypeUsd()),
    Promise.all(held.map((p) => quoteValueWei(p.token, big(p.tokens_left) ?? 0n))),
  ]);
  const paper = dryRun ? paperBalanceWei('AGENT') : null;
  const usdNow = price ? price.usd : null;
  const quoteById = new Map(held.map((p, i) => [p.id, quotes[i] ?? null]));

  const ctx = holdingContext([...held, ...closedRows], mode);
  // A builder flagged or removed on the Builders List: shown with a warning, never sold for it (never at a loss).
  const listed = builderListStatuses(held.map((p) => p.token));
  const heldJson = held.map((p) => {
    const j = holdingJson(p, quoteById.get(p.id) ?? null, usdNow, ctx);
    const ls = listed.get(p.token.toLowerCase());
    return ls && ls.status !== 'active' ? { ...j, builderStatus: ls.status, builderStatusReason: publicText(ls.reason, 200) } : j;
  });
  // Open and parked positions: both still hold their tokens and wait for the take-profit.
  const positions = heldJson.filter((p) => p.status === 'open' || p.status === 'parked');
  const moonbags = heldJson.filter((p) => p.status === 'moonbag');
  const values = held.filter((p) => p.status !== 'closed').map((p) => quoteById.get(p.id) ?? null);
  const closedJson = closedRows.map((p) => holdingJson(p, (big(p.tokens_left) ?? 0n) > 0n ? (quoteById.get(p.id) ?? null) : 0n, usdNow, ctx));

  const capitalIn = capitalInWei(dryRun);
  const capitalEvents = (d.prepare('select count(*) n from capital_events where dry_run = ?').get(flag) as { n: number }).n;
  const feeRows = d.prepare(`select amount_wei from capital_events where dry_run = ? and type = 'fee_in'`).all(flag) as Array<{
    amount_wei: string;
  }>;
  const feesIn = sumUnits(feeRows.map((r) => r.amount_wei));
  const takenOut = takenOutWei(dryRun);

  const closed = d
    .prepare(
      `select id, closed_at, cost_wei, proceeds_wei from positions where status = 'closed' and dry_run = ? and closed_at is not null
       order by closed_at asc, id asc`,
    )
    .all(flag) as Array<{ id: number; closed_at: number; cost_wei: string; proceeds_wei: string }>;
  let cum = 0n;
  let wins = 0;
  const series = closed.map((p) => {
    const pnl = (big(p.proceeds_wei) ?? 0n) - (big(p.cost_wei) ?? 0n);
    if (pnl > 0n) wins += 1;
    cum += pnl;
    return { t: p.closed_at, positionId: p.id, pnlHype: formatUnits(pnl, 18), cumHype: formatUnits(cum, 18) };
  });

  const hwmRow = d
    .prepare(
      `select week, at, hwm_after_wei from settlements where dry_run = ? and status = 'done' and hwm_after_wei is not null
       order by at desc, id desc limit 1`,
    )
    .get(flag) as { week: string; at: number; hwm_after_wei: string } | undefined;

  const burnRows = d
    .prepare(`select tokens_burned from burns where dry_run = ? and status in ('done', 'simulated')`)
    .all(flag) as Array<{ tokens_burned: string | null }>;

  // Balance shown on the page: the chain in live mode; the paper journal in dry-run (chain shown too).
  const shownBal = dryRun ? paper : chainBal;
  const allValuesKnown = values.every((v) => v !== null);
  const equity =
    shownBal !== null && allValuesKnown ? shownBal + values.reduce<bigint>((a, v) => a + (v ?? 0n), 0n) : null;
  const usd = (wei: bigint | null): string | Unknown => usdOf(wei, usdNow);

  // The summary bar: what is in the open and parked positions, what it is worth, the results.
  const invested = sumExact(positions.map((p) => p.investedHype));
  const worth = sumExact(positions.map((p) => p.valueHype));
  const sold = sumExact(positions.map((p) => p.proceedsHype));
  const unrealized = invested !== null && worth !== null && sold !== null ? worth + sold - invested : null;
  const moonbagWorth = sumExact(moonbags.map((p) => p.valueHype));

  const scanAt = lastScanAt();
  return {
    generatedAt: now(),
    mode,
    status: {
      dryRun,
      postDryRun: config.postDryRun,
      xEnabled: config.xEnabled,
      kill: isKilled(),
      paused: isPaused(),
      buyWithoutGithub: risk ? risk.buyWithoutGithub : UNKNOWN,
      scanner: { lastScanAt: scanAt ?? UNKNOWN, live: scanAt !== null && now() - scanAt <= SCANNER_LIVE_SEC },
    },
    agent: {
      address: agent ?? UNKNOWN,
      explorerUrl: agent ? addressUrl(agent) : null,
      verifyTradesUrl: agent ? `${config.montraApi}/api/wallets/${agent.toLowerCase()}/trades` : null,
      balance: {
        hype: chainBal === null ? UNKNOWN : formatUnits(chainBal, 18),
        usd: usd(chainBal),
        source: 'chain: eth_getBalance',
      },
      paperBalance: dryRun
        ? { hype: paper === null ? UNKNOWN : formatUnits(paper, 18), usd: usd(paper), source: 'dry run journal' }
        : null,
      walletValue: {
        hype: equity === null ? UNKNOWN : formatUnits(equity, 18),
        usd: usd(equity),
        source: dryRun
          ? 'paper balance plus open and parked positions at their sell quote'
          : 'balance plus open and parked positions at their sell quote',
      },
    },
    price: price ? { hypeUsd: price.usd, source: price.source, at: Math.floor(price.at / 1000) } : { hypeUsd: UNKNOWN, source: UNKNOWN, at: UNKNOWN },
    /**
     * The summary bar. USD amounts are at the HYPE price now. The value of the open and
     * parked positions is "unknown" while any of them has no value right now; valuedCount
     * says how many do, valueEstimated whether any value is a market cap estimate.
     */
    summary: {
      usdPerHype: usdNow ?? UNKNOWN,
      walletHype: shownBal === null ? UNKNOWN : formatUnits(shownBal, 18),
      walletUsd: usd(shownBal),
      /** True in test mode: the wallet is the simulated balance. */
      walletSimulated: dryRun,
      openCount: positions.filter((p) => p.status === 'open').length,
      parkedCount: positions.filter((p) => p.status === 'parked').length,
      moonbagCount: moonbags.length,
      investedHype: invested === null ? UNKNOWN : formatUnits(invested, 18),
      investedUsd: usd(invested),
      valueHype: worth === null ? UNKNOWN : formatUnits(worth, 18),
      valueUsd: usd(worth),
      valuedCount: positions.filter((p) => p.valueHype !== UNKNOWN).length,
      valueEstimated: positions.some((p) => p.valueEstimated),
      /** Open and parked positions: value now plus anything already sold, less what went in. */
      unrealizedPnlHype: unrealized === null ? UNKNOWN : formatUnits(unrealized, 18),
      unrealizedPnlUsd: usd(unrealized),
      unrealizedPnlPct: unrealized === null || invested === null || invested <= 0n ? UNKNOWN : pctOf(unrealized, invested),
      /** What the moonbags kept after a take-profit are worth now. */
      moonbagValueHype: moonbagWorth === null ? UNKNOWN : formatUnits(moonbagWorth, 18),
      moonbagValueUsd: usd(moonbagWorth),
      /** Closed positions: sales less cost (a moonbag's tokens kept are not in it). */
      realizedPnlHype: formatUnits(cum, 18),
      realizedPnlUsd: usd(cum),
      closedCount: closed.length,
      wins,
    },
    positions: {
      /** Every position still held: open and parked. */
      count: positions.length,
      /** Positions taking a slot of maxOpenPositions. */
      openCount: positions.filter((p) => p.status === 'open').length,
      /** Parked positions: no slot, still wait for the take-profit, never sold at a loss. */
      parkedCount: positions.filter((p) => p.status === 'parked').length,
      /** Moonbags: tokens kept after the take-profit sale. */
      moonbagCount: moonbags.length,
      /** Open and parked positions (see each one's status), oldest first. */
      open: positions,
      /** Everything the agent still holds (open, parked, moonbag), newest buy first. */
      held: [...heldJson].sort((a, b) => b.openedAt - a.openedAt || b.id - a.id),
      /** The latest closed positions (moonbags included, with their realized part), newest first. */
      closed: closedJson,
    },
    liveMarket: liveMarketInfo(),
    capital: {
      inHype: formatUnits(capitalIn, 18),
      events: capitalEvents,
      feesInHype: formatUnits(feesIn, 18),
      feeDeposits: feeRows.length,
      takenOutHype: formatUnits(takenOut, 18),
      startingUsd: risk ? risk.capital.startingUsd : UNKNOWN,
    },
    profit: {
      realizedHype: formatUnits(cum, 18),
      realizedUsdNow: usd(cum),
      closed: closed.length,
      wins,
      series,
    },
    hwm: hwmRow
      ? { hype: dec(hwmRow.hwm_after_wei), week: publicText(hwmRow.week, 40), at: hwmRow.at }
      : { hype: null, week: null, at: null },
    burned: { tokens: formatUnits(sumUnits(burnRows.map((b) => b.tokens_burned)), 18), count: burnRows.length },
    limits: limitsJson(),
    addresses: {
      agent: agent ?? UNKNOWN,
      buyback: config.wallets.BUYBACK ?? UNKNOWN,
      costs: config.costsAddress ?? UNKNOWN,
      token: config.token ?? UNKNOWN,
      splitter: config.splitter ?? UNKNOWN,
    },
    /**
     * Why an address above is missing, in plain words: $ESCOPE and its fee splitter do not
     * exist before the token launch, and the running costs wallet is set by the owner before
     * the first settlement. Null for an address that is set.
     */
    addressNotes: {
      costs: config.costsAddress ? null : 'not set yet (needed before the first payout)',
      token: config.token ? null : 'not launched yet',
      splitter: config.splitter ? null : config.token ? 'not deployed yet' : 'deployed with the token launch',
    },
    links: {
      explorer: 'https://elysium.kinetiq.xyz/explorer',
      montraApi: config.montraApi,
      tokenUrl: config.token ? montraTokenUrl(config.token) : null,
    },
  };
}
