'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ScanCache, scanFingerprint, SINGLE_FILE, SKIPPED_M4B, ENCODED } = require('../src/scan-cache');

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'abs-scan-')), 'scan-cache.json');
const make = (file, fingerprint = 'f1', logs = []) => new ScanCache({ path: file, fingerprint, log: (m) => logs.push(m) });

test('round-trips both namespaces through disk atomically', () => {
  const file = tmpFile();
  const cache = make(file);
  cache.set(SINGLE_FILE, 'a', 1700000000000);
  cache.set(SKIPPED_M4B, 'b', 5);
  cache.flush();
  assert.equal(fs.existsSync(file + '.tmp'), false);

  const reloaded = make(file);
  reloaded.load();
  assert.equal(reloaded.isCurrent(SINGLE_FILE, 'a', 1700000000000), true);
  assert.equal(reloaded.isCurrent(SINGLE_FILE, 'a', 1700000000001), false);
  assert.equal(reloaded.get(SKIPPED_M4B, 'b'), 5);
  assert.equal(reloaded.get(SINGLE_FILE, 'b'), undefined);
});

test('flush writes only when something changed', () => {
  const file = tmpFile();
  const cache = make(file);
  cache.flush();
  assert.equal(fs.existsSync(file), false);
  cache.set(SINGLE_FILE, 'a', 1);
  cache.flush();
  const mtime = fs.statSync(file).mtimeMs;
  fs.utimesSync(file, 0, 0);
  cache.set(SINGLE_FILE, 'a', 1); // same value → not dirty
  cache.flush();
  assert.equal(fs.statSync(file).mtimeMs, 0);
  assert.ok(mtime > 0);
  cache.delete(SINGLE_FILE, 'a');
  cache.flush();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).singleFile, {});
});

test('a different fingerprint discards the file', () => {
  const file = tmpFile();
  const cache = make(file, 'old');
  cache.set(SINGLE_FILE, 'a', 1);
  cache.flush();
  const logs = [];
  const reloaded = make(file, 'new', logs);
  reloaded.load();
  assert.equal(reloaded.get(SINGLE_FILE, 'a'), undefined);
  assert.match(logs.join('\n'), /settings changed/);
  reloaded.flush(); // rewritten under the new fingerprint even though empty
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).fingerprint, 'new');
});

test('corrupt or unknown-version files start fresh', () => {
  const corrupt = tmpFile();
  fs.writeFileSync(corrupt, '{"version": 1, "sing');
  const logs = [];
  make(corrupt, 'f1', logs).load();
  assert.equal(fs.readdirSync(path.dirname(corrupt)).filter((f) => f.includes('.corrupt-')).length, 1);
  assert.match(logs.join('\n'), /unreadable/);

  const future = tmpFile();
  fs.writeFileSync(future, JSON.stringify({ version: 99, fingerprint: 'f1', singleFile: { a: 1 } }));
  const cache = make(future);
  cache.load();
  assert.equal(cache.get(SINGLE_FILE, 'a'), undefined);
});

test('without a path nothing touches disk', () => {
  const cache = make(null);
  cache.load();
  cache.set(SINGLE_FILE, 'a', 1);
  cache.flush();
  assert.equal(cache.get(SINGLE_FILE, 'a'), 1);
});

test('fingerprint changes with settings that affect skip decisions only', () => {
  const base = {
    bitrateSource: true, bitrateKbps: null, bitrateCapKbps: 64, codec: 'aac', convertSingleFiles: true,
    convertNonM4b: true, embedMetadata: true, doNotMergeM4b: false, maxParallelConversions: 5,
  };
  assert.equal(scanFingerprint(base), scanFingerprint({ ...base, maxParallelConversions: 2 }));
  assert.notEqual(scanFingerprint(base), scanFingerprint({ ...base, bitrateCapKbps: 48 }));
  assert.notEqual(scanFingerprint(base), scanFingerprint({ ...base, embedMetadata: false }));
});

test('encoded entries survive a settings change, the rest does not', () => {
  const file = tmpFile();
  const cache = make(file, 'old');
  cache.set(SINGLE_FILE, 'a', 1);
  cache.set(ENCODED, 'b', 64);
  cache.flush();
  const reloaded = make(file, 'new');
  reloaded.load();
  assert.equal(reloaded.get(SINGLE_FILE, 'a'), undefined);
  assert.equal(reloaded.get(ENCODED, 'b'), 64);
  reloaded.flush();
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.fingerprint, 'new');
  assert.deepEqual(saved.encoded, { b: 64 });
});

test('files from before the encoded namespace load cleanly', () => {
  const file = tmpFile();
  fs.writeFileSync(file, JSON.stringify({ version: 1, fingerprint: 'f1', singleFile: { a: 1 }, skippedM4b: {} }));
  const cache = make(file);
  cache.load();
  assert.equal(cache.get(SINGLE_FILE, 'a'), 1);
  assert.equal(cache.get(ENCODED, 'a'), undefined);
});
