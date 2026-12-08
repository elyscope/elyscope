import { describe, expect, it } from 'vitest';
import { computeScore, gradeOf, type ScoreInput } from '../../src/api/score.js';
import { badgeSvg } from '../../src/api/badge.js';

const base = (over: Partial<ScoreInput> = {}): ScoreInput => ({
  contract: { verified: true, ownerRenounced: true },
  holders: { count: 1000, top10Pct: 20, topOnePct: 5 },
  liquidity: { usd: 100_000, marketCapUsd: 500_000 },
  locks: { lockedLiquidityPct: 95, lockedLiquidityForever: true, earliestUnlockAt: null, burnedPct: 40, lockedSupplyPct: 0 },
  builder: { scanned: true, verdict: 'ok', score: 95, listStatus: null, onchainStatus: 'pass', onchainWhy: null },
  ...over,
});

describe('Elyscope Score', () => {
  it('a token that is good on every part scores 100, strong', () => {
    const s = computeScore(base());
    expect(s).toMatchObject({ score: 100, grade: 'strong', coveragePct: 100, caps: [] });
  });

  it('an unread part neither helps nor hurts: the score is scaled to what was read', () => {
    const s = computeScore(base({ locks: null, builder: { scanned: false, verdict: null, score: null, listStatus: null, onchainStatus: null, onchainWhy: null } }));
    expect(s.coveragePct).toBe(60);
    expect(s.score).toBe(100);
    expect(s.parts.find((p) => p.key === 'locks')!.known).toBe(false);
  });

  it('below half the checks read there is no score, never a low number', () => {
    const s = computeScore(
      base({
        locks: null,
        liquidity: { usd: null, marketCapUsd: null },
        builder: { scanned: false, verdict: null, score: null, listStatus: null, onchainStatus: null, onchainWhy: null },
      }),
    );
    expect(s).toMatchObject({ score: null, grade: 'not enough data', coveragePct: 40 });
  });

  it('caps: a red flag or a refused scan at 20, one whale at 30', () => {
    expect(computeScore(base({ builder: { scanned: true, verdict: 'red_flag', score: 10, listStatus: null, onchainStatus: 'pass', onchainWhy: null } })).score).toBeLessThanOrEqual(20);
    const refused = computeScore(base({ builder: { scanned: true, verdict: 'ok', score: 95, listStatus: null, onchainStatus: 'refused', onchainWhy: 'bundled launch' } }));
    expect(refused.score).toBe(20);
    expect(refused.caps[0]).toMatch(/bundled launch/);
    const whale = computeScore(base({ holders: { count: 1000, top10Pct: 70, topOnePct: 62 } }));
    expect(whale.score).toBeLessThanOrEqual(30);
    expect(whale.caps[0]).toMatch(/62%/);
  });

  it('concentrated holders, thin liquidity and an owner lower the score', () => {
    const s = computeScore(base({ contract: { verified: false, ownerRenounced: false }, holders: { count: 30, top10Pct: 45, topOnePct: 12 }, liquidity: { usd: 2_000, marketCapUsd: 200_000 } }));
    expect(s.score).toBeLessThan(75);
    expect(s.parts.find((p) => p.key === 'contract')!.points).toBe(0);
  });

  it('a lock ending within 30 days counts half', () => {
    const soon = Math.floor(Date.now() / 1000) + 5 * 86_400;
    const a = computeScore(base({ locks: { lockedLiquidityPct: 90, lockedLiquidityForever: false, earliestUnlockAt: soon, burnedPct: 0, lockedSupplyPct: 0 } }));
    expect(a.parts.find((p) => p.key === 'locks')!.points).toBe(7.5);
  });

  it('a part read only in half counts only that half: unread liquidity locks do not count as 0 of 20', () => {
    const s = computeScore(base({ locks: { lockedLiquidityPct: null, lockedLiquidityForever: null, earliestUnlockAt: null, burnedPct: 0, lockedSupplyPct: null } }));
    const locks = s.parts.find((p) => p.key === 'locks')!;
    expect(locks.read).toBe(5);
    expect(s.coveragePct).toBe(85);
    expect(s.score).toBe(Math.round((80 / 85) * 100));
  });

  it('grades', () => {
    expect([gradeOf(80), gradeOf(60), gradeOf(40), gradeOf(10), gradeOf(null)]).toEqual(['strong', 'fair', 'caution', 'high risk', 'not enough data']);
  });
});

describe('the badge', () => {
  it('is a small SVG with the score and grade, escaped', () => {
    const svg = badgeSvg(82, 'strong');
    expect(svg.startsWith('<svg')).toBe(true);
    expect(svg).toContain('82 Strong');
    expect(svg).toContain('#2ea043');
    expect(badgeSvg(null, 'not enough data')).toContain('not enough data');
    expect(svg).not.toMatch(/<script|on\w+=/i);
  });
});

describe('potential signals (the New column)', () => {
  it('keeps passes with a GitHub builder or a check still running; drops no GitHub, red flags and removals', async () => {
    const { isPotentialRow } = await import('../../src/web/data.js');
    const row = (verdict: string | null, githubUrl: string | null, listStatus: string | null = null) => ({ builder: { verdict, githubUrl, listStatus } });
    expect(isPotentialRow(row(null, null))).toBe(true);
    expect(isPotentialRow(row('ok', 'https://github.com/a/b'))).toBe(true);
    expect(isPotentialRow(row('weak', 'https://github.com/a/b'))).toBe(true);
    expect(isPotentialRow(row('none', null))).toBe(false);
    expect(isPotentialRow(row('red_flag', 'https://github.com/a/b'))).toBe(false);
    expect(isPotentialRow(row('ok', 'https://github.com/a/b', 'removed'))).toBe(false);
  });
});
