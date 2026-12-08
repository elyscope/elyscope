/**
 * Lock and burn check for any ERC-20 on Elysium (chainId 99901), the "is the
 * liquidity locked, is the supply burned" part of the Elyscope Score and of
 * /api/v1/elysium/locks/{address}. Read-only: no key, no wallet, no transaction.
 *
 * STABLE INTERFACE: the score module imports `readLocks` and reads
 * `LockReport.summary` (lockedLiquidityPct, earliestUnlockAt, burnedPct,
 * lockedSupplyPct). Add fields, never rename or retype these.
 *
 * What counts as a lock (researched 2026-12-08). No general-purpose locker
 * (UNCX, Team Finance, PinkLock, "ElyLock", "Titan Locker", "Hyperlock") is
 * deployed on Elysium: their usual addresses have no code on 99901 and their
 * lock events (PinkLock LockAdded, UNCX onDeposit, Team Finance Deposit) have
 * no log on the whole chain. The locks that do exist are the launchpads' own:
 * each keeps the launch liquidity in a contract that cannot take it out. Every
 * custodian below was (1) named by an official source, (2) checked to have code
 * on 99901 and (3) seen holding real launch liquidity:
 *
 * Uniswap v4 (PoolManager 0xe2e105d3..., verified source "PoolManager"):
 * - Montra LaunchHook(s), from the Montra registry's hooks(): the seed position
 *   is owned by the hook, which "has no function that takes it out" (Montra docs,
 *   montramarkets.xyz/llms-full.txt, LaunchHook.seed).
 * - Ascend 0xe0def422... (verified "AscendLaunchpadV5"): the hook's _seedCallback
 *   is its only modifyLiquidity call and only adds; nobody else can add.
 * - Volta 0x3ab88ddc... (verified Flaunch "PositionManager"): its only
 *   modifyLiquidity call is FlaunchLibrary.createImmutablePosition (adds only).
 * - PerpMe: pools of the PerpMeV4Guard hook 0xb67656ce... keep their launch
 *   liquidity in PerpMeV4Locker 0xe04eb123... (verified; read from the factory's
 *   LOCKER()): "there is no function that removes liquidity".
 * - Kleos v5: pools of the verified KleosV5Hook hooks 0x1fe9c916... and
 *   0x0fa71294... revert every removal (beforeRemoveLiquidity: LiquidityLocked),
 *   so all of their liquidity is locked, whoever owns it.
 * For these the locked share is the custodian's in-range liquidity over the
 * pool's in-range liquidity, both read from the PoolManager's storage
 * (extsload, the same slots as v4's StateLibrary); the custodian's positions
 * come from the PoolManager's ModifyLiquidity events (sender = custodian).
 *
 * Uniswap v3 style:
 * - BoxaLocker 0xdf7f5605... and its genesis deployment 0x3c4b2494... (boxa.club
 *   /api/config, ABI published there): holds Boxa launch position NFTs; its
 *   bytecode never calls decreaseLiquidity or transfers the NFT out (checked:
 *   no PUSH4 of 0x0c49ccbe, 0x42842e0e, 0xb88d4fde). 90 and 16 PositionRegistered
 *   events on chain.
 *
 * Uniswap v2 style pairs (Uniswap v2, Aero volatile/stable, Ramses legacy):
 * LP tokens at 0x...dEaD or 0x0 count as burned. No v2 LP locker exists.
 *
 * Not verified, so never counted as locked (the pool's lockedPct is null with a
 * note): ElysPump hooks 0xe11cafa5... and 0xbacf71bf... (site says "LP locked
 * forever", source unverified), the Kleos v4 hook 0x0c835e6a... (unverified, no
 * remove-liquidity hook flag), Boxa's Uniswap v4 hooks (no lock in the config),
 * Kleos classic (FluxSwap v3) and ElysPump v1 v3 positions, and two single-project
 * lockers seen on chain with no official source (HoodsLiquidityLock 0x24684217...,
 * LPTimeLock 0x1108f8f5...). Boxa's own v4 PoolManager (0x06c63714...) is not read.
 *
 * Token locks (tokens time-locked for a team or vesting): no verified token
 * locker exists on Elysium, so `tokenLocks.locks` and `summary.lockedSupplyPct`
 * are null, with a note. The TOKEN_LOCKERS list is where one goes once verified.
 *
 * Unknown is null, never 0. A 0 means "read, and none of the verified lockers
 * holds any". Every part has a time limit; a failing part is null with a note,
 * readLocks never throws. One report per token is cached for 5 minutes (a
 * report with a failed part for 30 seconds) and concurrent reads share one.
 */
import {
  encodeAbiParameters,
  encodePacked,
  formatUnits,
  keccak256,
  parseAbi,
  toHex,
  type Address,
  type Hex,
} from 'viem';
import { publicClient } from '../../chain.js';
import { config } from '../../config.js';
import { errMsg } from '../../log.js';
import { MONTRA } from '../../montra/addresses.js';
import { knownHooks } from '../../montra/core.js';
import { explorerList } from './explorer.js';
import { readTokenMarket, type TokenMarket } from './gt-token.js';
import { MULTICALL3 } from './lending.js';

// ---------------------------------------------------------------------------
// The answer

export interface PartNote {
  /** Where the part comes from, in plain words. */
  source: string;
  /** Unix seconds of the read, null when it never ran. */
  readAt: number | null;
  /** Why the part is null or incomplete; null when it is whole. */
  error: string | null;
}

