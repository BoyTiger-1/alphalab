#!/usr/bin/env node
'use strict';
// AlphaLab Ultimate Trader: the orchestrator.
//
//   node trader/main.js            trade both paper accounts (waits for the open, trades all session)
//   node trader/main.js --dry      everything live, but orders are only logged, never sent
//   node trader/main.js --sim      rehearse at any hour on a local simulated broker with live prices
//   node trader/main.js --once     one brain pass on live prices, print each account's plan, exit
//   options: --account=A (only one account), --no-dashboard
//
// Loops:
//   session (30s)   Alpaca's clock: pre-open data refresh + strategy validation, open, close, holidays
//   brain   (2 min) every engine and every strategy on live prices, in a worker thread
//   fast    (1s)    live prices -> risk -> timing -> orders, for each account
// Nothing here ever flattens your book on exit: positions stay on Alpaca between runs.

const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');
require('./env').loadEnv();
const cfg = require('./config');
const T = require('./lib/time');
const Alpaca = require('./lib/alpaca');
const { MarketFeed } = require('./lib/market');
const { Journal } = require('./lib/journal');
const { SimBroker } = require('./lib/simbroker');
const { AccountTrader } = require('./lib/account');
const { runTask } = require('./brain');
const dashboard = require('./dashboard/server');

const args = process.argv.slice(2);
const flag = f => args.includes(f);
const opt = k => { const a = args.find(x => x.startsWith(`--${k}=`)); return a ? a.split('=')[1] : null; };
const SIM = flag('--sim'), DRY = flag('--dry'), ONCE = flag('--once');
// --cloud: running on a GitHub Actions runner (no dashboard, no caffeinate, hand off before the job limit)
const CLOUD = flag('--cloud') || process.env.GITHUB_ACTIONS === 'true';
const MAX_MIN = +(opt('max-minutes') || 0);
const CHAIN_HOURS = 20;   // keep the cloud chain alive whenever the next open is at most this far away
const ONLY = opt('account');
const MODE = SIM ? 'sim' : DRY ? 'dry' : 'live-paper';
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

// simulation keeps its own journal and state so practice runs never mix with the paper accounts' record
const RT = SIM ? path.join(cfg.RUNTIME, 'sim') : cfg.RUNTIME;
const journal = new Journal(RT);
const log = (lvl, msg, extra) => journal.event(lvl, msg, extra);

// ------------------------------------------------------------------ setup
const accounts = cfg.ACCOUNTS.filter(a => !ONLY || a.id === ONLY).map(a => ({
  ...a,
  keyId: process.env['ALPACA_KEY_ID' + a.keySuffix],
  secret: process.env['ALPACA_SECRET_KEY' + a.keySuffix],
  start: +(process.env['ALPACA_START' + (a.keySuffix || '_1')] || a.start),
})).filter(a => { if (!a.keyId || !a.secret) { log('warn', `${a.label}: no API keys in .env, skipped`); return false; } return true; });
if (!accounts.length) { console.error('No accounts with keys. Put ALPACA_KEY_ID / ALPACA_SECRET_KEY in .env'); process.exit(1); }

const clients = accounts.map(a => new Alpaca({ keyId: a.keyId, secret: a.secret, paperUrl: cfg.PAPER_URL, dataUrl: cfg.DATA_URL, feed: cfg.DATA_FEED, label: a.label }));
const feed = new MarketFeed({ clients, cfg, log });

let assets = new Map();
const traders = accounts.map((a, i) => new AccountTrader({
  acct: a, cfg, feed, journal, dry: DRY, sim: SIM, assets,
  broker: SIM ? new SimBroker({ id: a.id, start: a.start, feed, runtime: RT }) : clients[i],
}));

const G = {
  mode: MODE, started: new Date().toISOString(), open: false, clock: null, brain: null, brainErr: null, brainBusy: false,
  lastBrainAt: 0, brainRuns: 0, daily: journal.readJson('library_daily.json', null), dailyBusy: false,
  pulledFor: null, sessionDay: null, caffeinate: null, ticks: 0, tickMs: 0, stopping: false, dailyHead: null,
};

