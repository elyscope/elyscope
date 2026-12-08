/**
 * SQLite storage (better-sqlite3, WAL). One file shared by every process:
 * scanner, agent, poster, jobs and the read-only web server.
 *
 * Conventions:
 * - Addresses are stored lowercase.
 * - On-chain amounts are stored as decimal strings of wei / token base units
 *   (bigint safe). Use toWei()/fromWei() helpers, never floats, for amounts.
 * - Timestamps are unix seconds.
 * - A value that is not known is NULL, never 0.
 */
import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { config } from './config.js';

export type DB = Database.Database;

const SCHEMA = `
create table if not exists kv (
  k text primary key,
  v text not null,
  updated_at integer not null
);

-- every Montra launch the watcher has seen (TokenLaunched + API cross-check)
create table if not exists launches (
  token text primary key,
  creator text,
  pool_id text,
  config_id integer,
  quote text,
  fee_recipient text,
  fee_locked integer,
  first_buy_in text,
  first_buy_out text,
  block_number integer,
  tx_hash text,
  log_index integer,
  launched_at integer,
  hook text,
  hook_known integer,
  source text not null,
  api_json text,
  first_seen_at integer not null
);
create index if not exists launches_block on launches(block_number);

-- owner buy approvals (src/agent/allow.ts): /allow <token> in Telegram lets the agent buy one
-- token whose builder score, repo match or account age is under the rules. Expires; never
-- lifts the red flag, LARP, Builders List flag, on-chain checks or any risk limit.
create table if not exists owner_allows (
  token text primary key,
  allowed_at integer not null,
  expires_at integer not null,
  allowed_by text not null
);

-- token launches on the other Elysium launchpads (src/launchpads, written by the jobs service).
-- Montra launches stay in launches; the public feed merges both.
create table if not exists pad_launches (
  token text primary key,
  launchpad text not null,               -- id in src/launchpads/registry.ts
  source text not null,                  -- the contract version that emitted the launch event
  contract text not null,
  creator text,
  pool_id text,                          -- Uniswap v4 pool id when the event carries it
  name text,
  symbol text,
  meta_tries integer not null default 0, -- name/symbol reads tried (given up after 3)
  block_number integer not null,
  tx_hash text not null,
  log_index integer not null,
  launched_at integer,                   -- block time; null until known
  graduated_at integer,                  -- bonding-curve launchpads: when it moved to a DEX (null: not known)
  dex_pool text,
  first_seen_at integer not null
);
create index if not exists pad_launches_block on pad_launches(block_number, log_index);
create index if not exists pad_launches_pad on pad_launches(launchpad, block_number);
create index if not exists pad_launches_time on pad_launches(launchpad, launched_at);

-- latest scan result per token: on-chain checks (phase 1) + builder check (phase 1b)
create table if not exists signals (
  token text primary key,
  name text,
  symbol text,
  scanned_at integer not null,
  onchain_status text not null,          -- 'pass' | 'refused' | 'skip'
  onchain_score integer not null,
  onchain_reasons text not null,         -- JSON string[]
  checks_json text not null,             -- JSON Record<checkName, {pass, value, reason}>
  raw_json text not null,                -- JSON raw numbers the checks used
  github_url text,
  github_source text,
  github_others text,                    -- JSON string[]
  builder_score integer,
  builder_verdict text,                  -- 'ok' | 'weak' | 'none' | 'unknown' | 'red_flag'
  builder_reasons text,                  -- JSON string[]
  builder_facts text,                    -- JSON raw facts
  builder_checked_at integer,
  updated_at integer not null
);
create index if not exists signals_scanned on signals(scanned_at);

-- append-only audit of every scan run
create table if not exists scan_runs (
  id integer primary key autoincrement,
  token text not null,
  at integer not null,
  status text not null,
  score integer not null,
  reasons text not null,
  checks_json text not null,
  raw_json text not null
);
create index if not exists scan_runs_token on scan_runs(token);

create table if not exists github_cache (
  url text primary key,
  etag text,
  status integer not null,
  body text,
  fetched_at integer not null
);

-- every message (or dry-run print) per channel; unique so a token posts once ever
create table if not exists posts (
  id integer primary key autoincrement,
  kind text not null,                    -- 'signal' | 'call' | 'exit' | 'buyback' | 'settlement' | 'recap' | 'alert'
  ref text not null,                     -- token address, position id, week, ...
  channel text not null,                 -- 'telegram' | 'x' | 'x_reply' | 'console'
  dry_run integer not null,
  message_id text,
  body text not null,
  created_at integer not null,
  unique (kind, ref, channel, dry_run)
);
create index if not exists posts_created on posts(created_at);

-- the Telegram URL buttons (reply_markup JSON) of a posts row, sent with it to every chat
create table if not exists post_markup (
  post_id integer primary key,           -- posts.id
  reply_markup text not null
);

-- public Telegram bot subscribers (/start, /stop): the chat id and dates only, nothing else about a user
create table if not exists subscribers (
  chat_id integer primary key,
  subscribed_at integer not null,
  active integer not null default 1,     -- 1 subscribed, 0 stopped or blocked
  stopped_at integer,                    -- /stop
  blocked_at integer                     -- Telegram answered 403 (bot blocked, user deactivated)
);
create index if not exists subscribers_active on subscribers(active, chat_id);

-- one background Telegram broadcast per posts row: every active subscriber, walked in chat_id order
create table if not exists broadcasts (
  id integer primary key autoincrement,
  post_id integer not null unique,       -- posts.id (kind, ref and the HTML body live there)
  created_at integer not null,
  status text not null default 'pending', -- 'pending' | 'done' | 'expired'
  cursor integer,                        -- last subscriber chat_id handled
  sent integer not null default 0,
  failed integer not null default 0,
  blocked integer not null default 0,
  done_at integer
);
create index if not exists broadcasts_status on broadcasts(status, id);

-- the agent's journal: every decision and refusal with reasons
create table if not exists decisions (
  id integer primary key autoincrement,
  at integer not null,
  token text,
  action text not null,                  -- 'buy' | 'skip' | 'sell' | 'hold' | 'refused'
  stage text not null,                   -- 'onchain' | 'builder' | 'gate' | 'sizing' | 'risk' | 'post' | 'send' | 'exit'
  reason text not null,
  onchain_score integer,
  builder_score integer,
  builder_verdict text,
  github_url text,
  size_wei text,
  size_usd real,
  data_json text,
  dry_run integer not null
);
create index if not exists decisions_at on decisions(at);

create table if not exists positions (
  id integer primary key autoincrement,
  token text not null,
  opened_at integer not null,
  closed_at integer,
  status text not null,                  -- 'open' | 'parked' | 'closed' (parked: see COLUMNS, parked_at)
  dry_run integer not null,
  cost_wei text not null,                -- HYPE spent, fees included
  tokens_bought text not null,
  tokens_left text not null,
  proceeds_wei text not null default '0',
  peak_value_wei text,
  tp_done text not null default '[]',
  exit_reason text,
  builder_verdict text,
  call_post_id integer
);
create index if not exists positions_status on positions(status, dry_run);

create table if not exists trades (
  id integer primary key autoincrement,
  position_id integer,
  token text not null,
  side text not null,                    -- 'buy' | 'sell'
  at integer not null,
  dry_run integer not null,
  amount_in text not null,
  amount_out text,
  quoted_out text,
  min_out text,
  usd_per_hype real,
  usd_source text,
  tx_hash text,
  status text not null,                  -- 'simulated' | 'confirmed' | 'failed'
  reason text
);
create index if not exists trades_at on trades(at);

-- the send function's ledger: every attempt, allowed or refused
create table if not exists sends (
  id integer primary key autoincrement,
  at integer not null,
  role text not null,
  purpose text not null,
  to_addr text not null,
  value_wei text not null,
  value_usd real,
  usd_source text,
  dry_run integer not null,
  status text not null,                  -- 'simulated' | 'sent' | 'confirmed' | 'failed' | 'refused'
  reason text,
  tx_hash text,
  gas_used text,
  ref text
);
create index if not exists sends_at on sends(at);

-- capital, never profit: the starting $100, fee deposits, manual top-ups
create table if not exists capital_events (
  id integer primary key autoincrement,
  at integer not null,
  type text not null,                    -- 'start' | 'fee_in' | 'top_up'
  amount_wei text not null,
  usd_per_hype real,
  tx_hash text,
  note text,
  dry_run integer not null
);

create table if not exists collections (
  id integer primary key autoincrement,
  at integer not null,
  role text not null,
  amount_wei text not null,
  distribute_tx text,
  collect_tx text,
  dry_run integer not null,
  status text not null,
  note text
);

create table if not exists burns (
  id integer primary key autoincrement,
  at integer not null,
  source text not null,                  -- 'buyback' | 'settlement'
  hype_in_wei text not null,
  tokens_bought text,
  tokens_burned text,
  swap_tx text,
  burn_tx text,
  supply_before text,
  supply_after text,
  dry_run integer not null,
  status text not null,
  note text
);

create table if not exists settlements (
  id integer primary key autoincrement,
  week text not null,
  at integer not null,
  dry_run integer not null,
  status text not null,                  -- 'done' | 'rolled' | 'skipped' | 'pending_approval' | 'approved' | 'failed' | 'expired'
  wallet_value_wei text,
  capital_in_wei text,
  taken_out_wei text,
  hwm_before_wei text,
  profit_wei text,
  buyback_wei text,
  costs_wei text,
  stays_wei text,
  hwm_after_wei text,
  wallet_after_wei text,
  usd_per_hype real,
  reason text,
  txs_json text,
  approved_by text,
  unique (week, dry_run)
);

-- Hyperliquid tokens (src/hl): SIGNALS ONLY. A separate table on purpose: the
-- trading agent reads only \`signals\` (Montra on Elysium) and never this one, so a
-- Hyperliquid token can never be bought. key = '<chain>:<address>'.
create table if not exists hl_signals (
  key text primary key,
  chain text not null,                   -- 'hyperevm' | 'hypercore'
  address text not null,                 -- ERC-20 address (hyperevm) or token id (hypercore), lowercase
  name text,
  symbol text,
  coin text,                             -- HyperCore spot pair, e.g. '@1199'
  pool text,                             -- HyperEVM pool address (or the DexScreener pair)
  dex text,
  source text not null,                  -- 'hyperevm_rpc' | 'geckoterminal' | 'dexscreener' | 'hl_info'
  created_at integer,                    -- launch: first pool (hyperevm) or deploy time (hypercore)
  first_seen_at integer not null,
  status text not null default 'new',    -- 'new' | 'old' (not new when first seen: never scanned) | 'pass' | 'refused' | 'skip'
  score integer,
  reasons text,                          -- JSON string[]
  checks_json text,
  market_json text,                      -- latest HlMarket
  links_json text,                       -- latest HlLinks
  raw_json text,                         -- token info and HyperCore details the checks used
  scanned_at integer,
  info_at integer,                       -- last GeckoTerminal token info read
  first_pass_at integer,
  github_url text,
  github_source text,
  github_others text,
  builder_score integer,
  builder_verdict text,                  -- 'ok' | 'weak' | 'none' | 'unknown' | 'red_flag'
  builder_reasons text,
  builder_facts text,
  builder_checked_at integer,
  updated_at integer not null
);
create index if not exists hl_signals_status on hl_signals(status, scanned_at);
create index if not exists hl_signals_created on hl_signals(coalesce(created_at, first_seen_at));
create index if not exists hl_signals_symbol on hl_signals(lower(symbol));

create table if not exists alerts (
  id integer primary key autoincrement,
  at integer not null,
  kind text not null,
  message text not null,
  sent integer not null
);
`;

