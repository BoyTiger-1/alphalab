'use strict';
// One paper account, traded every second.
//
// Each tick:
//   1. sync with the broker on a budget (positions 3s, open orders 2s, account 5s)
//   2. risk: daily-loss halt, volatility-scaled stop-losses (with a penalty box), profit trims
//   3. desired book = brain target x live equity (+ the intraday book), minus banned names
//   4. for every name off target by more than the band: decide WHEN to trade it. The fast timing
//      score (VWAP distance, last-minute turn, where it sits in the day's range) and an urgency that
//      grows the longer a gap stays open decide whether to act now and how big a slice to send
//   5. execute: reduce-risk orders first, then adds; one order in flight per name; fractional longs,
//      whole-share shorts only on shortable / easy-to-borrow names; buying-power, rate-limit,
//      staleness and pattern-day-trader guards; every order journaled with its reasons

const SYM = require('./symbols');
const T = require('./time');
const { IntradayBook } = require('./intraday');

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const money = n => (n < 0 ? '-$' : '$') + Math.abs(n).toFixed(2);

function addTradingDays(date, n) {
  let t = Date.parse(date + 'T12:00:00Z');
  while (n > 0) { t += 864e5; const d = new Date(t).getUTCDay(); if (d !== 0 && d !== 6) n--; }
  return new Date(t).toISOString().slice(0, 10);
}

class AccountTrader {
  constructor({ acct, broker, feed, journal, cfg, dry, sim, assets }) {
    Object.assign(this, { acct, broker, feed, journal, cfg, dry, sim, assets });
    this.id = acct.id;
    this.info = null; this.pos = {}; this.open = [];
    this.t = { acct: 0, pos: 0, orders: 0, equity: 0 };
    this.inflight = {};
    this.lastOrderAt = {}; this.orderTimes = [];
    this.gapSince = {}; this.blocked = {}; this.once = {};
    this.mustClose = {};   // day trades being closed: stay urgent until the order is really in
    this.todaySides = {}; this.day = T.etDate();
    this.intraday = new IntradayBook({ cfg, acct, journal });
    this.mem = journal.acct(this.id);
    this.lastPlan = {};
    this.errors = 0;
    this.status = 'starting';
    this.ses = now => (sim ? T.noonEt(new Date(now)) : new Date(now));   // clock used for intraday session rules
  }

  log(level, msg, extra) { this.journal.event(level, `[${this.id}] ${msg}`, extra); }
  logOnce(key, level, msg) { const k = this.day + key; if (this.once[k]) return; this.once[k] = 1; this.log(level, msg); }

  async init() {
    await this.refresh(Date.now(), true);
    this.journal.loadTodayTrades(this.id);
    await this.loadTodaySides();
    this.status = 'ready';
    this.log('info', `${this.acct.label} connected: equity ${money(this.navLive())}, ${Object.keys(this.pos).length} positions${this.sim ? ' (SIM)' : ''}${this.dry ? ' (DRY RUN)' : ''}`);
  }

  async loadTodaySides() {
    try {
      const since = `${T.etDate()}T04:00:00-05:00`;
      const fills = await this.broker.fillsSince(new Date(since).toISOString());
      for (const f of fills || []) {
        const sym = SYM.fromAlpaca(f.symbol, /USD$/.test(f.symbol) && SYM.CRYPTO.has(f.symbol.replace(/USD$/, '-USD')) ? 'crypto' : 'us_equity');
        const side = String(f.side).startsWith('sell') ? 'sell' : 'buy';
        (this.todaySides[sym] = this.todaySides[sym] || new Set()).add(side);
      }
    } catch (e) { this.log('warn', 'could not load today\'s fills for the day-trade guard: ' + e.message); }
  }

  _rollDay() {
    const d = T.etDate();
    if (d === this.day) return;
    this.day = d; this.todaySides = {}; this.gapSince = {}; this.blocked = {};
  }

