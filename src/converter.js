'use strict';

const fs = require('fs');
const { PAGE_SIZE } = require('./abs-client');
const { describeError, isClientError, formatClock, formatDuration } = require('./log');
const media = require('./media');
const { ScanCache, SINGLE_FILE, SKIPPED_M4B, ENCODED } = require('./scan-cache');

/** Give up on determining an outcome after this many failed checks */
const MAX_OUTCOME_CHECKS = 3;
/** Characters of a library ID shown in log labels */
const LIBRARY_ID_CHARS = 8;
/** Progress is logged each time a book crosses a multiple of this (percent) */
/**
 * Progress percentages logged between "Starting" and the completion line, so
 * each book gets four lines: start, 33%, 66%, done.
 */
const PROGRESS_MILESTONES = [33, 66];
const BAR_CELLS = 10;

/**
 * Text progress bar, e.g. "███████░░░ 70%".
 * @param {number} percent 0-100
 */
function progressBar(percent) {
  const filled = Math.round((percent / 100) * BAR_CELLS);
  return `${'█'.repeat(filled)}${'░'.repeat(BAR_CELLS - filled)} ${percent}%`;
}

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
 *
 * Outcomes are tallied per batch (everything started since the converter was
 * last idle). When the last pending outcome resolves, one summary line is
 * logged for the whole batch.
 */
class Converter {
  /**
   * @param {{ config: object, client: import('./abs-client').AbsClient, failures: import('./failures').FailureTracker, scanCache?: ScanCache, log: (msg: string) => void, now?: () => Date }} deps
   *   scanCache defaults to an in-memory cache; `now` is injectable for tests
   */
  constructor({ config, client, failures, scanCache, log, now }) {
    this.config = config;
    this.now = now || (() => new Date());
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
    /** libraryId → display label; filled by resolveLibraryLabels() */
    this.libraryLabels = new Map();
    this.libraryLabelsResolved = false;
    /** Outcome tally for the current batch; see recordOutcome() */
    this.batch = emptyBatch();
    /** True while runCycle() runs; the batch summary then waits for its end */
    this.cycleRunning = false;
  }

  /** Run one full cycle, then persist scan results. Never throws for expected API errors. */
  async runCycle() {
    this.cycleRunning = true;
    try {
      await this.runCycleSteps();
    } finally {
      this.cycleRunning = false;
      this.scanCache.flush();
    }
    this.maybeFinishBatch();
  }

