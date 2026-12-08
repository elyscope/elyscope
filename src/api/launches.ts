/**
 * The unified Elysium launch feed for /api/v1/elysium/launches and the
 * launchpad overview for /api/v1/elysium/launchpads. Read-only: it only reads
 * pad_launches (written by the jobs service, src/launchpads/indexer.ts), the
 * scanner's launches and signals tables, and the indexer cursors in kv.
 *
 * Montra launches come from the scanner's own table (only those with a block
 * number, so the feed can page by block). Every other launchpad comes from
 * pad_launches. Unknown values stay null, never 0.
 */
import { addressUrl, txUrl } from '../chain.js';
import { db, kvGet, now } from '../db.js';
import { LAUNCHPADS, launchpadById } from '../launchpads/registry.js';
import { shownOnchainScore } from '../web/data.js';

const MONTRA_FACTORY = '0x38d3ef3a06d18fa3286fb5deafe611be725fcd15';

export interface FeedQuery {
  launchpad: string | null;
  limit: number;
  /** Page cursor "<block>-<logIndex>": only launches before that position. */
  before: { block: number; logIndex: number } | null;
}

/** "<block>-<logIndex>" as a cursor, or null when it is not one. */
export function parseCursor(v: string | null): FeedQuery['before'] {
  if (v === null) return null;
  const m = /^(\d{1,12})-(\d{1,6})$/.exec(v);
  if (!m) return null;
  return { block: Number(m[1]), logIndex: Number(m[2]) };
}

interface FeedRow {
  token: string;
  launchpad: string;
  creator: string | null;
  launched_at: number | null;
  block_number: number;
  log_index: number;
  tx_hash: string | null;
  pool_id: string | null;
  name: string | null;
  symbol: string | null;
  graduated_at: number | null;
  dex_pool: string | null;
  contract: string | null;
}

interface ScanRow {
  token: string;
  onchain_status: string;
  onchain_score: number | null;
  onchain_reasons: string;
  builder_verdict: string | null;
  builder_score: number | null;
}

function firstReason(json: string): string | undefined {
  try {
    const a = JSON.parse(json) as unknown;
    return Array.isArray(a) && typeof a[0] === 'string' ? a[0] : undefined;
  } catch {
    return undefined;
  }
}

function scans(tokens: string[]): Map<string, ScanRow> {
  const out = new Map<string, ScanRow>();
  if (!tokens.length) return out;
  const rows = db()
    .prepare(
      `select token, onchain_status, onchain_score, onchain_reasons, builder_verdict, builder_score from signals
       where token in (select value from json_each(?))`,
    )
    .all(JSON.stringify(tokens)) as ScanRow[];
  for (const r of rows) out.set(r.token.toLowerCase(), r);
  return out;
}

const FEED_SQL = `
  select * from (
    select p.token, p.launchpad, p.creator, p.launched_at, p.block_number, p.log_index, p.tx_hash, p.pool_id,
           p.name, p.symbol, p.graduated_at, p.dex_pool, p.contract
      from pad_launches p
    union all
    select l.token, 'montra', l.creator, coalesce(l.launched_at, l.first_seen_at), l.block_number, coalesce(l.log_index, 0), l.tx_hash, l.pool_id,
           s.name, s.symbol, null, null, '${MONTRA_FACTORY}'
      from launches l left join signals s on s.token = l.token
     where l.block_number is not null
  ) f
  where (@pad is null or f.launchpad = @pad)
    and (@block is null or f.block_number < @block or (f.block_number = @block and f.log_index < @idx))
  order by f.block_number desc, f.log_index desc, f.token asc
  limit @limit`;

