/**
 * THE send function: the only code path in this repo that can sign or send a
 * transaction. Every purpose that moves money (trades, approvals, buybacks,
 * burns, fee distribution and collection, settlement transfers, the token
 * launch, test transactions) calls sendTx(). Nothing else may create a wallet
 * client or touch a private key: a test asserts that `createWalletClient` and
 * `privateKeyToAccount` appear only here (and in scripts/gen-wallets.ts and
 * scripts/rotate-agent.ts, which only derive addresses).
 *
 * Checks, in order. The first failure refuses, and every attempt (refused,
 * simulated, sent) is written to the `sends` ledger:
 *   1. KILL file absent. While KILL exists nothing is sent, not even sells.
 *   2. config/risk.json loads and validates (fail closed).
 *   3. the role's public address is configured.
 *   4. purpose rules: which roles may do it, which contract it may call, the
 *      decoded calldata (own wallet as recipient, allowed token, recipients
 *      and shares, amounts within caps). PAUSED blocks new buys, buybacks,
 *      settlements and launches; sells stay allowed.
 *   5. trade_buy: signal gate (on-chain PASS, min score, builder verdict
 *      stored, red_flag never, none/unknown only with buyWithoutGithub and a
 *      smaller size, weak at weakBuilderSizePct, a 0% size never buys; owner
 *      rule 2026-12-07: only 'ok' buys; and the real-builder gate of
 *      src/agent/gate.ts: builder score, strong repo match, owner account
 *      age, no bare fork, not flagged or removed on the Builders List), one buy per token (no open or parked
 *      position, no earlier trade_buy that was not refused or failed), the call
 *      posted first, open positions (parked ones excluded), trades per day,
 *      daily loss stop, drawdown stop (trips KILL), the absolute
 *      risk.maxTradeHype cap, a sane HYPE/USD price and the USD size cap
 *      converted to HYPE with a logged price source.
 *   6. swaps: a fresh quoteExactIn, minAmountOut within the slippage cap,
 *      buyback clip size and price impact.
 *   7. gas reserve: balance after value and gas stays above the reserve. A
 *      sweep instead: value plus gas never above the real balance.
 *   8. trade_sell with exits.neverSellAtLoss: the request carries the
 *      position's cost basis, and the decoded minAmountOut minus the sale's
 *      gas covers the entry value of the tokens sold, so the chain itself
 *      reverts a sale under entry.
 *
 * Owner-run wallet rotation (scripts/liquidate-old.ts, role AGENT_OLD only):
 * 'liquidate' sells a token the old agent wallet holds through the pinned
 * LaunchRouter to itself, under the slippage cap and deadline like every swap
 * but NOT under neverSellAtLoss (the owner's explicit liquidation); 'sweep'
 * moves its HYPE only to the configured AGENT_ADDRESS. KILL and DRY_RUN apply.
 *   9. simulation (eth_call) succeeds.
 *  10. it is sent only if DRY_RUN=false at startup AND DRY_RUN=false in .env
 *      right now AND KILL is still absent. Otherwise it is recorded as
 *      'simulated' and nothing leaves the machine.
 *
 * Live sending: the transaction is signed locally with an explicit nonce, its
 * hash is written to the ledger as 'sent' BEFORE it is broadcast, and nothing
 * that happens after signing is ever recorded as 'refused' (it may be on
 * chain). reconcilePending() settles 'sent' rows from the chain (src/tx-status.ts)
 * and blocks the wallet while one could still land.
 */
