/**
 * Owner commands: accepted only when the numeric from.id equals
 * TELEGRAM_OWNER_ID. Fetch is mocked; nothing leaves the machine.
 */
import { existsSync, rmSync } from 'node:fs';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => {
  const tag = `${process.pid}-${Date.now()}`;
  process.env.KILL_FILE = `/tmp/elyscope-commands-test-KILL-${tag}`;
  return { kill: process.env.KILL_FILE, tg: '987654321:FAKE_command_bot_token_for_tests' };
});

vi.mock('../../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config.js')>();
  return {
    ...actual,
    config: { ...actual.config, telegram: { chatId: '@elyscope_test', ownerId: '424242' } },
    secrets: { ...actual.secrets, telegramBotToken: fake.tg },
  };
});

import { db, kvGet, now, useTestDb } from '../../src/db.js';
import { handleUpdate, isOwner, OFFSET_KEY, parseCommand, pollCommandsOnce, statusText } from '../../src/posting/commands.js';
import type { TgUpdate } from '../../src/posting/telegram.js';
import { isKilled, isPaused, setPaused } from '../../src/state.js';

const OWNER = 424242;
const STRANGER = 777;
let updateId = 1000;

function msg(text: string, fromId: number, opts: { chatId?: number; age?: number; isBot?: boolean; username?: string } = {}): TgUpdate {
  updateId += 1;
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: now() - (opts.age ?? 0),
      text,
      from: { id: fromId, is_bot: opts.isBot ?? false, username: opts.username },
      chat: { id: opts.chatId ?? fromId, type: opts.chatId && opts.chatId < 0 ? 'supergroup' : 'private' },
    },
  };
}

let replies: string[] = [];
let publicReplies: string[] = [];
const deps = () => ({
  reply: async (html: string) => void replies.push(html),
  replyTo: async (_chatId: string, html: string) => void publicReplies.push(html),
  botUsername: 'ElyscopeBot',
});

const fetchMock = vi.fn<typeof fetch>(async () => {
  throw new Error('network is off in tests');
});
vi.stubGlobal('fetch', fetchMock);

beforeEach(() => {
  useTestDb();
  replies = [];
  publicReplies = [];
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => {
    throw new Error('network is off in tests');
  });
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(fake.kill, { force: true });
});

afterAll(() => rmSync(fake.kill, { force: true }));

describe('parsing and the owner check', () => {
  it('parses commands, with or without the bot name', () => {
    expect(parseCommand('/pause')).toEqual({ cmd: 'pause', args: [], mention: null });
    expect(parseCommand('/approve@ElyscopeBot 12')).toEqual({ cmd: 'approve', args: ['12'], mention: 'elyscopebot' });
    expect(parseCommand('pause')).toBeNull();
    expect(parseCommand(undefined)).toBeNull();
  });

  it('only the numeric owner id counts', () => {
    expect(isOwner({ id: OWNER })).toBe(true);
    expect(isOwner({ id: STRANGER })).toBe(false);
    expect(isOwner({ id: OWNER, is_bot: true })).toBe(false);
    expect(isOwner(undefined)).toBe(false);
  });
});

