/**
 * One process-wide budget for GeckoTerminal's free API (about 30 calls a minute
 * for everyone). Every GeckoTerminal call goes through gtFetch: at most 20 calls in
 * any 60 seconds, the background readers first. A call over budget fails at once
 * ("busy") instead of waiting, so a request never hangs on it.
 */
const BASE = 'https://api.geckoterminal.com/api/v2';
const PER_MIN = 20;
const calls: number[] = [];

export class GtBusyError extends Error {
  constructor() {
    super('geckoterminal budget used up for this minute');
  }
}

/** Calls left in the current 60 second window. */
export function gtBudgetLeft(nowMs = Date.now()): number {
  while (calls.length && nowMs - calls[0]! > 60_000) calls.shift();
  return PER_MIN - calls.length;
}

/**
 * GET a GeckoTerminal path (starting with "/"), as JSON. `reserve` keeps that many
 * calls free for the background readers: on-demand lookups pass a reserve.
 */
export async function gtFetch<T = unknown>(path: string, opts: { reserve?: number } = {}): Promise<T> {
  if (gtBudgetLeft() <= (opts.reserve ?? 0)) throw new GtBusyError();
  calls.push(Date.now());
  const r = await fetch(`${BASE}${path}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`geckoterminal ${path.split('?')[0]}: http ${r.status}`);
  return (await r.json()) as T;
}
