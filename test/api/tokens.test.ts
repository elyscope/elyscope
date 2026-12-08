/**
 * /api/v1/elysium/tokens/{address}: any ERC-20 on Elysium, on demand. The chain
 * client is mocked and fetch answers from a table: no network.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const chain = vi.hoisted(() => ({
  getCode: vi.fn(async (): Promise<string | undefined> => '0x6080'),
  readContract: vi.fn(async (a: { functionName: string }) => {
    const v: Record<string, unknown> = { totalSupply: 1_000n * 10n ** 18n, decimals: 18, name: 'Test Token', symbol: 'TEST' };
    if (!(a.functionName in v)) throw new Error('revert');
    return v[a.functionName];
  }),
}));

vi.mock('../../src/chain.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/chain.js')>();
  return { ...actual, publicClient: chain };
});

import { useTestDb } from '../../src/db.js';
import { sharePct } from '../../src/api/sources/explorer-holders.js';
import { gtFetch } from '../../src/api/sources/gt-gate.js';
import { mapPoolTrade, mapTokenMarket } from '../../src/api/sources/gt-token.js';
import { NEW_LOOKUPS_PER_MIN, resetTokenCacheForTest, tokenJson, tokenTradesJson } from '../../src/api/tokens.js';
import { apiV1Request, ENDPOINTS } from '../../src/api/v1.js';

const TOKEN = '0x' + 'ab'.repeat(20);
const OTHER = '0x' + 'cd'.repeat(20);
const POOL = '0x' + '12'.repeat(20);
const TX = '0x' + 'ef'.repeat(32);

const GT_TOKEN = {
  data: {
    attributes: { address: TOKEN, price_usd: '0.5', fdv_usd: '500', market_cap_usd: null, total_reserve_in_usd: '1200.5', volume_usd: { h24: '300' }, coingecko_coin_id: null },
  },
  included: [
    {
      type: 'pool',
      attributes: { address: POOL, name: 'TEST / WHYPE', reserve_in_usd: '1200.5', volume_usd: { h24: '300' }, price_change_percentage: { h24: '-4.5' } },
      relationships: { dex: { data: { id: 'uniswap-v4-elysium' } }, base_token: { data: { id: `elysium_${TOKEN}` } }, quote_token: { data: { id: `elysium_${OTHER}` } } },
    },
  ],
};

const GT_TRADES = {
  data: [
    { attributes: { tx_hash: TX, block_number: 7, block_timestamp: '2026-12-08T12:00:00Z', tx_from_address: OTHER, from_token_address: OTHER, to_token_address: TOKEN, from_token_amount: '1.5', to_token_amount: '100', volume_in_usd: '90' } },
    { attributes: { tx_hash: TX, from_token_address: OTHER, to_token_address: POOL, from_token_amount: '1', to_token_amount: '1' } },
  ],
};

type Route = (url: string) => unknown;
let routes: Array<[RegExp, Route]> = [];
const fetchMock = vi.fn(async (input: string | URL) => {
  const url = String(input);
  for (const [re, fn] of routes) {
    if (re.test(url)) {
      const out = await fn(url);
      if (out instanceof Response) return out;
      return new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  }
  return new Response('{"error":"unknown"}', { status: 404 });
});
vi.stubGlobal('fetch', fetchMock);

function happyRoutes(): Array<[RegExp, Route]> {
  return [
    [/geckoterminal\.com.*\/tokens\/0x[0-9a-f]{40}\?include=top_pools/, () => GT_TOKEN],
    [/geckoterminal\.com.*\/tokens\/0x[0-9a-f]{40}\/pools/, () => new Response('{}', { status: 500 })],
    [/geckoterminal\.com.*\/pools\/0x[0-9a-f]+\/trades/, () => GT_TRADES],
    [/action=tokenholdercount/, () => ({ status: '1', message: 'OK', result: '42' })],
    [
      /action=topholders/,
      () => ({
        status: '1',
        message: 'OK',
        result: [
          { TokenHolderAddress: POOL, TokenHolderAddressType: 'C', TokenHolderQuantity: '250.5' },
          { TokenHolderAddress: OTHER.toUpperCase().replace('0X', '0x'), TokenHolderAddressType: 'E', TokenHolderQuantity: '100' },
          { TokenHolderAddress: 'javascript:alert(1)', TokenHolderQuantity: '1' },
        ],
      }),
    ],
    [/montramarkets\.xyz/, () => new Response('{"error":"unknown token"}', { status: 404 })],
  ];
}

// Each test starts a minute later, so the process-wide GeckoTerminal budget (20 a minute) is fresh.
const realNow = Date.now.bind(Date);
let offset = 0;

beforeAll(() => {
  useTestDb();
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

beforeEach(() => {
  offset += 61_000;
  resetTokenCacheForTest();
  routes = happyRoutes();
  fetchMock.mockClear();
  chain.getCode.mockClear();
});


describe('pure mappers', () => {
  it('share of supply from a token-unit balance', () => {
    expect(sharePct('250', 18, 1_000n * 10n ** 18n)).toBe(25);
    expect(sharePct('1', 18, null)).toBeNull();
    expect(sharePct('1', 18, 0n)).toBeNull();
    expect(sharePct('not a number', 18, 10n)).toBeNull();
  });
  it('a GeckoTerminal trade is seen from the token: receiving it is a buy', () => {
    expect(mapPoolTrade(TOKEN, GT_TRADES.data[0])).toMatchObject({ side: 'buy', tokenAmount: '100', quoteAmount: '1.5', quoteToken: OTHER, usd: 90, wallet: OTHER, time: Date.parse('2026-12-08T12:00:00Z') / 1000 });
    expect(mapPoolTrade(TOKEN, GT_TRADES.data[1])).toBeNull();
    expect(mapPoolTrade(TOKEN, { attributes: { tx_hash: 'nope' } })).toBeNull();
  });
  it('a market answer for another token is refused; the 24h change comes from a pool where it is the base', () => {
    expect(mapTokenMarket(OTHER, GT_TOKEN)).toBeNull();
    const m = mapTokenMarket(TOKEN, GT_TOKEN)!;
    expect(m).toMatchObject({ priceUsd: 0.5, marketCapUsd: null, fdvUsd: 500, volume24hUsd: 300, liquidityUsd: 1200.5, priceChange24hPct: -4.5 });
    expect(m.pools[0]).toMatchObject({ address: POOL, dex: 'uniswap-v4-elysium', baseToken: TOKEN, quoteToken: OTHER });
  });
});

describe('GET /api/v1/elysium/tokens/{address}', () => {
  it('is listed in the index and routed; a bad address never reaches a reader', async () => {
    const paths = ENDPOINTS.map((e) => e.path);
    expect(paths).toContain('/api/v1/elysium/tokens/{address}');
    expect(paths).toContain('/api/v1/elysium/tokens/{address}/trades');
    expect(apiV1Request(`/api/v1/elysium/tokens/${TOKEN.toUpperCase().replace('0X', '0x')}`, new URLSearchParams()).key).toBe(`/api/v1/elysium/tokens/${TOKEN}`);
    expect(apiV1Request(`/api/v1/elysium/tokens/${TOKEN}/trades/`, new URLSearchParams('limit=500')).key).toBe(`/api/v1/elysium/tokens/${TOKEN}/trades?limit=100`);
    for (const bad of ['0x123', `${TOKEN}00`, 'javascript:alert(1)', `0x${'zz'.repeat(20)}`]) {
      expect(() => apiV1Request(`/api/v1/elysium/tokens/${bad}`, new URLSearchParams()), bad).toThrow(/unknown endpoint/);
    }
    await expect(tokenJson('0x12')).rejects.toMatchObject({ status: 404 });
    expect(chain.getCode).not.toHaveBeenCalled();
  });

  it('puts chain, market and holders together, each with its source', async () => {
    const j = await tokenJson(TOKEN);
    expect(j.token).toEqual({ name: 'Test Token', symbol: 'TEST', decimals: 18, totalSupply: (1_000n * 10n ** 18n).toString(), totalSupplyUnits: '1000' });
    expect(j.market).toMatchObject({ priceUsd: 0.5, marketCapUsd: null, fdvUsd: 500 });
    expect(j.holders!.count).toBe(42);
    expect(j.holders!.top).toEqual([
      { address: POOL, balance: '250.5', sharePct: 25.05, isContract: true },
      { address: OTHER, balance: '100', sharePct: 10, isContract: false },
    ]);
    expect(j.montra).toBeNull();
    expect(j.elyscope).toBeNull();
    expect(j.links.geckoterminal).toContain(TOKEN);
    expect(j.links.montra).toBeNull();
    expect(j.sources.token.error).toBeNull();
    expect(j.sources.market.error).toBeNull();
    expect(j.sources.holders.source).toMatch(/explorer/);
    expect(j.sources.montra.error).toMatch(/not a Montra token/);
  });

  it('404 for an address without code or a contract that is not an ERC-20', async () => {
    chain.getCode.mockResolvedValueOnce('0x');
    await expect(tokenJson(TOKEN)).rejects.toMatchObject({ status: 404, message: expect.stringMatching(/no contract/) });
    resetTokenCacheForTest();
    chain.readContract.mockImplementation(async () => {
      throw new Error('revert');
    });
    try {
      await expect(tokenJson(TOKEN)).rejects.toMatchObject({ status: 404, message: expect.stringMatching(/not an ERC-20/) });
    } finally {
      chain.readContract.mockReset();
      chain.readContract.mockImplementation(async (a: { functionName: string }) => ({ totalSupply: 1_000n * 10n ** 18n, decimals: 18, name: 'Test Token', symbol: 'TEST' })[a.functionName as 'name']);
    }
  });

  it('a source that is down gives null for its part, not an error; the failure is cached only briefly', async () => {
    routes = [[/geckoterminal/, () => new Response('{}', { status: 502 })], ...happyRoutes()];
    const j = await tokenJson(TOKEN);
    expect(j.market).toBeNull();
    expect(j.links.geckoterminal).toBeNull();
    expect(j.sources.market.error).toMatch(/http 502/);
    expect(j.holders!.count).toBe(42);
    // Back up: within 15 s the failure is still served, after that it is read again.
    routes = happyRoutes();
    expect((await tokenJson(TOKEN)).market).toBeNull();
    offset += 16_000;
    expect((await tokenJson(TOKEN)).market).toMatchObject({ priceUsd: 0.5 });
  });

  it('a used-up GeckoTerminal budget answers "busy" for the market and keeps the rest', async () => {
    for (let i = 0; i < 20; i++) await gtFetch('/x').catch(() => null);
    const j = await tokenJson(TOKEN);
    expect(j.market).toBeNull();
    expect(j.sources.market.error).toMatch(/^busy/);
    expect(j.holders!.count).toBe(42);
  });

  it('the chain not answering is not a 404: the token part is null with the reason', async () => {
    chain.getCode.mockRejectedValueOnce(new Error('rpc down'));
    const j = await tokenJson(TOKEN);
    expect(j.token).toBeNull();
    expect(j.sources.token.error).toMatch(/rpc down/);
    expect(j.market).not.toBeNull();
    // Without the supply, shares are unknown, never 0.
    expect(j.holders!.top![0]!.sharePct).toBeNull();
  });

  it('caches per address and shares one read between concurrent lookups', async () => {
    await Promise.all([tokenJson(TOKEN), tokenJson(TOKEN), tokenJson(TOKEN)]);
    expect(chain.getCode).toHaveBeenCalledTimes(1);
    const calls = fetchMock.mock.calls.length;
    await tokenJson(TOKEN);
    expect(fetchMock.mock.calls.length).toBe(calls);
    expect(chain.getCode).toHaveBeenCalledTimes(1);
  });

  it('caps new addresses per minute; cached ones still answer', async () => {
    chain.getCode.mockResolvedValue('0x');
    const addr = (i: number) => '0x' + i.toString(16).padStart(40, '0');
    for (let i = 1; i <= NEW_LOOKUPS_PER_MIN; i++) await expect(tokenJson(addr(i))).rejects.toMatchObject({ status: 404 });
    await expect(tokenJson(addr(NEW_LOOKUPS_PER_MIN + 1))).rejects.toMatchObject({ status: 429 });
    await expect(tokenJson(addr(1))).rejects.toMatchObject({ status: 404 });
    chain.getCode.mockResolvedValue('0x6080');
  });

  it('never hangs: a source that does not answer is cut off after a few seconds', async () => {
    routes = [[/action=top|action=tokenholdercount/, () => new Promise(() => {})], ...happyRoutes()];
    const t0 = Date.now();
    const j = await tokenJson(TOKEN);
    expect(Date.now() - t0).toBeLessThan(7_000);
    expect(j.holders).toBeNull();
    expect(j.sources.holders.error).toMatch(/no answer within/);
    expect(j.market).not.toBeNull();
  }, 15_000);
});

describe('GET /api/v1/elysium/tokens/{address}/trades', () => {
  it("a non-Montra token: its deepest pool's trades from GeckoTerminal", async () => {
    const j = await tokenTradesJson(TOKEN, 50);
    expect(j.pool).toBe(POOL);
    expect(j.count).toBe(1);
    expect(j.trades![0]).toMatchObject({ side: 'buy', tokenAmount: '100', usd: 90, tx: TX, wallet: OTHER });
    expect(j.trades![0]!.txUrl).toContain(TX);
    expect(j.source.error).toBeNull();
  });

  it("a Montra token: Montra's trades, amounts in token units", async () => {
    routes = [
      [/montramarkets\.xyz\/api\/tokens\/0x[0-9a-f]{40}\/trades/, () => ({ trades: [{ id: 9, block: 5, txHash: TX, t: 1_796_000_000_000, sender: OTHER, isBuy: false, quoteAmount: '500000000000000000', tokenAmount: '2000000000000000000' }] })],
      [/montramarkets\.xyz\/api\/tokens\/0x[0-9a-f]{40}$/, () => ({ address: TOKEN, name: 'Test Token', symbol: 'TEST', quote: { address: '0x0000000000000000000000000000000000000000', symbol: 'HYPE', decimals: 18, native: true, usd: 40 } })],
      ...happyRoutes(),
    ];
    const j = await tokenTradesJson(TOKEN, 50);
    expect(j.pool).toBeNull();
    expect(j.trades).toEqual([
      { time: 1_796_000_000, side: 'sell', tokenAmount: '2', quoteToken: '0x0000000000000000000000000000000000000000', quoteSymbol: 'HYPE', quoteAmount: '0.5', usd: 20, wallet: OTHER, tx: TX, txUrl: expect.stringContaining(TX) },
    ]);
    expect(j.source.source).toMatch(/Montra/);
  });

  it('no market: trades null with the reason', async () => {
    routes = [[/geckoterminal/, () => new Response('{}', { status: 404 })], ...happyRoutes()];
    const j = await tokenTradesJson(TOKEN, 10);
    expect(j.trades).toBeNull();
    expect(j.source.error).toMatch(/no pool/);
  });
});