describe('commands', () => {
  it('/pause and /resume work from the owner', async () => {
    expect((await handleUpdate(msg('/pause', OWNER), deps())).handled).toBe(true);
    expect(isPaused()).toBe(true);
    expect(replies[0]).toContain('Paused.');
    await handleUpdate(msg('/resume', OWNER), deps());
    expect(isPaused()).toBe(false);
    expect(replies[1]).toBe('Resumed.');
  });

  it('ignores everyone else: another user, a matching chat id, a matching username, a bot', async () => {
    const attempts = [
      msg('/pause', STRANGER),
      msg('/pause', STRANGER, { chatId: OWNER }), // the chat id is the owner's, the sender is not
      msg('/pause', STRANGER, { username: 'owner' }),
      msg('/pause', OWNER, { isBot: true }),
      msg('/pause', STRANGER, { chatId: -100123 }),
    ];
    for (const u of attempts) {
      const r = await handleUpdate(u, deps());
      expect(r).toEqual({ handled: false, reason: 'not the owner' });
    }
    expect(isPaused()).toBe(false);
    expect(replies).toHaveLength(0);
  });

  it('ignores commands meant for another bot', async () => {
    const r = await handleUpdate(msg('/pause@SomeOtherBot', OWNER), deps());
    expect(r).toEqual({ handled: false, reason: 'addressed to another bot' });
    expect(isPaused()).toBe(false);
  });

  it('/kill creates the KILL file; there is no command that removes it', async () => {
    expect(isKilled()).toBe(false);
    await handleUpdate(msg('/kill', OWNER), deps());
    expect(isKilled()).toBe(true);
    expect(existsSync(fake.kill)).toBe(true);
    expect(replies[0]).toContain('Only a human can remove the KILL file');
    await handleUpdate(msg('/resume', OWNER), deps());
    expect(isKilled()).toBe(true);
    expect(replies[1]).toContain('KILL is still set');
    for (const c of ['/unkill', '/unpause_kill', '/start']) await handleUpdate(msg(c, OWNER), deps());
    expect(isKilled()).toBe(true);
  });

  it('a stranger cannot /kill either', async () => {
    await handleUpdate(msg('/kill', STRANGER), deps());
    expect(isKilled()).toBe(false);
  });

  it('/approve moves pending_approval to approved and sets approved_by', async () => {
    const ins = db().prepare(
      `insert into settlements (week, at, dry_run, status, profit_wei, buyback_wei, costs_wei, stays_wei) values (?, ?, 0, ?, ?, ?, ?, ?)`,
    );
    const pending = Number(ins.run('2026-W49', now(), 'pending_approval', '960000000000000000', '576000000000000000', '96000000000000000', '288000000000000000').lastInsertRowid);
    const done = Number(ins.run('2026-W48', now(), 'done', null, null, null, null).lastInsertRowid);

    await handleUpdate(msg(`/approve ${pending}`, STRANGER), deps());
    const get = (id: number) => db().prepare('select status, approved_by from settlements where id = ?').get(id) as { status: string; approved_by: string | null };
    expect(get(pending).status).toBe('pending_approval');

    await handleUpdate(msg(`/approve ${pending}`, OWNER, { age: 3600 }), deps());
    expect(get(pending).status).toBe('pending_approval');
    expect(replies.at(-1)).toContain('more than 10 minutes old');

    await handleUpdate(msg(`/approve ${pending}`, OWNER), deps());
    expect(get(pending).status).toBe('approved');
    expect(get(pending).approved_by).toMatch(/^owner via telegram /);
    expect(replies.at(-1)).toContain('Approved settlement #');
    expect(replies.at(-1)).toContain('buyback 0.576');

    await handleUpdate(msg(`/approve ${done}`, OWNER), deps());
    expect(get(done).status).toBe('done');
    expect(replies.at(-1)).toContain('nothing to approve');
    await handleUpdate(msg('/approve abc', OWNER), deps());
    expect(replies.at(-1)).toContain('Usage');
  });

  it('a late /resume is ignored, a late /pause still applies', async () => {
    setPaused(true, 'test');
    await handleUpdate(msg('/resume', OWNER, { age: 3600 }), deps());
    expect(isPaused()).toBe(true);
    setPaused(false, 'test');
    await handleUpdate(msg('/pause', OWNER, { age: 86000 }), deps());
    expect(isPaused()).toBe(true);
  });

  it('/status reports the switches, open positions and the last scan', async () => {
    db().prepare(`insert into scan_runs (token, at, status, score, reasons, checks_json, raw_json) values ('0x1', ?, 'pass', 80, '[]', '{}', '{}')`).run(now() - 120);
    db().prepare(`insert into positions (token, opened_at, status, dry_run, cost_wei, tokens_bought, tokens_left) values ('0x2', ?, 'open', 1, '1', '1', '1')`).run(now());
    await handleUpdate(msg('/status', OWNER), deps());
    const s = replies[0]!;
    for (const part of ['DRY_RUN: true', 'POST_DRY_RUN: true', 'KILL: not set', 'PAUSED: no', 'Open positions: 0 live, 1 dry run', 'Last scan: ', '(2 min ago)']) {
      expect(s).toContain(part);
    }
    expect(statusText()).not.toMatch(new RegExp('[\\u2013\\u2014]'));
  });
});

