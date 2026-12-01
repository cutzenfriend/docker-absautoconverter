'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { FailureTracker } = require('../src/failures');

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'abs-fail-')), 'failures.json');
const make = (file, logs = []) => new FailureTracker({ path: file, maxFailures: 2, log: (m) => logs.push(m) });

test('blocks after maxFailures and persists atomically', () => {
  const file = tmpFile();
  const tracker = make(file);
  tracker.record('li1', 'Book', 'k1');
  assert.equal(tracker.isBlocked('li1', 'k1'), false);
  tracker.record('li1', 'Book', 'k1');
  assert.equal(tracker.isBlocked('li1', 'k1'), true);
  assert.equal(fs.existsSync(file + '.tmp'), false);

  const reloaded = make(file);
  reloaded.load();
  assert.equal(reloaded.isBlocked('li1', 'k1'), true);
});

test('metadata change resets the count', () => {
  const tracker = make(tmpFile());
  tracker.record('li1', 'Book', 'k1');
  tracker.record('li1', 'Book', 'k1');
  assert.equal(tracker.isBlocked('li1', 'k2'), false);
  assert.equal(tracker.entries.has('li1'), false);
});

test('legacy entries get a baseline key instead of resetting', () => {
  const file = tmpFile();
  fs.writeFileSync(file, JSON.stringify({ li1: 5, li2: { title: 'T', count: 1 } }));
  const tracker = make(file);
  tracker.load();
  assert.equal(tracker.isBlocked('li1', 'k1'), true);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).li1.metadataKey, 'k1');
  assert.equal(tracker.isBlocked('li1', 'k2'), false); // edited later → reset
});

test('corrupt file is moved aside', () => {
  const file = tmpFile();
  fs.writeFileSync(file, '{"li1": {"cou');
  const logs = [];
  const tracker = make(file, logs);
  tracker.load();
  assert.equal(tracker.entries.size, 0);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.corrupt-')).length, 1);
  assert.match(logs.join('\n'), /unreadable/);
});

test('clear removes the entry', () => {
  const tracker = make(null);
  tracker.record('li1', 'Book', 'k1');
  tracker.clear('li1');
  assert.equal(tracker.isBlocked('li1', 'k1'), false);
});
