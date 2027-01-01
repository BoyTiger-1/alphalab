# AlphaLab Ultimate Trader

A long/short, multi-strategy paper trader that runs on your Mac. It uses the whole AlphaLab engine
and makes trading decisions every second while the market is open. It trades two Alpaca paper
accounts at once: a $100k account and a $2k account.

```
every 2 minutes (the brain)                                every second (the desk)
-----------------------------------------                  ---------------------------------------
whole AlphaLab engine loaded, live prices spliced in       live prices for every name in play
  core     website quant brain: regime, all engines,       stop-losses, profit trims, daily-loss halt
           validated strategies, ML evidence,              timing: VWAP distance, last-minute turn,
           HRP + Black-Litterman, risk budget                range position, urgency
  swing    website Short-term plan (two-week signals)      slices toward target, one order per name
  library  all 123 strategies, capital by validation       intraday book (both): trend, opening-range
  shorts   weakest large caps, one per sector                breakout, VWAP fade, brain bias; flat 15:55
  overlay  conviction sizing, caps, gross/net, vol budget  no flip-flops, shortability, BP
```

## Run it in the cloud (your computer can be off)

The trader runs on GitHub Actions through [`.github/workflows/ultimate-trader.yml`](../.github/workflows/ultimate-trader.yml).
It's free because the repo is public.

**One-time setup** (about 2 minutes):

1. On GitHub, go to the repo's **Settings -> Secrets and variables -> Actions -> New repository
   secret** and add four secrets:
   - `ALPACA_KEY_ID`, `ALPACA_SECRET_KEY` for the $100k paper account
   - `ALPACA_KEY_ID_2`, `ALPACA_SECRET_KEY_2` for the $2k paper account
2. Optional: open **Actions -> AlphaLab Ultimate Trader (cloud) -> Run workflow** to start it now
   instead of waiting for the next doorbell (doorbells run every 2 hours, Sunday to Friday).

**How it stays on:**

- **A standby is always queued.** Each job trades for about 5h40m. Ten minutes in, it queues the
  next job behind itself, and GitHub starts that one when the current job ends, crashes or loses its
  machine. From Sunday evening to the Friday close it is one unbroken chain, so it is normally
  already running at every open and doesn't depend on GitHub's cron being on time.
- **Doorbells restart it.** If anything breaks the chain, the next doorbell restarts it. A
  doorbell on a weekend or holiday exits in seconds.
- **One job at a time,** so the accounts are never double-traded.
- **Its memory carries over.** Learning, the penalty box, the journal, engine votes and open day
  trades are saved to the Actions cache after every job and restored by the next.

**Watching it:**

- The Alpaca dashboard or app shows live positions and P&L.
- The running job's live log lists every decision and order as it happens.
- Each job's summary page shows equity and the job's orders with their reasons.
- The `trader-journal` artifact holds the full record.

**Limits:**

- **Handoff gaps.** Each handoff leaves a gap of a minute or two with no trading. Positions stay
  open on Alpaca through it.
- **GitHub's rules.** GitHub's terms say Actions should serve the software project. A long-running
  bot is a gray area, and GitHub could throttle or disable it.
- **To stop it,** disable the workflow on the Actions page, then cancel the running job. Cancelling
  alone lets the standby take over.
- **An always-on alternative.** For something that can't be throttled, use an always-on server
  (see below).

The older cloud bot's schedule (`trade.yml`) is turned off so the two never trade the same accounts.

## Optional: run it on an always-on server

A small Linux server runs the trader 24/7 with no job limits and no handoffs. It uses about 0.8 GB
of memory at peak, so pick one with 2 GB or more. Cloud servers generally need a payment card, even
on free tiers; a spare computer running Ubuntu or Debian does not. On the server, run:

```bash
curl -fsSL https://raw.githubusercontent.com/BoyTiger-1/alphalab/main/trader/deploy/setup-server.sh | bash
```

It installs Node, clones the repo and asks for the keys, which it stores only on the server. It
then installs a service that starts on boot and restarts on any crash. The live log is
`journalctl -u alphalab-trader -f`. For the dashboard, run `ssh -L 8787:127.0.0.1:8787 <server>`
and open http://127.0.0.1:8787. Run only one trader per account: if the server is running,
disable the GitHub cloud workflow.

## Run it on your own machine

Don't run the local trader while the cloud chain is running. Both would trade the same accounts.


```bash
./trader/start.sh          # trade both paper accounts. Waits for the open by itself, trades all session
./trader/start.sh --dry    # live prices and decisions, but orders are only logged
./trader/start.sh --sim    # rehearse at any hour on a local simulated broker (separate records)
./trader/start.sh --once   # one brain pass on live prices: print each account's full plan, exit
node trader/test/test_trader.js   # offline tests of the safety logic
```