/**
 * Columns added after the first deploy. Each is added once (when missing) to a
 * database created by an older SCHEMA, then backfilled. New databases get them
 * the same way, so SCHEMA above stays the original layout.
 */
const COLUMNS: ReadonlyArray<{ table: string; column: string; type: string; backfill?: string }> = [
  {
    // When the token first passed the on-chain checks. Set once, never overwritten
    // (triggers below): buy freshness is measured from it, not from a later rescan.
    table: 'signals',
    column: 'first_pass_at',
    type: 'integer',
    backfill: `update signals set first_pass_at = scanned_at where first_pass_at is null and onchain_status = 'pass'`,
  },
  {
    // When the first builder verdict was stored. Set once: a builder retry rewrites
    // builder_checked_at but never this, so an old pass never becomes "fresh" again.
    table: 'signals',
    column: 'first_verdict_at',
    type: 'integer',
    backfill: `update signals set first_verdict_at = builder_checked_at where first_verdict_at is null and builder_checked_at is not null`,
  },
  // Late confirmation (src/builder/confirm.ts, owner decision 2026-12-08). A pass whose
  // builder check is ok but not confirmed by the project is re-checked for
  // risk.builders.confirmWindowHours after the launch. Existing rows stay NULL.
  {
    // When a re-check found the project's confirmation AND a fresh on-chain re-check
    // passed. Set once. The agent's buy freshness counts from it (src/agent/signals.ts).
    table: 'signals',
    column: 'confirmed_at',
    type: 'integer',
  },
  // 'waiting' (re-checks running), 'confirmed' (confirmed_at set), 'onchain_failed'
  // (confirmed by the project, but the fresh on-chain re-check refused: never bought),
  // 'red_flag' (a re-check found a red flag). NULL: no late confirmation involved.
  { table: 'signals', column: 'confirm_state', type: 'text' },
  /** The last confirmation re-check (unix seconds) and how many ran. */
  { table: 'signals', column: 'confirm_checked_at', type: 'integer' },
  { table: 'signals', column: 'confirm_checks', type: 'integer' },
  /** What the last confirmation re-check found, in plain words. */
  { table: 'signals', column: 'confirm_note', type: 'text' },
  // Live sends: the nonce the transaction was signed with (reconciliation reads it).
  { table: 'sends', column: 'nonce', type: 'integer' },
  {
    // When a position was parked (status 'parked', owner decision 2026-12-07): open
    // longer than exits.parkAfterHours without its take-profit. A parked position
    // still holds its tokens and waits for the take-profit, never sold at a loss,
    // but no longer counts against maxOpenPositions. Positions already older than
    // that are parked by the agent's next loop (src/agent/park.ts), not here.
    table: 'positions',
    column: 'parked_at',
    type: 'integer',
  },
  // /perps off: this subscriber gets no Hyperliquid perps posts (1), everything else as before.
  { table: 'subscribers', column: 'perps_muted', type: 'integer not null default 0' },
];

