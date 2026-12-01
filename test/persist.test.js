'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadJson, saveJsonAtomic } = require('../src/persist');

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'abs-persist-')), 'state.json');

test('missing file or null path loads as null', () => {
  assert.equal(loadJson(tmpFile(), () => {}, 'x'), null);
  assert.equal(loadJson(null, () => {}, 'x'), null);
  assert.equal(saveJsonAtomic(null, {}, () => {}, 'x'), false);
});

test('non-object JSON is treated as corrupt', () => {
  const file = tmpFile();
  fs.writeFileSync(file, '[1,2]');
  const logs = [];
  assert.equal(loadJson(file, (m) => logs.push(m), 'state file'), null);
  assert.equal(fs.existsSync(file), false);
  assert.match(logs[0], /state file .* is unreadable \(not a JSON object\)/);
});

test('save failure is logged, not thrown', () => {
  const logs = [];
  const ok = saveJsonAtomic('/nonexistent-dir/x/state.json', { a: 1 }, (m) => logs.push(m), 'state');
  assert.equal(ok, false);
  assert.match(logs[0], /failed to save state/);
});
