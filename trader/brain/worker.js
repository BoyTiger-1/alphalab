'use strict';
// Worker-thread entry: runs one brain task in a clean process-like sandbox and posts the result.
const { parentPort, workerData } = require('worker_threads');
const { runBrain, runDaily } = require('./compute');

try {
  const out = workerData.task === 'daily' ? runDaily(workerData) : runBrain(workerData);
  parentPort.postMessage({ ok: true, out });
} catch (e) {
  parentPort.postMessage({ ok: false, error: e && e.stack ? e.stack : String(e) });
}
