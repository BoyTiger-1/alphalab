'use strict';
// Runs a brain task in a worker thread with a timeout, so the per-second trading loop never blocks
// and every pass starts from fresh engine state.
const path = require('path');
const { Worker } = require('worker_threads');

function runTask(data, timeoutMs = 180000) {
  return new Promise((resolve, reject) => {
    const w = new Worker(path.join(__dirname, 'worker.js'), { workerData: data, resourceLimits: { maxOldGenerationSizeMb: 4096 } });
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; w.terminate(); reject(new Error(`brain ${data.task} timed out after ${timeoutMs / 1000}s`)); } }, timeoutMs);
    w.once('message', m => { if (done) return; done = true; clearTimeout(timer); w.terminate(); m.ok ? resolve(m.out) : reject(new Error(m.error)); });
    w.once('error', e => { if (done) return; done = true; clearTimeout(timer); reject(e); });
    w.once('exit', code => { if (done) return; done = true; clearTimeout(timer); reject(new Error('brain worker exited with code ' + code)); });
  });
}

module.exports = { runTask };