  async refresh(now, force) {
    const C = this.cfg, jobs = [];
    if (force || now - this.t.acct >= C.ACCOUNT_EVERY_MS) jobs.push(this.broker.account().then(a => { this.info = a; this.t.acct = now; }));
    if (force || now - this.t.pos >= C.POSITIONS_EVERY_MS) {
      const asked = now;
      jobs.push(this.broker.positions().then(list => {
        const m = {}; for (const p of list) m[p.sym] = p;
        this.pos = m; this.t.pos = asked;
        for (const s in this.inflight) if (this.inflight[s].doneAt && this.inflight[s].doneAt < asked) delete this.inflight[s];
      }));
    }
    if (force || now - this.t.orders >= C.ORDERS_EVERY_MS) {
      const asked = now;
      jobs.push(this.broker.openOrders().then(list => {
        this.open = list || [];
        const ids = new Set(this.open.map(o => o.id));
        for (const s in this.inflight) {
          const f = this.inflight[s];
          if (!f.doneAt && !ids.has(f.id) && f.ts < asked - 300) { f.doneAt = asked; this.t.pos = 0; this.t.acct = 0; }
          // an order still resting after 90s (e.g. a halted name): cancel it and move on
          if (!f.doneAt && ids.has(f.id) && now - f.ts > 90000 && !this.dry) {
            this.broker.cancelOrder(f.id).catch(() => {});
            this.log('warn', `cancelled stale order ${s} after 90s`);
          }
        }
        this.t.orders = asked;
      }));
    }
    const res = await Promise.allSettled(jobs);
    for (const r of res) if (r.status === 'rejected') { this.errors++; this.logOnce('sync' + Math.floor(now / 60000), 'warn', 'broker sync error: ' + r.reason.message); }
  }

  navLive() {
    if (!this.info) return 0;
    // Start from the broker's own equity figure and add only the price moves since. Never add up cash and
    // positions here: they refresh on different clocks, so for a few seconds after a sale the shares are gone
    // but the cash is not in yet, which looks like a loss the size of the sale.
    let nav = parseFloat(this.info.equity);
    for (const s in this.pos) { const p = this.pos[s], px = this.feed.px(s); if (px > 0 && p.price > 0) nav += p.qty * (px - p.price); }
    return nav;
  }
  exposure() {
    let L = 0, S = 0;
    for (const s in this.pos) { const p = this.pos[s]; const v = p.qty * (this.feed.px(s) || p.price); if (v > 0) L += v; else S -= v; }
    return { L, S };
  }
  // Alpaca lends nothing below $2,000 of equity, so day trades can only use cash. The 3% buffer (the same as
  // the short book's) keeps this from switching on and off around the line.
  cashOnly() {
    if (!this.info) return false;
    return +this.info.multiplier === 1 || this.navLive() < this.cfg.RISK.minShortEquity * 1.03;
  }
  // While cash-only, the day-trading book's share of the account is kept free by the slower books.
  // True when that cash is not there yet, so the slower books should trim even small amounts.
  dayCashShort(intra, nav) {
    if (!this.acct.intraday || !this.cashOnly()) return false;
    const used = Object.values(intra).reduce((a, x) => a + Math.max(0, x), 0);
    return parseFloat(this.info.cash) < 0.9 * (this.acct.sleeves.intraday || 0) * nav - used;
  }

  // Names the slower books (core, swing, library, short) already closed today. A name sitting right on a
  // cutoff can flip in and out between brain passes, paying the spread each time, so once those books are
  // out of it they stay out until tomorrow. The day-trading book is separate and may still trade it.
  slowExits(target, today) {
    let m = this.mem.slow;
    if (!m || m.day !== today) m = this.mem.slow = { day: today, held: {}, out: {} };
    let changed = false;
    for (const s in this.pos) if (target[s] && !m.held[s]) { m.held[s] = 1; changed = true; }
    for (const s in m.held) if (!this.pos[s] && !this.inflight[s] && !m.out[s]) { m.out[s] = 1; changed = true; }
    if (changed) this.journal.saveState();
    return m.out;
  }
  dayTrades() { return this.info ? +(this.info.daytrade_count || 0) : 0; }