  async runCycleSteps() {
    await this.resolveLibraryLabels();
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

  // ---------------------------------------------------------------- libraries

  /**
   * Look up library names once so log lines can say which library they are
   * about. A failed lookup falls back to short IDs and is retried next cycle.
   */
  async resolveLibraryLabels() {
    if (this.libraryLabelsResolved) return;
    let libraries;
    try {
      libraries = await this.client.listLibraries();
    } catch (error) {
      this.log(`Could not read library names (${describeError(error)}), using library IDs in log lines`);
      return;
    }
    this.libraryLabelsResolved = true;
    const names = new Map(libraries.map((l) => [l.id, l.name]));
    for (const libraryId of this.config.libraryIds) {
      const shortId = libraryId.slice(0, LIBRARY_ID_CHARS);
      const name = names.get(libraryId);
      this.libraryLabels.set(libraryId, name ? `${name} ${shortId}` : shortId);
      if (!names.has(libraryId)) {
        this.log(`WARNING: library ${libraryId} was not found, or this API key can't access it; check LIBRARY_ID`);
      }
    }
    this.log(`Libraries: ${this.config.libraryIds.map((id) => `[${this.libraryLabel(id)}]`).join(', ')}`);
  }

  /** Display label for a library, e.g. "Audiobooks ed02e785". */
  libraryLabel(libraryId) {
    return this.libraryLabels.get(libraryId) || String(libraryId || '?').slice(0, LIBRARY_ID_CHARS);
  }

  /**
   * Logger that prefixes every line with the library label.
   * @param {string} libraryId
   * @returns {(msg: string) => void}
   */
  logFor(libraryId) {
    const prefix = `[${this.libraryLabel(libraryId)}]`;
    return (message) => this.log(`${prefix} ${message}`);
  }

  // ---------------------------------------------------------------- progress

  /**
   * Live progress from Audiobookshelf (task_progress). Only books this
   * converter started are reported, once per PROGRESS_MILESTONES entry crossed.
   * Encode lines carry a rough ETA; embeds take seconds, so theirs don't.
   * @param {string} itemId
   * @param {number} progress 0-100
   */
  reportProgress(itemId, progress) {
    const pending = this.pending.get(itemId);
    if (!pending || typeof progress !== 'number' || !Number.isFinite(progress)) return;
    // Highest milestone reached; updates jump, so a single update can pass several
    const step = PROGRESS_MILESTONES.filter((m) => progress >= m).pop() || 0;
    if (step <= (pending.progressStep || 0)) return;
    pending.progressStep = step;
    const what = pending.embed ? 'Embedding metadata' : 'Encoding';
    const eta = pending.embed ? null : this.describeEta(pending, progress);
    this.logFor(pending.libraryId)(`${what}: ${pending.title} ${progressBar(step)}${eta ? ` (${eta})` : ''}`);
  }

  /**
   * Linear estimate of an encode's remaining time: the time so far, scaled to
   * the share still to do. ffmpeg's rate is steady, but the estimate leaves
   * out the m4b being moved into place after 100%, and encodes speed up when
   * parallel ones finish, so it's only a rough guide.
   * @param {{ startedAt: string }} pending
   * @param {number} progress 0-100, the actual value (not the milestone)
   * @returns {string | null} e.g. "~3m 10s left, ETA 12:12"; null if unknowable
   */
  describeEta(pending, progress) {
    const now = this.now();
    const elapsedMs = now.getTime() - Date.parse(pending.startedAt);
    if (!(elapsedMs > 0) || !(progress > 0) || progress >= 100) return null;
    const remainingMs = elapsedMs * (100 - progress) / progress;
    return `~${formatDuration(remainingMs)} left, ETA ${formatClock(new Date(now.getTime() + remainingMs), now)}`;
  }

  /**
   * Audiobookshelf reported a task finished (task_finished socket event).
   * For an encode or metadata embed this converter started, check the outcome
   * now, so the completion line and conversion log entry appear when the book
   * is done instead of on the next cron cycle (and can't be lost to a restart
   * in between). Unknown items are ignored.
   * @param {string} itemId
   * @param {{ isFailed?: boolean, error?: string | null }} [task] the task as ABS sent it
   * @returns {Promise<boolean>} true if this resolved the last pending outcome
   *   of a batch (its summary has been logged)
   */
  async handleTaskFinished(itemId, task = {}) {
    const pending = this.pending.get(itemId);
    if (!pending || pending.resolving) return false;
    if (task.isFailed) {
      const what = pending.embed ? 'metadata embed' : 'encode';
      this.logFor(pending.libraryId)(`Audiobookshelf reported the ${what} of "${pending.title}" as failed${task.error ? `: ${task.error}` : ''}`);
    }
    try {
      if (pending.embed) await this.checkEmbedOutcome(itemId, pending);
      else await this.checkEncodeOutcome(itemId, pending);
    } finally {
      this.scanCache.flush();
    }
    return this.maybeFinishBatch();
  }

  // ------------------------------------------------------------ batch summary

  /**
   * Remove a resolved item from `pending` and count its result.
   * @param {string} itemId
   * @param {'converted' | 'embedded' | 'failed' | 'unknown'} result
   * @param {{ beforeBytes?: number | null, afterBytes?: number | null }} [sizes] for conversions
   */
  recordOutcome(itemId, result, sizes = {}) {
    this.pending.delete(itemId);
    const batch = this.batch;
    batch[result]++;
    if (result === 'converted') {
      if (sizes.beforeBytes > 0 && sizes.afterBytes > 0) {
        batch.beforeBytes += sizes.beforeBytes;
        batch.afterBytes += sizes.afterBytes;
      } else {
        batch.sizesComplete = false;
      }
    }
  }

  /**
   * Log the batch summary once nothing is pending. Inside a cycle this waits
   * for the cycle's end, which may start new work that joins the same batch.
   * @returns {boolean} whether a summary was logged
   */
  maybeFinishBatch() {
    if (this.cycleRunning || this.pending.size > 0) return false;
    const b = this.batch;
    if (b.converted + b.embedded + b.failed + b.unknown === 0) return false;
    const parts = [];
    if (b.converted > 0) {
      const sizeText = b.sizesComplete ? media.describeSizeChange(b.beforeBytes, b.afterBytes) : null;
      parts.push(`${b.converted} converted${sizeText ? ` (${sizeText})` : ''}`);
    }
    if (b.embedded > 0) parts.push(`${b.embedded} metadata embed(s)`);
    parts.push(`${b.failed} failed`);
    if (b.unknown > 0) parts.push(`${b.unknown} with unknown outcome`);
    this.log(`All work finished: ${parts.join(', ')}`);
    this.batch = emptyBatch();
    return true;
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
      this.logFor(pending.libraryId)(`Warning: could not determine ${what} outcome for "${pending.title}", giving up`);
      this.recordOutcome(itemId, 'unknown');
    }
  }

