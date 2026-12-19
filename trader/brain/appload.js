'use strict';
// Loads the ENTIRE AlphaLab website engine into this (worker) process: every data bundle, the quant
// core, factors, ML lab, the strategy library, the ML model zoo, the researcher, the explainers and
// every module file. The app was written for a browser, so the few browser globals it touches are
// stubbed. Run this inside a worker thread so every brain pass starts from a clean, uncached state.

const fs = require('fs');
const path = require('path');

const FILES = [
  'data/bundle.js', 'data/altdata.js', 'data/sp500.js', 'data/market.js', 'data/fundamentals.js',
  'data/newsfeed.js', 'data/mlcache.js', 'data/evidence.js',
  'app/core.js', 'app/quant.js', 'app/factors.js', 'app/ml.js', 'app/strategies.js', 'app/mlzoo.js',
  'app/registry.js', 'app/researcher.js', 'app/explain.js', 'app/fx.js',
  'app/modules_a.js', 'app/modules_b.js', 'app/modules_c.js', 'app/modules_d.js', 'app/modules_e.js',
  'app/modules_f.js', 'app/modules_g.js', 'app/modules_h.js', 'app/modules_i.js', 'app/modules_j.js',
];

function bootApp(root) {
  global.window = global;
  const mem = {};
  global.localStorage = {
    getItem: k => (k in mem ? mem[k] : null), setItem: (k, v) => { mem[k] = String(v); }, removeItem: k => { delete mem[k]; },
  };
  const el = () => ({ innerHTML: '', style: {}, content: { firstChild: null }, classList: { add() {}, remove() {}, toggle() {} },
    addEventListener() {}, appendChild() {}, querySelector: () => null, querySelectorAll: () => [], setAttribute() {} });
  global.document = { createElement: el, body: el(), hidden: true, getElementById: () => null, querySelector: () => null,
    querySelectorAll: () => [], addEventListener() {} };
  global.performance = global.performance || { now: () => Date.now() };
  global.UI = { def() {}, MODULES: {}, altSignals: null };
  const loaded = [], failed = [];
  for (const f of FILES) {
    const full = path.join(root, f);
    if (!fs.existsSync(full)) continue;
    try { new Function(fs.readFileSync(full, 'utf-8'))(); loaded.push(f); }
    catch (e) { failed.push(`${f}: ${e.message}`); }
  }
  global.AL.boot();
  return { loaded, failed, asof: global.AL.asof, modules: Object.keys(global.UI.MODULES || {}) };
}

module.exports = { bootApp, FILES };
