/**
 * Risk and schedule limits from config/risk.json. Re-read when the file
 * changes, so a human can lower or raise a limit without a restart. If the
 * file is missing or invalid, loadRisk() throws, and the send function treats
 * that as a refusal (fail closed).
 */
import { readFileSync, statSync } from 'node:fs';
import { z } from 'zod';
import { config } from './config.js';

const schedule = z
  .string()
  .regex(
    /^(daily \d{2}:\d{2}|weekly (mon|tue|wed|thu|fri|sat|sun) \d{2}:\d{2}|every \d+[mh])$/,
    'use "daily HH:MM", "weekly sun HH:MM" or "every 6h"',
  );

export const riskSchema = z.object({
  maxTradeUsd: z.number().positive(),
  /** Absolute cap per buy in HYPE, enforced whatever the HYPE/USD price says. */
  maxTradeHype: z.number().positive(),
  maxOpenPositions: z.number().int().positive(),
  /** null = no daily limit (owner decision 2026-12-07). */
  maxTradesPerDay: z.number().int().positive().nullable(),
  dailyLossStopUsd: z.number().max(0),
  totalDrawdownStopPct: z.number().min(-100).max(0),
  gasReserveHype: z.number().nonnegative(),
  slippageBps: z.number().int().min(1).max(1000),
  minOnchainScore: z.number().min(0).max(100),
  buyWithoutGithub: z.boolean(),
  noGithubSizePct: z.number().min(0).max(100),
  weakBuilderSizePct: z.number().min(0).max(100),
  maxSellImpactPct: z.number().positive(),
  callMaxAgeSec: z.number().int().positive(),
  /** The agent buys only signals whose pass (or builder verdict) is at most this old: fresh calls only. */
  buyMaxSignalAgeSec: z.number().int().positive().default(300),
  exits: z.object({
    /** null = no stop loss (owner decision 2026-12-07); a number is the loss in % that sells. */
    stopLossPct: z.number().max(0).nullable(),
    /** null = off. */
    trailingStopPct: z.number().positive().nullable(),
    /**
     * Each rung sells either sellPct % of the tokens bought, or (sellCostMultiple)
     * enough tokens to take out cost x sellCostMultiple (e.g. 1.1 = initial + 10%),
     * and keeps the rest as a moonbag.
     */
    takeProfit: z.array(
      z
        .object({
          atMultiple: z.number().gt(1),
          sellPct: z.number().gt(0).max(100).optional(),
          sellCostMultiple: z.number().gt(0).optional(),
        })
        .refine((r) => (r.sellPct === undefined) !== (r.sellCostMultiple === undefined), 'set exactly one of sellPct or sellCostMultiple'),
    ),
    /** null = off. */
    liquidityBreakPct: z.number().positive().nullable(),
    /** null = off. */
    timeStopHours: z.number().positive().nullable(),
    /** Hard guard: no sale below the entry price per token, whatever rule fires (owner rule). */
    neverSellAtLoss: z.boolean().default(true),
    /** Share of the position that is never sold (moonbag), in % of the tokens left. 0 = may sell everything. */
    moonbagPct: z.number().min(0).max(100).default(0),
    /**
     * A position open this long without reaching its take-profit is parked (owner
     * decision 2026-12-07): it no longer counts against maxOpenPositions, is never
     * sold at a loss, and the exit loop keeps watching it for the take-profit.
     * null = never park.
     */
    parkAfterHours: z.number().positive().nullable().default(null),
  }),
  posting: z.object({
    maxPostsPerHour: z.number().int().positive(),
    minScore: z.number().min(0).max(100),
  }),
  capital: z.object({ startingUsd: z.number().nonnegative() }),
  fees: z.object({ schedule }),
  buyback: z.object({
    schedule,
    minBalanceHype: z.number().nonnegative(),
    maxClipHype: z.number().positive(),
    maxClipImpactPct: z.number().positive(),
  }),
  settlement: z
    .object({
      schedule,
      minProfitUsd: z.number().nonnegative(),
      buybackPct: z.number().min(0).max(100),
      costsPct: z.number().min(0).max(100),
      staysPct: z.number().min(0).max(100),
      liveApprovalsRequired: z.number().int().nonnegative(),
    })
    .refine((s) => s.buybackPct + s.costsPct + s.staysPct === 100, {
      message: 'settlement split must sum to 100',
    }),
  /**
   * Copy trading (a second, separate buy source): follow the buys of the top
   * wallets found by src/copy/discover.ts. Off unless enabled; every copy buy
   * goes through the same buy path and sendTx() guards as a signal buy.
   */
  copyTrade: z
    .object({
      enabled: z.boolean().default(false),
      /** Distinct top wallets that must have bought the token within maxAgeSec. */
      minWallets: z.number().int().min(1).max(20).default(1),
      /** A top wallet's buy older than this (seconds) is not followed. */
      maxAgeSec: z.number().int().positive().max(3600).default(120),
      /** No copy when the pool price is more than this % above the wallet's entry. */
      maxRunUpPct: z.number().nonnegative().max(1000).default(30),
      /** USD per copy buy (never above maxTradeUsd). */
      sizeUsd: z.number().positive().default(5),
      /** How many of the ranked wallets are followed. */
      topN: z.number().int().min(1).max(100).default(20),
    })
    .optional(),
  /**
   * The Elysium Builders List (src/builder/list.ts, src/builder/recheck.ts) and the
   * agent's real-builder buy gate (src/agent/gate.ts realBuilderGate). Owner rules
   * 2026-12-07: listed builders are re-checked every recheckHours; the agent buys
   * only a verified real builder.
   */
  builders: z
    .object({
      /** Hours between two re-checks of one listed builder. */
      recheckHours: z.number().positive().max(168).default(6),
      /** Flagged when the repo has no commit for this many days after the listing. */
      quietDays: z.number().positive().default(14),
      /** Flagged when the dev (creator) wallet sold or moved more than this % of its tokens. */
      devSellFlagPct: z.number().min(0).max(100).default(50),
      /** Removed when the dev wallet sold more than this %. */
      devSellRemovePct: z.number().min(0).max(100).default(90),
      /** Flagged when the market cap fell more than this % from the listing. */
      mcapDropFlagPct: z.number().min(0).max(100).default(80),
      /** Removed when the market cap fell more than this %. */
      mcapDropRemovePct: z.number().min(0).max(100).default(95),
      /** The agent buys only a builder score at least this high. */
      buyMinScore: z.number().min(0).max(100).default(60),
      /** The agent buys only when the repo clearly belongs to the project (strong match). */
      buyRequireStrongMatch: z.boolean().default(true),
      /** The agent buys only when the GitHub owner account is at least this many days old. */
      buyMinAccountAgeDays: z.number().min(0).default(14),
      /**
       * Late confirmation (owner decision 2026-12-08, "strict + late confirmation"):
       * a pass whose builder check is ok but not confirmed by the project (neither
       * the repo nor its website names the token) is re-checked for this many hours
       * after the launch. Most real teams publish the contract address within the
       * first hours (README, website); after that a token is rarely still a fresh
       * buy, so the window stays short. 0 turns the re-checks off.
       */
      confirmWindowHours: z.number().min(0).max(48).default(6),
      /**
       * Minutes between two confirmation re-checks of one token. 10 minutes keeps
       * GitHub load modest (at most 36 re-checks per token over 6 hours, about 15
       * GitHub requests each) and still catches a confirmation soon after it is
       * published. A confirmation opens the buy window at that moment.
       */
      confirmEveryMin: z.number().min(1).max(240).default(10),
    })
    .optional(),
  launch: z.object({ maxFirstBuyHype: z.number().nonnegative() }),
  testTrade: z.object({ maxHype: z.number().positive() }),
  timezone: z.string().min(1),
});