export interface BurnPart {
  /** Base units, decimal strings. */
  totalSupply: string;
  decimals: number | null;
  /** Balance of 0x000000000000000000000000000000000000dEaD, base units. */
  deadBalance: string;
  /** Balance of 0x0000000000000000000000000000000000000000, base units. */
  zeroBalance: string;
  /** dead + zero, base units and token units. */
  burned: string;
  burnedUnits: string | null;
  /** burned / (totalSupply) * 100. totalSupply still counts these balances. */
  burnedPct: number | null;
}

export interface TokenLock {
  locker: string;
  lockerName: string;
  /** Base units. */
  amount: string;
  amountUnits: string | null;
  sharePct: number | null;
  owner: string | null;
  /** Unix seconds; null for a lock with no end. */
  unlockAt: number | null;
  permanent: boolean;
}

export interface LockPosition {
  /** The contract that holds the position for good. */
  custodian: string;
  /** v3 position NFT id, null for a v4 position. */
  tokenId: string | null;
  tickLower: number;
  tickUpper: number;
  /** Raw liquidity units, decimal string. */
  liquidity: string;
  inRange: boolean;
}

export interface PoolLock {
  /** v2/v3 pool address, or v4 pool id (0x + 64 hex). */
  pool: string;
  kind: 'v2' | 'v3' | 'v4';
  /** GeckoTerminal dex id where known. */
  dex: string | null;
  /** The v4 hook, null for v2/v3. */
  hook: string | null;
  /** Which verified lock applies: e.g. "Montra LaunchHook seed", null when none. */
  lockedBy: string | null;
  liquidityUsd: number | null;
  /** Share of the pool's in-range liquidity (v3/v4) or LP supply (v2) held by a verified permanent custodian. */
  lockedPct: number | null;
  /** v2: share of LP supply at 0xdEaD or 0x0. Null for v3/v4 (not checked). */
  burnedPct: number | null;
  /** lockedPct + burnedPct, capped at 100; null when either needed part is unknown. */
  lockedOrBurnedPct: number | null;
  /** True when every locked part has no end. Null when nothing is locked or unknown. */
  permanent: boolean | null;
  /** Earliest unlock of a time-limited lock on this pool, unix seconds; null when none. */
  unlockAt: number | null;
  positions: LockPosition[];
  note: string | null;
}

export interface LockSummary {
  /**
   * Share of the token's liquidity that is locked or burned, in percent: the
   * pools' lockedOrBurnedPct weighted by their GeckoTerminal USD liquidity (or the
   * first pool read, the launch pool, when no pool has a USD figure). Null when
   * no pool could be read, or when GeckoTerminal failed (its v2/v3 pools and USD
   * weights would be missing; the per-pool figures stay in liquidity.pools).
   */
  lockedLiquidityPct: number | null;
  /** True when all locked liquidity found has no end; null when none found or unknown. */
  lockedLiquidityForever: boolean | null;
  /**
   * The earliest unix time any lock found (liquidity or tokens) ends. Null when
   * nothing time-limited was found: every lock is permanent, or none, or unknown
   * (see lockedLiquidityForever and the parts' notes).
   */
  earliestUnlockAt: number | null;
  /** burned.burnedPct (dead + zero address balances over total supply). */
  burnedPct: number | null;
  /** Share of the total supply in verified token lockers. Null while none is verified on Elysium. */
  lockedSupplyPct: number | null;
}

export interface LockReport {
  token: string;
  chainId: number;
  /** Unix seconds. */
  readAt: number;
  burned: BurnPart | null;
  tokenLocks: { lockers: string[]; locks: TokenLock[] | null; lockedSupplyPct: number | null } | null;
  /** Every pool read, deepest first. `notes` are remarks such as a cap on the pools read. */
  liquidity: { pools: PoolLock[]; notes: string[] } | null;
  summary: LockSummary;
  sources: { burned: PartNote; tokenLocks: PartNote; liquidity: PartNote };
}

// ---------------------------------------------------------------------------
// Constants (all lowercase)

export const DEAD = '0x000000000000000000000000000000000000dead';
export const ZERO = '0x0000000000000000000000000000000000000000';
/** Elysium's Uniswap v4 PoolManager (Montra registry "poolManager"; verified "PoolManager"). */
export const POOL_MANAGER = MONTRA.PoolManager.toLowerCase() as Address;

/** Uniswap v4 hooks whose launch liquidity is held for good, and by whom. */
export interface V4Custodian {
  name: string;
  hooks: string[];
  /** The address that owns the locked positions, or 'hook' for the hook itself, or 'all' when the hook blocks every removal. */
  owner: string | 'hook' | 'all';
  evidence: string;
}

