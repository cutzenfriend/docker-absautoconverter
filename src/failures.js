'use strict';

const fs = require('fs');

/**
 * Tracks failed conversion/embed attempts per item.
 *
 * Each entry is `{ title, count, metadataKey }`. When the item's metadata in
 * Audiobookshelf changes (different metadataKey), the entry is reset so a
 * fixed book is retried automatically. Successful attempts clear the entry.
 *
 * With a persist path, state is loaded at startup and saved atomically
 * (temp file + rename) after every change.
 */
class FailureTracker {
  /**
   * @param {{ path: string | null, maxFailures: number, log: (msg: string) => void }} options
   */
  constructor({ path, maxFailures, log }) {
    this.path = path;
    this.maxFailures = maxFailures;
    this.log = log;
    /** @type {Map<string, { title: string | null, count: number, metadataKey: string | null }>} */
    this.entries = new Map();
  }

  /** Load persisted state. A corrupt file is moved aside instead of being silently overwritten. */
  load() {
    if (!this.path || !fs.existsSync(this.path)) return;
    try {
      const data = JSON.parse(fs.readFileSync(this.path, 'utf8'));
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('not a JSON object');
      for (const [itemId, value] of Object.entries(data)) {
        // Old upstream files stored a plain number instead of an object
        const entry = typeof value === 'number' ? { title: null, count: value } : value;
        if (!entry || typeof entry.count !== 'number') continue;
        this.entries.set(itemId, { title: entry.title || null, count: entry.count, metadataKey: entry.metadataKey || null });
      }
      this.log(`Loaded failure counts for ${this.entries.size} item(s) from ${this.path}`);
    } catch (error) {
      const aside = `${this.path}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(this.path, aside);
        this.log(`WARNING: failure file ${this.path} is unreadable (${error.message}); moved to ${aside} and starting fresh`);
      } catch (renameError) {
        this.log(`WARNING: failure file ${this.path} is unreadable (${error.message}) and could not be moved aside: ${renameError.message}`);
      }
    }
  }

  /** Persist atomically so a kill mid-write can't leave a truncated file. */
  save() {
    if (!this.path) return;
    const tmp = `${this.path}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.entries), null, 2), 'utf8');
      fs.renameSync(tmp, this.path);
    } catch (error) {
      this.log(`Warning: failed to save failure counts to ${this.path}: ${error.message}`);
    }
  }

  /**
   * Whether an item has reached the failure limit. Resets the entry first if
   * the item's metadata changed since the last failure; entries without a
   * stored key (old files) get the current key as their baseline.
   * @param {string} itemId
   * @param {string} metadataKey
   * @param {string} [title]
   * @returns {boolean}
   */
  isBlocked(itemId, metadataKey, title) {
    const entry = this.entries.get(itemId);
    if (!entry) return false;
    if (metadataKey) {
      if (!entry.metadataKey) {
        entry.metadataKey = metadataKey;
        this.save();
      } else if (entry.metadataKey !== metadataKey) {
        this.entries.delete(itemId);
        this.save();
        this.log(`Metadata changed for "${title || entry.title || itemId}", failure count reset`);
        return false;
      }
    }
    return entry.count >= this.maxFailures;
  }

  /**
   * Record one failed attempt.
   * @param {string} itemId
   * @param {string} title
   * @param {string | null} metadataKey
   * @param {string} [kind]
   */
  record(itemId, title, metadataKey, kind = 'Conversion') {
    const previous = this.entries.get(itemId);
    const count = (previous ? previous.count : 0) + 1;
    this.entries.set(itemId, { title, count, metadataKey: metadataKey || (previous && previous.metadataKey) || null });
    if (count >= this.maxFailures) {
      this.log(`WARNING: ${kind} failed for "${title}" (${count}/${this.maxFailures}) — item will be skipped until its metadata is edited in Audiobookshelf`);
    } else {
      this.log(`${kind} failed for "${title}" (${count}/${this.maxFailures})`);
    }
    this.save();
  }

  /** Forget an item's failures (after a success). */
  clear(itemId) {
    if (this.entries.delete(itemId)) this.save();
  }
}

module.exports = { FailureTracker };