// ------------------------------------------------------------------ helpers
function git(argsList) {
  return new Promise(res => execFile('git', ['-C', cfg.ROOT, ...argsList], { timeout: 120000 }, (err, out, errOut) => res({ ok: !err, out: String(out || '').trim(), err: String(errOut || (err && err.message) || '').trim() })));
}
async function loadAssets() {
  const cache = journal.readJson('assets.json', null);
  if (cache && cache.date === T.etDate()) { for (const [s, v] of Object.entries(cache.map)) assets.set(s, { tradable: !!v[0], fractionable: !!v[1], shortable: !!v[2], etb: !!v[3] }); return; }
  try {
    const list = await clients[0].allAssets();
    const map = {};
    for (const a of list || []) {
      if (a.class !== 'us_equity') continue;
      const sym = a.symbol.replace(/\./g, '-');
      map[sym] = [a.tradable ? 1 : 0, a.fractionable ? 1 : 0, a.shortable ? 1 : 0, a.easy_to_borrow ? 1 : 0];
      assets.set(sym, { tradable: !!a.tradable, fractionable: !!a.fractionable, shortable: !!a.shortable, etb: !!a.easy_to_borrow });
    }
    journal.writeJson('assets.json', { date: T.etDate(), map });
    log('info', `asset list loaded: ${Object.keys(map).length} tradable US equities`);
  } catch (e) { log('warn', 'asset list fetch failed, will look names up one by one: ' + e.message); }
}

function sleeveMults(acctMem) {
  const L = cfg.LEARN, out = {};
  const days = (acctMem.sleeveDays || []).slice(-60);
  for (const k of ['core', 'swing', 'library', 'short', 'intraday']) {
    const r = days.map(d => d.r && d.r[k]).filter(x => x != null && isFinite(x));
    if (r.length < L.minDays) { out[k] = 1; continue; }
    const m = r.reduce((a, b) => a + b, 0) / r.length;
    const sd = Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1)) || 1e-9;
    const sharpe = m / sd * Math.sqrt(252);
    out[k] = +clamp(1 + 0.3 * Math.tanh(sharpe / 2), L.sleeveMin, L.sleeveMax).toFixed(3);
  }
  return out;
}

// ------------------------------------------------------------------ daily validation of every strategy
async function ensureDaily(force) {
  if (G.dailyBusy) return;
  const head = await git(['rev-parse', 'HEAD']);
  const h = head.ok ? head.out : 'unknown';
  if (!force && G.daily && G.daily.head === h) return;
  G.dailyBusy = true;
  log('info', 'validating all strategies on the latest data (walk-forward, cost stress, parameter perturbation)...');
  try {
    const d = await runTask({ task: 'daily', root: cfg.ROOT }, 600000);
    d.head = h;
    G.daily = d;
    journal.writeJson('library_daily.json', d);
    const c = Object.values(d.strategies).reduce((m, x) => (m[x.verdict] = (m[x.verdict] || 0) + 1, m), {});
    log('info', `strategy validation done in ${(d.ms / 1000).toFixed(0)}s: ${JSON.stringify(c)}`);
  } catch (e) { log('error', 'strategy validation failed: ' + e.message); }
  G.dailyBusy = false;
}

