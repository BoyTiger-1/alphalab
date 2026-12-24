'use strict';
// One full brain pass. Runs inside a fresh worker thread:
//   1. load the whole AlphaLab engine, splice in live prices
//   2. apply what the trader has learned about each engine's real accuracy
//   3. build every book:
//        core    - the website's full evidence-weighted brain (Competition Center / Stock Advisor):
//                  regime-tilted multi-asset plan, stocks chosen by all engines + validated strategies
//                  + ML evidence, sized by HRP / Black-Litterman, checked against the risk budget
//        swing   - the website's Short-term plan: stocks ranked by the two-week signals
//        library - all 123 strategies as a multi-strategy fund, capital by validation record
//        shorts  - the weakest large caps by the same brain, one per sector
//   4. per account: blend the books by its sleeve sizes, apply caps, the gross/net limits and a
//      volatility budget, and explain every line
//   5. per symbol: a short "why" from the engines, its daily volatility, its conviction

const fs = require('fs');
const path = require('path');
const { bootApp } = require('./appload');
const { injectLive } = require('./live');
const { buildLibrary, buildDaily } = require('./library');
const { scoreEngines, applyEngineMults } = require('./learn');

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const isCrypto = s => /-USD$/.test(s);

function allocWeights(a) {
  const w = {};
  for (const h of a.holdings || []) if (h.weight > 0) w[h.sym] = (w[h.sym] || 0) + h.weight;
  return w;
}

function dailyVol(sym) {
  const AL = global.AL, Q = global.Q;
  const s = AL.getSeries(sym);
  if (!s || !s.values || s.values.length < 20) return null;
  const v = s.values.slice(-61);
  const r = [];
  for (let i = 1; i < v.length; i++) if (v[i - 1] > 0 && v[i] > 0) r.push(v[i] / v[i - 1] - 1);
  if (r.length < 10) return null;
  const sd = Q.std(r);
  return s.weekly ? sd / Math.sqrt(5) : sd;
}

function lastPrice(sym, live) {
  if (live[sym] && live[sym].price > 0) return live[sym].price;
  const s = global.AL.getSeries(sym);
  return s && s.values && s.values.length ? s.values[s.values.length - 1] : null;
}

function conviction(sym, sc, key) {
  try { return global.UI.brainConviction(sym, sc, key); } catch (e) { return null; }
}

// One freak week must not set the size of the whole book: BMNR rose about 3,000% in a week in 2025, and a
// 0.7% short in it made the book look 4x as volatile and cut every position to a quarter for a morning.
// Each name's weekly move counts for at most this much; its own size cap and stop handle its tail risk.
const WEEK_CAP = 0.5;

// a signed weekly-return volatility estimate for a long/short book (shorts reduce risk, as they should)
function bookVol(w) {
  const UI = global.UI, Q = global.Q;
  if (!UI || !UI.weeklyRets || !Q) return null;
  const spy = UI.weeklyRets('SPY');
  if (!spy) return null;
  const syms = Object.keys(w).filter(s => Math.abs(w[s]) > 1e-4);
  const cols = syms.map(s => UI.weeklyRets(s));
  const out = [];
  for (let t = Math.max(1, spy.length - 104); t < spy.length; t++) {
    if (spy[t] == null) continue;
    let r = 0;
    syms.forEach((s, i) => { const x = cols[i] && cols[i][t] != null ? cols[i][t] : (isCrypto(s) ? 2 : 1) * spy[t]; r += w[s] * clamp(x, -WEEK_CAP, WEEK_CAP); });
    out.push(r);
  }
  return out.length > 26 ? Q.std(out) * Math.sqrt(52) : null;
}

