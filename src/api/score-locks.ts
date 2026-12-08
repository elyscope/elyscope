/**
 * The lock and burn summary the Elyscope Score reads. Until the lock check
 * (src/api/sources/locks.ts) is wired in, it is unknown (null): the locks part then
 * adds nothing and does not count to the score's coverage.
 */
export interface LockSummary {
  lockedLiquidityPct: number | null;
  earliestUnlockAt: number | null;
  burnedPct: number | null;
  lockedSupplyPct: number | null;
}

export async function lockSummary(_token: string): Promise<LockSummary | null> {
  return null;
}