const TRIGGERS = `
create trigger if not exists signals_first_pass_ins after insert on signals
when new.onchain_status = 'pass' and new.first_pass_at is null
begin
  update signals set first_pass_at = new.scanned_at where token = new.token;
end;
create trigger if not exists signals_first_pass_upd after update of onchain_status, scanned_at on signals
when new.onchain_status = 'pass' and new.first_pass_at is null
begin
  update signals set first_pass_at = new.scanned_at where token = new.token;
end;
create trigger if not exists signals_first_verdict_ins after insert on signals
when new.builder_checked_at is not null and new.first_verdict_at is null
begin
  update signals set first_verdict_at = new.builder_checked_at where token = new.token;
end;
create trigger if not exists signals_first_verdict_upd after update of builder_checked_at on signals
when new.builder_checked_at is not null and new.first_verdict_at is null
begin
  update signals set first_verdict_at = new.builder_checked_at where token = new.token;
end;

-- scan_runs retention deletes by age
create index if not exists scan_runs_at on scan_runs(at);
-- the late-confirmation re-checks look at recent passes only
create index if not exists signals_first_pass on signals(first_pass_at) where first_pass_at is not null;
-- one buy per token: the send function looks up earlier sends by purpose and ref
create index if not exists sends_purpose_ref on sends(purpose, ref);
create index if not exists sends_tx_hash on sends(tx_hash);
`;

