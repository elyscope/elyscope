/**
 * Bot commands over Telegram long polling (getUpdates, offset kept in kv).
 *
 * Public, for anyone in a private chat with the bot:
 *   /start            subscribe: every signal and call arrives here (idempotent)
 *   /stop             unsubscribe
 *   /help             the command list
 *   /perps off|on     mute or unmute the Hyperliquid perps posts (everything else stays)
 *
 * Owner only:
 *   /pause            PAUSED on: no new signal, call or recap posts, no new buys
 *   /resume           PAUSED off
 *   /kill             creates the KILL file (only a human removes it; there is no un-kill)
 *   /approve <id>     settlement 'pending_approval' -> 'approved'
 *   /status           DRY_RUN, POST_DRY_RUN, KILL, PAUSED, open positions, last scan time
 *
 * An owner command is accepted ONLY when the numeric from.id equals
 * TELEGRAM_OWNER_ID: not the chat id, not a username. From anyone else it is
 * never executed: it is logged, and in a private chat answered with the public
 * help. /resume and /approve loosen things, so they must also be recent (10
 * minutes); /kill and /pause always apply, however late they arrive.
 * Owner replies go to the owner's private chat only; answers to /start /stop
 * /help go to the chat that asked. Both are sent even while POST_DRY_RUN is on:
 * they are private answers, not posts.
 */
import { config } from '../config.js';
import { db, kvGet, kvSet, now } from '../db.js';
import { openPositionCount, parkedPositionCount } from '../ledger.js';
import { errMsg, logger } from '../log.js';
import { liveAllowedNow } from '../sender.js';
import { isKilled, isPaused, setPaused, tripKill } from '../state.js';
import { lastScanAt } from '../web/data.js';
import { perpsStatusLines } from '../perps/status.js';
import { ALLOW_HOURS, setOwnerAllow } from '../agent/allow.js';
import { setPerpsMuted, subscribe, unsubscribe, validChatId } from './subscribers.js';
import { botConfigured, getMe, getUpdates, sendMessage, type TgUpdate, type TgUser } from './telegram.js';
import { escapeHtml, fmtUnits } from './text.js';

const log = logger('commands');

export const OFFSET_KEY = 'telegram:update_offset';
export const LOOSEN_MAX_AGE_SEC = 600;

export interface ParsedCommand {
  cmd: string;
  args: string[];
  /** The @bot part of "/cmd@bot", lowercased, if any. */
  mention: string | null;
}

/** "/approve@ElyscopeBot 12" -> { cmd: 'approve', args: ['12'], mention: 'elyscopebot' }. Null if not a command. */
export function parseCommand(text: unknown): ParsedCommand | null {
  if (typeof text !== 'string') return null;
  const m = /^\/([A-Za-z_]{1,32})(?:@([A-Za-z0-9_]{3,64}))?(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!m) return null;
  return {
    cmd: m[1]!.toLowerCase(),
    args: (m[3] ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 5),
    mention: m[2] ? m[2].toLowerCase() : null,
  };
}

/** The configured owner id, when it is a plain positive integer. */
export function ownerId(): string | null {
  const id = config.telegram.ownerId?.trim();
  return id && /^[1-9]\d{0,19}$/.test(id) ? id : null;
}

/** True only for the owner's own user id (never a bot, never a chat id or a username). */
export function isOwner(from: TgUser | undefined): boolean {
  const owner = ownerId();
  if (!owner || !from || from.is_bot === true) return false;
  return typeof from.id === 'number' && Number.isSafeInteger(from.id) && from.id > 0 && String(from.id) === owner;
}

// ---------------------------------------------------------------------------
// commands

export interface CommandResult {
  ok: boolean;
  reply: string;
}

const yesNo = (b: boolean): string => (b ? 'yes' : 'no');

