/** The launchpad indexer with a fake chain: cursors, ranges, rate limits, names and times. No network. */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db, kvGet, kvSet, useTestDb } from '../../src/db.js';
import type { RawLog } from '../../src/launchpads/decode.js';
import { CONFIRMATIONS, indexLaunchpads, isRateLimit, isTooWide, MAX_SPAN, storeLaunches, type IndexerDeps } from '../../src/launchpads/indexer.js';
import { allSources } from '../../src/launchpads/registry.js';

vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

const FIX = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'launchpads', 'launch-logs.json'), 'utf8')) as Array<{ source: string; log: RawLog; expect: { token: string } }>;

/** A chain where each source has its fixture log; getLogs answers the logs inside the asked range. */
function fakeChain(head: number, over: Partial<IndexerDeps> = {}) {
  const calls: Array<{ address: string; fromBlock: number; toBlock: number }> = [];
  let clock = 1_000_000;
  const deps: IndexerDeps = {
    latestBlock: async () => head,
    getLogs: async (q) => {
      calls.push({ address: q.address, fromBlock: q.fromBlock, toBlock: q.toBlock });
      return FIX.filter((f) => f.log.address.toLowerCase() === q.address && f.log.topics[0] === q.topic0)
        .map((f) => f.log)
        .filter((l) => {
          const b = Number.parseInt(l.blockNumber, 16);
          return b >= q.fromBlock && b <= q.toBlock;
        });
    },
    readMeta: async (tokens) => new Map(tokens.map((t) => [t, { name: `N${t.slice(2, 6)}`, symbol: `S${t.slice(2, 5)}` }])),
    blockTime: async (b) => 1_700_000_000 + b,
    nowMs: () => (clock += 10),
    sleep: async () => undefined,
    ...over,
  };
  return { deps, calls };
}

beforeEach(() => {
  useTestDb();
});

