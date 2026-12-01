'use strict';

/**
 * Container health check. Exits 0 when healthy, 1 otherwise.
 *
 * Unhealthy when the heartbeat file written by index.js is missing or older
 * than STALE_MS (event loop stuck / process wedged), or when a single cycle
 * has been running longer than HEALTH_MAX_CYCLE_MINUTES.
 */
const fs = require('fs');

const STALE_MS = 90 * 1000;
const file = process.env.HEALTH_FILE || '/tmp/abs-autoconverter-health.json';

function fail(reason) {
  console.error(`unhealthy: ${reason}`);
  process.exit(1);
}

let data;
try {
  data = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch (error) {
  fail(`cannot read ${file}: ${error.message}`);
}

const now = Date.now();
if (!data || typeof data.ts !== 'number' || now - data.ts > STALE_MS) fail('heartbeat is stale');
if (data.cycleStartedAt && now - data.cycleStartedAt > data.maxCycleMs) {
  fail(`cycle running for ${Math.round((now - data.cycleStartedAt) / 60000)} min`);
}
process.exit(0);