// ------------------------------------------------------------------ brain
function liveMap() {
  const live = {};
  for (const [sym, x] of feed.s) if (x.price > 0) live[sym] = { price: x.price, prevClose: x.prevClose, prevDate: x.prevDate };
  return live;
}
async function runBrain(reason) {
  if (G.brainBusy) return;
  G.brainBusy = true;
  const t0 = Date.now();
  try {
    const accs = traders.map(tr => {
      // Alpaca allows short selling only at $2,000+ equity: keep a buffer so the short book does not
      // flicker on and off around the line (existing shorts may stay while equity is above $2,000)
      const nav = tr.navLive() || tr.acct.start, minEq = cfg.RISK.minShortEquity;
      const holdsShorts = Object.values(tr.pos).some(p => p.qty < 0);
      const canShort = nav >= minEq * 1.03 || (holdsShorts && nav >= minEq);
      const sleeves = canShort ? tr.acct.sleeves : { ...tr.acct.sleeves, short: 0 };
      return {
      id: tr.id, coreProfile: tr.acct.coreProfile, sleeves, nShorts: tr.acct.nShorts, canShort,
      maxGross: tr.cashOnly() ? Math.min(1, tr.acct.maxGross) : tr.acct.maxGross, maxNet: tr.acct.maxNet, minNet: tr.acct.minNet, maxName: tr.acct.maxName, maxFund: tr.acct.maxFund,
      maxVol: tr.acct.maxVol, intraday: tr.acct.intraday, crypto: tr.acct.crypto, minLineUsd: tr.acct.minLineUsd,
      nav, sleeveMult: tr.acct.sleeveMult || {},
    }; });
    const today = T.etDate();
    const e = T.et();
    const weekday = ![0, 6].includes(new Date(today + 'T12:00:00Z').getUTCDay());
    const recordVotes = (G.open || (SIM && weekday)) && e.mins >= T.toMins('15:30') && !journal.hasVotes(today);
    const held = [...new Set(traders.flatMap(tr => Object.keys(tr.pos)))];
    const b = await runTask({ task: 'brain', root: cfg.ROOT, runtime: RT, cfg, live: liveMap(), today, accounts: accs, daily: G.daily, recordVotes, held });
    if (b.votes) { journal.saveVotes(today, b.votes); log('info', `saved today's engine votes on ${Object.keys(b.votes).length} names for the scoreboard`); delete b.votes; }
    G.brain = b; G.brainErr = null; G.lastBrainAt = Date.now(); G.brainRuns++;
    // every symbol the books want, everything held and the day-trading universe get live prices
    const want = new Set(cfg.INTRADAY_UNIVERSE);
    for (const id in b.accounts) Object.keys(b.accounts[id].target).forEach(s => want.add(s));
    held.forEach(s => want.add(s));
    feed.setSymbols([...want]);
    if (G.open) feed.warmup([...want]).catch(() => {});
    // remember the first brain of each day's sleeve weights for the end-of-day book scoring
    const st = journal.state;
    if (!st.sleeveOpen || st.sleeveOpen.date !== today) {
      st.sleeveOpen = { date: today, accounts: Object.fromEntries(Object.entries(b.accounts).map(([id, a]) => [id, { contrib: a.contrib, sleeves: a.sleeves }])) };
      journal.saveState();
    }
    journal.brain({ reason, ms: b.ms, timing: b.timing, regime: b.regime.label, injected: b.injected, library: b.books.library.stats,
      accounts: Object.fromEntries(Object.entries(b.accounts).map(([id, a]) => [id, { lines: Object.keys(a.target).length, long: a.long, short: a.short, gross: a.gross, net: a.net, vol: a.vol, notes: a.notes }])) });
    log('info', `brain #${G.brainRuns} (${reason}) ${(b.ms / 1000).toFixed(1)}s: regime ${b.regime.label}, ${b.books.library.stats.voting}/${b.books.library.stats.total} strategies voting, ` +
      Object.entries(b.accounts).map(([id, a]) => `${id}: ${Object.keys(a.target).length} lines L${(a.long * 100).toFixed(0)}%/S${(a.short * 100).toFixed(0)}%`).join(', '));
  } catch (e) {
    G.brainErr = e.message;
    log('error', 'brain pass failed: ' + e.message.split('\n')[0]);
  }
  G.brainBusy = false;
  return Date.now() - t0;
}

// ------------------------------------------------------------------ fast loop
async function fastLoop() {
  while (!G.stopping) {
    const t0 = Date.now();
    if (G.open || SIM) {
      try {
        await feed.poll(t0);
        await Promise.all(traders.map(tr => tr.tick(t0, { open: G.open || SIM, brain: G.brain, early: SIM || !G.open || !G.clock ? 0 : T.earlyBy(G.clock.next_close) }).catch(e => log('error', `[${tr.id}] tick error: ${e.message}`))));
        if (t0 - G.lastBrainAt >= cfg.BRAIN_EVERY_MS && !G.brainBusy) runBrain('scheduled');
      } catch (e) { log('error', 'fast loop error: ' + e.message); }
      G.ticks++; G.tickMs = Date.now() - t0;
    }
    const wait = Math.max(50, cfg.FAST_MS - (Date.now() - t0));
    await new Promise(r => setTimeout(r, G.open || SIM ? wait : 5000));
  }
}

