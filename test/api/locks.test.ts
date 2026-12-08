/**
 * The lock and burn check (src/api/sources/locks.ts) and its routes. The chain
 * client (multicall, readContract) is mocked and fetch answers from a table:
 * no network.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeAbiParameters, toHex, type Hex } from 'viem';

type Call = { address: string; functionName: string; args?: readonly unknown[] };
/** Answers one contract call of a multicall; throwing makes it a failure. */
let answer: (c: Call) => unknown = () => {
  throw new Error('revert');
};

const chain = vi.hoisted(() => ({
  getCode: vi.fn(async (): Promise<string | undefined> => '0x6080'),
  readContract: vi.fn(async (a: { functionName: string }): Promise<unknown> => {
    const v: Record<string, unknown> = { totalSupply: 1_000n * 10n ** 18n, decimals: 18, name: 'Test Token', symbol: 'TEST', hooks: [] };
    if (!(a.functionName in v)) throw new Error('revert');
    return v[a.functionName];
  }),
  multicall: vi.fn(),
}));

vi.mock('../../src/chain.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/chain.js')>();
  return { ...actual, publicClient: chain };
});

import {
  DEAD,
  mapInitialize,
  pct,
  POOL_MANAGER,
  positionsFromLogs,
  readLocks,
  resetLocksCacheForTest,
  tickFromSlot0,
  V4_INITIALIZE,
  v4PositionSlot,
  v4StateSlot,
  weightedLockedPct,
  BOXA_POSITION_REGISTERED,
  type PoolLock,
} from '../../src/api/sources/locks.js';
import { resetTokenCacheForTest, tokenJson } from '../../src/api/tokens.js';
import { apiV1Request, ENDPOINTS } from '../../src/api/v1.js';
import type { TokenMarket } from '../../src/api/sources/gt-token.js';

const TOKEN = '0x' + 'ab'.repeat(20);
const QUOTE = '0x' + '00'.repeat(20);
const ASCEND_HOOK = '0xe0def4221b9840a610d4e7d55812a79a6431a8ec' as const;
const PERPME_HOOK = '0xb67656ce894ac93c0164d8490ad23161a77ee000';
const PERPME_LOCKER = '0xe04eb123f67d1ebdb17b10e3fd99db3556e2f497' as const;
const POOL_A = ('0x' + '0a'.repeat(32)) as Hex;
const POOL_B = ('0x' + '0b'.repeat(32)) as Hex;
const PAIR = '0x' + '22'.repeat(20);
const V3POOL = '0x' + '33'.repeat(20);
const BOXA_LOCKER = '0xdf7f5605007d27a73e0651a520eb4cda8d2e992b';
const NPM = '0x' + '44'.repeat(20);
const E18 = 10n ** 18n;

const topicOf = (a: string) => '0x' + a.slice(2).padStart(64, '0');
const words = (...v: bigint[]) => '0x' + v.map((x) => (x < 0n ? (1n << 256n) + x : x).toString(16).padStart(64, '0')).join('');

/** A PoolManager Initialize log: the token as currency1, against native HYPE. */
function initLog(poolId: Hex, hook: string) {
  return { address: POOL_MANAGER, topics: [V4_INITIALIZE, poolId, topicOf(QUOTE), topicOf(TOKEN)], data: words(10_000n, 200n, BigInt(hook), 1n, 5n) };
}
const modifyLog = (lo: bigint, hi: bigint, delta: bigint) => ({ topics: [], data: words(lo, hi, delta, 0n) });

/** Pool storage words, by slot. */
const slot0Word = (tick: number) => (BigInt(tick < 0 ? tick + 0x1000000 : tick) << 160n) | 12345n;
let storage = new Map<string, bigint>();
function setPool(poolId: Hex, tick: number, liquidity: bigint) {
  const s = v4StateSlot(poolId);
  storage.set(s, slot0Word(tick));
  storage.set(toHex(BigInt(s) + 3n, { size: 32 }), liquidity);
}

