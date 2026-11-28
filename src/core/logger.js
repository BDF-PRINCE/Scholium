'use strict';

/* Small rotating file logger for the main process.
 *
 * The app still prints to the terminal through the original console methods;
 * this writes the same lines under <userData>/logs/scholium.log so a user
 * can attach a log after a crash or a failed import. Log volume is low (one
 * line per event), so synchronous appends keep rotation deterministic and the
 * logger never throws into the caller.
 */
const fs = require('fs');
const path = require('path');
const util = require('util');

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_FILES = 3;
const LEVELS = ['log', 'info', 'warn', 'error'];

let logPath = null;
let written = 0;
let maxBytes = MAX_BYTES;
let originals = null;

function rotateNow() {
  if (!logPath) return;
  try {
    for (let i = MAX_FILES - 1; i >= 1; i--) {
      const from = i === 1 ? logPath : logPath + '.' + (i - 1);
      const to = logPath + '.' + i;
      if (fs.existsSync(from)) fs.renameSync(from, to);
    }
  } catch (e) {
    /* rotation is best effort: a locked file must not stop logging */
  }
  written = 0;
}

function format(level, args) {
  const text = util.format(...args);
  return `[${new Date().toISOString()}] [${level}] ${text}\n`;
}

function write(level, args) {
  if (!logPath) return;
  try {
    const line = format(level, args);
    fs.appendFileSync(logPath, line);
    written += Buffer.byteLength(line);
    if (written >= maxBytes) rotateNow();
  } catch (e) {
    /* logging never breaks the app */
  }
}

/** Write one line explicitly. Exposed so tests and tools do not touch console. */
function log(level, ...args) {
  write(LEVELS.includes(level) ? level : 'log', args);
}

function captureConsole() {
  if (originals) return;
  originals = {};
  for (const level of LEVELS) {
    originals[level] = console[level].bind(console);
    console[level] = (...args) => {
      write(level, args);
      originals[level](...args);
    };
  }
}

/**
 * Start logging under `logDir`. Idempotent. Pass { captureConsole: false } to
 * leave console alone (tests and tools that want the log helpers only).
 */
function init(logDir, options = {}) {
  if (logPath) return logPath;
  if (typeof logDir !== 'string' || !logDir) return null;
  try {
    fs.mkdirSync(logDir, { recursive: true });
    logPath = path.join(logDir, 'scholium.log');
    maxBytes =
      Number.isFinite(options.maxBytes) && options.maxBytes > 0
        ? Math.floor(options.maxBytes)
        : MAX_BYTES;
    try {
      written = fs.statSync(logPath).size;
    } catch (e) {
      written = 0;
    }
    if (written >= maxBytes) rotateNow();
    if (options.captureConsole !== false) captureConsole();
  } catch (e) {
    logPath = null;
  }
  return logPath;
}

function getLogPath() {
  return logPath;
}

/** Restore the console methods; the file needs no flushing. */
function shutdown() {
  if (originals) {
    for (const level of LEVELS) console[level] = originals[level];
    originals = null;
  }
  return Promise.resolve();
}

module.exports = { init, getLogPath, log, shutdown };
