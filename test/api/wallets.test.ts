/**
 * Wallet lookups (/api/v1/elysium/wallets/...): the chain and fetch are mocked, no network.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const W = '0xc664854974a8c5236ad5af88584384b69ebb8b1a';
const TOK_A = '0x649607c1d577d9c963e978cbcc7734c16b2320e7';
const TOK_B = '0xb13b9c26056705c013781702f87459514d23f86b';
const KHYPE = '0x248888d396a546a69a188f3deb476964e581e9d0';
const USDC = '0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65';
const WHYPE = '0xba876237b0f021a6c6d852d6c26e107997cc5e81';
const MARKET = `0x${'11'.repeat(32)}`;
const HASH = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;

const chain = vi.hoisted(() => ({
  getBalance: vi.fn(async () => 2_000_000_000_000_000_000n),
  readContract: vi.fn(async (_args?: unknown): Promise<unknown> => {
    throw new Error('no chain in tests');
  }),
  multicall: vi.fn(async (_args?: unknown): Promise<unknown[]> => {
    throw new Error('no chain in tests');
  }),
}));

vi.mock('../../src/chain.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/chain.js')>();
  return { ...actual, publicClient: chain };
});

import { setHypeUsdForTest } from '../../src/price.js';
import { mapNormalTx, mapTokenTransfer } from '../../src/api/sources/explorer.js';
import { sharesToAssets } from '../../src/api/sources/lending.js';
import { clearTokenPriceCache } from '../../src/api/sources/prices.js';
import { setKhypeRateForTest } from '../../src/api/sources/staking.js';
import { apiV1Request, ApiError } from '../../src/api/v1.js';
import { LOOKUPS_PER_MIN, resetWalletLookupsForTest, walletJson, walletTxJson } from '../../src/api/wallets.js';

type Handler = (url: URL) => unknown;
let routes: Array<[RegExp, Handler]> = [];
const fetchMock = vi.fn(async (input: string | URL) => {
  const url = new URL(String(input));
  for (const [re, h] of routes) {
    if (re.test(url.href)) {
      const body = h(url);
      if (body instanceof Error) throw body;
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  }
  throw new Error(`network is off in tests: ${url.href}`);
});
vi.stubGlobal('fetch', fetchMock);

const explorerBalances = () => ({
  status: '1',
  message: 'OK',
  result: [
    { TokenAddress: TOK_A, TokenDivisor: '18', TokenName: 'Resolve', TokenPriceUSD: '0.5', TokenQuantity: '2000000000000000000', TokenSymbol: 'SOLVE' },
    { TokenAddress: TOK_B, TokenDivisor: '18', TokenName: 'Tzero', TokenPriceUSD: '0', TokenQuantity: '1000000000000000000', TokenSymbol: '$TZER0' },
    { TokenAddress: KHYPE, TokenDivisor: '18', TokenName: 'Kinetiq Staked HYPE', TokenPriceUSD: '61', TokenQuantity: '3000000000000000000', TokenSymbol: 'kHYPE' },
  ],
});

const gtMulti = () => ({
  data: [
    { attributes: { address: KHYPE, price_usd: '41' } },
    { attributes: { address: USDC, price_usd: '1' } },
    { attributes: { address: WHYPE, price_usd: '40' } },
  ],
});

function okRoutes(): void {
  routes = [
    [/action=addresstokenbalance/, explorerBalances],
    [/module=logs/, () => ({ status: '1', message: 'OK', result: [{ topics: ['0xac', MARKET] }] })],
    [/geckoterminal\.com.*tokens\/multi/, gtMulti],
    [/montramarkets\.xyz\/api\/wallets\/.*\/launches/, () => ({ tokens: [], total: 2 })],
    [
      /montramarkets\.xyz\/api\/wallets\/.*\/trades/,
      () => ({
        trades: [
          { txHash: HASH(1), token: TOK_A, isBuy: true, t: 1_796_000_000_000, quoteAmount: '1', tokenAmount: '2' },
          { txHash: HASH(2), token: TOK_A, isBuy: false, t: 1_796_000_100_000, quoteAmount: '1', tokenAmount: '2' },
        ],
      }),
    ],
    [
      /action=txlist/,
      () => ({
        status: '1',
        message: 'OK',
        result: [{ hash: HASH(9), blockNumber: '10', timeStamp: '1796000000', from: W, to: TOK_A, value: '1500000000000000000', gasUsed: '21000', gasPrice: '1000000000', isError: '0', txreceipt_status: '1', methodId: '0xa9059cbb', contractAddress: '' }],
      }),
    ],
    [
      /action=tokentx/,
      () => ({
        status: '1',
        message: 'OK',
        result: [{ hash: HASH(8), blockNumber: '11', timeStamp: '1796000001', from: TOK_B, to: W, value: '2500000000000000000', contractAddress: TOK_B, tokenSymbol: '$TZER0', tokenDecimal: '18' }],
      }),
    ],
  ];
  // Kinlend: one market where the wallet supplied 1,000,000 shares of 2,000,000 (1000 USDC supplied in total) and has 2 WHYPE collateral.
  chain.multicall.mockImplementation(async () => [{ status: 'success', result: [1_000_000n * 10n ** 6n, 0n, 2n * 10n ** 18n] }]);
  chain.readContract.mockImplementation(async (args: unknown) => {
    const a = args as { functionName: string; address: string };
    if (a.functionName === 'market') return [1000n * 10n ** 6n, 2_000_000n * 10n ** 6n, 0n, 0n, 0n, 0n];
    if (a.functionName === 'idToMarketParams') return [USDC, WHYPE, '0x0000000000000000000000000000000000000001', '0x0000000000000000000000000000000000000002', 77n * 10n ** 16n];
    if (a.functionName === 'symbol') return a.address.toLowerCase() === USDC ? 'USDC' : 'WHYPE';
    if (a.functionName === 'decimals') return a.address.toLowerCase() === USDC ? 6 : 18;
    throw new Error('unexpected read');
  });
}

beforeEach(() => {
  resetWalletLookupsForTest();
  clearTokenPriceCache();
  setHypeUsdForTest({ usd: 40, source: 'test', at: Date.now() });
  setKhypeRateForTest(1.03);
  chain.getBalance.mockImplementation(async () => 2_000_000_000_000_000_000n);
  fetchMock.mockClear();
  okRoutes();
});

afterAll(() => {
  setHypeUsdForTest(undefined);
  setKhypeRateForTest(null);
  vi.unstubAllGlobals();
});

describe('wallet overview', () => {
  it('balances, prices, staking, lending, Montra and a total of the known values', async () => {
    const j = await walletJson(W);
    expect(j.notes).toEqual([]);
    expect(j.hype).toMatchObject({ balance: '2', balanceWei: '2000000000000000000', priceUsd: 40, valueUsd: 80 });
    const byAddr = new Map(j.tokens!.items.map((t) => [t.address, t]));
    // GeckoTerminal first, the explorer's price when GeckoTerminal has none, unknown when neither (0 is not a price).
    expect(byAddr.get(KHYPE)).toMatchObject({ balance: '3', priceUsd: 41, priceSource: 'geckoterminal', valueUsd: 123, stakedHype: true });
    expect(byAddr.get(TOK_A)).toMatchObject({ balance: '2', priceUsd: 0.5, priceSource: 'explorer', valueUsd: 1 });
    expect(byAddr.get(TOK_B)).toMatchObject({ balance: '1', priceUsd: null, priceSource: null, valueUsd: null });
    expect(j.tokens!.unpriced).toBe(1);
    expect(j.staking).toMatchObject({ balance: '3', hypePerToken: 1.03 });
    expect(j.staking!.valueHype).toBeCloseTo(3.09);
    expect(j.staking!.valueUsd).toBeCloseTo(123.6);
    const pos = j.lending!.positions[0]!;
    expect(pos).toMatchObject({ marketId: MARKET, borrowed: '0', collateral: '2', lltvPct: 77 });
    expect(Number(pos.supplied)).toBeCloseTo(500, 2); // the virtual shares take a hair off
    expect(pos.loanToken.symbol).toBe('USDC');
    expect(pos.suppliedUsd).toBeCloseTo(500, 2);
    expect(pos.collateralUsd).toBeCloseTo(80);
    expect(j.montra).toMatchObject({ launches: 2, trades: { count: 2, complete: true, buys: 1, sells: 1, tokens: 1, lastTradeAt: 1_796_000_100 } });
    expect(JSON.stringify(j.montra)).not.toMatch(/pnl/i);
    // 80 HYPE + 123 kHYPE + 1 SOLVE + 500 supplied + 80 collateral; $TZER0 has no price.
    expect(j.portfolio.totalUsd).toBeCloseTo(784, 2);
    expect(j.portfolio.unpricedItems).toBe(1);
    // One GeckoTerminal call for all the tokens.
    expect(fetchMock.mock.calls.filter((c) => String(c[0]).includes('tokens/multi')).length).toBe(1);
  });

  it('a failed part is null with a note, the rest still answers, and it is not cached for long', async () => {
    routes = routes.filter(([re]) => !/addresstokenbalance|tokentx|montramarkets/.test(re.source));
    routes.unshift([/addresstokenbalance|tokentx|montramarkets/, () => new Error('down')]);
    chain.getBalance.mockImplementation(async () => {
      throw new Error('rpc down');
    });
    routes.unshift([/action=balance&/, () => ({ status: '1', message: 'OK', result: '5000000000000000000' })]);
    const j = await walletJson(W);
    expect(j.hype?.balance).toBe('5'); // the explorer when the RPC fails
    expect(j.tokens).toBeNull();
    expect(j.staking).toBeNull();
    expect(j.montra).toBeNull();
    expect(j.lending).not.toBeNull();
    expect(j.notes.some((n) => n.startsWith('token balances'))).toBe(true);
    expect(j.notes.some((n) => n.startsWith('montra'))).toBe(true);
    // Short cache for a partial answer: after 11 seconds it is read again.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 11_000);
      okRoutes();
      chain.getBalance.mockImplementation(async () => 2_000_000_000_000_000_000n);
      const again = await walletJson(W);
      expect(again.tokens).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back to balanceOf over the tokens the wallet moved when the explorer list fails', async () => {
    routes.unshift([/addresstokenbalance/, () => new Error('down')]);
    chain.multicall.mockImplementation(async (args: unknown) => {
      const a = args as { contracts: Array<{ functionName: string }> };
      if (a.contracts[0]!.functionName === 'balanceOf') return [{ status: 'success', result: 7n * 10n ** 18n }];
      return [{ status: 'success', result: [0n, 0n, 0n] }];
    });
    const j = await walletJson(W);
    expect(j.tokens!.source).toMatch(/balanceOf/);
    expect(j.tokens!.items.map((t) => [t.address, t.balance])).toEqual([[TOK_B, '7']]);
    expect(j.lending!.positions).toEqual([]);
  });

  it('cached per address, concurrent lookups share one read, and the per-minute cap holds', async () => {
    const [a, b] = await Promise.all([walletJson(W), walletJson(W.toUpperCase().replace('0X', '0x'))]);
    expect(a).toBe(b);
    const n = fetchMock.mock.calls.length;
    expect(await walletJson(W)).toBe(a);
    expect(fetchMock.mock.calls.length).toBe(n);

    resetWalletLookupsForTest();
    routes = [[/./, () => new Error('down')]];
    chain.multicall.mockImplementation(async () => {
      throw new Error('down');
    });
    await Promise.all(Array.from({ length: LOOKUPS_PER_MIN }, (_, i) => walletJson(`0x${(i + 1).toString(16).padStart(40, '0')}`)));
    await expect(walletJson(`0x${'ab'.repeat(20)}`)).rejects.toThrow(/too many/);
    // Through the router: 429.
    const req = apiV1Request(`/api/v1/elysium/wallets/0x${'cd'.repeat(20)}`, new URLSearchParams());
    await expect(Promise.resolve().then(req.build)).rejects.toMatchObject({ status: 429 });
  });

  it('the router checks the address first', () => {
    for (const bad of ['0x123', `0x${'zz'.repeat(20)}`, `${'ab'.repeat(20)}`, `0x${'ab'.repeat(21)}`]) {
      let err: unknown = null;
      try {
        apiV1Request(`/api/v1/elysium/wallets/${bad}`, new URLSearchParams());
      } catch (e) {
        err = e;
      }
      expect(err, bad).toBeInstanceOf(ApiError);
      expect((err as ApiError).status).toBe(400);
    }
    expect(apiV1Request(`/api/v1/elysium/wallets/${W.toUpperCase().replace('0X', '0x')}/`, new URLSearchParams()).key).toBe(`/api/v1/elysium/wallets/${W}`);
    expect(apiV1Request(`/api/v1/elysium/wallets/${W}/transactions`, new URLSearchParams('limit=999&page=-1')).key).toBe(`/api/v1/elysium/wallets/${W}/transactions?limit=100&page=1`);
  });
});

describe('wallet transactions', () => {
  it('plain fields with direction, amounts as decimal strings', async () => {
    const j = await walletTxJson(W, 1, 25);
    expect(j.notes).toEqual([]);
    expect(j.transactions![0]).toMatchObject({ hash: HASH(9), from: W, to: TOK_A, value: '1.5', direction: 'out', status: 'ok', method: '0xa9059cbb', feeHype: '0.000021', time: 1_796_000_000 });
    expect(j.tokenTransfers![0]).toMatchObject({ hash: HASH(8), direction: 'in', amount: '2.5', token: { address: TOK_B, symbol: '$TZER0', decimals: 18 } });
    const url = String(fetchMock.mock.calls.find((c) => String(c[0]).includes('action=txlist'))![0]);
    expect(url).toMatch(/page=1&offset=25&sort=desc/);
  });

  it('an empty history is an empty list; a failed source is null with a note', async () => {
    routes.unshift([/action=txlist/, () => ({ status: '0', message: 'No transactions found', result: [] })]);
    routes.unshift([/action=tokentx/, () => ({ status: '0', message: 'NOTOK', result: 'Error! Something' })]);
    const j = await walletTxJson(W, 2, 10);
    expect(j.transactions).toEqual([]);
    expect(j.tokenTransfers).toBeNull();
    expect(j.notes[0]).toMatch(/^token transfers/);
  });

  it('mappers keep unknown as null and spot self transfers', () => {
    expect(mapTokenTransfer(W, { hash: HASH(1), contractAddress: TOK_A, from: W, to: W, value: '5', tokenDecimal: '' })).toMatchObject({ direction: 'self', amount: null, amountRaw: '5' });
    expect(mapTokenTransfer(W, { hash: 'nope', contractAddress: TOK_A })).toBeNull();
    expect(mapNormalTx(W, { hash: HASH(1), from: TOK_A, to: W, value: 'x' })).toMatchObject({ direction: 'in', value: null, status: null, feeHype: null });
  });
});

describe('Morpho share math', () => {
  it('rounds supply down and borrow up, with the virtual shares', () => {
    expect(sharesToAssets(10n ** 12n, 10n ** 9n, 2n * 10n ** 12n, false)).toBe(499_999_750n);
    expect(sharesToAssets(10n ** 12n, 10n ** 9n, 2n * 10n ** 12n, true)).toBe(499_999_751n);
    expect(sharesToAssets(1n, 1000n, 2_000_000n, true)).toBe(1n);
    expect(sharesToAssets(0n, 1000n, 2_000_000n, true)).toBe(0n);
  });
});