export const V4_CUSTODIANS: V4Custodian[] = [
  {
    name: 'Ascend launch position (AscendLaunchpadV5)',
    hooks: ['0xe0def4221b9840a610d4e7d55812a79a6431a8ec'],
    owner: 'hook',
    evidence: 'explorer-verified AscendLaunchpadV5: the seed is its only modifyLiquidity call and only adds',
  },
  {
    name: 'Volta immutable position (Flaunch PositionManager)',
    hooks: ['0x3ab88ddc3cf2a012af88b60828edb4553697e5dc'],
    owner: 'hook',
    evidence: 'explorer-verified PositionManager: createImmutablePosition is its only modifyLiquidity call and only adds',
  },
  {
    name: 'PerpMeV4Locker',
    hooks: ['0xb67656ce894ac93c0164d8490ad23161a77ee000'],
    owner: '0xe04eb123f67d1ebdb17b10e3fd99db3556e2f497',
    evidence: 'explorer-verified PerpMeV4Locker (factory LOCKER()): no function removes liquidity',
  },
  {
    name: 'KleosV5Hook (every removal reverts)',
    hooks: ['0x1fe9c91651d42a74048dcfcfa63175f8a12eeacc', '0x0fa71294c909b11a0b805df4763ba576c69c2acc'],
    owner: 'all',
    evidence: 'explorer-verified KleosV5Hook: beforeRemoveLiquidity always reverts LiquidityLocked',
  },
];
const MONTRA_CUSTODIAN = 'Montra LaunchHook seed';

/** Launchpad hooks whose lock is claimed but not verified: their pools get lockedPct null. */
export const UNVERIFIED_V4_HOOKS: Record<string, string> = {
  '0xe11cafa5901b0aab51eb78251488400f9e4320cc': 'ElysPump v2 hook (lock claimed by elysp.com, source not verified)',
  '0xbacf71bf02b8cfe171853c5ec4a060ba2ac1e0cc': 'ElysPump v3 hook (lock claimed by elysp.com, source not verified)',
  '0x0c835e6a51717a514144d95c7f0a1c640179e0cc': 'Kleos v4 hook (source not verified, no remove-liquidity hook flag)',
  '0x00c002cdae688f39a90cf2ad74c59421c9502acc': 'Boxa on Uniswap v4 hook (no lock named in Boxa config)',
  '0x10f11002b148be522005f9b5d666bef339392aec': 'Boxa on Uniswap v4 hook (no lock named in Boxa config)',
  '0x22d6385638e26dedea42aa98d60c6b0e2fa12aec': 'Boxa on Uniswap v4 hook (no lock named in Boxa config)',
  '0x5125be1752de3c7dc16d68fa10b2d6236697eaec': 'Boxa on Uniswap v4 hook (no lock named in Boxa config)',
};

/** v3 position NFT lockers that hold for good (official config + bytecode check). */
export const V3_NFT_LOCKERS = [
  { address: '0xdf7f5605007d27a73e0651a520eb4cda8d2e992b', name: 'BoxaLocker' },
  { address: '0x3c4b2494f93679cc8ba04f44ecff28ac0b586985', name: 'BoxaLocker (genesis)' },
] as const;
/** BoxaLocker PositionRegistered(uint256 indexed tokenId, address indexed token, address indexed pool, address creator, bool reflection). */
export const BOXA_POSITION_REGISTERED = '0xd33a715bb8893573f4d7d7462ee243244d2b3ffe234ffcf0b1194e80086fe85e';

/** Token lockers verified on Elysium: none yet (see the header). */
export const TOKEN_LOCKERS: Array<{ address: string; name: string }> = [];

/** PoolManager Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick). */
export const V4_INITIALIZE = '0xdd466e674ea557f56295e2d0218a125ea4b4f0f6f3307b95f85e6110838d6438';
/** PoolManager ModifyLiquidity(bytes32 indexed id, address indexed sender, int24 tickLower, int24 tickUpper, int256 liquidityDelta, bytes32 salt). */
export const V4_MODIFY_LIQUIDITY = '0xf208f4912782fd25c7f114ca3723a2d5dd6f3bcc3ac8db5af63baa85f711d5ec';

const TTL_MS = 5 * 60_000;
const TTL_PARTIAL_MS = 30_000;
const PART_TIMEOUT_MS = 20_000;
const MAX_V4_POOLS = 8;
const MAX_OTHER_POOLS = 8;
const MAX_ENTRIES = 2_000;
const EXPLORER_SRC = 'Elysium explorer API (elysium.kinetiq.xyz/api)';

// ---------------------------------------------------------------------------
// ABIs

const ERC20 = parseAbi([
  'function totalSupply() view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function balanceOf(address) view returns (uint256)',
]);
const V2_PAIR = parseAbi(['function getReserves() view returns (uint112, uint112, uint32)', 'function totalSupply() view returns (uint256)', 'function balanceOf(address) view returns (uint256)']);
const V3_POOL = parseAbi(['function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)', 'function liquidity() view returns (uint128)']);
const PM_ABI = parseAbi(['function extsload(bytes32 slot) view returns (bytes32)']);
const NFT_LOCKER_ABI = parseAbi(['function positionManager() view returns (address)']);
const NPM_ABI = parseAbi([
  'function positions(uint256 tokenId) view returns (uint96 nonce, address operator, address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)',
]);

// ---------------------------------------------------------------------------
// Small helpers

const nowSec = () => Math.floor(Date.now() / 1000);
const plain = (e: unknown) => errMsg(e).split('\n')[0]!.slice(0, 160);