type Route = (url: URL) => unknown;
let routes: Array<[(u: URL) => boolean, Route]> = [];
const fetchMock = vi.fn(async (input: string | URL) => {
  const url = new URL(String(input));
  for (const [match, fn] of routes) {
    if (match(url)) {
      const out = await fn(url);
      if (out instanceof Response) return out;
      return new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  }
  return new Response('{"error":"unknown"}', { status: 404 });
});
vi.stubGlobal('fetch', fetchMock);

const q = (u: URL, k: string) => u.searchParams.get(k)?.toLowerCase() ?? null;
const ok = (result: unknown[]) => (result.length ? { status: '1', message: 'OK', result } : { status: '0', message: 'No logs found', result: [] });

/** The happy chain: an Ascend pool (60% held by the hook), a hookless pool, a v2 pair with 25% LP burned. */
function happy() {
  storage = new Map();
  setPool(POOL_A, 5, 1_000n);
  setPool(POOL_B, 5, 500n);
  storage.set(v4PositionSlot(POOL_A, ASCEND_HOOK, -100, 100, ('0x' + '00'.repeat(32)) as Hex), 600n);
  routes = [
    [(u) => q(u, 'topic0') === V4_INITIALIZE && q(u, 'topic3') === topicOf(TOKEN), () => ok([initLog(POOL_A, ASCEND_HOOK), initLog(POOL_B, QUOTE)])],
    [(u) => q(u, 'topic0') === V4_INITIALIZE, () => ok([])],
    [(u) => q(u, 'topic1') === POOL_A && q(u, 'topic2') === topicOf(ASCEND_HOOK), () => ok([modifyLog(-100n, 100n, 600n), modifyLog(-100n, 100n, 0n)])],
    [(u) => q(u, 'topic0') === BOXA_POSITION_REGISTERED, () => ok([])],
  ];
  answer = (c) => {
    const a = c.address.toLowerCase();
    if (a === POOL_MANAGER && c.functionName === 'extsload') return toHex(storage.get(c.args![0] as string) ?? 0n, { size: 32 });
    if (a === TOKEN) {
      if (c.functionName === 'totalSupply') return 1_000n * E18;
      if (c.functionName === 'decimals') return 18;
      if (c.functionName === 'balanceOf') {
        if (String(c.args![0]).toLowerCase() === DEAD) return 100n * E18;
        throw new Error('ERC20: balance query for the zero address');
      }
    }
    if (a === PAIR) {
      if (c.functionName === 'getReserves') return [1n, 1n, 1];
      if (c.functionName === 'totalSupply') return 1_000n;
      if (c.functionName === 'balanceOf') return String(c.args![0]).toLowerCase() === DEAD ? 250n : 0n;
    }
    throw new Error('revert');
  };
}

const MARKET: TokenMarket = {
  priceUsd: 1,
  marketCapUsd: null,
  fdvUsd: null,
  volume24hUsd: null,
  priceChange24hPct: null,
  liquidityUsd: 500,
  coingeckoId: null,
  pools: [
    { address: POOL_A, name: 'A', dex: 'uniswap-v4-elysium', baseToken: TOKEN, quoteToken: QUOTE, liquidityUsd: 300, volume24hUsd: null, baseTokenPriceChange24hPct: null, createdAt: null, url: '' },
    { address: POOL_B, name: 'B', dex: 'uniswap-v4-elysium', baseToken: TOKEN, quoteToken: QUOTE, liquidityUsd: 100, volume24hUsd: null, baseTokenPriceChange24hPct: null, createdAt: null, url: '' },
    { address: PAIR, name: 'C', dex: 'uniswap-v2-elysium', baseToken: TOKEN, quoteToken: QUOTE, liquidityUsd: 100, volume24hUsd: null, baseTokenPriceChange24hPct: null, createdAt: null, url: '' },
  ],
};

const realNow = Date.now.bind(Date);
let offset = 0;

beforeAll(() => {
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  chain.multicall.mockImplementation(async ({ contracts }: { contracts: Call[] }) =>
    contracts.map((c) => {
      try {
        return { status: 'success', result: answer(c) };
      } catch (error) {
        return { status: 'failure', error };
      }
    }),
  );
});

beforeEach(() => {
  offset += 10 * 60_000;
  resetLocksCacheForTest();
  resetTokenCacheForTest();
  happy();
  fetchMock.mockClear();
});

describe('pure helpers', () => {
  it('reads a signed tick out of a v4 slot0 word', () => {
    expect(tickFromSlot0(slot0Word(169_314))).toBe(169_314);
    expect(tickFromSlot0(slot0Word(-887_200))).toBe(-887_200);
    expect(tickFromSlot0(0n)).toBe(0);
  });
  it('percent with 4 decimals, null over 0', () => {
    expect(pct(1n, 3n)).toBe(33.3333);
    expect(pct(5n, 0n)).toBeNull();
  });
  it('maps an Initialize log and refuses anything else', () => {
    expect(mapInitialize(initLog(POOL_A, ASCEND_HOOK))).toEqual({ poolId: POOL_A, currency0: QUOTE, currency1: TOKEN, hook: ASCEND_HOOK });
    expect(mapInitialize({ topics: ['0x' + '11'.repeat(32), POOL_A], data: '0x' })).toBeNull();
    expect(mapInitialize({ topics: [V4_INITIALIZE, 'nope'], data: words(1n, 2n, 3n) })).toBeNull();
  });
  it('distinct positions from ModifyLiquidity logs, negative ticks included; bad ranges dropped', () => {
    const p = positionsFromLogs([modifyLog(-887_200n, 169_800n, 5n), modifyLog(-887_200n, 169_800n, 0n), modifyLog(10n, 10n, 1n), { data: '0x12' }]);
    expect(p).toEqual([{ tickLower: -887_200, tickUpper: 169_800, salt: '0x' + '00'.repeat(32) }]);
  });
  it('the v4 position slot follows StateLibrary (the position key hashed into the pool state + 6)', () => {
    const s = v4PositionSlot(POOL_A, ASCEND_HOOK, -100, 100, ('0x' + '00'.repeat(32)) as Hex);
    expect(s).toMatch(/^0x[0-9a-f]{64}$/);
    expect(s).not.toBe(v4PositionSlot(POOL_A, ASCEND_HOOK, -100, 101, ('0x' + '00'.repeat(32)) as Hex));
    expect(v4StateSlot(POOL_A)).not.toBe(v4StateSlot(POOL_B));
    // The pools mapping sits at slot 6 of the PoolManager.
    expect(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [POOL_A, 6n])).toHaveLength(2 + 128);
  });
  it('weights the pools by USD liquidity; no USD at all takes the first pool; nothing known is null', () => {
    const p = (lockedOrBurnedPct: number | null, liquidityUsd: number | null) => ({ lockedOrBurnedPct, liquidityUsd }) as PoolLock;
    expect(weightedLockedPct([p(100, 300), p(0, 100)])).toBe(75);
    expect(weightedLockedPct([p(80, null), p(0, null)])).toBe(80);
    expect(weightedLockedPct([p(null, 300)])).toBeNull();
    expect(weightedLockedPct([])).toBeNull();
  });
});

