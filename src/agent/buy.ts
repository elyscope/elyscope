/**
 * The buy decision for one signal (phase 3a step 2), in this exact order and
 * with no shortcuts:
 *   (a) on-chain: the stored scan is PASS with at least risk.minOnchainScore.
 *       The pool facts are read again (known hook, native HYPE as currency0,
 *       fee tier under 5%, no anti-snipe window). A scan older than
 *       signalFreshSec also re-runs the sell quote (quoteSell) at the intended
 *       size and refuses if it fails.
 *   (b) builder: the GitHub / builder verdict must be stored on the signal
 *       row. Missing means wait: never buy before it is stored (the scanner
 *       runs phase 1b).
 *   (c) gate: src/agent/gate.ts, the verdict gate, then the real-builder
 *       gate (score, strong repo match, account age, no bare fork, not
 *       flagged or removed on the Builders List).
 *   (d) sizing: src/agent/sizing.ts, then the risk limits sendTx enforces
 *       (src/agent/risk-check.ts), so no call goes out for a refused buy.
 *   (e) publish('call') FIRST, then sendTx trade_buy (buildBuy, minOut from a
 *       fresh quote and risk.slippageBps, deadline 300 s).
 * Every step is returned for the journal; the caller writes it.
 */
import { formatEther, parseEther } from 'viem';
import { fmtAmount } from '../units.js';
import type { Address } from '../config.js';
import { db } from '../db.js';
import { walletBalanceWei } from '../ledger.js';
import { errMsg } from '../log.js';
import { minOut } from '../montra/core.js';
import { buildBuy, deadlineIn, getPoolInfo, quoteBuy, quoteSell, type PoolInfo } from '../montra/pool.js';
import { publish } from '../posting/index.js';
import { launchAgeSec, storedTokenFacts } from '../posting/token-facts.js';
import type { CallPayload } from '../posting/types.js';
import { sendTx, type TxOutcome } from '../sender.js';
import { tripKillAndAlert } from './alerts.js';
import type { TickContext } from './context.js';
import { gasFeeWei, gasHeadroomWei, tokensReceived } from './fills.js';
import { listStatus } from '../builder/list.js';
import { storedRepoLines } from '../posting/builders-update.js';
import { buildersConfig } from '../risk.js';
import { ownerAllowed } from './allow.js';
import { builderGate, realBuilderGate } from './gate.js';
import { insertTrade, recordBuy, TOKENS_UNKNOWN, type Action, type SignalMeta, type Stage, type Step } from './journal.js';
import { AGENT_PARAMS } from './params.js';
import { isRiskRefusal } from './reasons.js';
import { preBuyRisk } from './risk-check.js';
import { metaOf, parseReasons, type SignalRow } from './signals.js';
import { sizeBuy, usdToWei } from './sizing.js';

/** A copy buy (src/agent/copy.ts): the followed wallets and the journal line that says so. */
export interface CopyContext {
  wallets: string[];
  /** USD per copy buy (risk.copyTrade.sizeUsd), never above risk.maxTradeUsd. */
  sizeUsd: number;
  /** "Copy buy: following N top wallets (...)": the first journal step. */
  reason: string;
  data?: Record<string, unknown>;
}

export interface EvalResult {
  token: Address;
  meta: SignalMeta;
  steps: Step[];
  /** A buy went through (simulated in dry-run, confirmed live). */
  bought: boolean;
  /** Same inputs, same answer: not re-run until the signal row or the gate settings change. */
  stable: boolean;
  positionId?: number;
}

const fmt = (wei: bigint): string => formatEther(wei);
/** Compact amount for human-readable reasons; payload fields keep exact decimals. */
const say = (wei: bigint): string => fmtAmount(wei);

type PoolCheck = { ok: true; info: PoolInfo } | { ok: false; reason: string; stable: boolean };

