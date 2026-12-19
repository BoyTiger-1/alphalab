'use strict';
// A local paper broker with the same interface the trader uses on Alpaca. It fills market orders
// instantly at the live feed price plus 2 bps of slippage, supports fractional longs, whole-share
// shorts and crypto, and keeps its book in .runtime/sim-<id>.json. Used by `--sim` to rehearse the
// whole system at any hour (including nights and weekends) with zero broker side effects.

const fs = require('fs');
const path = require('path');
const SYM = require('./symbols');
const T = require('./time');

class SimBroker {
  constructor({ id, start, feed, runtime }) {
    this.id = id; this.feed = feed;
    this.file = path.join(runtime, `sim-${id}.json`);
    let st = null;
    try { st = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (e) { }
    this.st = st || { cash: start, pos: {}, lastEquity: start, lastDate: T.etDate(), fills: [], seq: 0 };
    this.label = `sim ${id}`;
    this.rate = { trading: { remaining: 200 }, data: { remaining: 200 } };
  }
  _save() { const tmp = this.file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(this.st)); fs.renameSync(tmp, this.file); }
  _px(sym) { return this.feed.px(sym); }
  _equity() {
    let mv = 0;
    for (const s in this.st.pos) { const p = this.st.pos[s]; mv += p.qty * (this._px(s) || p.avg); }
    return this.st.cash + mv;
  }
  _roll() {
    const d = T.etDate();
    if (d !== this.st.lastDate) { this.st.lastEquity = this._equity(); this.st.lastDate = d; this._save(); }
  }
  async account() {
    this._roll();
    const eq = this._equity();
    let longMv = 0, shortMv = 0;
    for (const s in this.st.pos) { const p = this.st.pos[s]; const v = p.qty * (this._px(s) || p.avg); if (v > 0) longMv += v; else shortMv -= v; }
    return { status: 'ACTIVE', equity: String(eq), last_equity: String(this.st.lastEquity), cash: String(this.st.cash),
      buying_power: String(Math.max(0, 2 * eq - longMv - shortMv)), daytrade_count: 0, pattern_day_trader: false,
      shorting_enabled: eq >= 2000, trading_blocked: false, account_blocked: false, multiplier: '2' };
  }
  async clock() { const now = new Date(); return { is_open: true, timestamp: now.toISOString(), next_close: new Date(Date.now() + 3600e3).toISOString(), next_open: now.toISOString() }; }
  async positions() {
    return Object.entries(this.st.pos).map(([sym, p]) => {
      const px = this._px(sym) || p.avg;
      return { sym, raw: SYM.toAlpacaPosition(sym), cls: SYM.isCrypto(sym) ? 'crypto' : 'us_equity', qty: p.qty, side: p.qty >= 0 ? 'long' : 'short',
        avgEntry: p.avg, price: px, marketValue: p.qty * px, plpc: p.qty >= 0 ? px / p.avg - 1 : p.avg / px - 1, pl: p.qty * (px - p.avg),
        intradayPl: 0, changeToday: 0, lastdayPrice: p.avg };
    });
  }
  async openOrders() { return []; }
  async submitOrder(o) {
    const px = this._px(o.sym);
    if (!(px > 0)) { const e = new Error(`sim: no price for ${o.sym}`); e.status = 422; throw e; }
    const fill = px * (o.side === 'buy' ? 1.0002 : 0.9998);
    let qty = o.qty != null ? +o.qty : +o.notional / fill;
    const signed = o.side === 'buy' ? qty : -qty;
    const p = this.st.pos[o.sym] || { qty: 0, avg: fill };
    const nq = p.qty + signed;
    if (Math.abs(nq) < 1e-9) delete this.st.pos[o.sym];
    else {
      // average price only changes when adding in the same direction
      const avg = (p.qty === 0 || Math.sign(p.qty) !== Math.sign(nq)) ? fill
        : Math.sign(signed) === Math.sign(p.qty) ? (p.avg * Math.abs(p.qty) + fill * Math.abs(signed)) / Math.abs(nq) : p.avg;
      this.st.pos[o.sym] = { qty: nq, avg };
    }
    this.st.cash -= signed * fill;
    this.st.seq++;
    this.st.fills.push({ t: Date.now(), sym: o.sym, side: o.side, qty, px: fill }); if (this.st.fills.length > 2000) this.st.fills.shift();
    this._save();
    return { id: `sim-${this.id}-${this.st.seq}`, client_order_id: o.clientOrderId, status: 'filled', symbol: o.sym, side: o.side, filled_qty: String(qty), filled_avg_price: String(fill) };
  }
  async closePosition(sym) {
    const p = this.st.pos[sym]; if (!p) return null;
    return this.submitOrder({ sym, side: p.qty > 0 ? 'sell' : 'buy', qty: Math.abs(p.qty), clientOrderId: `sim-close-${Date.now()}` });
  }
  async closeAll() { for (const s of Object.keys(this.st.pos)) await this.closePosition(s); }
  async cancelOrder() { return null; }
  async cancelAll() { return null; }
  async asset(sym) { return { tradable: true, fractionable: true, shortable: !SYM.isCrypto(sym), easy_to_borrow: !SYM.isCrypto(sym) }; }
  async allAssets() { return null; }
  async fillsSince(iso) {
    const t = Date.parse(iso);
    return this.st.fills.filter(f => f.t >= t).map(f => ({ symbol: SYM.toAlpacaPosition(f.sym), side: f.side, qty: String(f.qty), price: String(f.px), transaction_time: new Date(f.t).toISOString() }));
  }
}

module.exports = { SimBroker };