/**
 * Copy trading (src/copy/*), added 2026-12-07. A separate buy source with its own
 * tables; the raw Montra trade cache it scores from lives in its own file
 * (src/copy/cache.ts), never in this database.
 */
const COPY_TABLES = `
-- the ranked smart wallets of the last discovery run (replaced every run)
create table if not exists smart_wallets (
  wallet text primary key,
  rank integer not null,
  score real not null,
  pnl_hype real not null,                -- realized PnL in HYPE over the lookback, sells with a known cost only
  win_rate real not null,                -- wins / closed round trips
  closed_trips integer not null,
  wins integer not null,
  tokens integer not null,               -- distinct tokens traded
  x3_entries integer not null,           -- first buys the token later traded 3x above
  trades integer not null,
  stats_json text not null,              -- every number the score used
  updated_at integer not null
);
create index if not exists smart_wallets_rank on smart_wallets(rank);

-- buys of tracked wallets seen by the copy watcher (one row per wallet, token and transaction)
create table if not exists copy_signals (
  id integer primary key autoincrement,
  wallet text not null,
  token text not null,
  tx_hash text not null,
  bought_at integer not null,            -- the wallet's buy, block time
  quote_wei text,                        -- HYPE it paid, the hook fee included
  token_amount text,
  price real,                            -- pool price after its swap, HYPE per token (null when unknown)
  seen_at integer not null,
  unique (wallet, token, tx_hash)
);
create index if not exists copy_signals_at on copy_signals(bought_at);

-- positions opened by a copy buy: the wallets followed
create table if not exists copy_buys (
  position_id integer primary key,       -- positions.id
  token text not null,
  wallets_json text not null,            -- JSON string[] of the wallets followed
  n_wallets integer not null,
  at integer not null,
  dry_run integer not null
);
`;