  async processPending(tasks) {
    for (const [itemId, pending] of [...this.pending]) {
      // Resolved or being checked via task_finished since the snapshot was taken
      if (this.pending.get(itemId) !== pending || pending.resolving) continue;
      if (pending.embed) {
        // Queued embeds are not in the task list yet, so check the queue too
        if (!tasks.embedBusyItemIds.has(itemId)) await this.checkEmbedOutcome(itemId, pending);
        continue;
      }
      if (tasks.activeItemIds.has(itemId)) continue; // still running
      await this.checkEncodeOutcome(itemId, pending);
    }
  }

  /**
   * Judge a finished encode from the item's files.
   *
   * ABS writes the new m4b over the original file in place and does not
   * rescan the item afterwards, so its stored bitrate and size can still
   * describe the old file and make a good encode look failed. Asking for a
   * rescan first makes ABS re-probe files whose mtime/size changed. A rescan
   * error is not fatal (ABS can't rescan items stored directly in the
   * library root); the check then uses whatever ABS has.
   */
  async checkEncodeOutcome(itemId, pending) {
    // Two callers (the cycle and task_finished) can reach this; the flag is
    // set before the first await, so the second caller always sees it
    pending.resolving = true;
    try {
      await this.resolveEncodeOutcome(itemId, pending);
    } finally {
      pending.resolving = false;
    }
  }

  /** Body of checkEncodeOutcome. */
  async resolveEncodeOutcome(itemId, pending) {
    try {
      await this.client.scanItem(itemId);
    } catch {
      // Fall through to the check with ABS's current data
    }

    let details;
    try {
      details = await this.client.getItemDetails(itemId);
    } catch (error) {
      this.logFor(pending.libraryId)(`Warning: failed to fetch "${pending.title}" to check its conversion: ${describeError(error)}`);
      this.retryOutcomeCheck(itemId, pending, 'conversion');
      return;
    }

    const files = details.files;
    if (files.length === 0) {
      this.logFor(pending.libraryId)(`Warning: "${pending.title}" has no audio files anymore, cannot determine conversion outcome`);
      this.recordOutcome(itemId, 'unknown');
      return;
    }

    const { succeeded, bitrateMatched } = media.evaluateEncodeOutcome(pending, files);
    if (succeeded) {
      const after = media.summarizeAudioFiles(files);
      const before = pending.before;
      const beforeText = before ? `${before.fileCount} file(s), ${before.codec || '?'} @ ${before.bitrate || '?'}` : 'unknown source';
      const finishedAt = this.now();
      const extras = [
        media.describeSizeChange(before && before.sizeBytes, after.sizeBytes),
        `took ${formatDuration(finishedAt.getTime() - Date.parse(pending.startedAt))}`,
      ].filter(Boolean);
      this.logFor(pending.libraryId)(`Conversion completed: ${pending.title} (${beforeText} -> ${after.codec || '?'} @ ${after.bitrate || '?'}), ${extras.join(', ')}`);
      if (bitrateMatched === false) {
        this.logFor(pending.libraryId)(`WARNING: "${pending.title}" was encoded at ${after.bitrate} but ${pending.requestedKbps}k was requested`);
      }
      // The converted file is a new state; let the single-file scan look again
      this.scanCache.delete(SINGLE_FILE, itemId);
      this.failures.clear(itemId);
      this.writeConversionLog({
        type: 'encode',
        title: pending.title,
        itemId,
        startedAt: pending.startedAt,
        finishedAt: finishedAt.toISOString(),
        requestedBitrate: `${pending.requestedKbps}k`,
        bitrateMatched,
        before,
        after,
      });
      this.recordOutcome(itemId, 'converted', { beforeBytes: before && before.sizeBytes, afterBytes: after.sizeBytes });
    } else {
      // Not encoded after all: let the scan retry it (subject to the failure limit)
      this.scanCache.delete(ENCODED, itemId);
      this.failures.record(itemId, pending.title, pending.metadataKey);
      this.recordOutcome(itemId, 'failed');
    }
  }

