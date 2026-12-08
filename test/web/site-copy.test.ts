/**
 * What the public pages and the README say about buying and selling must match
 * what the agent does (config/risk.json). Owner rules 2026-12-07: only fresh
 * on-chain passes with a confirmed GitHub builder (verdict ok) that is a
 * verified real builder (score 70+, repo matches the project, account 30+
 * days) are bought, $10 each; never without GitHub, never a weak builder,
 * never a flagged or removed builder, never a builder red flag.
 * Exits never sell at a loss and take out the initial + 10% at 3x. No page may
 * still promise a buy without GitHub or a smaller no-GitHub size.
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { EXIT_RULES_SINCE } from '../../src/web/plain.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...p: string[]): string => readFileSync(join(ROOT, ...p), 'utf8');
const pub = (f: string): string => read('src', 'web', 'public', f);

interface RiskFile {
  maxTradeUsd: number;
  maxOpenPositions: number;
  maxTradesPerDay: number | null;
  buyWithoutGithub: boolean;
  noGithubSizePct: number;
  weakBuilderSizePct: number;
  buyMaxSignalAgeSec: number;
  minOnchainScore: number;
  builders: { buyMinScore: number; buyRequireStrongMatch: boolean; buyMinAccountAgeDays: number; recheckHours: number; quietDays: number };
  exits: {
    stopLossPct: number | null;
    trailingStopPct: number | null;
    liquidityBreakPct: number | null;
    timeStopHours: number | null;
    neverSellAtLoss: boolean;
    moonbagPct: number;
    takeProfit: Array<{ atMultiple: number; sellCostMultiple?: number }>;
  };
}
const risk = JSON.parse(read('config', 'risk.json')) as RiskFile;
const max = `$${risk.maxTradeUsd}`;
const minutes = `${risk.buyMaxSignalAgeSec / 60} minutes`;
const REAL = `verified real builder (score ${risk.builders.buyMinScore}+, repo matches the project, account ${risk.builders.buyMinAccountAgeDays}+ days)`;

const PAGES = ['index.html', 'terminal.html', 'signals.html', 'builders.html', 'home.js', 'terminal.js', 'signals.js', 'builders.js', 'common.js'];

describe('the site says what the agent really does', () => {
  it('the config is the one these texts describe', () => {
    expect(risk.buyWithoutGithub).toBe(false);
    expect(risk.weakBuilderSizePct).toBe(0);
    expect(risk.builders).toMatchObject({ buyMinScore: 60, buyRequireStrongMatch: true, buyMinAccountAgeDays: 14, recheckHours: 6, quietDays: 14 });
    expect(risk.exits).toMatchObject({ stopLossPct: null, trailingStopPct: null, liquidityBreakPct: null, timeStopHours: null, neverSellAtLoss: true });
    expect(risk.exits.takeProfit).toEqual([{ atMultiple: 3, sellCostMultiple: 1.1 }]);
    expect(risk.exits.moonbagPct).toBeGreaterThan(0);
  });

  it('no page still promises a buy without GitHub, a weak builder buy or a no-GitHub size', () => {
    // common.js builds the rules line from the live limits (tested below with the real config).
    const texts: Array<[string, string]> = [
      ...PAGES.filter((f) => f !== 'common.js').map((f): [string, string] => [f, pub(f)]),
      ['README.md', read('README.md')],
    ];
    for (const [f, src] of texts) {
      expect(src, f).not.toMatch(/\$5(?![.\d])/);
      expect(src, f).not.toMatch(/ok or weak|smaller buy|for any other (fresh on-chain )?pass|without one,|more for a signal|less without GitHub/i);
      // A weak builder is a signal but is not bought: no page may say the agent buys every signal or pass.
      expect(src, f).not.toMatch(/buys (every|all) signals|buys every fresh on-chain pass|buys only signals/i);
    }
  });

  it('the generated rules line (common.js, from the real config) says verified real builders only, $10 each', () => {
    const ctx: { window: { Ely?: { buyRulesText: (l: unknown) => string } } } = { window: {} };
    runInNewContext(pub('common.js'), ctx);
    const line = ctx.window.Ely!.buyRulesText(risk);
    expect(line).toBe(
      `Buys: only fresh on-chain passes with a ${REAL}, ${max} each. Never without GitHub, never a flagged or removed builder, never with a builder red flag. ` +
        `Only passes at most ${minutes} old, at most ${risk.maxOpenPositions} open positions, no daily limit on buys.`,
    );
    // Were the owner to switch sizes back on, the line would name them instead of hiding them.
    // The real-builder gate leaves no room for the older sizes, even when they are switched on.
    expect(ctx.window.Ely!.buyRulesText({ ...risk, buyWithoutGithub: true, noGithubSizePct: 50, weakBuilderSizePct: 100 })).toBe(line);
    // Were the owner to switch the real-builder gate and the sizes back on, the line would name them instead of hiding them.
    const older = ctx.window.Ely!.buyRulesText({
      ...risk,
      buyWithoutGithub: true,
      noGithubSizePct: 50,
      weakBuilderSizePct: 100,
      builders: { ...risk.builders, buyMinScore: 0, buyRequireStrongMatch: false, buyMinAccountAgeDays: 0 },
    });
    expect(older).toContain('$10 when the GitHub check confirms a builder (ok), $10 for a weak builder, $5 for any other fresh on-chain pass');
  });

  // The app pages carry no paragraphs of rules any more (owner, 2026-12-08: less text): the
  // terminal's Agent tab prints the rules from the live limits (common.js, tested above), and
  // the docs and the README say them in full.
  const docs = (slug: string): string => read('src', 'web', 'docs-src', `${slug}.html`);

  it('the terminal prints the rules from the live limits and links the docs', () => {
    const js = pub('terminal.js');
    for (const f of ['E.buyRulesText(lim)', 'E.exitRulesText(lim)', 'E.oldRulesNote(lim)']) expect(js, f).toContain(f);
    const html = pub('terminal.html');
    expect(html).toContain('href="/docs/buy-rules"');
    expect(html).toContain('href="/docs/exit-rules"');
  });

  it('the buy rules docs and README give the real sizes and limits', () => {
    const buy = docs('buy-rules');
    expect(buy).toContain(max);
    expect(buy).toContain('verified real builder');
    expect(buy).toContain(`builder score of ${risk.builders.buyMinScore} or more`);
    expect(buy).toContain(`at least ${risk.builders.buyMinAccountAgeDays} days old`);
    expect(buy).toMatch(/Never without GitHub/);
    expect(buy).toMatch(/red flag/);
    expect(buy).toContain(`at most ${risk.maxOpenPositions}`);
    expect(buy).toMatch(/Buys per day<\/td><td>no limit/);
    expect(buy).toContain(minutes.replace(' minutes', ' minutes old'));
    const readme = read('README.md');
    expect(readme).toContain(max);
    expect(readme).toContain(REAL);
    expect(readme).toMatch(/never without GitHub|nothing without a GitHub link|never a pass without GitHub/i);
    expect(readme).toMatch(new RegExp(`\\b${risk.maxOpenPositions} (open )?positions`));
    expect(readme).toMatch(/no daily limit on buys/);
    expect(readme).toContain(minutes);
  });

  it('the exit rules docs and README state the current exit rules and when they started', () => {
    const since = new Date(EXIT_RULES_SINCE * 1000);
    expect(since.toISOString()).toBe('2026-12-07T13:12:00.000Z');
    const exit = docs('exit-rules');
    expect(exit).toMatch(/never sells? (a token )?(for less than it paid|at a loss)/i);
    expect(exit).toMatch(/3x/);
    expect(exit).toContain('plus 10%');
    expect(exit).toContain('moonbag');
    expect(exit).toMatch(/no stop loss/i);
    expect(exit).toContain('7 Dec 2026 13:12 UTC');
    const readme = read('README.md');
    expect(readme).toMatch(/never sells? at a loss/i);
    expect(readme).toMatch(/at 3x/i);
    expect(readme).toContain('initial + 10%');
    expect(readme).toContain('moonbag');
    expect(readme).toMatch(/no stop loss/i);
    expect(readme).toContain('7 Dec 2026 13:12 UTC');
    expect(readme).not.toMatch(/partial take profit at 2x/);
  });

  it('the home headline does not claim the agent buys only builders coins', () => {
    const h1 = /<h1 id="h-hero">([^<]+)<\/h1>/.exec(pub('index.html'))![1]!;
    expect(h1).not.toMatch(/buys their coins|only builders/i);
    expect(h1).toMatch(/never sells at a loss/i);
  });

  it('parking is described in the exit rules docs, the README and the generated rules line', () => {
    const park = (risk.exits as { parkAfterHours?: number | null }).parkAfterHours;
    expect(park).toBe(72);
    for (const [name, text] of [
      ['exit-rules', docs('exit-rules')],
      ['README.md', read('README.md')],
    ] as const) {
      expect(text, name).toMatch(/parked/i);
      expect(text, name).toContain('3 days');
    }
    expect(pub('common.js')).toContain('is parked: it frees its slot');
  });

  it('the Builders List describes the re-checks that now run: statuses, the schedule, the thresholds', () => {
    const html = pub('builders.html');
    expect(html).not.toMatch(/not re-checked yet|are not re-checked/i);
    expect(html).toContain(`re-checked every ${risk.builders.recheckHours} hours`);
    expect(html).toContain(`Re-checks every ${risk.builders.recheckHours} hours`);
    expect(html).toContain(`no commit for ${risk.builders.quietDays} days after the listing`);
    for (const f of ['data-filter="active"', 'data-filter="flagged"', 'data-filter="removed"']) expect(html).toContain(f);
    expect(html).toContain('Removed is final unless a human resets it');
    const js = pub('builders.js');
    expect(js).toContain("What's in the repo");
    expect(js).toContain('Status history');
    expect(js).toMatch(/flagged: \{ label: 'Flagged'/);
    expect(js).toMatch(/removed: \{ label: 'Removed'/);
    // Repo text is untrusted: the page never builds HTML from it.
    expect(js).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML/);
  });

  it('a project X link is labelled as coming from the token metadata', () => {
    expect(pub('common.js')).toContain('X link from the token metadata');
    for (const f of ['terminal.js', 'signals.js', 'builders.js']) expect(pub(f), f).toContain('E.X_TITLE');
  });
});