/**
 * The Elysium Builders List (src/builder/list.ts), added 2026-12-07: every token
 * that passed on chain with builder verdict ok, its status (active, flagged,
 * removed) from the scheduled re-checks (src/builder/recheck.ts), and every
 * status change. A token enters once and is never deleted; 'removed' is final
 * unless a human resets it.
 */
const BUILDERS_TABLES = `
create table if not exists builders_list (
  token text primary key,
  name text,
  symbol text,
  github_url text not null,
  x_url text,
  onchain_score integer,
  builder_score integer,                 -- at listing
  evidence text,                         -- the main evidence at listing (first builder reason)
  checked_at integer,                    -- the builder check that listed it ("date checked")
  listed_at integer not null,
  status text not null default 'active', -- 'active' | 'flagged' | 'removed'
  status_reason text,                    -- plain reason of the current status (null while active)
  status_at integer not null,
  rechecked_at integer,                  -- last completed re-check
  next_check_at integer not null,
  recheck_error text,                    -- last transient failure (GitHub or API unreadable), null when fine
  current_score integer,                 -- builder score of the last re-check
  base_head_sha text,                    -- newest commit at listing: history rewrites are measured against it
  base_contributors integer,             -- human contributors at listing
  base_mcap_usd real,                    -- market cap at listing (from the scan)
  base_liq_hype real,                    -- HYPE in the pool at listing
  creator text,                          -- the dev (creator) wallet
  creator_peak text,                     -- most tokens the dev wallet held (base units), first buy included
  repo_missing_since integer,            -- first re-check that found the repo missing
  last_json text,                        -- the last re-check: facts and reasons
  snapshot_json text,                    -- what the repo contains (src/builder/snapshot.ts), refreshed by each re-check
  updated_at integer not null
);
create index if not exists builders_list_due on builders_list(status, next_check_at);

create table if not exists builders_status (
  id integer primary key autoincrement,
  token text not null,
  at integer not null,
  from_status text,                      -- null for the listing itself
  to_status text not null,
  reason text not null,
  posted_at integer,                     -- the Telegram "Builders List update" went out (or was skipped, see post_note)
  post_note text
);
create index if not exists builders_status_token on builders_status(token, id);
create index if not exists builders_status_post on builders_status(posted_at, id);
`;

