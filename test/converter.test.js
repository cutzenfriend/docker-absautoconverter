'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Converter, describeSourceBitrate, progressBar } = require('../src/converter');
const { FailureTracker } = require('../src/failures');
const { PAGE_SIZE } = require('../src/abs-client');
const { ScanCache, SINGLE_FILE, SKIPPED_M4B, ENCODED } = require('../src/scan-cache');
const fs = require('fs');
const os = require('os');
const path = require('path');

const httpError = (status) => Object.assign(new Error(`status ${status}`), { response: { status, data: { error: 'x' } } });

/** In-memory stand-in for AbsClient */
function fakeClient({ multi = [], single = [], details = {}, tasks } = {}) {
  const calls = { encode: [], embed: [], list: [], scan: [] };
  return {
    calls,
    encodeErrors: new Map(),
    async getTasks() {
      if (tasks instanceof Error) throw tasks;
      return tasks || { activeCount: 0, activeItemIds: new Set(), embedBusyItemIds: new Set() };
    },
    async listItems(libraryId, kind, page) {
      calls.list.push({ libraryId, kind, page });
      const all = kind === 'multi' ? multi : single;
      return all.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
    },
    async getItemDetails(id) {
      if (!details[id]) throw new Error('not found');
      return details[id];
    },
    libraries: [{ id: 'lib', name: 'Audiobooks' }],
    async listLibraries() {
      if (this.libraries instanceof Error) throw this.libraries;
      return this.libraries;
    },
    async scanItem(id) {
      calls.scan.push(id);
      if (this.scanError) throw this.scanError;
    },
    async encodeM4b(id, kbps, codec) {
      if (this.encodeErrors.has(id)) throw this.encodeErrors.get(id);
      calls.encode.push({ id, kbps, codec });
    },
    async embedMetadata(id) { calls.embed.push(id); },
  };
}

const item = (id) => ({ id, title: `Book ${id}`, updatedAt: 1, isFile: false, metadataKey: `k-${id}` });
const mp3s = (n, kbps = 128) => ({
  updatedAt: 1, metadata: {}, files: Array.from({ length: n }, (_, i) => ({ path: `/lib/x/${i}.mp3`, codec: 'mp3', bitrateKbps: kbps, channels: 2, metaTags: {} })),
});

/**
 * Controllable clock for ETA and duration tests; starts at 2026-12-01 12:00:00 local.
 * @returns {{ now: () => Date, advance: (seconds: number) => void }}
 */
function fakeClock() {
  let t = new Date(2026, 11, 1, 12, 0, 0).getTime();
  return { now: () => new Date(t), advance: (seconds) => { t += seconds * 1000; } };
}

function setup(clientOptions, configOver = {}, scanCacheOptions = null, now = undefined) {
  const logs = [];
  const log = (m) => logs.push(m);
  const config = {
    libraryIds: ['lib'], maxParallelConversions: 2, bitrateSource: false, bitrateKbps: 128, bitrateCapKbps: 64,
    codec: null, maxConversionFailures: 2, conversionLogPath: null, embedMetadata: false, convertSingleFiles: false,
    convertNonM4b: false, doNotMergeM4b: false, singleFileCheckBudget: 100, maxPendingEmbeds: 10, ...configOver,
  };
  const client = fakeClient(clientOptions);
  const failures = new FailureTracker({ path: null, maxFailures: config.maxConversionFailures, log });
  const scanCache = scanCacheOptions ? new ScanCache({ ...scanCacheOptions, log }) : undefined;
  if (scanCache) scanCache.load();
  return { converter: new Converter({ config, client, failures, scanCache, log, now }), client, failures, logs };
}

test('a rejected encode does not use a slot and counts as a failure', async () => {
  const { converter, client, failures } = setup({
    multi: [item('a'), item('b'), item('c')],
    details: { a: mp3s(3), b: mp3s(3), c: mp3s(3) },
  });
  client.encodeErrors.set('a', httpError(400));
  await converter.runCycle();
  assert.deepEqual(client.calls.encode.map((c) => c.id), ['b', 'c']);
  assert.equal(failures.entries.get('a').count, 1);
});

