import { describe, expect, it } from 'vitest';
import { mapPool } from '../../src/api/sources/geckoterminal.js';
import { apyFromRate } from '../../src/api/sources/lending.js';

describe('GeckoTerminal pool mapping', () => {
  it('maps the fields and keeps unknown numbers null', () => {
    const p = mapPool({
      attributes: { address: '0x97796D80B6A1DB78632F7451196B04F307329EB6', name: 'USDC / WHYPE', base_token_price_usd: '1.005', reserve_in_usd: '888066.99', volume_usd: { h24: '5429341.1' }, pool_created_at: '2026-11-15T10:00:00Z', transactions: { h24: { buys: 6027, sells: 6470 } } },
      relationships: { dex: { data: { id: 'aero-slipstream-elysium' } }, base_token: { data: { id: 'elysium_0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65' } } },
    });
    expect(p).toMatchObject({ address: '0x97796d80b6a1db78632f7451196b04f307329eb6', dex: 'aero-slipstream-elysium', baseToken: '0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65', quoteToken: null, priceUsd: 1.005, liquidityUsd: 888066.99, volume24hUsd: 5429341.1, buys24h: 6027, fdvUsd: null, priceChange24hPct: null });
    expect(p!.createdAt).toBe(Date.parse('2026-11-15T10:00:00Z') / 1000);
  });
  it('refuses a pool without a valid address', () => {
    expect(mapPool({ attributes: { address: 'javascript:alert(1)' } })).toBeNull();
    expect(mapPool(null)).toBeNull();
  });
});

describe('Morpho rates', () => {
  it('turns a per-second WAD rate into a compounded yearly rate', () => {
    expect(apyFromRate(0n)).toBe(0);
    // 161441945 per second (read from Kinlend's rate model) is about 0.51% a year.
    expect(apyFromRate(161441945n)).toBeCloseTo(0.0051, 4);
  });
});