  // ------------------------------------------------------------------ risk
  riskChecks(now, intel, open) {
    const R = this.cfg.RISK, today = T.etDate();
    const exits = {};
    if (!open || T.before(this.cfg.NO_ENTRIES_BEFORE, this.ses(now))) return exits;
    for (const sym in this.pos) {
      const p = this.pos[sym];
      const px = this.feed.px(sym) || p.price;
      if (!(px > 0) || !(p.avgEntry > 0)) continue;
      const long = p.qty > 0;
      const ret = long ? px / p.avgEntry - 1 : p.avgEntry / px - 1;
      const dv = (intel[sym] && intel[sym].dailyVol) || (SYM.isCrypto(sym) ? 0.035 : 0.02);
      const stop = long ? clamp(R.stopVolMult * dv, R.stopMin, R.stopMax) : clamp(R.shortStopVolMult * dv, R.shortStopMin, R.shortStopMax);
      if (ret <= -stop) {
        exits[sym] = `stop-loss: ${(ret * 100).toFixed(1)}% vs ${(stop * 100).toFixed(1)}% stop`;
        if (!this.mem.penalty[sym] || this.mem.penalty[sym] < today) {
          this.mem.penalty[sym] = addTradingDays(today, R.penaltyDays);
          this.log('warn', `STOP ${sym} ${long ? 'long' : 'short'} at ${(ret * 100).toFixed(1)}% (stop ${(stop * 100).toFixed(1)}%), benched until ${this.mem.penalty[sym]}`);
          this.journal.saveState();
        }
      } else if (ret >= R.takeProfitMult * stop && (!this.mem.trims[sym] || this.mem.trims[sym].date !== today)) {
        this.mem.trims[sym] = { date: today, mult: 0.67 };
        this.log('info', `TAKE PROFIT ${sym}: up ${(ret * 100).toFixed(1)}%, trimming a third for today`);
        this.journal.saveState();
      }
    }
    return exits;
  }

