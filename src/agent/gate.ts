/**
 * The GitHub / builder buy gate (phase 3a step c). Pure: no I/O.
 *
 *   red_flag      never buys; no flag can override it
 *   none, unknown no buy, unless risk.buyWithoutGithub, then risk.noGithubSizePct of the max size
 *   weak          risk.weakBuilderSizePct of the max size
 *   ok            100%
 *   missing       wait: never buy before the builder check is stored
 *
 * The send function enforces the same gate again (src/sender.ts checkTradeBuy).
 */
import type { Risk } from '../risk.js';

export const BUILDER_VERDICTS = ['ok', 'weak', 'none', 'unknown', 'red_flag'] as const;
export type BuilderVerdict = (typeof BUILDER_VERDICTS)[number];

export type GateRisk = Pick<Risk, 'buyWithoutGithub' | 'noGithubSizePct' | 'weakBuilderSizePct'>;

export type GateDecision =
  | { buy: true; verdict: BuilderVerdict; sizePct: number; cut: boolean; reason: string }
  | { buy: false; verdict: BuilderVerdict | null; wait: boolean; reason: string };

export function isBuilderVerdict(v: unknown): v is BuilderVerdict {
  return typeof v === 'string' && (BUILDER_VERDICTS as readonly string[]).includes(v);
}

function sized(verdict: BuilderVerdict, pct: number, why: string): GateDecision {
  if (!(pct > 0)) {
    return { buy: false, verdict, wait: false, reason: `builder ${verdict}: size is 0% (${why}), no buy` };
  }
  const sizePct = Math.min(pct, 100);
  return {
    buy: true,
    verdict,
    sizePct,
    cut: sizePct < 100,
    reason: sizePct < 100 ? `builder ${verdict}: size cut to ${sizePct}% (${why})` : `builder ${verdict}: full size (${why})`,
  };
}

export function builderGate(verdict: string | null | undefined, risk: GateRisk): GateDecision {
  if (verdict === null || verdict === undefined || verdict === '') {
    return { buy: false, verdict: null, wait: true, reason: 'waiting for the builder check: never buy before it is stored' };
  }
  if (!isBuilderVerdict(verdict)) {
    return { buy: false, verdict: null, wait: false, reason: `unrecognized builder verdict "${verdict}": no buy` };
  }
  switch (verdict) {
    case 'red_flag':
      return { buy: false, verdict, wait: false, reason: 'builder red_flag: never buy' };
    case 'none':
    case 'unknown':
      if (!risk.buyWithoutGithub) {
        return { buy: false, verdict, wait: false, reason: `builder ${verdict}: no buy while buyWithoutGithub is off` };
      }
      return sized(verdict, risk.noGithubSizePct, 'buyWithoutGithub is on, noGithubSizePct');
    case 'weak':
      return sized(verdict, risk.weakBuilderSizePct, 'weakBuilderSizePct');
    case 'ok':
      return { buy: true, verdict, sizePct: 100, cut: false, reason: 'builder ok: full size' };
  }
}

// ---------------------------------------------------------------------------
// The real-builder gate (owner rule 2026-12-07: "just buy real builder tokens").
// On top of the verdict gate above: the agent buys only when the builder score
// is at least builders.buyMinScore, the repo clearly belongs to the project
// (strong match), the GitHub owner account is at least buyMinAccountAgeDays
// old, it is not a fork without real own work, and the builder is not flagged
// or removed on the Builders List, and shows no LARP sign (src/builder/larp.ts).
// Pure; the send function checks it again.

export interface RealBuilderInput {
  verdict: string | null;
  score: number | null;
  /** signals.builder_facts (JSON); its `evidence` is written by src/builder/index.ts. */
  facts: string | null;
  /** The Builders List status, null when the token is not listed. */
  list: { status: string; reason: string | null } | null;
  /** An unexpired owner approval (/allow, src/agent/allow.ts): lifts the score, repo match and account age checks only. */
  ownerAllowed?: boolean;
}

export interface RealBuilderRules {
  buyMinScore: number;
  buyRequireStrongMatch: boolean;
  buyMinAccountAgeDays: number;
  /** How long after the launch an unconfirmed token is re-checked (src/builder/confirm.ts); only for the reason text. */
  confirmWindowHours?: number;
}

