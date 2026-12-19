'use strict';
// Dependency-free Alpaca client: paper trading API + market data API. Node 18+ global fetch.
// - Every request has a timeout. GETs retry on 429/5xx with backoff; order POSTs are never blindly
//   retried (a client_order_id makes a resend safe, and a duplicate id is treated as already sent).
// - Rate-limit headers are tracked so callers can see how much budget is left.
// - Refuses to talk to anything but the paper trading URL.

const SYM = require('./symbols');

const sleep = ms => new Promise(r => setTimeout(r, ms));

class Alpaca {
  constructor({ keyId, secret, paperUrl, dataUrl, feed, label }) {
    if (!keyId || !secret) throw new Error(`missing Alpaca keys for ${label || 'account'}`);
    if (!/^https:\/\/paper-api\.alpaca\.markets\/?$/.test(paperUrl)) throw new Error('refusing a non-paper trading URL: ' + paperUrl);
    this.base = paperUrl.replace(/\/+$/, '');
    this.data = (dataUrl || 'https://data.alpaca.markets').replace(/\/+$/, '');
    this.feed = feed || 'iex';
    this.label = label || '';
    this.headers = { 'APCA-API-KEY-ID': keyId, 'APCA-API-SECRET-KEY': secret, 'Content-Type': 'application/json' };
    this.rate = { trading: { remaining: 200, reset: 0 }, data: { remaining: 200, reset: 0 } };
    this.calls = 0;
  }