test('a 5xx/network error on encode does not count as a failure', async () => {
  const { converter, client, failures } = setup({ multi: [item('a')], details: { a: mp3s(2) } });
  client.encodeErrors.set('a', httpError(503));
  await converter.runCycle();
  assert.equal(failures.entries.has('a'), false);
});

test('items awaiting an outcome check are not encoded again', async () => {
  const { converter, client } = setup({ multi: [item('a')], details: { a: mp3s(2) } });
  await converter.runCycle();
  assert.equal(client.calls.encode.length, 1);
  // Task gone from the list but the outcome fetch fails → stays pending
  const original = client.getItemDetails;
  client.getItemDetails = async () => { throw new Error('timeout'); };
  await converter.runCycle();
  client.getItemDetails = original;
  assert.equal(client.calls.encode.length, 1);
  assert.ok(converter.pending.has('a'));
});

test('successful outcome clears pending and failures; bitrate uses min(source, cap)', async () => {
  const { converter, client, failures } = setup({ multi: [item('a')], details: { a: mp3s(2, 48) } });
  failures.record('a', 'Book a', 'k-a');
  await converter.runCycle();
  assert.equal(client.calls.encode[0].kbps, 48);
  // After a successful merge ABS no longer lists the book as multi-file
  client.listItems = async () => [];
  client.getItemDetails = async () => ({ updatedAt: 2, metadata: {}, files: [{ path: '/lib/x/a.m4b', codec: 'aac', bitrateKbps: 48, metaTags: {} }] });
  await converter.runCycle();
  assert.equal(converter.pending.has('a'), false);
  assert.equal(failures.entries.has('a'), false);
});

test('pages through multi-file items until slots are filled', async () => {
  const blocked = Array.from({ length: PAGE_SIZE }, (_, i) => item(`blocked${i}`));
  const details = { fresh: mp3s(2) };
  const { converter, client, failures } = setup({ multi: [...blocked, item('fresh')], details });
  for (const b of blocked) { failures.record(b.id, b.title, b.metadataKey); failures.record(b.id, b.title, b.metadataKey); }
  await converter.runCycle();
  assert.deepEqual(client.calls.encode.map((c) => c.id), ['fresh']);
  assert.deepEqual(client.calls.list.map((c) => c.page), [0, 1]);
});

test('skips the whole cycle when the task list is unavailable', async () => {
  const { converter, client, logs } = setup({ multi: [item('a')], details: { a: mp3s(2) }, tasks: new Error('down') });
  await converter.runCycle();
  assert.equal(client.calls.encode.length, 0);
  assert.match(logs.join('\n'), /skipping this cycle/);
});

test('DO_NOT_MERGE_M4B skips books with m4b parts and remembers them', async () => {
  const withM4b = { updatedAt: 1, metadata: {}, files: [{ path: '/x/1.m4b' }, { path: '/x/2.m4b' }] };
  const { converter, client } = setup({ multi: [item('a')], details: { a: withM4b } }, { doNotMergeM4b: true });
  await converter.runCycle();
  assert.equal(client.calls.encode.length, 0);
  assert.equal(converter.scanCache.get(SKIPPED_M4B, 'a'), 1);
});

test('single-file conversion uses leftover slots and never upscales', async () => {
  const single = { updatedAt: 1, metadata: {}, files: [{ path: '/x/a.mp3', codec: 'mp3', bitrateKbps: 32, metaTags: {} }] };
  const { converter, client } = setup({ single: [item('s')], details: { s: single } }, { convertNonM4b: true });
  await converter.runCycle();
  assert.deepEqual(client.calls.encode, [{ id: 's', kbps: 32, codec: null }]);
});

test('metadata embed is started when tags differ', async () => {
  const single = { updatedAt: 1, metadata: { title: 'New' }, files: [{ path: '/x/a.m4b', bitrateKbps: 64, metaTags: { tagTitle: 'Old' } }] };
  const { converter, client } = setup({ single: [item('s')], details: { s: single } }, { embedMetadata: true });
  await converter.runCycle();
  assert.deepEqual(client.calls.embed, ['s']);
  assert.equal(converter.pending.get('s').embed, true);
});