/** Pool facts the trade depends on, read fresh from the chain. */
async function poolFacts(token: Address): Promise<PoolCheck> {
  let info: PoolInfo | null;
  try {
    info = await getPoolInfo(token);
  } catch (e) {
    return { ok: false, reason: `pool read failed: ${errMsg(e)}`, stable: false };
  }
  if (!info) return { ok: false, reason: 'not a Montra launch pool', stable: true };
  if (!info.hookKnown) return { ok: false, reason: 'pool hook is not one the Montra factory announced', stable: true };
  if (!info.quoteIsNative || !info.quoteIsCurrency0) return { ok: false, reason: 'not paired with native HYPE', stable: true };
  if (info.totalFeePips >= AGENT_PARAMS.maxFeePips) {
    return { ok: false, reason: `fee tier ${info.totalFeePips / 1e4}% is ${AGENT_PARAMS.maxFeePips / 1e4}% or more`, stable: true };
  }
  if (info.antiSnipeActive) {
    const until = info.earlyBuyFeeUntil ? ` until ${new Date(info.earlyBuyFeeUntil * 1000).toISOString()}` : '';
    return { ok: false, reason: `anti-snipe window open${until}: retry later`, stable: false };
  }
  return { ok: true, info };
}

type StaleCheck = { ok: true; note: string; data: Record<string, string> } | { ok: false; reason: string };

/**
 * Market cap in USD from the pool's spot price: HYPE is currency0 and the token
 * currency1 (both 18 decimals), so tokens per HYPE = (sqrtPriceX96 / 2^96)^2.
 * Circulating supply = supply minus burned from the stored Montra card. Null
 * when anything is unknown: never a guessed number.
 */
export function spotMarketCapUsd(token: string, sqrtPriceX96: bigint | null | undefined, usdPerHype: number | null | undefined): number | null {
  if (!sqrtPriceX96 || sqrtPriceX96 <= 0n || !usdPerHype || !Number.isFinite(usdPerHype) || usdPerHype <= 0) return null;
  const row = db()
    .prepare(`select json_extract(raw_json, '$.card.supply') as supply, json_extract(raw_json, '$.card.burned') as burned from signals where token = ?`)
    .get(token.toLowerCase()) as { supply: unknown; burned: unknown } | undefined;
  const big = (v: unknown): bigint | null => {
    if (typeof v === 'string' && /^\d+$/.test(v)) return BigInt(v);
    if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
    return null;
  };
  const supply = big(row?.supply);
  if (supply === null || supply <= 0n) return null;
  const circulating = supply - (big(row?.burned) ?? 0n);
  if (circulating <= 0n) return null;
  const tokensPerHype = (Number(sqrtPriceX96) / 2 ** 96) ** 2;
  if (!Number.isFinite(tokensPerHype) || tokensPerHype <= 0) return null;
  const mcap = (Number(circulating) / 1e18 / tokensPerHype) * usdPerHype;
  return Number.isFinite(mcap) && mcap > 0 ? Number(mcap.toFixed(2)) : null;
}

/**
 * For a stale scan: re-run the sell quote at the intended size. The intended
 * size is the largest this agent could buy (maxTradeUsd at full size); if that
 * sells, any smaller size does too. Also re-runs the scanner's liquidity rule:
 * selling it must not move the price more than risk.maxSellImpactPct.
 */
