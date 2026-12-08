/**
 * USD prices of Elysium tokens from GeckoTerminal's tokens/multi (up to 30 tokens a
 * call), through the shared budget in gt-gate.ts with a reserve for the background
 * readers. Answers (a price, or "GeckoTerminal has no price") are cached per token
 * for 2 minutes; a failed or refused call is not cached.
 */
import { gtFetch } from './gt-gate.js';

const PER_CALL = 30;
const MAX_CALLS = 2;
const RESERVE = 8;
const TTL_MS = 120_000;
const cache = new Map<string, { usd: number | null; at: number }>();

export interface PriceResult {
  /** Lowercase address to USD price; a token GeckoTerminal does not price is absent. */
  prices: Map<string, number>;
  /** Tokens that were not asked (budget, the call cap or a failed call). */
  notAsked: number;
  error: string | null;
}

export async function tokenPricesUsd(addresses: string[]): Promise<PriceResult> {
  const prices = new Map<string, number>();
  const todo: string[] = [];
  const t = Date.now();
  for (const a of new Set(addresses.map((x) => x.toLowerCase()))) {
    const hit = cache.get(a);
    if (hit && t - hit.at < TTL_MS) {
      if (hit.usd !== null) prices.set(a, hit.usd);
    } else todo.push(a);
  }
  let error: string | null = null;
  let asked = 0;
  for (let i = 0; i < todo.length && i / PER_CALL < MAX_CALLS; i += PER_CALL) {
    const chunk = todo.slice(i, i + PER_CALL);
    try {
      const j = await gtFetch<{ data?: Array<{ attributes?: { address?: unknown; price_usd?: unknown } }> }>(`/networks/elysium/tokens/multi/${chunk.join(',')}`, { reserve: RESERVE });
      const got = new Map<string, number>();
      for (const d of Array.isArray(j.data) ? j.data : []) {
        const a = typeof d.attributes?.address === 'string' ? d.attributes.address.toLowerCase() : null;
        const p = typeof d.attributes?.price_usd === 'string' ? Number(d.attributes.price_usd) : NaN;
        if (a && Number.isFinite(p) && p > 0) got.set(a, p);
      }
      const at = Date.now();
      for (const a of chunk) {
        const p = got.get(a) ?? null;
        cache.set(a, { usd: p, at });
        if (p !== null) prices.set(a, p);
      }
      asked += chunk.length;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      break;
    }
  }
  if (cache.size > 5_000) for (const [k, v] of cache) if (Date.now() - v.at >= TTL_MS) cache.delete(k);
  return { prices, notAsked: todo.length - asked, error };
}

/** Tests only. */
export function clearTokenPriceCache(): void {
  cache.clear();
}