Dashboard: **http://127.0.0.1:8787**. It shows equity, P&L, positions, the target book with every
line's reasons, every order with its reasons, the intraday book, all 123 strategies and the engine
scoreboard. It only listens on your own machine.

To start the local trader by itself at login (only if you are not using the cloud):

```bash
./trader/install-autostart.sh            # install
./trader/install-autostart.sh uninstall  # remove (positions stay on Alpaca)
```

The Mac has to be on and logged in during market hours. While the market is open, the trader keeps
the Mac from going to sleep.

## Keys

Keys live in `alphalab/.env`, which git ignores and which is never pushed:

```
ALPACA_KEY_ID=...        ALPACA_SECRET_KEY=...        ALPACA_START_1=100000
ALPACA_KEY_ID_2=...      ALPACA_SECRET_KEY_2=...      ALPACA_START_2=2000
```

For the cloud, the same keys go into GitHub Actions secrets (see above). The local `.env` is only
for running on your own machine.

## What it does each session

1. **25 minutes before the open:** it runs `git pull` to fetch the daily data the repo's own
   workflow commits. Then it re-validates all 123 strategies (walk-forward out-of-sample, 3x cost
   stress, parameter perturbation, probabilistic Sharpe) and warms up the brain.
2. **Before 09:35:** risk exits only. The first minutes are too noisy for new entries.
3. **All day:** the brain recomputes every 2 minutes, and the desk acts every second.
4. **From 09:45 to 15:55:** the intraday book ($100k account only) trades and is flat by 15:55.
5. **After 15:57:** exits only.
6. **At the close:** it writes the day's summary, scores each book's real return and saves every
   engine's votes for the scoreboard.

## How it learns

- **Engines:** each day it saves the votes of the decision engine, the ML models, the factor score,
  the short-term signals, peer valuation, sentiment, seasonality and strategy timing on a few
  hundred stocks. A week later it scores those votes against what really happened. After 8 scored
  days, engines that keep being right get up to 1.5x weight and engines that keep being wrong drop
  to as little as 0.5x.
- **Books:** core, swing, library, shorts and intraday are each scored on their own daily returns.
  After 8 days, each book's size moves within 0.6x to 1.4x by its Sharpe ratio.
- **Strategies:** re-validated on fresh data every morning. Capital follows the verdict.

## Safety rails (all in `trader/config.js`)

| Rail | $100k | $2k |
|---|---|---|
| Max gross (long + short) | 170% | 145% |
| Max single company | 8% | 15% |
| Max fund (SPY, TLT, GLD...) | 25% | 30% |
| Volatility budget | 16%/yr | 24%/yr |
| Daily loss: no new risk | -5% | -7% |
| Stop-loss | 3x the stock's daily vol (4% to 15%), then benched 3 trading days | same |
| Short stop | 2.5x daily vol (5% to 12%) | same |
| Day trading | on, up to 8 names | on, up to 3 names |
| Shorting | whole shares, shortable and easy-to-borrow only | off below about $2,060 equity (Alpaca needs $2,000) |

The paper URL is hard-coded. The client refuses any non-paper endpoint.

## Honest limits

- Paper money. Simulated fills are kinder than real ones.
- No strategy is guaranteed to make money. The brain sizes toward where its evidence points.
  The scoreboard shows whether that is working.
- The free IEX price feed covers a few percent of volume. Prices on thinly traded names can lag,
  so new entries need a price under 15 minutes old.
- Both accounts day trade. FINRA abolished the $25,000 pattern-day-trader minimum in June 2026; if the
  broker ever rejects a day trade, set `pdtEquity: 25000` in `trader/config.js` to bring the guard back.
- Near $2,000 of equity the small account cannot short, so its short book switches off automatically.
  Alpaca also stops lending there, so below about $2,060 the slower books leave 20% of the account in
  cash for day trades.
- Once the slower books have fully closed a name, they do not buy it back until the next day.

## Files

```
trader/main.js            orchestrator: session, brain loop, per-second loop, end of day
trader/config.js          every knob
trader/brain/             the whole AlphaLab engine in a worker thread: books, library, learning
trader/lib/account.js     one account: risk, timing, slicing, execution, flip-flop guard
trader/lib/intraday.js    the day-trading book
trader/lib/market.js      live feed, minute bars, VWAP, intraday signals
trader/lib/alpaca.js      Alpaca trading + market data client (paper only)
trader/lib/simbroker.js   local simulated broker for --sim
trader/lib/journal.js     journal, state, votes
trader/dashboard/         local live dashboard
.runtime/                 journal, state, caches (git-ignored)
```