// A single-file m4b already at target with matching tags: needs nothing
const doneM4b = () => ({ updatedAt: 1, metadata: {}, files: [{ path: '/x/a.m4b', codec: 'aac', bitrateKbps: 64, metaTags: {} }] });
const cacheFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'abs-scan-')), 'scan-cache.json');

test('scan cache survives a restart, so unchanged books are not re-inspected', async () => {
  const file = cacheFile();
  const single = Array.from({ length: 3 }, (_, i) => item(`s${i}`));
  const details = Object.fromEntries(single.map((s) => [s.id, doneM4b()]));
  const opts = { path: file, fingerprint: 'f1' };

  const first = setup({ single, details }, { convertSingleFiles: true }, opts);
  await first.converter.runCycle();
  assert.match(first.logs.join('\n'), /checked 3 book\(s\)/);
  assert.equal(fs.existsSync(file), true);

  // "Restart": fresh converter + cache loaded from the same file
  const second = setup({ single, details }, { convertSingleFiles: true }, opts);
  let fetched = 0;
  const original = second.client.getItemDetails.bind(second.client);
  second.client.getItemDetails = async (id) => { fetched++; return original(id); };
  await second.converter.runCycle();
  assert.equal(fetched, 0);
  assert.doesNotMatch(second.logs.join('\n'), /Single-file scan/);
});

test('a book changed in Audiobookshelf is re-inspected despite the cache', async () => {
  const file = cacheFile();
  const opts = { path: file, fingerprint: 'f1' };
  const first = setup({ single: [item('s')], details: { s: doneM4b() } }, { convertSingleFiles: true }, opts);
  await first.converter.runCycle();

  const changed = { ...item('s'), updatedAt: 2 };
  const second = setup({ single: [changed], details: { s: doneM4b() } }, { convertSingleFiles: true }, opts);
  await second.converter.runCycle();
  assert.match(second.logs.join('\n'), /checked 1 book\(s\)/);
});

test('changed conversion settings discard the persisted cache', async () => {
  const file = cacheFile();
  const first = setup({ single: [item('s')], details: { s: doneM4b() } }, { convertSingleFiles: true }, { path: file, fingerprint: 'old' });
  await first.converter.runCycle();

  const second = setup({ single: [item('s')], details: { s: doneM4b() } }, { convertSingleFiles: true }, { path: file, fingerprint: 'new' });
  await second.converter.runCycle();
  const text = second.logs.join('\n');
  assert.match(text, /settings changed/);
  assert.match(text, /checked 1 book\(s\)/);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).fingerprint, 'new');
});

test('a completed conversion forgets the cached single-file entry', async () => {
  const { converter } = setup({ multi: [item('a')], details: { a: mp3s(2) } });
  converter.scanCache.set(SINGLE_FILE, 'a', 1);
  await converter.runCycle();
  converter.client.listItems = async () => [];
  converter.client.getItemDetails = async () => ({ updatedAt: 2, metadata: {}, files: [{ path: '/x/a.m4b', codec: 'aac', bitrateKbps: 64, metaTags: {} }] });
  await converter.runCycle();
  assert.equal(converter.scanCache.get(SINGLE_FILE, 'a'), undefined);
});

// Regression: ABS kept reporting 126k for books already encoded to 64k, so
// they were re-encoded 64k→64k every cycle.
const staleSingle = (updatedAt) => ({
  updatedAt, metadata: {}, files: [{ path: '/x/a.m4b', codec: 'aac', bitrateKbps: 126, reportedKbps: 126, metaTags: {} }],
});
const capConfig = { convertSingleFiles: true, convertNonM4b: true, bitrateCapKbps: 64 };

