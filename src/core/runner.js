/* Worker pool for extraction and cover encoding.
 *
 * Guarantees (see un-needed/docs/METADATA.md): nothing CPU-heavy ever runs on the main loop;
 * every job gets a hard deadline (its worker is killed and replaced); queued
 * jobs can be cancelled in O(1); terminateSync() shuts the pool down.
 *
 * A job is settled exactly once. A worker handle is retired exactly once, and
 * every retirement path either replaces the worker or shuts the pool down, so
 * a queue item can never be posted to a dead worker.
 */
const { Worker } = require('worker_threads');
const path = require('path');
const os = require('os');

const WORKER_FILE = path.join(__dirname, 'runner-worker.js');
const DEFAULT_DEADLINE_MS = 20000;

function defaultPoolSize() {
  const cpus = (os.cpus() || [{ count: 1 }]).length || 1;
  return Math.max(1, Math.min(4, cpus - 1));
}

function cancelErr() {
  return Object.assign(new Error('cancelled'), { code: 'cancelled' });
}

function workerError(raw) {
  const message = raw && raw.message ? raw.message : String(raw);
  return Object.assign(new Error('exception: ' + message), {
    code: (raw && raw.code) || 'exception'
  });
}

function createRunner(options = {}) {
  const poolSize = options.workers || defaultPoolSize();
  const deadlineMsDefault = options.deadlineMs || DEFAULT_DEADLINE_MS;

  const idle = [];
  const queue = [];
  const handles = new Set();
  let shuttingDown = false;

  function removeIdle(handle) {
    const i = idle.indexOf(handle);
    if (i !== -1) idle.splice(i, 1);
  }

  function clearDeadline(job) {
    if (job && job.timer) {
      clearTimeout(job.timer);
      job.timer = null;
    }
  }

  function settle(job, result) {
    if (!job || job.settled) return;
    job.settled = true;
    clearDeadline(job);
    if (job.cancelled) job.reject(cancelErr());
    else if (result && result.err) job.reject(result.err);
    else job.resolve(result);
  }

  function retire(handle, jobResult) {
    if (handle.dead) return;
    handle.dead = true;
    handles.delete(handle);
    removeIdle(handle);
    const job = handle.current;
    handle.current = null;
    settle(job, jobResult);
    try {
      handle.worker.terminate();
    } catch (e) {
      /* already gone */
    }
  }

  function spawn() {
    const w = new Worker(WORKER_FILE);
    try {
      w.unref?.();
    } catch (e) {
      /* older Node */
    }
    const handle = { worker: w, current: null, dead: false, replaced: false };
    handles.add(handle);
    idle.push(handle);

    w.on('message', (msg) => {
      if (handle.dead || shuttingDown) return;
      const job = handle.current;
      if (!job) return;
      handle.current = null;
      settle(job, msg.ok ? msg.result : { err: workerError(msg.error) });
      if (!handle.dead && !shuttingDown) {
        idle.push(handle);
        drain();
      }
    });

    w.on('error', (err) => {
      if (handle.dead) return;
      retire(handle, {
        err: Object.assign(new Error('exception: ' + ((err && err.message) || err)), {
          code: 'exception'
        })
      });
      if (!shuttingDown) {
        spawn();
        drain();
      }
    });

    w.on('exit', () => {
      if (handle.dead) return;
      retire(handle, { err: Object.assign(new Error('terminated'), { code: 'terminated' }) });
      if (!shuttingDown) {
        spawn();
        drain();
      }
    });

    return handle;
  }

  function runJobOnW(job, handle) {
    handle.current = job;
    const ms = job.payload.deadlineMs || deadlineMsDefault;
    job.timer = setTimeout(() => {
      if (handle.dead) return;
      handle.replaced = true;
      retire(handle, { err: Object.assign(new Error('terminated'), { code: 'terminated' }) });
      if (!shuttingDown) {
        spawn();
        drain();
      }
    }, ms);
    if (job.timer.unref) job.timer.unref();
    try {
      handle.worker.postMessage(job.payload);
    } catch (e) {
      retire(handle, { err: Object.assign(new Error('terminated'), { code: 'terminated' }) });
      if (!shuttingDown) {
        spawn();
        drain();
      }
    }
  }

  function drain() {
    if (shuttingDown) return;
    while (queue.length && idle.length) {
      const job = queue.shift();
      if (job.settled) continue;
      const handle = idle.pop();
      runJobOnW(job, handle);
    }
  }

  function ensureCapacity() {
    while (handles.size < poolSize) {
      spawn();
    }
  }

  function run(payload) {
    if (shuttingDown) return Promise.reject(cancelErr());
    const job = {
      payload,
      resolve: null,
      reject: null,
      timer: null,
      cancelled: false,
      settled: false
    };
    const promise = new Promise((resolve, reject) => {
      job.resolve = resolve;
      job.reject = reject;
    });
    ensureCapacity();
    if (idle.length) {
      const handle = idle.pop();
      runJobOnW(job, handle);
    } else {
      queue.push(job);
    }
    return promise;
  }

  function cancel() {
    const jobs = queue.splice(0, queue.length);
    for (const job of jobs) {
      job.cancelled = true;
      settle(job, null);
    }
  }

  function terminateSync() {
    shuttingDown = true;
    cancel();
    for (const handle of Array.from(handles)) {
      const job = handle.current;
      handle.current = null;
      if (job) settle(job, { err: cancelErr() });
      handle.dead = true;
      try {
        handle.worker.terminate();
      } catch (e) {
        /* ignore */
      }
      try {
        handle.worker.unref();
      } catch (e) {
        /* ignore */
      }
    }
    handles.clear();
    idle.length = 0;
  }

  return { size: () => poolSize, run, cancel, terminateSync };
}

module.exports = { createRunner, defaultPoolSize, WORKER_FILE };