/** Rejects after `ms`: every network part runs under one. */
export async function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, no) => {
    timer = setTimeout(() => no(new Error(`${what}: no answer within ${Math.round(ms / 1000)} s`)), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** a / b * 100 with 4 decimals of precision, null when b is 0. */
export function pct(a: bigint, b: bigint): number | null {
  if (b <= 0n) return null;
  return Number((a * 1_000_000n) / b) / 10_000;
}

const word = (data: string, i: number): bigint => BigInt('0x' + (data.slice(2 + i * 64, 2 + (i + 1) * 64) || '0'));
/** A 256-bit word as a signed integer (int24/int256 are sign-extended in ABI encoding). */
const signed = (w: bigint): bigint => (w >= 1n << 255n ? w - (1n << 256n) : w);
const topicAddr = (t: string | null | undefined): string | null => (typeof t === 'string' && /^0x[0-9a-fA-F]{64}$/.test(t) ? ('0x' + t.slice(26)).toLowerCase() : null);
const padTopic = (a: string): Hex => ('0x' + a.slice(2).toLowerCase().padStart(64, '0')) as Hex;

// ---------------------------------------------------------------------------
// Explorer logs, one call at a time: the explorer answers "too many calls at
// once" to parallel calls from one client and allows about 5 calls a second.

let explorerChain: Promise<unknown> = Promise.resolve();
const EXPLORER_BUSY = /rate limit|too many calls|NOTOK/i;

export async function explorerLogs(params: Record<string, string | number>): Promise<Array<Record<string, unknown>>> {
  const run = async () => {
    try {
      return await explorerList(params);
    } catch (e) {
      if (!EXPLORER_BUSY.test(errMsg(e))) throw e;
      await new Promise((ok) => setTimeout(ok, 1_100));
      return explorerList(params);
    }
  };
  const next = explorerChain.then(run, run);
  explorerChain = next.then(
    () => new Promise((ok) => setTimeout(ok, 220)),
    () => new Promise((ok) => setTimeout(ok, 220)),
  );
  return next;
}

// ---------------------------------------------------------------------------
// v4 storage reads (StateLibrary layout: pools mapping at slot 6; in Pool.State
// slot0 at +0, liquidity at +3, positions mapping at +6).

const POOLS_SLOT = 6n;

export function v4StateSlot(poolId: Hex): Hex {
  return keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [poolId, POOLS_SLOT]));
}

const plusSlot = (slot: Hex, n: bigint): Hex => toHex(BigInt(slot) + n, { size: 32 });

export function v4PositionSlot(poolId: Hex, owner: Address, tickLower: number, tickUpper: number, salt: Hex): Hex {
  const key = keccak256(encodePacked(['address', 'int24', 'int24', 'bytes32'], [owner, tickLower, tickUpper, salt]));
  return keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }], [key, plusSlot(v4StateSlot(poolId), 6n)]));
}

/** Pure: the tick in a v4 slot0 word (int24 at bits 160..183). */
export function tickFromSlot0(w: bigint): number {
  const raw = Number((w >> 160n) & 0xffffffn);
  return raw >= 0x800000 ? raw - 0x1000000 : raw;
}

const U128 = (1n << 128n) - 1n;

async function extsload(slots: Hex[]): Promise<bigint[]> {
  if (!slots.length) return [];
  const res = await publicClient.multicall({
    contracts: slots.map((s) => ({ address: POOL_MANAGER, abi: PM_ABI, functionName: 'extsload' as const, args: [s] as const })),
    multicallAddress: MULTICALL3,
    allowFailure: true,
  });
  return res.map((r, i) => {
    if (r.status !== 'success') throw new Error(`extsload ${i} failed`);
    return BigInt(r.result as Hex);
  });
}

// ---------------------------------------------------------------------------
// The parts

async function readBurned(token: Address): Promise<BurnPart> {
  const res = await publicClient.multicall({
    contracts: [
      { address: token, abi: ERC20, functionName: 'totalSupply' },
      { address: token, abi: ERC20, functionName: 'decimals' },
      { address: token, abi: ERC20, functionName: 'balanceOf', args: [DEAD as Address] },
      { address: token, abi: ERC20, functionName: 'balanceOf', args: [ZERO as Address] },
    ],
    multicallAddress: MULTICALL3,
    allowFailure: true,
  });
  const [ts, dec, dead, zero] = res;
  if (!ts || ts.status !== 'success' || !dead || dead.status !== 'success') throw new Error('totalSupply or balanceOf did not answer (not an ERC-20?)');
  const totalSupply = ts.result as bigint;
  const decimals = dec && dec.status === 'success' && Number(dec.result) <= 77 ? Number(dec.result) : null;
  const deadBal = dead.result as bigint;
  // Many tokens refuse balanceOf(0x0) or keep it at 0; a refusal counts as 0 held there.
  const zeroBal = zero && zero.status === 'success' ? (zero.result as bigint) : 0n;
  const burned = deadBal + zeroBal;
  return {
    totalSupply: totalSupply.toString(),
    decimals,
    deadBalance: deadBal.toString(),
    zeroBalance: zeroBal.toString(),
    burned: burned.toString(),
    burnedUnits: decimals === null ? null : formatUnits(burned, decimals),
    burnedPct: pct(burned, totalSupply),
  };
}

interface V4PoolRef {
  poolId: Hex;
  currency0: string;
  currency1: string;
  hook: string;
}

/** Pure: one PoolManager Initialize log as a pool reference, or null. */
export function mapInitialize(log: Record<string, unknown>): V4PoolRef | null {
  const topics = log.topics as Array<string | null> | undefined;
  const data = typeof log.data === 'string' ? log.data : '';
  if (!Array.isArray(topics) || topics[0]?.toLowerCase() !== V4_INITIALIZE || !/^0x[0-9a-fA-F]{64}$/.test(topics[1] ?? '') || data.length < 2 + 64 * 3) return null;
  const c0 = topicAddr(topics[2]);
  const c1 = topicAddr(topics[3]);
  if (c0 === null || c1 === null) return null;
  const hook = ('0x' + data.slice(2 + 64 * 2 + 24, 2 + 64 * 3)).toLowerCase();
  return { poolId: topics[1]!.toLowerCase() as Hex, currency0: c0, currency1: c1, hook };
}

