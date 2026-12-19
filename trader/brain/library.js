'use strict';
// The strategy library as a multi-strategy fund. Every one of the registry's runnable strategies
// (trend, momentum, mean reversion, carry, pairs, cross-sectional, macro, volatility, seasonal, the
// ML models and the meta-labelers) is asked what it wants to hold TODAY, and each gets a slice of the
// sleeve in proportion to how well it has proven itself:
//   - the library's own validator (walk-forward out-of-sample, 3x cost stress, parameter
//     perturbation, probabilistic Sharpe) rates each strategy VALIDATED / MARGINAL / REJECTED,
//   - VALIDATED earns a full slice scaled by its out-of-sample Sharpe, MARGINAL a small one,
//   - REJECTED strategies are still run and shown, but get no capital: they have not earned it.
// Validation and the ML strategies' positions are computed once a day on clean end-of-day data
// (heavy, and the ML forecasts are multi-day). Rule-based strategies recompute live every pass.

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

function mapSym(sym, proxy) {
  if (proxy[sym]) return proxy[sym];
  if (/[=^]/.test(sym)) return null;
  return sym;
}

// what one strategy wants to hold right now: { sym: weight in [-1.5, 1.5] }
function currentPositions(e) {
  const S = global.S, AL = global.AL, Q = global.Q;
  const def = e.def;
  const from = e.from || '2005-01-01';
  if (def.kind === 'single') {
    const s = AL.getSeries(def.sym); if (!s) return null;
    const w = AL.window(s, from), px = w.values;
    const rets = px.map((v, i) => i ? v / px[i - 1] - 1 : 0);
    const aux = S.aux(w.dates);
    if (def.macro) aux.macro = S.alignMacro(w.dates, def.macro);
    let sig = S.engines[def.engine](px, rets, { ...def.params }, aux);
    if (def.volTarget) {
      const sd = Q.rollStd(rets, 20);
      sig = sig.map((x, i) => sd[i] ? x * Math.min(def.volTarget / (sd[i] * Math.sqrt(252)), 2) : 0);
    }
    const x = sig[sig.length - 1];
    return isFinite(x) ? { [def.sym]: clamp(x, -1.5, 1.5) } : null;
  }
  if (def.kind === 'pair') {
    const al = AL.align(def.syms, 'px');
    const i0 = Math.max(0, al.dates.findIndex(d => d >= from));
    const A = al.cols[def.syms[0]].slice(i0), B = al.cols[def.syms[1]].slice(i0);
    const { wA, wB } = S.engines[def.engine](A, B, { ...def.params });
    const a = wA[wA.length - 1], b = wB[wB.length - 1];
    const out = {};
    if (isFinite(a)) out[def.syms[0]] = clamp(a, -1.5, 1.5);
    if (isFinite(b)) out[def.syms[1]] = clamp(b, -1.5, 1.5);
    return out;
  }
  if (def.kind === 'xs') {
    const al = AL.align(def.universe, 'px');
    const i0 = Math.max(0, al.dates.findIndex(d => d >= from));
    const cols = {};
    for (const s of Object.keys(al.cols)) cols[s] = al.cols[s].slice(i0);
    const res = S.xs[def.engine]({ dates: al.dates.slice(i0), cols, syms: def.universe.filter(s => cols[s]) }, { ...def.params });
    const out = {};
    for (const s in res.weights) { const a = res.weights[s]; const x = a[a.length - 1]; if (isFinite(x) && x !== 0) out[s] = clamp(x, -1.5, 1.5); }
    return out;
  }
  return null;
}

// once a day: validate everything and record the ML / meta strategies' current positions
function buildDaily() {
  const S = global.S, AL = global.AL;
  const t0 = Date.now();
  const out = { asof: AL.asof, built: new Date().toISOString(), ms: 0, strategies: {} };
  for (const e of S.registry) {
    if (e.status !== 'ok' || !e.def) continue;
    const rec = { id: e.id, name: e.name, cat: e.cat, kind: e.def.kind };
    try {
      const v = S.validate(e);
      if (v && v.full && v.full.stats) {
        rec.verdict = v.verdict;
        rec.sharpe = +v.full.stats.sharpe.toFixed(2);
        rec.oos = v.oos ? +v.oos.sharpe.toFixed(2) : null;
        rec.psr = +(v.psr || 0).toFixed(3);
        rec.cagr = v.full.stats.cagr != null ? +v.full.stats.cagr.toFixed(4) : null;
        rec.maxDD = v.full.stats.maxDD != null ? +v.full.stats.maxDD.toFixed(4) : null;
        if (e.def.kind === 'ml' || e.def.kind === 'meta') {
          const ex = v.full.exposure, sym = e.def.sym || (S.byId[e.def.base] && S.byId[e.def.base].def.sym);
          const x = ex && ex.length ? ex[ex.length - 1] : null;
          if (sym && isFinite(x)) rec.positions = { [sym]: clamp(x, -1.5, 1.5) };
        }
      } else rec.verdict = 'ERROR';
    } catch (err) { rec.verdict = 'ERROR'; rec.err = String(err.message).slice(0, 120); }
    out.strategies[e.id] = rec;
  }
  out.ms = Date.now() - t0;
  return out;
}

function quality(rec) {
  if (!rec) return 0;
  const base = rec.verdict === 'VALIDATED' ? 1 : rec.verdict === 'MARGINAL' ? 0.35 : 0;
  if (!base) return 0;
  const oos = rec.oos != null ? rec.oos : rec.sharpe || 0;
  return base * clamp(0.5 + oos, 0.25, 2);
}

// the live library book: { weights: {sym: w}, strategies: [...] }, weights summed over strategies,
// each strategy running its own capital slice (so a flat strategy keeps its slice in cash)
function buildLibrary(daily, proxy) {
  const S = global.S;
  const strategies = [];
  let qsum = 0;
  const book = {};
  for (const e of S.registry) {
    if (e.status !== 'ok' || !e.def) continue;
    const rec = (daily && daily.strategies[e.id]) || { id: e.id, name: e.name, cat: e.cat, kind: e.def.kind, verdict: 'UNTESTED' };
    let pos = null;
    try { pos = (e.def.kind === 'ml' || e.def.kind === 'meta') ? (rec.positions || null) : currentPositions(e); }
    catch (err) { pos = null; }
    const q = quality(rec);
    const mapped = {};
    if (pos) for (const s in pos) { const m = mapSym(s, proxy); if (m) mapped[m] = (mapped[m] || 0) + pos[s]; }
    strategies.push({ id: e.id, name: e.name, cat: e.cat, kind: e.def.kind, verdict: rec.verdict, sharpe: rec.sharpe, oos: rec.oos, psr: rec.psr, q: +q.toFixed(3), positions: mapped });
    if (q > 0) { qsum += q; for (const s in mapped) book[s] = (book[s] || 0) + q * mapped[s]; }
  }
  const weights = {};
  if (qsum > 0) for (const s in book) { const w = book[s] / qsum; if (Math.abs(w) > 1e-4) weights[s] = w; }
  const count = v => strategies.filter(x => x.verdict === v).length;
  return { weights, strategies, stats: { total: strategies.length, validated: count('VALIDATED'), marginal: count('MARGINAL'), rejected: count('REJECTED'),
    voting: strategies.filter(x => x.q > 0).length, gross: Object.values(weights).reduce((a, b) => a + Math.abs(b), 0) } };
}

module.exports = { buildDaily, buildLibrary, currentPositions, quality };
