/**
 * The jobs service loop (started by src/services/jobs.ts, systemd unit
 * elyscope-jobs with ELYSCOPE_KEY_ROLES=AGENT,BUYBACK):
 *
 *   fees        risk.fees.schedule        a missed slot is caught up whenever the service is back
 *   buyback     risk.buyback.schedule     caught up within 6 h, else recorded as missed
 *   settlement  risk.settlement.schedule  caught up within 24 h, else recorded as missed
 *   recap       risk.settlement.schedule  right after the settlement of the same slot
 *   approved settlements are executed on every tick (after /approve, or a retry)
 *   monitor     every other tick (about once a minute)
 *   builders    every tick: re-checks up to 2 due Builders List entries (each one every
 *               risk.builders.recheckHours) and posts pending status changes
 *               (src/builder/recheck.ts); read-only, no key used
 *   launchpads  every tick: one bounded pass (about 12 s at most) of the launchpad
 *               indexer (src/launchpads/indexer.ts): new token launches on the other
 *               Elysium launchpads into pad_launches; read-only, no key used
 *
 * Every 30 s it compares each job's latest slot with the one it last handled
 * (kv jobs:last:<name>). On the very first start nothing runs: each job waits
 * for its next slot (run one by hand with src/jobs/run.ts). A job that throws
 * or reports a failure alerts (throttled) and is retried 10 minutes later, at
 * most 3 times per slot. Jobs run one at a time, never overlapping. Nothing in
 * here lets the process crash.
 */
import { kvGet, kvSet } from '../db.js';
import { heldRoles } from '../env.js';
import { errMsg, logger } from '../log.js';
import { loadRisk, type Risk } from '../risk.js';
import { isKilled } from '../state.js';
import { runBuildersRecheck } from '../builder/recheck.js';
import { runLaunchpadIndexer } from '../launchpads/indexer.js';
import { runBuyback } from './buyback.js';
import { runFees } from './fees.js';
import { alertJobError, runMonitor } from './monitor.js';
import { runRecap } from './recap.js';
import { formatSlot, nextRun, parseSchedule, prevRun } from './schedule.js';
import { resumeApprovedSettlements, runSettlement } from './settle.js';
import { configuredLive, sleep } from './util.js';

const log = logger('jobs.service');

export const TICK_MS = 30_000;
export const MAX_ATTEMPTS = 3;
export const RETRY_DELAY_SEC = 600;

export interface JobOutcome {
  failed: boolean;
  summary: string;
  lines?: string[];
}

export interface ScheduledJob {
  name: string;
  schedule(risk: Risk): string;
  /** A slot older than this many seconds is not caught up (recorded as missed, with an alert). */
  graceSec: number;
  run(slot: Date): Promise<JobOutcome>;
}

export interface RunnerDeps {
  nowMs(): number;
  loadRisk(): Risk;
  alertJobError(job: string, error: unknown): Promise<void>;
  runMonitor(): Promise<unknown>;
  resume(): Promise<unknown>;
  /** The Builders List re-checks (optional: tests may leave it out). */
  builders?(): Promise<unknown>;
  /** The launchpad indexer pass (optional: tests may leave it out). */
  launchpads?(): Promise<unknown>;
}

interface FailState {
  slot: number;
  attempts: number;
  retryAt: number;
}

function readFail(key: string): FailState | null {
  const v = kvGet(key);
  if (!v) return null;
  try {
    return JSON.parse(v) as FailState;
  } catch {
    return null;
  }
}

export function defaultJobs(): ScheduledJob[] {
  return [
    {
      name: 'fees',
      schedule: (r) => r.fees.schedule,
      graceSec: Number.POSITIVE_INFINITY,
      run: async () => {
        const r = await runFees();
        return { failed: r.status === 'failed', summary: r.reason ?? r.status, lines: r.lines };
      },
    },
    {
      name: 'buyback',
      schedule: (r) => r.buyback.schedule,
      graceSec: 6 * 3600,
      run: async () => {
        const r = await runBuyback();
        return { failed: r.status === 'failed', summary: r.reason ?? r.status, lines: r.lines };
      },
    },
    {
      name: 'settlement',
      schedule: (r) => r.settlement.schedule,
      graceSec: 24 * 3600,
      run: async (slot) => {
        const r = await runSettlement({ slot });
        return { failed: r.status === 'failed', summary: `${r.week} ${r.status}: ${r.reason}`, lines: r.lines };
      },
    },
    {
      name: 'recap',
      schedule: (r) => r.settlement.schedule,
      graceSec: 24 * 3600,
      run: async (slot) => {
        const r = await runRecap({ slot });
        return { failed: false, summary: `${r.week} ${r.posted ? 'posted' : `not posted (${r.reason ?? 'unknown'})`}`, lines: r.lines };
      },
    },
  ];
}