test('a book is not re-encoded when Audiobookshelf keeps reporting a stale bitrate', async () => {
  const { converter, client, logs } = setup({ single: [item('s')], details: { s: staleSingle(1) } }, capConfig);
  await converter.runCycle();
  assert.deepEqual(client.calls.encode, [{ id: 's', kbps: 64, codec: null }]);
  assert.equal(converter.scanCache.get(ENCODED, 's'), 64);

  // Outcome check succeeds on a size-corrected file, then ABS reverts to the stale figure
  client.getItemDetails = async () => ({ updatedAt: 2, metadata: {}, files: [{ path: '/x/a.m4b', codec: 'aac', bitrateKbps: 65, metaTags: {} }] });
  await converter.runCycle();
  client.getItemDetails = async () => staleSingle(3);
  client.listItems = async (libraryId, kind) => (kind === 'single' ? [{ ...item('s'), updatedAt: 3 }] : []);
  await converter.runCycle();
  await converter.runCycle();

  assert.equal(client.calls.encode.length, 1);
  assert.match(logs.join('\n'), /already encoded at 64k by this converter/);
});

test('the encoded record survives a restart that loses the pending outcome', async () => {
  const opts = { path: cacheFile(), fingerprint: 'f1' };
  const first = setup({ single: [item('s')], details: { s: staleSingle(1) } }, capConfig, opts);
  await first.converter.runCycle();
  assert.equal(first.client.calls.encode.length, 1);

  // Container restarts before the outcome is checked; ABS still says 126k
  const second = setup({ single: [{ ...item('s'), updatedAt: 2 }], details: { s: staleSingle(2) } }, capConfig, opts);
  await second.converter.runCycle();
  assert.equal(second.client.calls.encode.length, 0);
});

test('a failed encode clears the record so the book is retried', async () => {
  const { converter, client, failures } = setup({ single: [item('s')], details: { s: staleSingle(1) } }, capConfig);
  await converter.runCycle();
  assert.equal(converter.scanCache.get(ENCODED, 's'), 64);

  // Task finished but the file is untouched (encode failed in ABS). The
  // outcome check drops the record, so the same cycle's scan retries it.
  const deleted = [];
  const originalDelete = converter.scanCache.delete.bind(converter.scanCache);
  converter.scanCache.delete = (ns, id) => { deleted.push([ns, id]); originalDelete(ns, id); };
  await converter.runCycle();
  assert.deepEqual(deleted, [[ENCODED, 's']]);
  assert.equal(failures.entries.get('s').count, 1);
  assert.equal(client.calls.encode.length, 2);
  assert.equal(converter.scanCache.get(ENCODED, 's'), 64); // re-recorded by the retry
});

test('describeSourceBitrate flags a disagreeing Audiobookshelf value', () => {
  assert.equal(describeSourceBitrate({ bitrateKbps: 66, reportedKbps: 126 }), '66k (Audiobookshelf reports 126k)');
  assert.equal(describeSourceBitrate({ bitrateKbps: 64, reportedKbps: 66 }), '64k');
  assert.equal(describeSourceBitrate({ bitrateKbps: null, reportedKbps: null }), 'unknown');
});

test('log lines are labelled with library name and short id', async () => {
  const { converter, logs } = setup({ multi: [item('a')], details: { a: mp3s(2) } }, { libraryIds: ['lib-0123456789'] });
  converter.client.libraries = [{ id: 'lib-0123456789', name: 'Audiobooks' }];
  await converter.runCycle();
  const text = logs.join('\n');
  assert.match(text, /Libraries: \[Audiobooks lib-0123\]/);
  assert.match(text, /\[Audiobooks lib-0123\] Starting conversion: Book a/);
  assert.match(text, /\[Audiobooks lib-0123\] No multi-file|\[Audiobooks lib-0123\] Starting/);
  assert.equal(converter.pending.get('a').libraryId, 'lib-0123456789');
});

test('unknown library IDs are warned about; failed lookups fall back to short IDs and retry', async () => {
  const { converter, client, logs } = setup({}, { libraryIds: ['missing-library-id'] });
  client.libraries = new Error('down');
  await converter.runCycle();
  assert.match(logs.join('\n'), /Could not read library names/);
  assert.equal(converter.libraryLabel('missing-library-id'), 'missing-');
  client.libraries = [{ id: 'other', name: 'Other' }];
  await converter.runCycle();
  assert.match(logs.join('\n'), /library missing-library-id was not found/);
  assert.equal(converter.libraryLabel('missing-library-id'), 'missing-');
});

