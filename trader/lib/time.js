'use strict';
// US Eastern clock helpers (DST-correct via Intl). Market open/close itself always comes from
// Alpaca's clock; these are only for intraday rules like "no entries before 09:35".

const fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour12: false,
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });

function et(d = new Date()) {
  const p = {};
  for (const x of fmt.formatToParts(d)) p[x.type] = x.value;
  const hh = p.hour === '24' ? '00' : p.hour;
  return { date: `${p.year}-${p.month}-${p.day}`, hhmm: `${hh}:${p.minute}`, mins: +hh * 60 + +p.minute, secs: +hh * 3600 + +p.minute * 60 + +p.second };
}
const toMins = hhmm => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };
const etDate = (d = new Date()) => et(d).date;
const before = (hhmm, d) => et(d).mins < toMins(hhmm);
const after = (hhmm, d) => et(d).mins >= toMins(hhmm);
// ISO timestamp of today's 09:30 ET (for warming up intraday bars)
function todayOpenIso(d = new Date()) {
  const { date } = et(d);
  for (const off of ['-05:00', '-04:00']) {
    const t = new Date(`${date}T09:30:00${off}`);
    if (et(t).hhmm === '09:30') return t.toISOString();
  }
  return new Date(`${date}T14:30:00Z`).toISOString();
}

// a moment whose Eastern time is 12:00 today (simulation mode trades as if it were midday)
function noonEt(d = new Date()) {
  const { date } = et(d);
  for (const off of ['-05:00', '-04:00']) { const t = new Date(`${date}T12:00:00${off}`); if (et(t).hhmm === '12:00') return t; }
  return new Date(`${date}T17:00:00Z`);
}

// how many minutes before 16:00 ET the session ends (180 on a 1 PM close, 0 on a normal day)
const earlyBy = nextClose => { const m = nextClose ? et(new Date(nextClose)).mins : NaN; return m > 570 && m < 960 ? 960 - m : 0; };
const shift = (hhmm, mins) => { const t = toMins(hhmm) - (mins || 0); return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`; };

module.exports = { earlyBy, shift, et, etDate, toMins, before, after, todayOpenIso, noonEt };