/** Lists every stored verified builder that is not on the list yet (idempotent; the baselines fill in on the first re-check). */
const BUILDERS_BACKFILL = `
insert or ignore into builders_list (token, name, symbol, github_url, onchain_score, builder_score, evidence, checked_at,
  listed_at, status, status_at, next_check_at, current_score, base_head_sha, updated_at)
select token, name, symbol, github_url, onchain_score, builder_score,
  case when json_valid(builder_reasons) then json_extract(builder_reasons, '$[0]') end,
  builder_checked_at, coalesce(builder_checked_at, scanned_at), 'active', coalesce(builder_checked_at, scanned_at),
  0, builder_score,
  case when json_valid(builder_facts) then json_extract(builder_facts, '$.facts.commits.headSha') end,
  coalesce(builder_checked_at, scanned_at)
from signals
where onchain_status = 'pass' and builder_verdict = 'ok' and coalesce(github_url, '') <> ''
  -- never a token its project has not confirmed (src/builder/list.ts listBuilder refuses it too)
  and coalesce(case when json_valid(builder_facts) then json_extract(builder_facts, '$.evidence.tokenLink') end, '') not in ('claimed', 'conflict');
`;

/**
 * Hyperliquid perps (src/perps/*), added 2026-12-07: hourly calls on the main
 * perp markets, their outcomes, the positions the perps unit opens on its own
 * Hyperliquid account (or simulates while PERPS_DRY_RUN is on), every exchange
 * action, and the market context (liquidations, whale positions). Separate from
 * the Elysium agent: nothing here is read by src/agent, the ledger or the
 * weekly settlement. Prices and USD amounts are REAL (they are not chain
 * amounts); timestamps are unix seconds; unknown is NULL, never 0.
 */
