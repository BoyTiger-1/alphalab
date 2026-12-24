'use strict';
// Every knob for the AlphaLab Ultimate Trader. Nothing secret lives here: API keys come from the
// repo's .env file (git-ignored). Change a number, restart the trader, done.
const path = require('path');

const ROOT = path.join(__dirname, '..');

module.exports = {
  ROOT,
  RUNTIME: path.join(ROOT, '.runtime'),           // journal, state, caches (git-ignored)
  PAPER_URL: 'https://paper-api.alpaca.markets',  // paper only. The trader refuses any other URL.
  DATA_URL: 'https://data.alpaca.markets',
  DATA_FEED: 'iex',                               // the free real-time feed

  // ---------------------------------------------------------------- loop timing
  FAST_MS: 1000,              // the tactical loop: prices, timing, risk, orders, every second
  BRAIN_EVERY_MS: 120000,     // the full brain (every engine, every strategy) recomputes every 2 minutes
  POSITIONS_EVERY_MS: 3000,   // broker positions refresh
  ORDERS_EVERY_MS: 2000,      // open orders refresh (so nothing is ever double-sent)
  ACCOUNT_EVERY_MS: 5000,     // equity / buying power refresh
  CRYPTO_QUOTES_EVERY_MS: 5000,
  DASHBOARD_PORT: 8787,

  // ---------------------------------------------------------------- session rules (US Eastern)
  NO_ENTRIES_BEFORE: '09:35',     // first minutes are chaos: only risk exits until then
  INTRADAY_START: '09:45',        // the day-trading book waits for a real VWAP and opening range
  // end-of-day times assume a 16:00 close; on early-close days they move up by the same amount
  INTRADAY_FLATTEN: '15:55',      // day trades are all closed by here
  STOP_NEW_ENTRIES: '15:57',      // nothing new after this, only exits
  PULL_DATA_BEFORE_OPEN_MIN: 25,  // git pull the fresh daily data this many minutes before the bell

  // ---------------------------------------------------------------- symbols the strategy library uses
  // that Alpaca cannot trade directly, mapped to the closest tradable ETF. Anything else with = or ^
  // in its name (FX, futures, indices) is skipped.
  PROXY: { 'CL=F': 'USO', 'HG=F': 'CPER', 'NG=F': 'UNG', 'GC=F': 'GLD', 'SI=F': 'SLV', 'EURUSD=X': 'FXE',
    '^GSPC': 'SPY', '^NDX': 'QQQ', '^RUT': 'IWM', 'DX-Y.NYB': 'UUP', 'JPY=X': 'FXY' },

  // the liquid names the intraday (day-trading) book is allowed to trade
  INTRADAY_UNIVERSE: ['SPY', 'QQQ', 'IWM', 'DIA', 'XLK', 'XLF', 'XLE', 'XLV', 'XLY', 'XLI', 'SMH',
    'AAPL', 'MSFT', 'NVDA', 'AMZN', 'GOOGL', 'META', 'TSLA', 'AMD', 'AVGO', 'JPM', 'NFLX'],

  // index / broad funds may be sized bigger than a single company
  BROAD_FUNDS: ['SPY', 'QQQ', 'IWM', 'DIA', 'VTI', 'VEA', 'VWO', 'EFA', 'EEM', 'TLT', 'IEF', 'SHY', 'LQD',
    'HYG', 'TIP', 'EMB', 'GLD', 'SLV', 'DBC', 'VNQ', 'SCHD', 'VUG', 'VTV', 'BIL', 'AGG', 'BND'],

  // ---------------------------------------------------------------- the two paper accounts
  // keySuffix '' reads ALPACA_KEY_ID / ALPACA_SECRET_KEY, '_2' reads ALPACA_KEY_ID_2 / ..._2.
  // sleeves = share of the account's equity each book gets (shorts are gross short exposure).
  ACCOUNTS: [
    {
      id: 'A', label: '$100k account', keySuffix: '', start: 100000,
      coreProfile: 'balanced',
      sleeves: { core: 0.45, swing: 0.20, library: 0.30, short: 0.20, intraday: 0.20 },
      nShorts: 8,
      maxGross: 1.70,            // longs + |shorts| as a multiple of equity (account has 2x-4x buying power)
      maxNet: 1.15, minNet: -0.20,
      maxName: 0.08,             // largest single company, share of equity
      maxFund: 0.25,             // largest index / bond / gold fund
      minTradeUsd: 50,
      bandPct: 0.004,            // ignore drifts smaller than 0.4% of equity (no churning)
      maxVol: 0.16,              // annual volatility budget for the whole long/short book
      maxDailyLossPct: 0.05,     // down 5% on the day: stop adding risk, close the day-trading book
      intraday: true,
      crypto: true,
    },
    {
      id: 'B', label: '$2k account', keySuffix: '_2', start: 2000,
      coreProfile: 'aggressive',
      sleeves: { core: 0.45, swing: 0.30, library: 0.25, short: 0.15, intraday: 0.20 },
      nShorts: 3,
      maxGross: 1.45,
      maxNet: 1.15, minNet: -0.10,
      maxName: 0.15,
      maxFund: 0.30,
      minTradeUsd: 5,
      bandPct: 0.006,
      maxVol: 0.24,
      maxDailyLossPct: 0.07,
      intraday: true,            // the $25k day-trading minimum was abolished on 4 June 2026
      intradayNames: 3,          // fewer, bigger day trades than the big account (about $130 each)
      crypto: true,
      minLineUsd: 12,            // drop target lines smaller than this so the book is not dust
    },
  ],

  // ---------------------------------------------------------------- risk
  RISK: {
    stopVolMult: 3.0,          // long stop = 3x the name's daily volatility below entry...
    stopMin: 0.04, stopMax: 0.15,   // ...but never tighter than 4% or looser than 15%
    shortStopVolMult: 2.5, shortStopMin: 0.05, shortStopMax: 0.12,
    penaltyDays: 3,            // a stopped-out name is banned from the book for 3 trading days
    takeProfitMult: 3.0,       // up 3x its stop distance: trim a third, once a day
    staleSecs: 900,            // no new entries on a price older than 15 minutes
    maxOrdersPerMin: 60,       // per account
    symbolCooldownSecs: 20,    // at least 20s between orders in the same name
    minShortEquity: 2000,      // Alpaca does not allow short selling below $2,000 equity
    pdtEquity: 0,              // FINRA dropped the $25k pattern-day-trader rule in June 2026; set 25000 to bring the guard back
    minPrice: 3,               // never open a position in a sub-$3 stock
  },

  // ---------------------------------------------------------------- tactical execution
  TACTICS: {
    participation: 0.30,       // trade ~30% of the remaining gap per slice when timing is neutral
    urgencyMinutes: 45,        // a gap left open this long gets filled regardless of timing
    favorableThreshold: 0.15,  // timing score needed to trade before urgency builds
  },

  // ---------------------------------------------------------------- intraday book
  INTRADAY: {
    enterAt: 0.40, exitAt: 0.10,   // signal needed to open / level at which an open day trade is closed
    minHoldSecs: 180,
    stopPct: 0.006,            // a day trade down 0.6% is cut and the name rests 15 minutes
    restSecs: 900,
    maxNames: 8,
  },

  // ---------------------------------------------------------------- learning
  LEARN: {
    minDays: 8,                // days of evidence before an engine's or a book's weight starts to move
    engineMin: 0.5, engineMax: 1.5,
    sleeveMin: 0.6, sleeveMax: 1.4,
    horizonDays: 5,            // engine votes are scored against the next 5 trading days
  },
};
