/**
 * One iteration of the trading agent:
 *   1. KILL file present: idle (the send function refuses everything anyway).
 *   2. Mode: live only when liveAllowedNow() (DRY_RUN=false at start AND in
 *      .env now AND no KILL); otherwise dry-run with the paper wallet, whose
 *      start capital is recorded on the first dry-run start.
 *   3. Parking: an open position older than exits.parkAfterHours without its
 *      take-profit becomes 'parked' (frees its slot, src/agent/park.ts). Then
 *      exits for every open and parked position (also while PAUSED).
 *   4. Drawdown stop: (equity + taken out) / capital - 1 at or under
 *      risk.totalDrawdownStopPct trips KILL.
 *   5. PAUSED: no new buys. Otherwise the buy decision for each candidate signal,
 *      then the copy-trade candidates (src/agent/copy.ts; off unless risk.copyTrade.enabled).
 */
import { formatEther } from 'viem';
import { listStatus } from '../builder/list.js';
import { config } from '../config.js';
import { kvSet, now } from '../db.js';
import { capitalInWei, openPositionCount, parkedPositionCount, realizedPnlWeiSince, walletBalanceWei } from '../ledger.js';
import { errMsg, logger, redact } from '../log.js';
import { hypeUsd } from '../price.js';
import { buildersConfig, loadRisk, type Risk } from '../risk.js';
import { liveAllowedNow } from '../sender.js';
import { isKilled, isPaused } from '../state.js';
import { startOfDay } from '../time.js';
import { ownerAllowed } from './allow.js';
import { tripKillAndAlert } from './alerts.js';
import { evaluateSignal } from './buy.js';
import { ensurePaperCapital } from './capital.js';
import { copyPass, resetCopyCacheForTest } from './copy.js';
import type { TickContext } from './context.js';
import { manageOpenPositions, type ExitPassResult } from './exit-loop.js';
import { NO_META, insertDecision, journalSteps } from './journal.js';
import { AGENT_PARAMS } from './params.js';
import { parkStalePositions } from './park.js';
import { settlePendingTrades } from './pending.js';
import { buysToday, drawdown } from './risk-check.js';
import { candidateSignals, type SignalRow } from './signals.js';

const log = logger('agent');

export interface BuyPassResult {
  candidates: number;
  evaluated: number;
  bought: number;
  /** Errors caught while deciding (redacted), for the heartbeat. */
  errors: string[];
}

export interface TickResult {
  state: 'killed' | 'no_agent_address' | 'risk_invalid' | 'paused' | 'ok';
  dryRun?: boolean;
  exits?: ExitPassResult;
  buys?: BuyPassResult;
  /** The copy-trade buy source (zeros while risk.copyTrade is off). */
  copy?: BuyPassResult;
  note?: string;
  /** The last error caught in this tick (redacted), null when there was none. */
  lastError: string | null;
}

// token -> inputs of its last evaluation (signal row + gate settings) and whether that answer is stable.
const evalCache = new Map<string, { key: string; at: number; stable: boolean }>();

/** Tests only. */
export function resetAgentCachesForTest(): void {
  evalCache.clear();
  resetCopyCacheForTest();
}

function inputsKey(sig: SignalRow, risk: Risk, dryRun: boolean): string {
  return [
    dryRun ? 'paper' : 'live',
    sig.scanned_at,
    sig.updated_at,
    sig.onchain_status,
    sig.onchain_score,
    sig.builder_verdict ?? '',
    sig.builder_checked_at ?? '',
    risk.minOnchainScore,
    risk.buyWithoutGithub,
    risk.noGithubSizePct,
    risk.weakBuilderSizePct,
    JSON.stringify(buildersConfig(risk)),
    // A Builders List status change (flagged, removed, back to active) re-opens the decision.
    listStatus(sig.token)?.status ?? '',
    ownerAllowed(sig.token, now()) ? 'allowed' : '',
  ].join('|');
}