/** Every v4 pool of the token on the PoolManager, from its Initialize events (token as currency0 or currency1). */
async function v4Pools(token: string): Promise<V4PoolRef[]> {
  const base = { module: 'logs', action: 'getLogs', fromBlock: 0, toBlock: 'latest', address: POOL_MANAGER, topic0: V4_INITIALIZE };
  const [as0, as1] = await Promise.all([
    explorerLogs({ ...base, topic2: padTopic(token), topic0_2_opr: 'and' }),
    explorerLogs({ ...base, topic3: padTopic(token), topic0_3_opr: 'and' }),
  ]);
  const seen = new Set<string>();
  const out: V4PoolRef[] = [];
  for (const l of [...as0, ...as1]) {
    const p = mapInitialize(l);
    if (p && !seen.has(p.poolId) && (p.currency0 === token || p.currency1 === token)) {
      seen.add(p.poolId);
      out.push(p);
    }
  }
  return out;
}

/** One v4 pool's key from its Initialize event (topic1 = pool id). */
async function v4PoolById(poolId: Hex): Promise<V4PoolRef | null> {
  const rows = await explorerLogs({ module: 'logs', action: 'getLogs', fromBlock: 0, toBlock: 'latest', address: POOL_MANAGER, topic0: V4_INITIALIZE, topic1: poolId, topic0_1_opr: 'and' });
  for (const r of rows) {
    const ref = mapInitialize(r);
    if (ref && ref.poolId === poolId) return ref;
  }
  return null;
}

/** Pure: the distinct positions (ticks and salt) a sender opened in a pool, from ModifyLiquidity logs. */
export function positionsFromLogs(logs: Array<Record<string, unknown>>): Array<{ tickLower: number; tickUpper: number; salt: Hex }> {
  const seen = new Map<string, { tickLower: number; tickUpper: number; salt: Hex }>();
  for (const l of logs) {
    const data = typeof l.data === 'string' ? l.data : '';
    if (data.length < 2 + 64 * 4) continue;
    const tickLower = Number(signed(word(data, 0)));
    const tickUpper = Number(signed(word(data, 1)));
    const salt = ('0x' + data.slice(2 + 64 * 3, 2 + 64 * 4)).toLowerCase() as Hex;
    if (!Number.isInteger(tickLower) || !Number.isInteger(tickUpper) || tickLower >= tickUpper) continue;
    seen.set(`${tickLower}:${tickUpper}:${salt}`, { tickLower, tickUpper, salt });
  }
  return [...seen.values()];
}

interface V4Rule {
  name: string;
  owner: string | 'all';
}

async function v4Rule(hook: string): Promise<V4Rule | null> {
  for (const c of V4_CUSTODIANS) if (c.hooks.includes(hook)) return { name: c.name, owner: c.owner === 'hook' ? hook : c.owner };
  let montraHooks: Set<string>;
  try {
    montraHooks = await knownHooks();
  } catch {
    montraHooks = new Set([MONTRA.LaunchHook.toLowerCase()]);
  }
  if (montraHooks.has(hook)) return { name: MONTRA_CUSTODIAN, owner: hook };
  return null;
}

/** A pool part that failed or was not checked. */
const emptyPool = (pool: string, kind: PoolLock['kind'], extra: Partial<PoolLock>): PoolLock => ({
  pool,
  kind,
  dex: null,
  hook: null,
  lockedBy: null,
  liquidityUsd: null,
  lockedPct: null,
  burnedPct: null,
  lockedOrBurnedPct: null,
  permanent: null,
  unlockAt: null,
  positions: [],
  note: null,
  ...extra,
});

async function readV4Pool(ref: V4PoolRef): Promise<PoolLock> {
  const base = emptyPool(ref.poolId, 'v4', { hook: ref.hook });
  const unverified = UNVERIFIED_V4_HOOKS[ref.hook];
  if (unverified) return { ...base, note: `not counted: ${unverified}` };
  const rule = await v4Rule(ref.hook);
  const state = v4StateSlot(ref.poolId);
  const [slot0, liqWord] = await extsload([state, plusSlot(state, 3n)]);
  const active = liqWord! & U128;
  const tick = tickFromSlot0(slot0!);
  if (active === 0n) return { ...base, lockedBy: rule ? rule.name : null, note: 'no liquidity in range at the current price' };
  if (!rule) return { ...base, lockedPct: 0, lockedOrBurnedPct: 0, note: 'no verified lock for this pool (its hook is not a known launchpad custodian)' };
  if (rule.owner === 'all') return { ...base, lockedBy: rule.name, lockedPct: 100, lockedOrBurnedPct: 100, permanent: true };
  const logs = await explorerLogs({
    module: 'logs',
    action: 'getLogs',
    fromBlock: 0,
    toBlock: 'latest',
    address: POOL_MANAGER,
    topic0: V4_MODIFY_LIQUIDITY,
    topic1: ref.poolId,
    topic2: padTopic(rule.owner),
    topic0_1_opr: 'and',
    topic1_2_opr: 'and',
    topic0_2_opr: 'and',
  });
  const found = positionsFromLogs(logs);
  const words = await extsload(found.map((p) => v4PositionSlot(ref.poolId, rule.owner as Address, p.tickLower, p.tickUpper, p.salt)));
  const positions: LockPosition[] = found.map((p, i) => ({
    custodian: rule.owner,
    tokenId: null,
    tickLower: p.tickLower,
    tickUpper: p.tickUpper,
    liquidity: (words[i]! & U128).toString(),
    inRange: p.tickLower <= tick && tick < p.tickUpper,
  }));
  const locked = positions.filter((p) => p.inRange).reduce((s, p) => s + BigInt(p.liquidity), 0n);
  const share = Math.min(100, pct(locked, active) ?? 0);
  const held = positions.some((p) => p.liquidity !== '0');
  return { ...base, lockedBy: rule.name, lockedPct: share, lockedOrBurnedPct: share, permanent: held ? true : null, positions: positions.filter((p) => p.liquidity !== '0') };
}

