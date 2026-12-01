'use strict';

const fs = require('fs');
const cron = require('node-cron');

class ConfigError extends Error {
  /** @param {string[]} errors */
  constructor(errors) {
    super('Invalid configuration:\n  - ' + errors.join('\n  - '));
    this.name = 'ConfigError';
    this.errors = errors;
  }
}

const TRUE_VALUES = ['true', '1', 'yes', 'on'];
const FALSE_VALUES = ['false', '0', 'no', 'off', ''];

/**
 * Parse and validate configuration from environment variables.
 *
 * Pure apart from reading TOKEN_FILE through `readFile`. All problems are
 * collected and thrown together as a ConfigError so a misconfigured container
 * reports everything in one start attempt.
 *
 * @param {Record<string, string | undefined>} env
 * @param {{ readFile?: (path: string) => string }} [deps]
 * @returns {{ config: object, warnings: string[] }}
 */
function loadConfig(env, { readFile = (p) => fs.readFileSync(p, 'utf8') } = {}) {
  const errors = [];
  const warnings = [];
  const raw = (name) => (env[name] == null ? '' : String(env[name]).trim());

  const bool = (name) => {
    const value = raw(name).toLowerCase();
    if (TRUE_VALUES.includes(value)) return true;
    if (FALSE_VALUES.includes(value)) return false;
    errors.push(`${name} must be true/false (got "${raw(name)}")`);
    return false;
  };

  const int = (name, fallback, min) => {
    const value = raw(name);
    if (value === '') return fallback;
    if (!/^\d+$/.test(value) || Number(value) < min) {
      errors.push(`${name} must be an integer >= ${min} (got "${value}")`);
      return fallback;
    }
    return Number(value);
  };

  // Accepts "64k", "64K" or "64"; returns kbps as a number
  const kbps = (name, value) => {
    const match = /^(\d+)k?$/i.exec(value);
    if (!match || Number(match[1]) <= 0) {
      errors.push(`${name} must be a bitrate like "64k" (got "${value}")`);
      return null;
    }
    return Number(match[1]);
  };

  const path = (name) => raw(name) || null;

  // DOMAIN
  const domain = raw('DOMAIN').replace(/\/+$/, '');
  if (!domain) {
    errors.push('DOMAIN is required');
  } else {
    try {
      const url = new URL(domain);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('protocol');
    } catch {
      errors.push(`DOMAIN must be an http(s) URL (got "${domain}")`);
    }
  }

  // LIBRARY_ID
  const libraryIds = raw('LIBRARY_ID').split(',').map((s) => s.trim()).filter(Boolean);
  if (libraryIds.length === 0) errors.push('LIBRARY_ID is required');

  // TOKEN / TOKEN_FILE
  let token = raw('TOKEN');
  const tokenFile = raw('TOKEN_FILE');
  if (token && tokenFile) errors.push('Set only one of TOKEN or TOKEN_FILE');
  if (!token && tokenFile) {
    try {
      token = readFile(tokenFile).trim();
      if (!token) errors.push(`TOKEN_FILE ${tokenFile} is empty`);
    } catch (error) {
      errors.push(`TOKEN_FILE ${tokenFile} could not be read: ${error.message}`);
    }
  }
  if (!token && !tokenFile) errors.push('TOKEN (or TOKEN_FILE) is required');

  // Schedule
  const cronSetting = raw('CRON_SETTING') || '20 * * * *';
  if (!cron.validate(cronSetting)) errors.push(`CRON_SETTING is not a valid cron expression (got "${cronSetting}")`);

  // Bitrate
  const bitrateRaw = raw('BITRATE') || '128k';
  const bitrateSource = bitrateRaw.toLowerCase() === 'source';
  const bitrateKbps = bitrateSource ? null : kbps('BITRATE', bitrateRaw);
  const bitrateCapKbps = raw('BITRATE_CAP') ? kbps('BITRATE_CAP', raw('BITRATE_CAP')) : null;

  const codec = raw('CODEC') || null;
  if (codec && !/^[a-z0-9_]+$/i.test(codec)) errors.push(`CODEC must be a codec name like "aac" (got "${codec}")`);

  let convertSingleFiles = bool('CONVERT_SINGLE_FILES');
  if (convertSingleFiles && bitrateSource && bitrateCapKbps == null) {
    convertSingleFiles = false;
    warnings.push('CONVERT_SINGLE_FILES has no effect with BITRATE=source and no BITRATE_CAP, disabling');
  }

  const config = {
    domain,
    libraryIds,
    token,
    cronSetting,
    runOnStart: bool('RUN_ON_START'),
    maxParallelConversions: int('MAX_PARALLEL_CONVERSIONS', 5, 1),
    bitrateSource,
    bitrateKbps,
    bitrateCapKbps,
    codec,
    maxConversionFailures: int('MAX_CONVERSION_FAILURES', 3, 1),
    failurePersistPath: path('FAILURE_PERSIST_PATH'),
    scanCachePath: path('SCAN_CACHE_PATH'),
    conversionLogPath: path('CONVERSION_LOG_PATH'),
    embedMetadata: bool('EMBED_METADATA'),
    logProgress: raw('LOG_PROGRESS') === '' ? true : bool('LOG_PROGRESS'),
    convertSingleFiles,
    convertNonM4b: bool('CONVERT_NON_M4B'),
    doNotMergeM4b: bool('DO_NOT_MERGE_M4B'),
    httpTimeoutMs: int('HTTP_TIMEOUT_MS', 30000, 1000),
    singleFileCheckBudget: int('SINGLE_FILE_CHECK_BUDGET', 500, 1),
    maxPendingEmbeds: int('MAX_PENDING_EMBEDS', 10, 1),
    healthMaxCycleMinutes: int('HEALTH_MAX_CYCLE_MINUTES', 180, 1),
    healthFile: path('HEALTH_FILE') || '/tmp/abs-autoconverter-health.json',
  };

  if (errors.length > 0) throw new ConfigError(errors);
  return { config: Object.freeze(config), warnings };
}

