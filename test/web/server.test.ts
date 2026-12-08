/**
 * The public web server: read-only, no secrets, rate limited, cached.
 * Fake secrets are put in the environment before config loads; the test
 * asserts none of them ever appears in any response. The chain client is
 * mocked and fetch is blocked: no network.
 */
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => {
  const tag = `${process.pid}-${Date.now()}`;
  const values = {
    TELEGRAM_BOT_TOKEN: '555000111:FAKE_web_test_bot_token_value',
    GITHUB_TOKEN: 'ghp_FAKEwebTESTgithubTOKEN000000000000',
    ALCHEMY_KEY: 'FAKE_alchemy_key_web_test_0123456789',
    X_API_KEY: 'FAKE_x_api_key_web_test',
    X_API_SECRET: 'FAKE_x_api_secret_web_test',
    X_ACCESS_TOKEN: 'FAKE_x_access_token_web_test',
    X_ACCESS_SECRET: 'FAKE_x_access_secret_web_test',
    AGENT_PRIVATE_KEY: `0x${'feedface'.repeat(8)}`,
    BUYBACK_PRIVATE_KEY: `0x${'c0ffee00'.repeat(8)}`,
  };
  Object.assign(process.env, values, {
    TELEGRAM_OWNER_ID: '424242',
    TELEGRAM_CHAT_ID: '@elyscope_signals',
    KILL_FILE: `/tmp/elyscope-web-test-KILL-${tag}`,
  });
  return { values, kill: `/tmp/elyscope-web-test-KILL-${tag}`, ownerId: '424242' };
});

const chain = vi.hoisted(() => ({
  getBalance: vi.fn(async () => 1_500_000_000_000_000_000n),
  readContract: vi.fn(async () => {
    throw new Error('no chain in tests');
  }),
  simulateContract: vi.fn(async () => {
    throw new Error('no chain in tests');
  }),
}));

vi.mock('../../src/chain.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/chain.js')>();
  return { ...actual, publicClient: chain };
});

import { syncBuildersList } from '../../src/builder/list.js';
import { db, now, useTestDb } from '../../src/db.js';
import { setHypeUsdForTest } from '../../src/price.js';
import { isSiteSignal, isVerifiedBuilder, notListedReason, plainReason, positionPnl, pulseJson, shownOnchainScore } from '../../src/web/data.js';
import { buildDocs } from '../../src/web/docs-build.js';
import { createWebServer, type WebOptions } from '../../src/web/server.js';
import { setElysiumSnapshotForTest } from '../../src/api/elysium.js';
import { insertAll, POOL, T } from '../posting/fixtures.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SECRETS = [...Object.values(fake.values), fake.values.AGENT_PRIVATE_KEY.slice(2), fake.ownerId];

vi.stubGlobal(
  'fetch',
  vi.fn(async () => {
    throw new Error('network is off in tests');
  }),
);

