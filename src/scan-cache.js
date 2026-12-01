'use strict';

const crypto = require('crypto');
const { loadJson, saveJsonAtomic } = require('./persist');

/** Single-file books found to need nothing */
const SINGLE_FILE = 'singleFile';
/** Multi-file books skipped by DO_NOT_MERGE_M4B */
const SKIPPED_M4B = 'skippedM4b';
/**
 * Books this converter encoded → the kbps it requested. Guards against
 * re-encoding a book because Audiobookshelf reports a stale source bitrate.
 */
const ENCODED = 'encoded';
const NAMESPACES = [SINGLE_FILE, SKIPPED_M4B, ENCODED];
/**
 * Namespaces still valid after a settings change: each `encoded` entry carries
 * the kbps it was encoded at, and the guard compares that with the current target.
 */
const SETTINGS_INDEPENDENT = [ENCODED];

const FILE_VERSION = 1;

/**
 * Fingerprint of the settings that decide whether a book "needs nothing".
 * A cache written under different settings must not be trusted: e.g. after
 * lowering BITRATE_CAP, books cached as "within target" need re-checking.
 * @param {object} config result of loadConfig()
 * @returns {string} short hex digest
 */
function scanFingerprint(config) {
  const relevant = {
    bitrateSource: config.bitrateSource,
    bitrateKbps: config.bitrateKbps,
    bitrateCapKbps: config.bitrateCapKbps,
    codec: config.codec,
    convertSingleFiles: config.convertSingleFiles,
    convertNonM4b: config.convertNonM4b,
    embedMetadata: config.embedMetadata,
    doNotMergeM4b: config.doNotMergeM4b,
  };
  return crypto.createHash('sha256').update(JSON.stringify(relevant)).digest('hex').slice(0, 16);
}

/**
 * Remembers which books were checked and need nothing, keyed by item id and
 * the item's Audiobookshelf `updatedAt` at check time (`singleFile`,
 * `skippedM4b`), plus which books this converter has encoded (`encoded`,
 * item id → requested kbps). Any change to the book
 * in Audiobookshelf bumps `updatedAt`, so a stale entry never causes a skip.
 *
 * With a path, the cache survives restarts: it is loaded at startup and
 * written atomically by flush() (once per cycle, only when something changed).
 * Without a path it is in-memory only.
 *
 * File layout:
 *   { "version": 1, "fingerprint": "<hex>", "singleFile": { id: updatedAt },
 *     "skippedM4b": { id: updatedAt }, "encoded": { id: kbps } }
 */
class ScanCache {
  /**
   * @param {{ path: string | null, fingerprint: string, log: (msg: string) => void }} options
   */
  constructor({ path, fingerprint, log }) {
    this.path = path;
    this.fingerprint = fingerprint;
    this.log = log;
    /** @type {Record<string, Map<string, number | string>>} */
    this.maps = Object.fromEntries(NAMESPACES.map((ns) => [ns, new Map()]));
    this.dirty = false;
  }

  /**
   * Load persisted state. A file in an unknown format version is discarded;
   * one written under different settings keeps only the settings-independent
   * namespaces. Either way the file is replaced on the next flush.
   */
  load() {
    const data = loadJson(this.path, this.log, 'scan cache file');
    if (!data) return;
    if (data.version !== FILE_VERSION) {
      this.log(`Scan cache ${this.path} has unsupported version ${data.version}, starting fresh`);
      this.dirty = true;
      return;
    }
    let namespaces = NAMESPACES;
    if (data.fingerprint !== this.fingerprint) {
      this.log('Conversion settings changed since the scan cache was written, all books will be re-checked');
      this.dirty = true;
      namespaces = SETTINGS_INDEPENDENT;
    }
    for (const ns of namespaces) {
      const entries = data[ns];
      if (!entries || typeof entries !== 'object') continue;
      for (const [itemId, updatedAt] of Object.entries(entries)) {
        if (typeof updatedAt === 'number' || typeof updatedAt === 'string') this.maps[ns].set(itemId, updatedAt);
      }
    }
    const counts = NAMESPACES.map((ns) => `${this.maps[ns].size} ${ns}`).join(', ');
    this.log(`Loaded scan cache from ${this.path} (${counts})`);
  }

  /**
   * True if the item was checked at exactly this `updatedAt`.
   * @param {string} ns SINGLE_FILE or SKIPPED_M4B
   * @param {string} itemId
   * @param {number | string} updatedAt
   */
  isCurrent(ns, itemId, updatedAt) {
    return this.maps[ns].get(itemId) === updatedAt;
  }

  /**
   * @param {string} ns SINGLE_FILE, SKIPPED_M4B or ENCODED
   * @param {string} itemId
   * @returns {number | string | undefined}
   */
  get(ns, itemId) {
    return this.maps[ns].get(itemId);
  }

  /**
   * Remember that the item needed nothing at this `updatedAt` (SINGLE_FILE,
   * SKIPPED_M4B) or was encoded at this kbps (ENCODED).
   * @param {string} ns SINGLE_FILE, SKIPPED_M4B or ENCODED
   * @param {string} itemId
   * @param {number | string} updatedAt
   */
  set(ns, itemId, updatedAt) {
    if (this.maps[ns].get(itemId) === updatedAt) return;
    this.maps[ns].set(itemId, updatedAt);
    this.dirty = true;
  }

  /**
   * Forget an item so the next scan inspects it again.
   * @param {string} ns SINGLE_FILE, SKIPPED_M4B or ENCODED
   * @param {string} itemId
   */
  delete(ns, itemId) {
    if (this.maps[ns].delete(itemId)) this.dirty = true;
  }

  /** Write the cache if it changed since the last flush. Safe to call often. */
  flush() {
    if (!this.dirty || !this.path) return;
    const data = { version: FILE_VERSION, fingerprint: this.fingerprint };
    for (const ns of NAMESPACES) data[ns] = Object.fromEntries(this.maps[ns]);
    if (saveJsonAtomic(this.path, data, this.log, 'scan cache')) this.dirty = false;
  }
}

module.exports = { ScanCache, scanFingerprint, SINGLE_FILE, SKIPPED_M4B, ENCODED };
