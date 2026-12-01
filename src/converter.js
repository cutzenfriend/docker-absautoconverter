'use strict';

const fs = require('fs');
const { PAGE_SIZE } = require('./abs-client');
const { describeError, isClientError } = require('./log');
const media = require('./media');
const { ScanCache, SINGLE_FILE, SKIPPED_M4B, ENCODED } = require('./scan-cache');

/** Give up on determining an outcome after this many failed checks */
const MAX_OUTCOME_CHECKS = 3;

/**
 * Runs conversion cycles against Audiobookshelf.
 *
 * One cycle:
 *  1. read active tasks (skip the cycle if that fails)
 *  2. resolve outcomes of encodes/embeds started in earlier cycles
 *  3. start multi-file merges for free slots
 *  4. optionally scan single-file books (re-encode / convert / embed)
 *
 * Pending outcomes are in memory; failure counts live in the injected
 * FailureTracker and scan results in the injected ScanCache (both optionally
 * persisted). The scan cache is flushed once at the end of every cycle.
 */
class Converter {
  /**
   * @param {{ config: object, client: import('./abs-client').AbsClient, failures: import('./failures').FailureTracker, scanCache?: ScanCache, log: (msg: string) => void }} deps
   *   scanCache defaults to an in-memory cache
   */
  constructor({ config, client, failures, scanCache, log }) {
    this.config = config;
    this.client = client;
    this.failures = failures;
    this.log = log;
    /** Encodes/embeds we started whose outcome is not known yet */
    this.pending = new Map();
    /**
     * Items found to need nothing (single-file) or skipped by DO_NOT_MERGE_M4B
     * → updatedAt at that time; items this converter encoded → requested kbps
     */
    this.scanCache = scanCache || new ScanCache({ path: null, fingerprint: '', log });
  }

  /** Run one full cycle, then persist scan results. Never throws for expected API errors. */
  async runCycle() {
    try {
      await this.runCycleSteps();
    } finally {
      this.scanCache.flush();
    }
  }

  async runCycleSteps() {
    let tasks;
    try {
      tasks = await this.client.getTasks();
    } catch (error) {
      this.log(`Could not read the Audiobookshelf task list (${describeError(error)}), skipping this cycle`);
      return;
    }

    await this.processPending(tasks);

    let slots = this.config.maxParallelConversions - tasks.activeCount;
    this.log(`Active conversions: ${tasks.activeCount}, available slots: ${Math.max(slots, 0)}`);

    let started = 0;
    if (slots > 0) {
      const multi = await this.processMultiFile(slots, tasks);
      slots -= multi;
      started += multi;
    }

    let embedsStarted = 0;
    const wantsSingleConversions = (this.config.convertSingleFiles || this.config.convertNonM4b) && slots > 0;
    if (wantsSingleConversions || this.config.embedMetadata) {
      const result = await this.processSingleFile(slots, tasks);
      started += result.started;
      embedsStarted = result.embedsStarted;
    }

    const embedText = this.config.embedMetadata ? `, ${embedsStarted} metadata embed(s)` : '';
    this.log(`Conversion cycle complete: ${started} conversion(s)${embedText} started`);
  }

  /** True if the item has a running/queued task or an unresolved outcome. */
  isBusy(itemId, tasks) {
    return tasks.activeItemIds.has(itemId) || tasks.embedBusyItemIds.has(itemId) || this.pending.has(itemId);
  }

  // ---------------------------------------------------------------- outcomes

  /** Count a failed outcome check; stop tracking after a few attempts. */
  retryOutcomeCheck(itemId, pending, what) {
    pending.checkAttempts = (pending.checkAttempts || 0) + 1;
    if (pending.checkAttempts >= MAX_OUTCOME_CHECKS) {
      this.log(`Warning: could not determine ${what} outcome for "${pending.title}", giving up`);
      this.pending.delete(itemId);
    }
  }

  async processPending(tasks) {
    for (const [itemId, pending] of [...this.pending]) {
      if (pending.embed) {
        // Queued embeds are not in the task list yet, so check the queue too
        if (!tasks.embedBusyItemIds.has(itemId)) await this.checkEmbedOutcome(itemId, pending);
        continue;
      }
      if (tasks.activeItemIds.has(itemId)) continue; // still running
      await this.checkEncodeOutcome(itemId, pending);
    }
  }