function ago(at: number): string {
  const s = Math.max(0, now() - at);
  if (s < 90) return `${s} s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 172800) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

function iso(at: number): string {
  return `${new Date(at * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

export function statusText(): string {
  let tradingLive = false;
  try {
    tradingLive = liveAllowedNow();
  } catch {
    tradingLive = false;
  }
  const killed = isKilled();
  const scan = lastScanAt();
  return [
    '<b>Elyscope status</b>',
    `DRY_RUN: ${tradingLive ? 'false, trading is LIVE' : 'true, no transaction is sent'}`,
    `POST_DRY_RUN: ${config.postDryRun ? 'true, posts are printed, not sent' : 'false, posts are sent'}`,
    `X posting: ${config.xEnabled ? 'enabled' : 'disabled'}`,
    `KILL: ${killed ? 'SET, every transaction is refused (only a human can remove the file)' : 'not set'}`,
    `PAUSED: ${yesNo(isPaused())}`,
    `Open positions: ${openPositionCount(false)} live, ${openPositionCount(true)} dry run`,
    `Parked positions: ${parkedPositionCount(false)} live, ${parkedPositionCount(true)} dry run (no slot, still wait for the take-profit)`,
    `Last scan: ${scan === null ? 'unknown' : `${iso(scan)} (${ago(scan)})`}`,
    ...perpsLines(),
  ].join('\n');
}

function perpsLines(): string[] {
  try {
    return ['', ...perpsStatusLines(now()).map((l) => escapeHtml(l))];
  } catch (err) {
    return ['', `Perps: status unreadable (${escapeHtml(errMsg(err))})`];
  }
}

interface SettlementRow {
  id: number;
  week: string;
  status: string;
  dry_run: number;
  profit_wei: string | null;
  buyback_wei: string | null;
  costs_wei: string | null;
  stays_wei: string | null;
}

function approve(args: string[]): CommandResult {
  const raw = args[0] ?? '';
  if (!/^\d{1,12}$/.test(raw) || Number(raw) <= 0) return { ok: false, reply: 'Usage: /approve &lt;settlementId&gt;' };
  const id = Number(raw);
  const row = db()
    .prepare('select id, week, status, dry_run, profit_wei, buyback_wei, costs_wei, stays_wei from settlements where id = ?')
    .get(id) as SettlementRow | undefined;
  if (!row) return { ok: false, reply: `No settlement #${id}.` };
  const label = `#${row.id}, week ${escapeHtml(row.week)}${row.dry_run ? ' (dry run)' : ''}`;
  if (row.status !== 'pending_approval') {
    return { ok: false, reply: `Settlement ${label} is ${escapeHtml(row.status)}: nothing to approve.` };
  }
  const r = db()
    .prepare(`update settlements set status = 'approved', approved_by = ? where id = ? and status = 'pending_approval'`)
    .run(`owner via telegram ${new Date().toISOString()}`, id);
  if (r.changes !== 1) return { ok: false, reply: `Settlement ${label} changed meanwhile: nothing approved.` };
  log.info('settlement approved', { id, week: row.week, dryRun: row.dry_run === 1 });
  return {
    ok: true,
    reply: [
      `Approved settlement ${label}.`,
      `Profit ${fmtUnits(row.profit_wei)} HYPE: buyback ${fmtUnits(row.buyback_wei)}, costs ${fmtUnits(row.costs_wei)}, stays ${fmtUnits(row.stays_wei)} HYPE.`,
      'The settlement job executes it on its next run.',
    ].join('\n'),
  };
}

interface AllowRow {
  symbol: string | null;
  onchain_status: string;
  onchain_score: number | null;
  builder_verdict: string | null;
  builder_score: number | null;
}

/**
 * /allow <token>: the owner lets the agent buy one token the builder rules turned down
 * on score, repo match or account age (src/agent/allow.ts). Refused for the project
 * token, a token never scanned, an on-chain non-pass, a red flag, or a Builders List
 * flag. Everything else (on-chain re-check, 2x entry, call first, limits) still applies.
 */
function allow(args: string[]): CommandResult {
  const raw = (args[0] ?? '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) return { ok: false, reply: 'Usage: /allow &lt;token address&gt;' };
  const token = raw.toLowerCase();
  if (config.token && token === config.token.toLowerCase()) return { ok: false, reply: 'That is the project token: the agent never trades it.' };
  const row = db()
    .prepare('select symbol, onchain_status, onchain_score, builder_verdict, builder_score from signals where token = ?')
    .get(token) as AllowRow | undefined;
  if (!row) return { ok: false, reply: 'Never scanned: nothing to allow.' };
  const name = row.symbol ? `$${escapeHtml(row.symbol)}` : token;
  if (row.onchain_status !== 'pass') return { ok: false, reply: `${name} did not pass on chain (${escapeHtml(row.onchain_status)}): not allowed.` };
  if (!row.builder_verdict) return { ok: false, reply: `${name}: the builder check is not stored yet. Try again in a minute.` };
  if (row.builder_verdict === 'red_flag') return { ok: false, reply: `${name} has a builder red flag: never bought, not even with /allow.` };
  const listed = db().prepare('select status from builders_list where token = ?').get(token) as { status: string } | undefined;
  if (listed && (listed.status === 'flagged' || listed.status === 'removed')) return { ok: false, reply: `${name} is ${listed.status} on the Builders List: not allowed.` };
  const t = now();
  setOwnerAllow(token, t, `owner via telegram ${new Date(t * 1000).toISOString()}`);
  log.warn('owner allowed a buy', { token, builderScore: row.builder_score });
  return {
    ok: true,
    reply: [
      `Allowed ${name} for ${ALLOW_HOURS} hours (builder ${escapeHtml(row.builder_verdict)}${row.builder_score !== null ? ` ${row.builder_score}` : ''}, on-chain ${row.onchain_score ?? '?'}).`,
      'The agent checks it on its next loop: fresh on-chain re-check, the 2x entry rule, the call first, every limit. It does not buy if any of those says no.',
    ].join('\n'),
  };
}

export const WELCOME = [
  '<b>Welcome to Elyscope</b>',
  'Elyscope watches every new token launch on Montra (Elysium), checks it on-chain and looks for a real builder on GitHub.',
  'Launches that pass become signals, and a risk-capped agent trades only those signals, with every call made public first.',
  '',
  'You will get every signal and call here. /stop to unsubscribe.',
  'Hyperliquid perps calls come here too: /perps off mutes them, /perps on brings them back.',
  '',
  'Public testing. Not financial advice.',
].join('\n');

export const ALREADY_SUBSCRIBED = 'You are already subscribed. You will get every signal and call here. /stop to unsubscribe.';
export const STOPPED = 'You are unsubscribed. No more signals or calls from Elyscope. /start to subscribe again.';
export const NOT_SUBSCRIBED = 'You are not subscribed. /start to get every signal and call here.';

export const PUBLIC_HELP = [
  '<b>Elyscope bot</b>',
  '/start: get every signal and call here',
  '/stop: unsubscribe',
  '/perps off: no Hyperliquid perps posts (/perps on: back on)',
  '/help: this list',
].join('\n');

export const PERPS_MUTED = 'Hyperliquid perps posts are off for you. Everything else still arrives. /perps on to get them again.';
export const PERPS_UNMUTED = 'Hyperliquid perps posts are on again. /perps off to mute them.';
export const PERPS_USAGE = 'Usage: /perps off (mute the Hyperliquid perps posts) or /perps on (get them again).';

const PUBLIC_COMMANDS: ReadonlySet<string> = new Set(['start', 'stop', 'help', 'perps']);

const HELP = [
  '<b>Owner commands</b>',
  '/status: switches, open positions, last scan, perps health',
  '/pause: stop new posts and buys (exits continue)',
  '/resume: undo /pause',
  '/kill: create the KILL file (only a human can remove it)',
  '/approve &lt;id&gt;: approve a pending settlement',
  '/allow &lt;token&gt;: let the agent buy one token the builder score rules turned down (24 h)',
].join('\n');

/** Runs one owner command. `ageSec` is how old the message is. */
export function runCommand(cmd: string, args: string[], ageSec: number): CommandResult {
  const tooOld = ageSec > LOOSEN_MAX_AGE_SEC;
  switch (cmd) {
    case 'pause':
      setPaused(true, 'telegram owner');
      log.warn('PAUSED by the owner');
      return { ok: true, reply: 'Paused. No new signal, call or recap posts and no new buys. Exits and alerts continue. /resume to continue.' };
    case 'resume':
      if (tooOld) return { ok: false, reply: 'That /resume is more than 10 minutes old, so it was ignored. Send it again.' };
      setPaused(false, 'telegram owner');
      log.warn('resumed by the owner');
      return {
        ok: true,
        reply: isKilled() ? 'Resumed, but KILL is still set: no transaction is sent until a human removes the KILL file.' : 'Resumed.',
      };
    case 'kill':
      tripKill('telegram /kill from the owner', 'telegram');
      log.error('KILL tripped by the owner');
      return {
        ok: isKilled(),
        reply: isKilled()
          ? 'KILL is set. Every transaction is refused, sells included. Only a human can remove the KILL file on the server.'
          : 'Could not create the KILL file. Check the server now.',
      };
    case 'approve':
      if (tooOld) return { ok: false, reply: 'That /approve is more than 10 minutes old, so it was ignored. Send it again.' };
      return approve(args);
    case 'allow':
      if (tooOld) return { ok: false, reply: 'That /allow is more than 10 minutes old, so it was ignored. Send it again.' };
      return allow(args);
    case 'status':
      return { ok: true, reply: statusText() };
    default:
      return { ok: false, reply: `Unknown command. ${HELP}` };
  }
}

/** /start, /stop, /help, /perps for anyone (the owner gets the owner list with /help too). */
export function runPublicCommand(cmd: string, chatId: number, owner: boolean, args: string[] = []): CommandResult {
  switch (cmd) {
    case 'start': {
      const r = subscribe(chatId);
      log.info('subscriber /start', { outcome: r });
      return { ok: true, reply: r === 'already' ? ALREADY_SUBSCRIBED : WELCOME };
    }
    case 'stop': {
      const r = unsubscribe(chatId);
      log.info('subscriber /stop', { outcome: r });
      return { ok: true, reply: r === 'stopped' ? STOPPED : NOT_SUBSCRIBED };
    }
    case 'help':
      return { ok: true, reply: owner ? `${PUBLIC_HELP}\n\n${HELP}` : PUBLIC_HELP };
    case 'perps': {
      const a = (args[0] ?? '').toLowerCase();
      if (a !== 'on' && a !== 'off') return { ok: false, reply: PERPS_USAGE };
      const r = setPerpsMuted(chatId, a === 'off');
      log.info('subscriber /perps', { outcome: r });
      if (r === 'not_subscribed') return { ok: false, reply: NOT_SUBSCRIBED };
      return { ok: true, reply: a === 'off' ? PERPS_MUTED : PERPS_UNMUTED };
    }
    default:
      return { ok: false, reply: PUBLIC_HELP };
  }
}

export interface HandleDeps {
  /** Owner replies (the owner's private chat). */
  reply: (html: string) => Promise<void>;
  /** Answers to the public commands, to the chat that asked. Default: sendMessage. */
  replyTo?: (chatId: string, html: string) => Promise<void>;
  botUsername?: string | null;
  nowSec?: number;
}

export type HandleOutcome =
  | { handled: false; reason: string }
  | { handled: true; command: string; ok: boolean };

async function safeReply(send: () => Promise<void>, command: string): Promise<void> {
  try {
    await send();
  } catch (err) {
    log.error('command reply failed', { command, error: errMsg(err) });
  }
}

/**
 * Applies one update: /start /stop /help for anyone in a private chat, owner
 * commands for the owner only; everything else is ignored (and logged).
 */
export async function handleUpdate(u: TgUpdate, deps: HandleDeps): Promise<HandleOutcome> {
  const m = u.message;
  if (!m || typeof m.text !== 'string') return { handled: false, reason: 'not a text message' };
  const parsed = parseCommand(m.text);
  if (!parsed) return { handled: false, reason: 'not a command' };
  if (parsed.mention && deps.botUsername && parsed.mention !== deps.botUsername.toLowerCase()) {
    return { handled: false, reason: 'addressed to another bot' };
  }
  const owner = isOwner(m.from);
  const isPrivate = m.chat?.type === 'private' && validChatId(m.chat.id) && m.from?.is_bot !== true;
  const replyTo = deps.replyTo ?? (async (chatId: string, html: string) => void (await sendMessage(chatId, html)));

  if (PUBLIC_COMMANDS.has(parsed.cmd)) {
    if (!isPrivate) return { handled: false, reason: 'public commands work in a private chat only' };
    const result = runPublicCommand(parsed.cmd, m.chat.id, owner, parsed.args);
    await safeReply(() => replyTo(String(m.chat.id), result.reply), parsed.cmd);
    return { handled: true, command: parsed.cmd, ok: result.ok };
  }

  if (!owner) {
    log.warn('ignored a command from someone who is not the owner', {
      command: parsed.cmd,
      fromId: m.from?.id ?? null,
      chatId: m.chat?.id ?? null,
      chatType: m.chat?.type ?? null,
    });
    // Never executed. In a private chat the sender gets the public help, nothing more.
    if (isPrivate) await safeReply(() => replyTo(String(m.chat.id), PUBLIC_HELP), parsed.cmd);
    return { handled: false, reason: 'not the owner' };
  }
  const ageSec = Math.max(0, (deps.nowSec ?? now()) - (Number(m.date) || 0));
  const result = runCommand(parsed.cmd, parsed.args, ageSec);
  log.info('owner command', { command: parsed.cmd, ok: result.ok, ageSec });
  await safeReply(() => deps.reply(result.reply), parsed.cmd);
  return { handled: true, command: parsed.cmd, ok: result.ok };
}

// ---------------------------------------------------------------------------
// polling

let botUsername: string | null = null;
let botUsernameAt = 0;

async function ourUsername(): Promise<string | null> {
  if (botUsername || Date.now() - botUsernameAt < 300_000) return botUsername;
  botUsernameAt = Date.now();
  try {
    botUsername = (await getMe()).username ?? null;
  } catch (err) {
    log.warn('getMe failed', { error: errMsg(err) });
  }
  return botUsername;
}

export async function replyToOwner(html: string): Promise<void> {
  const owner = ownerId();
  if (!owner) return;
  if (config.postDryRun) process.stdout.write(`\n[owner reply]\n${html}\n[end of owner reply]\n\n`);
  await sendMessage(owner, html);
}

/** One long poll: applies every update and stores the next offset after each one. Returns how many it saw. */
export async function pollCommandsOnce(
  opts: { timeoutSec?: number; signal?: AbortSignal; reply?: HandleDeps['reply']; replyTo?: HandleDeps['replyTo'] } = {},
): Promise<number> {
  if (!botConfigured()) return 0;
  const saved = kvGet(OFFSET_KEY);
  const offset = saved && /^\d+$/.test(saved) ? Number(saved) : null;
  const updates = await getUpdates(offset, opts.timeoutSec ?? 25, opts.signal);
  const username = await ourUsername();
  let n = 0;
  for (const u of updates) {
    if (typeof u?.update_id !== 'number' || !Number.isSafeInteger(u.update_id)) continue;
    try {
      await handleUpdate(u, { reply: opts.reply ?? replyToOwner, replyTo: opts.replyTo, botUsername: username });
    } catch (err) {
      log.error('update failed', { updateId: u.update_id, error: errMsg(err) });
    }
    kvSet(OFFSET_KEY, String(u.update_id + 1));
    n += 1;
  }
  return n;
}
