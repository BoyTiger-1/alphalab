'use strict';
// Engine scoreboard: the trader learns which engines actually predict prices, from its own record.
// Once a day it saves every engine's vote on a few hundred stocks. When those votes are a week old,
// it ranks each engine's votes against what the stocks really did (Spearman IC, one number per day),
// and turns the day-by-day ICs into a t-statistic. After enough days, an engine that keeps being
// right counts more and one that keeps being wrong counts less, within hard bounds. Before that,
// every engine keeps the website's own evidence-based weights.

const fs = require('fs');
const path = require('path');

const ENGINE_KEY = { 'Decision engine': 'dec', 'ML forecast': 'ml', 'Factor score': 'fac', 'Short-term signals': 'short',
  'Peer valuation': 'peer', 'Sentiment': 'sent', 'Seasonality': 'seas', 'Strategy library': 'lib' };
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

function valueAt(s, date) {
  if (!s || !s.dates || !s.dates.length) return null;
  let lo = 0, hi = s.dates.length - 1;
  if (s.dates[0] > date) return null;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (s.dates[m] <= date) lo = m; else hi = m - 1; }
  return s.values[lo] > 0 ? { v: s.values[lo], d: s.dates[lo] } : null;
}
const addDays = (d, n) => new Date(Date.parse(d + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);

function scoreEngines(runtime, L) {
  const AL = global.AL, Q = global.Q;
  const dir = path.join(runtime, 'votes');
  const res = { engines: {}, days: 0, note: '' };
  for (const k of Object.values(ENGINE_KEY)) res.engines[k] = { ics: [], ic: null, t: null, n: 0, mult: 1 };
  if (!fs.existsSync(dir)) { res.note = 'no votes recorded yet'; return res; }
  const horizon = Math.round((L.horizonDays || 5) * 7 / 5);
  for (const f of fs.readdirSync(dir).filter(x => /^\d{4}-\d{2}-\d{2}\.json$/.test(x)).sort()) {
    const date = f.slice(0, 10);
    const end = addDays(date, horizon);
    if (end > AL.asof) continue;   // not resolved yet
    let rec; try { rec = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (e) { continue; }
    const per = {};
    for (const sym in rec.votes) {
      const s = AL.getSeries(sym);
      const a = valueAt(s, date), b = valueAt(s, end);
      if (!a || !b || b.d <= a.d) continue;
      const fwd = b.v / a.v - 1;
      for (const eng in rec.votes[sym]) {
        const k = ENGINE_KEY[eng] || eng;
        (per[k] = per[k] || { v: [], r: [] });
        per[k].v.push(rec.votes[sym][eng]); per[k].r.push(fwd);
      }
    }
    let any = false;
    for (const k in per) {
      if (per[k].v.length < 15 || !res.engines[k]) continue;
      const ic = Q.spearman(per[k].v, per[k].r);
      if (isFinite(ic)) { res.engines[k].ics.push(ic); any = true; }
    }
    if (any) res.days++;
  }
  for (const k in res.engines) {
    const e = res.engines[k], n = e.ics.length;
    e.n = n;
    if (n >= 2) {
      const m = Q.mean(e.ics), sd = Q.std(e.ics);
      e.ic = +m.toFixed(4);
      e.t = sd > 0 ? +(m / sd * Math.sqrt(n)).toFixed(2) : 0;
    }
    e.mult = n >= L.minDays && e.t != null ? +clamp(1 + 0.25 * e.t, L.engineMin, L.engineMax).toFixed(3) : 1;
    delete e.ics;
  }
  res.note = res.days >= L.minDays ? `learning active on ${res.days} scored days` : `collecting evidence (${res.days}/${L.minDays} scored days)`;
  return res;
}

function applyEngineMults(score) {
  const W = global.UI.ENGINE_W;
  if (!W) return;
  for (const k in score.engines) {
    const m = score.engines[k].mult;
    if (m === 1) continue;
    for (const h of ['long', 'short']) if (W[h] && k in W[h]) W[h][k] *= m;
  }
}

module.exports = { scoreEngines, applyEngineMults, ENGINE_KEY };
