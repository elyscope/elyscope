/** Reads of the scanner's signals table (phase 1 + 1b) for the agent. */
import { db } from '../db.js';
import type { SignalMeta } from './journal.js';
import { AGENT_PARAMS } from './params.js';

export interface SignalRow {
  token: string;
  name: string | null;
  symbol: string | null;
  scanned_at: number;
  onchain_status: string;
  onchain_score: number;
  onchain_reasons: string;
  github_url: string | null;
  builder_score: number | null;
  builder_verdict: string | null;
  builder_reasons: string | null;
  builder_checked_at: number | null;
  /** JSON builder facts; `evidence` feeds the real-builder gate. Optional for older callers. */
  builder_facts?: string | null;
  updated_at: number;
}

const COLUMNS = `s.token, s.name, s.symbol, s.scanned_at, s.onchain_status, s.onchain_score, s.onchain_reasons, s.github_url,
  s.builder_score, s.builder_verdict, s.builder_reasons, s.builder_checked_at, s.builder_facts, s.updated_at`;

/**
 * Fresh on-chain passes the agent has not traded in this mode yet, newest first.
 * Fresh = the first pass, the first builder verdict or the late confirmation is
 * at most maxAgeSec old (owner rule: buy when the call comes, never an old pass,
 * for example after a restart or a config change). The first two are set once
 * (src/db.ts triggers): a builder retry rewrites builder_checked_at, but it never
 * makes an old pass fresh.
 *
 * confirmed_at (src/builder/confirm.ts) is set once, when a re-check found the
 * project's own confirmation of the token AND a fresh on-chain re-check passed at
 * that moment (the scan is stored again then). A token the project confirms hours
 * after its launch therefore gets the same short buy window, counted from the
 * confirmation, never from the original pass, and its on-chain facts are as fresh
 * as a new pass's. Every other gate still applies (src/agent/buy.ts, src/sender.ts).
 */
export function candidateSignals(nowSec: number, dryRun: boolean, maxAgeSec: number = AGENT_PARAMS.signalMaxAgeSec): SignalRow[] {
  return db()
    .prepare(
      // Only on-chain PASS signals are buy candidates. Taking every recent signal let
      // the ~330 junk launches an hour fill all the slots and starve the rare pass
      // (seen live: the only pass of a 4 h window was never evaluated).
      `select ${COLUMNS} from signals s
       where max(coalesce(s.first_pass_at, s.scanned_at), coalesce(s.first_verdict_at, 0), coalesce(s.confirmed_at, 0),
                 coalesce((select a.allowed_at from owner_allows a where a.token = s.token and a.expires_at > ?), 0)) >= ?
         and s.onchain_status = 'pass'
         and not exists (select 1 from positions p where p.token = lower(s.token) and p.dry_run = ?)
       order by s.scanned_at desc
       limit ?`,
    )
    .all(nowSec, nowSec - maxAgeSec, dryRun ? 1 : 0, AGENT_PARAMS.maxCandidates) as SignalRow[];
}

export function signalByToken(token: string): SignalRow | undefined {
  return db()
    .prepare(`select ${COLUMNS} from signals s where s.token = ?`)
    .get(token.toLowerCase()) as SignalRow | undefined;
}

export function metaOf(sig: SignalRow | undefined, fallbackVerdict: string | null = null): SignalMeta {
  return {
    onchainScore: sig?.onchain_score ?? null,
    builderScore: sig?.builder_score ?? null,
    builderVerdict: sig?.builder_verdict ?? fallbackVerdict,
    githubUrl: sig?.github_url ?? null,
  };
}

/** A JSON string[] column, tolerant of bad data. */
export function parseReasons(json: string | null): string[] {
  try {
    const v: unknown = JSON.parse(json ?? '[]');
    return Array.isArray(v) ? v.map((x) => String(x)) : [];
  } catch {
    return [];
  }
}