export function createRunner(jobs: ScheduledJob[], deps: RunnerDeps): { tick(): Promise<void> } {
  let ticks = 0;

  async function guard(name: string, fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      log.error(`${name} failed`, { error: errMsg(e) });
      await deps.alertJobError(name, e).catch(() => undefined);
    }
  }

  async function maybeRun(job: ScheduledJob, risk: Risk, nowSec: number): Promise<void> {
    let slotSec: number;
    try {
      const slot = prevRun(parseSchedule(job.schedule(risk)), new Date(nowSec * 1000), risk.timezone);
      slotSec = Math.floor(slot.getTime() / 1000);
    } catch (e) {
      await deps.alertJobError(job.name, e);
      return;
    }
    const lastKey = `jobs:last:${job.name}`;
    const last = Number(kvGet(lastKey) ?? NaN);
    if (!Number.isFinite(last)) {
      kvSet(lastKey, String(slotSec));
      log.info('first start: the job waits for its next slot', { job: job.name });
      return;
    }
    if (slotSec <= last) return;
    if (nowSec - slotSec > job.graceSec) {
      kvSet(lastKey, String(slotSec));
      const when = new Date(slotSec * 1000).toISOString();
      log.warn('missed slot not caught up', { job: job.name, slot: when });
      await deps.alertJobError(job.name, `missed its ${when} slot (the service was down too long); run it by hand if needed`);
      return;
    }

    const failKey = `jobs:fail:${job.name}`;
    const fail = readFail(failKey);
    if (fail && fail.slot === slotSec && nowSec < fail.retryAt) return;
    const attempts = fail && fail.slot === slotSec ? fail.attempts : 0;

    let failed = false;
    let error: unknown = null;
    try {
      const out = await job.run(new Date(slotSec * 1000));
      failed = out.failed;
      if (failed) error = out.summary;
      log.info('job ran', { job: job.name, slot: new Date(slotSec * 1000).toISOString(), failed, summary: out.summary });
      for (const line of out.lines ?? []) log.info(line, { job: job.name });
    } catch (e) {
      failed = true;
      error = e;
      log.error('job threw', { job: job.name, error: errMsg(e) });
    }
    if (!failed) {
      kvSet(lastKey, String(slotSec));
      kvSet(failKey, '');
      return;
    }
    const n = attempts + 1;
    await deps.alertJobError(job.name, `${errMsg(error)} (attempt ${n} of ${MAX_ATTEMPTS})`).catch(() => undefined);
    if (n >= MAX_ATTEMPTS) {
      kvSet(lastKey, String(slotSec));
      kvSet(failKey, '');
      log.error('job gave up on this slot', { job: job.name, attempts: n });
    } else {
      kvSet(failKey, JSON.stringify({ slot: slotSec, attempts: n, retryAt: nowSec + RETRY_DELAY_SEC } satisfies FailState));
    }
  }

  async function tick(): Promise<void> {
    ticks += 1;
    const nowSec = Math.floor(deps.nowMs() / 1000);
    try {
      kvSet('heartbeat:jobs', String(nowSec));
      if (!kvGet('jobs:first_start')) kvSet('jobs:first_start', String(nowSec));
    } catch (e) {
      log.error('kv write failed', { error: errMsg(e) });
    }
    let risk: Risk | null = null;
    try {
      risk = deps.loadRisk();
    } catch (e) {
      // Fail closed: no scheduled money job runs on an invalid risk config.
      await guard('risk-config', async () => deps.alertJobError('risk-config', e));
    }
    if (risk) {
      for (const job of jobs) {
        try {
          await maybeRun(job, risk, nowSec);
        } catch (e) {
          log.error('scheduler error', { job: job.name, error: errMsg(e) });
        }
      }
    }
    await guard('settlement-resume', deps.resume);
    if (ticks % 2 === 1) await guard('monitor', deps.runMonitor);
    if (deps.builders) await guard('builders', deps.builders);
    if (deps.launchpads) await guard('launchpads', deps.launchpads);
  }

  return { tick };
}

/** Starts the loop. Never resolves; stops on SIGTERM/SIGINT after the running job finishes (max 80 s). */
export function startJobsService(): void {
  const runner = createRunner(defaultJobs(), {
    nowMs: () => Date.now(),
    loadRisk,
    alertJobError,
    runMonitor: () => runMonitor(),
    resume: () => resumeApprovedSettlements(),
    builders: () => runBuildersRecheck(),
    launchpads: () => runLaunchpadIndexer(),
  });
  let stopping = false;
  let current: Promise<void> | null = null;
  let timer: NodeJS.Timeout | undefined;

  const loop = async (): Promise<void> => {
    if (stopping) return;
    current = runner.tick().catch((e: unknown) => log.error('tick failed', { error: errMsg(e) }));
    await current;
    current = null;
    if (!stopping) timer = setTimeout(() => void loop(), TICK_MS);
  };

  process.on('unhandledRejection', (e) => {
    log.error('unhandled rejection', { error: errMsg(e) });
    void alertJobError('jobs-service', e).catch(() => undefined);
  });
  process.on('uncaughtException', (e) => {
    log.error('uncaught exception', { error: errMsg(e) });
    void alertJobError('jobs-service', e).catch(() => undefined);
  });
  const stop = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    if (timer) clearTimeout(timer);
    log.info('stopping', { signal });
    if (current) await Promise.race([current, sleep(80_000)]);
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop('SIGTERM'));
  process.on('SIGINT', () => void stop('SIGINT'));

  try {
    const risk = loadRisk();
    const nextRuns = Object.fromEntries(
      defaultJobs().map((j) => {
        const spec = j.schedule(risk);
        return [j.name, `${spec}, next ${formatSlot(nextRun(parseSchedule(spec), new Date(), risk.timezone), risk.timezone)}`];
      }),
    );
    log.info('jobs service started', { keyRoles: heldRoles(), live: configuredLive(), killed: isKilled(), schedules: nextRuns });
  } catch (e) {
    log.error('jobs service started with an invalid risk config: scheduled jobs wait until it is fixed', { error: errMsg(e) });
  }
  void loop();
}