// ------------------------------------------------------------------ session management
async function endOfDay(date) {
  log('info', `market closed for ${date}: writing the day's summary and scoring each book`);
  const st = journal.state;
  for (const tr of traders) {
    const mem = journal.acct(tr.id);
    const snap = tr.snapshot();
    const summary = { date, equity: snap.equity, lastEquity: snap.lastEquity, dayPnl: snap.dayPnl, sinceStart: snap.sinceStart,
      trades: (journal.trades[tr.id] || []).filter(t => t.ts.startsWith(date) || T.etDate(new Date(t.ts)) === date).length, intradayPnl: tr.intraday.pnl };
    if (!mem.days.find(d => d.date === date)) mem.days.push(summary);
    mem.days = mem.days.slice(-400);
    // virtual return of each book today, from the morning's weights and today's price moves
    const open = st.sleeveOpen && st.sleeveOpen.date === date ? st.sleeveOpen.accounts[tr.id] : null;
    if (open && !mem.sleeveDays.find(d => d.date === date)) {
      const r = {}, size = {};
      for (const sym in open.contrib) {
        const ch = feed.dayChange(sym);
        if (ch == null) continue;
        for (const k in open.contrib[sym]) { r[k] = (r[k] || 0) + open.contrib[sym][k] * ch; }
      }
      for (const k in open.sleeves) size[k] = Math.abs(open.sleeves[k]) || 1;
      const out = {};
      for (const k in r) out[k] = +(r[k] / (size[k] || 1)).toFixed(6);
      if (tr.acct.intraday && open.sleeves.intraday) out.intraday = +(tr.intraday.pnl / (open.sleeves.intraday * (snap.equity || 1))).toFixed(6);
      mem.sleeveDays.push({ date, r: out });
      mem.sleeveDays = mem.sleeveDays.slice(-250);
    }
    tr.acct.sleeveMult = sleeveMults(mem);
    log('info', `[${tr.id}] day ${(summary.dayPnl * 100).toFixed(2)}% | equity $${summary.equity.toFixed(2)} | since start ${summary.sinceStart >= 0 ? '+' : ''}$${summary.sinceStart.toFixed(2)} | ${summary.trades} orders`);
  }
  journal.saveState();
  if (G.caffeinate) { try { G.caffeinate.kill(); } catch (e) { } G.caffeinate = null; }
}

async function sessionLoop() {
  while (!G.stopping) {
    try {
      if (SIM) { G.open = true; G.clock = { is_open: true }; }
      else {
        const c = await clients[0].clock();
        G.clock = c;
        const wasOpen = G.open;
        G.open = !!c.is_open;
        const now = Date.parse(c.timestamp);
        const toOpen = (Date.parse(c.next_open) - now) / 60000;
        if (G.open && !wasOpen) {
          G.sessionDay = T.etDate();
          log('info', `market OPEN, trading ${traders.length} account(s) in ${MODE} mode until ${c.next_close}`);
          const secs = Math.max(60, Math.round((Date.parse(c.next_close) - now) / 1000) + 600);
          if (!CLOUD && process.platform === 'darwin') { try { G.caffeinate = spawn('caffeinate', ['-i', '-t', String(secs)], { stdio: 'ignore' }); G.caffeinate.on('error', () => {}); } catch (e) { } }
          await loadAssets();
          await ensureDaily(false);
          for (const tr of traders) tr.loadTodaySides().catch(() => {});
          runBrain('market open');
        }
        if (!G.open && wasOpen && G.sessionDay) await endOfDay(G.sessionDay);
        // before the bell: pull the fresh daily data and re-validate the strategy library
        if (!G.open && toOpen > 0 && toOpen <= cfg.PULL_DATA_BEFORE_OPEN_MIN && G.pulledFor !== c.next_open) {
          G.pulledFor = c.next_open;
          const br = await git(['rev-parse', '--abbrev-ref', 'HEAD']);
          const r = await git(['pull', '--ff-only', '--quiet', 'origin', br.ok && br.out && br.out !== 'HEAD' ? br.out : 'main']);
          log(r.ok ? 'info' : 'warn', r.ok ? 'pulled the latest market data from GitHub' : 'git pull failed (trading on the data already here): ' + r.err.split('\n')[0]);
          await loadAssets();
          await ensureDaily(false);
          runBrain('pre-open warmup');
        }
      }
    } catch (e) { log('warn', 'clock check failed: ' + e.message); }
    await new Promise(r => setTimeout(r, G.open ? 30000 : 30000));
  }
}

