'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Converter } = require('../src/converter');
const { FailureTracker } = require('../src/failures');
const { PAGE_SIZE } = require('../src/abs-client');

const httpError = (status) => Object.assign(new Error(`status ${status}`), { response: { status, data: { error: 'x' } } });

/** In-memory stand-in for AbsClient */
function fakeClient({ multi = [], single = [], details = {}, tasks } = {}) {
  const calls = { encode: [], embed: [], list: [] };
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
    async scanItem() {},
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

function setup(clientOptions, configOver = {}) {
  const logs = [];
  const log = (m) => logs.push(m);
  const config = {
    libraryIds: ['lib'], maxParallelConversions: 2, bitrateSource: false, bitrateKbps: 128, bitrateCapKbps: 64,
    codec: null, maxConversionFailures: 2, conversionLogPath: null, embedMetadata: false, convertSingleFiles: false,
    convertNonM4b: false, doNotMergeM4b: false, singleFileCheckBudget: 100, maxPendingEmbeds: 10, ...configOver,
  };
  const client = fakeClient(clientOptions);
  const failures = new FailureTracker({ path: null, maxFailures: config.maxConversionFailures, log });
  return { converter: new Converter({ config, client, failures, log }), client, failures, logs };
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
  assert.equal(converter.skippedM4b.get('a'), 1);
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
