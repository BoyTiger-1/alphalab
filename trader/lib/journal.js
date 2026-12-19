'use strict';
// Everything the trader does is written down, in plain JSON lines under .runtime/:
//   .runtime/journal/YYYY-MM-DD/<account>-trades.jsonl   every order: what, why, result
//   .runtime/journal/YYYY-MM-DD/<account>-equity.jsonl   equity every 30 seconds
//   .runtime/journal/YYYY-MM-DD/brain.jsonl              each brain pass, summarized
//   .runtime/journal/YYYY-MM-DD/events.log               warnings, errors, lifecycle
//   .runtime/votes/YYYY-MM-DD.json                        the day's engine votes (for the scoreboard)
//   .runtime/state.json                                   memory that must survive a restart:
//        penalty box, profit trims, per-book daily returns (for learning), daily summaries
// Writes are append-only or atomic (write temp, rename), so a crash never corrupts state.

const fs = require('fs');
const path = require('path');
const T = require('./time');

class Journal {
  constructor(runtime) {
    this.root = runtime;
    fs.mkdirSync(runtime, { recursive: true });
    this.statePath = path.join(runtime, 'state.json');
    this.state = this._load();
    this.recent = [];           // last events for the dashboard
    this.trades = {};           // account -> recent trades for the dashboard
  }
  _load() {
    try { return JSON.parse(fs.readFileSync(this.statePath, 'utf8')); } catch (e) { return {}; }
  }
  saveState() {
    const tmp = this.statePath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 1));
    fs.renameSync(tmp, this.statePath);
  }
  acct(id) {
    const s = this.state.accounts = this.state.accounts || {};
    return (s[id] = s[id] || { penalty: {}, trims: {}, sleeveDays: [], days: [], entries: {} });
  }
  dayDir(date = T.etDate()) {
    const d = path.join(this.root, 'journal', date);
    fs.mkdirSync(d, { recursive: true });
    return d;
  }
  _append(file, obj) {
    try { fs.appendFileSync(path.join(this.dayDir(), file), JSON.stringify(obj) + '\n'); } catch (e) { }
  }
  event(level, msg, extra) {
    const line = { ts: new Date().toISOString(), level, msg, ...(extra || {}) };
    this.recent.push(line); if (this.recent.length > 300) this.recent.shift();
    try { fs.appendFileSync(path.join(this.dayDir(), 'events.log'), `${line.ts} [${level}] ${msg}${extra ? ' ' + JSON.stringify(extra) : ''}\n`); } catch (e) { }
    if (level !== 'debug') console.log(`${T.et().hhmm} [${level}] ${msg}`);
  }
  trade(acctId, rec) {
    const r = { ts: new Date().toISOString(), ...rec };
    this._append(`${acctId}-trades.jsonl`, r);
    const l = this.trades[acctId] = this.trades[acctId] || [];
    l.push(r); if (l.length > 200) l.shift();
  }
  equity(acctId, rec) { this._append(`${acctId}-equity.jsonl`, { ts: new Date().toISOString(), ...rec }); }
  brain(rec) { this._append('brain.jsonl', { ts: new Date().toISOString(), ...rec }); }
  saveVotes(date, votes) {
    const d = path.join(this.root, 'votes');
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, `${date}.json`), JSON.stringify({ date, ts: new Date().toISOString(), votes }));
  }
  hasVotes(date) { return fs.existsSync(path.join(this.root, 'votes', `${date}.json`)); }
  loadTodayTrades(acctId) {
    try {
      const f = path.join(this.dayDir(), `${acctId}-trades.jsonl`);
      if (!fs.existsSync(f)) return;
      this.trades[acctId] = fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).slice(-200).map(l => JSON.parse(l));
    } catch (e) { }
  }
  readJson(name, fallback = null) {
    try { return JSON.parse(fs.readFileSync(path.join(this.root, name), 'utf8')); } catch (e) { return fallback; }
  }
  writeJson(name, obj) {
    const p = path.join(this.root, name), tmp = p + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj));
    fs.renameSync(tmp, p);
  }
  equityToday(acctId) {
    try {
      const f = path.join(this.dayDir(), `${acctId}-equity.jsonl`);
      if (!fs.existsSync(f)) return [];
      return fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)).map(x => [x.ts, x.equity]);
    } catch (e) { return []; }
  }
}

module.exports = { Journal };
