<p align="center">
  <img src="https://raw.githubusercontent.com/elyscope/elyscope/main/assets/brand/logo-eye-192.png" width="120" alt="Elyscope">
</p>

# Elyscope ($ESCOPE)

Elyscope watches every new token launch on Montra (Elysium), checks it on-chain and looks for a real builder behind it on GitHub. Launches that pass with a real builder are posted as signals. A risk-capped trading agent buys small amounts only of tokens with a verified real builder (score 60+, repo matches the project, account 14+ days): fresh on-chain passes with a confirmed GitHub builder, never without GitHub, never with a builder red flag, and the fees and profits flow back into $ESCOPE.

Site: [elyscope.fun](https://elyscope.fun)

> **Status: public testing.** The agent runs in dry-run until its go-live checklist is clean. Not financial advice.

## Tokenomics

**2% fee on every swap.** Montra keeps 0.4% as its protocol fee. The creator share (1.6%, or 1.3% once the pool passes Montra's LP line) goes to a permanent on-chain FeeSplitter:

- **50% Buyback & Burn:** buys back $ESCOPE and burns it permanently
- **50% Agent Pot:** trading capital for the Elyscope agent

**Agent weekly profit**, counted only above the previous high, so a loss has to be won back first. The week settles even with open or parked positions: they count at 0 (unrealized gains never count), and their sale proceeds count once, when they come in:

- **60% Buyback & Burn:** more $ESCOPE bought back and burned
- **30% Agent Wallet:** stays in the agent so it trades bigger
- **10% Running Costs:** servers, APIs and data

The loop: more volume brings more fees, more burns and a bigger agent. That means more profit and even more burns.

**Transparency:** the agent wallet, every trade and every burn are public on-chain, with a weekly recap on X.

## How a signal is made

1. **On-chain check.** Every Montra launch is read from the chain: its pool, hook and fees, and whether it can actually be sold. Since 7 Dec 2026 the filter is stricter: under 10% of the supply bought in the launch block and the 3 blocks after it (was 20%), and a market cap at most 3x the launch price when it passes (a token above that is rescanned while it is young). Anything that fails is refused with a reason.
2. **Builder check.** Elysium is the house of the builders: Elyscope looks for a real GitHub repository and builder behind the token. It only reads code, it never runs it. A LARP is a red flag (never a signal, never bought), each with a plain reason ("LARP: README only, no code", "LARP: renamed copy of Uniswap/v4-core"): a README, docs or template repo with no own work or very little code for its claims, a copy of another public repo (same files by SHA, same root tree or same first commit as the upstream its package.json or README points to, also without GitHub's fork button), all code pushed in one burst right before launch by a brand-new account, commits dated before the only author's account existed, a famous repo that does not mention the project, or code that has nothing to do with the token's claims.
3. **Signal.** A launch that passes gets a score from 0 to 100 and is posted to Telegram, X and the site, with its DexScreener link.
4. **Trade.** The agent buys only fresh on-chain passes (at most 5 minutes old, on-chain score at least 70) with a confirmed GitHub builder (verdict ok) that is a verified real builder: builder score 60+ (`builders.buyMinScore`), the repo clearly matches the project (`builders.buyRequireStrongMatch`: the token address, the website or the X handle in the repo or README, or the token's own links point to the repo and it names the project), the GitHub owner account 14+ days old (`builders.buyMinAccountAgeDays`), not a fork without real own work, no LARP sign, and not flagged or removed on the Builders List: $10 each. Never a pass without GitHub (`buyWithoutGithub` off), never a weak builder (`weakBuilderSizePct` 0), never a builder red flag. Owner rules since 7 Dec 2026, loosened 8 Dec 2026 (score 60, account 14 days); the owner can approve a single token with /allow. The journal says why in plain words ("Not bought: repo does not name the project"). The call is posted before the buy, and every buy stays within the limits below.

## Elysium Builders List

Every token that passes the on-chain check and gets builder verdict ok enters the public [Builders List](https://elyscope.fun/builders) (`builders_list` in SQLite, `/builders.json`): project, token CA, GitHub and X link, on-chain and builder score, the date checked, the main evidence, what the repo contains (languages, top-level files, size, the README's first lines, the last 5 commits, stars, forks, open issues, license, latest release, CI) and a status.

The jobs service re-checks each listed builder every 6 hours (`builders.recheckHours`), read-only: the builder check runs again on the stored repo, the repo snapshot is refreshed, and the market cap, the HYPE in the pool and the dev wallet are read again.

- **Flagged:** the repo went quiet (no commit for 14 days after the listing, `builders.quietDays`), contributors dropped, the repo was made private or deleted, the builder score fell under 60, the dev wallet sold more than 50% of its tokens (`devSellFlagPct`), or the market cap fell more than 80% from the listing (`mcapDropFlagPct`). Back to **active** when the reasons clear.
- **Removed:** the repo was deleted (missing for 7 days) or its history rewritten to hide code, the dev wallet sold more than 90% (`devSellRemovePct`), the liquidity was pulled, or the market cap fell more than 95% (`mcapDropRemovePct`). Final, unless a human resets it (`pnpm builders-reset <token> "<note>"`).

A fact that cannot be read stays unknown and keeps what the last re-check found. Every status change is journaled (the terminal's Decisions feed), kept as history on the page and posted to the Telegram bot subscribers as a short "Builders List update" (deduped, at most `posting.maxPostsPerHour` an hour). The agent never buys a flagged or removed builder; a position it already holds is not sold for that (it is never sold at a loss), only shown with the warning.

GitHub budget: one re-check reads the repo, commits, contributors, README, tree, releases, the latest CI runs, languages and issues (9 calls), the profiles of up to 3 contributors and the owner (cached, the owner is often a contributor), plus a compare only when new commits arrived: about 11 to 14 requests. (The first builder check also reads package.json, and the repo, tree and one commit of an obvious upstream for the LARP copy check: up to 4 more, only when there is an upstream; a re-check skips the copy check.) They are conditional (ETag), so an unchanged answer is a 304 that does not count against GitHub's 5,000 an hour. At most 2 re-checks run every 30 s, and none while fewer than 1,000 requests are left this hour. Expected load: about 2 requests an hour per listed builder (50 builders: about 100 an hour, 200: about 400, 1,000: about 2,000), most of them free 304s.

## Agent limits

The limits live in [`config/risk.json`](config/risk.json), and every transaction is checked against them:

- at most $10 per trade, only tokens with a verified real builder (score 60+, repo matches the project, account 14+ days), a confirmed GitHub builder (nothing without a GitHub link), 10 open positions and no daily limit on buys, only passes at most 5 minutes old
- a daily loss stop and a total drawdown stop that halts trading
- exits: never sell at a loss; at 3x the agent sells enough to take out the initial + 10% and keeps the rest as a moonbag; no stop loss, no trailing stop, no time stop and no liquidity break exit
- parking: a position open longer than 3 days (`exits.parkAfterHours`) without reaching 3x is parked. It no longer counts against the 10 open positions, still waits for 3x, is never sold at a loss and still blocks a second buy of the same token
- exits before 7 Dec 2026 13:12 UTC followed the older rules (stop loss -35%, trailing stop, liquidity break)
- no token without a passing on-chain check and a verified real builder, never a token with a builder red flag, and never a builder flagged or removed on the Builders List (an open position whose builder is removed is not sold for it: it is shown with a warning and still never sold at a loss)

## Safety

- Private keys exist only in `.env` on the server (chmod 600, git-ignored). They are generated there by `pnpm gen-wallets`, which prints public addresses only.
- Every transaction goes through one function, `sendTx()` in [`src/sender.ts`](src/sender.ts). It enforces every limit and sends only when `DRY_RUN=false` both at startup and in `.env` at that moment, and no `KILL` file exists.
- `KILL` stops everything, sells included. `/pause` in Telegram stops new buys and posts but lets open positions close.
- Unknown numbers stay "unknown", never zero.

## Run it

```bash
pnpm install
pnpm check-chain        # read-only: chain id, registry addresses, ABIs
pnpm gen-wallets        # on the server only: AGENT, BUYBACK, DEPLOYER
pnpm scan               # watch launches, on-chain check, builder check
pnpm hl                 # Hyperliquid signals only (HyperEVM, HyperCore spot): checks, builder check, never traded
pnpm poster             # Telegram and X posts, owner commands
pnpm web                # the public terminal on WEB_HOST:WEB_PORT
pnpm agent              # the trading agent (dry-run unless DRY_RUN=false)
pnpm jobs               # fees, buyback and burn, weekly settlement, recap, alerts
pnpm launch --dry-run   # launch table and simulation, never sends without --confirm
pnpm preflight          # the go-live checklist
pnpm builders-reset     # a human reset of a Builders List status (removed is final otherwise)
pnpm rotate-agent       # on the server only: a fresh AGENT wallet, the old one becomes AGENT_OLD
pnpm liquidate-old      # owner only: sells what AGENT_OLD holds, sweeps its HYPE to AGENT (a table without --confirm)
pnpm reset-ledger       # fresh books after a rotation: archives the database first (a dry run without --apply)
pnpm test && pnpm typecheck && pnpm lint
```

Server setup: [`deploy/VPS.md`](deploy/VPS.md). The systemd units run the compiled code, and each service holds only the wallet keys it needs.

---

Not financial advice. Trading results are not guaranteed. $ESCOPE is not live yet; everything here is in public testing.