async function staleSellCheck(info: PoolInfo, ctx: TickContext): Promise<StaleCheck> {
  if (!ctx.price) return { ok: false, reason: 'scan is stale and HYPE/USD price unknown: cannot re-run the sell quote at the intended size' };
  const hypeIn = usdToWei(ctx.risk.maxTradeUsd, ctx.price.usd);
  try {
    const b = await quoteBuy(info, hypeIn);
    if (!b.ok) return { ok: false, reason: `buy quote failed at the intended size: ${b.reason}` };
    const s = await quoteSell(info, b.amountOut);
    if (!s.ok) {
      return {
        ok: false,
        reason: s.notSellableYet ? `not sellable yet at the intended size: ${s.reason}` : `sell quote failed at the intended size: ${s.reason}`,
      };
    }
    if (s.amountOut <= 0n) return { ok: false, reason: 'sell quote returned zero at the intended size' };
    const refIn = b.amountOut / 100n > 0n ? b.amountOut / 100n : 1n;
    const r = await quoteSell(info, refIn);
    if (!r.ok || r.amountOut <= 0n) return { ok: false, reason: `reference sell quote failed: ${r.ok ? 'zero' : r.reason}` };
    const impactPct = (1 - Number((s.amountOut * refIn * 1_000_000n) / (r.amountOut * b.amountOut)) / 1e6) * 100;
    if (impactPct > ctx.risk.maxSellImpactPct) {
      return { ok: false, reason: `selling the intended size moves the price ${impactPct.toFixed(1)}% (limit ${ctx.risk.maxSellImpactPct}%)` };
    }
    return {
      ok: true,
      note: `sell quote ok at the intended size: ${say(b.amountOut)} tokens for ${say(s.amountOut)} HYPE, impact ${impactPct.toFixed(2)}%`,
      data: { intendedHype: hypeIn.toString(), tokens: b.amountOut.toString(), sellHype: s.amountOut.toString() },
    };
  } catch (e) {
    return { ok: false, reason: `quote error at the intended size: ${errMsg(e)}` };
  }
}

interface PostRow {
  id: number;
  created_at: number;
  dry_run: number;
}

type CallCheck = { ok: true; postId: number; reason: string } | { ok: false; reason: string; stable: boolean };

/**
 * The call goes out BEFORE the buy. Reuses a call posted in an earlier loop if
 * it is still fresh enough for the send function (callMaxAgeSec, with a minute
 * to spare). Posts are one per token ever, so an expired call means no buy.
 */
async function ensureCallPost(token: Address, payload: CallPayload, ctx: TickContext): Promise<CallCheck> {
  const rows = (): PostRow[] =>
    db().prepare(`select id, created_at, dry_run from posts where kind = 'call' and ref = ? order by id desc`).all(token) as PostRow[];
  const since = ctx.now - ctx.risk.callMaxAgeSec + 60;
  const usable = (r: PostRow): boolean => r.created_at >= since && (ctx.dryRun || r.dry_run === 0);

  const before = rows();
  const existing = before.find(usable);
  if (existing) return { ok: true, postId: existing.id, reason: `call already posted (post ${existing.id})` };
  if (before.some((r) => ctx.dryRun || r.dry_run === 0)) {
    return { ok: false, reason: 'the call for this token went out earlier and has expired: one call per token, no buy', stable: true };
  }

  let res;
  try {
    res = await publish('call', token, payload);
  } catch (e) {
    return { ok: false, reason: `call post failed: ${errMsg(e)}`, stable: false };
  }
  const after = rows().find(usable);
  if (after) return { ok: true, postId: after.id, reason: `call posted before the buy (post ${after.id})` };
  if (!ctx.dryRun && rows().some((r) => r.dry_run === 1)) {
    return { ok: false, reason: 'the call was only printed (POST_DRY_RUN): a live buy needs a live call post first', stable: false };
  }
  return { ok: false, reason: `call not posted (${res.reason ?? 'no reason given'}): no buy without the call`, stable: false };
}