interface Res {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function call(port: number, path: string, opts: { method?: string; headers?: Record<string, string> } = {}): Promise<Res> {
  return new Promise((ok, fail) => {
    const req = request({ host: '127.0.0.1', port, path, method: opts.method ?? 'GET', headers: opts.headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (body += c));
      res.on('end', () => ok({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', fail);
    req.end();
  });
}

async function start(opts: WebOptions = {}): Promise<{ port: number; close: () => Promise<void> }> {
  const { server } = createWebServer(opts);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  return { port, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const TX = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;

function seed(): void {
  const d = db();
  const t = now();
  insertAll(t);
  const post = d.prepare('insert into posts (kind, ref, channel, dry_run, message_id, body, created_at) values (?, ?, ?, ?, ?, ?, ?)');
  post.run('signal', T.good, 'telegram', 0, '55', 'x', t - 50);
  post.run('call', T.good, 'telegram', 0, '56', 'x', t - 40);
  post.run('call', T.good, 'x', 0, '1800000000000000123', 'x', t - 40);
  post.run('call', T.noGithub, 'telegram', 1, null, 'x', t - 30);

  const pos = d.prepare(
    `insert into positions (token, opened_at, closed_at, status, dry_run, cost_wei, tokens_bought, tokens_left, proceeds_wei, builder_verdict)
     values (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
  );
  pos.run(T.unknown, t - 900, null, 'open', '100000000000000000', '5000000000000000000000000', '5000000000000000000000000', '0', 'unknown');
  const p1 = Number(pos.run(T.good, t - 7200, t - 3600, 'closed', '160000000000000000', '3785000000000000000000000', '0', '240000000000000000', 'ok').lastInsertRowid);
  pos.run(T.noGithub, t - 5000, t - 1800, 'closed', '100000000000000000', '1000000000000000000000000', '0', '60000000000000000', 'weak');

  const trade = d.prepare(
    `insert into trades (position_id, token, side, at, dry_run, amount_in, amount_out, quoted_out, min_out, usd_per_hype, usd_source, tx_hash, status, reason)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  trade.run(p1, T.good, 'buy', t - 7200, 1, '160000000000000000', '3785000000000000000000000', null, null, 62.7, 'montra api (hypercore)', null, 'simulated', null);
  trade.run(p1, T.good, 'sell', t - 3600, 1, '3785000000000000000000000', '240000000000000000', null, null, 62.7, 'montra api (hypercore)', null, 'simulated', 'take profit 2x');
  trade.run(null, T.good, 'buy', t - 100, 0, '10000000000000000', '200000000000000000000000', null, null, 62.7, 'montra api (hypercore)', TX(7), 'confirmed', null);

  d.prepare(
    `insert into decisions (at, token, action, stage, reason, onchain_score, builder_score, builder_verdict, github_url, size_wei, size_usd, data_json, dry_run)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
  ).run(t - 60, T.redFlag, 'skip', 'gate', `builder red_flag: never buy (rpc https://elysium-mainnet.g.alchemy.com/v2/${fake.values.ALCHEMY_KEY} at 10.1.2.3:8545, token ${fake.values.GITHUB_TOKEN})`, 71, 12, 'red_flag', null, null, null, JSON.stringify({ secret: fake.values.X_API_SECRET }));

  const cap = d.prepare('insert into capital_events (at, type, amount_wei, usd_per_hype, tx_hash, note, dry_run) values (?, ?, ?, ?, ?, ?, 1)');
  cap.run(t - 9000, 'start', '1600000000000000000', 62.5, null, 'starting $100');
  cap.run(t - 8000, 'fee_in', '800000000000000000', 62.5, TX(1), null);

  d.prepare(
    `insert into burns (at, source, hype_in_wei, tokens_bought, tokens_burned, swap_tx, burn_tx, supply_before, supply_after, dry_run, status, note)
     values (?, 'buyback', ?, ?, ?, ?, ?, ?, ?, 1, 'simulated', ?)`,
  ).run(t - 500, '500000000000000000', '1234567000000000000000000', '1234567000000000000000000', null, null, null, null, 'see /root/elyscope/.env');

  const set = d.prepare(
    `insert into settlements (week, at, dry_run, status, wallet_value_wei, capital_in_wei, taken_out_wei, hwm_before_wei, profit_wei, buyback_wei, costs_wei, stays_wei, hwm_after_wei, wallet_after_wei, usd_per_hype, reason, txs_json, approved_by)
     values (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  set.run('2026-W48', t - 86400 * 7, 'done', '3360000000000000000', '2400000000000000000', '0', '0', '960000000000000000', '576000000000000000', '96000000000000000', '288000000000000000', '960000000000000000', '2688000000000000000', 62.5, 'profit above the high-water mark', JSON.stringify({ costs: TX(2), buyback: TX(3), swaps: [TX(4)], burns: [TX(5)] }), `telegram ${fake.ownerId}`);
  set.run('2026-W49', t - 3600, 'pending_approval', null, null, null, null, null, null, null, null, null, null, null, 'waiting', '[]', null);

  d.prepare(`insert into scan_runs (token, at, status, score, reasons, checks_json, raw_json) values (?, ?, 'pass', 84, '[]', '{}', '{}')`).run(T.good, t - 30);

  // Launch times: good launched 20 minutes ago (Montra time), refused only first seen 90 minutes ago,
  // lowScore three days ago (outside the 24 hour pulse). The other tokens have no launch row.
  const launch = d.prepare(`insert into launches (token, launched_at, source, first_seen_at) values (?, ?, 'api', ?)`);
  launch.run(T.good, t - 1200, t - 1100);
  launch.run(T.refused, null, t - 5400);
  launch.run(T.lowScore, t - 3 * 86400, t - 3 * 86400 + 60);
}

const ENDPOINTS = ['/state.json', '/pulse.json', '/signals.json', '/signals.json?status=all', '/signals.json?status=signal', '/signals.json?status=trending', '/signals.json?status=safe', '/trades.json', '/trades.json?mode=all', '/decisions.json', '/burns.json', '/settlements.json'];

let srv: { port: number; close: () => Promise<void> };

beforeAll(async () => {
  useTestDb();
  seed();
  setHypeUsdForTest({ usd: 40, source: 'test source', at: Date.now() });
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  // A high budget: this file makes well over 60 calls from one address; the limit itself is tested on its own server.
  srv = await start({ rateLimitPerMin: 1000 });
});

afterAll(async () => {
  await srv.close();
  setHypeUsdForTest(undefined);
  vi.restoreAllMocks();
  rmSync(fake.kill, { force: true });
});

function expectNoSecrets(r: Res, what: string): void {
  const all = r.body + JSON.stringify(r.headers);
  for (const s of SECRETS) expect(all, `${what} leaks ${s.slice(0, 8)}...`).not.toContain(s);
  expect(all).not.toContain('PRIVATE_KEY');
  expect(all).not.toContain('approved_by');
}

describe('JSON endpoints', () => {
  it('every GET endpoint answers JSON with the security headers and no secret', async () => {
    for (const path of ENDPOINTS) {
      const r = await call(srv.port, path);
      expect(r.status, path).toBe(200);
      expect(r.headers['content-type']).toBe('application/json; charset=utf-8');
      expect(r.headers['x-content-type-options']).toBe('nosniff');
      expect(String(r.headers['content-security-policy'])).toContain("frame-ancestors 'none'");
      expect(r.headers['x-frame-options']).toBe('DENY');
      expect(() => JSON.parse(r.body)).not.toThrow();
      expectNoSecrets(r, path);
    }
  });

  it('/state.json: wallet, balance with USD and price source, positions, capital, fees, profit, HWM, burns, limits, switches', async () => {
    const s = JSON.parse((await call(srv.port, '/state.json')).body);
    expect(s.mode).toBe('dry_run');
    expect(s.status).toMatchObject({ dryRun: true, postDryRun: true, kill: false, paused: false, buyWithoutGithub: false, xEnabled: false });
    expect(s.status.scanner.live).toBe(true);
    expect(s.agent.address).toBe('0x1111111111111111111111111111111111111111');
    expect(s.agent.explorerUrl).toBe('https://elysium.kinetiq.xyz/explorer/address/0x1111111111111111111111111111111111111111');
    expect(s.agent.verifyTradesUrl).toBe('https://api.montramarkets.xyz/api/wallets/0x1111111111111111111111111111111111111111/trades');
    expect(s.agent.balance).toEqual({ hype: '1.5', usd: '60.00', source: 'chain: eth_getBalance' });
    expect(s.price).toMatchObject({ hypeUsd: 40, source: 'test source' });
    // paper: capital 2.4 - buys 0.16 + sells 0.24 (the confirmed live buy is not paper)
    expect(s.agent.paperBalance.hype).toBe('2.48');
    expect(s.positions.count).toBe(1);
    expect(s.positions.open[0]).toMatchObject({
      token: T.unknown,
      costHype: '0.1',
      valueHype: 'unknown',
      montraUrl: `https://montramarkets.xyz/token/${T.unknown}`,
      dexscreenerUrl: `https://dexscreener.com/elysium/${POOL.unknown}`,
    });
    expect(s.agent.walletValue.hype).toBe('unknown'); // one position cannot be valued
    expect(s.capital).toMatchObject({ inHype: '2.4', feesInHype: '0.8', feeDeposits: 1, events: 2, startingUsd: 100 });
    expect(s.profit).toMatchObject({ realizedHype: '0.04', closed: 2, wins: 1 });
    expect(s.profit.series.map((p: { cumHype: string }) => p.cumHype)).toEqual(['0.08', '0.04']);
    expect(s.hwm).toMatchObject({ hype: '0.96', week: '2026-W48' });
    expect(s.burned).toEqual({ tokens: '1234567', count: 1 });
    expect(s.limits).toMatchObject({ maxTradeUsd: 10, maxOpenPositions: 10, maxTradesPerDay: null, slippageBps: 150, buyWithoutGithub: false, weakBuilderSizePct: 0 });
    expect(s.limits.settlement).toMatchObject({ buybackPct: 60, costsPct: 10, staysPct: 30, minProfitUsd: 20 });
    expect(s.addresses.token).toBe('unknown');
  });

  it('/signals.json: passes by default, builder score, verdict, reasons and GitHub link', async () => {
    const j = JSON.parse((await call(srv.port, '/signals.json')).body);
    const tokens = j.signals.map((x: { token: string }) => x.token);
    expect(tokens).not.toContain(T.refused);
    const good = j.signals.find((x: { token: string }) => x.token === T.good);
    expect(good.builder).toMatchObject({ verdict: 'ok', score: 72, githubUrl: 'https://github.com/zelysium-labs/zelysium-protocol' });
    expect(good.builder.reasons).toContain('4 contributors, commits over 3 months');
    expect(good.numbers).toMatchObject({ holders: 34, top10Pct: 31.2, creatorPct: 2.1, liquidityUsd: 1234.56 });
    expect(good.post).toMatchObject({ mode: 'live', telegramUrl: 'https://t.me/elyscope_signals/55' });
    const none = j.signals.find((x: { token: string }) => x.token === T.noGithub);
    expect(none.builder).toMatchObject({ verdict: 'none', label: 'no builder evidence', githubUrl: null, score: 'unknown' });
    const unk = j.signals.find((x: { token: string }) => x.token === T.unknown);
    expect(unk.numbers.liquidityUsd).toBe('unknown');
    const nasty = j.signals.find((x: { token: string }) => x.token === T.nasty);
    expect(nasty.builder.githubUrl).toBeNull();
    expect(nasty.name).not.toContain('@');
    const all = JSON.parse((await call(srv.port, '/signals.json?status=all')).body);
    expect(all.signals.map((x: { token: string }) => x.token)).toContain(T.refused);
  });

  it('a builder removed from the Builders List after its scan is no signal, is shown as removed, and is not counted as verified', async () => {
    const own = await start({ cacheTtlMs: 0 });
    syncBuildersList();
    const listed = db().prepare('select token, status from builders_list where token = ?').get(T.good) as { status: string } | undefined;
    expect(listed?.status).toBe('active');
    const reason = 'liquidity pulled from the pool; dev wallet sold 100% of its tokens';
    db().prepare(`update builders_list set status = 'removed', status_reason = ? where token = ?`).run(reason, T.good);
    try {
      const sig = JSON.parse((await call(own.port, '/signals.json?status=signal')).body);
      expect(sig.signals.map((x: { token: string }) => x.token)).not.toContain(T.good);
      expect(sig.counts.removed).toBe(1);
      const pass = JSON.parse((await call(own.port, '/signals.json')).body);
      const row = pass.signals.find((x: { token: string }) => x.token === T.good);
      expect(row.isSignal).toBe(false);
      expect(row.builder).toMatchObject({ verdict: 'ok', listStatus: 'removed', listStatusReason: reason, label: 'removed from the Builders List' });
      const b = JSON.parse((await call(own.port, '/builders.json')).body);
      expect(b.counters.removed).toBe(1);
      expect(b.counters.buildersVerified).toBe(b.counters.active + b.counters.flagged);
      expect(isSiteSignal({ onchain_status: 'pass', builder_verdict: 'ok', github_url: 'https://github.com/a/b', list_status: 'removed' })).toBe(false);
      expect(isSiteSignal({ onchain_status: 'pass', builder_verdict: 'ok', github_url: 'https://github.com/a/b', list_status: 'flagged' })).toBe(true);
    } finally {
      db().prepare(`update builders_list set status = 'active', status_reason = null where token = ?`).run(T.good);
      await own.close();
    }
  });

  it('/signals.json?status=signal: only passes with a GitHub link and no builder red flag (no GitHub link, no signal)', async () => {
    const j = JSON.parse((await call(srv.port, '/signals.json?status=signal')).body);
    expect(j.status).toBe('signal');
    expect(j.signals.map((x: { token: string }) => x.token).sort()).toEqual([T.good, T.unknown].sort());
    for (const s of j.signals) {
      expect(s.isSignal).toBe(true);
      expect(s.builder.githubUrl).toMatch(/^https:\/\/github\.com\//);
      expect(s.dexscreenerUrl).toMatch(/^https:\/\/dexscreener\.com\//);
      expect(s.montraUrl).toMatch(/^https:\/\/montramarkets\.xyz\/token\//);
    }
    // Every other scan is only counted: the nasty row's javascript: link is not a GitHub link.
    expect(j.counts).toEqual({ scanned: 7, passed: 6, signals: 2, removed: 0, noGithub: 3, redFlag: 1, pending: 0, refused: 1, skipped: 0 });
    // The default stays every on-chain pass, flagged per row.
    const pass = JSON.parse((await call(srv.port, '/signals.json')).body);
    expect(pass.status).toBe('pass');
    const flag = (t: string) => pass.signals.find((x: { token: string }) => x.token === t).isSignal;
    expect([flag(T.good), flag(T.unknown), flag(T.noGithub), flag(T.redFlag), flag(T.nasty)]).toEqual([true, true, false, false, false]);
    expect(pass.counts).toEqual(j.counts);
  });

  it('isSiteSignal: pass, builder check stored, a safe GitHub link and no red flag', () => {
    const gh = 'https://github.com/a/b';
    expect(isSiteSignal({ onchain_status: 'pass', builder_verdict: 'ok', github_url: gh })).toBe(true);
    expect(isSiteSignal({ onchain_status: 'pass', builder_verdict: 'weak', github_url: gh })).toBe(true);
    expect(isSiteSignal({ onchain_status: 'pass', builder_verdict: 'unknown', github_url: gh })).toBe(true);
    expect(isSiteSignal({ onchain_status: 'pass', builder_verdict: 'red_flag', github_url: gh })).toBe(false);
    expect(isSiteSignal({ onchain_status: 'pass', builder_verdict: null, github_url: gh })).toBe(false);
    expect(isSiteSignal({ onchain_status: 'pass', builder_verdict: 'ok', github_url: null })).toBe(false);
    expect(isSiteSignal({ onchain_status: 'pass', builder_verdict: 'ok', github_url: 'https://gitlab.com/a/b' })).toBe(false);
    expect(isSiteSignal({ onchain_status: 'refused', builder_verdict: 'ok', github_url: gh })).toBe(false);
    expect(isSiteSignal({ onchain_status: 'skip', builder_verdict: 'ok', github_url: gh })).toBe(false);
  });

  it('/builders.json: the Builders List, every pass with builder verdict ok and a GitHub link, plus the live counters', async () => {
    const own = await start({ cacheTtlMs: 0 });
    const facts = db().prepare('select builder_facts from signals where token = ?').get(T.good) as { builder_facts: string | null };
    db().prepare('update signals set builder_facts = ? where token = ?').run(JSON.stringify({ context: { handle: 'zelysium_labs' } }), T.good);
    syncBuildersList();
    try {
      const j = JSON.parse((await call(own.port, '/builders.json')).body);
      // nasty is 'ok' but its link is javascript:, redFlag/unknown/noGithub are not 'ok'.
      expect(j.builders.map((b: { token: string }) => b.token)).toEqual([T.good]);
      expect(j.builders[0]).toMatchObject({
        name: 'Zelysium',
        symbol: 'ZELYSIUM',
        githubUrl: 'https://github.com/zelysium-labs/zelysium-protocol',
        xUrl: 'https://x.com/zelysium_labs',
        onchainScore: 84,
        builderScore: 72,
        evidence: '4 contributors, commits over 3 months',
        status: 'active',
        montraUrl: `https://montramarkets.xyz/token/${T.good}`,
        dexscreenerUrl: `https://dexscreener.com/elysium/${POOL.good}`,
      });
      expect(typeof j.builders[0].checkedAt).toBe('number');
      // didNotPass = refused + skipped on chain only: a pass without GitHub may be bought, it is not a skip.
      expect(j.counters).toEqual({ scanned: 7, passed: 6, didNotPass: 1, buildersVerified: 1, signals: 2, active: 1, flagged: 0, removed: 0 });
      // Recently checked, not listed: every pass whose builder check is stored but did not make the list.
      expect(j.notListed.map((r: { token: string; verdict: string; why: string }) => [r.token, r.verdict, r.why])).toEqual([
        [T.noGithub, 'none', 'no GitHub link found'],
        [T.redFlag, 'red_flag', 'repo forked yesterday, one commit'],
        [T.unknown, 'unknown', 'GitHub could not be read, so the builder is not verified'],
        [T.lowScore, 'none', 'no GitHub link found'],
        [T.nasty, 'ok', 'no usable GitHub link'],
      ]);
      expect(j.notListed[1]).toMatchObject({
        name: 'NotInEmploymentEducationTraining',
        builderScore: 12,
        onchainScore: 71,
        githubUrl: 'https://github.com/neet-dev/neet',
        montraUrl: `https://montramarkets.xyz/token/${T.redFlag}`,
        dexscreenerUrl: `https://dexscreener.com/elysium/${POOL.redFlag}`,
      });
      expect(typeof j.notListed[0].checkedAt).toBe('number');
      // An unsafe link is never served, refused launches never reach the builder check.
      expect(j.notListed[4].githubUrl).toBeNull();
      expect(j.notListed.map((r: { token: string }) => r.token)).not.toContain(T.refused);
      expect(JSON.stringify(j.notListed)).not.toMatch(/github api failed|javascript:/);
      // A stored handle that is not a plain X handle never becomes a link.
      db().prepare('update signals set builder_facts = ? where token = ?').run(JSON.stringify({ context: { handle: 'evil.example/x' } }), T.good);
      db().prepare('delete from builders_list where token = ?').run(T.good);
      syncBuildersList();
      expect(JSON.parse((await call(own.port, '/builders.json')).body).builders[0].xUrl).toBeNull();
      expectNoSecrets(await call(own.port, '/builders.json'), '/builders.json');
    } finally {
      db().prepare('update signals set builder_facts = ? where token = ?').run(facts.builder_facts, T.good);
      await own.close();
    }
  });

  it('notListedReason: why a checked pass is not on the list, in plain words', () => {
    const facts = (checks: Record<string, unknown>) => JSON.stringify({ checks });
    const weak = {
      builder_verdict: 'weak',
      builder_reasons: JSON.stringify(['2 contributors', 'thin history: 3 commits on 1 days']),
      github_url: 'https://github.com/a/b',
    };
    // The first failed step in check order, never popularity.
    expect(
      notListedReason({
        ...weak,
        builder_facts: facts({
          exists: { pass: true, reason: 'public repo' },
          popularity: { pass: false, reason: '0 stars, 0 forks' },
          commits: { pass: false, reason: 'thin history: 3 commits on 1 days' },
          license: { pass: false, reason: 'no license' },
        }),
      }),
    ).toBe('thin history: 3 commits on 1 days');
    expect(notListedReason({ ...weak, builder_facts: null })).toBe('too little builder evidence on GitHub');
    expect(notListedReason({ ...weak, builder_facts: '{not json' })).toBe('too little builder evidence on GitHub');
    // Outside text in a reason is cleaned like every other public text.
    expect(
      notListedReason({ ...weak, builder_facts: facts({ readme: { pass: false, reason: 'see https://evil.example/x now' } }) }),
    ).not.toContain('https://');
    expect(notListedReason({ builder_verdict: 'red_flag', builder_reasons: null, builder_facts: null, github_url: null })).toBe('builder red flag');
    expect(notListedReason({ builder_verdict: 'none', builder_reasons: '["no github link found"]', builder_facts: null, github_url: null })).toBe(
      'no GitHub link found',
    );
  });

  it('isVerifiedBuilder: only an on-chain pass with verdict ok and a safe GitHub link', () => {
    const gh = 'https://github.com/a/b';
    expect(isVerifiedBuilder({ onchain_status: 'pass', builder_verdict: 'ok', github_url: gh })).toBe(true);
    for (const v of ['weak', 'unknown', 'none', 'red_flag', null]) {
      expect(isVerifiedBuilder({ onchain_status: 'pass', builder_verdict: v, github_url: gh }), String(v)).toBe(false);
    }
    expect(isVerifiedBuilder({ onchain_status: 'pass', builder_verdict: 'ok', github_url: 'javascript:alert(1)' })).toBe(false);
    expect(isVerifiedBuilder({ onchain_status: 'refused', builder_verdict: 'ok', github_url: gh })).toBe(false);
  });

  it('/activity.json: the agent\'s latest actions in plain words, the scanner as one summary line', async () => {
    const own = await start({ cacheTtlMs: 0 });
    const ins = db().prepare(
      `insert into decisions (at, token, action, stage, reason, onchain_score, builder_score, builder_verdict, github_url, size_wei, size_usd, data_json, dry_run)
       values (?, ?, ?, ?, ?, 84, null, 'none', null, ?, ?, ?, 1)`,
    );
    const t = now();
    const first = Number(ins.run(t + 3, T.noGithub, 'hold', 'onchain', 'on-chain pass, score 84; scan 2 s old (fresh), pool facts re-read', null, null, null).lastInsertRowid);
    ins.run(t + 3, T.noGithub, 'buy', 'gate', 'builder none: size cut to 50% (buyWithoutGithub is on, noGithubSizePct)', null, null, null);
    ins.run(t + 3, T.noGithub, 'buy', 'sizing', '0.08 HYPE (4.95 USD): 50% of the 10 USD max per trade; price 60.5 USD/HYPE from montra api (hypercore)', '80000000000000000', 4.95, null);
    ins.run(t + 3, T.noGithub, 'buy', 'post', 'call posted before the buy (post 9)', '80000000000000000', 4.95, null);
    ins.run(t + 3, T.noGithub, 'buy', 'send', 'buy simulated (dry-run, nothing sent): 0.08 HYPE for 1,000 tokens, min 985', '80000000000000000', 4.95, null);
    ins.run(t + 4, T.lowScore, 'buy', 'gate', 'builder none: size cut to 50% (buyWithoutGithub is on, noGithubSizePct)', null, null, null);
    ins.run(t + 4, T.lowScore, 'refused', 'risk', 'max open positions (3) reached', '80000000000000000', 4.95, null);
    try {
      const j = JSON.parse((await call(own.port, '/activity.json')).body);
      // Agent actions only: the scanner's refused and skipped launches are counted, not listed.
      expect(j.activity.map((x: { token: string; kind: string; label: string }) => [x.token, x.kind, x.label])).toEqual([
        [T.lowScore, 'planned', 'Planned, not bought'],
        [T.noGithub, 'bought', 'Bought'],
        [T.redFlag, 'not_bought', 'Not bought'],
      ]);
      expect(j.activity[0].text).toBe('already 3 open positions, the most allowed');
      expect(j.activity[0].sizeHype).toBeNull();
      // A bought pass without GitHub reads Bought, never "skipped, no GitHub".
      expect(j.activity[1]).toMatchObject({ text: 'test buy, nothing sent: 0.08 HYPE for 1,000 tokens, half size, no GitHub link', sizeHype: '0.08', dexscreenerUrl: null });
      expect(j.activity[2]).toMatchObject({ text: 'builder red flag', dexscreenerUrl: `https://dexscreener.com/elysium/${POOL.redFlag}` });
      expect(JSON.stringify(j.activity)).not.toMatch(/buyWithoutGithub|noGithubSizePct|montra api|\(post \d+\)|skipped/);
      expect(j.scanner).toMatchObject({ windowSec: 3600, scanned: 7, passed: 6, refused: 1, skipped: 0 });
      expect(j.scanner.topReasons).toEqual([{ why: 'bundled buys 41%', count: 1 }]);
    } finally {
      db().prepare('delete from decisions where id >= ?').run(first);
      await own.close();
    }
  });

  it('plainReason: stored reasons in a few plain words', () => {
    expect(plainReason('builder none: no buy while buyWithoutGithub is off')).toBe('no GitHub');
    expect(plainReason('builder red_flag: never buy')).toBe('builder red flag');
    expect(plainReason('0 holders (< 20)')).toBe('no holders yet');
    expect(plainReason('1 holder (< 20)')).toBe('only 1 holder');
    expect(plainReason('13 holders (< 20)')).toBe('only 13 holders');
    expect(plainReason('not in the Montra API yet')).toBe('not listed on Montra yet');
    expect(plainReason('refused: bundles 41% (3 wallets)')).toBe('bundled buys 41%');
    expect(plainReason('take profit 2x (50%)')).toBe('take profit 2x (50%)');
    expect(plainReason('size cap 50% (none), price 60.53 from montra api (hypercore)')).toBe('half size, no GitHub link');
    expect(plainReason(null)).toBe('unknown');
  });

  it('/signals.json: the DexScreener link of the Montra pool, only where the scan stored a pool id', async () => {
    const j = JSON.parse((await call(srv.port, '/signals.json?status=all')).body);
    const by = (t: string) => j.signals.find((x: { token: string }) => x.token === t);
    expect(by(T.good)).toMatchObject({
      montraUrl: `https://montramarkets.xyz/token/${T.good}`,
      dexscreenerUrl: `https://dexscreener.com/elysium/${POOL.good}`,
    });
    expect(by(T.redFlag).dexscreenerUrl).toBe(`https://dexscreener.com/elysium/${POOL.redFlag}`);
    // No pool id stored (an older row, a light scan) or a malformed one: no link, never a guessed one.
    for (const t of [T.noGithub, T.refused, T.nasty]) expect(by(t).dexscreenerUrl, t).toBeNull();
  });

  it('/signals.json: launch time from Montra, else first seen, unknown without a launch row; a plain why for refused and skipped', async () => {
    const t = now();
    const j = JSON.parse((await call(srv.port, '/signals.json?status=all')).body);
    const by = (x: string) => j.signals.find((r: { token: string }) => r.token === x);
    expect(Math.abs(by(T.good).launchedAt - (t - 1200))).toBeLessThanOrEqual(5);
    expect(Math.abs(by(T.refused).launchedAt - (t - 5400))).toBeLessThanOrEqual(5);
    expect(by(T.noGithub).launchedAt).toBe('unknown');
    expect(by(T.good).why).toBe('');
    expect(by(T.refused).why).not.toBe('');
    expect(by(T.refused).why).not.toMatch(/^refused:/i);
    for (const r of j.signals) if (r.onchain.status === 'pass') expect(r.why, r.token).toBe('');
  });

  it('/pulse.json: new launches in the last hour and day, 24 hourly bars, passes in 24 hours', async () => {
    const t = now();
    const p = JSON.parse((await call(srv.port, '/pulse.json')).body);
    expect(p).toMatchObject({ launches1h: 1, launches24h: 2, passed24h: 1 });
    expect(Math.abs(p.lastLaunchAt - (t - 1200))).toBeLessThanOrEqual(5);
    expect(p.hourly).toHaveLength(24);
    expect(p.hourly.reduce((a: number, x: { launches: number }) => a + x.launches, 0)).toBe(2);
    for (let i = 1; i < 24; i++) expect(p.hourly[i].start - p.hourly[i - 1].start).toBe(3600);
    // Rolling hours: the last bar is the last 60 minutes, so it equals launches1h.
    expect(p.hourly[23].start).toBeLessThanOrEqual(t);
    // The served JSON may be cached for a few seconds, so its "now" can be slightly older than t.
    expect(t - p.hourly[23].start).toBeLessThanOrEqual(3600 + 10);
    expect(p.hourly[23].launches).toBe(p.launches1h);
  });

  it('/trades.json: every trade with time, side, size, price, tx link, call link and builder verdict', async () => {
    const dry = JSON.parse((await call(srv.port, '/trades.json')).body);
    expect(dry.trades).toHaveLength(2);
    const buy = dry.trades.find((x: { side: string }) => x.side === 'buy');
    expect(buy).toMatchObject({ mode: 'dry_run', hype: '0.16', tokens: '3785000', builder: { verdict: 'ok', score: 72 } });
    expect(buy.priceHype).toBe('0.000000042272126816');
    expect(buy.call).toMatchObject({ telegramUrl: 'https://t.me/elyscope_signals/56', xUrl: 'https://x.com/i/web/status/1800000000000000123' });
    const all = JSON.parse((await call(srv.port, '/trades.json?mode=all')).body);
    const live = all.trades.find((x: { mode: string }) => x.mode === 'live');
    expect(live).toMatchObject({ txHash: TX(7), txUrl: `https://elysium.kinetiq.xyz/explorer/tx/${TX(7)}`, status: 'confirmed' });
    for (const t of all.trades) {
      expect(t).toMatchObject({ token: T.good, montraUrl: `https://montramarkets.xyz/token/${T.good}`, dexscreenerUrl: `https://dexscreener.com/elysium/${POOL.good}` });
    }
  });

  it('/trades.json: the buy at the time of its send (sends table), the call at its own time, plain notes', async () => {
    const own = await start({ cacheTtlMs: 0 });
    const t = now();
    const ins = db().prepare(
      `insert into sends (at, role, purpose, to_addr, value_wei, value_usd, usd_source, dry_run, status, reason, tx_hash, gas_used, ref)
       values (?, 'AGENT', ?, '0x0000000000000000000000000000000000000001', '1', null, null, ?, ?, null, ?, null, ?)`,
    );
    const first = Number(ins.run(t - 93, 'trade_buy', 0, 'confirmed', TX(7), T.good).lastInsertRowid);
    ins.run(t - 7190, 'trade_buy', 1, 'refused', null, T.good);
    ins.run(t - 7188, 'trade_buy', 1, 'simulated', null, T.good);
    db().prepare(`update trades set reason = ? where tx_hash = ?`).run('size cap 50% (none), price 60.53 from montra api (hypercore)', TX(7));
    try {
      const all = JSON.parse((await call(own.port, '/trades.json?mode=all')).body);
      const live = all.trades.find((x: { mode: string }) => x.mode === 'live');
      expect(live.sentAt).toBe(t - 93);
      expect(live.at).toBeLessThan(live.sentAt); // the tick time, before the send
      expect(live.reason).toBe('half size, no GitHub link');
      const dry = all.trades.find((x: { mode: string; side: string }) => x.mode === 'dry_run' && x.side === 'buy');
      expect(dry.sentAt).toBe(t - 7188); // the refused attempt is not the send
      expect(dry.callAt).toBe(dry.call.at);
      const sell = all.trades.find((x: { side: string }) => x.side === 'sell');
      expect(sell).toMatchObject({ callAt: 'unknown', sentAt: 'unknown', reason: 'take profit 2x' });
    } finally {
      db().prepare('delete from sends where id >= ?').run(first);
      db().prepare(`update trades set reason = null where tx_hash = ?`).run(TX(7));
      await own.close();
    }
  });

  it('/pulse.json: hours before the watcher started are unknown, not 0, and the window says how long it really is', () => {
    const firstSeen = (db().prepare('select min(first_seen_at) t from launches').get() as { t: number }).t;
    const at = firstSeen + 5 * 3600 + 1800;
    const p = pulseJson(at);
    expect(p.watchingSince).toBe(firstSeen);
    expect(p.windowSec).toBe(at - firstSeen);
    const known = p.hourly.filter((x) => typeof x.launches === 'number');
    expect(known.length).toBeGreaterThanOrEqual(6);
    expect(known.length).toBeLessThanOrEqual(7);
    for (const x of p.hourly) {
      if (x.start + 3600 <= firstSeen) expect(x.launches).toBe('unknown');
      else expect(typeof x.launches).toBe('number');
    }
    // The launch Montra dated before the watcher started is outside the window, and in no bar.
    expect(p.launches24h).toBe(0);
    const sum = (q: { hourly: Array<{ launches: unknown }> }) => q.hourly.reduce((a, x) => a + (typeof x.launches === 'number' ? x.launches : 0), 0);
    expect(sum(p)).toBe(p.launches24h);
    // A watcher older than a day covers the full 24 hours.
    const now24 = pulseJson();
    expect(now24.windowSec).toBe(86_400);
    expect(now24.hourly.every((x) => typeof x.launches === 'number')).toBe(true);
    // The bars add up to the headline exactly (public report: 6,374 in the bars vs 6,261).
    expect(sum(now24)).toBe(now24.launches24h);
    expect(now24.hourly[23]!.launches).toBe(now24.launches1h);
  });

  it('/signals.json: newest launch first (launch time, else first seen), never by the latest re-scan', async () => {
    const own = await start({ cacheTtlMs: 0 });
    const t = now();
    db().prepare('update signals set scanned_at = ? where token = ?').run(t + 500, T.lowScore);
    try {
      const j = JSON.parse((await call(own.port, '/signals.json?status=all')).body);
      const order = j.signals.map((x: { token: string }) => x.token);
      expect(order.indexOf(T.good)).toBeLessThan(order.indexOf(T.refused));
      expect(order.indexOf(T.refused)).toBeLessThan(order.indexOf(T.lowScore));
      expect(order[order.length - 1]).toBe(T.lowScore);
    } finally {
      db().prepare('update signals set scanned_at = ? where token = ?').run(t, T.lowScore);
      await own.close();
    }
  });

  it('a launch the checks did not reach yet shows its score as unknown, never 0', async () => {
    expect(shownOnchainScore('skip', 0, 'not in the Montra API yet')).toBe('unknown');
    expect(shownOnchainScore('skip', 0, '0 holders (< 20)')).toBe('unknown');
    expect(shownOnchainScore('skip', 12, 'not in the Montra API yet')).toBe('unknown');
    expect(shownOnchainScore('skip', 35, '3 holders (< 20)')).toBe(35);
    expect(shownOnchainScore('refused', 0, 'bundles 41%')).toBe(0);
    expect(shownOnchainScore('pass', 84, '34 holders')).toBe(84);
    const own = await start({ cacheTtlMs: 0 });
    const tok = '0x1234123412341234123412341234123412341234';
    db()
      .prepare(
        `insert into signals (token, name, symbol, scanned_at, onchain_status, onchain_score, onchain_reasons, checks_json, raw_json, updated_at)
         values (?, 'Fresh', 'FRSH', ?, 'skip', 0, ?, '{}', '{}', ?)`,
      )
      .run(tok, now(), JSON.stringify(['not in the Montra API yet']), now());
    try {
      const j = JSON.parse((await call(own.port, '/signals.json?status=all')).body);
      const row = j.signals.find((x: { token: string }) => x.token === tok);
      expect(row.onchain.score).toBe('unknown');
      expect(row.why).toBe('not listed on Montra yet');
    } finally {
      db().prepare('delete from signals where token = ?').run(tok);
      await own.close();
    }
  });

  it('positions: their own result against cost, apart from the market cap multiple', async () => {
    expect(positionPnl(90n, '0', '100')).toEqual({ wei: -10n, pct: -10 });
    expect(positionPnl(80n, '40', '100')).toEqual({ wei: 20n, pct: 20 });
    expect(positionPnl(null, '0', '100')).toBeNull();
    expect(positionPnl(10n, '0', '0')).toBeNull();
    const s = JSON.parse((await call(srv.port, '/state.json')).body);
    // The open position cannot be valued (no chain in tests): its result is unknown, never 0.
    expect(s.positions.open[0]).toMatchObject({ pnlHype: 'unknown', pnlPct: 'unknown' });
    expect(s.positions.open[0]).toHaveProperty('marketCapUsd');
    expect(s.limits).toMatchObject({ buyMaxSignalAgeSec: 300, exits: { stopLossPct: null, neverSellAtLoss: true } });
    expect(typeof s.limits.exitRulesSince).toBe('number');
  });

  it('/decisions.json: one plain line per attempt with scores and verdicts, server details scrubbed', async () => {
    const j = JSON.parse((await call(srv.port, '/decisions.json')).body);
    const d = j.decisions[0];
    expect(d).toMatchObject({ kind: 'not_bought', label: 'Not bought', text: 'builder red flag', onchainScore: 71, builder: { verdict: 'red_flag', score: 12 }, txUrl: null });
    expect(d.builder.githubUrl).toBe('https://github.com/neet-dev/neet');
    expect(j.nextBefore).toBe(d.id);
    expect(typeof j.exitRulesSince).toBe('number');
    const body = JSON.stringify(j);
    expect(body).not.toContain('10.1.2.3');
    expect(body).not.toContain('alchemy');
    expect(body).not.toContain('red_flag: never buy');
    expect(d).not.toHaveProperty('data_json');
    expect(d).not.toHaveProperty('reason');
  });

  it('/decisions.json: a planned buy that was refused is never Bought, and pages never cut a line', async () => {
    const own = await start({ cacheTtlMs: 0 });
    const ins = db().prepare(
      `insert into decisions (at, token, action, stage, reason, onchain_score, builder_score, builder_verdict, github_url, size_wei, size_usd, data_json, dry_run)
       values (?, ?, ?, ?, ?, 80, null, 'none', null, ?, ?, ?, 1)`,
    );
    const t = now() + 50;
    const tx = TX(9);
    const first = Number(ins.run(t, T.unknown, 'hold', 'onchain', 'on-chain pass, score 80; scan 1 s old (fresh), pool facts re-read', null, null, null).lastInsertRowid);
    ins.run(t, T.unknown, 'buy', 'gate', 'builder unknown: size cut to 50% (buyWithoutGithub is on, noGithubSizePct)', null, null, null);
    ins.run(t, T.unknown, 'buy', 'sizing', '0.08 HYPE (4.95 USD): 50% of the 10 USD max per trade; price 60.5 USD/HYPE from montra api (hypercore)', '80000000000000000', 4.95, null);
    ins.run(t, T.unknown, 'buy', 'post', 'call posted before the buy (post 10)', '80000000000000000', 4.95, null);
    ins.run(t, T.unknown, 'refused', 'send', 'simulation reverted: Execution reverted for an unknown reason.', '80000000000000000', 4.95, JSON.stringify({ txHash: null }));
    ins.run(t + 1, T.good, 'sell', 'exit', `take profit 3x (the initial + 10%): price 3.2x reached 3x: sell the initial + 10%, keep the rest as a moonbag; sold 10 tokens for 0.2 HYPE (tx ${tx})`, null, null, JSON.stringify({ txHash: tx }));
    try {
      const j = JSON.parse((await call(own.port, '/decisions.json?limit=2')).body);
      expect(j.decisions.map((x: { kind: string }) => x.kind)).toEqual(['sold', 'planned']);
      expect(j.decisions[0]).toMatchObject({ label: 'Sold', text: 'take profit 3x (the initial + 10%): sold 10 tokens for 0.2 HYPE', oldRules: false, txUrl: `https://elysium.kinetiq.xyz/explorer/tx/${tx}` });
      expect(j.decisions[1]).toMatchObject({ label: 'Planned, not bought', text: 'the transaction would have failed on chain, so it was not sent', sizeHype: '0.08' });
      // Hashes only as explorer links, never inside the text.
      expect(j.decisions.map((x: { text: string }) => x.text).join(' ')).not.toMatch(/0x[0-9a-f]{64}|\(post \d+\)|simulation reverted|noGithubSizePct/);
      // The next page starts below the whole attempt: none of its steps shows up again.
      const next = JSON.parse((await call(own.port, `/decisions.json?limit=5&before=${j.nextBefore}`)).body);
      expect(next.decisions.map((x: { token: string }) => x.token)).not.toContain(T.unknown);
      expect(next.decisions[0]).toMatchObject({ token: T.redFlag, kind: 'not_bought' });
    } finally {
      db().prepare('delete from decisions where id >= ?').run(first);
      await own.close();
    }
  });

  it('/burns.json and /settlements.json: amounts and tx hashes, nothing private', async () => {
    const b = JSON.parse((await call(srv.port, '/burns.json')).body);
    expect(b.totalBurned).toBe('1234567');
    expect(b.burns[0].note).not.toContain('/root');
    const s = JSON.parse((await call(srv.port, '/settlements.json')).body);
    const done = s.settlements.find((x: { week: string }) => x.week === '2026-W48');
    expect(done).toMatchObject({ status: 'done', profitHype: '0.96', buybackHype: '0.576', hwmAfterHype: '0.96' });
    // The settlement job stores { costs, buyback, swaps[], burns[] }: every hash is served, labelled.
    expect(done.txs.map((x: { hash: string; label: string }) => [x.hash, x.label])).toEqual([
      [TX(2), 'running costs transfer'],
      [TX(3), 'transfer to the buyback wallet'],
      [TX(4), 'buyback swap'],
      [TX(5), 'burn'],
    ]);
    expect(done).not.toHaveProperty('approvedBy');
  });

  it('unknown stays "unknown": no chain balance and no price', async () => {
    chain.getBalance.mockRejectedValueOnce(new Error('rpc down'));
    setHypeUsdForTest(null);
    const own = await start({ cacheTtlMs: 0 });
    try {
      const s = JSON.parse((await call(own.port, '/state.json')).body);
      expect(s.agent.balance).toMatchObject({ hype: 'unknown', usd: 'unknown' });
      expect(s.price).toMatchObject({ hypeUsd: 'unknown', source: 'unknown' });
      expect(s.profit.realizedUsdNow).toBe('unknown');
    } finally {
      setHypeUsdForTest({ usd: 40, source: 'test source', at: Date.now() });
      await own.close();
    }
  });

  it('caches per endpoint and answers 304 to a matching ETag', async () => {
    const own = await start({ cacheTtlMs: 60_000 });
    try {
      const a = await call(own.port, '/burns.json');
      db().prepare(`update burns set tokens_burned = '1'`).run();
      const b = await call(own.port, '/burns.json');
      expect(b.body).toBe(a.body);
      const c = await call(own.port, '/burns.json', { headers: { 'if-none-match': String(a.headers.etag) } });
      expect(c.status).toBe(304);
      expect(c.body).toBe('');
    } finally {
      db().prepare(`update burns set tokens_burned = '1234567000000000000000000'`).run();
      await own.close();
    }
  });
});

describe('public API /api/v1', () => {
  const V1 = ['/api/v1', '/api/v1/', '/api/v1/launches', '/api/v1/launches?status=all&chain=elysium&limit=5', '/api/v1/launches?status=signal', '/api/v1/builders', '/api/v1/stats', '/api/v1/activity', '/api/v1/agent', '/api/v1/agent/trades', '/api/v1/agent/decisions?mode=all', '/api/v1/wallets', '/api/v1/escope/burns', '/api/v1/escope/settlements', '/api/v1/perps', `/api/v1/tokens/${T.good}`, '/api/v1/elysium/launches', '/api/v1/elysium/launches?launchpad=kleos&limit=5'];

  it('every endpoint answers the envelope with CORS and no secret', async () => {
    for (const path of V1) {
      const r = await call(srv.port, path);
      expect(r.status, path).toBe(200);
      expect(r.headers['content-type']).toBe('application/json; charset=utf-8');
      expect(r.headers['access-control-allow-origin']).toBe('*');
      const j = JSON.parse(r.body);
      expect(j.meta.docs, path).toBe('https://elyscope.fun/docs/api');
      expect(typeof j.meta.generatedAt).toBe('number');
      expect(j.data, path).toBeTruthy();
      expectNoSecrets(r, path);
    }
  });

  it('the index lists every endpoint', async () => {
    const j = JSON.parse((await call(srv.port, '/api/v1')).body);
    const paths = j.data.endpoints.map((e: { path: string }) => e.path);
    expect(paths).toContain('/api/v1/elysium/lending');
    expect(paths).toContain('/api/v1/tokens/{address}');
  });

  it('one token, any case; an unknown token or path is a JSON 404', async () => {
    const a = JSON.parse((await call(srv.port, `/api/v1/tokens/${T.good.toUpperCase().replace('0X', '0x')}`)).body);
    expect(a.data.token).toBe(T.good);
    expect(a.data.onchain.status).toBe('pass');
    const miss = await call(srv.port, `/api/v1/tokens/0x${'9e'.repeat(20)}`);
    expect(miss.status).toBe(404);
    expect(JSON.parse(miss.body).error).toMatch(/never scanned/);
    const bad = await call(srv.port, '/api/v1/nope', { headers: { accept: 'text/html' } });
    expect(bad.status).toBe(404);
    expect(JSON.parse(bad.body).error).toMatch(/unknown endpoint/);
    expect((await call(srv.port, '/api/v1/tokens/0x123')).status).toBe(404);
  });

  it('launches: the limit and the status are applied', async () => {
    const j = JSON.parse((await call(srv.port, '/api/v1/launches?status=all&limit=2')).body);
    expect(j.data.status).toBe('all');
    expect(j.data.launches.length).toBeLessThanOrEqual(2);
    const odd = JSON.parse((await call(srv.port, '/api/v1/launches?status=<script>&limit=-4')).body);
    expect(odd.data.status).toBe('pass');
  });

  it('Elysium data: 503 while loading, the snapshot once read', async () => {
    setElysiumSnapshotForTest('lending', null);
    const wait = await call(srv.port, '/api/v1/elysium/lending');
    expect(wait.status).toBe(503);
    setElysiumSnapshotForTest('lending', { readAt: 1, stale: false, source: 'test', markets: [{ symbol: 'HYPE' }] });
    setElysiumSnapshotForTest('pools', {
      readAt: 1,
      stale: false,
      source: 'test',
      pools: [
        { address: '0x1', liquidityUsd: 5, volume24hUsd: 100 },
        { address: '0x2', liquidityUsd: 50, volume24hUsd: 1 },
      ],
    });
    // A new cache key each time: the lending answer above is not cached (errors never are).
    const l = JSON.parse((await call(srv.port, '/api/v1/elysium/lending/')).body);
    expect(l.data.markets[0].symbol).toBe('HYPE');
    const byVol = JSON.parse((await call(srv.port, '/api/v1/elysium/pools?sort=volume&limit=1')).body);
    expect(byVol.data.pools.map((p: { address: string }) => p.address)).toEqual(['0x1']);
    const byLiq = JSON.parse((await call(srv.port, '/api/v1/elysium/pools')).body);
    expect(byLiq.data.pools[0].address).toBe('0x2');
    setElysiumSnapshotForTest('lending', null);
    setElysiumSnapshotForTest('pools', null);
  });

  it('any Elysium token: listed, strict address, sources down give nulls with notes (not a 500)', async () => {
    const paths = JSON.parse((await call(srv.port, '/api/v1')).body).data.endpoints.map((e: { path: string }) => e.path);
    expect(paths).toContain('/api/v1/elysium/tokens/{address}');
    expect(paths).toContain('/api/v1/elysium/tokens/{address}/trades');
    for (const bad of ['/api/v1/elysium/tokens/0x123', `/api/v1/elysium/tokens/${T.good}0`, '/api/v1/elysium/tokens/%3Cscript%3E/trades']) {
      const r = await call(srv.port, bad);
      expect(r.status, bad).toBe(404);
      expect(JSON.parse(r.body).error).toMatch(/unknown endpoint/);
    }
    // The chain and every outside source are off here: each part is null and says why.
    for (const path of [`/api/v1/elysium/tokens/${T.good}`, `/api/v1/elysium/tokens/${T.good}/trades?limit=5`]) {
      const r = await call(srv.port, path);
      expect(r.status, path).toBe(200);
      expect(r.headers['access-control-allow-origin']).toBe('*');
      expectNoSecrets(r, path);
    }
    const j = JSON.parse((await call(srv.port, `/api/v1/elysium/tokens/${T.good}`)).body).data;
    expect(j.address).toBe(T.good);
    expect(j.token).toBeNull();
    expect(j.market).toBeNull();
    expect(j.holders).toBeNull();
    expect(j.sources.token.error).toBeTruthy();
    expect(j.sources.market.error).toBeTruthy();
    expect(j.elyscope.token).toBe(T.good);
  });

  it('read-only: POST is refused', async () => {
    expect((await call(srv.port, '/api/v1/launches', { method: 'POST' })).status).toBe(405);
  });

  it('wallets: a bad address is a JSON 400; with every source down the answer is nulls and notes, not a 500', async () => {
    const paths = JSON.parse((await call(srv.port, '/api/v1')).body).data.endpoints.map((e: { path: string }) => e.path);
    expect(paths).toContain('/api/v1/elysium/wallets/{address}');
    expect(paths).toContain('/api/v1/elysium/wallets/{address}/transactions');
    for (const bad of ['/api/v1/elysium/wallets/0x123', `/api/v1/elysium/wallets/0x${'zz'.repeat(20)}/transactions`]) {
      const r = await call(srv.port, bad);
      expect(r.status, bad).toBe(400);
      expect(JSON.parse(r.body).error).toMatch(/not a wallet address/);
    }
    const w = await call(srv.port, `/api/v1/elysium/wallets/0x${'ab'.repeat(20)}`);
    expect(w.status).toBe(200);
    const j = JSON.parse(w.body);
    expect(j.data.hype.balance).toBe('1.5'); // the mocked RPC balance
    expect(j.data.tokens).toBeNull();
    expect(j.data.notes.length).toBeGreaterThan(0);
    expectNoSecrets(w, 'wallet');
    const t = await call(srv.port, `/api/v1/elysium/wallets/0x${'ab'.repeat(20)}/transactions?limit=5`);
    expect(t.status).toBe(200);
    expect(JSON.parse(t.body).data).toMatchObject({ limit: 5, page: 1, transactions: null, tokenTransfers: null });
  });

  it('Elysium launches: one feed over the launchpads, Montra from the scanner, the scan result attached', async () => {
    const t = now();
    db()
      .prepare(
        `insert or ignore into pad_launches (token, launchpad, source, contract, creator, pool_id, name, symbol, block_number, tx_hash, log_index, launched_at, first_seen_at)
         values (?, 'kleos', 'kleos-v5', '0x1c24b6d08220c9584df1e3d8a15ad7b0d9bc2e6a', ?, null, 'Pad Coin', 'PAD', 999999999, ?, 0, ?, ?)`,
      )
      .run(`0x${'7a'.repeat(20)}`, `0x${'7b'.repeat(20)}`, `0x${'7c'.repeat(32)}`, t - 30, t);
    const all = JSON.parse((await call(srv.port, '/api/v1/elysium/launches?limit=100')).body);
    expect(all.data.launches[0]).toMatchObject({ launchpad: 'kleos', launchpadName: 'Kleos', token: `0x${'7a'.repeat(20)}`, symbol: 'PAD', scan: null });
    expect(all.data.launches[0].links.launchpad).toBe(`https://www.thekleos.pro/token/0x${'7a'.repeat(20)}`);
    const montra = all.data.launches.filter((l: { launchpad: string }) => l.launchpad === 'montra');
    for (const l of montra) expect(l.links.explorer).toMatch(/^https:\/\/elysium\.kinetiq\.xyz\/explorer\/address\/0x[0-9a-f]{40}$/);
    const odd = JSON.parse((await call(srv.port, '/api/v1/elysium/launches?launchpad=<x>&limit=0&before=zz')).body);
    expect(odd.data.launchpad).toBe('all');
    expect(odd.data.count).toBeLessThanOrEqual(1);
    // Not called before this test: its answer is cached for a few seconds.
    const padsRes = await call(srv.port, '/api/v1/elysium/launchpads');
    expect(padsRes.status).toBe(200);
    expect(padsRes.headers['access-control-allow-origin']).toBe('*');
    expectNoSecrets(padsRes, '/api/v1/elysium/launchpads');
    const pads = JSON.parse(padsRes.body);
    expect(pads.meta.docs).toBe('https://elyscope.fun/docs/api');
    const kleos = pads.data.launchpads.find((p: { id: string }) => p.id === 'kleos');
    expect(kleos.launches.total).toBe(1);
    expect(kleos.launches.last1h).toBe(1);
    const index = JSON.parse((await call(srv.port, '/api/v1')).body);
    const paths = index.data.endpoints.map((e: { path: string }) => e.path);
    expect(paths).toEqual(expect.arrayContaining(['/api/v1/elysium/launches', '/api/v1/elysium/launchpads']));
  });
});

describe('the score badge and page', () => {
  it('/badge/{address}.svg is an SVG any site may embed; a token we cannot read gets a grey badge', async () => {
    const r = await call(srv.port, `/badge/0x${'9e'.repeat(20)}.svg`);
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe('image/svg+xml; charset=utf-8');
    expect(r.headers['cross-origin-resource-policy']).toBe('cross-origin');
    expect(r.body.startsWith('<svg')).toBe(true);
    expect(r.body).toMatch(/not enough data|n\/a/);
    expect((await call(srv.port, '/badge/0x123.svg', { headers: { accept: 'text/html' } })).status).toBe(404);
  });

  it('/token and /token/{address} serve the score page', async () => {
    for (const p of ['/token', `/token/${T.good}`]) {
      const r = await call(srv.port, p);
      expect(r.status, p).toBe(200);
      expect(r.body).toContain('<script src="/token.js" defer></script>');
    }
  });
});

describe('pages and static files', () => {
  it('serves /, /terminal, /builders and /signals with a strict CSP and no secret', async () => {
    for (const path of ['/', '/terminal', '/terminal/', '/builders', '/builders/', '/signals', '/docs', '/docs/', '/docs/how-it-works', '/docs/tokenomics', '/docs/agent-wallet', '/tokenomics', '/roadmap', '/wallet', '/wallet/']) {
      const r = await call(srv.port, path);
      expect(r.status).toBe(200);
      expect(r.headers['content-type']).toBe('text/html; charset=utf-8');
      const csp = String(r.headers['content-security-policy']);
      expect(csp).toContain("script-src 'self'");
      expect(csp).not.toContain('unsafe-inline');
      expect(r.body).toContain('Elyscope');
      expect(r.body).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
      expect(r.body).not.toMatch(/\sstyle=/);
      expect(r.body).not.toMatch(/\son[a-z]+=/);
      expectNoSecrets(r, path);
    }
    const head = await call(srv.port, '/', { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.body).toBe('');
    expect(Number(head.headers['content-length'])).toBeGreaterThan(100);
  });

  it('unknown paths: a friendly HTML page for browsers, JSON for .json paths and JSON clients', async () => {
    const page = await call(srv.port, '/no-such-page', { headers: { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' } });
    expect(page.status).toBe(404);
    expect(page.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(page.headers['cache-control']).toBe('no-store');
    expect(page.body).toContain('Page not found');
    expect(page.body).toContain('href="/terminal"');
    expect(page.body).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>|\sstyle=|\son[a-z]+=/);
    expect(String(page.headers['content-security-policy'])).toContain("default-src 'none'");
    const plain = await call(srv.port, '/missing');
    expect(plain.status).toBe(404);
    expect(plain.headers['content-type']).toBe('text/html; charset=utf-8');
    for (const [path, accept] of [['/nope.json', 'text/html'], ['/missing', 'application/json']] as const) {
      const r = await call(srv.port, path, { headers: { accept } });
      expect(r.status, path).toBe(404);
      expect(r.headers['content-type'], path).toBe('application/json; charset=utf-8');
      expect(JSON.parse(r.body)).toEqual({ error: 'not found' });
    }
    const head = await call(srv.port, '/missing', { method: 'HEAD' });
    expect(head.status).toBe(404);
    expect(head.body).toBe('');
  });

  it('serves the fixed list of assets with the right types', async () => {
    const types: Record<string, string> = {
      '/app.css': 'text/css; charset=utf-8',
      '/common.js': 'text/javascript; charset=utf-8',
      '/home.js': 'text/javascript; charset=utf-8',
      '/terminal.js': 'text/javascript; charset=utf-8',
      '/builders.js': 'text/javascript; charset=utf-8',
      '/signals.js': 'text/javascript; charset=utf-8',
      '/wallet.js': 'text/javascript; charset=utf-8',
      '/docs.js': 'text/javascript; charset=utf-8',
      '/docs.css': 'text/css; charset=utf-8',
      '/docs/search.js': 'text/javascript; charset=utf-8',
      '/logo.png': 'image/png',
      '/hero-eye.png': 'image/png',
      '/favicon-32.png': 'image/png',
      '/favicon.ico': 'image/png',
      '/icon-192.png': 'image/png',
    };
    for (const [path, type] of Object.entries(types)) {
      const r = await call(srv.port, path);
      expect(r.status, path).toBe(200);
      expect(r.headers['content-type']).toBe(type);
    }
  });

  it('nothing outside the fixed list is reachable', async () => {
    for (const path of ['/.env', '/../.env', '/%2e%2e/.env', '/..%2f..%2f.env', '/src/config.ts', '/data/elyscope.sqlite', '/data/signals.json', '/index.html', '/public/app.css', '//etc/passwd', '/state.json/../.env', '/KILL']) {
      const r = await call(srv.port, path);
      expect(r.status, path).toBe(404);
      expectNoSecrets(r, path);
    }
  });

  it('pages are written for visitors: no raw JSON links, API URLs or internal switch names', () => {
    const dir = join(ROOT, 'src', 'web', 'public');
    for (const f of ['index.html', 'terminal.html', 'builders.html', 'signals.html', 'home.js', 'terminal.js', 'builders.js', 'signals.js', 'wallet.js', 'docs.js', ...readdirSync(join(dir, 'docs')).map((n) => `docs/${n}`)]) {
      const src = readFileSync(join(dir, f), 'utf8');
      expect(src, f).not.toMatch(/href="\/[a-z]+\.json/);
      expect(src, f).not.toMatch(/verifyTradesUrl|eth_getBalance|usdSource|DRY RUN|KILL|Montra API:/);
    }
  });

  it('every page links Home, Terminal, Builders and Docs with the social icons, and the home page sends Open terminal to /terminal', async () => {
    // /signals is the full list behind the terminal's New column: it marks Terminal.
    const current: Record<string, string> = { '/': '/', '/terminal': '/terminal', '/builders': '/builders', '/signals': '/terminal' };
    for (const path of Object.keys(current)) {
      const body = (await call(srv.port, path)).body;
      const nav = /<nav class="nav"[^>]*>([\s\S]*?)<\/nav>/.exec(body)?.[1] ?? '';
      expect([...nav.matchAll(/href="([^"]+)"/g)].map((m) => m[1]), path).toEqual(['/', '/terminal', '/builders', '/token', '/docs']);
      expect(nav.match(/aria-current="page"/g), path).toHaveLength(1);
      expect(nav, path).toContain(`<a href="${current[path]}" aria-current="page">`);
      const icons = /<p class="icons">([\s\S]*?)<\/p>/.exec(body)?.[1] ?? '';
      expect([...icons.matchAll(/href="([^"]+)"/g)].map((m) => m[1]), path).toEqual(['https://t.me/Elyscopebot', 'https://x.com/elyscope_ai', 'https://github.com/elyscope/elyscope']);
      expect(body.match(/Not financial advice/g), path).toHaveLength(1);
    }
    const home = (await call(srv.port, '/')).body;
    expect(home).toMatch(/<a class="btn primary" href="\/terminal">Open terminal<\/a>/);
    expect(home).toContain('<a class="btn" href="https://t.me/Elyscopebot"');
    expect(home).toContain('<a class="btn" href="https://x.com/elyscope_ai"');
    for (const id of ['c-scanned', 'c-passed', 'c-builders', 'c-wallet', 'running']) expect(home, id).toContain(`id="${id}"`);
    expect(home).toContain('<script src="/home.js" defer></script>');
    const term = (await call(srv.port, '/terminal')).body;
    expect(term).toContain('<script src="/terminal.js" defer></script>');
    expect(term).toContain('Public testing. Not financial advice.');
    for (const id of ['feed', 'pulse-bars', 'kpis', 'agent-addr', 'positions', 'activity', 'trades', 'decisions', 'burns', 'settlements']) {
      expect(term, id).toContain(`id="${id}"`);
    }
    const builders = (await call(srv.port, '/builders')).body;
    expect(builders).toContain('<title>Elysium Builders List</title>');
    expect(builders).toContain('<h1 id="h-builders">Elysium Builders List</h1>');
    expect(builders).toContain('<script src="/builders.js" defer></script>');
    expect(builders).toContain('Public testing. Not financial advice.');
    expect(builders).toContain('No builder has passed all checks yet.');
    for (const id of ['head-counts', 'list', 'list-search', 'list-empty', 'rules-onchain', 'rules-builder', 'recent', 'updated']) {
      expect(builders, id).toContain(`id="${id}"`);
    }
    // The docs: one sidebar with every page, the current one marked, and the live wallet on its page.
    const nav = JSON.parse(readFileSync(join(ROOT, 'src', 'web', 'docs-src', 'nav.json'), 'utf8')) as Array<{ pages: string[] }>;
    const slugs = nav.flatMap((g) => g.pages);
    for (const slug of slugs) {
      const path = slug === 'index' ? '/docs' : `/docs/${slug}`;
      const r = await call(srv.port, path);
      expect(r.status, path).toBe(200);
      const side = /<nav class="gb-side-nav"[^>]*>([\s\S]*?)<\/nav>/.exec(r.body)?.[1] ?? '';
      expect([...side.matchAll(/href="([^"]+)"/g)].map((m) => m[1]), path).toEqual(slugs.map((s) => (s === 'index' ? '/docs' : `/docs/${s}`)));
      expect(side.match(/aria-current="page"/g), path).toHaveLength(1);
      expect(side, path).toContain(`<a href="${path}" aria-current="page">`);
      expect(r.body, path).toContain('Not financial advice.');
      expect(r.body, path).toContain('<script src="/docs.js" defer></script>');
    }
    for (const [short, slug] of [['/tokenomics', 'tokenomics'], ['/roadmap', 'roadmap'], ['/wallet', 'agent-wallet']] as const) {
      expect((await call(srv.port, short)).body, short).toBe((await call(srv.port, `/docs/${slug}`)).body);
    }
    const wallet = (await call(srv.port, '/docs/agent-wallet')).body;
    expect(wallet).toContain('<script src="/wallet.js" defer></script>');
    for (const id of ['agent-addr', 'copy-addr', 'agent-explorer', 'agent-explorer-none', 'agent-balance', 'trades', 'trades-count', 'burns', 'burn-list', 'burn-total', 'updated']) {
      expect(wallet, id).toContain(`id="${id}"`);
    }
  });

  it('the docs pages are built from src/web/docs-src (run pnpm build:docs after editing)', () => {
    const built = buildDocs(join(ROOT, 'src', 'web', 'docs-src'));
    const dir = join(ROOT, 'src', 'web', 'public');
    for (const [rel, body] of built) expect(readFileSync(join(dir, rel), 'utf8'), rel).toBe(body);
    expect(readdirSync(join(dir, 'docs')).sort()).toEqual([...built.keys()].map((k) => k.slice('docs/'.length)).sort());
  });

  it('pages, styles and scripts contain no em or en dashes', () => {
    const dir = join(ROOT, 'src', 'web', 'public');
    for (const f of [...readdirSync(dir), ...readdirSync(join(dir, 'docs')).map((n) => `docs/${n}`), ...readdirSync(join(ROOT, 'src', 'web', 'docs-src')).map((n) => `../docs-src/${n}`)].filter((n) => /\.(html|css|js|txt|json)$/.test(n))) {
      expect(readFileSync(join(dir, f), 'utf8'), f).not.toMatch(new RegExp('[\\u2013\\u2014]'));
    }
  });
});

describe('read-only and rate limited', () => {
  it('every method other than GET and HEAD is 405', async () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'TRACE']) {
      for (const path of ['/state.json', '/', '/signals.json', '/approve']) {
        const own = method === 'TRACE' ? null : await call(srv.port, path, { method, headers: { 'content-type': 'application/json' } });
        if (!own) continue;
        expect(own.status, `${method} ${path}`).toBe(405);
        expect(own.headers.allow).toBe('GET, HEAD');
        expectNoSecrets(own, `${method} ${path}`);
      }
    }
  });

  it('limits each client IP, and trusts the proxy header only from loopback', async () => {
    const own = await start({ rateLimitPerMin: 5 });
    try {
      const codes: number[] = [];
      for (let i = 0; i < 6; i++) codes.push((await call(own.port, '/state.json')).status);
      expect(codes).toEqual([200, 200, 200, 200, 200, 429]);
      const limited = await call(own.port, '/signals.json');
      expect(limited.status).toBe(429);
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      // Another client behind the proxy has its own bucket.
      expect((await call(own.port, '/state.json', { headers: { 'x-real-ip': '203.0.113.9' } })).status).toBe(200);
      expect((await call(own.port, '/state.json', { headers: { 'x-forwarded-for': '198.51.100.1, 203.0.113.10' } })).status).toBe(200);
    } finally {
      await own.close();
    }
  });
});

describe('the web code never reaches secrets, the sender or the posting clients', () => {
  const read = (p: string): string => readFileSync(p, 'utf8');

  function graph(entry: string): Set<string> {
    const seen = new Set<string>();
    const stack = [entry];
    while (stack.length) {
      const file = stack.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      for (const m of read(file).matchAll(/from\s+'(\.[^']+)'/g)) {
        const next = resolve(dirname(file), m[1]!).replace(/\.js$/, '.ts');
        if (next.startsWith(join(ROOT, 'src'))) stack.push(next);
      }
    }
    return seen;
  }

  it('src/web and the web service do not import secrets or the sender', () => {
    const own = [
      ...readdirSync(join(ROOT, 'src', 'web'))
        .filter((f) => f.endsWith('.ts'))
        .map((f) => join(ROOT, 'src', 'web', f)),
      join(ROOT, 'src', 'services', 'web.ts'),
      join(ROOT, 'src', 'api', 'v1.ts'),
      join(ROOT, 'src', 'api', 'elysium.ts'),
      join(ROOT, 'src', 'api', 'wallets.ts'),
      join(ROOT, 'src', 'api', 'tokens.ts'),
      ...readdirSync(join(ROOT, 'src', 'api', 'sources'))
        .filter((f) => f.endsWith('.ts'))
        .map((f) => join(ROOT, 'src', 'api', 'sources', f)),
      join(ROOT, 'src', 'posting', 'signal-view.ts'),
      join(ROOT, 'src', 'posting', 'text.ts'),
      join(ROOT, 'src', 'montra', 'dexscreener.ts'),
    ];
    const code = (s: string): string => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const f of own) {
      const src = code(read(f));
      expect(src, f).not.toMatch(/import\s*\{[^}]*\bsecrets\b[^}]*\}\s*from/);
      // No code that reads .env: no ENV_PATH, no dotenv, no string literal naming a .env file.
      expect(src, f).not.toMatch(/ENV_PATH|ENV_TEST_PATH|dotenv|heldPrivateKey|['"`][^'"`\n]*\.env\b/);
      expect(src, f).not.toContain("from '../sender.js'");
    }
  });

  it('the import graph of the web server stays away from the sender and the posting clients', () => {
    const files = [...graph(join(ROOT, 'src', 'services', 'web.ts'))].map((f) => f.slice(ROOT.length + 1));
    for (const banned of ['src/sender.ts', 'src/posting/telegram.ts', 'src/posting/x.ts', 'src/posting/index.ts', 'src/posting/commands.ts', 'src/perps/exchange.ts', 'src/perps/sign.ts', 'src/perps/trader.ts']) {
      expect(files).not.toContain(banned);
    }
    expect(files).toContain('src/web/server.ts');
  });

  it('the web reads the launch feed but never runs the launchpad indexer', () => {
    const files = [...graph(join(ROOT, 'src', 'services', 'web.ts'))].map((f) => f.slice(ROOT.length + 1));
    expect(files).toContain('src/api/launches.ts');
    expect(files).not.toContain('src/launchpads/indexer.ts');
    const code = read(join(ROOT, 'src', 'api', 'launches.ts'));
    expect(code).not.toMatch(/\bsecrets\b|sender\.js/);
  });
});
