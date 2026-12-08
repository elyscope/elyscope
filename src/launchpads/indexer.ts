/**
 * The launchpad indexer: reads the launch events of every source in
 * src/launchpads/registry.ts from the Elysium RPC and stores them in
 * pad_launches. Runs inside the jobs service (one bounded pass per tick); the
 * web process only reads the table.
 *
 * Per source a cursor (kv launchpads:cursor:<source id>) holds the last block
 * fully read. A pass starts at the cursor (or the source's start block), reads
 * one block range per call and moves the cursor only after the rows are stored.
 * The range starts wide (the RPC answers up to 10000 logs per call), is halved
 * when the node refuses it and grows again while answers are small. A 429 or
 * "rate limit" answer stops the pass and waits a minute. Then it fills names,
 * symbols and block times that the events did not carry, a few per pass.
 *
 * Read-only: no key, no wallet, no transaction. RPC errors are logged and the
 * pass simply ends; nothing here throws on a network problem.
 */
import { createPublicClient, erc20Abi, fallback, http, type Address } from 'viem';
import { elysium } from '../chain.js';
import { config } from '../config.js';
import { db, kvGet, kvSet, now } from '../db.js';
import { errMsg, logger } from '../log.js';
import { cleanText, decodeLaunch, type DecodedLaunch, type RawLog } from './decode.js';
import { allSources, type LaunchSource } from './registry.js';

const log = logger('launchpads');

export const MAX_SPAN = 2_000_000;
export const MIN_SPAN = 2_000;
/** Blocks behind the head the indexer stays (Elysium makes about 10 blocks a second). */
export const CONFIRMATIONS = 20;
const BACKOFF_SEC = 60;
const META_PER_PASS = 40;
const META_MAX_TRIES = 3;

export interface IndexerDeps {
  latestBlock(): Promise<number>;
  getLogs(q: { address: string; topic0: string; fromBlock: number; toBlock: number }): Promise<RawLog[]>;
  /**
   * name() and symbol() of each token that could be read; a field the token does not answer is null.
   * A token missing from the map was not read (network problem) and is tried again later.
   */
  readMeta(tokens: string[]): Promise<Map<string, { name: string | null; symbol: string | null }>>;
  blockTime(block: number): Promise<number | null>;
  nowMs(): number;
  sleep(ms: number): Promise<void>;
}

export interface IndexReport {
  calls: number;
  inserted: number;
  sources: number;
  caughtUp: number;
  metaFilled: number;
  timesFilled: number;
  stoppedBy: 'done' | 'budget' | 'rate_limit' | 'backoff' | 'error';
}

const cursorKey = (id: string) => `launchpads:cursor:${id}`;
const spanKey = (id: string) => `launchpads:span:${id}`;
const BACKOFF_KEY = 'launchpads:backoff_until';
/** Set once a source has read up to the chain head: its backfill is done. */
export const liveKey = (id: string) => `launchpads:live:${id}`;

function markLive(id: string): void {
  if (kvGet(liveKey(id)) !== '1') kvSet(liveKey(id), '1');
}

/** The message of an error with the details of every cause (viem puts the node's answer in `details`). */
function errText(e: unknown): string {
  const parts: string[] = [];
  let cur: unknown = e;
  for (let i = 0; i < 6 && cur; i++) {
    parts.push(errMsg(cur));
    const d = (cur as { details?: unknown }).details;
    if (typeof d === 'string') parts.push(d);
    cur = (cur as { cause?: unknown }).cause;
  }
  return parts.join(' | ');
}

export function isRateLimit(e: unknown): boolean {
  return /\b429\b|rate.?limit|too many requests/i.test(errText(e));
}

export function isTooWide(e: unknown): boolean {
  return !isRateLimit(e) && /logs? count limit|too many (logs|results)|block range|narrow|-32005|response size/i.test(errText(e));
}

