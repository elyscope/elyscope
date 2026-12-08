/**
 * Protocols and total value locked on Elysium from DefiLlama's free API.
 * DefiLlama calls the chain "Elysium" in /v2/chains and "Elysium Kinetiq" in each
 * protocol's chainTvls (checked 2026-12-08; "Elysium Blockchain" is a different chain).
 */
const CHAIN = 'Elysium';
const PROTOCOL_CHAIN = 'Elysium Kinetiq';

async function get<T>(url: string): Promise<T> {
  const r = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`defillama ${new URL(url).pathname}: http ${r.status}`);
  return (await r.json()) as T;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export async function readProtocols() {
  const [chains, history, protocols] = await Promise.all([
    get<Array<{ name?: string; tvl?: unknown }>>('https://api.llama.fi/v2/chains'),
    get<Array<{ date?: unknown; tvl?: unknown }>>(`https://api.llama.fi/v2/historicalChainTvl/${CHAIN}`).catch(() => []),
    get<Array<Record<string, unknown>>>('https://api.llama.fi/protocols'),
  ]);
  const chain = chains.find((c) => c.name === CHAIN);
  const list = protocols
    .map((p) => {
      const tvl = num((p.chainTvls as Record<string, unknown> | undefined)?.[PROTOCOL_CHAIN]);
      if (tvl === null) return null;
      return {
        name: typeof p.name === 'string' ? p.name.slice(0, 60) : null,
        slug: typeof p.slug === 'string' ? p.slug.slice(0, 60) : null,
        category: typeof p.category === 'string' ? p.category.slice(0, 40) : null,
        tvlUsd: tvl,
        url: typeof p.slug === 'string' ? `https://defillama.com/protocol/${encodeURIComponent(p.slug)}` : null,
      };
    })
    .filter((p): p is NonNullable<typeof p> => p !== null)
    .sort((a, b) => b.tvlUsd - a.tvlUsd);
  return {
    source: 'DefiLlama (defillama.com)',
    totalTvlUsd: num(chain?.tvl),
    tvlHistory: history.map((h) => ({ date: num(h.date), tvlUsd: num(h.tvl) })).filter((h) => h.date !== null && h.tvlUsd !== null).slice(-90),
    count: list.length,
    protocols: list,
  };
}