function state() {
  const b = G.brain;
  return {
    now: new Date().toISOString(), et: T.et(), mode: MODE, started: G.started,
    session: { open: G.open || SIM, clock: G.clock },
    feed: feed.health, ticks: G.ticks, tickMs: G.tickMs,
    brain: b ? { ts: b.ts, ms: b.ms, asof: b.asof, regime: b.regime, runs: G.brainRuns, busy: G.brainBusy, err: G.brainErr, library: b.books.library.stats,
      scoreboard: b.scoreboard, accounts: Object.fromEntries(Object.entries(b.accounts).map(([id, a]) => [id, { long: a.long, short: a.short, gross: a.gross, net: a.net, vol: a.vol, notes: a.notes, sleeves: a.sleeves, lines: Object.keys(a.target).length }])) }
      : { busy: G.brainBusy, err: G.brainErr, runs: G.brainRuns },
    daily: G.daily ? { asof: G.daily.asof, built: G.daily.built } : null, dailyBusy: G.dailyBusy,
    accounts: traders.map(tr => ({ ...tr.snapshot(), sleeveMult: tr.acct.sleeveMult || {}, days: journal.acct(tr.id).days.slice(-60) })),
    events: journal.recent.slice(-80).reverse(),
  };
}
function brainDetail() {
  const b = G.brain;
  if (!b) return null;
  return { ts: b.ts, regime: b.regime, books: b.books, intel: b.intel, accounts: b.accounts, scoreboard: b.scoreboard, timing: b.timing, injected: b.injected, boot: b.boot };
}

// ------------------------------------------------------------------ --once: plan and exit
async function once() {
  log('info', `one-shot plan (${MODE})`);
  await Promise.all(traders.map(tr => tr.init()));
  await ensureDaily(false);
  feed.setSymbols(cfg.INTRADAY_UNIVERSE);
  await runBrain('bootstrap');
  await feed.poll();
  await runBrain('with live prices');
  const b = G.brain;
  if (!b) process.exit(1);
  for (const tr of traders) {
    const a = b.accounts[tr.id], nav = tr.navLive();
    console.log(`\n=== ${tr.acct.label}: equity $${nav.toFixed(2)} | long ${(a.long * 100).toFixed(1)}% short ${(a.short * 100).toFixed(1)}% gross ${(a.gross * 100).toFixed(1)}% net ${(a.net * 100).toFixed(1)}% | est. vol ${a.vol != null ? (a.vol * 100).toFixed(1) + '%' : 'n/a'}`);
    if (a.notes.length) console.log('    ' + a.notes.join('; '));
    for (const [sym, w] of Object.entries(a.target).sort((x, y) => Math.abs(y[1]) - Math.abs(x[1]))) {
      const it = b.intel[sym] || {};
      const books = Object.entries(a.contrib[sym] || {}).map(([k, v]) => `${k} ${(v * 100).toFixed(1)}`).join(' ');
      console.log(`  ${sym.padEnd(8)} ${(w * 100).toFixed(2).padStart(6)}%  $${(w * nav).toFixed(2).padStart(10)}  ${String(it.call || '-').padEnd(4)} [${books}]  ${(it.why || []).slice(0, 2).join(' | ')}`);
    }
  }
  process.exit(0);
}