/** Stores decoded launches; an already known token is left as it is. Returns how many were new. */
export function storeLaunches(launchpad: string, source: Pick<LaunchSource, 'id' | 'address'>, rows: DecodedLaunch[], at: number = now()): number {
  const ins = db().prepare(
    `insert or ignore into pad_launches (token, launchpad, source, contract, creator, pool_id, name, symbol, block_number, tx_hash, log_index, launched_at, first_seen_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  let n = 0;
  db()
    .transaction(() => {
      for (const r of rows) {
        n += ins.run(r.token, launchpad, source.id, source.address.toLowerCase(), r.creator, r.poolId, r.name, r.symbol, r.blockNumber, r.txHash, r.logIndex, r.launchedAt, at).changes;
      }
    })
    .immediate();
  return n;
}

function readSpan(id: string): number {
  const v = Number(kvGet(spanKey(id)));
  return Number.isFinite(v) && v >= MIN_SPAN && v <= MAX_SPAN ? v : MAX_SPAN;
}

/** One bounded pass over every source. */
export async function indexLaunchpads(deps: IndexerDeps, budgetMs = 12_000): Promise<IndexReport> {
  const start = deps.nowMs();
  const report: IndexReport = { calls: 0, inserted: 0, sources: 0, caughtUp: 0, metaFilled: 0, timesFilled: 0, stoppedBy: 'done' };
  const backoff = Number(kvGet(BACKOFF_KEY) ?? 0);
  if (Number.isFinite(backoff) && Math.floor(deps.nowMs() / 1000) < backoff) {
    report.stoppedBy = 'backoff';
    return report;
  }
  const overBudget = () => deps.nowMs() - start > budgetMs;
  const rateLimited = (e: unknown) => {
    kvSet(BACKOFF_KEY, String(Math.floor(deps.nowMs() / 1000) + BACKOFF_SEC));
    log.warn('rpc rate limit: pausing the launchpad indexer', { error: errMsg(e), pauseSec: BACKOFF_SEC });
    report.stoppedBy = 'rate_limit';
  };

  let head: number;
  try {
    head = (await deps.latestBlock()) - CONFIRMATIONS;
    report.calls += 1;
  } catch (e) {
    if (isRateLimit(e)) rateLimited(e);
    else {
      log.warn('latest block read failed', { error: errMsg(e) });
      report.stoppedBy = 'error';
    }
    return report;
  }

  const sources = allSources();
  report.sources = sources.length;
  // Round robin: each source gets one range per round, so a long backfill does not starve the others.
  const pending = new Set(sources.map((s) => s.id));
  while (pending.size) {
    for (const s of sources) {
      if (!pending.has(s.id)) continue;
      if (overBudget()) {
        report.stoppedBy = 'budget';
        return finish();
      }
      const saved = Number(kvGet(cursorKey(s.id)));
      const from = Number.isFinite(saved) && saved >= s.startBlock ? saved + 1 : s.startBlock;
      if (from > head) {
        pending.delete(s.id);
        report.caughtUp += 1;
        markLive(s.id);
        continue;
      }
      const span = readSpan(s.id);
      const to = Math.min(head, from + span - 1);
      let logs: RawLog[];
      try {
        report.calls += 1;
        logs = await deps.getLogs({ address: s.address, topic0: s.topic0, fromBlock: from, toBlock: to });
      } catch (e) {
        if (isRateLimit(e)) {
          rateLimited(e);
          return finish();
        }
        if (isTooWide(e) && span > MIN_SPAN) {
          kvSet(spanKey(s.id), String(Math.max(MIN_SPAN, Math.floor(span / 4))));
          continue;
        }
        log.warn('launch log read failed', { source: s.id, from, to, error: errMsg(e) });
        pending.delete(s.id);
        continue;
      }
      const rows: DecodedLaunch[] = [];
      for (const l of logs) {
        const r = decodeLaunch(s, l);
        if (r) rows.push(r);
      }
      report.inserted += storeLaunches(s.launchpad, s, rows);
      kvSet(cursorKey(s.id), String(to));
      if (logs.length < 2_000 && span < MAX_SPAN) kvSet(spanKey(s.id), String(Math.min(MAX_SPAN, span * 2)));
      if (to >= head) {
        pending.delete(s.id);
        report.caughtUp += 1;
        markLive(s.id);
      }
      await deps.sleep(150);
    }
  }
  return finish();

  async function finish(): Promise<IndexReport> {
    if (report.stoppedBy === 'rate_limit') return report;
    try {
      await fillMeta();
      await fillTimes();
    } catch (e) {
      if (isRateLimit(e)) rateLimited(e);
      else log.warn('launch details read failed', { error: errMsg(e) });
    }
    return report;
  }

  async function fillMeta(): Promise<void> {
    const rows = db()
      .prepare(`select token from pad_launches where (name is null or symbol is null) and meta_tries < ? order by block_number desc limit ?`)
      .all(META_MAX_TRIES, META_PER_PASS) as Array<{ token: string }>;
    if (!rows.length || overBudget()) return;
    report.calls += 1;
    const meta = await deps.readMeta(rows.map((r) => r.token));
    const upd = db().prepare(`update pad_launches set name = coalesce(name, ?), symbol = coalesce(symbol, ?), meta_tries = meta_tries + 1 where token = ?`);
    db()
      .transaction(() => {
        for (const r of rows) {
          // A token left out of the answer was not read (a network problem): no try is counted.
          const m = meta.get(r.token);
          if (!m) continue;
          upd.run(m.name, m.symbol, r.token);
          if (m.name || m.symbol) report.metaFilled += 1;
        }
      })
      .immediate();
  }

  async function fillTimes(): Promise<void> {
    const blocks = db().prepare(`select distinct block_number b from pad_launches where launched_at is null order by b desc limit 20`).all() as Array<{ b: number }>;
    for (const { b } of blocks) {
      if (overBudget()) return;
      report.calls += 1;
      const t = await deps.blockTime(b);
      if (t === null) continue;
      report.timesFilled += db().prepare('update pad_launches set launched_at = ? where block_number = ? and launched_at is null').run(t, b).changes;
    }
  }
}

/** The real dependencies: the configured Elysium RPCs, with JSON-RPC batching for the name and symbol reads. */
export function rpcDeps(): IndexerDeps {
  const transport = (urls: string[]) => fallback(urls.map((url) => http(url, { timeout: 30_000, retryCount: 1, retryDelay: 1_000, batch: { batchSize: 40, wait: 20 } })));
  const client = createPublicClient({ chain: elysium, transport: transport(config.rpcUrls) });
  // Log reads go to the public nodes first: they answer whole-chain ranges (up to 10000 logs per call),
  // where a keyed provider may cap the block range per call. The keyed one stays as the last fallback.
  const isKeyed = (u: string) => /alchemy\.com/i.test(u);
  const logUrls = [...config.rpcUrls.filter((u) => !isKeyed(u)), ...config.rpcUrls.filter(isKeyed)];
  const logClient = createPublicClient({ chain: elysium, transport: transport(logUrls) });
  const hex = (n: number) => `0x${n.toString(16)}` as const;
  return {
    latestBlock: async () => Number(await client.getBlockNumber({ cacheTime: 0 })),
    getLogs: async (q) =>
      (await logClient.request({
        method: 'eth_getLogs',
        params: [{ address: q.address as Address, topics: [q.topic0 as `0x${string}`], fromBlock: hex(q.fromBlock), toBlock: hex(q.toBlock) }],
      })) as unknown as RawLog[],
    readMeta: async (tokens) => {
      // Small sequential groups: a wide burst of calls gets answered with rate-limit errors per call.
      const out = new Map<string, { name: string | null; symbol: string | null }>();
      const read = async (address: string, functionName: 'name' | 'symbol'): Promise<string | null | undefined> => {
        try {
          return cleanText(await client.readContract({ address: address as Address, abi: erc20Abi, functionName }));
        } catch (e) {
          if (isRateLimit(e)) throw e;
          // A revert means the token does not answer: null. Anything else (timeout, node error): undefined, retried later.
          return /revert|returned no data/i.test(errText(e)) ? null : undefined;
        }
      };
      for (let i = 0; i < tokens.length; i += 3) {
        const group = tokens.slice(i, i + 3);
        const res = await Promise.all(group.map(async (t) => [t, await read(t, 'name'), await read(t, 'symbol')] as const));
        for (const [t, name, symbol] of res) if (name !== undefined && symbol !== undefined) out.set(t, { name, symbol });
        await new Promise((r) => setTimeout(r, 250));
      }
      return out;
    },
    blockTime: async (b) => {
      const blk = await client.getBlock({ blockNumber: BigInt(b) });
      const t = Number(blk.timestamp);
      return t > 0 ? t : null;
    },
    nowMs: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

let deps: IndexerDeps | null = null;

/** The jobs service step: one bounded pass with the real RPC. */
export async function runLaunchpadIndexer(budgetMs = 12_000): Promise<IndexReport> {
  deps ??= rpcDeps();
  const r = await indexLaunchpads(deps, budgetMs);
  if (r.inserted || r.metaFilled || r.stoppedBy === 'rate_limit') log.info('launchpad pass', { ...r });
  return r;
}