const PERPS_TABLES = `
-- one row per call (a scored coin hour that passed the threshold, the band and the caps)
create table if not exists perps_calls (
  id integer primary key autoincrement,
  coin text not null,
  hour_at integer not null,              -- the hourly candle close it was scored on
  direction text not null,               -- 'long' | 'short'
  score integer not null,
  momentum integer not null,
  whale_flow integer not null,
  band text not null,
  reasons text not null,                 -- JSON string[], plain words
  raw_json text not null,                -- the score inputs
  context_json text,                     -- liquidations and whale positions at the call (informational, not scored)
  entry_px real not null,                -- mark price at the call
  entry_at integer not null,
  trade text not null,                   -- 'signal' (signal only) | 'trade' (a position is opened for it)
  price_1h real, price_4h real, price_24h real,
  move_1h real, move_4h real, move_24h real,   -- % in the call's favour
  max_fav real, max_adv real,                  -- % within 24 h
  hit integer,                                 -- 1: +5% in favour within 24 h, 0: not, null: running
  outcome_at integer,
  done integer not null default 0,
  unique (coin, hour_at)
);
create index if not exists perps_calls_at on perps_calls(entry_at);
create index if not exists perps_calls_open on perps_calls(done, entry_at);

-- the positions of the perps account (dry_run 1: simulated, no order was sent)
create table if not exists perps_positions (
  id integer primary key autoincrement,
  call_id integer not null unique,
  coin text not null,
  direction text not null,
  dry_run integer not null,
  status text not null,                  -- 'opening' | 'open' | 'closed' | 'failed'
  margin_usd real not null,
  leverage integer not null,
  size real,                             -- coins, after the fill
  entry_px real,
  opened_at integer,
  sl_px real,
  tp_px real,
  sl_oid integer,
  tp_oid integer,
  exit_px real,
  exit_reason text,                      -- 'stop_loss' | 'take_profit' | 'time' | 'manual' | 'stop_missed'
  closed_at integer,
  fees_usd real,
  funding_usd real,                      -- paid (positive) or received (negative)
  pnl_usd real,                          -- net: price result - fees - funding
  note text,
  created_at integer not null
);
create index if not exists perps_positions_status on perps_positions(status, dry_run);

-- every Hyperliquid exchange action the order function handled: refused, simulated, sent
create table if not exists perps_orders (
  id integer primary key autoincrement,
  at integer not null,
  kind text not null,                    -- 'leverage' | 'open' | 'stop' | 'take_profit' | 'close' | 'cancel'
  position_id integer,
  coin text,
  dry_run integer not null,
  status text not null,                  -- 'refused' | 'simulated' | 'sent' | 'ok' | 'error'
  reason text,
  request_json text,                     -- the action (never a signature or a key)
  response_json text,
  oid integer,
  avg_px real,
  filled_sz real
);
create index if not exists perps_orders_pos on perps_orders(position_id, id);
create index if not exists perps_orders_at on perps_orders(at);

-- latest asset context per coin (mark, funding, open interest, volume)
create table if not exists perps_ctx (
  coin text primary key,
  asset integer not null,
  sz_decimals integer not null,
  max_leverage integer,
  mark_px real, oracle_px real, mid_px real,
  open_interest real,                    -- in coins
  prev_day_px real,
  day_ntl_vlm real,
  funding real,
  premium real,
  updated_at integer not null
);

-- hourly funding history (kept 30 days)
create table if not exists perps_funding (
  coin text not null,
  time integer not null,                 -- ms
  rate real not null,
  premium real,
  primary key (coin, time)
);

-- the trade stream (websocket), counted per coin and minute: taker buys and sells
create table if not exists perps_trade_min (
  coin text not null,
  minute integer not null,               -- unix seconds, start of the minute
  n integer not null,
  buy_ntl real not null,
  sell_ntl real not null,
  max_ntl real not null,
  primary key (coin, minute)
);

-- liquidations seen on the public streams, per exchange, coin, minute and side liquidated
create table if not exists perps_liqs (
  exchange text not null,                -- 'binance' | 'bybit' | 'okx'
  coin text not null,                    -- Hyperliquid coin name
  minute integer not null,
  side text not null,                    -- 'long' | 'short' (the positions that were liquidated)
  ntl_usd real not null,
  n integer not null,
  primary key (exchange, coin, minute, side)
);
create index if not exists perps_liqs_minute on perps_liqs(minute);

-- wallets tracked for whale positions (from the public leaderboard)
create table if not exists perps_whales (
  address text primary key,
  account_usd real,
  rank integer not null,
  checked_at integer,
  updated_at integer not null
);

-- their open positions, replaced per wallet on every check
create table if not exists perps_whale_pos (
  address text not null,
  coin text not null,
  size real not null,                    -- signed: + long, - short
  entry_px real,
  liq_px real,                           -- null when the exchange gives none (no liquidation risk)
  leverage real,
  ntl_usd real not null,
  updated_at integer not null,
  primary key (address, coin)
);
create index if not exists perps_whale_pos_coin on perps_whale_pos(coin);

-- fills of the tracked whales per coin and minute: 'sqd' (SQD portal, hyperliquid-fills) or 'ws' (the public trade stream)
create table if not exists perps_whale_flow (
  coin text not null,
  minute integer not null,
  source text not null,
  buy_ntl real not null,                 -- USD the tracked wallets bought
  sell_ntl real not null,                -- USD they sold
  n integer not null,
  primary key (coin, minute, source)
);
create index if not exists perps_whale_flow_minute on perps_whale_flow(minute);

-- context recorded every scoring hour for every scored coin (to measure later whether it has an edge)
create table if not exists perps_context_hist (
  hour_at integer not null,
  coin text not null,
  score integer,
  direction text,
  mark_px real,
  liq_long_1h real, liq_short_1h real,           -- USD liquidated on Binance, Bybit and OKX in the last hour
  whale_long_near real, whale_short_near real,   -- USD of tracked whale positions near liquidation
  cluster_below real, cluster_above real,        -- USD of tracked positions liquidating within nearLiqPct below / above
  coverage_json text,                            -- which sources were live in that hour
  primary key (hour_at, coin)
);
`;