  async _req(method, url, body, { retries = method === 'GET' ? 2 : 0, kind = 'trading', timeout = 8000 } = {}) {
    for (let attempt = 0; ; attempt++) {
      let res, text;
      try {
        this.calls++;
        res = await fetch(url, { method, headers: this.headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeout) });
        text = await res.text();
      } catch (e) {
        if (attempt < retries) { await sleep(300 * (attempt + 1)); continue; }
        const err = new Error(`${method} ${url.replace(/^https:\/\/[^/]+/, '')} network error: ${e.message}`);
        err.network = true; throw err;
      }
      const rl = res.headers.get('x-ratelimit-remaining');
      if (rl != null) this.rate[kind] = { remaining: +rl, reset: +(res.headers.get('x-ratelimit-reset') || 0) };
      let data = null;
      if (text) { try { data = JSON.parse(text); } catch (e) { data = text; } }
      if (res.ok) return data;
      if ((res.status === 429 || res.status >= 500) && attempt < retries) { await sleep(res.status === 429 ? 1500 : 400 * (attempt + 1)); continue; }
      const msg = data && data.message ? data.message : (typeof data === 'string' ? data : res.statusText);
      const err = new Error(`${method} ${url.replace(/^https:\/\/[^/]+/, '')} -> ${res.status} ${msg}`);
      err.status = res.status; err.body = data; err.requestId = res.headers.get('x-request-id') || '';
      throw err;
    }
  }
  _t(method, path, body, o) { return this._req(method, this.base + path, body, o); }
  _d(path, o) { return this._req('GET', this.data + path, null, { kind: 'data', ...o }); }

  // ------------------------------------------------------------------ trading
  account() { return this._t('GET', '/v2/account'); }
  clock() { return this._t('GET', '/v2/clock'); }
  async positions() {
    const list = await this._t('GET', '/v2/positions');
    return (list || []).map(p => ({
      sym: SYM.fromAlpaca(p.symbol, p.asset_class),
      raw: p.symbol,
      cls: p.asset_class,
      qty: parseFloat(p.qty),
      side: p.side,
      avgEntry: parseFloat(p.avg_entry_price),
      price: parseFloat(p.current_price),
      marketValue: parseFloat(p.market_value),
      plpc: parseFloat(p.unrealized_plpc),
      pl: parseFloat(p.unrealized_pl),
      intradayPl: parseFloat(p.unrealized_intraday_pl),
      changeToday: parseFloat(p.change_today),
      lastdayPrice: parseFloat(p.lastday_price),
    }));
  }
  openOrders() { return this._t('GET', '/v2/orders?status=open&limit=500&nested=false'); }
  order(id) { return this._t('GET', `/v2/orders/${encodeURIComponent(id)}`); }
  ordersSince(afterIso) { return this._t('GET', `/v2/orders?status=all&limit=500&direction=asc&after=${encodeURIComponent(afterIso)}`); }

  async submitOrder(o) {
    const crypto = SYM.isCrypto(o.sym);
    const body = {
      symbol: SYM.toAlpacaOrder(o.sym),
      side: o.side,
      type: o.type || 'market',
      time_in_force: crypto ? 'gtc' : (o.tif || 'day'),
      client_order_id: o.clientOrderId,
    };
    if (o.notional != null) body.notional = String(+o.notional.toFixed(2));
    else body.qty = String(o.qty);
    if (o.limitPrice != null) body.limit_price = String(o.limitPrice);
    try {
      return await this._t('POST', '/v2/orders', body);
    } catch (e) {
      if (e.status === 422 && /client_order_id/i.test(e.message)) { e.duplicate = true; }
      throw e;
    }
  }
  cancelOrder(id) { return this._t('DELETE', `/v2/orders/${encodeURIComponent(id)}`); }
  cancelAll() { return this._t('DELETE', '/v2/orders'); }
  closePosition(sym, qty) {
    const q = qty != null ? `?qty=${encodeURIComponent(String(qty))}` : '';
    return this._t('DELETE', `/v2/positions/${encodeURIComponent(SYM.toAlpacaPosition(sym))}${q}`);
  }
  closeAll() { return this._t('DELETE', '/v2/positions?cancel_orders=true'); }
  asset(sym) { return this._t('GET', `/v2/assets/${encodeURIComponent(SYM.toAlpacaOrder(sym))}`); }
  allAssets() { return this._t('GET', '/v2/assets?status=active', null, { timeout: 30000 }); }
  fillsSince(afterIso) {
    return this._t('GET', `/v2/account/activities/FILL?direction=asc&page_size=100&after=${encodeURIComponent(afterIso)}`);
  }
  portfolioHistory(period = '1M', timeframe = '1D') {
    return this._t('GET', `/v2/account/portfolio/history?period=${period}&timeframe=${timeframe}`);
  }

  // ------------------------------------------------------------------ market data
  // Latest trade, quote, minute bar, today's daily bar and yesterday's bar for many stocks at once.
  async stockSnapshots(syms) {
    const out = {};
    const list = syms.filter(s => !SYM.isCrypto(s));
    for (let i = 0; i < list.length; i += 250) {
      const chunk = list.slice(i, i + 250);
      const q = chunk.map(SYM.toAlpacaOrder).join(',');
      const data = await this._d(`/v2/stocks/snapshots?symbols=${encodeURIComponent(q)}&feed=${this.feed}`, { timeout: 6000, retries: 0 });
      for (const k in (data || {})) out[SYM.fromAlpaca(k, 'us_equity')] = data[k];
    }
    return out;
  }
  async cryptoSnapshots(syms) {
    const list = syms.filter(SYM.isCrypto);
    if (!list.length) return {};
    const q = list.map(SYM.toAlpacaOrder).join(',');
    const data = await this._d(`/v1beta3/crypto/us/snapshots?symbols=${encodeURIComponent(q)}`, { timeout: 6000, retries: 0 });
    const out = {};
    for (const k in ((data && data.snapshots) || {})) out[SYM.fromAlpaca(k, 'crypto')] = data.snapshots[k];
    return out;
  }
  // 1-minute bars since `startIso` for many stocks (used to warm up intraday indicators on a restart)
  async stockBars(syms, startIso, timeframe = '1Min') {
    const out = {};
    const list = syms.filter(s => !SYM.isCrypto(s));
    for (let i = 0; i < list.length; i += 50) {
      const chunk = list.slice(i, i + 50).map(SYM.toAlpacaOrder).join(',');
      let token = null;
      for (let page = 0; page < 20; page++) {
        const tq = token ? `&page_token=${encodeURIComponent(token)}` : '';
        const data = await this._d(`/v2/stocks/bars?symbols=${encodeURIComponent(chunk)}&timeframe=${timeframe}&start=${encodeURIComponent(startIso)}&limit=10000&feed=${this.feed}${tq}`, { timeout: 15000 });
        for (const k in ((data && data.bars) || {})) {
          const s = SYM.fromAlpaca(k, 'us_equity');
          (out[s] = out[s] || []).push(...data.bars[k]);
        }
        token = data && data.next_page_token;
        if (!token) break;
      }
    }
    return out;
  }
}

module.exports = Alpaca;