async function buyPass(ctx: TickContext): Promise<BuyPassResult> {
  const rows = candidateSignals(ctx.now, ctx.dryRun, ctx.risk.buyMaxSignalAgeSec);
  const res: BuyPassResult = { candidates: rows.length, evaluated: 0, bought: 0, errors: [] };
  for (const sig of rows) {
    if (isKilled() || isPaused()) break;
    const token = sig.token.toLowerCase();
    const key = inputsKey(sig, ctx.risk, ctx.dryRun);
    const seen = evalCache.get(token);
    if (seen && seen.key === key && (seen.stable || ctx.now - seen.at < AGENT_PARAMS.reevaluateSec)) continue;
    try {
      const r = await evaluateSignal(sig, ctx);
      res.evaluated += 1;
      journalSteps(r.token, r.meta, r.steps, ctx.dryRun, r.bought);
      if (r.bought) res.bought += 1;
      evalCache.set(token, { key, at: ctx.now, stable: r.stable });
    } catch (e) {
      evalCache.set(token, { key, at: ctx.now, stable: false });
      res.errors.push(`buy decision for ${token}: ${errMsg(e)}`);
      log.error('buy decision failed', { token, error: errMsg(e) });
    }
  }
  return res;
}

/** Trips KILL when the drawdown stop is reached. True when tripped. */
async function drawdownMonitor(ctx: TickContext): Promise<boolean> {
  const dd = await drawdown(ctx.dryRun);
  if (dd.pct === null || dd.pct > ctx.risk.totalDrawdownStopPct) return false;
  const reason = `drawdown stop: ${dd.pct.toFixed(1)}%, KILL tripped`;
  insertDecision(
    null,
    NO_META,
    {
      stage: 'risk',
      action: 'refused',
      reason,
      data: {
        equityWei: dd.equityWei?.toString() ?? null,
        capitalWei: dd.capitalWei.toString(),
        takenOutWei: dd.takenOutWei.toString(),
        limitPct: ctx.risk.totalDrawdownStopPct,
      },
    },
    ctx.dryRun,
  );
  await tripKillAndAlert(`drawdown ${dd.pct.toFixed(1)}% reached the ${ctx.risk.totalDrawdownStopPct}% stop`, ctx.now);
  return true;
}

export async function tick(nowSec: number = now()): Promise<TickResult> {
  if (isKilled()) return { state: 'killed', note: 'KILL file present: idle', lastError: null };
  const agent = config.wallets.AGENT;
  if (!agent) return { state: 'no_agent_address', note: 'AGENT_ADDRESS is not configured', lastError: 'AGENT_ADDRESS is not configured' };
  let risk: Risk;
  try {
    risk = loadRisk();
  } catch (e) {
    const note = `config/risk.json invalid: ${errMsg(e)}`;
    return { state: 'risk_invalid', note, lastError: note };
  }
  const dryRun = !liveAllowedNow();
  const price = await hypeUsd();
  if (dryRun) ensurePaperCapital(risk, price);
  const ctx: TickContext = { now: nowSec, dryRun, risk, agent, price };

  // Live: settle transactions that left without a receipt before anything else (never resent).
  const settled = dryRun ? null : await settlePendingTrades(ctx);
  let parkError: string | null = null;
  try {
    parkStalePositions(ctx);
  } catch (e) {
    parkError = `parking: ${errMsg(e)}`;
    log.error('parking failed', { error: errMsg(e) });
  }
  const exits = await manageOpenPositions(ctx);
  const exitError = exits.errors.at(-1) ?? settled?.errors.at(-1) ?? parkError;
  if (isKilled()) return { state: 'killed', dryRun, exits, lastError: exitError };
  if (await drawdownMonitor(ctx)) return { state: 'killed', dryRun, exits, note: 'drawdown stop tripped KILL', lastError: exitError };
  if (isPaused()) return { state: 'paused', dryRun, exits, lastError: exitError };
  const buys = await buyPass(ctx);
  const copy = await copyPass(ctx);
  return { state: 'ok', dryRun, exits, buys, copy, lastError: copy.errors.at(-1) ?? buys.errors.at(-1) ?? exitError };
}