export function launchFeedJson(q: FeedQuery) {
  const rows = db()
    .prepare(FEED_SQL)
    .all({ pad: q.launchpad, block: q.before?.block ?? null, idx: q.before?.logIndex ?? null, limit: q.limit }) as FeedRow[];
  const scanned = scans(rows.map((r) => r.token.toLowerCase()));
  const launches = rows.map((r) => {
    const pad = launchpadById(r.launchpad);
    const token = r.token.toLowerCase();
    const s = scanned.get(token);
    return {
      launchpad: r.launchpad,
      launchpadName: pad?.name ?? r.launchpad,
      token,
      name: r.name,
      symbol: r.symbol,
      creator: r.creator,
      launchedAt: r.launched_at,
      block: r.block_number,
      tx: r.tx_hash,
      contract: r.contract,
      poolId: r.pool_id,
      graduatedAt: r.graduated_at,
      dexPool: r.dex_pool,
      scan: s
        ? {
            status: s.onchain_status,
            score: shownOnchainScore(s.onchain_status, s.onchain_score, firstReason(s.onchain_reasons)),
            builder: s.builder_verdict,
            builderScore: s.builder_score,
            details: `/api/v1/tokens/${token}`,
          }
        : null,
      links: {
        explorer: addressUrl(token),
        tx: r.tx_hash ? txUrl(r.tx_hash) : null,
        launchpad: pad?.tokenUrl ? pad.tokenUrl(token) : null,
        geckoterminal: `https://www.geckoterminal.com/elysium/tokens/${token}`,
      },
    };
  });
  const last = rows[rows.length - 1];
  return {
    launchpad: q.launchpad ?? 'all',
    count: launches.length,
    nextBefore: last && rows.length === q.limit ? `${last.block_number}-${last.log_index}` : null,
    launches,
  };
}

interface CountRow {
  launchpad: string;
  total: number;
  h1: number;
  h24: number;
  d7: number;
  latest: number | null;
}

export function launchpadsJson() {
  const t = now();
  const args = { h1: t - 3600, h24: t - 86_400, d7: t - 7 * 86_400 };
  const counts = new Map<string, CountRow>();
  const padRows = db()
    .prepare(
      `select launchpad, count(*) total, coalesce(sum(launched_at >= @h1), 0) h1, coalesce(sum(launched_at >= @h24), 0) h24,
              coalesce(sum(launched_at >= @d7), 0) d7, max(launched_at) latest
         from pad_launches group by launchpad`,
    )
    .all(args) as CountRow[];
  for (const r of padRows) counts.set(r.launchpad, r);
  const m = db()
    .prepare(
      `select 'montra' launchpad, count(*) total, coalesce(sum(t >= @h1), 0) h1, coalesce(sum(t >= @h24), 0) h24, coalesce(sum(t >= @d7), 0) d7, max(t) latest
         from (select coalesce(launched_at, first_seen_at) t from launches where block_number is not null)`,
    )
    .get(args) as CountRow;
  counts.set('montra', m);

  const launchpads = LAUNCHPADS.map((p) => {
    const c = counts.get(p.id);
    const sources = p.sources.map((s) => {
      const cur = Number(kvGet(`launchpads:cursor:${s.id}`));
      return {
        address: s.address,
        label: s.label,
        event: s.topic0,
        startBlock: s.startBlock,
        indexedToBlock: Number.isFinite(cur) && cur > 0 ? cur : null,
        backfillDone: kvGet(`launchpads:live:${s.id}`) === '1',
      };
    });
    const indexed = sources.map((s) => s.indexedToBlock);
    return {
      id: p.id,
      name: p.name,
      site: p.site,
      evidence: p.evidence,
      coverage: p.sources.length ? 'every launch of the contracts listed here, read from the chain by Elyscope' : 'the launches the Elyscope scanner has seen (it also scores them)',
      contracts: [...sources.map((s) => ({ role: s.label, address: s.address })), ...(p.otherContracts ?? [])],
      sources,
      // The block every source has been read up to (the slowest one); null while any is still waiting for its first read.
      indexedToBlock: p.sources.length ? (indexed.every((b): b is number => b !== null) ? Math.min(...indexed) : null) : null,
      // False while the first read of the history is still running: the counts below are not complete yet.
      backfillDone: p.sources.length ? sources.every((s) => s.backfillDone) : true,
      launches: {
        total: c?.total ?? 0,
        last1h: c?.h1 ?? 0,
        last24h: c?.h24 ?? 0,
        last7d: c?.d7 ?? 0,
        latestAt: c?.latest ?? null,
      },
    };
  });
  return { count: launchpads.length, launchpads };
}