test('single-file summaries are reported per library', async () => {
  const done = (id) => [id, { updatedAt: 1, metadata: {}, files: [{ path: `/x/${id}.m4b`, codec: 'aac', bitrateKbps: 64, metaTags: {} }] }];
  const { converter, client, logs } = setup({ details: Object.fromEntries([done('a'), done('b')]) }, { libraryIds: ['L1', 'L2'], convertSingleFiles: true });
  client.libraries = [{ id: 'L1', name: 'One' }, { id: 'L2', name: 'Two' }];
  client.listItems = async (libraryId, kind, page) => (kind === 'single' && page === 0 ? [item(libraryId === 'L1' ? 'a' : 'b')] : []);
  await converter.runCycle();
  const text = logs.join('\n');
  assert.match(text, /\[One L1\] Single-file scan: checked 1 book/);
  assert.match(text, /\[Two L2\] Single-file scan: checked 1 book/);
});

test('progress is logged at 33% and 66% only, for books this converter started', async () => {
  // A stopped clock: no time has passed, so no ETA (covered by its own tests)
  const { converter, logs } = setup({ multi: [item('a'), item('b')], details: { a: mp3s(2), b: mp3s(2) } }, {}, null, fakeClock().now);
  await converter.runCycle();
  for (const p of [3, 32.9, 33, 40, 65, 70, 99, 100]) converter.reportProgress('a', p);
  converter.reportProgress('b', 80); // one jump past both milestones logs once
  converter.reportProgress('someone-elses-item', 50);
  const lines = logs.filter((l) => /Encoding: /.test(l));
  assert.deepEqual(lines, [
    '[Audiobooks lib] Encoding: Book a ███░░░░░░░ 33%',
    '[Audiobooks lib] Encoding: Book a ███████░░░ 66%',
    '[Audiobooks lib] Encoding: Book b ███████░░░ 66%',
  ]);
  assert.equal(progressBar(70), '███████░░░ 70%');
});

test('the encode outcome check rescans the item first, and survives a rescan error', async () => {
  const { converter, client, failures } = setup({ single: [item('s')], details: { s: staleSingle(1) } }, capConfig);
  await converter.runCycle();
  // ABS only shows the new 64k file after a rescan
  client.scanItem = async (id) => {
    client.calls.scan.push(id);
    client.getItemDetails = async () => ({ updatedAt: 2, metadata: {}, files: [{ path: '/x/a.m4b', codec: 'aac', bitrateKbps: 64, metaTags: {} }] });
  };
  await converter.runCycle();
  assert.deepEqual(client.calls.scan, ['s']);
  assert.equal(converter.pending.has('s'), false);
  assert.equal(failures.entries.has('s'), false);
  assert.equal(converter.scanCache.get(ENCODED, 's'), 64);

  const second = setup({ multi: [item('m')], details: { m: mp3s(2) } });
  await second.converter.runCycle();
  second.client.scanError = new Error('cannot rescan library-root item');
  second.client.listItems = async () => [];
  second.client.getItemDetails = async () => ({ updatedAt: 2, metadata: {}, files: [{ path: '/x/m.m4b', codec: 'aac', bitrateKbps: 64, metaTags: {} }] });
  await second.converter.runCycle();
  assert.equal(second.converter.pending.has('m'), false);
  assert.equal(second.failures.entries.has('m'), false);
});

// ABS has replaced the file: one 64k m4b
const encodedDetails = () => ({ updatedAt: 2, metadata: {}, files: [{ path: '/x/a.m4b', codec: 'aac', bitrateKbps: 64, metaTags: {} }] });