  async checkEncodeOutcome(itemId, pending) {
    let details;
    try {
      details = await this.client.getItemDetails(itemId);
    } catch (error) {
      this.log(`Warning: failed to fetch "${pending.title}" to check its conversion: ${describeError(error)}`);
      this.retryOutcomeCheck(itemId, pending, 'conversion');
      return;
    }

    const files = details.files;
    if (files.length === 0) {
      this.log(`Warning: "${pending.title}" has no audio files anymore, cannot determine conversion outcome`);
      this.pending.delete(itemId);
      return;
    }

    const { succeeded, bitrateMatched } = media.evaluateEncodeOutcome(pending, files);
    if (succeeded) {
      const after = media.summarizeAudioFiles(files);
      const before = pending.before;
      const beforeText = before ? `${before.fileCount} file(s), ${before.codec || '?'} @ ${before.bitrate || '?'}` : 'unknown source';
      this.log(`Conversion completed: ${pending.title} (${beforeText} -> ${after.codec || '?'} @ ${after.bitrate || '?'})`);
      if (bitrateMatched === false) {
        this.log(`WARNING: "${pending.title}" was encoded at ${after.bitrate} but ${pending.requestedKbps}k was requested`);
      }
      // The converted file is a new state; let the single-file scan look again
      this.scanCache.delete(SINGLE_FILE, itemId);
      this.failures.clear(itemId);
      this.writeConversionLog({
        type: 'encode',
        title: pending.title,
        itemId,
        startedAt: pending.startedAt,
        finishedAt: new Date().toISOString(),
        requestedBitrate: `${pending.requestedKbps}k`,
        bitrateMatched,
        before,
        after,
      });
    } else {
      // Not encoded after all: let the scan retry it (subject to the failure limit)
      this.scanCache.delete(ENCODED, itemId);
      this.failures.record(itemId, pending.title, pending.metadataKey);
    }
    this.pending.delete(itemId);
  }

  // ABS doesn't re-read tags after embedding, so rescan the item first and
  // then compare against ABS again.
  async checkEmbedOutcome(itemId, pending) {
    let details;
    try {
      await this.client.scanItem(itemId);
      details = await this.client.getItemDetails(itemId);
    } catch (error) {
      this.log(`Warning: failed to verify metadata embed for "${pending.title}": ${describeError(error)}`);
      this.retryOutcomeCheck(itemId, pending, 'metadata embed');
      return;
    }
    if (details.files.length !== 1) {
      this.retryOutcomeCheck(itemId, pending, 'metadata embed');
      return;
    }

    const remaining = media.getMetadataDifferences(details.metadata, details.files[0].metaTags);
    if (remaining.length === 0) {
      this.log(`Metadata embedded: ${pending.title} (updated: ${pending.differences.join(', ')})`);
      this.scanCache.set(SINGLE_FILE, itemId, details.updatedAt);
      this.failures.clear(itemId);
      this.writeConversionLog({
        type: 'embed-metadata',
        title: pending.title,
        itemId,
        startedAt: pending.startedAt,
        finishedAt: new Date().toISOString(),
        updatedFields: pending.differences,
      });
    } else {
      this.log(`Metadata embed for "${pending.title}" did not apply, still differs in: ${remaining.join(', ')}`);
      this.failures.record(itemId, pending.title, pending.metadataKey, 'Metadata embed');
    }
    this.pending.delete(itemId);
  }

  writeConversionLog(entry) {
    if (!this.config.conversionLogPath) return;
    try {
      fs.appendFileSync(this.config.conversionLogPath, JSON.stringify(entry) + '\n', 'utf8');
    } catch (error) {
      this.log(`Warning: failed to write conversion log to ${this.config.conversionLogPath}: ${error.message}`);
    }
  }

  // ---------------------------------------------------------------- starting

  /**
   * Start an encode and track it. A 4xx rejection counts as a failed attempt;
   * network errors and 5xx don't (an ABS outage shouldn't block books).
   *
   * The book is recorded as encoded at `kbps` as soon as ABS accepts the job,
   * not when the outcome is checked: pending outcomes live in memory, and a
   * restart in between must not let a stale ABS bitrate trigger a re-encode.
   * A failed outcome removes the record again.
   * @returns {Promise<boolean>} whether the encode was started
   */
  async startEncode(item, kbps, files, singleFile) {
    try {
      await this.client.encodeM4b(item.id, kbps, this.config.codec);
    } catch (error) {
      this.log(`Error starting conversion for "${item.title}": ${describeError(error)}`);
      if (isClientError(error)) this.failures.record(item.id, item.title, item.metadataKey, 'Starting conversion');
      return false;
    }
    this.pending.set(item.id, {
      title: item.title,
      metadataKey: item.metadataKey,
      startedAt: new Date().toISOString(),
      requestedKbps: kbps,
      before: media.summarizeAudioFiles(files),
      singleFile,
    });
    this.scanCache.set(ENCODED, item.id, kbps);
    return true;
  }