/** Adds the COLUMNS a database lacks (idempotent), then the triggers and indexes. Exported for tests. */
export function migrate(d: DB): void {
  for (const c of COLUMNS) {
    const cols = d.pragma(`table_info(${c.table})`) as Array<{ name: string }>;
    // A table this (old or minimal) database does not have yet gets the column with its SCHEMA later.
    if (!cols.length || cols.some((x) => x.name === c.column)) continue;
    d.exec(`alter table ${c.table} add column ${c.column} ${c.type}`);
    if (c.backfill) d.exec(c.backfill);
  }
  d.exec(TRIGGERS);
  d.exec(COPY_TABLES);
  d.exec(BUILDERS_TABLES);
  d.exec(PERPS_TABLES);
  // Only on a full signals table (a test may migrate a minimal old one).
  const sigCols = new Set((d.pragma('table_info(signals)') as Array<{ name: string }>).map((c) => c.name));
  if (['github_url', 'builder_verdict', 'builder_reasons', 'builder_facts', 'builder_score', 'name', 'symbol', 'onchain_score'].every((c) => sigCols.has(c))) {
    d.exec(BUILDERS_BACKFILL);
  }
}

let instance: DB | null = null;

/**
 * How long a statement waits for another process's write lock before it fails
 * with "database is locked". Every process (scanner, agent, poster, jobs, web)
 * opens the file through openDatabase(), so every connection gets it. Write
 * transactions use .immediate(): they take the write lock at BEGIN, where this
 * timeout applies, instead of failing at once when a read turns into a write.
 */
export const BUSY_TIMEOUT_MS = 5000;

/** Opens (and migrates) a database file with WAL and the busy timeout. Exported for tests. */
export function openDatabase(path: string): DB {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const d = new Database(path);
  d.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
  d.pragma('journal_mode = WAL');
  d.exec(SCHEMA);
  migrate(d);
  return d;
}

/** The shared database handle for this process. */
export function db(): DB {
  if (!instance) instance = openDatabase(config.dbPath);
  return instance;
}

/** Tests only: replace the handle with a fresh in-memory database. */
export function useTestDb(): DB {
  instance = openDatabase(':memory:');
  return instance;
}

export const now = (): number => Math.floor(Date.now() / 1000);

export function kvGet(k: string): string | undefined {
  const row = db().prepare('select v from kv where k = ?').get(k) as { v: string } | undefined;
  return row?.v;
}

export function kvSet(k: string, v: string): void {
  db()
    .prepare(
      'insert into kv (k, v, updated_at) values (?, ?, ?) on conflict(k) do update set v = excluded.v, updated_at = excluded.updated_at',
    )
    .run(k, v, now());
}

/** JSON.stringify that writes bigints as decimal strings. */
export function toJson(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x));
}