describe('long polling', () => {
  it('applies updates, stores the next offset, and only the owner is obeyed', async () => {
    const updates = [msg('/pause', STRANGER), msg('/pause', OWNER)];
    const bodies: Array<Record<string, unknown>> = [];
    fetchMock.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      bodies.push({ url: url.replace(fake.tg, '<token>'), ...body });
      const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
      if (url.endsWith('/getUpdates')) return ok(body.offset === undefined ? updates : []);
      if (url.endsWith('/getMe')) return ok({ id: 1, username: 'ElyscopeBot' });
      if (url.endsWith('/sendMessage')) return ok({ message_id: 5 });
      throw new Error(`unexpected ${url}`);
    });

    const n = await pollCommandsOnce({ timeoutSec: 0 });
    expect(n).toBe(2);
    expect(isPaused()).toBe(true);
    expect(kvGet(OFFSET_KEY)).toBe(String(updates[1]!.update_id + 1));
    // The stranger's /pause is never executed: they only get the public help back.
    const sent = bodies.filter((b) => String(b.url).endsWith('/sendMessage'));
    expect(sent).toHaveLength(2);
    expect(sent[0]!.chat_id).toBe(String(STRANGER));
    expect(String(sent[0]!.text)).toContain('/start');
    expect(String(sent[0]!.text)).not.toContain('/pause');
    expect(sent[1]!.chat_id).toBe('424242');
    expect(String(sent[1]!.text)).toContain('Paused.');

    await pollCommandsOnce({ timeoutSec: 0 });
    const polls = bodies.filter((b) => String(b.url).endsWith('/getUpdates'));
    expect(polls.at(-1)!.offset).toBe(updates[1]!.update_id + 1);
  });
});

describe('/allow: the owner lets the agent buy one turned-down token', () => {
  it('allows a pass, refuses a red flag, a refused token, a stranger and bad input', async () => {
    const { insertAll, T } = await import('./fixtures.js');
    const { ownerAllowed } = await import('../../src/agent/allow.js');
    insertAll();
    await handleUpdate(msg(`/allow ${T.good.toUpperCase().replace('0X', '0x')}`, OWNER), deps());
    expect(replies.at(-1)).toMatch(/^Allowed/);
    expect(ownerAllowed(T.good, now())).toBe(true);
    expect(ownerAllowed(T.good, now() + 25 * 3600)).toBe(false);
    await handleUpdate(msg(`/allow ${T.redFlag}`, OWNER), deps());
    expect(replies.at(-1)).toMatch(/red flag/);
    expect(ownerAllowed(T.redFlag, now())).toBe(false);
    await handleUpdate(msg(`/allow ${T.refused}`, OWNER), deps());
    expect(ownerAllowed(T.refused, now())).toBe(false);
    await handleUpdate(msg('/allow nope', OWNER), deps());
    expect(replies.at(-1)).toMatch(/Usage/);
    await handleUpdate(msg(`/allow ${T.lowScore}`, STRANGER), deps());
    expect(ownerAllowed(T.lowScore, now())).toBe(false);
    await handleUpdate(msg(`/allow ${T.lowScore}`, OWNER, { age: 700 }), deps());
    expect(ownerAllowed(T.lowScore, now())).toBe(false);
  });
});
