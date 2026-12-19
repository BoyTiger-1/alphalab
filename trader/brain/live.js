'use strict';
// Splice live prices into the engine's DAILY series so every downstream calculation (regime, trend,
// momentum, volatility, conviction, strategy signals, sizing) runs on the market as it is right now.
//
// Done properly rather than overwriting yesterday's close: if the bundle is missing yesterday we add
// yesterday's real close first (from the snapshot's previous daily bar), then today's live price as a
// new, evolving bar. Weekly stock bundles are left alone (the cross-sectional stock factors are
// weekly by design). Every price must sit within +-40% of the last close or it is rejected.

function injectLive(live, today) {
  const AL = global.AL;
  let appended = 0, overwrote = 0, rejected = 0;
  for (const sym in live) {
    const q = live[sym];
    if (!q || !(q.price > 0)) continue;
    const s = AL.getSeries(sym);
    if (!s || !s.values || !s.values.length || s.weekly || s.cls === 'Macro') continue;
    const n = s.values.length;
    let lastDate = s.dates[n - 1], last = s.values[n - 1];
    if (!(last > 0)) continue;
    // fill a missing previous session from the snapshot's previous daily bar (stocks only)
    if (s.cls !== 'Crypto' && q.prevClose > 0 && q.prevDate && q.prevDate > lastDate && q.prevDate < today) {
      if (q.prevClose > last * 0.6 && q.prevClose < last * 1.4) {
        s.dates.push(q.prevDate); s.values.push(q.prevClose); lastDate = q.prevDate; last = q.prevClose;
      }
    }
    if (q.price < last * 0.6 || q.price > last * 1.4) { rejected++; continue; }
    if (lastDate < today) { s.dates.push(today); s.values.push(q.price); appended++; }
    else if (lastDate === today) { s.values[s.values.length - 1] = q.price; overwrote++; }
    AL._cache.delete('ret:' + sym);
    if (AL.live && AL.live.px) AL.live.px[sym] = q.price;
  }
  return { appended, overwrote, rejected };
}

module.exports = { injectLive };
