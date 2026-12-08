/** The unified launch feed and the launchpad overview: Montra from the scanner's table, the rest from pad_launches. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { launchFeedJson, launchpadsJson, parseCursor } from '../../src/api/launches.js';
import { db, kvSet, now, useTestDb } from '../../src/db.js';
import { storeLaunches } from '../../src/launchpads/indexer.js';

vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

const addr = (n: number): `0x${string}` => `0x${n.toString(16).padStart(40, '0')}`;
const hash = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;

function seed(t: number): void {
  const pad = (launchpad: string, source: string, token: number, block: number, at: number | null, name: string | null = null, logIndex = 2) =>
    storeLaunches(launchpad, { id: source, address: addr(9000 + token) }, [
      { token: addr(token), creator: addr(500 + token), poolId: hash(token), name, symbol: name ? name.toUpperCase() : null, blockNumber: block, txHash: hash(7000 + token), logIndex, launchedAt: at },
    ]);
  pad('ascend', 'ascend-v5', 1, 100, t - 60, 'one');
  pad('kleos', 'kleos-v5', 2, 300, t - 7200);
  // Same block as the Kleos launch, an earlier log (a log index is unique within a block).
  pad('volta', 'volta-v1', 3, 300, t - 30 * 86_400, 'three', 1);
  pad('boxa', 'boxa-uni-v1', 4, 50, null);
  // Montra: two in the scanner's table, one scanned; one api-only row without a block stays out of the paged feed.
  const m = db().prepare(
    `insert into launches (token, creator, pool_id, block_number, tx_hash, log_index, launched_at, source, first_seen_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  m.run(addr(10), addr(510), hash(10), 200, hash(7010), 5, t - 1800, 'chain', t - 1800);
  m.run(addr(11), addr(511), null, 400, hash(7011), 1, t - 10, 'chain', t - 10);
  m.run(addr(12), null, null, null, null, null, t - 5, 'api', t - 5);
  db()
    .prepare(
      `insert into signals (token, name, symbol, scanned_at, onchain_status, onchain_score, onchain_reasons, checks_json, raw_json, builder_verdict, builder_score, updated_at)
       values (?, 'Ten', 'TEN', ?, 'pass', 81, '[]', '{}', '{}', 'ok', 70, ?)`,
    )
    .run(addr(10), t, t);
}

beforeEach(() => {
  useTestDb();
  seed(now());
});

describe('launch feed', () => {
  it('merges every launchpad, newest block first, with names, links and the scan when there is one', () => {
    const f = launchFeedJson({ launchpad: null, limit: 50, before: null });
    expect(f.launches.map((l) => [l.launchpad, l.block])).toEqual([
      ['montra', 400],
      ['kleos', 300],
      ['volta', 300],
      ['montra', 200],
      ['ascend', 100],
      ['boxa', 50],
    ]);
    expect(f.nextBefore).toBeNull();
    const ten = f.launches.find((l) => l.token === addr(10))!;
    expect(ten).toMatchObject({ launchpadName: 'Montra', name: 'Ten', symbol: 'TEN', creator: addr(510), contract: '0x38d3ef3a06d18fa3286fb5deafe611be725fcd15' });
    expect(ten.scan).toEqual({ status: 'pass', score: 81, builder: 'ok', builderScore: 70, details: `/api/v1/tokens/${addr(10)}` });
    expect(ten.links.launchpad).toBe(`https://montramarkets.xyz/token/${addr(10)}`);
    const boxa = f.launches.find((l) => l.launchpad === 'boxa')!;
    // Unknown stays null: no time, no name, no page pattern, no scan.
    expect(boxa).toMatchObject({ launchedAt: null, name: null, symbol: null, scan: null });
    expect(boxa.links.launchpad).toBeNull();
    expect(boxa.links.geckoterminal).toBe(`https://www.geckoterminal.com/elysium/tokens/${addr(4)}`);
    expect(boxa.links.explorer).toBe(`https://elysium.kinetiq.xyz/explorer/address/${addr(4)}`);
  });

  it('pages with the cursor and filters by launchpad', () => {
    const p1 = launchFeedJson({ launchpad: null, limit: 2, before: null });
    expect(p1.nextBefore).toBe('300-2');
    const p2 = launchFeedJson({ launchpad: null, limit: 2, before: parseCursor(p1.nextBefore) });
    // The cursor sits inside block 300: the earlier log of that block comes next.
    expect(p2.launches.map((l) => [l.launchpad, l.block])).toEqual([
      ['volta', 300],
      ['montra', 200],
    ]);
    expect(launchFeedJson({ launchpad: 'montra', limit: 50, before: null }).launches.map((l) => l.token)).toEqual([addr(11), addr(10)]);
    expect(launchFeedJson({ launchpad: 'volta', limit: 50, before: null }).launches.map((l) => l.token)).toEqual([addr(3)]);
  });

  it('reads only well formed cursors', () => {
    expect(parseCursor('123-4')).toEqual({ block: 123, logIndex: 4 });
    for (const bad of [null, '', 'x', '1-2-3', '-1-2', '1e9-0', "1-1'"]) expect(parseCursor(bad)).toBeNull();
  });
});

describe('launchpads overview', () => {
  it('counts launches per window and shows how far each source was read', () => {
    kvSet('launchpads:cursor:ascend-v5', '20000000');
    kvSet('launchpads:live:ascend-v5', '1');
    const j = launchpadsJson();
    const by = Object.fromEntries(j.launchpads.map((p) => [p.id, p]));
    expect(Object.keys(by)).toEqual(['montra', 'ascend', 'volta', 'boxa', 'elyspump', 'kleos', 'perpme']);
    expect(by.ascend!.launches).toMatchObject({ total: 1, last1h: 1, last24h: 1, last7d: 1 });
    expect(by.ascend!.indexedToBlock).toBe(20_000_000);
    expect(by.ascend!.backfillDone).toBe(true);
    expect(by.kleos!.launches).toMatchObject({ total: 1, last1h: 0, last24h: 1, last7d: 1 });
    expect(by.volta!.launches).toMatchObject({ total: 1, last1h: 0, last24h: 0, last7d: 0 });
    // Boxa's launch has no time yet: counted in the total only. Its sources were never read: not done.
    expect(by.boxa!.launches).toMatchObject({ total: 1, last7d: 0, latestAt: null });
    expect(by.boxa!.indexedToBlock).toBeNull();
    expect(by.boxa!.backfillDone).toBe(false);
    expect(by.montra!.launches).toMatchObject({ total: 2, last1h: 2 });
    expect(by.perpme!.contracts.map((c) => c.address)).toContain('0xb67656ce894ac93c0164d8490ad23161a77ee000');
  });
});