test('task_finished logs the completion right away, four lines per book in total', async () => {
  const { converter, client, logs } = setup({ single: [item('s')], details: { s: staleSingle(1) } }, capConfig);
  await converter.runCycle();
  converter.reportProgress('s', 40);
  converter.reportProgress('s', 90);
  client.getItemDetails = async () => encodedDetails();
  await converter.handleTaskFinished('s', { action: 'encode-m4b', isFinished: true });

  const bookLines = logs.filter((l) => /Book s/.test(l) && !/Single-file scan|Conversion cycle/.test(l));
  assert.equal(bookLines.length, 4);
  assert.match(bookLines[0], /Starting single-file conversion: Book s/);
  assert.match(bookLines[1], /Encoding: Book s .* 33%/);
  assert.match(bookLines[2], /Encoding: Book s .* 66%/);
  assert.match(bookLines[3], /Conversion completed: Book s/);
  assert.equal(converter.pending.has('s'), false);

  // The next cycle doesn't report it again
  client.listItems = async () => [];
  await converter.runCycle();
  assert.equal(logs.filter((l) => /Conversion completed/.test(l)).length, 1);
});

test('a cycle overlapping task_finished checks the outcome once', async () => {
  const { converter, client, logs } = setup({ multi: [item('a')], details: { a: mp3s(2) } });
  await converter.runCycle();
  client.listItems = async () => [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  client.getItemDetails = async () => { await gate; return encodedDetails(); };
  const fromSocket = converter.handleTaskFinished('a', {});
  const fromCycle = converter.runCycle();
  release();
  await Promise.all([fromSocket, fromCycle]);
  assert.equal(logs.filter((l) => /Conversion completed/.test(l)).length, 1);
});

test('task_finished ignores unknown items; a failed task is reported', async () => {
  const { converter, client, failures, logs } = setup({ multi: [item('a')], details: { a: mp3s(2) } });
  await converter.handleTaskFinished('nobody', {});
  await converter.runCycle();
  // ABS failed: the item still has its original two files
  await converter.handleTaskFinished('a', { isFailed: true, error: 'Failed to move m4b file' });
  assert.match(logs.join('\n'), /reported the encode of "Book a" as failed: Failed to move m4b file/);
  assert.equal(failures.entries.get('a').count, 1);
  assert.equal(converter.pending.has('a'), false);
  assert.equal(client.calls.encode.length, 1);
});

// ------------------------------------------------ embed completion, sizes, batch summary

const MB = 1024 ** 2;
/** Single m4b whose embedded title differs from ABS */
const untaggedM4b = (tagTitle = 'Old') => ({
  updatedAt: 1, metadata: { title: 'New' }, files: [{ path: '/x/a.m4b', codec: 'aac', bitrateKbps: 64, sizeBytes: 100 * MB, metaTags: { tagTitle, tagAlbum: tagTitle } }],
});

test('task_finished logs a metadata embed as done right away', async () => {
  const { converter, client, logs } = setup({ single: [item('e')], details: { e: untaggedM4b() } }, { embedMetadata: true });
  await converter.runCycle();
  converter.reportProgress('e', 40);
  converter.reportProgress('e', 70);
  // After the rescan ABS reads the new tags
  client.getItemDetails = async () => untaggedM4b('New');
  const batchDone = await converter.handleTaskFinished('e', { action: 'embed-metadata', isFinished: true });

  const bookLines = logs.filter((l) => /Book e/.test(l) && !/Single-file scan|Conversion cycle/.test(l));
  assert.equal(bookLines.length, 4);
  assert.match(bookLines[0], /Starting metadata embed: Book e/);
  assert.match(bookLines[1], /Embedding metadata: Book e .* 33%/);
  assert.match(bookLines[2], /Embedding metadata: Book e .* 66%/);
  assert.match(bookLines[3], /Metadata embedded: Book e \(updated: title, album\)/);
  assert.deepEqual(client.calls.scan, ['e']);
  assert.equal(converter.pending.has('e'), false);
  assert.equal(batchDone, true);

  // The next cycle neither reports nor re-checks it
  client.listItems = async () => [];
  await converter.runCycle();
  assert.equal(logs.filter((l) => /Metadata embedded/.test(l)).length, 1);
  assert.deepEqual(client.calls.scan, ['e']);
});

test('a failed embed reported by task_finished is logged and counted', async () => {
  const { converter, failures, logs } = setup({ single: [item('e')], details: { e: untaggedM4b() } }, { embedMetadata: true });
  await converter.runCycle();
  await converter.handleTaskFinished('e', { isFailed: true, error: 'ffmpeg exited with code 1' });
  const text = logs.join('\n');
  assert.match(text, /reported the metadata embed of "Book e" as failed: ffmpeg exited with code 1/);
  assert.match(text, /Metadata embed for "Book e" did not apply, still differs in: title, album/);
  assert.equal(failures.entries.get('e').count, 1);
  assert.equal(converter.pending.has('e'), false);
});

test('a cycle overlapping an embed task_finished checks it once', async () => {
  const { converter, client, logs } = setup({ single: [item('e')], details: { e: untaggedM4b() } }, { embedMetadata: true });
  await converter.runCycle();
  client.listItems = async () => [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  client.getItemDetails = async () => { await gate; return untaggedM4b('New'); };
  const fromSocket = converter.handleTaskFinished('e', {});
  const fromCycle = converter.runCycle();
  release();
  await Promise.all([fromSocket, fromCycle]);
  assert.equal(logs.filter((l) => /Metadata embedded/.test(l)).length, 1);
  assert.deepEqual(client.calls.scan, ['e']);
});

test('the completion line shows before and after file size and how long it took', async () => {
  const clock = fakeClock();
  const before = { updatedAt: 1, metadata: {}, files: [{ path: '/x/a.m4b', codec: 'aac', bitrateKbps: 128, sizeBytes: 400 * MB, metaTags: {} }] };
  const { converter, client, logs } = setup({ single: [item('s')], details: { s: before } }, capConfig, null, clock.now);
  await converter.runCycle();
  clock.advance(269);
  client.getItemDetails = async () => ({ updatedAt: 2, metadata: {}, files: [{ path: '/x/a.m4b', codec: 'aac', bitrateKbps: 64, sizeBytes: 200 * MB, metaTags: {} }] });
  await converter.handleTaskFinished('s', {});
  assert.ok(logs.includes(
    '[Audiobooks lib] Conversion completed: Book s (1 file(s), aac @ 128k -> aac @ 64k), 400.0 MB -> 200.0 MB, 50% smaller, took 4m 29s',
  ));
});

test('the completion line leaves sizes out when Audiobookshelf has none', async () => {
  const clock = fakeClock();
  const { converter, client, logs } = setup({ single: [item('s')], details: { s: staleSingle(1) } }, capConfig, null, clock.now);
  await converter.runCycle();
  clock.advance(45);
  client.getItemDetails = async () => encodedDetails();
  await converter.handleTaskFinished('s', {});
  assert.ok(logs.includes('[Audiobooks lib] Conversion completed: Book s (1 file(s), aac @ 126k -> aac @ 64k), took 45s'));
});

test('encode progress lines carry a linear ETA; embed lines do not', async () => {
  const clock = fakeClock();
  const { converter, logs } = setup(
    { single: [item('s'), item('e')], details: { s: staleSingle(1), e: untaggedM4b() } },
    { ...capConfig, embedMetadata: true }, null, clock.now,
  );
  await converter.runCycle();
  // Numbers from a real run: 33% after 94 s, 66% after 187 s
  clock.advance(94);
  converter.reportProgress('s', 33);
  clock.advance(93);
  converter.reportProgress('s', 66);
  converter.reportProgress('e', 50);
  const progress = logs.filter((l) => /(Encoding|Embedding metadata): /.test(l));
  assert.deepEqual(progress, [
    '[Audiobooks lib] Encoding: Book s ███░░░░░░░ 33% (~3m 11s left, ETA 12:04)',
    '[Audiobooks lib] Encoding: Book s ███████░░░ 66% (~1m 36s left, ETA 12:04)',
    '[Audiobooks lib] Embedding metadata: Book e ███░░░░░░░ 33%',
  ]);
});

test('the ETA uses the actual progress, not the milestone, and shows the date past midnight', async () => {
  const clock = fakeClock();
  const { converter, logs } = setup({ single: [item('s')], details: { s: staleSingle(1) } }, capConfig, null, clock.now);
  await converter.runCycle();
  // 50% after 2 h: logged as the 33% milestone, but 2 h left (not 4 h) → 16:00
  clock.advance(2 * 3600);
  converter.reportProgress('s', 50);
  assert.match(logs.at(-1), /33% \(~2h 0m left, ETA 16:00\)$/);
  // 66.7% at 22:00 (10 h in) → 5 h left, past midnight
  clock.advance(8 * 3600);
  converter.reportProgress('s', 200 / 3);
  assert.match(logs.at(-1), /66% \(~5h 0m left, ETA 2026-12-02 03:00\)$/);
});

test('one summary line once the last pending job of a batch finishes', async () => {
  const big = (id, kbps, size) => ({ updatedAt: 1, metadata: {}, files: [{ path: `/x/${id}.m4b`, codec: 'aac', bitrateKbps: kbps, sizeBytes: size, metaTags: {} }] });
  const { converter, client, logs } = setup(
    { single: [item('a'), item('b'), item('e')], details: { a: big('a', 128, 300 * MB), b: big('b', 128, 100 * MB), e: untaggedM4b() } },
    { ...capConfig, embedMetadata: true },
  );
  await converter.runCycle();
  assert.deepEqual(client.calls.encode.map((c) => c.id), ['a', 'b']);
  assert.deepEqual(client.calls.embed, ['e']);
  assert.equal(logs.some((l) => /All work finished/.test(l)), false);

  const done = { a: big('a', 64, 150 * MB), b: big('b', 64, 50 * MB), e: untaggedM4b('New') };
  client.getItemDetails = async (id) => done[id];
  assert.equal(await converter.handleTaskFinished('e', {}), false);
  assert.equal(await converter.handleTaskFinished('a', {}), false);
  assert.equal(logs.some((l) => /All work finished/.test(l)), false);
  assert.equal(await converter.handleTaskFinished('b', {}), true);
  assert.equal(logs.at(-1), 'All work finished: 2 converted (400.0 MB -> 200.0 MB, 50% smaller), 1 metadata embed(s), 0 failed');

  // Nothing new to do: an idle cycle logs no second summary
  client.listItems = async () => [];
  await converter.runCycle();
  assert.equal(logs.filter((l) => /All work finished/.test(l)).length, 1);
});

test('a batch resolved by the cycle is summarised at the end of that cycle; failures are counted', async () => {
  const { converter, client, logs } = setup({ multi: [item('a')], details: { a: mp3s(2) } });
  await converter.runCycle();
  // Still two files: the encode failed
  client.listItems = async () => [];
  await converter.runCycle();
  const summaryAt = logs.findIndex((l) => /All work finished/.test(l));
  assert.equal(logs[summaryAt], 'All work finished: 1 failed');
  assert.ok(summaryAt > logs.findLastIndex((l) => /Conversion cycle complete/.test(l)));
});

test('one conversion without sizes drops the size total from the summary', async () => {
  const sized = { updatedAt: 1, metadata: {}, files: [{ path: '/x/a.m4b', codec: 'aac', bitrateKbps: 128, sizeBytes: 300 * MB, metaTags: {} }] };
  const { converter, client, logs } = setup({ single: [item('a'), item('s')], details: { a: sized, s: staleSingle(1) } }, capConfig);
  await converter.runCycle();
  client.getItemDetails = async (id) => (id === 'a'
    ? { updatedAt: 2, metadata: {}, files: [{ path: '/x/a.m4b', codec: 'aac', bitrateKbps: 64, sizeBytes: 150 * MB, metaTags: {} }] }
    : encodedDetails());
  await converter.handleTaskFinished('a', {});
  await converter.handleTaskFinished('s', {});
  assert.equal(logs.at(-1), 'All work finished: 2 converted, 0 failed');
});