interface BoxaPosition {
  locker: string;
  tokenId: bigint;
  pool: string;
}

/** Pure: a BoxaLocker PositionRegistered log, or null. */
export function mapBoxaRegistered(locker: string, log: Record<string, unknown>): BoxaPosition | null {
  const topics = log.topics as Array<string | null> | undefined;
  if (!Array.isArray(topics) || topics[0]?.toLowerCase() !== BOXA_POSITION_REGISTERED || !/^0x[0-9a-fA-F]{64}$/.test(topics[1] ?? '')) return null;
  const pool = topicAddr(topics[3]);
  return pool ? { locker, tokenId: BigInt(topics[1]!), pool } : null;
}

async function boxaPositions(token: string): Promise<BoxaPosition[]> {
  const lists = await Promise.all(
    V3_NFT_LOCKERS.map((l) =>
      explorerLogs({ module: 'logs', action: 'getLogs', fromBlock: 0, toBlock: 'latest', address: l.address, topic0: BOXA_POSITION_REGISTERED, topic2: padTopic(token), topic0_2_opr: 'and' }).then((rows) =>
        rows.map((r) => mapBoxaRegistered(l.address, r)).filter((x): x is BoxaPosition => x !== null),
      ),
    ),
  );
  return lists.flat();
}

/** A v2 pair or a v3 pool by address: burned LP (v2) or BoxaLocker positions (v3). */
async function readOtherPool(pool: string, boxa: BoxaPosition[]): Promise<PoolLock> {
  const address = pool as Address;
  const res = await publicClient.multicall({
    contracts: [
      { address, abi: V2_PAIR, functionName: 'getReserves' },
      { address, abi: V2_PAIR, functionName: 'totalSupply' },
      { address, abi: V2_PAIR, functionName: 'balanceOf', args: [DEAD as Address] },
      { address, abi: V2_PAIR, functionName: 'balanceOf', args: [ZERO as Address] },
      { address, abi: V3_POOL, functionName: 'slot0' },
      { address, abi: V3_POOL, functionName: 'liquidity' },
    ],
    multicallAddress: MULTICALL3,
    allowFailure: true,
  });
  const ok = (i: number) => res[i]?.status === 'success';
  if (ok(0) && ok(1) && ok(2)) {
    const supply = res[1]!.result as bigint;
    const burned = (res[2]!.result as bigint) + (ok(3) ? (res[3]!.result as bigint) : 0n);
    const b = pct(burned, supply);
    return emptyPool(pool, 'v2', {
      burnedPct: b,
      lockedPct: 0,
      lockedOrBurnedPct: b,
      lockedBy: b !== null && b > 0 ? 'LP burned (0xdEaD / 0x0)' : null,
      permanent: b !== null && b > 0 ? true : null,
      note: b === null ? 'LP supply is 0' : 'no v2 LP locker exists on Elysium; only burned LP counts',
    });
  }
  if (!(ok(4) && ok(5))) return emptyPool(pool, 'v3', { note: 'neither a v2 pair nor a v3 pool answered' });
  const tick = Number((res[4]!.result as readonly unknown[])[1]);
  const active = res[5]!.result as bigint;
  const mine = boxa.filter((b) => b.pool === pool);
  if (!mine.length) return emptyPool(pool, 'v3', { note: 'v3 positions are only checked in BoxaLocker; other v3 custodians (Kleos classic, ElysPump v1) are not verified' });
  const npms = await publicClient.multicall({
    contracts: V3_NFT_LOCKERS.map((l) => ({ address: l.address as Address, abi: NFT_LOCKER_ABI, functionName: 'positionManager' as const })),
    multicallAddress: MULTICALL3,
    allowFailure: true,
  });
  const npmOf = new Map<string, Address>();
  V3_NFT_LOCKERS.forEach((l, i) => {
    const r = npms[i];
    if (r && r.status === 'success') npmOf.set(l.address, r.result as Address);
  });
  const reads = await publicClient.multicall({
    contracts: mine.map((m) => ({ address: (npmOf.get(m.locker) ?? ZERO) as Address, abi: NPM_ABI, functionName: 'positions' as const, args: [m.tokenId] as const })),
    multicallAddress: MULTICALL3,
    allowFailure: true,
  });
  const positions: LockPosition[] = [];
  mine.forEach((m, i) => {
    const r = reads[i];
    if (!r || r.status !== 'success') return;
    const p = r.result as readonly [bigint, string, string, string, number, number, number, bigint, ...unknown[]];
    positions.push({ custodian: m.locker, tokenId: m.tokenId.toString(), tickLower: p[5], tickUpper: p[6], liquidity: p[7].toString(), inRange: p[5] <= tick && tick < p[6] });
  });
  if (positions.length !== mine.length) return emptyPool(pool, 'v3', { lockedBy: 'BoxaLocker', positions, note: 'a BoxaLocker position could not be read' });
  const locked = positions.filter((p) => p.inRange).reduce((s, p) => s + BigInt(p.liquidity), 0n);
  if (active === 0n) return emptyPool(pool, 'v3', { lockedBy: 'BoxaLocker', positions, note: 'no liquidity in range at the current price' });
  const share = Math.min(100, pct(locked, active) ?? 0);
  return emptyPool(pool, 'v3', { lockedBy: 'BoxaLocker', lockedPct: share, lockedOrBurnedPct: share, permanent: true, positions });
}

