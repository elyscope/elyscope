/**
 * Token holders from the Elysium explorer's Etherscan-style API
 * (https://elysium.kinetiq.xyz/api, free, no key). Checked 2026-12-08:
 * - module=token&action=tokenholdercount gives the holder count ("0" for an address with no holders);
 * - module=token&action=topholders&offset=N gives the largest holders, biggest first, with the
 *   balance in token units (a decimal string) and the address type ("C" contract, "E" wallet).
 * getTokenHolders is not supported there, and the /api/v2 REST sits behind a bot checkpoint.
 */
import { parseUnits } from 'viem';

export const EXPLORER_API = 'https://elysium.kinetiq.xyz/api';
const TIMEOUT_MS = 10_000;

export interface ExplorerHolder {
  address: string;
  /** Balance in token units, as the explorer gives it (a decimal string). */
  balance: string;
  /** Share of the total supply in percent, null when the supply or decimals are unknown. */
  sharePct: number | null;
  /** True for a contract (a pool, a vault, a router), false for a wallet, null when not said. */
  isContract: boolean | null;
}

async function call(query: string): Promise<{ status?: unknown; message?: unknown; result?: unknown }> {
  const r = await fetch(`${EXPLORER_API}?${query}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!r.ok) throw new Error(`explorer ${query.split('&')[1] ?? ''}: http ${r.status}`);
  const j = (await r.json()) as unknown;
  if (!j || typeof j !== 'object') throw new Error('explorer: not json');
  return j as { status?: unknown; message?: unknown; result?: unknown };
}

/** The holder count, or null when the explorer does not say. Throws when the explorer fails. */
export async function readHolderCount(token: string): Promise<number | null> {
  if (!/^0x[0-9a-f]{40}$/.test(token)) throw new Error('bad address');
  const j = await call(`module=token&action=tokenholdercount&contractaddress=${token}`);
  if (j.status !== '1' || typeof j.result !== 'string' || !/^\d{1,12}$/.test(j.result)) throw new Error(`explorer holder count: ${String(j.message ?? 'no result').slice(0, 80)}`);
  return Number(j.result);
}

/** Share of `balance` (token units) in `totalSupply` (raw), in percent with 4 decimals. */
export function sharePct(balance: string, decimals: number | null, totalSupply: bigint | null): number | null {
  if (decimals === null || totalSupply === null || totalSupply <= 0n) return null;
  try {
    const raw = parseUnits(balance, decimals);
    return Number((raw * 1_000_000n) / totalSupply) / 10_000;
  } catch {
    return null;
  }
}

/** The `limit` largest holders, biggest first. An empty list when the token has none. Throws when the explorer fails. */
export async function readTopHolders(token: string, limit: number, decimals: number | null, totalSupply: bigint | null): Promise<ExplorerHolder[]> {
  if (!/^0x[0-9a-f]{40}$/.test(token)) throw new Error('bad address');
  const n = Math.min(Math.max(Math.floor(limit), 1), 100);
  const j = await call(`module=token&action=topholders&contractaddress=${token}&offset=${n}`);
  if (j.status === '0' && Array.isArray(j.result) && j.result.length === 0) return [];
  if (j.status !== '1' || !Array.isArray(j.result)) throw new Error(`explorer top holders: ${String(j.message ?? 'no result').slice(0, 80)}`);
  const out: ExplorerHolder[] = [];
  for (const h of j.result as Array<Record<string, unknown>>) {
    const address = typeof h?.TokenHolderAddress === 'string' ? h.TokenHolderAddress.toLowerCase() : '';
    const balance = typeof h?.TokenHolderQuantity === 'string' ? h.TokenHolderQuantity : '';
    if (!/^0x[0-9a-f]{40}$/.test(address) || !/^\d{1,60}(\.\d{1,60})?$/.test(balance)) continue;
    const type = h.TokenHolderAddressType;
    out.push({ address, balance, sharePct: sharePct(balance, decimals, totalSupply), isContract: type === 'C' ? true : type === 'E' ? false : null });
  }
  return out.slice(0, n);
}