function buildShorts(sc, n, coreKey, longSet, live, minPrice) {
  const UI = global.UI;
  if (!(n > 0) || !sc || !sc.rows) return { weights: {}, list: [] };
  const large = sc.rows.filter(r => { try { return UI.isLargeCap(r) && UI.isOperatingCo(r); } catch (e) { return false; } });
  const pool = large.slice().sort((a, b) => (a.score || 0) - (b.score || 0)).slice(0, 150);
  const ranked = [];
  for (const r of pool) {
    if (longSet.has(r.sym)) continue;
    const bl = conviction(r.sym, sc, coreKey), bs = conviction(r.sym, sc, 'shortterm');
    const cs = [bl, bs].filter(Boolean).map(x => x.conviction);
    if (!cs.length) continue;
    const conv = cs.reduce((a, b) => a + b, 0) / cs.length;
    const call = bl && bl.dec ? bl.dec.call : null;
    if (conv < -0.15 || (call === 'SELL' && conv < 0)) ranked.push({ r, conv, call, why: (bl || bs).why.slice(0, 3) });
  }
  ranked.sort((a, b) => a.conv - b.conv);
  const list = [], seen = {};
  for (const x of ranked) {
    if (list.length >= n) break;
    let sec = x.r.sector; try { sec = UI.canonSector ? UI.canonSector(x.r.sector) : sec; } catch (e) { }
    if (sec && seen[sec]) continue;
    const px = lastPrice(x.r.sym, live);
    if (!(px >= minPrice)) continue;
    if (sec) seen[sec] = true;
    list.push({ sym: x.r.sym, conv: +x.conv.toFixed(3), call: x.call, sector: sec || null, why: x.why, price: px });
  }
  const tot = list.reduce((a, x) => a + Math.abs(x.conv), 0) || 1;
  const weights = {};
  for (const x of list) weights[x.sym] = Math.abs(x.conv) / tot;
  return { weights, list };
}

function composeAccount(acc, books, live, cfg, convOf) {
  const s = {};
  for (const k in acc.sleeves) s[k] = acc.sleeves[k] * ((acc.sleeveMult && acc.sleeveMult[k]) || 1);
  const t = {}, contrib = {};
  // conviction overlay: every long line is sized up or down by what the engines think of the name
  // right now (x0.4 when they are strongly bearish, x1.4 when strongly bullish). Shorts are already
  // chosen and sized by conviction. What a bearish read takes away stays in cash.
  const tilt = sym => convOf ? clamp(1 + 0.5 * (convOf(sym) || 0), 0.4, 1.4) : 1;
  const add = (w, mult, name) => {
    if (!w || !mult) return;
    for (const sym in w) {
      const x = w[sym] * mult * (mult > 0 && w[sym] > 0 ? tilt(sym) : 1);
      t[sym] = (t[sym] || 0) + x;
      (contrib[sym] = contrib[sym] || {})[name] = +((contrib[sym][name] || 0) + x).toFixed(5);
    }
  };
  add(books.core[acc.coreProfile] && books.core[acc.coreProfile].weights, s.core, 'core');
  add(books.swing.weights, s.swing, 'swing');
  add(books.library.weights, s.library, 'library');
  const shortW = {};
  books.shorts.list.slice(0, acc.nShorts).forEach(x => { shortW[x.sym] = Math.abs(x.conv); });
  const st = Object.values(shortW).reduce((a, b) => a + b, 0) || 1;
  for (const k in shortW) shortW[k] /= st;
  add(shortW, -(s.short || 0), 'short');

  const notes = [];
  if (acc.canShort === false) notes.push('short book off: Alpaca needs $2,000+ equity (with a 3% buffer) to short');
  for (const sym of Object.keys(t)) {
    if (/[=^]/.test(sym) || (!acc.crypto && isCrypto(sym))) { delete t[sym]; continue; }
    const cap = cfg.BROAD_FUNDS.includes(sym) ? acc.maxFund : isCrypto(sym) ? Math.min(acc.maxName, 0.06) : acc.maxName;
    if (Math.abs(t[sym]) > cap) { t[sym] = Math.sign(t[sym]) * cap; }
    if (Math.abs(t[sym]) < 1e-4) delete t[sym];
  }
  if (acc.minLineUsd && acc.nav > 0) {
    for (const sym of Object.keys(t)) if (Math.abs(t[sym]) * acc.nav < acc.minLineUsd) delete t[sym];
  }
  const sum = f => Object.values(t).filter(f).reduce((a, b) => a + b, 0);
  let longs = sum(x => x > 0), shorts = -sum(x => x < 0);
  if (longs - shorts > acc.maxNet) { const k = (acc.maxNet + shorts) / longs; for (const x in t) if (t[x] > 0) t[x] *= k; notes.push(`longs scaled x${k.toFixed(2)} to the net limit`); }
  longs = sum(x => x > 0);
  if (longs - shorts < acc.minNet && shorts > 0) { const k = Math.max(0, (longs - acc.minNet) / shorts); for (const x in t) if (t[x] < 0) t[x] *= k; notes.push(`shorts scaled x${k.toFixed(2)} to the net floor`); }
  shorts = -sum(x => x < 0);
  const gross = longs + shorts;
  const intradayReserve = acc.intraday ? (acc.sleeves.intraday || 0) : 0;
  const grossCap = Math.max(0.1, acc.maxGross - intradayReserve);
  if (gross > grossCap) { const k = grossCap / gross; for (const x in t) t[x] *= k; notes.push(`book scaled x${k.toFixed(2)} to the gross limit`); }
  let vol = bookVol(t);
  if (vol != null && acc.maxVol && vol > acc.maxVol) { const k = acc.maxVol / vol; for (const x in t) t[x] *= k; notes.push(`book scaled x${k.toFixed(2)} to the ${(acc.maxVol * 100).toFixed(0)}% volatility budget`); vol = acc.maxVol; }
  for (const x in t) t[x] = +t[x].toFixed(5);
  const L = sum(x => x > 0), S = -sum(x => x < 0);
  return { target: t, contrib, sleeves: s, long: +L.toFixed(4), short: +S.toFixed(4), gross: +(L + S).toFixed(4), net: +(L - S).toFixed(4), vol: vol != null ? +vol.toFixed(4) : null, notes };
}