/** Pure: the summary share, weighted by USD liquidity where pools have it. */
export function weightedLockedPct(pools: PoolLock[]): number | null {
  const known = pools.filter((p) => p.lockedOrBurnedPct !== null);
  if (!known.length) return null;
  const weighted = known.filter((p) => p.liquidityUsd !== null && p.liquidityUsd > 0);
  if (!weighted.length) return known[0]!.lockedOrBurnedPct;
  const total = weighted.reduce((s, p) => s + p.liquidityUsd!, 0);
  const v = weighted.reduce((s, p) => s + p.liquidityUsd! * p.lockedOrBurnedPct!, 0) / total;
  return Math.round(v * 10_000) / 10_000;
}

interface LiquidityRead {
  pools: PoolLock[];
  /** Parts that failed. */
  errors: string[];
  /** Plain remarks (a cap was hit), not failures. */
  notes: string[];
}

async function readLiquidity(token: string, market: TokenMarket | null): Promise<LiquidityRead> {
  const errors: string[] = [];
  const usd = new Map<string, { usd: number | null; dex: string | null }>();
  for (const p of market?.pools ?? []) usd.set(p.address.toLowerCase(), { usd: p.liquidityUsd, dex: p.dex });

  const [v4, boxa] = await Promise.all([
    withTimeout(v4Pools(token), PART_TIMEOUT_MS, 'v4 pools').catch((e) => {
      errors.push(`v4 pools: ${plain(e)}`);
      return null;
    }),
    withTimeout(boxaPositions(token), PART_TIMEOUT_MS, 'BoxaLocker').catch((e) => {
      errors.push(`BoxaLocker: ${plain(e)}`);
      return [] as BoxaPosition[];
    }),
  ]);

  // Without the Initialize search, the v4 pools GeckoTerminal lists (id = pool id) are looked up one by one.
  let v4Found = v4;
  if (v4Found === null) {
    const ids = (market?.pools ?? []).map((p) => p.address.toLowerCase()).filter((a) => /^0x[0-9a-f]{64}$/.test(a)).slice(0, MAX_V4_POOLS);
    v4Found = [];
    for (const id of ids) {
      const ref = await withTimeout(v4PoolById(id as Hex), PART_TIMEOUT_MS, 'v4 pool key').catch(() => null);
      if (ref && (ref.currency0 === token || ref.currency1 === token)) v4Found.push(ref);
    }
  }

  // v4: the deepest GeckoTerminal pools first, then in launch order.
  const v4List = v4Found.slice();
  v4List.sort((a, b) => (usd.get(b.poolId)?.usd ?? -1) - (usd.get(a.poolId)?.usd ?? -1));
  const notes: string[] = [];
  if (v4List.length > MAX_V4_POOLS) notes.push(`only the ${MAX_V4_POOLS} deepest of ${v4List.length} v4 pools were read`);

  const others = new Set<string>();
  for (const p of market?.pools ?? []) if (/^0x[0-9a-f]{40}$/.test(p.address.toLowerCase())) others.add(p.address.toLowerCase());
  for (const b of boxa) others.add(b.pool);
  const otherList = [...others].slice(0, MAX_OTHER_POOLS);
  if (others.size > MAX_OTHER_POOLS) notes.push(`only ${MAX_OTHER_POOLS} of ${others.size} v2/v3 pools were read`);

  const jobs: Array<Promise<PoolLock>> = [
    ...v4List.slice(0, MAX_V4_POOLS).map((ref) =>
      withTimeout(readV4Pool(ref), PART_TIMEOUT_MS, 'v4 pool').catch((e) => emptyPool(ref.poolId, 'v4', { hook: ref.hook, note: `read failed: ${plain(e)}` })),
    ),
    ...otherList.map((p) => withTimeout(readOtherPool(p, boxa), PART_TIMEOUT_MS, 'pool').catch((e) => emptyPool(p, 'v3', { note: `read failed: ${plain(e)}` }))),
  ];
  const pools = (await Promise.all(jobs)).map((p) => {
    const m = usd.get(p.pool);
    return m ? { ...p, liquidityUsd: m.usd, dex: m.dex } : p;
  });
  if (v4 === null && pools.length === 0) throw new Error(errors.join('; '));
  return { pools, errors, notes };
}

// ---------------------------------------------------------------------------
// The report, cached