  /** @returns {Promise<boolean>} whether the embed was queued */
  async startEmbed(item, differences) {
    try {
      await this.client.embedMetadata(item.id);
    } catch (error) {
      this.log(`Error starting metadata embed for "${item.title}": ${describeError(error)}`);
      if (isClientError(error)) this.failures.record(item.id, item.title, item.metadataKey, 'Starting metadata embed');
      return false;
    }
    this.pending.set(item.id, {
      title: item.title,
      metadataKey: item.metadataKey,
      startedAt: new Date().toISOString(),
      embed: true,
      differences,
    });
    return true;
  }

  // -------------------------------------------------------------- multi-file

  /**
   * Merge multi-file books into m4b, paging through each library until the
   * slots are used up.
   * @returns {Promise<number>} conversions started
   */
  async processMultiFile(slots, tasks) {
    let started = 0;
    let busy = 0;
    let blocked = 0;

    for (const libraryId of this.config.libraryIds) {
      for (let page = 0; slots > 0; page++) {
        let items;
        try {
          items = await this.client.listItems(libraryId, 'multi', page);
        } catch (error) {
          this.log(`Error fetching multi-file items from library ${libraryId}: ${describeError(error)}`);
          break;
        }
        if (page === 0 && items.length === 0) this.log(`No multi-file audiobooks in library ${libraryId}`);

        for (const item of items) {
          if (slots <= 0) break;
          if (this.scanCache.isCurrent(SKIPPED_M4B, item.id, item.updatedAt)) continue;
          if (this.isBusy(item.id, tasks)) { busy++; continue; }
          if (this.failures.isBlocked(item.id, item.metadataKey, item.title)) { blocked++; continue; }

          let details;
          try {
            details = await this.client.getItemDetails(item.id);
          } catch (error) {
            this.log(`Warning: failed to fetch "${item.title}", retrying next cycle: ${describeError(error)}`);
            continue;
          }
          const files = details.files;

          if (this.config.doNotMergeM4b && files.some((f) => media.isM4bPath(f.path))) {
            this.log(`Skipping (contains an m4b file): ${item.title}`);
            this.scanCache.set(SKIPPED_M4B, item.id, item.updatedAt);
            continue;
          }

          const sourceKbps = media.sourceKbpsOf(files);
          const kbps = media.multiFileBitrate(this.config, sourceKbps);
          this.log(`Starting conversion: ${item.title} (${files.length} files, source ${sourceKbps ? sourceKbps + 'k' : 'unknown'} -> m4b @ ${kbps}k)`);
          if (await this.startEncode(item, kbps, files, false)) {
            slots--;
            started++;
          }
        }

        if (items.length < PAGE_SIZE) break; // last page
      }
      if (slots <= 0) break;
    }

    if (busy > 0) this.log(`Skipped ${busy} multi-file book(s) already converting or awaiting outcome`);
    if (blocked > 0) this.log(`Skipped ${blocked} multi-file book(s) with too many failures (edit them in Audiobookshelf to retry)`);
    return started;
  }

  // ------------------------------------------------------------- single-file

