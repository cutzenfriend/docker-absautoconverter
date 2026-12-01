'use strict';

const fs = require('fs');

/**
 * Shared JSON persistence for the state files in /data.
 *
 * Writes are atomic (temp file + rename) so a kill mid-write can't leave a
 * truncated file. An unreadable file is moved aside to `<path>.corrupt-<ts>`
 * instead of being silently overwritten, so nothing is lost without a trace.
 */

/**
 * Read a JSON object from disk.
 * @param {string | null} path file to read; null disables persistence
 * @param {(msg: string) => void} log
 * @param {string} label human-readable name used in log lines (e.g. "failure file")
 * @returns {object | null} the parsed object, or null if there is no file,
 *   persistence is disabled, or the file was unreadable (and moved aside)
 */
function loadJson(path, log, label) {
  if (!path || !fs.existsSync(path)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(path, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('not a JSON object');
    return data;
  } catch (error) {
    const aside = `${path}.corrupt-${Date.now()}`;
    try {
      fs.renameSync(path, aside);
      log(`WARNING: ${label} ${path} is unreadable (${error.message}); moved to ${aside} and starting fresh`);
    } catch (renameError) {
      log(`WARNING: ${label} ${path} is unreadable (${error.message}) and could not be moved aside: ${renameError.message}`);
    }
    return null;
  }
}

/**
 * Write a JSON object atomically. Errors are logged, never thrown: losing a
 * state write must not abort a conversion cycle.
 * @param {string | null} path file to write; null disables persistence
 * @param {object} data
 * @param {(msg: string) => void} log
 * @param {string} label human-readable name used in log lines (e.g. "failure counts")
 * @returns {boolean} true if the file was written
 */
function saveJsonAtomic(path, data, log, label) {
  if (!path) return false;
  const tmp = `${path}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, path);
    return true;
  } catch (error) {
    log(`Warning: failed to save ${label} to ${path}: ${error.message}`);
    return false;
  }
}

module.exports = { loadJson, saveJsonAtomic };
