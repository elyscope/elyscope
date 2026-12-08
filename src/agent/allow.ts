/**
 * Owner buy approvals: the owner sends /allow <token> in Telegram (src/posting/commands.ts)
 * for a token the builder rules turned down only on score, repo match or account age.
 *
 * An approval lifts exactly those three checks of the real-builder gate, for that one
 * token, until it expires (ALLOW_HOURS). It never lifts the red flag, a LARP sign, a
 * Builders List flag, the on-chain checks, the 2x entry rule, the call-first rule or
 * any risk limit, and the project token is never bought. The agent loop and the send
 * function both read it (src/agent/buy.ts, src/sender.ts).
 */
import { db } from '../db.js';

export const ALLOW_HOURS = 24;

/** True while an unexpired owner approval exists for the token. */
export function ownerAllowed(token: string, nowSec: number): boolean {
  const r = db().prepare('select 1 from owner_allows where token = ? and expires_at > ?').get(token.toLowerCase(), nowSec);
  return r !== undefined;
}

export function setOwnerAllow(token: string, nowSec: number, by: string): { expiresAt: number } {
  const expiresAt = nowSec + ALLOW_HOURS * 3600;
  db()
    .prepare(
      `insert into owner_allows (token, allowed_at, expires_at, allowed_by) values (?, ?, ?, ?)
       on conflict(token) do update set allowed_at = excluded.allowed_at, expires_at = excluded.expires_at, allowed_by = excluded.allowed_by`,
    )
    .run(token.toLowerCase(), nowSec, expiresAt, by);
  return { expiresAt };
}