/**
 * Human-readable summary of the effective configuration, one line per
 * setting. The token is never included.
 * @param {object} config
 * @returns {string[]}
 */
function describeConfig(config) {
  const onOff = (v) => (v ? 'enabled' : 'disabled');
  const bitrate = config.bitrateSource ? 'source' : `${config.bitrateKbps}k`;
  return [
    `DOMAIN: ${config.domain}`,
    `LIBRARY_ID: ${config.libraryIds.join(', ')}`,
    `TZ: ${process.env.TZ || 'UTC (container default)'}`,
    `CRON_SETTING: ${config.cronSetting}${config.runOnStart ? ' (plus one run at startup)' : ''}`,
    `MAX_PARALLEL_CONVERSIONS: ${config.maxParallelConversions} (encodes only; metadata embeds don't use these slots)`,
    `MAX_PENDING_EMBEDS: ${config.maxPendingEmbeds} (Audiobookshelf runs embeds one at a time)`,
    `BITRATE: ${bitrate}${config.bitrateCapKbps ? `, BITRATE_CAP: ${config.bitrateCapKbps}k (lower of source and cap)` : ''}`,
    `CODEC: ${config.codec || 'Audiobookshelf default (aac)'}`,
    `MAX_CONVERSION_FAILURES: ${config.maxConversionFailures}`,
    `FAILURE_PERSIST_PATH: ${config.failurePersistPath || 'not set (failure counts reset on restart)'}`,
    `SCAN_CACHE_PATH: ${config.scanCachePath || 'not set (books are re-checked after every restart)'}`,
    `CONVERSION_LOG_PATH: ${config.conversionLogPath || 'not set (results only in container log)'}`,
    `CONVERT_SINGLE_FILES: ${onOff(config.convertSingleFiles)}, CONVERT_NON_M4B: ${onOff(config.convertNonM4b)}, EMBED_METADATA: ${onOff(config.embedMetadata)}, DO_NOT_MERGE_M4B: ${onOff(config.doNotMergeM4b)}`,
    `HTTP_TIMEOUT_MS: ${config.httpTimeoutMs}`,
    `LOG_PROGRESS: ${onOff(config.logProgress)}`,
    `SINGLE_FILE_CHECK_BUDGET: ${config.singleFileCheckBudget}`,
  ];
}

module.exports = { loadConfig, describeConfig, ConfigError };