describe('readLocks', () => {
  it('burn, v4 launch custody, a pool with no lock and burned v2 LP, each with its source', async () => {
    const r = await readLocks(TOKEN.toUpperCase().replace('0X', '0x'), { market: MARKET });
    expect(r.token).toBe(TOKEN);
    expect(r.burned).toMatchObject({ totalSupply: (1_000n * E18).toString(), deadBalance: (100n * E18).toString(), zeroBalance: '0', burnedUnits: '100', burnedPct: 10 });
    const byPool = new Map(r.liquidity!.pools.map((p) => [p.pool, p]));
    expect(byPool.get(POOL_A)).toMatchObject({ kind: 'v4', hook: ASCEND_HOOK, lockedPct: 60, lockedOrBurnedPct: 60, permanent: true, liquidityUsd: 300 });
    expect(byPool.get(POOL_A)!.lockedBy).toMatch(/Ascend/);
    expect(byPool.get(POOL_A)!.positions).toEqual([{ custodian: ASCEND_HOOK, tokenId: null, tickLower: -100, tickUpper: 100, liquidity: '600', inRange: true }]);
    expect(byPool.get(POOL_B)).toMatchObject({ kind: 'v4', lockedPct: 0, lockedBy: null, permanent: null });
    expect(byPool.get(PAIR)).toMatchObject({ kind: 'v2', burnedPct: 25, lockedPct: 0, lockedOrBurnedPct: 25, permanent: true });
    // (300 * 60 + 100 * 0 + 100 * 25) / 500
    expect(r.summary).toEqual({ lockedLiquidityPct: 41, lockedLiquidityForever: true, earliestUnlockAt: null, burnedPct: 10, lockedSupplyPct: null });
    expect(r.tokenLocks).toEqual({ lockers: [], locks: null, lockedSupplyPct: null });
    expect(r.sources.tokenLocks.error).toMatch(/no token locker is verified/);
    expect(r.sources.burned.error).toBeNull();
    expect(r.sources.liquidity.error).toBeNull();
    // No GeckoTerminal call: the market was handed in.
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('geckoterminal'))).toBe(false);
  });

  it('a custodian that holds nothing in range counts 0; no liquidity in range is unknown', async () => {
    setPool(POOL_A, 500, 1_000n);
    setPool(POOL_B, 5, 0n);
    const r = await readLocks(TOKEN, { market: MARKET });
    const byPool = new Map(r.liquidity!.pools.map((p) => [p.pool, p]));
    expect(byPool.get(POOL_A)).toMatchObject({ lockedPct: 0 });
    expect(byPool.get(POOL_A)!.positions[0]!.inRange).toBe(false);
    expect(byPool.get(POOL_B)).toMatchObject({ lockedPct: null, note: expect.stringMatching(/no liquidity in range/) });
  });

  it('PerpMe pools are read from the PerpMeV4Locker positions; Kleos v5 pools are all locked; unverified hooks are null', async () => {
    const kleos = '0x1fe9c91651d42a74048dcfcfa63175f8a12eeacc';
    const elysPump = '0xbacf71bf02b8cfe171853c5ec4a060ba2ac1e0cc';
    const POOL_C = ('0x' + '0c'.repeat(32)) as Hex;
    setPool(POOL_C, 0, 10n);
    storage.set(v4PositionSlot(POOL_A, PERPME_LOCKER, -100, 100, ('0x' + '00'.repeat(32)) as Hex), 1_000n);
    routes = [
      [(u) => q(u, 'topic0') === V4_INITIALIZE && q(u, 'topic3') === topicOf(TOKEN), () => ok([initLog(POOL_A, PERPME_HOOK), initLog(POOL_B, kleos), initLog(POOL_C, elysPump)])],
      [(u) => q(u, 'topic1') === POOL_A && q(u, 'topic2') === topicOf(PERPME_LOCKER), () => ok([modifyLog(-100n, 100n, 1_000n)])],
      [() => true, () => ok([])],
    ];
    const r = await readLocks(TOKEN, { market: null });
    const byPool = new Map(r.liquidity!.pools.map((p) => [p.pool, p]));
    expect(byPool.get(POOL_A)).toMatchObject({ lockedPct: 100, lockedBy: 'PerpMeV4Locker', permanent: true });
    expect(byPool.get(POOL_B)).toMatchObject({ lockedPct: 100, permanent: true, lockedBy: expect.stringMatching(/Kleos/) });
    expect(byPool.get(POOL_C)).toMatchObject({ lockedPct: null, note: expect.stringMatching(/ElysPump.*not verified/) });
    // Not listed on GeckoTerminal: no USD weights, the first pool read stands.
    expect(r.summary.lockedLiquidityPct).toBe(100);
  });

  it('a BoxaLocker position NFT locks its share of a v3 pool', async () => {
    routes = [
      [(u) => q(u, 'topic0') === BOXA_POSITION_REGISTERED && q(u, 'address') === BOXA_LOCKER, () => ok([{ topics: [BOXA_POSITION_REGISTERED, topicOf('0x' + '07'.padStart(40, '0')), topicOf(TOKEN), topicOf(V3POOL)], data: words(1n, 1n) }])],
      [() => true, () => ok([])],
    ];
    const base = answer;
    answer = (c) => {
      const a = c.address.toLowerCase();
      if (a === V3POOL && c.functionName === 'slot0') return [1n, 50, 0, 0, 0, 0, true];
      if (a === V3POOL && c.functionName === 'liquidity') return 800n;
      if (a === BOXA_LOCKER && c.functionName === 'positionManager') return NPM;
      if (a === NPM && c.functionName === 'positions') {
        expect(c.args![0]).toBe(7n);
        return [0n, QUOTE, TOKEN, QUOTE, 10_000, 0, 100, 200n, 0n, 0n, 0n, 0n];
      }
      return base(c);
    };
    const r = await readLocks(TOKEN, { market: null });
    const pool = r.liquidity!.pools.find((p) => p.pool === V3POOL)!;
    expect(pool).toMatchObject({ kind: 'v3', lockedBy: 'BoxaLocker', lockedPct: 25, permanent: true });
    expect(pool.positions).toEqual([{ custodian: BOXA_LOCKER, tokenId: '7', tickLower: 0, tickUpper: 100, liquidity: '200', inRange: true }]);
  });

  it('never throws: a dead chain and explorer give nulls with notes, cached only briefly', async () => {
    chain.multicall.mockRejectedValueOnce(new Error('HTTP request failed'));
    routes = [[() => true, () => new Response('{}', { status: 502 })]];
    const r = await readLocks(TOKEN, { marketError: 'busy' });
    expect(r.burned).toBeNull();
    expect(r.sources.burned.error).toMatch(/HTTP request failed/);
    expect(r.summary).toEqual({ lockedLiquidityPct: null, lockedLiquidityForever: null, earliestUnlockAt: null, burnedPct: null, lockedSupplyPct: null });
    expect(r.sources.liquidity.error).toMatch(/GeckoTerminal pools.*busy/);
    // Served from the cache for 30 s, then read again.
    happy();
    expect((await readLocks(TOKEN, { market: MARKET })).burned).toBeNull();
    offset += 31_000;
    expect((await readLocks(TOKEN, { market: MARKET })).burned).not.toBeNull();
  });

  it('a GeckoTerminal failure leaves the summary share unknown (v2/v3 pools and weights missing)', async () => {
    const r = await readLocks(TOKEN, { marketError: 'http 429' });
    expect(r.liquidity!.pools.find((p) => p.pool === POOL_A)!.lockedPct).toBe(60);
    expect(r.summary.lockedLiquidityPct).toBeNull();
    expect(r.summary.burnedPct).toBe(10);
  });

  it('concurrent reads share one; a whole report is cached for 5 minutes', async () => {
    const [a, b] = await Promise.all([readLocks(TOKEN, { market: MARKET }), readLocks(TOKEN, { market: MARKET })]);
    expect(a).toBe(b);
    const calls = fetchMock.mock.calls.length;
    offset += 4 * 60_000;
    expect(await readLocks(TOKEN, { market: MARKET })).toBe(a);
    expect(fetchMock.mock.calls.length).toBe(calls);
    offset += 2 * 60_000;
    expect(await readLocks(TOKEN, { market: MARKET })).not.toBe(a);
  });

  it('refuses a bad address', async () => {
    await expect(readLocks('0x12')).rejects.toThrow(/not a token address/);
  });
});

