'use strict';
// The live market feed. Every second it pulls a snapshot for every symbol in play (one request for
// all stocks; crypto every few seconds), keeps a per-symbol tick history and builds 1-minute bars,
// and exposes the intraday signals the tactical layer and the day-trading book use:
//   price, VWAP and the z-distance from it, 1/5/15-minute returns, fast/slow EMA trend on minute
//   closes, intraday volatility, the opening range, day high/low, staleness.
// Pricing uses the last trade (IEX quotes on thin names can have absurd spreads); the quote is
// used only when its spread is sane.

const SYM = require('./symbols');
const T = require('./time');

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

class SymState {
  constructor(sym) {
    this.sym = sym;
    this.price = null; this.tradeTs = 0; this.bid = null; this.ask = null;
    this.prevClose = null; this.open = null; this.high = null; this.low = null; this.vwap = null; this.dayVol = 0;
    this.prevDate = null;
    this.bars = [];          // 1-minute bars today: { t (ms of minute start), o, h, l, c, v }
    this.orHigh = null; this.orLow = null;   // opening range (first 15 minutes)
    this.updated = 0;
  }
}

class MarketFeed {
  constructor({ clients, cfg, log }) {
    this.clients = clients;  // array of Alpaca clients; data requests rotate across them to share rate limit
    this.cfg = cfg;
    this.log = log || (() => {});
    this.s = new Map();
    this.want = new Set();
    this.rot = 0;
    this.lastCrypto = 0;
    this.health = { ok: false, lastOk: 0, lastErr: null, latencyMs: null, symbols: 0, errors: 0 };
    this.warmed = new Set();
  }
  setSymbols(list) {
    for (const s of list) if (s && !SYM.untradable(s)) this.want.add(s);
  }
  get(sym) { return this.s.get(sym) || null; }
  _st(sym) { let x = this.s.get(sym); if (!x) { x = new SymState(sym); this.s.set(sym, x); } return x; }
  _client() { const c = this.clients[this.rot % this.clients.length]; this.rot++; return c; }

  async poll(now = Date.now()) {
    const all = [...this.want];
    const stocks = all.filter(s => !SYM.isCrypto(s));
    const cryptos = all.filter(SYM.isCrypto);
    const t0 = Date.now();
    try {
      const jobs = [];
      if (stocks.length) jobs.push(this._client().stockSnapshots(stocks).then(d => this._ingest(d, now, false)));
      if (cryptos.length && now - this.lastCrypto >= this.cfg.CRYPTO_QUOTES_EVERY_MS) {
        this.lastCrypto = now;
        jobs.push(this._client().cryptoSnapshots(cryptos).then(d => this._ingest(d, now, true)));
      }
      await Promise.all(jobs);
      this.health = { ...this.health, ok: true, lastOk: Date.now(), latencyMs: Date.now() - t0, symbols: this.s.size };
    } catch (e) {
      this.health = { ...this.health, ok: false, lastErr: e.message, errors: this.health.errors + 1 };
    }
  }

  _ingest(data, now, crypto) {
    for (const sym in data) {
      const d = data[sym]; if (!d) continue;
      const x = this._st(sym);
      const lt = d.latestTrade, q = d.latestQuote, db = d.dailyBar, pb = d.prevDailyBar;
      if (lt && lt.p > 0) {
        const ts = Date.parse(lt.t);
        x.price = lt.p; x.tradeTs = ts;
      }
      if (q && q.bp > 0 && q.ap > 0 && q.ap >= q.bp) { x.bid = q.bp; x.ask = q.ap; } else { x.bid = x.ask = null; }
      const today = T.etDate(new Date(now));
      // dailyBar is today's bar once the session has traded; before that it is yesterday's
      const dbDate = db ? T.etDate(new Date(Date.parse(db.t) + 12 * 3600e3)) : null;
      if (crypto) {
        if (db) { x.open = db.o; x.high = db.h; x.low = db.l; x.vwap = db.vw || x.vwap; x.dayVol = db.v; }
        if (pb) { x.prevClose = pb.c; }
      } else if (db && dbDate === today) {
        x.open = db.o; x.high = db.h; x.low = db.l; x.vwap = db.vw || null; x.dayVol = db.v;
        if (pb) { x.prevClose = pb.c; x.prevDate = T.etDate(new Date(Date.parse(pb.t) + 12 * 3600e3)); }
      } else if (db) {
        // pre-market or a closed day: yesterday's bar is the reference close
        x.prevClose = db.c; x.prevDate = dbDate; x.open = null; x.high = null; x.low = null; x.vwap = null; x.dayVol = 0;
      }
      if (x.price > 0) this._tick(x, now);
      x.updated = now;
    }
  }

  // fold the current price into today's 1-minute bars
  _tick(x, now) {
    const m = Math.floor(now / 60000) * 60000;
    const b = x.bars[x.bars.length - 1];
    if (!b || b.t !== m) {
      if (b && m - b.t > 6 * 3600e3) x.bars = [];   // a new day
      x.bars.push({ t: m, o: x.price, h: x.price, l: x.price, c: x.price });
      if (x.bars.length > 480) x.bars.shift();
    } else { b.h = Math.max(b.h, x.price); b.l = Math.min(b.l, x.price); b.c = x.price; }
    // opening range = first 15 minutes after 09:30 ET
    const e = T.et(new Date(now));
    if (e.mins >= 570 && e.mins < 585) {
      x.orHigh = x.orHigh == null ? x.price : Math.max(x.orHigh, x.price);
      x.orLow = x.orLow == null ? x.price : Math.min(x.orLow, x.price);
    }
  }