  // ------------------------------------------------------------------ the tick
  async tick(now, ctx) {
    this._rollDay();
    await this.refresh(now);
    if (!this.info) { this.status = 'no account data'; return; }
    if (this.info.trading_blocked || this.info.account_blocked || this.info.status !== 'ACTIVE') {
      this.status = 'account blocked'; this.logOnce('blocked', 'error', `account not tradable (status ${this.info.status})`); return;
    }
    const nav = this.navLive();
    const lastEq = parseFloat(this.info.last_equity) || nav;
    const dayPnl = lastEq > 0 ? nav / lastEq - 1 : 0;
    const today = T.etDate();
    // the loss limit reads the broker's equity, and needs two account snapshots in a row to agree
    if (this.t.acct !== this.lossSeenAt) {
      this.lossSeenAt = this.t.acct;
      const eq = parseFloat(this.info.equity);
      this.lossTicks = lastEq > 0 && eq / lastEq - 1 <= -this.acct.maxDailyLossPct ? (this.lossTicks || 0) + 1 : 0;
    }
    if (this.lossTicks >= 2 && this.mem.haltDate !== today) {
      this.mem.haltDate = today; this.journal.saveState();
      this.log('warn', `DAILY LOSS LIMIT: ${(dayPnl * 100).toFixed(2)}% today. No new risk until tomorrow; the day-trading book is being closed.`);
    }
    const halted = this.mem.haltDate === today;
    const intel = (ctx.brain && ctx.brain.intel) || {};
    if (now - this.t.equity >= 30000 && nav > 0) {
      this.t.equity = now;
      const ex = this.exposure();
      this.journal.equity(this.id, { equity: +nav.toFixed(2), dayPnl: +dayPnl.toFixed(5), long: +ex.L.toFixed(2), short: +ex.S.toFixed(2), cash: +parseFloat(this.info.cash).toFixed(2) });
    }
    this.status = !ctx.open ? 'market closed' : halted ? 'halted for the day (loss limit)' : !ctx.brain ? 'waiting for the brain' : 'trading';
    if (!ctx.open) return;

    const exits = this.riskChecks(now, intel, ctx.open);
    const brainT = ctx.brain && ctx.brain.accounts[this.id] ? ctx.brain.accounts[this.id].target : null;
    const contrib = ctx.brain && ctx.brain.accounts[this.id] ? ctx.brain.accounts[this.id].contrib : {};

    // desired dollars per name
    const desired = {};
    const gone = brainT ? this.slowExits(brainT, today) : {};
    if (brainT) for (const s in brainT) desired[s] = gone[s] ? 0 : brainT[s] * nav;
    else for (const s in this.pos) desired[s] = this.pos[s].qty * (this.feed.px(s) || this.pos[s].price);   // hold until the brain speaks
    const early = ctx.early || 0;   // minutes: the end-of-day times below move up on early-close days
    const intra = this.intraday.targets({ feed: this.feed, intel, nav, now, halted, ses: this.ses(now), early });
    for (const s in intra) desired[s] = (desired[s] || 0) + intra[s];
    const freeCash = this.dayCashShort(intra, nav);
    for (const s in desired) {
      if (this.mem.penalty[s] && this.mem.penalty[s] >= today) desired[s] = 0;
      const tr = this.mem.trims[s]; if (tr && tr.date === today) desired[s] *= tr.mult;
    }
    for (const s in exits) desired[s] = 0;

    const entriesOk = !halted && T.after(this.cfg.NO_ENTRIES_BEFORE, this.ses(now)) && T.before(T.shift(this.cfg.STOP_NEW_ENTRIES, early), this.ses(now));
    const lateDay = T.after(T.shift('15:45', early), this.ses(now));
    const band = Math.max(this.acct.minTradeUsd, this.acct.bandPct * nav);
    const TC = this.cfg.TACTICS, R = this.cfg.RISK;
    const plan = {};
    const cands = [];
    const syms = new Set([...Object.keys(desired), ...Object.keys(this.pos)]);
    for (const sym of syms) {
      const p = this.pos[sym];
      const px = this.feed.px(sym) || (p && p.price);
      const tgt = desired[sym] || 0;
      const curQty = p ? p.qty : 0;
      const cur = px > 0 ? curQty * px : 0;
      plan[sym] = { tgt, cur, px };
      if (!(px > 0)) continue;
      if (this.inflight[sym]) { plan[sym].note = 'order in flight'; continue; }
      if (this.blocked[sym] > now) { plan[sym].note = 'blocked'; continue; }
      let gap = tgt - cur;
      const isExit = tgt === 0 && Math.abs(cur) > 0.5;
      const minGap = freeCash && curQty > 0 && gap < 0 ? this.acct.minTradeUsd : band;
      if (!isExit && Math.abs(gap) < minGap) { delete this.gapSince[sym]; delete this.mustClose[sym]; continue; }
      const reducing = curQty !== 0 && Math.sign(gap) === -Math.sign(curQty);
      if (reducing && Math.abs(gap) > Math.abs(cur)) gap = -cur;           // close first, open the other side next
      if (!reducing && !entriesOk) { plan[sym].note = halted ? 'halted' : 'outside entry window'; continue; }
      if (!reducing && !this.sim && !SYM.isCrypto(sym) && this.feed.ageSecs(sym, now) > R.staleSecs) { plan[sym].note = 'stale price'; continue; }
      const risk = !!exits[sym];
      // a day trade's exit used to be urgent for one tick only: if the per-tick order limit pushed it back, it
      // went on waiting for a better price and could be left open overnight
      if (!reducing) delete this.mustClose[sym];
      else if (this.intraday.urgent.has(sym)) this.mustClose[sym] = true;
      const urgentIntra = this.intraday.urgent.has(sym) || !!this.mustClose[sym];
      this.gapSince[sym] = this.gapSince[sym] || now;
      let u = Math.min(1, (now - this.gapSince[sym]) / (TC.urgencyMinutes * 60000));
      if (risk || urgentIntra) u = 1;
      if (lateDay) u = Math.max(u, 0.6);
      const dir = Math.sign(gap);
      const tm = this.feed.timing(sym, dir, now);
      plan[sym].timing = +tm.toFixed(2); plan[sym].urgency = +u.toFixed(2);
      if (u < 1 && tm + u < TC.favorableThreshold) { plan[sym].note = 'waiting for a better price'; continue; }
      if (!risk && now - (this.lastOrderAt[sym] || 0) < R.symbolCooldownSecs * 1000) { plan[sym].note = 'cooldown'; continue; }
      const frac = clamp(TC.participation + 0.5 * Math.max(0, tm) + 0.7 * u, 0.1, 1);
      let slice = gap * frac;
      if (Math.abs(gap - slice) < band || isExit) slice = gap;
      if (Math.abs(slice) < this.acct.minTradeUsd) slice = dir * Math.min(Math.abs(gap), this.acct.minTradeUsd);
      cands.push({ sym, slice, px, curQty, reducing, risk, isExit, urgentIntra, tm, u, why: exits[sym] || null });
    }
    this.lastPlan = plan;

    cands.sort((a, b) => (b.reducing - a.reducing) || (b.risk - a.risk) || Math.abs(b.slice) - Math.abs(a.slice));
    let sent = 0;
    for (const c of cands) {
      if (sent >= 6) break;
      this.orderTimes = this.orderTimes.filter(t => now - t < 60000);
      if (this.orderTimes.length >= R.maxOrdersPerMin) { this.logOnce('rate' + Math.floor(now / 60000), 'warn', 'order rate cap reached this minute'); break; }
      const ok = await this.execute(c, { nav, intel, contrib, now });
      if (ok) sent++;
    }
  }

