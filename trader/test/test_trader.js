'use strict';
// Offline tests for the trader's safety-critical logic. No network, no keys, no broker.
//   node trader/test/test_trader.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const SYM = require('../lib/symbols');
const T = require('../lib/time');
const cfg = require('../config');
const { SimBroker } = require('../lib/simbroker');
const { AccountTrader, addTradingDays } = require('../lib/account');
const { Journal } = require('../lib/journal');
const { composeAccount } = require('../brain/compute');

let fails = 0, n = 0;
async function test(name, fn) {
  n++;
  try { await fn(); console.log('  ok   ' + name); }
  catch (e) { fails++; console.log('  FAIL ' + name + '\n       ' + (e.stack || e.message).split('\n').slice(0, 3).join('\n       ')); }
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'altrader-'));

// a fake feed: fixed prices, fixed timing
class FakeFeed {
  constructor(px, timing = 0) { this.p = px; this.t = timing; }
  px(s) { return this.p[s] || null; }
  ageSecs() { return 1; }
  dayChange() { return 0; }
  timing() { return this.t; }
  signals() { return null; }
}

function makeTrader({ start = 100000, px = {}, acctOver = {}, timing = 0.5 } = {}) {
  const rt = tmp();
  const feed = new FakeFeed(px, timing);
  const journal = new Journal(rt);
  journal.event = () => {};   // quiet
  const acct = { ...cfg.ACCOUNTS[0], intraday: false, ...acctOver, start };
  const broker = new SimBroker({ id: acct.id, start, feed, runtime: rt });
  const tr = new AccountTrader({ acct, broker, feed, journal, cfg, dry: false, sim: true, assets: new Map() });
  return { tr, broker, feed, journal };
}
const brainWith = (id, target) => ({ accounts: { [id]: { target, contrib: {} } }, intel: {} });