export interface Heartbeat {
  at: number;
  live: boolean;
  paused: boolean;
  killed: boolean;
  /** Positions taking a slot of maxOpenPositions (status 'open'). */
  open: number;
  /** Parked positions (still held and watched for the take-profit, no slot). */
  parked: number;
  lastError: string | null;
}

export const HEARTBEAT_KEY = 'agent:heartbeat';

/**
 * Written every loop for the web terminal, which shows DRY RUN / LIVE from it
 * and marks the agent stale when `at` is older than 2 minutes. `open` counts
 * the open positions of the current mode, `parked` the parked ones. The error text is redacted and short.
 */
export function writeHeartbeat(lastError: string | null): Heartbeat {
  const live = liveAllowedNow();
  const hb: Heartbeat = {
    at: now(),
    live,
    paused: isPaused(),
    killed: isKilled(),
    open: openPositionCount(!live),
    parked: parkedPositionCount(!live),
    lastError: lastError ? redact(lastError).replace(/\s+/g, ' ').slice(0, 200) : null,
  };
  kvSet(HEARTBEAT_KEY, JSON.stringify(hb));
  return hb;
}

export interface AgentStatus {
  line: string;
  mode: 'dry-run' | 'live';
  killed: boolean;
  paused: boolean;
  balanceHype: string | null;
  usdPerHype: number | null;
  priceSource: string | null;
  openPositions: number;
  parkedPositions: number;
  buysToday: number | null;
  realizedTodayHype: string | null;
  capitalHype: string;
}

/** The one-line status the service logs every minute. Unknown values say "unknown". */
export async function agentStatus(): Promise<AgentStatus> {
  const killed = isKilled();
  const paused = isPaused();
  const dryRun = !liveAllowedNow();
  let risk: Risk | null = null;
  try {
    risk = loadRisk();
  } catch {
    risk = null;
  }
  const price = await hypeUsd().catch(() => null);
  const balance = await walletBalanceWei('AGENT', dryRun).catch(() => null);
  const open = openPositionCount(dryRun);
  const parked = parkedPositionCount(dryRun);
  const buys = risk ? buysToday(dryRun, risk.timezone) : null;
  const realized = risk ? realizedPnlWeiSince(startOfDay(risk.timezone), dryRun) : null;
  const capital = capitalInWei(dryRun);
  const usd = balance !== null && price ? ` (${(Number(formatEther(balance)) * price.usd).toFixed(2)} USD)` : '';
  const line = [
    dryRun ? 'dry-run' : 'LIVE',
    `KILL ${killed ? 'yes' : 'no'}`,
    `PAUSED ${paused ? 'yes' : 'no'}`,
    `balance ${balance === null ? 'unknown' : `${formatEther(balance)} HYPE${usd}`}`,
    `open ${open}/${risk?.maxOpenPositions ?? '?'}`,
    `parked ${parked}`,
    `buys today ${buys ?? 'unknown'}/${risk ? (risk.maxTradesPerDay ?? 'no limit') : '?'}`,
    `realized today ${realized === null ? 'unknown' : `${formatEther(realized)} HYPE`}`,
    `capital ${formatEther(capital)} HYPE`,
    `price ${price ? `${price.usd} USD/HYPE from ${price.source}` : 'unknown'}`,
  ].join(' | ');
  return {
    line,
    mode: dryRun ? 'dry-run' : 'live',
    killed,
    paused,
    balanceHype: balance === null ? null : formatEther(balance),
    usdPerHype: price?.usd ?? null,
    priceSource: price?.source ?? null,
    openPositions: open,
    parkedPositions: parked,
    buysToday: buys,
    realizedTodayHype: realized === null ? null : formatEther(realized),
    capitalHype: formatEther(capital),
  };
}