describe('routes', () => {
  it('GET /api/v1/elysium/locks/{address} is listed and routed; a bad address never reaches a reader', () => {
    expect(ENDPOINTS.map((e) => e.path)).toContain('/api/v1/elysium/locks/{address}');
    expect(apiV1Request(`/api/v1/elysium/locks/${TOKEN.toUpperCase().replace('0X', '0x')}/`, new URLSearchParams()).key).toBe(`/api/v1/elysium/locks/${TOKEN}`);
    for (const bad of ['0x123', `${TOKEN}00`, 'javascript:alert(1)']) {
      expect(() => apiV1Request(`/api/v1/elysium/locks/${bad}`, new URLSearchParams()), bad).toThrow(/unknown endpoint/);
    }
  });

  it('the locks route answers the report; the token answer carries it as `locks` with its source', async () => {
    routes = [[(u) => u.hostname.includes('geckoterminal'), () => new Response('{}', { status: 404 })], [(u) => u.hostname.includes('montramarkets'), () => new Response('{}', { status: 404 })], ...routes];
    const env = (await apiV1Request(`/api/v1/elysium/locks/${TOKEN}`, new URLSearchParams()).build()) as { data: { summary: unknown; token: string } };
    expect(env.data.token).toBe(TOKEN);
    expect(env.data.summary).toMatchObject({ burnedPct: 10, lockedLiquidityPct: 60 });
    const j = await tokenJson(TOKEN);
    expect(j.locks).toMatchObject({ token: TOKEN, summary: { burnedPct: 10 } });
    expect(j.sources.locks.source).toMatch(/locks/);
  });
});