export type Risk = z.infer<typeof riskSchema>;
export type CopyTradeConfig = NonNullable<Risk['copyTrade']>;
export type BuildersConfig = NonNullable<Risk['builders']>;

/** The Builders List settings with their defaults, also when risk.json has no builders block. */
export function buildersConfig(risk: Partial<Pick<Risk, 'builders'>>): BuildersConfig {
  return riskSchema.shape.builders.unwrap().parse(risk.builders ?? {});
}

/** The copy-trade settings with their defaults; disabled when risk.json has no copyTrade block. */
export function copyTradeConfig(risk: Pick<Risk, 'copyTrade'>): CopyTradeConfig {
  return risk.copyTrade ?? { enabled: false, minWallets: 1, maxAgeSec: 120, maxRunUpPct: 30, sizeUsd: 5, topN: 20 };
}

let cached: { risk: Risk; mtimeMs: number; path: string } | null = null;
let override: Risk | null = null;

export function loadRisk(): Risk {
  if (override) return override;
  const path = config.riskFile;
  const mtimeMs = statSync(path).mtimeMs;
  if (cached && cached.path === path && cached.mtimeMs === mtimeMs) return cached.risk;
  const risk = riskSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  cached = { risk, mtimeMs, path };
  return risk;
}

/** Tests only: pin a risk config (pass null to go back to the file). */
export function setRiskOverrideForTest(risk: Risk | null): void {
  override = risk;
}