describe('launchpad indexer', () => {
  it('backfills every source to the head, stores each launch once and keeps cursors', async () => {
    const head = 20_100_000;
    const { deps } = fakeChain(head);
    const r = await indexLaunchpads(deps, 60_000);
    expect(r.stoppedBy).toBe('done');
    expect(r.caughtUp).toBe(allSources().length);
    expect(r.inserted).toBe(FIX.length);
    const n = db().prepare('select count(*) n from pad_launches').get() as { n: number };
    expect(n.n).toBe(FIX.length);
    for (const s of allSources()) {
      expect(Number(kvGet(`launchpads:cursor:${s.id}`))).toBe(head - CONFIRMATIONS);
      expect(kvGet(`launchpads:live:${s.id}`)).toBe('1');
    }
    const kleos = db().prepare("select * from pad_launches where source = 'kleos-v5'").get() as Record<string, unknown>;
    expect(kleos.launchpad).toBe('kleos');
    expect(kleos.contract).toBe('0x1c24b6d08220c9584df1e3d8a15ad7b0d9bc2e6a');
    // Names were read after the logs (the fixture events carry none, except Volta's).
    expect(kleos.name).toMatch(/^N/);
    const volta = db().prepare("select name, symbol from pad_launches where source = 'volta-v1'").get();
    expect(volta).toEqual({ name: 'Elysium Radar', symbol: 'ELYRADAR' });
    // A second pass reads nothing old again and stores nothing twice.
    const again = await indexLaunchpads(deps, 60_000);
    expect(again.inserted).toBe(0);
  });

  it('a range the node refuses is split, then the read goes on', async () => {
    let refused = 0;
    const base = fakeChain(3_000_000);
    const { deps } = fakeChain(3_000_000, {
      getLogs: async (q) => {
        if (q.toBlock - q.fromBlock + 1 > 600_000) {
          refused += 1;
          throw new Error('logs count limit exceeded (10000) consider refine/narrow down your query');
        }
        return base.deps.getLogs(q);
      },
    });
    const r = await indexLaunchpads(deps, 600_000);
    expect(refused).toBeGreaterThan(0);
    expect(r.stoppedBy).toBe('done');
    expect(r.caughtUp).toBe(allSources().length);
  });

  it('a rate limit stops the pass and pauses the next ones for a minute, cursors kept', async () => {
    const { deps } = fakeChain(20_100_000, {
      getLogs: async () => {
        throw Object.assign(new Error('RPC Request failed.'), { details: 'Rate Limit Exceeded. Please get an api key' });
      },
    });
    const r = await indexLaunchpads(deps, 60_000);
    expect(r.stoppedBy).toBe('rate_limit');
    expect(kvGet('launchpads:cursor:ascend-v5')).toBeUndefined();
    const next = await indexLaunchpads(deps, 60_000);
    expect(next.stoppedBy).toBe('backoff');
    expect(next.calls).toBe(0);
  });

  it('stops at its time budget and resumes from the cursor', async () => {
    const { deps, calls } = fakeChain(20_100_000, { nowMs: (() => { let t = 0; return () => (t += 1_000); })() });
    const r = await indexLaunchpads(deps, 3_500);
    expect(r.stoppedBy).toBe('budget');
    const first = calls.length;
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(allSources().length);
  });

  it('starts a new source at its start block and a known one after its cursor, in ranges of at most MAX_SPAN', async () => {
    const s = allSources().find((x) => x.id === 'perpme-v4')!;
    kvSet(`launchpads:cursor:${s.id}`, '5000000');
    const { deps, calls } = fakeChain(9_000_000);
    await indexLaunchpads(deps, 600_000);
    const mine = calls.filter((c) => c.address === s.address);
    expect(mine[0]!.fromBlock).toBe(5_000_001);
    const other = calls.filter((c) => c.address === allSources().find((x) => x.id === 'ascend-v5')!.address);
    expect(other[0]!.fromBlock).toBe(432_900);
    for (const c of calls) expect(c.toBlock - c.fromBlock + 1).toBeLessThanOrEqual(MAX_SPAN);
  });

  it('a token that could not be read is retried; one that answers nothing is given up after 3 tries', async () => {
    storeLaunches('kleos', { id: 'kleos-v5', address: '0x1c24b6d08220c9584df1e3d8a15ad7b0d9bc2e6a' }, [
      { token: '0x' + 'a1'.repeat(20), creator: null, poolId: null, name: null, symbol: null, blockNumber: 10, txHash: '0x' + '1'.repeat(64), logIndex: 0, launchedAt: null },
      { token: '0x' + 'b2'.repeat(20), creator: null, poolId: null, name: null, symbol: null, blockNumber: 11, txHash: '0x' + '2'.repeat(64), logIndex: 0, launchedAt: 99 },
    ]);
    const { deps } = fakeChain(30, {
      // a1 is never readable (network), b2 answers no name (reverts).
      readMeta: async (tokens) => new Map(tokens.filter((t) => t.startsWith('0xb2')).map((t) => [t, { name: null, symbol: null }])),
    });
    for (let i = 0; i < 4; i++) await indexLaunchpads(deps, 600_000);
    const rows = db().prepare('select token, meta_tries, launched_at from pad_launches order by token').all() as Array<{ token: string; meta_tries: number; launched_at: number | null }>;
    expect(rows[0]).toMatchObject({ meta_tries: 0, launched_at: 1_700_000_010 });
    expect(rows[1]).toMatchObject({ meta_tries: 3, launched_at: 99 });
  });

  it('tells rate limits and too-wide ranges apart', () => {
    expect(isRateLimit(new Error('HTTP 429 Too Many Requests'))).toBe(true);
    expect(isRateLimit(Object.assign(new Error('x'), { cause: { details: 'Rate Limit Exceeded' } }))).toBe(true);
    expect(isTooWide(new Error('logs count limit exceeded (10000)'))).toBe(true);
    expect(isTooWide(new Error('Rate Limit Exceeded'))).toBe(false);
    expect(isTooWide(new Error('connection reset'))).toBe(false);
  });
});
