'use strict';
// The intraday book: positions held minutes to hours, all flat by 15:55 ET. Each second it scores
// every name in the liquid day-trading universe from the live tape:
//   trend    fast vs slow EMA of the 1-minute closes (momentum persistence)
//   breakout price outside the first 15 minutes' range (opening-range breakout)
//   fade     stretched far from VWAP (> 2 intraday sd) leans back toward it
//   bias     the brain's short-horizon conviction on the name (trade with the bigger picture)
// It opens the strongest names past `enterAt`, closes when the signal fades below `exitAt` or flips
// (after a minimum hold), and cuts any day trade down `stopPct`, resting that name for a while.

const T = require('./time');
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

class IntradayBook {
  constructor({ cfg, acct, journal }) {
    this.cfg = cfg; this.acct = acct; this.journal = journal;
    this.pos = {};       // sym -> { dir, entryPx, entryTs, score }
    this.rest = {};      // sym -> ms until which it may not re-enter
    this.pnl = 0;        // estimated realized P&L of the book today (dollars)
    this.day = T.etDate();
    this.scores = {};
    this.urgent = new Set();
    // survive restarts / cloud handoffs: reload today's open day trades
    const m = journal.acct(acct.id).intraday;
    if (m && m.day === this.day) { this.pos = m.pos || {}; this.rest = m.rest || {}; this.pnl = m.pnl || 0; }
  }
  _persist() {
    this.journal.acct(this.acct.id).intraday = { day: this.day, pos: this.pos, rest: this.rest, pnl: this.pnl };
    try { this.journal.saveState(); } catch (e) { }
  }
  _roll() { const d = T.etDate(); if (d !== this.day) { this.day = d; this.pos = {}; this.rest = {}; this.pnl = 0; } }

  score(sym, feed, intel, now) {
    const g = feed.signals(sym, now);
    if (!g || g.bars < 15 || g.age > 120) return null;
    const trend = clamp(g.trendZ / 2, -1, 1);
    const orb = g.orb;
    const fade = Math.abs(g.vwapZ) > 2 ? -clamp((g.vwapZ - Math.sign(g.vwapZ) * 2) / 1.5, -1, 1) : 0;
    const bias = intel && intel[sym] ? clamp(intel[sym].convShort || 0, -1, 1) : 0;
    const s = 0.40 * trend + 0.25 * orb + 0.20 * fade + 0.15 * bias;
    return { s, trend, orb, fade, bias, px: g.price };
  }

  // returns { sym: dollars } the book wants right now
  targets({ feed, intel, nav, now = Date.now(), halted, ses, early = 0 }) {
    const clock = ses || new Date(now);
    this._roll();
    this.urgent.clear();
    const C = this.cfg.INTRADAY;
    const out = {};
    const active = this.acct.intraday && !halted && T.after(this.cfg.INTRADAY_START, clock) && T.before(T.shift(this.cfg.INTRADAY_FLATTEN, early), clock);
    const maxNames = this.acct.intradayNames || C.maxNames;
    const per = (this.acct.sleeves.intraday || 0) * ((this.acct.sleeveMult && this.acct.sleeveMult.intraday) || 1) * nav / maxNames;
    // shorts are whole shares and need $2,000 equity: a short this account cannot place must not take a slot
    const placeable = x => x.s > 0 || (nav >= this.cfg.RISK.minShortEquity && per >= x.px);
    const sc = {};
    for (const sym of this.cfg.INTRADAY_UNIVERSE) { const x = this.score(sym, feed, intel, now); if (x) sc[sym] = x; }
    this.scores = sc;

    // exits first
    for (const sym of Object.keys(this.pos)) {
      const p = this.pos[sym], x = sc[sym];
      const px = x ? x.px : feed.px(sym);
      const ret = px > 0 ? p.dir * (px / p.entryPx - 1) : 0;
      let why = null;
      if (!active) why = halted ? 'risk halt' : 'end of day flatten';
      else if (ret <= -C.stopPct) { why = `stop ${(ret * 100).toFixed(2)}%`; this.rest[sym] = now + C.restSecs * 1000; }
      else if (now - p.entryTs >= C.minHoldSecs * 1000 && (!x || Math.abs(x.s) < C.exitAt || Math.sign(x.s) !== p.dir)) why = 'signal faded';
      if (why) {
        const d = per * ret;
        this.pnl += d;
        this.journal.event('info', `[${this.acct.id}] intraday exit ${sym} ${p.dir > 0 ? 'long' : 'short'}: ${why} (${(ret * 100).toFixed(2)}%, ~$${d.toFixed(2)})`);
        delete this.pos[sym];
        this.urgent.add(sym);
      }
    }
    if (active) {
      const cands = Object.entries(sc).filter(([s, x]) => !this.pos[s] && Math.abs(x.s) >= C.enterAt && !(this.rest[s] > now) && placeable(x)).sort((a, b) => Math.abs(b[1].s) - Math.abs(a[1].s));
      for (const [sym, x] of cands) {
        if (Object.keys(this.pos).length >= maxNames) break;
        this.pos[sym] = { dir: Math.sign(x.s), entryPx: x.px, entryTs: now, score: x.s };
        this.urgent.add(sym);
        this.journal.event('info', `[${this.acct.id}] intraday entry ${sym} ${x.s > 0 ? 'long' : 'short'} score ${x.s.toFixed(2)} (trend ${x.trend.toFixed(2)}, breakout ${x.orb.toFixed(2)}, fade ${x.fade.toFixed(2)}, bias ${x.bias.toFixed(2)})`);
      }
    }
    if (this.urgent.size) this._persist();
    for (const sym in this.pos) out[sym] = this.pos[sym].dir * per;
    return out;
  }

  snapshot(feed) {
    return {
      pnl: +this.pnl.toFixed(2),
      positions: Object.entries(this.pos).map(([sym, p]) => ({ sym, dir: p.dir, entryPx: p.entryPx, since: new Date(p.entryTs).toISOString(),
        ret: feed.px(sym) ? +(p.dir * (feed.px(sym) / p.entryPx - 1)).toFixed(4) : null })),
      top: Object.entries(this.scores).sort((a, b) => Math.abs(b[1].s) - Math.abs(a[1].s)).slice(0, 12)
        .map(([sym, x]) => ({ sym, s: +x.s.toFixed(3), trend: +x.trend.toFixed(2), orb: +x.orb.toFixed(2), fade: +x.fade.toFixed(2), bias: +x.bias.toFixed(2) })),
    };
  }
}

module.exports = { IntradayBook };