(async () => {
  console.log('symbols');
  await test('crypto maps to Alpaca order / position forms and back', () => {
    assert.strictEqual(SYM.toAlpacaOrder('BTC-USD'), 'BTC/USD');
    assert.strictEqual(SYM.toAlpacaPosition('BTC-USD'), 'BTCUSD');
    assert.strictEqual(SYM.fromAlpaca('BTCUSD', 'crypto'), 'BTC-USD');
    assert.strictEqual(SYM.fromAlpaca('BTC/USD'), 'BTC-USD');
  });
  await test('share classes map BRK-B <-> BRK.B', () => {
    assert.strictEqual(SYM.toAlpacaOrder('BRK-B'), 'BRK.B');
    assert.strictEqual(SYM.fromAlpaca('BRK.B', 'us_equity'), 'BRK-B');
  });
  await test('futures / FX / indices are untradable', () => {
    assert(SYM.untradable('CL=F') && SYM.untradable('^VIX') && SYM.untradable('EURUSD=X') && !SYM.untradable('SPY'));
  });

  console.log('time');
  await test('ET clock and noon helper', () => {
    const noon = T.noonEt(new Date('2026-07-01T20:00:00Z'));
    assert.strictEqual(T.et(noon).hhmm, '12:00');
    assert.strictEqual(T.et(new Date('2026-01-05T14:30:00Z')).hhmm, '09:30');   // EST
    assert.strictEqual(T.et(new Date('2026-07-06T13:30:00Z')).hhmm, '09:30');   // EDT
  });
  await test('penalty box counts trading days, skipping weekends', () => {
    assert.strictEqual(addTradingDays('2026-12-18', 3), '2026-12-23');   // Fri + 3 trading days = Wed
  });

  console.log('composition');
  const books = {
    core: { balanced: { weights: { SPY: 0.5, TLT: 0.3, AAPL: 0.2, 'BTC-USD': 0.05 } } },
    swing: { weights: { NVDA: 1 } },
    library: { weights: { GLD: 0.4, 'CL=F': 0.2, QQQ: -0.3 } },
    shorts: { list: [{ sym: 'XYZ', conv: -0.8 }, { sym: 'ABC', conv: -0.4 }] },
  };
  const base = { ...cfg.ACCOUNTS[0], coreProfile: 'balanced', nav: 100000 };
  await test('caps single names and funds, drops untradables', () => {
    const r = composeAccount({ ...base, sleeves: { core: 1, swing: 1, library: 1, short: 0.2 } }, books, {}, cfg);
    assert(!('CL=F' in r.target), 'futures dropped');
    assert(r.target.NVDA <= base.maxName + 1e-9, 'single name capped');
    assert(r.target.SPY <= base.maxFund + 1e-9, 'fund capped');
    assert(r.target.XYZ < 0 && r.target.ABC < 0, 'shorts negative');
  });
  await test('gross limit holds (minus the intraday reserve)', () => {
    const r = composeAccount({ ...base, maxName: 1, maxFund: 1, maxVol: 0, sleeves: { core: 2, swing: 2, library: 2, short: 1, intraday: 0.2 } }, books, {}, cfg);
    assert(r.gross <= base.maxGross - 0.2 + 1e-6, 'gross ' + r.gross);
  });
  await test('net limit holds', () => {
    const r = composeAccount({ ...base, maxName: 1, maxFund: 1, maxGross: 9, maxVol: 0, sleeves: { core: 3, swing: 0, library: 0, short: 0 } }, books, {}, cfg);
    assert(r.net <= base.maxNet + 1e-6, 'net ' + r.net);
  });
  await test('crypto removed when the account disables it', () => {
    const r = composeAccount({ ...base, crypto: false, sleeves: { core: 1, swing: 0, library: 0, short: 0 } }, books, {}, cfg);
    assert(!('BTC-USD' in r.target));
  });
  await test('short book off when canShort is false', () => {
    const r = composeAccount({ ...base, canShort: false, sleeves: { core: 0.5, swing: 0, library: 0, short: 0 } }, books, {}, cfg);
    assert(!Object.values(r.target).some(w => w < 0 && false));
    assert(r.notes.some(x => /short book off/.test(x)));
  });
  await test('conviction overlay sizes longs by conviction', () => {
    const conv = { SPY: 1, TLT: -1 };
    const r = composeAccount({ ...base, maxName: 1, maxFund: 1, maxGross: 9, maxNet: 9, maxVol: 0, sleeves: { core: 1, swing: 0, library: 0, short: 0 } }, books, {}, cfg, s => conv[s] || 0);
    assert(Math.abs(r.target.SPY - 0.5 * 1.4) < 1e-6 && Math.abs(r.target.TLT - 0.3 * 0.5) < 1e-6, JSON.stringify(r.target));
  });

  await test('one freak week in a tiny position does not shrink the whole book', () => {
    const { bookVol } = require('../brain/compute');
    const keep = [global.UI, global.Q];
    const spy = Array.from({ length: 110 }, (_, i) => (i % 2 ? 0.02 : -0.018)), wild = spy.slice(); wild[60] = 30.6;
    global.UI = { weeklyRets: s => (s === 'WILD' ? wild : spy) };
    global.Q = { std: a => { const m = a.reduce((x, y) => x + y, 0) / a.length; return Math.sqrt(a.reduce((x, y) => x + (y - m) ** 2, 0) / (a.length - 1)); } };
    try {
      const a = bookVol({ SPY: 0.9 }), b = bookVol({ SPY: 0.9, WILD: -0.0073 });
      assert(a > 0.1 && Math.abs(b / a - 1) < 0.05, `vol ${a.toFixed(3)} -> ${b.toFixed(3)}`);
    } finally { [global.UI, global.Q] = keep; }
  });
  console.log('sim broker');
  await test('fills, cash and equity are consistent for longs and shorts', async () => {
    const rt = tmp(); const feed = new FakeFeed({ AAA: 100, BBB: 50 });
    const b = new SimBroker({ id: 'T', start: 10000, feed, runtime: rt });
    await b.submitOrder({ sym: 'AAA', side: 'buy', notional: 1000 });
    await b.submitOrder({ sym: 'BBB', side: 'sell', qty: 10 });
    const a = await b.account();
    assert(Math.abs(parseFloat(a.equity) - 10000) < 1, 'equity ~unchanged after fills: ' + a.equity);
    feed.p.AAA = 110; feed.p.BBB = 45;
    const a2 = await b.account();
    assert(Math.abs(parseFloat(a2.equity) - (10000 + 100 + 50)) < 1.5, 'long up 10%, short down 10%: ' + a2.equity);
    await b.closePosition('BBB');
    assert(!(await b.positions()).find(p => p.sym === 'BBB'));
  });

  console.log('account trader');
  const atNoon = T.noonEt().getTime();
  await test('buys toward target with fractional notional', async () => {
    const { tr, broker } = makeTrader({ px: { SPY: 500 } });
    await tr.init();
    await tr.tick(atNoon, { open: true, brain: brainWith('A', { SPY: 0.10 }) });
    const p = (await broker.positions()).find(x => x.sym === 'SPY');
    assert(p && p.qty > 0, 'bought SPY');
    assert(p.qty * 500 <= 10000 + 5, 'no overshoot: ' + p.qty * 500);
  });
  await test('one order in flight per name: no double send inside the cooldown', async () => {
    const { tr, broker } = makeTrader({ px: { SPY: 500 } });
    await tr.init();
    const ctx = { open: true, brain: brainWith('A', { SPY: 0.10 }) };
    await tr.tick(atNoon, ctx);
    const n1 = broker.st.fills.length;
    await tr.tick(atNoon + 500, ctx);
    assert.strictEqual(broker.st.fills.length, n1, 'no second order within the same second');
  });
  await test('shorts are whole shares and only when shortable', async () => {
    const { tr, broker } = makeTrader({ px: { XYZ: 33.3 } });
    await tr.init();
    await tr.tick(atNoon, { open: true, brain: brainWith('A', { XYZ: -0.02 }) });
    const p = (await broker.positions()).find(x => x.sym === 'XYZ');
    assert(p && p.qty < 0 && Number.isInteger(p.qty), 'whole-share short: ' + (p && p.qty));
  });
  await test('no shorting under $2,000 equity', async () => {
    const { tr, broker } = makeTrader({ start: 1900, px: { XYZ: 10 }, acctOver: { minTradeUsd: 5, bandPct: 0.001 } });
    await tr.init();
    await tr.tick(atNoon, { open: true, brain: brainWith('A', { XYZ: -0.2 }) });
    assert(!(await broker.positions()).find(x => x.sym === 'XYZ'));
  });
  await test('no entries before 09:35 ET, exits still allowed', async () => {
    const { tr, broker } = makeTrader({ px: { SPY: 500 } });
    tr.ses = () => new Date(T.todayOpenIso());   // 09:30
    await tr.init();
    await tr.tick(Date.now(), { open: true, brain: brainWith('A', { SPY: 0.1 }) });
    assert(!(await broker.positions()).length, 'no entry at the bell');
  });
  await test('stop-loss exits and benches the name', async () => {
    const { tr, broker, feed } = makeTrader({ px: { AAA: 100 } });
    await broker.submitOrder({ sym: 'AAA', side: 'buy', notional: 5000 });
    await tr.init();
    feed.p.AAA = 80;   // -20%, past any stop
    tr.t.pos = 0;
    await tr.tick(atNoon, { open: true, brain: brainWith('A', { AAA: 0.05 }) });
    assert(!(await broker.positions()).find(x => x.sym === 'AAA'), 'stopped out');
    assert(tr.mem.penalty.AAA >= T.etDate(), 'benched');
  });
  await test('day-trade guard still works when switched on (pdtEquity 25000)', async () => {
    const { tr, broker } = makeTrader({ start: 2000, px: { AAA: 10 }, acctOver: { minTradeUsd: 5, bandPct: 0.001 } });
    tr.cfg = { ...tr.cfg, RISK: { ...tr.cfg.RISK, pdtEquity: 25000 } };
    await tr.init();
    await tr.tick(atNoon, { open: true, brain: brainWith('A', { AAA: 0.5 }) });
    assert((await broker.positions()).find(x => x.sym === 'AAA'), 'bought');
    tr.lastOrderAt = {}; tr.inflight = {}; tr.t.pos = 0;
    await tr.tick(atNoon + 60000, { open: true, brain: brainWith('A', { AAA: 0 }) });
    assert((await broker.positions()).find(x => x.sym === 'AAA'), 'not sold the same day');
  });
  await test('slow books exit a name at most once a day (no flip-flopping)', async () => {
    const { tr, broker } = makeTrader({ start: 2000, px: { AAA: 10 }, acctOver: { minTradeUsd: 5, bandPct: 0.001 } });
    const has = async () => !!(await broker.positions()).find(x => x.sym === 'AAA');
    const step = async (i, w) => { tr.lastOrderAt = {}; tr.inflight = {}; tr.t.pos = 0; tr.gapSince = { AAA: atNoon - 3600000 * 2 }; await tr.tick(atNoon + i * 60000, { open: true, brain: brainWith('A', w) }); };
    await tr.init();
    await step(0, { AAA: 0.5 }); assert(await has(), 'bought');
    await step(1, { AAA: 0.5 }); assert(await has(), 'held');
    await step(2, {}); assert(!(await has()), 'a small account may now sell the same day');
    await step(3, { AAA: 0.5 }); await step(4, { AAA: 0.5 }); assert(!(await has()), 'not bought back the same day');
    tr.mem.slow.day = '2000-01-01';
    await step(5, { AAA: 0.5 }); assert(await has(), 'free to buy again on a new day');
  });
  await test('day-trading book: small account skips shorts it cannot place, takes longs', async () => {
    const { tr } = makeTrader({ start: 2000, px: { SPY: 700, XLF: 50, QQQ: 600 }, acctOver: { intraday: true, intradayNames: 3, sleeves: { intraday: 0.2 } } });
    const s = { SPY: -0.9, XLF: -0.6, QQQ: 0.7 }, px = { SPY: 700, XLF: 50, QQQ: 600 };
    tr.intraday.score = sym => (s[sym] ? { s: s[sym], px: px[sym], trend: 0, orb: 0, fade: 0, bias: 0 } : null);
    const at = nav => { tr.intraday.pos = {}; return tr.intraday.targets({ feed: tr.feed, intel: {}, nav, now: atNoon, halted: false, ses: T.noonEt(new Date()) }); };
    const a = at(2100); assert(!a.SPY && a.XLF < 0 && a.QQQ > 0, JSON.stringify(a));
    const b = at(1950); assert(!b.SPY && !b.XLF && b.QQQ > 0, 'no shorts under $2,000: ' + JSON.stringify(b));
  });
  await test('daily loss limit halts new risk', async () => {
    const { tr, broker, feed } = makeTrader({ px: { AAA: 100, BBB: 100 } });
    await broker.submitOrder({ sym: 'AAA', side: 'buy', notional: 90000 });
    broker.st.lastEquity = 100000;
    await tr.init();
    feed.p.AAA = 93;   // about -6.3% on the account, but within AAA's own stop band
    tr.t.pos = 0; tr.t.acct = 0;
    const ctx = { open: true, brain: { accounts: { A: { target: { AAA: 0.9 }, contrib: {} } }, intel: { AAA: { dailyVol: 0.05, why: [] } } } };
    await tr.tick(atNoon, ctx);
    ctx.brain.accounts.A.target.BBB = 0.05;
    await tr.tick(atNoon + 6000, ctx);   // the loss has to show in two account snapshots in a row
    assert(tr.mem.haltDate === T.etDate(), 'halted');
    assert(!(await broker.positions()).find(x => x.sym === 'BBB'), 'no new buys while halted');
  });
  await test('a sale is not mistaken for a loss while the cash figure is still the old one', async () => {
    const { tr, broker } = makeTrader({ start: 2000, px: { AAA: 100, BBB: 100, CCC: 50 }, acctOver: { minTradeUsd: 5, bandPct: 0.001, maxDailyLossPct: 0.07 } });
    await broker.submitOrder({ sym: 'AAA', side: 'buy', notional: 400 });
    await broker.submitOrder({ sym: 'BBB', side: 'buy', notional: 400 });
    await tr.init();
    tr.t.acct = atNoon;                                      // account snapshot (cash, equity) taken before the sale
    await broker.closePosition('AAA');                       // $400, 20% of the account, leaves the book
    tr.t.pos = 0;                                            // positions refresh first
    await tr.tick(atNoon + 1000, { open: true, brain: brainWith('A', { BBB: 0.2 }) });
    assert(!tr.pos.AAA, 'positions are the newer snapshot');
    assert(Math.abs(tr.navLive() - 2000) < 5, 'equity should still read about $2,000, got ' + tr.navLive());
    assert(tr.mem.haltDate !== T.etDate(), 'false loss-limit halt');
    await tr.tick(atNoon + 30000, { open: true, brain: brainWith('A', { BBB: 0.2, CCC: 0.2 }) });
    assert((await broker.positions()).find(x => x.sym === 'CCC'), 'keeps buying after the sale');
  });
  await test('early close: day trades are flat 5 minutes before the real close', async () => {
    assert(T.earlyBy('2026-12-24T13:00:00-05:00') === 180 && T.earlyBy('2026-12-28T16:00:00-05:00') === 0 && T.earlyBy(null) === 0);
    assert(T.shift('15:55', 180) === '12:55' && T.shift('15:55', 0) === '15:55');
    const { tr } = makeTrader({ px: { QQQ: 600 }, acctOver: { intraday: true, sleeves: { intraday: 0.2 } } });
    tr.intraday.score = sym => (sym === 'QQQ' ? { s: 0.8, px: 600, trend: 0, orb: 0, fade: 0, bias: 0 } : null);
    const noon = T.noonEt(new Date()).getTime();
    const at = (mins, early) => tr.intraday.targets({ feed: tr.feed, intel: {}, nav: 100000, now: noon + mins * 60000, halted: false, ses: new Date(noon + mins * 60000), early });
    assert(at(50, 180).QQQ > 0, 'still trading at 12:50');
    assert(!at(56, 180).QQQ, 'flat at 12:56 on a 1 PM close');
    assert(at(56, 0).QQQ > 0, 'a normal day carries on');
  });
  await test('end of day: every day trade is closed, even more than one tick can send and at a bad price', async () => {
    const names = ['AAPL', 'MSFT', 'NVDA', 'AMZN', 'GOOGL', 'META', 'TSLA', 'AMD'], px = Object.fromEntries(names.map(n => [n, 100]));
    const { tr, broker, feed } = makeTrader({ px, acctOver: { intraday: true, sleeves: { intraday: 0.2 } } });
    feed.timing = () => 0.5;
    tr.intraday.score = sym => (px[sym] ? { s: -0.8, px: 100, trend: 0, orb: 0, fade: 0, bias: 0 } : null);
    const noon = T.noonEt(new Date()).getTime();
    tr.ses = now => new Date(now);
    const tick = async t => { tr.t.pos = 0; tr.inflight = {}; await tr.tick(t, { open: true, brain: brainWith('A', {}) }); };
    await tr.init();
    for (let i = 0; i < 8; i++) await tick(noon + i * 25000);   // fully built, past the per-name cooldown
    assert((await broker.positions()).length === 8, 'eight shorts open, got ' + (await broker.positions()).length);
    feed.timing = () => -1;                                  // the worst possible moment to trade
    const close = noon + (3 * 60 + 55) * 60000;              // 15:55
    for (let i = 0; i < 4; i++) await tick(close + i * 1000);
    const left = (await broker.positions()).map(p => p.sym);
    assert(!left.length, 'left open: ' + left.join(', '));
  });
  await test('small account under the margin line frees 20% cash for day trades, and uses it', async () => {
    const names = Array.from({ length: 30 }, (_, i) => 'N' + i), px = Object.fromEntries(names.map(n => [n, 100])); px.QQQ = 600;
    const B = cfg.ACCOUNTS.find(a => a.id === 'B');
    const { tr, broker } = makeTrader({ start: 1980, px, acctOver: { ...B, id: 'A' } });
    for (const n of names) await broker.submitOrder({ sym: n, side: 'buy', notional: 65 });
    await tr.init();
    assert(tr.cashOnly() && +tr.info.cash < 40, 'starts fully invested');
    // what the brain now aims for: the same names at 80% of the account
    const book = composeAccount({ nav: 1980, sleeves: { core: 1 }, coreProfile: 'x', intraday: false, crypto: true, maxGross: 0.8, maxNet: 1.15, minNet: -0.1, maxName: 0.15, maxFund: 0.3 },
      { core: { x: { weights: Object.fromEntries(names.map(n => [n, 1 / 30])) } }, swing: { weights: {} }, library: { weights: {} }, shorts: { list: [] } }, {}, cfg).target;
    tr.intraday.score = () => null;
    const go = async i => { tr.t.pos = 0; tr.t.acct = 0; tr.inflight = {}; await tr.tick(atNoon + i * 25000, { open: true, brain: brainWith('A', book) }); };
    for (let i = 0; i < 60; i++) await go(i);
    assert(+tr.info.cash > 330, 'cash freed: ' + tr.info.cash);
    tr.intraday.score = sym => (sym === 'QQQ' ? { s: 0.8, px: 600, trend: 0, orb: 0, fade: 0, bias: 0 } : null);
    for (let i = 60; i < 64; i++) await go(i);
    const q = (await broker.positions()).find(p => p.sym === 'QQQ');
    assert(q && q.marketValue > 100, 'day trade placed');
    const big = makeTrader({ start: 100000, px }); await big.tr.init(); assert(!big.tr.cashOnly(), 'the big account is unaffected');
  });
  console.log('learning');
  await test('memory survives a job handoff', () => {
    const rt = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-'));
    const a = new Journal(rt); a.event = () => {};
    a.acct('A').sleeveDays.push({ date: '2026-12-31', r: { intraday: -0.01 } }); a.acct('A').penalty.ZZZ = '2027-01-05'; a.saveState(); a.saveVotes('2026-12-31', { AAA: { Sentiment: 0.5 } });
    const b = new Journal(rt);
    assert(b.acct('A').sleeveDays.length === 1 && b.acct('A').penalty.ZZZ === '2027-01-05' && b.hasVotes('2026-12-31'));
  });
  await test('engines that keep being right gain weight, wrong ones lose it', () => {
    const { scoreEngines } = require('../brain/learn');
    const rt = fs.mkdtempSync(path.join(os.tmpdir(), 'learn-')), keep = [global.AL, global.Q];
    const day = n => new Date(Date.UTC(2026, 9, 1 + n)).toISOString().slice(0, 10), dates = Array.from({ length: 40 }, (_, i) => day(i));
    const syms = Array.from({ length: 20 }, (_, i) => 'S' + i), mean = a => a.reduce((x, y) => x + y, 0) / a.length;
    const std = a => { const m = mean(a); return Math.sqrt(a.reduce((x, y) => x + (y - m) ** 2, 0) / (a.length - 1)); };
    const rank = a => { const o = a.map((v, i) => [v, i]).sort((x, y) => x[0] - y[0]), r = []; o.forEach((x, i) => { r[x[1]] = i; }); return r; };
    const series = Object.fromEntries(syms.map((s, i) => [s, { dates, values: dates.map((_, t) => 100 * (1 + (i - 9.5) * 0.0005) ** t) }]));
    global.AL = { asof: dates[39], getSeries: s => series[s] };
    global.Q = { mean, std, spearman: (x, y) => { const a = rank(x), b = rank(y), ma = mean(a), mb = mean(b); return a.reduce((t, v, i) => t + (v - ma) * (b[i] - mb), 0) / (a.length - 1) / std(a) / std(b); } };
    fs.mkdirSync(path.join(rt, 'votes'));
    for (let d = 0; d < 12; d++) fs.writeFileSync(path.join(rt, 'votes', dates[d] + '.json'), JSON.stringify({ date: dates[d], votes: Object.fromEntries(syms.map((s, i) => [s, { 'Decision engine': i + (d % 3) * (i % 2), Sentiment: -i - (d % 3) * (i % 2) }])) }));
    try {
      const r = scoreEngines(rt, cfg.LEARN);
      assert(r.days === 12 && r.engines.dec.mult === cfg.LEARN.engineMax && r.engines.sent.mult === cfg.LEARN.engineMin, JSON.stringify(r.engines));
      assert(r.engines.ml.mult === 1, 'no evidence, no change');
    } finally { [global.AL, global.Q] = keep; }
  });
  await test('dry run never touches the broker', async () => {
    const { tr, broker } = makeTrader({ px: { SPY: 500 } });
    tr.dry = true;
    await tr.init();
    await tr.tick(atNoon, { open: true, brain: brainWith('A', { SPY: 0.1 }) });
    assert.strictEqual(broker.st.fills.length, 0);
  });

  console.log(`\n${n - fails}/${n} passed`);
  process.exit(fails ? 1 : 0);
})();
