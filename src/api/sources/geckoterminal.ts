/**
 * Elysium DEX pools from GeckoTerminal's free public API (network id "elysium",
 * about 30 calls a minute for everyone: we make 3 every 2 minutes).
 * Numbers GeckoTerminal does not give stay null.
 */
const BASE = 'https://api.geckoterminal.com/api/v2/networks/elysium';
const PAGES = 2;

export interface PoolOut {
  address: string;
  name: string | null;
  dex: string | null;
  baseToken: string | null;
  quoteToken: string | null;
  priceUsd: number | null;
  liquidityUsd: number | null;
  volume24hUsd: number | null;
  priceChange24hPct: number | null;
  buys24h: number | null;
  sells24h: number | null;
  fdvUsd: number | null;
  marketCapUsd: number | null;
  createdAt: number | null;
  url: string;
}

function n(v: unknown): number | null {
  const x = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(x) ? x : null;
}

/** "elysium_0xabc..." to "0xabc...". */
function idAddress(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const m = /(0x[0-9a-fA-F]{40})$/.exec(v);
  return m ? m[1]!.toLowerCase() : null;
}

export function mapPool(raw: unknown): PoolOut | null {
  const r = raw as { attributes?: Record<string, unknown>; relationships?: Record<string, { data?: { id?: string } }> } | null;
  const a = r?.attributes;
  if (!a || typeof a.address !== 'string' || !/^0x[0-9a-fA-F]{40,64}$/.test(a.address)) return null;
  const rel = r.relationships ?? {};
  const vol = (a.volume_usd ?? {}) as Record<string, unknown>;
  const chg = (a.price_change_percentage ?? {}) as Record<string, unknown>;
  const tx = ((a.transactions ?? {}) as Record<string, { buys?: unknown; sells?: unknown }>).h24 ?? {};
  const created = typeof a.pool_created_at === 'string' ? Date.parse(a.pool_created_at) : NaN;
  const address = a.address.toLowerCase();
  return {
    address,
    name: typeof a.name === 'string' ? a.name.slice(0, 80) : null,
    dex: typeof rel.dex?.data?.id === 'string' ? rel.dex.data.id.slice(0, 60) : null,
    baseToken: idAddress(rel.base_token?.data?.id),
    quoteToken: idAddress(rel.quote_token?.data?.id),
    priceUsd: n(a.base_token_price_usd),
    liquidityUsd: n(a.reserve_in_usd),
    volume24hUsd: n(vol.h24),
    priceChange24hPct: n(chg.h24),
    buys24h: n(tx.buys),
    sells24h: n(tx.sells),
    fdvUsd: n(a.fdv_usd),
    marketCapUsd: n(a.market_cap_usd),
    createdAt: Number.isFinite(created) ? Math.floor(created / 1000) : null,
    url: `https://www.geckoterminal.com/elysium/pools/${address}`,
  };
}

async function page(path: string): Promise<PoolOut[]> {
  const r = await fetch(`${BASE}${path}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`geckoterminal ${path}: http ${r.status}`);
  const j = (await r.json()) as { data?: unknown[] };
  if (!Array.isArray(j.data)) throw new Error(`geckoterminal ${path}: no data`);
  return j.data.map(mapPool).filter((p): p is PoolOut => p !== null);
}

const SOURCE = 'GeckoTerminal (geckoterminal.com), network elysium';

export async function readPools() {
  const seen = new Set<string>();
  const pools: PoolOut[] = [];
  for (let i = 1; i <= PAGES; i++) {
    for (const p of await page(`/pools?page=${i}&sort=h24_volume_usd_desc`)) {
      if (!seen.has(p.address)) {
        seen.add(p.address);
        pools.push(p);
      }
    }
  }
  return { source: SOURCE, pools };
}

export async function readNewPools() {
  return { source: SOURCE, pools: await page('/new_pools?page=1') };
}