  /**
   * Single-file books: CONVERT_SINGLE_FILES re-encodes books more than 10%
   * above target, CONVERT_NON_M4B converts non-m4b books, EMBED_METADATA
   * embeds ABS metadata where tags differ. Conversions use leftover slots;
   * embeds are limited by MAX_PENDING_EMBEDS. Expanded item fetches are
   * capped per cycle by SINGLE_FILE_CHECK_BUDGET.
   * @returns {Promise<{ started: number, embedsStarted: number }>}
   */
  async processSingleFile(slots, tasks) {
    const { config } = this;
    let budget = config.singleFileCheckBudget;
    let started = 0;
    let embedsStarted = 0;
    let checked = 0;
    let embedsInFlight = [...this.pending.values()].filter((p) => p.embed).length;
    const canEmbed = () => config.embedMetadata && embedsInFlight < config.maxPendingEmbeds;
    const hasCapacity = () => budget > 0 && (slots > 0 || canEmbed());

    for (const libraryId of config.libraryIds) {
      for (let page = 0; hasCapacity(); page++) {
        let items;
        try {
          items = await this.client.listItems(libraryId, 'single', page);
        } catch (error) {
          this.log(`Error fetching single-file items from library ${libraryId}: ${describeError(error)}`);
          break;
        }

        for (const item of items) {
          if (!hasCapacity()) break;
          if (this.scanCache.isCurrent(SINGLE_FILE, item.id, item.updatedAt)) continue;
          if (this.isBusy(item.id, tasks)) continue;
          if (this.failures.isBlocked(item.id, item.metadataKey, item.title)) {
            this.log(`Single-file skip: ${item.title} — too many failed attempts`);
            this.scanCache.set(SINGLE_FILE, item.id, item.updatedAt);
            continue;
          }

          budget--;
          checked++;
          let details;
          try {
            details = await this.client.getItemDetails(item.id);
          } catch (error) {
            this.log(`Warning: failed to fetch "${item.title}", retrying next cycle: ${describeError(error)}`);
            continue;
          }
          const files = details.files;
          if (files.length !== 1) {
            this.log(`Single-file skip: ${item.title} — item no longer has exactly one audio file`);
            this.scanCache.set(SINGLE_FILE, item.id, item.updatedAt);
            continue;
          }

          const file = files[0];
          const codec = file.codec || 'unknown codec';
          const sourceText = describeSourceBitrate(file);
          const decision = media.singleFileDecision(config, file, this.scanCache.get(ENCODED, item.id));

          if (decision.convert) {
            if (slots <= 0) continue; // no free slot, pick it up next cycle
            const kbps = media.singleFileBitrate(config, file.bitrateKbps);
            this.log(`Starting single-file conversion: ${item.title} (${codec} @ ${sourceText} -> m4b @ ${kbps}k)`);
            if (await this.startEncode(item, kbps, files, true)) {
              slots--;
              started++;
            }
            continue;
          }

          const differences = config.embedMetadata ? media.getMetadataDifferences(details.metadata, file.metaTags) : [];
          if (differences.length > 0) {
            if (item.isFile) {
              // ABS can't rescan items stored directly in the library folder,
              // so the embed could never be verified
              this.log(`Single-file skip: ${item.title} — metadata differs (${differences.join(', ')}) but the file is not in its own folder, so the embed can't be verified`);
              this.scanCache.set(SINGLE_FILE, item.id, item.updatedAt);
              continue;
            }
            if (!canEmbed()) continue; // embed queue full, pick it up next cycle
            this.log(`Starting metadata embed: ${item.title} (differs in: ${differences.join(', ')})`);
            if (await this.startEmbed(item, differences)) {
              embedsInFlight++;
              embedsStarted++;
            }
            continue;
          }

          const reasons = [];
          if (decision.alreadyEncoded) reasons.push(`already encoded at ${this.scanCache.get(ENCODED, item.id)}k by this converter`);
          if (config.convertNonM4b && decision.isM4b) reasons.push('already m4b');
          if (config.convertSingleFiles && decision.targetKbps) {
            reasons.push(file.bitrateKbps ? `within target ${decision.targetKbps}k (+10% tolerance)` : 'bitrate unknown');
          }
          if (config.embedMetadata) reasons.push('embedded tags match Audiobookshelf');
          this.log(`Single-file skip: ${item.title} (${codec} @ ${sourceText}) — ${reasons.join(', ') || 'no single-file option applies'}, nothing to do`);
          this.scanCache.set(SINGLE_FILE, item.id, item.updatedAt);
        }

        if (items.length < PAGE_SIZE) break; // last page
      }
      if (!hasCapacity()) break;
    }

    // Books checked in earlier cycles are cached, so a quiet cycle after the
    // initial scan is expected
    if (checked > 0 || started > 0 || embedsStarted > 0) {
      const embedText = config.embedMetadata ? `, ${embedsStarted} metadata embed(s)` : '';
      this.log(`Single-file scan: checked ${checked} book(s) this cycle, started ${started} conversion(s)${embedText}`);
    }
    return { started, embedsStarted };
  }
}

/**
 * Source bitrate for log lines, noting when Audiobookshelf's stored value
 * disagrees with the size-based figure by more than 10%.
 * @param {{ bitrateKbps: number | null, reportedKbps?: number | null }} file
 * @returns {string}
 */
function describeSourceBitrate(file) {
  if (!file.bitrateKbps) return 'unknown';
  const { bitrateKbps, reportedKbps } = file;
  if (reportedKbps && reportedKbps > bitrateKbps * media.SINGLE_FILE_TOLERANCE) {
    return `${bitrateKbps}k (Audiobookshelf reports ${reportedKbps}k)`;
  }
  return `${bitrateKbps}k`;
}

module.exports = { Converter, MAX_OUTCOME_CHECKS, describeSourceBitrate };
