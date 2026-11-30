'use strict';

/* Factory reset: erase every user-owned artifact and leave a first-launch
 * database behind. Filesystem failures are collected and reported instead of
 * being swallowed, so the UI can tell the user exactly what survived.
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const MANAGED_DIRS = ['books', 'covers', 'backgrounds', 'imports-tmp'];

async function removePath(target, failures) {
  try {
    await fsp.rm(target, { recursive: true, force: true });
  } catch (e) {
    failures.push({ path: target, error: (e && e.message) || String(e) });
  }
}

/**
 * @param {object} options
 * @param {string} options.dataDir Runtime data directory (userData).
 * @param {object} options.db Database module.
 * @returns {Promise<{success: boolean, failures: Array<{path: string, error: string}>}>}
 */
async function factoryReset({ dataDir, db }) {
  const failures = [];
  const dbPath = db.getDbFilePath();

  try {
    db.flushDb();
  } catch (e) {
    failures.push({ path: dbPath, error: (e && e.message) || String(e) });
  }

  // Start from an empty migrated database first, so a later file failure can
  // never leave the old rows visible after the reload.
  try {
    db.factoryReset();
  } catch (e) {
    failures.push({ path: dbPath, error: (e && e.message) || String(e) });
  }

  for (const dir of MANAGED_DIRS) {
    await removePath(path.join(dataDir, dir), failures);
  }

  // Sidecars from the old database and interrupted writes.
  await removePath(dbPath + '.tmp', failures);
  let names = [];
  try {
    names = await fsp.readdir(dataDir);
  } catch (e) {
    failures.push({ path: dataDir, error: (e && e.message) || String(e) });
  }
  for (const name of names) {
    if (name.endsWith('.bak') || name.startsWith('scholium.db.tmp')) {
      await removePath(path.join(dataDir, name), failures);
    }
  }

  // Logs name books and file paths. The rotated copies are removed and the
  // live log is emptied rather than deleted, since the logger keeps writing it.
  const logsDir = path.join(dataDir, 'logs');
  let logNames = [];
  try {
    logNames = await fsp.readdir(logsDir);
  } catch (e) {
    /* no logs yet */
  }
  for (const name of logNames) {
    const full = path.join(logsDir, name);
    if (name === 'scholium.log') {
      try {
        await fsp.truncate(full, 0);
      } catch (e) {
        failures.push({ path: full, error: (e && e.message) || String(e) });
      }
    } else if (name.startsWith('scholium.log.')) {
      await removePath(full, failures);
    }
  }

  return { success: failures.length === 0, failures };
}

module.exports = {
  factoryReset,
  MANAGED_DIRS
};