import { readFileSync } from 'node:fs';
import {
  createWalletClient,
  decodeFunctionData,
  erc20Abi,
  formatEther,
  keccak256,
  parseEther,
  parseEventLogs,
  type Abi,
  type Hex,
  type Log,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { elysium, publicClient, transport } from './chain.js';
import { config, type Address } from './config.js';
import { db, now } from './db.js';
import { ENV_PATH, heldPrivateKey, type WalletRole } from './env.js';
import {
  agentEquityForRiskWei,
  capitalInWei,
  openPositionCount,
  realizedPnlWeiSince,
  takenOutWei,
  walletBalanceWei,
} from './ledger.js';
import { errMsg, logger } from './log.js';
import { feeSplitterAbi, launchFactoryAbi, launchRouterAbi, launchTokenAbi } from './montra/abis/index.js';
import { MONTRA } from './montra/addresses.js';
import { decodeSwap, isKnownHook, montraAddresses, NATIVE, quoteExactIn, type SwapArgs } from './montra/core.js';
import { hypeUsd, insaneHypeUsd, type UsdPrice } from './price.js';
import { ownerAllowed } from './agent/allow.js';
import { realBuilderGate } from './agent/gate.js';
import { buildersConfig, loadRisk, type Risk } from './risk.js';
import { isKilled, isPaused, tripKill } from './state.js';
import { startOfDay } from './time.js';
import { txFate } from './tx-status.js';

const log = logger('sender');

export type Purpose =
  | 'trade_buy'
  | 'trade_sell'
  | 'approve'
  | 'buyback_buy'
  | 'burn'
  | 'fee_distribute'
  | 'fee_collect'
  | 'settle_transfer'
  | 'launch'
  | 'self_test'
  | 'test_buy'
  | 'test_sell'
  /** Owner-run only (scripts/liquidate-old.ts): sells a token AGENT_OLD holds, NOT under neverSellAtLoss. */
  | 'liquidate'
  /** Owner-run only (scripts/liquidate-old.ts): AGENT_OLD's HYPE to the configured AGENT_ADDRESS, never elsewhere. */
  | 'sweep';

export interface TxRequest {
  role: WalletRole;
  purpose: Purpose;
  to: Address;
  data?: Hex;
  value?: bigint;
  /** What it is about: the token for trades, the settlement id for settle_transfer. Stored in the ledger. */
  ref?: string;
  /** settle_transfer only: the settlements row this transfer executes. */
  settlementId?: number;
  /**
   * trade_sell only, required while exits.neverSellAtLoss is on: the position
   * the sale belongs to. The send function reads the row itself and uses the
   * stricter of the row and these values, so a stale or wrong context can only
   * make the check stricter.
   */
  costBasis?: { positionId: number; costWei: bigint; tokensBought: bigint };
}

export type SendStatus = 'simulated' | 'sent' | 'confirmed' | 'failed' | 'refused';

export interface TxOutcome {
  /** True when the transaction was simulated (dry-run) or confirmed on chain. */
  ok: boolean;
  status: SendStatus;
  dryRun: boolean;
  reason?: string;
  note?: string;
  txHash?: Hex;
  sendId: number;
  /** Swaps: the fresh quote the checks used. */
  quoted?: bigint;
  /** Swaps: what was received (Swapped event when live, the quote in dry-run). */
  amountOut?: bigint;
  gasUsed?: bigint;
  /** Live and confirmed only: the receipt logs (launch events, splitter events). */
  logs?: Log[];
  usd?: UsdPrice | null;
}

const PURPOSE_ROLES: Record<Purpose, readonly WalletRole[]> = {
  trade_buy: ['AGENT'],
  trade_sell: ['AGENT'],
  approve: ['AGENT', 'AGENT_OLD', 'BUYBACK', 'TEST_TRADER'],
  buyback_buy: ['BUYBACK'],
  burn: ['BUYBACK'],
  fee_distribute: ['AGENT', 'BUYBACK', 'TEST_AGENT', 'TEST_BUYBACK', 'TEST_TRADER'],
  fee_collect: ['AGENT', 'BUYBACK', 'TEST_AGENT', 'TEST_BUYBACK'],
  settle_transfer: ['AGENT'],
  launch: ['DEPLOYER'],
  self_test: ['AGENT', 'BUYBACK', 'DEPLOYER'],
  test_buy: ['TEST_TRADER'],
  test_sell: ['TEST_TRADER'],
  liquidate: ['AGENT_OLD'],
  sweep: ['AGENT_OLD'],
};

const BLOCKED_WHEN_PAUSED: ReadonlySet<Purpose> = new Set<Purpose>([
  'trade_buy',
  'buyback_buy',
  'settle_transfer',
  'launch',
  'test_buy',
]);
const SWAPS: ReadonlySet<Purpose> = new Set<Purpose>(['trade_buy', 'trade_sell', 'buyback_buy', 'test_buy', 'test_sell', 'liquidate']);
const BUYS: ReadonlySet<Purpose> = new Set<Purpose>(['trade_buy', 'buyback_buy', 'test_buy']);
/** Purposes whose dry-run eth_call must succeed (native input only, a paper wallet can fund them by override). */
const MUST_SIMULATE_IN_DRY_RUN: ReadonlySet<Purpose> = new Set<Purpose>(['launch', 'settle_transfer', 'self_test', 'sweep']);
const DEFAULT_GAS: Partial<Record<Purpose, bigint>> = { launch: 3_000_000n };

type Verdict =
  | { ok: true; note?: string; swap?: SwapArgs; quoted?: bigint; usd?: UsdPrice }
  | { ok: false; reason: string };
const no = (reason: string): Verdict => ({ ok: false, reason });

const eq = (a?: string | null, b?: string | null): boolean => !!a && !!b && a.toLowerCase() === b.toLowerCase();

function decode(abi: Abi, data: Hex): { functionName: string; args: readonly unknown[] } | null {
  try {
    const d = decodeFunctionData({ abi, data });
    return { functionName: d.functionName, args: (d.args ?? []) as readonly unknown[] };
  } catch {
    return null;
  }
}

/** Live only if DRY_RUN=false at startup AND in .env right now AND no KILL file. */
export function liveAllowedNow(): boolean {
  if (config.dryRun || isKilled()) return false;
  try {
    const m = readFileSync(ENV_PATH, 'utf8').match(/^\s*DRY_RUN\s*=\s*["']?([A-Za-z]+)/m);
    return !!m && m[1]!.toLowerCase() === 'false';
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Ledger

function record(
  req: TxRequest,
  value: bigint,
  dryRun: boolean,
  status: SendStatus,
  reason: string | undefined,
  extra: { usd?: UsdPrice | null; txHash?: Hex; gasUsed?: bigint; nonce?: number } = {},
): number {
  const usdValue = extra.usd ? Number(formatEther(value)) * extra.usd.usd : null;
  const r = db()
    .prepare(
      `insert into sends (at, role, purpose, to_addr, value_wei, value_usd, usd_source, dry_run, status, reason, tx_hash, gas_used, ref, nonce)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      now(),
      req.role,
      req.purpose,
      req.to.toLowerCase(),
      value.toString(),
      usdValue,
      extra.usd?.source ?? null,
      dryRun ? 1 : 0,
      status,
      reason ?? null,
      extra.txHash ?? null,
      extra.gasUsed?.toString() ?? null,
      req.ref?.toLowerCase() ?? null,
      extra.nonce ?? null,
    );
  return Number(r.lastInsertRowid);
}

function updateRecord(id: number, status: SendStatus, reason?: string, gasUsed?: bigint): void {
  db()
    .prepare('update sends set status = ?, reason = coalesce(?, reason), gas_used = coalesce(?, gas_used) where id = ?')
    .run(status, reason ?? null, gasUsed?.toString() ?? null, id);
}

type SimResult = { ok: true; note?: string } | { ok: false; reason: string; paperOnly: boolean };

/** True when an RPC refused the eth_call's state override (-32602), not the transaction. */
function overrideUnsupported(e: unknown): boolean {
  let cur: unknown = e;
  for (let i = 0; i < 8 && cur; i++) {
    if ((cur as { code?: unknown }).code === -32602) return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return /invalid parameters|state (or block )?overrides?/i.test(errMsg(e));
}

const insufficientFunds = (e: unknown): boolean => /insufficient funds|exceeds (the )?balance/i.test(errMsg(e));

/**
 * eth_call simulation. In dry-run a balance override funds the paper wallet. Some
 * RPCs (rpc.montramarkets.xyz) refuse state overrides with -32602: then simulate
 * again against the real balance, and report a lack of real funds as paper-only.
 */
async function simulate(from: Address, to: Address, data: Hex, value: bigint, overrideBalance: bigint | null): Promise<SimResult> {
  const base = { account: from, to, data, value };
  try {
    await publicClient.call(
      overrideBalance === null ? base : { ...base, stateOverride: [{ address: from, balance: overrideBalance }] },
    );
    return { ok: true };
  } catch (e) {
    if (overrideBalance === null || !overrideUnsupported(e)) return { ok: false, reason: errMsg(e), paperOnly: false };
  }
  try {
    await publicClient.call(base);
    return { ok: true, note: 'simulated without a balance override (the RPC refused it)' };
  } catch (e) {
    return { ok: false, reason: errMsg(e), paperOnly: insufficientFunds(e) };
  }
}

/**
 * Live only: settles this wallet's earlier transactions that are still 'sent'
 * (no receipt seen yet) from the chain (src/tx-status.ts). Returns a refusal
 * reason while one could still land or cannot be checked (RPC error), so a
 * wallet never stacks a new transaction on top of one that may still be mined,
 * and the same transfer, collect or buy is never sent twice. A row is marked
 * failed only when the transaction can no longer land (dropped or replaced).
 */
async function reconcilePending(role: WalletRole, from: Address): Promise<string | null> {
  const rows = db()
    .prepare(`select id, tx_hash, at, nonce from sends where role = ? and status = 'sent' and dry_run = 0 order by id`)
    .all(role) as Array<{ id: number; tx_hash: Hex | null; at: number; nonce: number | null }>;
  for (const r of rows) {
    if (!r.tx_hash) {
      // Never written by this code (the hash is recorded before the broadcast); an old row.
      updateRecord(r.id, 'failed', 'sent row without a hash');
      continue;
    }
    const fate = await txFate({ hash: r.tx_hash, from, nonce: r.nonce, sentAt: r.at, now: now() });
    switch (fate.state) {
      case 'mined':
        if (fate.receipt.status === 'success') updateRecord(r.id, 'confirmed', undefined, fate.receipt.gasUsed);
        else updateRecord(r.id, 'failed', 'reverted on chain', fate.receipt.gasUsed);
        break;
      case 'dropped':
        updateRecord(r.id, 'failed', `dropped: ${fate.reason}`);
        log.error('pending transaction dropped', { role, txHash: r.tx_hash, reason: fate.reason });
        break;
      case 'pending':
        return `an earlier ${role} transaction (${r.tx_hash}) is not confirmed yet (${fate.reason})`;
      case 'unknown':
        return `an earlier ${role} transaction (${r.tx_hash}) cannot be checked (${fate.reason}): nothing new is sent until it is known`;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Cross-process lock per role (one in-flight transaction per wallet: no nonce races)

const chains = new Map<WalletRole, Promise<void>>();

/** A lock row not refreshed for this long belongs to a dead process and may be taken over. */
const LOCK_STALE_SEC = 300;
/** The holder refreshes its lock row this often, so a slow send is never taken over. */
const LOCK_HEARTBEAT_MS = 30_000;

function tryDbLock(role: WalletRole): boolean {
  const t = now();
  const res = db()
    .prepare(
      `insert into kv (k, v, updated_at) values (?, ?, ?)
       on conflict(k) do update set v = excluded.v, updated_at = excluded.updated_at where kv.updated_at < ?`,
    )
    .run(`lock:${role}`, String(process.pid), t, t - LOCK_STALE_SEC);
  return res.changes === 1;
}

/** Refreshes this process's lock row. False when the row is no longer ours. */
function refreshDbLock(role: WalletRole): boolean {
  return db().prepare('update kv set updated_at = ? where k = ? and v = ?').run(now(), `lock:${role}`, String(process.pid)).changes === 1;
}

async function withRoleLock<T>(role: WalletRole, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(role) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => (release = r));
  chains.set(
    role,
    prev.then(() => mine),
  );
  await prev;
  try {
    const deadline = Date.now() + 120_000;
    while (!tryDbLock(role)) {
      if (Date.now() > deadline) throw new Error(`could not acquire the ${role} send lock`);
      await new Promise((r) => setTimeout(r, 250));
    }
    // Heartbeat: jobs and the agent both send from AGENT; a slow send must keep its lock.
    const beat = setInterval(() => {
      try {
        if (!refreshDbLock(role)) log.error('send lock lost while held', { role });
      } catch (e) {
        log.error('send lock refresh failed', { role, error: errMsg(e) });
      }
    }, LOCK_HEARTBEAT_MS);
    beat.unref?.();
    try {
      return await fn();
    } finally {
      clearInterval(beat);
      try {
        db().prepare('delete from kv where k = ? and v = ?').run(`lock:${role}`, String(process.pid));
      } catch (e) {
        // Never let a failed release hide fn()'s outcome (it may already be on chain).
        log.error('send lock release failed', { role, error: errMsg(e) });
      }
    }
  } finally {
    release();
  }
}

// ---------------------------------------------------------------------------
// Purpose rules

async function checkSwap(req: TxRequest, from: Address, value: bigint, data: Hex, risk: Risk): Promise<Verdict> {
  if (!eq(req.to, MONTRA.LaunchRouter)) return no('swaps only go through the pinned LaunchRouter');
  const addrs = await montraAddresses();
  if (!eq(addrs.router, MONTRA.LaunchRouter)) return no('registry router differs from the pinned LaunchRouter: review first');
  const s = decodeSwap(data);
  if (!s) return no('not a swapExactIn() call');
  if (!eq(s.recipient, from)) return no('swap output must go to the sending wallet itself');
  if (!eq(s.key.currency0, NATIVE)) return no('only HYPE-paired pools (native HYPE as currency0)');
  if (!(await isKnownHook(s.key.hooks))) return no('pool hook is not one the Montra factory announced');
  const isBuy = BUYS.has(req.purpose);
  if (s.zeroForOne !== isBuy) return no(isBuy ? 'a buy must swap HYPE for the token' : 'a sell must swap the token for HYPE');
  if (isBuy && value !== s.amountIn) return no('buy value must equal amountIn');
  if (!isBuy && value !== 0n) return no('a sell carries no value');
  const token = s.key.currency1;
  if (req.purpose === 'buyback_buy' && !eq(token, config.token)) return no('buyback may only buy the project token');
  if ((req.purpose === 'test_buy' || req.purpose === 'test_sell') && !eq(token, config.testToken)) {
    return no('test trades only on TEST_TOKEN_ADDRESS');
  }
  if ((req.purpose === 'trade_buy' || req.purpose === 'trade_sell') && eq(token, config.token)) {
    return no('the agent never trades the project token');
  }
  if (req.purpose === 'liquidate' && eq(token, config.token)) return no('liquidation never sells the project token');
  if (req.purpose === 'trade_buy' || req.purpose === 'trade_sell' || req.purpose === 'liquidate') {
    if (!req.ref) return no('a trade needs ref = the token it swaps');
    if (!eq(req.ref, token)) return no('ref does not match the swapped token');
  }
  const t = BigInt(now());
  if (s.deadline < t || s.deadline > t + 1800n) return no('deadline must be within the next 30 minutes');
  if (req.purpose === 'buyback_buy' && value > parseEther(String(risk.buyback.maxClipHype))) {
    return no(`buyback clip above maxClipHype (${risk.buyback.maxClipHype} HYPE)`);
  }
  if (req.purpose === 'test_buy' && value > parseEther(String(risk.testTrade.maxHype))) {
    return no(`test buy above testTrade.maxHype (${risk.testTrade.maxHype} HYPE)`);
  }

  let quoted: bigint;
  try {
    quoted = await quoteExactIn(s.key, s.zeroForOne, s.amountIn);
  } catch (e) {
    return no(`fresh quote failed: ${errMsg(e)}`);
  }
  if (quoted <= 0n) return no('fresh quote returned zero');
  const floor = (quoted * BigInt(10_000 - risk.slippageBps)) / 10_000n;
  if (s.minAmountOut < floor) return no(`minAmountOut is looser than the ${risk.slippageBps / 100}% slippage cap`);
  if (s.minAmountOut > quoted) return no('minAmountOut is above the fresh quote: the swap would revert');

  if (req.purpose === 'buyback_buy') {
    const refIn = s.amountIn / 100n > 0n ? s.amountIn / 100n : 1n;
    try {
      const refOut = await quoteExactIn(s.key, true, refIn);
      const impactBps = refOut > 0n ? 10_000n - (quoted * refIn * 10_000n) / (s.amountIn * refOut) : 10_000n;
      if (impactBps > BigInt(Math.round(risk.buyback.maxClipImpactPct * 100))) {
        return no(`clip price impact ${Number(impactBps) / 100}% above maxClipImpactPct`);
      }
    } catch (e) {
      return no(`impact reference quote failed: ${errMsg(e)}`);
    }
  }
  return { ok: true, swap: s, quoted };
}

interface SignalRow {
  onchain_status: string;
  onchain_score: number;
  builder_verdict: string | null;
  builder_score: number | null;
  builder_facts: string | null;
}

async function checkTradeBuy(swap: SwapArgs, value: bigint, risk: Risk, dryRun: boolean): Promise<Verdict> {
  const token = swap.key.currency1.toLowerCase();
  const sig = db()
    .prepare('select onchain_status, onchain_score, builder_verdict, builder_score, builder_facts from signals where token = ?')
    .get(token) as SignalRow | undefined;
  if (!sig) return no('no stored signal for this token');
  if (sig.onchain_status !== 'pass') return no(`on-chain status is ${sig.onchain_status}, not pass`);
  if (sig.onchain_score < risk.minOnchainScore) {
    return no(`on-chain score ${sig.onchain_score} below the minimum ${risk.minOnchainScore}`);
  }
  if (!sig.builder_verdict) return no('builder check not stored yet: never buy before it finishes');
  let sizePct: number;
  switch (sig.builder_verdict) {
    case 'red_flag':
      return no('builder red_flag: never buy');
    case 'none':
    case 'unknown':
      if (!risk.buyWithoutGithub) return no(`builder verdict ${sig.builder_verdict}: buyWithoutGithub is off`);
      sizePct = risk.noGithubSizePct;
      break;
    case 'weak':
      sizePct = risk.weakBuilderSizePct;
      break;
    case 'ok':
      sizePct = 100;
      break;
    default:
      return no(`unknown builder verdict ${sig.builder_verdict}`);
  }
  if (!(sizePct > 0)) return no(`builder ${sig.builder_verdict}: size is 0%, no buy`);
  const listed = db().prepare('select status, status_reason reason from builders_list where token = ?').get(token) as
    | { status: string; reason: string | null }
    | undefined;
  const real = realBuilderGate(
    { verdict: sig.builder_verdict, score: sig.builder_score, facts: sig.builder_facts, list: listed ?? null, ownerAllowed: ownerAllowed(token, now()) },
    buildersConfig(risk),
    now(),
  );
  if (!real.ok) return no(real.reason);

  const call = db()
    .prepare(
      `select id from posts where kind = 'call' and ref = ? and created_at >= ? ${dryRun ? '' : 'and dry_run = 0'} limit 1`,
    )
    .get(token, now() - risk.callMaxAgeSec);
  if (!call) return no(dryRun ? 'no call post recorded yet: the call goes out first' : 'no live call post: the call must go out before the buy');

  const maxHypeWei = parseEther(String(risk.maxTradeHype));
  if (value > maxHypeWei) return no(`size ${formatEther(value)} HYPE above maxTradeHype (${risk.maxTradeHype} HYPE)`);

  // Parked positions (open longer than exits.parkAfterHours) do not count: openPositionCount is status 'open' only.
  if (openPositionCount(dryRun) >= risk.maxOpenPositions) return no(`max open positions (${risk.maxOpenPositions}) reached`);
  const dayStart = startOfDay(risk.timezone);
  const buysToday = (
    db()
      .prepare(
        `select count(*) n from sends where purpose = 'trade_buy' and dry_run = ? and at >= ? and status in ('simulated','sent','confirmed')`,
      )
      .get(dryRun ? 1 : 0, dayStart) as { n: number }
  ).n;
  if (risk.maxTradesPerDay !== null && buysToday >= risk.maxTradesPerDay) return no(`max trades per day (${risk.maxTradesPerDay}) reached`);

  // One buy per token: never a second buy while a position holds it (open or parked)
  // or an earlier buy could have filled.
  const flag = dryRun ? 1 : 0;
  const holding = db()
    .prepare(`select status from positions where token = ? and dry_run = ? and status in ('open','parked') limit 1`)
    .get(token, flag) as { status: string } | undefined;
  if (holding) return no(`${holding.status === 'parked' ? 'a parked' : 'an open'} position already holds this token: one position per token`);
  const earlier = db()
    .prepare(
      `select id, status from sends where purpose = 'trade_buy' and ref = ? and dry_run = ? and status in ('simulated','sent','confirmed') order by id limit 1`,
    )
    .get(token, flag) as { id: number; status: string } | undefined;
  if (earlier) return no(`an earlier trade_buy for this token exists (sends #${earlier.id}, ${earlier.status}): never buy a token twice`);

  const price = await hypeUsd();
  const badPrice = insaneHypeUsd(price);
  if (badPrice || !price) return no(badPrice ?? 'HYPE/USD price unknown: USD limits cannot be applied');
  const toUsd = (wei: bigint): number => Number(formatEther(wei)) * price.usd;

  const pnlTodayUsd = toUsd(realizedPnlWeiSince(dayStart, dryRun));
  if (pnlTodayUsd <= risk.dailyLossStopUsd) {
    return no(`daily loss stop: realized ${pnlTodayUsd.toFixed(2)} USD today (limit ${risk.dailyLossStopUsd})`);
  }

  const capital = capitalInWei(dryRun);
  if (capital <= 0n) return no('no capital recorded in capital_events');
  const equity = await agentEquityForRiskWei(dryRun);
  if (equity.equity === null) return no(`equity unknown (${equity.unknown.join(', ')}): drawdown check cannot run`);
  const ddPct =
    (Number(formatEther(equity.equity + takenOutWei(dryRun))) / Number(formatEther(capital)) - 1) * 100;
  if (ddPct <= risk.totalDrawdownStopPct) {
    tripKill(`drawdown ${ddPct.toFixed(1)}% reached the ${risk.totalDrawdownStopPct}% stop`, 'sender');
    return no(`drawdown stop: ${ddPct.toFixed(1)}%, KILL tripped`);
  }

  const capUsd = (risk.maxTradeUsd * sizePct) / 100;
  const capWei = parseEther((capUsd / price.usd).toFixed(18));
  if (value > capWei) {
    return no(
      `size ${formatEther(value)} HYPE above the cap ${formatEther(capWei)} HYPE (${capUsd} USD at ${price.usd} from ${price.source})`,
    );
  }
  return { ok: true, usd: price, note: `size cap ${sizePct}% (${sig.builder_verdict}), price ${price.usd} from ${price.source}` };
}

interface BasisRow {
  token: string;
  status: string;
  cost_wei: string;
  tokens_bought: string;
}

const toBigOrNull = (v: string): bigint | null => {
  try {
    return BigInt(v);
  } catch {
    return null;
  }
};

/**
 * trade_sell under exits.neverSellAtLoss (owner rule: never ever sell at a loss):
 * the decoded minAmountOut minus this sale's gas must cover the entry value of
 * the tokens sold, amountIn x cost / tokensBought (rounded up). The router then
 * reverts any fill under entry. The cost basis comes from the request AND the
 * positions row; the stricter of the two is used.
 */
function checkSellCostBasis(req: TxRequest, swap: SwapArgs, gasCost: bigint, risk: Risk): Verdict {
  if (!risk.exits.neverSellAtLoss) return { ok: true };
  const cb = req.costBasis;
  if (!cb) return no('never sell at a loss: a trade_sell needs the position cost basis (costBasis)');
  const row = db().prepare('select token, status, cost_wei, tokens_bought from positions where id = ?').get(cb.positionId) as
    | BasisRow
    | undefined;
  if (!row) return no(`never sell at a loss: position ${cb.positionId} not found`);
  if (!eq(row.token, swap.key.currency1)) return no(`never sell at a loss: position ${cb.positionId} holds another token`);
  // A parked position (open longer than exits.parkAfterHours) still sells at its take-profit, under the same guard.
  if (row.status !== 'open' && row.status !== 'parked') return no(`never sell at a loss: position ${cb.positionId} is ${row.status}`);
  const rowCost = toBigOrNull(row.cost_wei);
  const rowBought = toBigOrNull(row.tokens_bought);
  if (rowCost === null || rowBought === null) return no('never sell at a loss: the cost basis on the position row is unreadable');
  const cost = cb.costWei > rowCost ? cb.costWei : rowCost;
  const bought = cb.tokensBought < rowBought ? cb.tokensBought : rowBought;
  if (cost <= 0n || bought <= 0n) return no('never sell at a loss: cost basis unknown');
  const entry = (swap.amountIn * cost + bought - 1n) / bought;
  if (swap.minAmountOut - gasCost < entry) {
    return no(
      `never sell at a loss: minAmountOut ${formatEther(swap.minAmountOut)} minus gas ${formatEther(gasCost)} HYPE is under the entry value ${formatEther(entry)} HYPE of the tokens sold`,
    );
  }
  return { ok: true };
}

interface SettlementRow {
  dry_run: number;
  status: string;
  buyback_wei: string | null;
  costs_wei: string | null;
}

function checkSettlementTransfer(req: TxRequest, value: bigint, data: Hex, dryRun: boolean): Verdict {
  if (data !== '0x') return no('settlement transfers are plain HYPE transfers');
  if (!req.settlementId) return no('settlementId is required');
  const row = db().prepare('select dry_run, status, buyback_wei, costs_wei from settlements where id = ?').get(req.settlementId) as
    | SettlementRow
    | undefined;
  if (!row) return no('no such settlement');
  if ((row.dry_run === 1) !== dryRun) return no('settlement mode does not match DRY_RUN');
  if (row.status !== 'approved') return no(`settlement status is ${row.status}, it must be approved`);
  let expected: string | null;
  if (eq(req.to, config.wallets.BUYBACK)) expected = row.buyback_wei;
  else if (eq(req.to, config.costsAddress)) expected = row.costs_wei;
  else return no('settlement transfers only go to BUYBACK_ADDRESS or COSTS_ADDRESS');
  if (!expected || BigInt(expected) !== value) return no('amount differs from the approved settlement');
  const done = db()
    .prepare(
      `select 1 from sends where purpose = 'settle_transfer' and ref = ? and lower(to_addr) = ? and dry_run = ? and status in ('simulated','sent','confirmed')`,
    )
    .get(String(req.settlementId), req.to.toLowerCase(), dryRun ? 1 : 0);
  if (done) return no('this settlement transfer was already made');
  return { ok: true };
}

async function checkLaunch(value: bigint, data: Hex, risk: Risk): Promise<Verdict> {
  if (!eq((await montraAddresses()).factory, MONTRA.LaunchFactory)) {
    return no('registry factory differs from the pinned LaunchFactory: review first');
  }
  const d = decode(launchFactoryAbi as Abi, data);
  if (!d || d.functionName !== 'launch') return no('not a launch() call');
  const p = d.args[0] as { feeRecipients: readonly Address[]; feeShares: readonly number[]; firstBuyAmount: bigint };
  const r = p.feeRecipients.map((x) => x.toLowerCase());
  const pair = (a?: Address, b?: Address): boolean => !!a && !!b && r.length === 2 && r[0] === a.toLowerCase() && r[1] === b.toLowerCase();
  const isReal = pair(config.wallets.BUYBACK, config.wallets.AGENT);
  const isTest = pair(config.wallets.TEST_BUYBACK, config.wallets.TEST_AGENT);
  if (!isReal && !isTest) {
    return no('fee recipients must be exactly [BUYBACK, AGENT], or [TEST_BUYBACK, TEST_AGENT] for the throwaway test');
  }
  if (p.feeShares.length !== 2 || p.feeShares[0] !== 5000 || p.feeShares[1] !== 5000) {
    return no('fee shares must be exactly [5000, 5000]');
  }
  if (isReal && config.token) return no('TOKEN_ADDRESS is already set: the real token was launched');
  if (p.firstBuyAmount > parseEther(String(risk.launch.maxFirstBuyHype))) return no('first buy above launch.maxFirstBuyHype');
  const fee = await publicClient.readContract({ address: MONTRA.LaunchFactory, abi: launchFactoryAbi, functionName: 'launchFee' });
  if (value > fee + p.firstBuyAmount) return no('value above launch fee + first buy');
  return { ok: true, note: isReal ? 'REAL launch' : 'TEST launch' };
}

async function checkPurpose(
  req: TxRequest,
  from: Address,
  value: bigint,
  data: Hex,
  risk: Risk,
  dryRun: boolean,
): Promise<Verdict> {
  if (!PURPOSE_ROLES[req.purpose].includes(req.role)) return no(`${req.role} may not ${req.purpose}`);
  if (BLOCKED_WHEN_PAUSED.has(req.purpose) && isPaused()) return no('PAUSED: no new buys, buybacks, settlements or launches');

  if (SWAPS.has(req.purpose)) return checkSwap(req, from, value, data, risk);

  switch (req.purpose) {
    case 'approve': {
      if (value !== 0n) return no('approve carries no value');
      const d = decode(erc20Abi as Abi, data);
      if (!d || d.functionName !== 'approve') return no('not an approve() call');
      if (!eq(d.args[0] as Address, MONTRA.LaunchRouter)) return no('approvals may only name the LaunchRouter as spender');
      return { ok: true };
    }
    case 'burn': {
      if (!eq(req.to, config.token)) return no('burn only on the project token (TOKEN_ADDRESS)');
      if (value !== 0n) return no('burn carries no value');
      const d = decode(launchTokenAbi as Abi, data);
      if (!d || d.functionName !== 'burn') return no('not a burn() call');
      return { ok: true };
    }
    case 'fee_distribute':
    case 'fee_collect': {
      const splitter = req.role.startsWith('TEST_') ? config.testSplitter : config.splitter;
      if (!eq(req.to, splitter)) return no('only the configured splitter');
      if (value !== 0n) return no('splitter calls carry no value');
      const d = decode(feeSplitterAbi as Abi, data);
      if (req.purpose === 'fee_distribute') {
        return d?.functionName === 'distribute' ? { ok: true } : no('not a distribute() call');
      }
      if (!d || d.functionName !== 'collect') return no('not a collect() call');
      if (!eq(d.args[0] as Address, from)) return no('collect must pay the collecting wallet itself');
      return { ok: true };
    }
    case 'settle_transfer':
      return checkSettlementTransfer(req, value, data, dryRun);
    case 'launch':
      if (!eq(req.to, MONTRA.LaunchFactory)) return no('a launch only goes to the pinned LaunchFactory');
      return checkLaunch(value, data, risk);
    case 'sweep': {
      const agent = config.wallets.AGENT;
      if (!agent) return no('AGENT_ADDRESS is not configured: nowhere to sweep to');
      if (eq(agent, from)) return no('AGENT_ADDRESS equals AGENT_OLD_ADDRESS: rotate first');
      if (!eq(req.to, agent)) return no('a sweep only goes to the configured AGENT_ADDRESS');
      if (data !== '0x') return no('a sweep is a plain HYPE transfer');
      if (value <= 0n) return no('a sweep moves a positive amount');
      return { ok: true };
    }
    case 'self_test':
      if (!eq(req.to, from)) return no('self_test must send to its own address');
      if (value !== 0n || data !== '0x') return no('self_test is a 0-value empty transaction');
      return { ok: true };
    default:
      return no(`unknown purpose ${String(req.purpose)}`);
  }
}

// ---------------------------------------------------------------------------
// The one entry point

export async function sendTx(req: TxRequest): Promise<TxOutcome> {
  try {
    return await withRoleLock(req.role, () => sendLocked(req));
  } catch (e) {
    // Only the lock can throw here (sendLocked catches everything itself): nothing was
    // sent, and the refusal still lands in the ledger like every other attempt.
    const dryRun = !liveAllowedNow();
    const reason = `not sent: ${errMsg(e)}`;
    const sendId = record(req, req.value ?? 0n, dryRun, 'refused', reason);
    log.error('send refused before the checks', { role: req.role, purpose: req.purpose, ref: req.ref, reason });
    return { ok: false, status: 'refused', dryRun, reason, sendId };
  }
}

async function sendLocked(input: TxRequest): Promise<TxOutcome> {
  const req: TxRequest =
    input.purpose === 'settle_transfer' && input.settlementId ? { ...input, ref: String(input.settlementId) } : input;
  const value = req.value ?? 0n;
  const data: Hex = req.data && req.data.length > 2 ? req.data : '0x';
  const dryRun = !liveAllowedNow();
  let usd: UsdPrice | null | undefined;
  /** Set once a signed transaction is recorded: from then on nothing is 'refused'. */
  let sent: { sendId: number; txHash: Hex } | null = null;

  const refuse = (reason: string): TxOutcome => {
    const sendId = record(req, value, dryRun, 'refused', reason, { usd });
    log.warn('refused', { role: req.role, purpose: req.purpose, ref: req.ref, reason, dryRun });
    return { ok: false, status: 'refused', dryRun, reason, sendId, usd };
  };

  try {
    if (isKilled()) return refuse('KILL file present: no transaction may be sent');
    let risk: Risk;
    try {
      risk = loadRisk();
    } catch (e) {
      return refuse(`risk config invalid: ${errMsg(e)}`);
    }
    const from = config.wallets[req.role];
    if (!from) return refuse(`${req.role}_ADDRESS is not configured`);
    if (!dryRun) {
      const pending = await reconcilePending(req.role, from);
      if (pending) return refuse(pending);
    }

    const rule = await checkPurpose(req, from, value, data, risk, dryRun);
    if (!rule.ok) return refuse(rule.reason);
    let note = rule.note;
    const quoted = rule.quoted;

    if (req.purpose === 'trade_buy') {
      if (!rule.swap) return refuse('internal: missing decoded swap');
      const gate = await checkTradeBuy(rule.swap, value, risk, dryRun);
      if (!gate.ok) return refuse(gate.reason);
      usd = gate.usd;
      note = gate.note;
    }

    // Gas and reserve.
    const gasPrice = await publicClient.getGasPrice();
    let gasLimit: bigint;
    try {
      gasLimit = await publicClient.estimateGas({ account: from, to: req.to, data, value });
    } catch (e) {
      if (!dryRun) return refuse(`gas estimate failed (the transaction would revert): ${errMsg(e)}`);
      gasLimit = DEFAULT_GAS[req.purpose] ?? 400_000n;
    }
    const gasCost = gasLimit * gasPrice;
    if (req.purpose === 'trade_sell') {
      if (!rule.swap) return refuse('internal: missing decoded swap');
      const basis = checkSellCostBasis(req, rule.swap, gasCost, risk);
      if (!basis.ok) return refuse(basis.reason);
    }
    const reserve = parseEther(String(risk.gasReserveHype));
    const balance = await walletBalanceWei(req.role, dryRun);
    const paper = dryRun && (req.role === 'AGENT' || req.role === 'BUYBACK');
    // The reserve exists so the wallet can always pay gas for exits. So: anything that
    // spends HYPE (buys, buybacks, transfers, launch) must leave the reserve untouched,
    // while a call that moves no value (sell, approve, burn, collect, distribute) only
    // needs to afford its own gas: a position can always be closed.
    if (req.purpose === 'sweep') {
      // Owner-run sweep of a retired wallet: no reserve stays behind (nothing is left to
      // exit), but never more than the balance minus this transfer's gas, in either mode.
      if (balance === null) return refuse('wallet balance unknown: a sweep needs the real balance');
      // The gas the transaction is signed with (1.2x the estimate, see below), so the node never refuses it for funds.
      const signedGas = ((gasLimit * 12n) / 10n) * gasPrice;
      if (value + signedGas > balance) {
        return refuse(`sweep of ${formatEther(value)} HYPE plus gas ${formatEther(signedGas)} HYPE is above the balance ${formatEther(balance)} HYPE`);
      }
    } else if (balance === null) {
      if (!dryRun) return refuse('wallet balance unknown');
    } else if (value > 0n) {
      if (balance - value - gasCost < reserve) {
        const msg = `balance ${formatEther(balance)} HYPE minus value and gas would fall under the ${risk.gasReserveHype} HYPE reserve`;
        if (!dryRun || paper) return refuse(msg);
        note = [note, `live would refuse: ${msg}`].filter(Boolean).join('; ');
      }
    } else if (balance < gasCost) {
      const msg = `balance ${formatEther(balance)} HYPE cannot pay the gas (${formatEther(gasCost)} HYPE)`;
      // A paper wallet does not model gas funding, so dry-run only notes it.
      if (!dryRun) return refuse(msg);
      note = [note, `live would refuse: ${msg}`].filter(Boolean).join('; ');
    }

    // Simulation.
    const sim = await simulate(from, req.to, data, value, dryRun ? value + gasCost + parseEther('10') : null);
    if (!sim.ok) {
      // Live: any failure refuses. Dry-run: purposes that must simulate refuse too, unless
      // the only problem is that a paper wallet holds no real HYPE (not the transaction's fault).
      if (!dryRun || (MUST_SIMULATE_IN_DRY_RUN.has(req.purpose) && !sim.paperOnly)) {
        return refuse(`simulation reverted: ${sim.reason}`);
      }
      note = [note, `dry-run eth_call failed (paper wallet): ${sim.reason}`].filter(Boolean).join('; ');
    } else if (sim.note) {
      note = [note, sim.note].filter(Boolean).join('; ');
    }

    if (dryRun || !liveAllowedNow()) {
      const sendId = record(req, value, true, 'simulated', note, { usd });
      log.info('simulated', { role: req.role, purpose: req.purpose, ref: req.ref, value: formatEther(value), note });
      return { ok: true, status: 'simulated', dryRun: true, note, sendId, quoted, amountOut: quoted, usd };
    }

    // Live.
    const key = heldPrivateKey(req.role);
    if (!key) return refuse(`this process does not hold the ${req.role} key (ELYSCOPE_KEY_ROLES)`);
    const account = privateKeyToAccount(key);
    if (!eq(account.address, from)) return refuse(`the ${req.role} key does not match ${req.role}_ADDRESS`);
    if (isKilled()) return refuse('KILL file appeared before sending');
    if (!refreshDbLock(req.role)) return refuse(`the ${req.role} send lock is no longer held by this process`);

    // One in-flight transaction per wallet: the nonce is explicit, and nothing is
    // stacked on a transaction still waiting in the mempool.
    let nonce: number;
    try {
      const [pendingNonce, latestNonce] = await Promise.all([
        publicClient.getTransactionCount({ address: from, blockTag: 'pending' }),
        publicClient.getTransactionCount({ address: from, blockTag: 'latest' }),
      ]);
      if (pendingNonce !== latestNonce) {
        return refuse(
          `the ${req.role} wallet has a transaction waiting in the mempool (pending nonce ${pendingNonce}, mined ${latestNonce}): nothing is stacked on it`,
        );
      }
      nonce = latestNonce;
    } catch (e) {
      return refuse(`nonce read failed, nothing was signed: ${errMsg(e)}`);
    }

    const wallet = createWalletClient({ account, chain: elysium, transport });
    let signed: Hex;
    try {
      const prepared = await wallet.prepareTransactionRequest({
        account,
        chain: elysium,
        to: req.to,
        data: data === '0x' ? undefined : data,
        value,
        gas: (gasLimit * 12n) / 10n,
        nonce,
      });
      signed = await wallet.signTransaction(prepared);
    } catch (e) {
      return refuse(`signing failed, nothing was broadcast: ${errMsg(e)}`);
    }
    if (isKilled()) return refuse('KILL file appeared before sending');

    // The hash is known before the broadcast: the 'sent' row exists before anything
    // can reach the chain, so a crash from here on still leaves a row to reconcile.
    const txHash = keccak256(signed);
    const sendId = record(req, value, false, 'sent', note, { usd, txHash, nonce });
    sent = { sendId, txHash };
    log.info('sending', { role: req.role, purpose: req.purpose, ref: req.ref, txHash, nonce });
    try {
      await wallet.sendRawTransaction({ serializedTransaction: signed });
    } catch (e) {
      // "already known", "nonce too low", a timeout: the transaction may be on chain all
      // the same. Never 'refused': the row stays 'sent' and reconcilePending() settles it.
      const reason = `broadcast error (${errMsg(e)}): ${txHash} may still be on chain, it stays 'sent' until reconciled`;
      log.error('broadcast error', { role: req.role, purpose: req.purpose, ref: req.ref, txHash, error: errMsg(e) });
      return { ok: false, status: 'sent', dryRun: false, reason, txHash, sendId, quoted, usd };
    }
    log.info('sent', { role: req.role, purpose: req.purpose, ref: req.ref, txHash });
    let receipt: Awaited<ReturnType<typeof publicClient.waitForTransactionReceipt>>;
    try {
      receipt = await publicClient.waitForTransactionReceipt({ hash: txHash, timeout: 120_000 });
    } catch (e) {
      // The transaction left this machine: never report it as refused, or a caller could
      // send it again. The ledger row stays 'sent'; reconcilePending() settles it later
      // and blocks new sends from this wallet until then.
      const reason = `sent, but no receipt within 120 s (${errMsg(e)}): check ${txHash} before anything else`;
      log.error('receipt timeout', { role: req.role, purpose: req.purpose, ref: req.ref, txHash });
      return { ok: false, status: 'sent', dryRun: false, reason, txHash, sendId, quoted, usd };
    }
    if (receipt.status !== 'success') {
      updateRecord(sendId, 'failed', 'reverted on chain', receipt.gasUsed);
      return { ok: false, status: 'failed', dryRun: false, reason: 'reverted on chain', txHash, sendId, quoted, gasUsed: receipt.gasUsed, usd };
    }
    updateRecord(sendId, 'confirmed', undefined, receipt.gasUsed);
    let amountOut: bigint | undefined;
    if (SWAPS.has(req.purpose)) {
      // Only the pinned LaunchRouter's own Swapped event counts (any contract can emit one).
      const swapped = parseEventLogs({ abi: launchRouterAbi, logs: receipt.logs, eventName: 'Swapped' }).find(
        (l) => eq(l.address, MONTRA.LaunchRouter) && eq(l.args.recipient, from),
      );
      amountOut = swapped?.args.amountOut;
    }
    return {
      ok: true,
      status: 'confirmed',
      dryRun: false,
      note,
      txHash,
      sendId,
      quoted,
      amountOut,
      gasUsed: receipt.gasUsed,
      logs: receipt.logs,
      usd,
    };
  } catch (e) {
    if (sent) {
      // Signed and recorded: it may be on chain. Never 'refused'; reconcilePending() settles it.
      const reason = `error after signing (${errMsg(e)}): ${sent.txHash} may be on chain, it stays 'sent' until reconciled`;
      log.error('error after signing', { role: req.role, purpose: req.purpose, ref: req.ref, txHash: sent.txHash, error: errMsg(e) });
      return { ok: false, status: 'sent', dryRun: false, reason, txHash: sent.txHash, sendId: sent.sendId, usd };
    }
    return refuse(`error: ${errMsg(e)}`);
  }
}