export type RealBuilderDecision = { ok: true; reason: string } | { ok: false; reason: string };

interface StoredEvidence {
  strongMatch?: unknown;
  tokenLink?: unknown;
  strongWhy?: unknown;
  ownerCreatedAt?: unknown;
  ownerType?: unknown;
  forkOk?: unknown;
  larp?: unknown;
}

function storedEvidence(facts: string | null): StoredEvidence | null {
  try {
    const v = JSON.parse(facts ?? 'null') as { evidence?: unknown } | null;
    return v && typeof v.evidence === 'object' && v.evidence !== null ? (v.evidence as StoredEvidence) : null;
  } catch {
    return null;
  }
}

const DAY = 86_400;

/** "12 days", "5 months", "2 years". */
function age(sec: number): string {
  const d = Math.floor(sec / DAY);
  if (d < 60) return `${d} day${d === 1 ? '' : 's'}`;
  if (d < 730) return `${Math.floor(d / 30)} months`;
  return `${Math.floor(d / 365)} years`;
}

/** "the project has not confirmed this token yet ...": the gate reason for a token only its own links tie to the repo. */
export function notConfirmedReason(windowHours: number | undefined): string {
  const base = 'the project has not confirmed this token yet (neither its repo nor its website names it)';
  if (windowHours === undefined || !(windowHours > 0)) return base;
  const h = Number.isInteger(windowHours) ? String(windowHours) : windowHours.toFixed(1);
  return `${base}; checked again for ${h} hour${windowHours === 1 ? '' : 's'} after launch`;
}

export function realBuilderGate(i: RealBuilderInput, rules: RealBuilderRules, nowSec: number): RealBuilderDecision {
  const no = (why: string): RealBuilderDecision => ({ ok: false, reason: `Not bought: ${why}` });
  if (i.list && (i.list.status === 'flagged' || i.list.status === 'removed')) {
    return no(`builder ${i.list.status} on the Builders List${i.list.reason ? ` (${i.list.reason})` : ''}`);
  }
  const ev0 = storedEvidence(i.facts);
  // A LARP is never bought (it is a red flag too; said here in its own words).
  if (ev0 && typeof ev0.larp === 'string' && ev0.larp) return no(ev0.larp);
  const parts: string[] = [];
  if (i.ownerAllowed) {
    if (ev0 && ev0.forkOk === false) return no('a fork without real own work');
    return { ok: true, reason: `approved by the owner (/allow)${i.score !== null && Number.isFinite(i.score) ? `: builder score ${i.score}` : ''}` };
  }
  if (rules.buyMinScore > 0) {
    if (i.score === null || !Number.isFinite(i.score)) return no('no verified builder score');
    if (i.score < rules.buyMinScore) return no(`builder score ${i.score} is under ${rules.buyMinScore}`);
    parts.push(`score ${i.score}`);
  }
  const ev = storedEvidence(i.facts);
  if (rules.buyRequireStrongMatch) {
    if (!ev || ev.strongMatch !== true) {
      // The repo fits, but only the token points at it: the project itself has not confirmed this token.
      if (ev && ev.tokenLink === 'claimed') return no(notConfirmedReason(rules.confirmWindowHours));
      return no('repo does not name the project');
    }
    const why = Array.isArray(ev.strongWhy) && typeof ev.strongWhy[0] === 'string' ? ev.strongWhy[0] : 'the repo matches the project';
    parts.push(why);
  }
  if (rules.buyMinAccountAgeDays > 0) {
    const created = ev && typeof ev.ownerCreatedAt === 'string' ? Date.parse(ev.ownerCreatedAt) : NaN;
    if (!Number.isFinite(created)) return no('GitHub account age unknown');
    const sec = nowSec - Math.floor(created / 1000);
    if (sec < rules.buyMinAccountAgeDays * DAY) return no(`GitHub account only ${age(Math.max(0, sec))} old (needs ${rules.buyMinAccountAgeDays} days)`);
    parts.push(`GitHub ${ev?.ownerType === 'org' ? 'organisation' : 'account'} ${age(sec)} old`);
  }
  if (ev && ev.forkOk === false) return no('a fork without real own work');
  return { ok: true, reason: `verified real builder${parts.length ? `: ${parts.join(', ')}` : ''}` };
}