// ------------------------------------------------------------------ go
// cloud handoff: tell the workflow whether to start the next job (file .runtime/chain = yes / no)
function writeChain(yes, why) {
  try { fs.mkdirSync(cfg.RUNTIME, { recursive: true }); fs.writeFileSync(path.join(cfg.RUNTIME, 'chain'), yes ? 'yes' : 'no'); } catch (e) { }
  log('info', `cloud handoff: ${yes ? 'starting the next job' : 'not chaining'} (${why})`);
}
async function needChain() {
  try {
    const c = await clients[0].clock();
    if (c.is_open) return [true, 'market is open'];
    const h = (Date.parse(c.next_open) - Date.parse(c.timestamp)) / 3600e3;
    return [h <= CHAIN_HOURS, `next open in ${h.toFixed(1)}h`];
  } catch (e) { return [true, 'clock unavailable, chaining to be safe']; }
}
function writeSummary() {
  const f = process.env.GITHUB_STEP_SUMMARY;
  if (!f) return;
  try {
    const lines = [`## AlphaLab Ultimate Trader (${MODE})`, '', `Started ${G.started}, ended ${new Date().toISOString()}, ${G.ticks} ticks, ${G.brainRuns} brain passes.`, ''];
    for (const tr of traders) {
      const s = tr.snapshot();
      lines.push(`### ${s.label}: $${s.equity.toFixed(2)} (today ${(s.dayPnl * 100).toFixed(2)}%, since start ${s.sinceStart >= 0 ? '+' : ''}$${s.sinceStart.toFixed(2)})`);
      lines.push(`${s.positions.length} positions, long $${s.long.toFixed(0)} / short $${s.short.toFixed(0)}${s.halted ? ', HALTED (daily loss limit)' : ''}`, '');
      const tl = s.trades.slice(0, 40);
      if (tl.length) { lines.push('| time | order | symbol | $ | status | why |', '|---|---|---|---|---|---|'); for (const t of tl) lines.push(`| ${t.ts.slice(11, 19)} | ${t.kind} | ${t.sym} | ${t.usd} | ${t.status} | ${(t.why || []).slice(0, 2).join('; ').replace(/\|/g, '/')} |`); lines.push(''); }
    }
    fs.appendFileSync(f, lines.join('\n') + '\n');
  } catch (e) { }
}

async function main() {
  log('info', `AlphaLab Ultimate Trader starting in ${MODE} mode${CLOUD ? ' (cloud)' : ''} with ${traders.map(t => t.acct.label).join(' + ')}`);
  if (ONCE) return once();
  if (CLOUD && !SIM) {
    const [yes, why] = await needChain();
    if (!yes) { writeChain(false, why); log('info', 'market is far from open: this cloud job has nothing to do'); process.exit(0); }
  }
  if (MAX_MIN > 0) setTimeout(async () => {
    log('info', `reached the ${MAX_MIN}-minute job budget, handing off`);
    if (CLOUD) { const [yes, why] = await needChain(); writeChain(yes, why); }
    shutdown('handoff');
  }, MAX_MIN * 60000);
  for (const tr of traders) { try { await tr.init(); } catch (e) { log('error', `[${tr.id}] init failed: ${e.message}`); } }
  for (const tr of traders) tr.acct.sleeveMult = sleeveMults(journal.acct(tr.id));
  if (!flag('--no-dashboard') && !CLOUD) dashboard.start({ port: cfg.DASHBOARD_PORT, state, brainDetail, log });
  feed.setSymbols(cfg.INTRADAY_UNIVERSE);
  for (const tr of traders) feed.setSymbols(Object.keys(tr.pos));
  sessionLoop();
  if (SIM) { await loadAssets(); await ensureDaily(false); await feed.poll(); runBrain('sim start'); }
  else { ensureDaily(false).then(() => { if (!G.brain) { feed.poll().then(() => runBrain('startup')); } }); }
  fastLoop();
}

function shutdown(sig) {
  if (G.stopping) return;
  G.stopping = true;
  log('info', `${sig}: stopping. Positions stay on the broker; nothing is closed.`);
  try { journal.saveState(); } catch (e) { }
  writeSummary();
  if (G.caffeinate) { try { G.caffeinate.kill(); } catch (e) { } }
  setTimeout(() => process.exit(0), 300);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', e => log('error', 'unhandled: ' + (e && e.message ? e.message : e)));
process.on('uncaughtException', e => { log('error', 'uncaught: ' + (e && e.stack ? e.stack : e)); });

main().catch(e => { log('error', 'fatal: ' + (e.stack || e.message)); process.exit(1); });
