'use strict';
// Local live dashboard: http://127.0.0.1:8787  (bound to localhost only, never exposed to the network)
//   /              the page
//   /api/state     everything light (accounts, positions, trades, events), JSON
//   /api/stream    the same, pushed every second (server-sent events)
//   /api/brain     the full brain pass: every book, all 123 strategies, per-name reasons, scoreboard
const http = require('http');
const fs = require('fs');
const path = require('path');

function start({ port, state, brainDetail, log }) {
  const page = path.join(__dirname, 'index.html');
  const clients = new Set();
  const server = http.createServer((req, res) => {
    const url = (req.url || '/').split('?')[0];
    try {
      if (url === '/' || url === '/index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(fs.readFileSync(page));
      }
      if (url === '/api/state') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(state())); }
      if (url === '/api/brain') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(brainDetail())); }
      if (url === '/api/stream') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        res.write('retry: 2000\n\n');
        clients.add(res);
        req.on('close', () => clients.delete(res));
        return;
      }
      res.writeHead(404); res.end('not found');
    } catch (e) { res.writeHead(500); res.end(String(e.message)); }
  });
  setInterval(() => {
    if (!clients.size) return;
    let data;
    try { data = JSON.stringify(state()); } catch (e) { return; }
    for (const c of clients) { try { c.write(`data: ${data}\n\n`); } catch (e) { clients.delete(c); } }
  }, 1000);
  let warned = false;
  server.on('error', e => {
    if (e.code === 'EADDRINUSE') {
      if (!warned) { warned = true; log('warn', `dashboard port ${port} is busy (another copy running?), retrying every 10s`); }
      setTimeout(() => server.listen(port, '127.0.0.1'), 10000);
    } else log('error', `dashboard error: ${e.message}`);
  });
  server.on('listening', () => log('info', `dashboard: http://127.0.0.1:${port}`));
  server.listen(port, '127.0.0.1');
  return server;
}

module.exports = { start };
