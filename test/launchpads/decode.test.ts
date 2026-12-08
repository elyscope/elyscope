/**
 * Launch event decoding against real Elysium logs: one launch per indexed
 * source, read from the chain on 2026-12-08 (test/fixtures/launchpads). For
 * each, the expected token was minted in the same transaction and the expected
 * pool id is the one the Uniswap v4 PoolManager initialized in it.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { decodeLaunch, slotAddress, type RawLog } from '../../src/launchpads/decode.js';
import { allSources, LAUNCHPADS, launchpadById } from '../../src/launchpads/registry.js';

interface Fixture {
  source: string;
  log: RawLog;
  expect: { token: string; creator: string | null; poolId: string | null; txFrom: string };
}

const FIX = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'launchpads', 'launch-logs.json'), 'utf8')) as Fixture[];
const source = (id: string) => {
  const s = allSources().find((x) => x.id === id);
  if (!s) throw new Error(`no source ${id}`);
  return s;
};

describe('launch event decoding (real logs)', () => {
  it('has a real log for every indexed source', () => {
    expect(new Set(FIX.map((f) => f.source))).toEqual(new Set(allSources().map((s) => s.id)));
  });

  for (const f of FIX) {
    it(`${f.source}: token, creator, pool id, block, time`, () => {
      const r = decodeLaunch(source(f.source), f.log);
      expect(r, f.source).not.toBeNull();
      expect(r!.token).toBe(f.expect.token);
      expect(r!.creator).toBe(f.expect.creator);
      expect(r!.creator).toMatch(/^0x[0-9a-f]{40}$/);
      expect(r!.poolId).toBe(f.expect.poolId);
      expect(r!.blockNumber).toBe(Number.parseInt(f.log.blockNumber, 16));
      expect(r!.logIndex).toBe(Number.parseInt(f.log.logIndex, 16));
      expect(r!.txHash).toBe(f.log.transactionHash.toLowerCase());
      expect(r!.launchedAt).toBe(Number.parseInt(f.log.blockTimestamp!, 16));
    });
  }

  it('Volta: the creator, name and symbol come from the params tuple', () => {
    const f = FIX.find((x) => x.source === 'volta-v1')!;
    const r = decodeLaunch(source('volta-v1'), f.log)!;
    expect(r.creator).toBe(f.expect.txFrom);
    expect(r.name).toBe('Elysium Radar');
    expect(r.symbol).toBe('ELYRADAR');
  });

  it('refuses a log of another contract, another event, a removed log or a bad slot', () => {
    const f = FIX.find((x) => x.source === 'boxa-uni-v2')!;
    const s = source('boxa-uni-v2');
    expect(decodeLaunch(s, { ...f.log, address: '0x0000000000000000000000000000000000000001' })).toBeNull();
    expect(decodeLaunch(s, { ...f.log, topics: [`0x${'ab'.repeat(32)}`, ...f.log.topics.slice(1)] })).toBeNull();
    expect(decodeLaunch(s, { ...f.log, removed: true })).toBeNull();
    // A token topic that is not a left-padded address, or the zero address, is not guessed.
    expect(decodeLaunch(s, { ...f.log, topics: [f.log.topics[0]!, `0x${'ff'.repeat(32)}`, ...f.log.topics.slice(2)] })).toBeNull();
    expect(decodeLaunch(s, { ...f.log, topics: [f.log.topics[0]!, `0x${'00'.repeat(32)}`, ...f.log.topics.slice(2)] })).toBeNull();
    expect(decodeLaunch(s, { ...f.log, blockNumber: 'nope' })).toBeNull();
    expect(decodeLaunch(s, { ...f.log, topics: f.log.topics.slice(0, 1) })).toBeNull();
  });

  it('a log without a block time keeps the time unknown (null), never 0', () => {
    const f = FIX.find((x) => x.source === 'kleos-v5')!;
    const log: RawLog = { ...f.log };
    delete log.blockTimestamp;
    expect(decodeLaunch(source('kleos-v5'), log)!.launchedAt).toBeNull();
  });

  it('reads an address from a data word', () => {
    const log: RawLog = { address: '0x1', topics: [], data: `0x${'0'.repeat(24)}${'ab'.repeat(20)}`, blockNumber: '0x1', transactionHash: '0x', logIndex: '0x0' };
    expect(slotAddress(log, { word: 0 })).toBe(`0x${'ab'.repeat(20)}`);
    expect(slotAddress(log, { word: 1 })).toBeNull();
  });
});

describe('launchpad registry', () => {
  it('ids are unique, addresses and topics are well formed and lowercase', () => {
    const ids = allSources().map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(LAUNCHPADS.map((p) => p.id)).size).toBe(LAUNCHPADS.length);
    for (const s of allSources()) {
      expect(s.address).toMatch(/^0x[0-9a-f]{40}$/);
      expect(s.topic0).toMatch(/^0x[0-9a-f]{64}$/);
      expect(s.startBlock).toBeGreaterThanOrEqual(0);
    }
    for (const p of LAUNCHPADS) for (const c of p.otherContracts ?? []) expect(c.address).toMatch(/^0x[0-9a-f]{40}$/);
  });

  it('each start block is at or before the fixture launch of its source', () => {
    for (const f of FIX) expect(source(f.source).startBlock).toBeLessThanOrEqual(Number.parseInt(f.log.blockNumber, 16));
  });

  it('token page links only where a pattern is known', () => {
    expect(launchpadById('kleos')!.tokenUrl!('0xABC')).toBe('https://www.thekleos.pro/token/0xabc');
    expect(launchpadById('boxa')!.tokenUrl).toBeNull();
    expect(launchpadById('montra')!.sources).toEqual([]);
  });
});
