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
  library  all 123 strategies, capital by validation       intraday book ($100k): trend, opening-range
  shorts   weakest large caps, one per sector                breakout, VWAP fade, brain bias; flat 15:55
  overlay  conviction sizing, caps, gross/net, vol budget  day-trade guard ($2k), shortability, BP
```

## Run it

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

To have it start by itself at login and restart if it crashes:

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

Do not also put these keys in the repo's GitHub Actions secrets. The older cloud bot (`bot/`,
`.github/workflows/trade.yml`) would then trade the same accounts at the same time.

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
| Day-trade guard | off (over $25k) | on: never trades a name both ways in a day |
| Shorting | whole shares, shortable and easy-to-borrow only | off below about $2,060 equity (Alpaca needs $2,000) |

The paper URL is hard-coded. The client refuses any non-paper endpoint.

## Honest limits

- Paper money. Simulated fills are kinder than real ones.
- No strategy is guaranteed to make money. The brain sizes toward where its evidence points.
  The scoreboard shows whether that is working.
- The free IEX price feed covers a few percent of volume. Prices on thinly traded names can lag,
  so new entries need a price under 15 minutes old.
- The $2k account cannot day trade (the pattern-day-trader rule). Once its equity drops near
  $2,000 it also cannot short, so its short book switches off automatically.

## Files

```
trader/main.js            orchestrator: session, brain loop, per-second loop, end of day
trader/config.js          every knob
trader/brain/             the whole AlphaLab engine in a worker thread: books, library, learning
trader/lib/account.js     one account: risk, timing, slicing, execution, day-trade guard
trader/lib/intraday.js    the day-trading book
trader/lib/market.js      live feed, minute bars, VWAP, intraday signals
trader/lib/alpaca.js      Alpaca trading + market data client (paper only)
trader/lib/simbroker.js   local simulated broker for --sim
trader/lib/journal.js     journal, state, votes
trader/dashboard/         local live dashboard
.runtime/                 journal, state, caches (git-ignored)
```