export async function evaluateSignal(sig: SignalRow, ctx: TickContext, opts: { copy?: CopyContext } = {}): Promise<EvalResult> {
  const token = sig.token.toLowerCase() as Address;
  const meta = metaOf(sig);
  const steps: Step[] = [];
  const { risk } = ctx;
  const copy = opts.copy ?? null;
  // A copy buy says so first, then runs every step of a signal buy unchanged.
  if (copy) steps.push({ stage: 'copy', action: 'hold', reason: copy.reason, data: { wallets: copy.wallets, ...(copy.data ?? {}) } });
  const stop = (
    stage: Stage,
    action: Action,
    reason: string,
    opts: { stable?: boolean; data?: unknown; sizeWei?: bigint; sizeUsd?: number } = {},
  ): EvalResult => {
    steps.push({ stage, action, reason, data: opts.data, sizeWei: opts.sizeWei, sizeUsd: opts.sizeUsd });
    return { token, meta, steps, bought: false, stable: opts.stable ?? false };
  };

  // (a) on-chain analysis must already be PASS, re-checked when stale.
  if (sig.onchain_status !== 'pass') {
    const why = parseReasons(sig.onchain_reasons).slice(0, 3).join('; ');
    return stop('onchain', 'skip', `on-chain ${sig.onchain_status}${why ? `: ${why}` : ''}`, { stable: true });
  }
  if (sig.onchain_score < risk.minOnchainScore) {
    return stop('onchain', 'skip', `on-chain score ${sig.onchain_score} below the minimum ${risk.minOnchainScore}`, { stable: true });
  }
  const pool = await poolFacts(token);
  if (!pool.ok) return stop('onchain', 'skip', pool.reason, { stable: pool.stable });
  const info = pool.info;
  const ageSec = Math.max(0, ctx.now - sig.scanned_at);
  if (ageSec > AGENT_PARAMS.signalFreshSec) {
    const re = await staleSellCheck(info, ctx);
    if (!re.ok) return stop('onchain', 'skip', `scan ${ageSec} s old, re-check failed: ${re.reason}`);
    steps.push({ stage: 'onchain', action: 'hold', reason: `on-chain pass, score ${sig.onchain_score}; scan ${ageSec} s old, re-checked: ${re.note}`, data: re.data });
  } else {
    steps.push({ stage: 'onchain', action: 'hold', reason: `on-chain pass, score ${sig.onchain_score}; scan ${ageSec} s old (fresh), pool facts re-read` });
  }

  // (b) the builder check must be stored on the signal row. Never buy before it.
  if (!sig.builder_verdict) return stop('builder', 'hold', 'waiting for the builder check: never buy before it is stored');
  const builderWhy = parseReasons(sig.builder_reasons).slice(0, 2).join('; ');
  steps.push({
    stage: 'builder',
    action: 'hold',
    reason: `builder ${sig.builder_verdict}${sig.builder_score !== null ? ` ${sig.builder_score}` : ''} stored${builderWhy ? `: ${builderWhy}` : ''}`,
  });

  // (c) the buy gate.
  const gate = builderGate(sig.builder_verdict, risk);
  if (!gate.buy) {
    return stop('gate', 'skip', gate.reason, { stable: !gate.wait, data: { verdict: sig.builder_verdict, sizePct: 0, cut: false } });
  }
  // (c2) the real-builder gate: a verified real builder only, never a flagged or removed one.
  const real = realBuilderGate(
    { verdict: sig.builder_verdict, score: sig.builder_score, facts: sig.builder_facts ?? null, list: listStatus(token), ownerAllowed: ownerAllowed(token, ctx.now) },
    buildersConfig(risk),
    ctx.now,
  );
  if (!real.ok) return stop('gate', 'skip', real.reason, { stable: true, data: { verdict: sig.builder_verdict, sizePct: 0, cut: false, realBuilder: false } });
  steps.push({
    stage: 'gate',
    action: 'buy',
    reason: `${gate.reason}; ${real.reason}`,
    data: { verdict: gate.verdict, sizePct: gate.sizePct, cut: gate.cut, realBuilder: true },
  });

  // (d) size the trade, then the risk limits.
  if (!ctx.price) return stop('sizing', 'skip', 'HYPE/USD price unknown: cannot size in USD');
  const balance = await walletBalanceWei('AGENT', ctx.dryRun);
  if (balance === null) return stop('sizing', 'skip', 'AGENT balance unknown: cannot size');
  const headroom = await gasHeadroomWei(ctx.dryRun);
  if (headroom === null) return stop('sizing', 'skip', 'gas price unknown: cannot keep gas for the exits');
  const sizing = sizeBuy({
    // A copy buy is sized from copyTrade.sizeUsd, never above the max per trade.
    maxTradeUsd: copy ? Math.min(copy.sizeUsd, risk.maxTradeUsd) : risk.maxTradeUsd,
    sizePct: gate.sizePct,
    usdPerHype: ctx.price.usd,
    balanceWei: balance,
    gasReserveWei: parseEther(String(risk.gasReserveHype)),
    gasHeadroomWei: headroom,
    marginBps: AGENT_PARAMS.sizeMarginBps,
    minTradeUsd: AGENT_PARAMS.minTradeUsd,
    maxTradeWei: parseEther(String(risk.maxTradeHype)),
  });
  const priceData = {
    usdPerHype: ctx.price.usd,
    priceSource: ctx.price.source,
    balanceWei: balance.toString(),
    balanceFrom: ctx.dryRun ? 'paper ledger' : 'chain',
  };
  if (!sizing.ok) return stop('sizing', 'skip', sizing.reason, { data: priceData });
  const { sizeWei, sizeUsd } = sizing;
  steps.push({
    stage: 'sizing',
    action: 'buy',
    reason: `${copy ? sizing.reason.replace('USD max per trade', 'USD copy size') : sizing.reason}; price ${ctx.price.usd} USD/HYPE from ${ctx.price.source}`,
    sizeWei,
    sizeUsd,
    data: { ...priceData, capUsd: sizing.capUsd, capWei: sizing.capWei.toString(), cappedBy: sizing.cappedBy, sizePct: gate.sizePct },
  });

  const pre = await preBuyRisk(ctx.dryRun, risk, ctx.price);
  if (!pre.ok) {
    if (pre.tripKill) await tripKillAndAlert(pre.reason, ctx.now);
    return stop('risk', 'refused', pre.reason, { sizeWei, sizeUsd });
  }

  // (e) the call goes out first, then the buy.
  const entryMcapUsd = spotMarketCapUsd(token, info.sqrtPriceX96, ctx.price.usd);
  // Post context only (links and stored facts for the call message); never read by the buy logic.
  const facts = storedTokenFacts(token);
  const payload: CallPayload = {
    token,
    symbol: sig.symbol,
    name: sig.name,
    sizeHype: fmt(sizeWei),
    sizeUsd: Number(sizeUsd.toFixed(2)),
    entryMcapUsd,
    onchainScore: sig.onchain_score,
    builderScore: sig.builder_score,
    builderVerdict: gate.verdict,
    githubUrl: sig.github_url,
    dryRun: ctx.dryRun,
    poolId: info.poolId ?? facts.poolId,
    xUrl: facts.xUrl,
    builderReason: facts.builderReason,
    launchAgeSec: launchAgeSec(facts.launchedAt, ctx.now),
    copyWallets: copy ? copy.wallets.length : null,
    repoLines: storedRepoLines(token, ctx.now),
    facts: {
      holders: facts.numbers.holders,
      top10Pct: facts.numbers.top10Pct,
      creatorPct: facts.numbers.creatorPct,
      liquidityUsd: facts.numbers.liquidityUsd,
      liquidityHype: facts.numbers.liquidityHype,
    },
  };
  const call = await ensureCallPost(token, payload, ctx);
  if (!call.ok) return stop('post', 'refused', call.reason, { stable: call.stable, sizeWei, sizeUsd });
  steps.push({ stage: 'post', action: 'buy', reason: call.reason, sizeWei, sizeUsd, data: { postId: call.postId, entryMcapUsd } });

  let quoted: bigint;
  try {
    const q = await quoteBuy(info, sizeWei);
    if (!q.ok) return stop('send', 'refused', `buy quote failed: ${q.reason}`, { sizeWei, sizeUsd });
    quoted = q.amountOut;
  } catch (e) {
    return stop('send', 'refused', `buy quote error: ${errMsg(e)}`, { sizeWei, sizeUsd });
  }
  const min = minOut(quoted, risk.slippageBps);
  const deadline = deadlineIn(AGENT_PARAMS.deadlineSec);
  const tx = buildBuy(info, sizeWei, min, ctx.agent, deadline);
  const wouldBe = {
    to: tx.to,
    valueWei: tx.value.toString(),
    data: tx.data,
    quotedOut: quoted.toString(),
    minOut: min.toString(),
    slippageBps: risk.slippageBps,
    deadline: deadline.toString(),
  };

  let out: TxOutcome;
  try {
    out = await sendTx({ role: 'AGENT', purpose: 'trade_buy', to: tx.to, data: tx.data, value: tx.value, ref: token });
  } catch (e) {
    return stop('send', 'refused', `send error: ${errMsg(e)}`, { data: wouldBe, sizeWei, sizeUsd });
  }
  const usd = out.usd ?? ctx.price;
  if (out.status === 'sent') {
    // The transaction left but no receipt was seen: pending, never retried. The position
    // holds this token so nothing buys it again; src/agent/pending.ts settles it from the receipt.
    const rec = recordBuy({
      token,
      at: ctx.now,
      dryRun: out.dryRun,
      amountIn: sizeWei,
      gasWei: null,
      tokens: null,
      quotedOut: out.quoted ?? quoted,
      minOut: min,
      usd,
      txHash: out.txHash ?? null,
      status: 'sent',
      note: out.reason ?? 'sent, no receipt yet',
      builderVerdict: gate.verdict,
      callPostId: call.postId,
      flag: `${TOKENS_UNKNOWN}: buy pending, waiting for the receipt of ${out.txHash ?? 'the transaction'}`,
    });
    steps.push({
      stage: 'send',
      action: 'buy',
      reason: `buy sent, no receipt yet (${out.txHash ?? 'no hash'}): pending, never retried`,
      sizeWei,
      sizeUsd,
      data: { ...wouldBe, sendId: out.sendId, status: out.status, txHash: out.txHash ?? null, positionId: rec.positionId, tradeId: rec.tradeId },
    });
    return { token, meta, steps, bought: true, stable: false, positionId: rec.positionId };
  }
  if (!out.ok) {
    if (out.status === 'failed') {
      insertTrade({
        positionId: null,
        token,
        side: 'buy',
        at: ctx.now,
        dryRun: out.dryRun,
        amountIn: sizeWei,
        amountOut: null,
        quotedOut: out.quoted ?? quoted,
        minOut: min,
        usd,
        txHash: out.txHash ?? null,
        status: 'failed',
        reason: out.reason ?? 'failed',
      });
    }
    const reason = out.reason ?? `send ${out.status}`;
    return stop(isRiskRefusal(reason) ? 'risk' : 'send', 'refused', reason, {
      data: { ...wouldBe, sendId: out.sendId, status: out.status, txHash: out.txHash ?? null },
      sizeWei,
      sizeUsd,
    });
  }

  const tokens = await tokensReceived(out, token, ctx.agent);
  const gas = await gasFeeWei(out);
  const rec = recordBuy({
    token,
    at: ctx.now,
    dryRun: out.dryRun,
    amountIn: sizeWei,
    gasWei: gas,
    tokens,
    quotedOut: out.quoted ?? quoted,
    minOut: min,
    usd,
    txHash: out.txHash ?? null,
    status: out.dryRun ? 'simulated' : 'confirmed',
    note: [out.note, tokens === null ? 'tokens received unknown: min_out held until the chain balance is read' : null, !out.dryRun && gas === null ? 'gas fee unknown' : null]
      .filter(Boolean)
      .join('; ') || null,
    builderVerdict: gate.verdict,
    callPostId: call.postId,
  });
  steps.push({
    stage: 'send',
    action: 'buy',
    reason: out.dryRun
      ? `buy simulated (dry-run, nothing sent): ${say(sizeWei)} HYPE for ${tokens === null ? 'unknown' : say(tokens)} tokens, min ${say(min)}`
      : `buy confirmed: ${say(sizeWei)} HYPE for ${tokens === null ? 'unknown' : say(tokens)} tokens, tx ${out.txHash}`,
    sizeWei,
    sizeUsd,
    data: {
      ...wouldBe,
      sendId: out.sendId,
      status: out.status,
      txHash: out.txHash ?? null,
      amountOut: tokens === null ? null : tokens.toString(),
      positionId: rec.positionId,
      tradeId: rec.tradeId,
    },
  });
  return { token, meta, steps, bought: true, stable: false, positionId: rec.positionId };
}