  /**
   * Judge a finished metadata embed. Like checkEncodeOutcome, it can be
   * reached from both the cycle and task_finished; `resolving` makes the
   * second caller skip it.
   */
  async checkEmbedOutcome(itemId, pending) {
    pending.resolving = true;
    try {
      await this.resolveEmbedOutcome(itemId, pending);
    } finally {
      pending.resolving = false;
    }
  }

  // ABS doesn't re-read tags after embedding, so rescan the item first and
  // then compare against ABS again.
  async resolveEmbedOutcome(itemId, pending) {
    let details;
    try {
      await this.client.scanItem(itemId);
      details = await this.client.getItemDetails(itemId);
    } catch (error) {
      this.logFor(pending.libraryId)(`Warning: failed to verify metadata embed for "${pending.title}": ${describeError(error)}`);
      this.retryOutcomeCheck(itemId, pending, 'metadata embed');
      return;
    }
    if (details.files.length !== 1) {
      this.retryOutcomeCheck(itemId, pending, 'metadata embed');
      return;
    }

    const remaining = media.getMetadataDifferences(details.metadata, details.files[0].metaTags);
    if (remaining.length === 0) {
      this.logFor(pending.libraryId)(`Metadata embedded: ${pending.title} (updated: ${pending.differences.join(', ')})`);
      this.scanCache.set(SINGLE_FILE, itemId, details.updatedAt);
      this.failures.clear(itemId);
      this.writeConversionLog({
        type: 'embed-metadata',
        title: pending.title,
        itemId,
        startedAt: pending.startedAt,
        finishedAt: this.now().toISOString(),
        updatedFields: pending.differences,
      });
      this.recordOutcome(itemId, 'embedded');
    } else {
      this.logFor(pending.libraryId)(`Metadata embed for "${pending.title}" did not apply, still differs in: ${remaining.join(', ')}`);
      this.failures.record(itemId, pending.title, pending.metadataKey, 'Metadata embed');
      this.recordOutcome(itemId, 'failed');
    }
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
  async startEncode(libraryId, item, kbps, files, singleFile) {
    try {
      await this.client.encodeM4b(item.id, kbps, this.config.codec);
    } catch (error) {
      this.logFor(libraryId)(`Error starting conversion for "${item.title}": ${describeError(error)}`);
      if (isClientError(error)) this.failures.record(item.id, item.title, item.metadataKey, 'Starting conversion');
      return false;
    }
    this.pending.set(item.id, {
      libraryId,
      title: item.title,
      metadataKey: item.metadataKey,
      startedAt: this.now().toISOString(),
      requestedKbps: kbps,
      before: media.summarizeAudioFiles(files),
      singleFile,
    });
    this.scanCache.set(ENCODED, item.id, kbps);
    return true;
  }

  /** @returns {Promise<boolean>} whether the embed was queued */
  async startEmbed(libraryId, item, differences) {
    try {
      await this.client.embedMetadata(item.id);
    } catch (error) {
      this.logFor(libraryId)(`Error starting metadata embed for "${item.title}": ${describeError(error)}`);
      if (isClientError(error)) this.failures.record(item.id, item.title, item.metadataKey, 'Starting metadata embed');
      return false;
    }
    this.pending.set(item.id, {
      libraryId,
      title: item.title,
      metadataKey: item.metadataKey,
      startedAt: this.now().toISOString(),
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

    for (const libraryId of this.config.libraryIds) {
      const log = this.logFor(libraryId);
      let busy = 0;
      let blocked = 0;
      for (let page = 0; slots > 0; page++) {
        let items;
        try {
          items = await this.client.listItems(libraryId, 'multi', page);
        } catch (error) {
          log(`Error fetching multi-file items: ${describeError(error)}`);
          break;
        }
        if (page === 0 && items.length === 0) log('No multi-file audiobooks');

        for (const item of items) {
          if (slots <= 0) break;
          if (this.scanCache.isCurrent(SKIPPED_M4B, item.id, item.updatedAt)) continue;
          if (this.isBusy(item.id, tasks)) { busy++; continue; }
          if (this.failures.isBlocked(item.id, item.metadataKey, item.title)) { blocked++; continue; }

          let details;
          try {
            details = await this.client.getItemDetails(item.id);
          } catch (error) {
            log(`Warning: failed to fetch "${item.title}", retrying next cycle: ${describeError(error)}`);
            continue;
          }
          const files = details.files;

          if (this.config.doNotMergeM4b && files.some((f) => media.isM4bPath(f.path))) {
            log(`Skipping (contains an m4b file): ${item.title}`);
            this.scanCache.set(SKIPPED_M4B, item.id, item.updatedAt);
            continue;
          }

          const sourceKbps = media.sourceKbpsOf(files);
          const kbps = media.multiFileBitrate(this.config, sourceKbps);
          log(`Starting conversion: ${item.title} (${files.length} files, source ${sourceKbps ? sourceKbps + 'k' : 'unknown'} -> m4b @ ${kbps}k)`);
          if (await this.startEncode(libraryId, item, kbps, files, false)) {
            slots--;
            started++;
          }
        }

        if (items.length < PAGE_SIZE) break; // last page
      }
      if (busy > 0) log(`Skipped ${busy} multi-file book(s) already converting or awaiting outcome`);
      if (blocked > 0) log(`Skipped ${blocked} multi-file book(s) with too many failures (edit them in Audiobookshelf to retry)`);
      if (slots <= 0) break;
    }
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
    let totalStarted = 0;
    let totalEmbedsStarted = 0;
    let embedsInFlight = [...this.pending.values()].filter((p) => p.embed).length;
    const canEmbed = () => config.embedMetadata && embedsInFlight < config.maxPendingEmbeds;
    const hasCapacity = () => budget > 0 && (slots > 0 || canEmbed());

    for (const libraryId of config.libraryIds) {
      const log = this.logFor(libraryId);
      let started = 0;
      let embedsStarted = 0;
      let checked = 0;
      for (let page = 0; hasCapacity(); page++) {
        let items;
        try {
          items = await this.client.listItems(libraryId, 'single', page);
        } catch (error) {
          log(`Error fetching single-file items: ${describeError(error)}`);
          break;
        }

        for (const item of items) {
          if (!hasCapacity()) break;
          if (this.scanCache.isCurrent(SINGLE_FILE, item.id, item.updatedAt)) continue;
          if (this.isBusy(item.id, tasks)) continue;
          if (this.failures.isBlocked(item.id, item.metadataKey, item.title)) {
            log(`Single-file skip: ${item.title} — too many failed attempts`);
            this.scanCache.set(SINGLE_FILE, item.id, item.updatedAt);
            continue;
          }

          budget--;
          checked++;
          let details;
          try {
            details = await this.client.getItemDetails(item.id);
          } catch (error) {
            log(`Warning: failed to fetch "${item.title}", retrying next cycle: ${describeError(error)}`);
            continue;
          }
          const files = details.files;
          if (files.length !== 1) {
            log(`Single-file skip: ${item.title} — item no longer has exactly one audio file`);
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
            log(`Starting single-file conversion: ${item.title} (${codec} @ ${sourceText} -> m4b @ ${kbps}k)`);
            if (await this.startEncode(libraryId, item, kbps, files, true)) {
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
              log(`Single-file skip: ${item.title} — metadata differs (${differences.join(', ')}) but the file is not in its own folder, so the embed can't be verified`);
              this.scanCache.set(SINGLE_FILE, item.id, item.updatedAt);
              continue;
            }
            if (!canEmbed()) continue; // embed queue full, pick it up next cycle
            log(`Starting metadata embed: ${item.title} (differs in: ${differences.join(', ')})`);
            if (await this.startEmbed(libraryId, item, differences)) {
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
          log(`Single-file skip: ${item.title} (${codec} @ ${sourceText}) — ${reasons.join(', ') || 'no single-file option applies'}, nothing to do`);
          this.scanCache.set(SINGLE_FILE, item.id, item.updatedAt);
        }

        if (items.length < PAGE_SIZE) break; // last page
      }

      // Books checked in earlier cycles are cached, so a quiet cycle after the
      // initial scan is expected
      if (checked > 0 || started > 0 || embedsStarted > 0) {
        const embedText = config.embedMetadata ? `, ${embedsStarted} metadata embed(s)` : '';
        log(`Single-file scan: checked ${checked} book(s) this cycle, started ${started} conversion(s)${embedText}`);
      }
      totalStarted += started;
      totalEmbedsStarted += embedsStarted;
      if (!hasCapacity()) break;
    }
    return { started: totalStarted, embedsStarted: totalEmbedsStarted };
  }
}

/** Fresh per-batch outcome tally; sizesComplete turns false if any conversion lacked sizes */
function emptyBatch() {
  return { converted: 0, embedded: 0, failed: 0, unknown: 0, beforeBytes: 0, afterBytes: 0, sizesComplete: true };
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

module.exports = { Converter, MAX_OUTCOME_CHECKS, describeSourceBitrate, progressBar };
