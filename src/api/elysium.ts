/**
 * Elysium market data for the public API (/api/v1/elysium/*): in-memory snapshots,
 * each part read in the background on its own timer, never while a request waits.
 *
 * A part that was never read answers 503 ("still loading"). A part whose last read
 * failed keeps the last good snapshot, and its `stale` flag and `readAt` say so.
 * Every number comes from the named source; what a source does not give is null.
 * Read-only: no key, no wallet, no transaction.
 */
import { errMsg, logger } from '../log.js';
import { readChain } from './sources/chain.js';
import { readNewPools, readPools } from './sources/geckoterminal.js';
import { readLending } from './sources/lending.js';
import { readProtocols } from './sources/defillama.js';
import { readStaking } from './sources/staking.js';

const log = logger('api-elysium');

export type ElysiumPart = 'chain' | 'pools' | 'newPools' | 'lending' | 'staking' | 'protocols';

export interface Snapshot {
  /** Unix seconds of the last successful read. */
  readAt: number;
  /** True when the latest read failed and this is the one before it. */
  stale: boolean;
  /** Where the numbers come from, in plain words. */
  source: string;
  [k: string]: unknown;
}

type Reader = () => Promise<{ source: string; [k: string]: unknown }>;

/** Each part, how often it is read (ms) and its reader. Gaps keep the free APIs well under their limits. */
const PARTS: Record<ElysiumPart, { everyMs: number; read: Reader }> = {
  chain: { everyMs: 30_000, read: readChain },
  pools: { everyMs: 120_000, read: readPools },
  newPools: { everyMs: 120_000, read: readNewPools },
  lending: { everyMs: 120_000, read: readLending },
  staking: { everyMs: 300_000, read: readStaking },
  protocols: { everyMs: 900_000, read: readProtocols },
};

const snapshots = new Map<ElysiumPart, Snapshot>();

export function elysiumSnapshot(part: ElysiumPart): Snapshot | null {
  return snapshots.get(part) ?? null;
}

/** Tests only: put a snapshot in place (null removes it). */
export function setElysiumSnapshotForTest(part: ElysiumPart, s: Snapshot | null): void {
  if (s) snapshots.set(part, s);
  else snapshots.delete(part);
}

export async function refreshPart(part: ElysiumPart): Promise<boolean> {
  try {
    const out = await PARTS[part].read();
    snapshots.set(part, { ...out, readAt: Math.floor(Date.now() / 1000), stale: false });
    return true;
  } catch (e) {
    const prev = snapshots.get(part);
    if (prev) snapshots.set(part, { ...prev, stale: true });
    log.warn('elysium data read failed', { part, error: errMsg(e) });
    return false;
  }
}

/** Starts every part's timer (the first reads spread over a few seconds). Returns the stop function. */
export function startElysiumData(): () => void {
  const timers: NodeJS.Timeout[] = [];
  let i = 0;
  for (const part of Object.keys(PARTS) as ElysiumPart[]) {
    const first = setTimeout(() => void refreshPart(part), 1_000 + i++ * 2_500);
    first.unref();
    const t = setInterval(() => void refreshPart(part), PARTS[part].everyMs);
    t.unref();
    timers.push(first, t);
  }
  return () => {
    for (const t of timers) clearTimeout(t);
  };
}
