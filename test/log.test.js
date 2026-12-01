'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { formatTimestamp, formatClock, formatDuration } = require('../src/log');

test('formatDuration', () => {
  assert.equal(formatDuration(0), '0s');
  assert.equal(formatDuration(-5000), '0s');
  assert.equal(formatDuration(44_600), '45s');
  assert.equal(formatDuration(269_000), '4m 29s');
  assert.equal(formatDuration(59 * 60_000 + 59_600), '1h 0m');
  assert.equal(formatDuration(80 * 60_000), '1h 20m');
});

test('formatTimestamp and formatClock use local time; the clock adds the date on another day', () => {
  const noon = new Date(2026, 11, 1, 12, 4, 9);
  assert.equal(formatTimestamp(noon), '2026-12-01 12:04:09');
  assert.equal(formatClock(noon, noon), '12:04');
  assert.equal(formatClock(new Date(2026, 11, 2, 0, 15), noon), '2026-12-02 00:15');
});