function runBrain(input) {
  const t0 = Date.now();
  const { root, runtime, cfg, live = {}, today, accounts, daily } = input;
  const boot = bootApp(root);
  const inj = injectLive(live, today);
  const AL = global.AL, UI = global.UI, Q = global.Q;
  const timing = {};
  const tick = (k, t) => { timing[k] = Date.now() - t; };

  let t = Date.now();
  const score = scoreEngines(runtime, cfg.LEARN);
  applyEngineMults(score);
  tick('learn', t);

  const regime = Q.marketRegime();
  t = Date.now();
  const sc = UI.scoreStocks();
  tick('score', t);

  // core books, one per profile any account uses
  t = Date.now();
  const core = {};
  for (const p of [...new Set(accounts.map(a => a.coreProfile))]) {
    const a = UI.buildAllocation(1, p, null, {});
    core[p] = { weights: allocWeights(a), regimeLabel: a.regimeLabel, expVol: a.expVol,
      risk: a.brain && a.brain.risk ? { vol: a.brain.risk.vol, var95m: a.brain.risk.var95m, worst: a.brain.risk.worst ? { name: a.brain.risk.worst.name, ret: a.brain.risk.worst.ret } : null } : null,
      method: a.brain && a.brain.sleeve ? a.brain.sleeve.method : null,
      rows: (a.holdings || []).filter(h => h.weight > 0).map(h => ({ sym: h.sym, w: +h.weight.toFixed(4), role: h.role, call: h.call || null })) };
  }
  tick('core', t);

  t = Date.now();
  const sa = UI.buildAllocation(1, 'shortterm', null, {});
  const swingRows = (sa.holdings || []).filter(h => h.weight > 0 && h.cls === 'Equity' && /single/i.test(h.role || ''));
  const sw = swingRows.reduce((a, h) => a + h.weight, 0) || 1;
  const swing = { weights: {}, rows: [] };
  for (const h of swingRows) { swing.weights[h.sym] = h.weight / sw; swing.rows.push({ sym: h.sym, w: +(h.weight / sw).toFixed(4), role: h.role, call: h.call || null }); }
  tick('swing', t);

  t = Date.now();
  const library = buildLibrary(daily, cfg.PROXY);
  tick('library', t);

  t = Date.now();
  const longSet = new Set([...Object.keys(swing.weights), ...Object.values(core).flatMap(c => Object.keys(c.weights))]);
  const maxShorts = Math.max(0, ...accounts.map(a => a.nShorts || 0));
  const shorts = buildShorts(sc, maxShorts, accounts[0].coreProfile, longSet, live, cfg.RISK.minPrice);
  tick('shorts', t);

  const books = { core, swing, library, shorts };
  t = Date.now();
  const convCache = {};
  const convOf = sym => {
    if (sym in convCache) return convCache[sym];
    const bl = conviction(sym, sc, accounts[0].coreProfile);
    let v = bl ? bl.conviction : null;
    if (v == null) { try { const tr = UI.trendSignal(sym); v = tr ? tr.score / 3 : 0; } catch (e) { v = 0; } }
    return (convCache[sym] = v);
  };
  const acc = {};
  for (const a of accounts) acc[a.id] = composeAccount(a, books, live, cfg, convOf);
  tick('compose', t);

  // per-symbol intelligence: every name any account wants, plus the day-trading universe
  t = Date.now();
  const syms = new Set(cfg.INTRADAY_UNIVERSE);
  for (const id in acc) Object.keys(acc[id].target).forEach(s => syms.add(s));
  (input.held || []).forEach(s => syms.add(s));
  const intel = {};
  for (const sym of syms) {
    const bl = conviction(sym, sc, accounts[0].coreProfile), bs = conviction(sym, sc, 'shortterm');
    let tr = null; try { tr = UI.trendSignal(sym); } catch (e) { }
    const libs = library.strategies.filter(x => x.q > 0 && x.positions[sym]).sort((a, b) => b.q - a.q).slice(0, 4).map(x => `${x.name} ${x.positions[sym] > 0 ? 'long' : 'short'}`);
    const s = AL.getSeries(sym);
    intel[sym] = {
      name: s ? s.name : sym,
      conv: bl ? +bl.conviction.toFixed(3) : tr ? +(tr.score / 3).toFixed(3) : 0,
      convShort: bs ? +bs.conviction.toFixed(3) : tr ? +(tr.score / 3).toFixed(3) : 0,
      call: bl && bl.dec ? bl.dec.call : tr ? tr.call : null,
      agree: bl ? bl.agree : null, n: bl ? bl.nEngines : null,
      why: [...(bl ? bl.why.slice(0, 4) : tr ? [`Trend: ${tr.reason}`] : []), ...(libs.length ? [`Strategies: ${libs.join(', ')}`] : [])],
      dailyVol: dailyVol(sym),
    };
  }
  tick('intel', t);

  // the day's engine votes, saved for the scoreboard (the caller decides when)
  let votes = null;
  if (input.recordVotes) {
    t = Date.now();
    votes = {};
    const sample = new Set([...syms]);
    const rows = sc.rows.filter(r => { try { return UI.isLargeCap(r); } catch (e) { return false; } });
    rows.slice(0, 100).forEach(r => sample.add(r.sym));
    rows.slice(-100).forEach(r => sample.add(r.sym));
    for (const sym of sample) {
      const v = {};
      const bl = conviction(sym, sc, 'balanced'), bs = conviction(sym, sc, 'shortterm');
      if (bl) for (const x of bl.votes) v[x.engine] = +x.v.toFixed(3);
      if (bs) for (const x of bs.votes) if (x.engine === 'Short-term signals') v[x.engine] = +x.v.toFixed(3);
      if (Object.keys(v).length) votes[sym] = v;
    }
    tick('votes', t);
  }

  return {
    ok: true, ms: Date.now() - t0, timing, asof: AL.asof, today, ts: new Date().toISOString(),
    boot: { loaded: boot.loaded.length, failed: boot.failed, modules: boot.modules.length }, injected: inj,
    regime: { label: regime.label, tone: regime.tone, vix: regime.vix, pCalm: regime.pCalm, trend: regime.trend, vol20: regime.vol20, curve: regime.curve, hySpread: regime.hySpread },
    books: {
      core: Object.fromEntries(Object.entries(core).map(([k, v]) => [k, { ...v, weights: undefined }])),
      swing: { rows: swing.rows },
      library: { stats: library.stats, strategies: library.strategies, weights: library.weights },
      shorts: { list: shorts.list },
    },
    accounts: acc, intel, votes, scoreboard: score,
  };
}

function runDaily(input) {
  const boot = bootApp(input.root);
  const daily = buildDaily();
  daily.bootFailed = boot.failed;
  return daily;
}

module.exports = { bookVol, runBrain, runDaily, composeAccount };
