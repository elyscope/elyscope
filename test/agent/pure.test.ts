/** Pure functions of the agent: the builder gate, sizing, the reason keys. No I/O. */
import { formatEther, parseEther } from 'viem';
import { describe, expect, it } from 'vitest';
import { builderGate } from '../../src/agent/gate.js';
import { riskKey, stableReason } from '../../src/agent/reasons.js';
import { sizeBuy, usdToWei } from '../../src/agent/sizing.js';

const OFF = { buyWithoutGithub: false, noGithubSizePct: 50, weakBuilderSizePct: 75 };
const ON = { ...OFF, buyWithoutGithub: true };

describe('builderGate', () => {
  it('red_flag never buys, whatever the settings', () => {
    for (const r of [OFF, ON, { buyWithoutGithub: true, noGithubSizePct: 100, weakBuilderSizePct: 100 }]) {
      expect(builderGate('red_flag', r)).toMatchObject({ buy: false, wait: false, verdict: 'red_flag' });
    }
  });

  it('none and unknown skip by default', () => {
    for (const v of ['none', 'unknown']) {
      const g = builderGate(v, OFF);
      expect(g).toMatchObject({ buy: false, wait: false, verdict: v });
      expect(g.reason).toMatch(/buyWithoutGithub is off/);
    }
  });

  it('buyWithoutGithub only shrinks the size to noGithubSizePct', () => {
    for (const v of ['none', 'unknown']) expect(builderGate(v, ON)).toMatchObject({ buy: true, sizePct: 50, cut: true });
    expect(builderGate('none', { ...ON, noGithubSizePct: 0 })).toMatchObject({ buy: false });
  });

  it('weak buys at weakBuilderSizePct, ok at 100%', () => {
    expect(builderGate('weak', OFF)).toMatchObject({ buy: true, sizePct: 75, cut: true });
    expect(builderGate('ok', OFF)).toMatchObject({ buy: true, sizePct: 100, cut: false });
    expect(builderGate('weak', { ...OFF, weakBuilderSizePct: 0 })).toMatchObject({ buy: false });
  });

  it('a missing verdict means wait; an unrecognized one means no buy', () => {
    for (const v of [null, undefined, '']) expect(builderGate(v, ON)).toMatchObject({ buy: false, wait: true });
    expect(builderGate('excellent', ON)).toMatchObject({ buy: false, wait: false });
  });
});

describe('sizeBuy', () => {
  const base = {
    maxTradeUsd: 10,
    sizePct: 100,
    usdPerHype: 25,
    balanceWei: parseEther('4'),
    gasReserveWei: parseEther('0.1'),
    gasHeadroomWei: parseEther('0.0012'),
  };

  it('maxTradeUsd x gate % converted at the price, with the same conversion as the send function', () => {
    const s = sizeBuy(base);
    expect(s).toMatchObject({ ok: true, cappedBy: 'limit', sizeWei: parseEther((10 / 25).toFixed(18)) });
    expect(sizeBuy({ ...base, sizePct: 50 })).toMatchObject({ ok: true, sizeWei: parseEther((5 / 25).toFixed(18)) });
    expect(sizeBuy({ ...base, sizePct: 75 })).toMatchObject({ ok: true, sizeWei: usdToWei(7.5, 25) });
  });

  it('a margin keeps it under the cap', () => {
    const s = sizeBuy({ ...base, marginBps: 100 });
    expect(s.ok && s.sizeWei).toBe((usdToWei(10, 25) * 9_900n) / 10_000n);
    expect(s.ok && formatEther(s.sizeWei)).toBe('0.396000000000000021');
  });

  it('M1: never above the absolute maxTradeHype cap, whatever the price', () => {
    const s = sizeBuy({ ...base, maxTradeWei: parseEther('0.2') });
    expect(s).toMatchObject({ ok: true, cappedBy: 'hype_cap', sizeWei: parseEther('0.2') });
    expect(s.ok && s.reason).toMatch(/capped by the 0\.2 HYPE max per trade/);
    // Under the HYPE cap the USD cap still rules.
    expect(sizeBuy({ ...base, maxTradeWei: parseEther('1') })).toMatchObject({ cappedBy: 'limit', sizeWei: usdToWei(10, 25) });
  });

  it('is capped by the balance minus the gas reserve and the gas headroom', () => {
    const s = sizeBuy({ ...base, balanceWei: parseEther('0.3') });
    expect(s).toMatchObject({ ok: true, cappedBy: 'balance', sizeWei: parseEther('0.1988') });
  });

  it('refuses when nothing is left above the reserve, under the minimum, or without a price', () => {
    expect(sizeBuy({ ...base, balanceWei: parseEther('0.1') }).ok).toBe(false);
    expect(sizeBuy({ ...base, balanceWei: parseEther('0.12'), minTradeUsd: 1 }).ok).toBe(false);
    for (const p of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) expect(sizeBuy({ ...base, usdPerHype: p }).ok).toBe(false);
    expect(sizeBuy({ ...base, sizePct: 0 }).ok).toBe(false);
  });

  it('never exceeds the cap the send function computes (grid of prices and sizes)', () => {
    for (const price of [0.37, 1, 7.77, 25, 33.3333, 41.5, 999]) {
      for (const pct of [1, 33, 50, 75, 99.9, 100]) {
        for (const margin of [0, 100]) {
          const s = sizeBuy({ ...base, usdPerHype: price, sizePct: pct, balanceWei: parseEther('1000'), marginBps: margin });
          const senderCap = parseEther(((10 * pct) / 100 / price).toFixed(18));
          if (s.ok) expect(s.sizeWei <= senderCap).toBe(true);
        }
      }
    }
  });
});