  async assetInfo(sym) {
    if (SYM.isCrypto(sym)) return { tradable: true, fractionable: true, shortable: false, etb: false };
    if (this.assets && this.assets.has(sym)) return this.assets.get(sym);
    try {
      const a = await this.broker.asset(sym);
      const x = { tradable: !!a.tradable, fractionable: !!a.fractionable, shortable: !!a.shortable, etb: !!a.easy_to_borrow };
      if (this.assets) this.assets.set(sym, x);
      return x;
    } catch (e) {
      const x = { tradable: false, fractionable: false, shortable: false, etb: false };
      if (this.assets) this.assets.set(sym, x);
      return x;
    }
  }

  async execute(c, { nav, intel, contrib, now }) {
    const { sym, px, curQty } = c;
    const slice = c.slice;
    const R = this.cfg.RISK;
    const a = await this.assetInfo(sym);
    const skip = (why, mins = 10) => { this.blocked[sym] = now + mins * 60000; this.logOnce('skip' + sym + why, 'info', `skip ${sym}: ${why}`); return false; };
    if (!a.tradable) return skip('not tradable on Alpaca', 24 * 60);
    let order = null, kind = null;
    const bp = this.info ? parseFloat(this.info.buying_power) : 0;
    if (curQty >= 0 && slice > 0) {
      kind = curQty > 0 ? 'ADD' : 'BUY';
      if (curQty === 0 && px < R.minPrice) return skip(`price ${money(px)} under the $${R.minPrice} floor`, 24 * 60);
      const usd = Math.min(slice, Math.max(0, bp * 0.95));
      if (usd < Math.min(this.acct.minTradeUsd, slice)) return skip('not enough buying power', 2);
      if (a.fractionable) order = { side: 'buy', notional: Math.floor(usd * 100) / 100 };
      else { const q = Math.floor(usd / px); if (q < 1) return skip(`${money(usd)} is less than one share at ${money(px)}`, 30); order = { side: 'buy', qty: q }; }
    } else if (curQty > 0 && slice < 0) {
      kind = 'SELL';
      let q = Math.min(-slice / px, curQty);
      if (q >= curQty * 0.995 || c.isExit) { order = { close: true }; kind = 'SELL ALL'; }
      else { q = a.fractionable ? Math.floor(q * 1e6) / 1e6 : Math.floor(q); if (!(q > 0)) return false; order = { side: 'sell', qty: q }; }
    } else if (curQty <= 0 && slice < 0) {
      kind = curQty < 0 ? 'ADD SHORT' : 'SHORT';
      if (SYM.isCrypto(sym)) return skip('crypto cannot be shorted', 24 * 60);
      if (!(a.shortable && a.etb)) return skip('not shortable / not easy to borrow', 24 * 60);
      if (this.navLive() < R.minShortEquity || (this.info && this.info.shorting_enabled === false)) return skip('shorting needs at least $2,000 equity', 30);
      if (px < R.minPrice) return skip(`price ${money(px)} under the $${R.minPrice} floor`, 24 * 60);
      const usd = Math.min(-slice, Math.max(0, bp * 0.9));
      const q = Math.floor(usd / px);
      if (q < 1) return skip(`${money(-slice)} is less than one share at ${money(px)} (shorts are whole shares)`, 30);
      order = { side: 'sell', qty: q };
    } else if (curQty < 0 && slice > 0) {
      kind = 'COVER';
      const q = Math.min(Math.ceil(slice / px), -curQty);
      if (q >= -curQty || c.isExit) { order = { close: true }; kind = 'COVER ALL'; }
      else order = { side: 'buy', qty: q };
    }
    if (!order) return false;
    const side = order.close ? (curQty > 0 ? 'sell' : 'buy') : order.side;

    // pattern-day-trader guard: under $25k, never trade a name both ways in one day, except a stop
    // while day trades remain
    if (!SYM.isCrypto(sym) && this.navLive() < R.pdtEquity) {
      const sides = this.todaySides[sym];
      const opposite = sides && sides.has(side === 'buy' ? 'sell' : 'buy');
      if (opposite && !(c.risk && this.dayTrades() < 3)) {
        this.blocked[sym] = now + 30 * 60000;
        this.logOnce('pdt' + sym, 'info', `hold ${sym}: trading it again today would be a day trade (account under $25k)`);
        return false;
      }
    }

    // the reasons that travel with the order
    const why = [];
    if (c.why) why.push(c.why);
    if (c.urgentIntra) why.push('intraday book');
    const ct = contrib[sym];
    if (ct) why.push('books: ' + Object.entries(ct).map(([k, v]) => `${k} ${(v * 100).toFixed(1)}%`).join(', '));
    const it = intel[sym];
    if (it) { if (it.call) why.push(`${it.call}, conviction ${it.conv >= 0 ? '+' : ''}${it.conv}${it.agree != null ? `, ${it.agree}/${it.n} engines agree` : ''}`); why.push(...it.why.slice(0, 3)); }
    why.push(`timing ${c.tm.toFixed(2)}, urgency ${c.u.toFixed(2)}`);

    const usdEst = order.notional != null ? order.notional : order.close ? Math.abs(curQty * px) : order.qty * px;
    const clientOrderId = `al-${this.id}-${sym.replace(/[^A-Z0-9]/gi, '')}-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const rec = { acct: this.id, kind, sym, side, px: +px.toFixed(4), usd: +usdEst.toFixed(2), qty: order.qty || null, notional: order.notional || null, why, dry: !!this.dry };
    this.lastOrderAt[sym] = now;
    this.orderTimes.push(now);
    if (this.dry) {
      this.journal.trade(this.id, { ...rec, status: 'dry-run' });
      this.log('info', `DRY ${kind} ${sym} ~${money(usdEst)} | ${why.slice(0, 2).join(' | ')}`);
      this.blocked[sym] = now + 60000;
      return true;
    }
    try {
      const res = order.close ? await this.broker.closePosition(sym) : await this.broker.submitOrder({ sym, side, qty: order.qty, notional: order.notional, clientOrderId });
      const id = res && res.id ? res.id : clientOrderId;
      this.inflight[sym] = { id, ts: now, signed: side === 'buy' ? usdEst : -usdEst };
      (this.todaySides[sym] = this.todaySides[sym] || new Set()).add(side);
      this.journal.trade(this.id, { ...rec, status: 'sent', orderId: id });
      this.log('trade', `${kind} ${sym} ~${money(usdEst)} @ ${money(px)} | ${why.slice(0, 2).join(' | ')}`);
      this.t.orders = 0;
      return true;
    } catch (e) {
      if (e.duplicate) return true;
      this.journal.trade(this.id, { ...rec, status: 'rejected', error: e.message });
      const msg = String(e.message);
      const mins = /pattern day|day trad/i.test(msg) ? 24 * 60 : /buying power|insufficient/i.test(msg) ? 3 : /not shortable|borrow|locate/i.test(msg) ? 24 * 60 : 5;
      this.blocked[sym] = now + mins * 60000;
      this.log('warn', `order rejected ${kind} ${sym}: ${msg}`);
      return false;
    }
  }

  snapshot() {
    const nav = this.navLive();
    const lastEq = this.info ? parseFloat(this.info.last_equity) || nav : nav;
    const ex = this.exposure();
    const plan = this.lastPlan || {};
    const positions = Object.values(this.pos).map(p => {
      const px = this.feed.px(p.sym) || p.price;
      const pl = plan[p.sym] || {};
      return { sym: p.sym, qty: +p.qty.toFixed(6), avg: p.avgEntry, px, mv: +(p.qty * px).toFixed(2),
        pl: +(p.qty * (px - p.avgEntry)).toFixed(2), plpc: p.qty > 0 ? px / p.avgEntry - 1 : p.avgEntry / px - 1,
        day: this.feed.dayChange(p.sym), tgt: pl.tgt != null ? +pl.tgt.toFixed(2) : 0, note: pl.note || null };
    }).sort((a, b) => Math.abs(b.mv) - Math.abs(a.mv));
    const pending = Object.entries(plan).filter(([s, x]) => !this.pos[s] && Math.abs(x.tgt) > 1).map(([sym, x]) => ({ sym, tgt: +x.tgt.toFixed(2), note: x.note || null, timing: x.timing, urgency: x.urgency }))
      .sort((a, b) => Math.abs(b.tgt) - Math.abs(a.tgt));
    return {
      id: this.id, label: this.acct.label, status: this.status, sim: !!this.sim, dry: !!this.dry, start: this.acct.start,
      equity: +nav.toFixed(2), lastEquity: lastEq, dayPnl: lastEq ? nav / lastEq - 1 : 0, sinceStart: nav - this.acct.start,
      cash: this.info ? +parseFloat(this.info.cash).toFixed(2) : null, buyingPower: this.info ? +parseFloat(this.info.buying_power).toFixed(2) : null,
      long: +ex.L.toFixed(2), short: +ex.S.toFixed(2), halted: this.mem.haltDate === T.etDate(),
      pdt: { active: nav < this.cfg.RISK.pdtEquity, dayTrades: this.dayTrades() },
      penalty: Object.entries(this.mem.penalty).filter(([, d]) => d >= T.etDate()).map(([sym, until]) => ({ sym, until })),
      positions, pending: pending.slice(0, 40), inflight: Object.keys(this.inflight),
      trades: (this.journal.trades[this.id] || []).slice(-60).reverse(),
      intraday: this.intraday.snapshot(this.feed),
      equityToday: this.journal.equityToday(this.id).slice(-800),
      errors: this.errors,
    };
  }
}

module.exports = { AccountTrader, addTradingDays };
