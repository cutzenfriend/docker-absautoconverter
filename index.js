'use strict';

const fs = require('fs');
const cron = require('node-cron');
const { loadConfig, describeConfig, ConfigError } = require('./src/config');
const { AbsClient } = require('./src/abs-client');
const { FailureTracker } = require('./src/failures');
const { ScanCache, scanFingerprint } = require('./src/scan-cache');
const { ProgressFeed } = require('./src/progress-feed');
const { Converter } = require('./src/converter');
const { log, formatTimestamp, describeError } = require('./src/log');

const HEARTBEAT_INTERVAL_MS = 30 * 1000;
const SHUTDOWN_GRACE_MS = 20 * 1000;

let config;
try {
  const loaded = loadConfig(process.env);
  config = loaded.config;
  describeConfig(config).forEach(log);
  loaded.warnings.forEach((w) => log(`Warning: ${w}`));
} catch (error) {
  if (error instanceof ConfigError) {
    log(error.message);
    process.exit(1);
  }
  throw error;
}

const failures = new FailureTracker({ path: config.failurePersistPath, maxFailures: config.maxConversionFailures, log });
failures.load();
const scanCache = new ScanCache({ path: config.scanCachePath, fingerprint: scanFingerprint(config), log });
scanCache.load();
const converter = new Converter({ config, client: new AbsClient(config), failures, scanCache, log });

const progressFeed = config.logProgress
  ? new ProgressFeed({
    domain: config.domain,
    token: config.token,
    log,
    onProgress: (itemId, pct) => converter.reportProgress(itemId, pct),
    // Resolve a finished encode or embed right away so its completion line
    // isn't deferred to the next cron cycle; after the batch summary, say
    // when the next cycle runs
    onFinished: (itemId, finishedTask) => {
      if (shuttingDown) return;
      converter.handleTaskFinished(itemId, finishedTask)
        .then((batchDone) => { if (batchDone) logNextRun(); })
        .catch((error) => log(`Error checking finished task for item ${itemId}: ${describeError(error)}`));
    },
  })
  : null;
if (progressFeed) progressFeed.start();

/** Start time of the running cycle, or null when idle. */
let cycleStartedAt = null;
/** Promise of the running cycle, so shutdown can wait for it. */
let currentCycle = null;
let shuttingDown = false;

/**
 * Run one cycle unless one is already running (single-flight), so a slow
 * cycle can never overlap the next scheduled one and start duplicate encodes.
 * @param {string} reason
 */
function runCycle(reason) {
  if (shuttingDown) return Promise.resolve();
  if (currentCycle) {
    log(`Previous cycle still running (started ${cycleStartedAt.toISOString()}), skipping ${reason} run`);
    return currentCycle;
  }
  cycleStartedAt = new Date();
  currentCycle = converter.runCycle()
    .catch((error) => log(`Unhandled error in conversion cycle: ${describeError(error)}`))
    .then(logNextRun)
    .finally(() => {
      cycleStartedAt = null;
      currentCycle = null;
      writeHeartbeat();
    });
  return currentCycle;
}

/**
 * Heartbeat for healthcheck.js: proves the event loop is alive and exposes
 * how long the current cycle has been running.
 */
function writeHeartbeat() {
  const data = {
    ts: Date.now(),
    cycleStartedAt: cycleStartedAt ? cycleStartedAt.getTime() : null,
    maxCycleMs: config.healthMaxCycleMinutes * 60 * 1000,
  };
  try {
    fs.writeFileSync(config.healthFile, JSON.stringify(data), 'utf8');
  } catch (error) {
    log(`Warning: failed to write health file ${config.healthFile}: ${error.message}`);
  }
}

writeHeartbeat();
const heartbeat = setInterval(writeHeartbeat, HEARTBEAT_INTERVAL_MS);

const task = cron.schedule(config.cronSetting, () => runCycle('scheduled'), { name: 'abs-autoconverter', noOverlap: true });
log('Scheduler started');

/** Log when the next scheduled cycle runs (local time, same format as log lines). */
function logNextRun() {
  if (shuttingDown) return;
  const next = task.getNextRun();
  if (next) log(`Next run: ${formatTimestamp(next)}`);
}
if (config.runOnStart) runCycle('startup');

/**
 * Stop scheduling, give a running cycle a short grace period, then exit.
 * Pending outcomes are in memory only; failure counts are already persisted,
 * and the scan cache is flushed here in case the cycle was cut short.
 * @param {string} signal
 */
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`${signal} received, shutting down`);
  task.stop();
  clearInterval(heartbeat);
  if (progressFeed) progressFeed.stop();
  if (currentCycle) {
    const timeout = new Promise((resolve) => setTimeout(resolve, SHUTDOWN_GRACE_MS).unref());
    await Promise.race([currentCycle, timeout]);
  }
  scanCache.flush();
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