describe('reason keys', () => {
  it('maps the send function wording to stable risk keys', () => {
    expect(riskKey('max open positions (3) reached')).toBe('max open positions');
    expect(riskKey('max trades per day (10) reached')).toBe('max trades per day');
    expect(riskKey('daily loss stop: realized -12.50 USD today (limit -10)')).toBe('daily loss stop');
    expect(riskKey('drawdown stop: -67.6%, KILL tripped')).toBe('drawdown stop');
    expect(riskKey('size 1 HYPE above the cap 0.4 HYPE (10 USD at 25 from x)')).toBe('max per trade');
    expect(riskKey('balance 0.45 HYPE minus value and gas would fall under the 0.1 HYPE reserve')).toBe('gas reserve');
    expect(riskKey('minAmountOut is looser than the 1.5% slippage cap')).toBe('slippage cap');
    expect(riskKey('no call post recorded yet: the call goes out first')).toBe('no call post');
    expect(riskKey('KILL file present: no transaction may be sent')).toBe('kill switch');
    expect(riskKey('PAUSED: no new buys, buybacks, settlements or launches')).toBe('paused');
    expect(riskKey('fresh quote failed: x')).toBeNull();
  });

  it('stableReason blanks numbers and addresses only', () => {
    expect(stableReason('daily loss stop: realized -12.50 USD today (limit -10)')).toBe(stableReason('daily loss stop: realized -11.00 USD today (limit -10)'));
    expect(stableReason('pool 0xabc1 refused')).toBe(stableReason('pool 0xdef2 refused'));
    expect(stableReason('max open positions')).not.toBe(stableReason('max trades per day'));
  });
});

describe('realBuilderGate with an owner approval', () => {
  it('lifts score, repo match and account age, never the LARP, list flag or fork rule', async () => {
    const { realBuilderGate } = await import('../../src/agent/gate.js');
    const rules = { buyMinScore: 70, buyRequireStrongMatch: true, buyMinAccountAgeDays: 30 };
    const facts = JSON.stringify({ evidence: { strongMatch: false, ownerCreatedAt: new Date().toISOString() } });
    const base = { verdict: 'ok', score: 62, facts, list: null };
    expect(realBuilderGate(base, rules, Math.floor(Date.now() / 1000)).ok).toBe(false);
    const ok = realBuilderGate({ ...base, ownerAllowed: true }, rules, Math.floor(Date.now() / 1000));
    expect(ok).toMatchObject({ ok: true });
    expect(ok.reason).toMatch(/approved by the owner/);
    expect(realBuilderGate({ ...base, ownerAllowed: true, list: { status: 'flagged', reason: null } }, rules, 0).ok).toBe(false);
    const larp = JSON.stringify({ evidence: { larp: 'LARP: copied repo' } });
    expect(realBuilderGate({ ...base, facts: larp, ownerAllowed: true }, rules, 0).ok).toBe(false);
    const fork = JSON.stringify({ evidence: { forkOk: false } });
    expect(realBuilderGate({ ...base, facts: fork, ownerAllowed: true }, rules, 0).ok).toBe(false);
  });
});