interface CacheEntry {
  report: LockReport;
  until: number;
}

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<LockReport>>();

/** Tests only. */
export function resetLocksCacheForTest(): void {
  cache.clear();
  inflight.clear();
}

export interface ReadLocksOptions {
  /**
   * The token's GeckoTerminal market when the caller already has it (saves the
   * GeckoTerminal calls); null when GeckoTerminal does not list the token.
   * Undefined: read it here (2 GeckoTerminal calls through gtFetch, reserve 8).
   */
  market?: TokenMarket | null;
  /** Set when the caller's GeckoTerminal read failed: it is not read again here. */
  marketError?: string;
}

async function buildReport(token: string, opts: ReadLocksOptions): Promise<LockReport> {
  const at = nowSec();
  let market: TokenMarket | null = null;
  let marketError: string | null = null;
  if (opts.marketError !== undefined) marketError = `GeckoTerminal pools (v2/v3 pools and USD weights left out): ${opts.marketError}`;
  else if (opts.market !== undefined) market = opts.market;
  else {
    try {
      market = await withTimeout(readTokenMarket(token), PART_TIMEOUT_MS, 'GeckoTerminal');
    } catch (e) {
      marketError = `GeckoTerminal pools (v2/v3 pools and USD weights left out): ${plain(e)}`;
    }
  }

  const [burnR, liqR] = await Promise.allSettled([withTimeout(readBurned(token as Address), PART_TIMEOUT_MS, 'burn read'), readLiquidity(token, market)]);

  const burned = burnR.status === 'fulfilled' ? burnR.value : null;
  const liq = liqR.status === 'fulfilled' ? liqR.value : null;
  const liqErrors = [...(marketError ? [marketError] : []), ...(liq ? liq.errors : []), ...(liqR.status === 'rejected' ? [plain(liqR.reason)] : [])];

  const pools = liq ? liq.pools : null;
  const lockedPools = (pools ?? []).filter((p) => p.lockedOrBurnedPct !== null && p.lockedOrBurnedPct > 0);
  const unlocks = (pools ?? []).map((p) => p.unlockAt).filter((u): u is number => u !== null);
  const tokenLockers = TOKEN_LOCKERS.map((l) => l.address);

  return {
    token,
    chainId: config.chainId,
    readAt: at,
    burned,
    tokenLocks: { lockers: tokenLockers, locks: null, lockedSupplyPct: null },
    liquidity: pools ? { pools, notes: liq ? liq.notes : [] } : null,
    summary: {
      // Without GeckoTerminal the v2/v3 pools and the USD weights are missing: the share would be a guess.
      lockedLiquidityPct: pools && !marketError ? weightedLockedPct(pools) : null,
      lockedLiquidityForever: lockedPools.length ? lockedPools.every((p) => p.permanent === true) : null,
      earliestUnlockAt: unlocks.length ? Math.min(...unlocks) : null,
      burnedPct: burned ? burned.burnedPct : null,
      lockedSupplyPct: null,
    },
    sources: {
      burned: {
        source: 'Elysium RPC: totalSupply and balanceOf(0x...dEaD), balanceOf(0x0) in one multicall',
        readAt: at,
        error: burnR.status === 'rejected' ? plain(burnR.reason) : null,
      },
      tokenLocks: {
        source: 'verified token lockers on Elysium',
        readAt: null,
        error: 'no token locker is verified on Elysium yet (UNCX, Team Finance and PinkLock are not deployed there); unknown, not 0',
      },
      liquidity: {
        source: `Uniswap v4 PoolManager storage and events (${EXPLORER_SRC}), v2/v3 pools on chain, BoxaLocker; pools and USD weights from GeckoTerminal`,
        readAt: at,
        error: liqErrors.join('; ') || null,
      },
    },
  };
}

/** A report where every part is unknown (only for an unexpected error while building one). */
function failedReport(token: string, error: string): LockReport {
  const note = (source: string): PartNote => ({ source, readAt: null, error });
  return {
    token,
    chainId: config.chainId,
    readAt: nowSec(),
    burned: null,
    tokenLocks: null,
    liquidity: null,
    summary: { lockedLiquidityPct: null, lockedLiquidityForever: null, earliestUnlockAt: null, burnedPct: null, lockedSupplyPct: null },
    sources: { burned: note('Elysium RPC'), tokenLocks: note('verified token lockers on Elysium'), liquidity: note('Elysium pools') },
  };
}

/**
 * The lock and burn report of one Elysium token. Never throws for a source
 * problem: a failed part is null and its `sources` note says why. Throws only for
 * an address that is not 0x + 40 hex.
 */
export async function readLocks(rawToken: string, opts: ReadLocksOptions = {}): Promise<LockReport> {
  const token = rawToken.toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(token)) throw new Error('not a token address');
  const hit = cache.get(token);
  if (hit && hit.until > Date.now()) return hit.report;
  let p = inflight.get(token);
  if (!p) {
    p = (async () => {
      try {
        const report = await buildReport(token, opts).catch((e): LockReport => failedReport(token, plain(e)));
        const partial = report.burned === null || report.liquidity === null || report.sources.liquidity.error !== null;
        cache.delete(token);
        cache.set(token, { report, until: Date.now() + (partial ? TTL_PARTIAL_MS : TTL_MS) });
        while (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value!);
        return report;
      } finally {
        inflight.delete(token);
      }
    })();
    inflight.set(token, p);
  }
  return p;
}