  // warm up minute bars and the opening range after a mid-session (re)start
  async warmup(syms, now = Date.now()) {
    const need = syms.filter(s => !SYM.isCrypto(s) && !this.warmed.has(s) && !SYM.untradable(s));
    if (!need.length) return;
    need.forEach(s => this.warmed.add(s));
    try {
      const bars = await this._client().stockBars(need, T.todayOpenIso(new Date(now)));
      for (const sym in bars) {
        const x = this._st(sym);
        const list = bars[sym].map(b => ({ t: Date.parse(b.t), o: b.o, h: b.h, l: b.l, c: b.c, v: b.v }));
        const have = new Set(x.bars.map(b => b.t));
        x.bars = [...list.filter(b => !have.has(b.t)), ...x.bars].sort((a, b) => a.t - b.t).slice(-480);
        const or = list.filter(b => { const m = T.et(new Date(b.t)).mins; return m >= 570 && m < 585; });
        if (or.length) { x.orHigh = Math.max(...or.map(b => b.h)); x.orLow = Math.min(...or.map(b => b.l)); }
      }
    } catch (e) { this.log('warn', 'bar warmup failed: ' + e.message); }
  }

  // ------------------------------------------------------------------ signals
  ageSecs(sym, now = Date.now()) { const x = this.get(sym); return x && x.tradeTs ? (now - x.tradeTs) / 1000 : Infinity; }
  px(sym) { const x = this.get(sym); return x && x.price > 0 ? x.price : null; }
  dayChange(sym) { const x = this.get(sym); return x && x.price > 0 && x.prevClose > 0 ? x.price / x.prevClose - 1 : null; }

  signals(sym, now = Date.now()) {
    const x = this.get(sym);
    if (!x || !(x.price > 0)) return null;
    const bars = x.bars, n = bars.length;
    const closes = bars.map(b => b.c);
    const ret = k => n > k && closes[n - 1 - k] > 0 ? closes[n - 1] / closes[n - 1 - k] - 1 : 0;
    // intraday volatility of 1-minute returns (fallback: 0.1% a minute)
    const r = [];
    for (let i = Math.max(1, n - 60); i < n; i++) if (closes[i - 1] > 0) r.push(closes[i] / closes[i - 1] - 1);
    let sd = 0.001;
    if (r.length >= 10) { const m = r.reduce((a, b) => a + b, 0) / r.length; sd = Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1)) || 0.001; }
    sd = clamp(sd, 0.0002, 0.02);
    const ema = (k) => { if (!n) return x.price; const a = 2 / (k + 1); let e = closes[0]; for (let i = 1; i < n; i++) e = a * closes[i] + (1 - a) * e; return e; };
    const eFast = ema(5), eSlow = ema(20);
    // distance from VWAP in units of (intraday sd * sqrt(minutes since open)), capped
    const mins = Math.max(1, Math.min(390, n));
    const vwapZ = x.vwap > 0 ? clamp((x.price / x.vwap - 1) / (sd * Math.sqrt(Math.min(mins, 120))), -4, 4) : 0;
    const trendZ = n >= 20 ? clamp((eFast / eSlow - 1) / (sd * Math.sqrt(10)), -4, 4) : 0;
    const r1 = ret(1), r5 = ret(5), r15 = ret(15);
    const orb = x.orHigh != null && x.orLow != null && x.orHigh > x.orLow
      ? (x.price > x.orHigh ? clamp((x.price / x.orHigh - 1) / (sd * 3), 0, 1) : x.price < x.orLow ? -clamp((1 - x.price / x.orLow) / (sd * 3), 0, 1) : 0)
      : 0;
    const rangePos = x.high > x.low ? (x.price - x.low) / (x.high - x.low) : 0.5;   // 0 = at day low, 1 = at day high
    return {
      price: x.price, vwap: x.vwap, vwapZ, trendZ, r1, r5, r15, sd, orb, rangePos, bars: n,
      dayChg: x.prevClose > 0 ? x.price / x.prevClose - 1 : null,
      age: this.ageSecs(sym, now),
      spread: x.bid > 0 && x.ask > 0 ? (x.ask - x.bid) / ((x.ask + x.bid) / 2) : null,
    };
  }

  // timing score for trading in direction dir (+1 buy, -1 sell) right now, in [-1, 1].
  // Buy below VWAP / after a pullback that is turning up; sell above VWAP / into strength that is fading.
  timing(sym, dir, now = Date.now()) {
    const g = this.signals(sym, now);
    if (!g || g.bars < 3) return 0;
    const value = -dir * clamp(g.vwapZ / 2.5, -1, 1);                       // cheap vs VWAP for a buyer
    const turn = dir * clamp((g.r1 / g.sd) / 2, -1, 1);                     // the last minute moving our way
    const stretch = dir > 0 ? (0.5 - g.rangePos) : (g.rangePos - 0.5);     // buy nearer the low, sell nearer the high
    return clamp(0.5 * value + 0.3 * turn + 0.4 * stretch, -1, 1);
  }
}

module.exports = { MarketFeed };
