'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig, ConfigError } = require('../src/config');

const base = { DOMAIN: 'https://abs.example.com/', LIBRARY_ID: 'lib1, lib2,', TOKEN: 'secret' };

test('defaults and normalisation', () => {
  const { config, warnings } = loadConfig(base);
  assert.equal(config.domain, 'https://abs.example.com');
  assert.deepEqual(config.libraryIds, ['lib1', 'lib2']);
  assert.equal(config.maxParallelConversions, 5);
  assert.equal(config.cronSetting, '20 * * * *');
  assert.equal(config.bitrateKbps, 128);
  assert.equal(config.bitrateSource, false);
  assert.equal(config.bitrateCapKbps, null);
  assert.equal(config.httpTimeoutMs, 30000);
  assert.equal(config.runOnStart, false);
  assert.equal(config.singleFileCheckBudget, 500);
  assert.equal(config.scanCachePath, null);
  assert.deepEqual(warnings, []);
  assert.ok(Object.isFrozen(config));
});

test('collects every error at once', () => {
  assert.throws(
    () => loadConfig({ MAX_PARALLEL_CONVERSIONS: 'abc', CRON_SETTING: 'nope', BITRATE: 'fast', RUN_ON_START: 'maybe' }),
    (error) => {
      assert.ok(error instanceof ConfigError);
      const text = error.errors.join('\n');
      for (const name of ['DOMAIN', 'LIBRARY_ID', 'TOKEN', 'MAX_PARALLEL_CONVERSIONS', 'CRON_SETTING', 'BITRATE', 'RUN_ON_START']) {
        assert.match(text, new RegExp(name));
      }
      return true;
    },
  );
});

test('rejects non-http DOMAIN, zero ints and odd codecs', () => {
  assert.throws(() => loadConfig({ ...base, DOMAIN: 'ftp://x' }), /DOMAIN/);
  assert.throws(() => loadConfig({ ...base, MAX_PARALLEL_CONVERSIONS: '0' }), /MAX_PARALLEL_CONVERSIONS/);
  assert.throws(() => loadConfig({ ...base, CODEC: 'aac&x=1' }), /CODEC/);
});

test('bitrate parsing', () => {
  assert.equal(loadConfig({ ...base, BITRATE: '64' }).config.bitrateKbps, 64);
  assert.equal(loadConfig({ ...base, BITRATE: '96K' }).config.bitrateKbps, 96);
  const source = loadConfig({ ...base, BITRATE: 'source', BITRATE_CAP: '64k' }).config;
  assert.equal(source.bitrateSource, true);
  assert.equal(source.bitrateKbps, null);
  assert.equal(source.bitrateCapKbps, 64);
});

test('booleans are strict', () => {
  const { config } = loadConfig({ ...base, EMBED_METADATA: 'YES', CONVERT_NON_M4B: 'on', DO_NOT_MERGE_M4B: '0' });
  assert.equal(config.embedMetadata, true);
  assert.equal(config.convertNonM4b, true);
  assert.equal(config.doNotMergeM4b, false);
});

test('CONVERT_SINGLE_FILES is disabled with source bitrate and no cap', () => {
  const { config, warnings } = loadConfig({ ...base, BITRATE: 'source', CONVERT_SINGLE_FILES: 'true' });
  assert.equal(config.convertSingleFiles, false);
  assert.equal(warnings.length, 1);
});

test('TOKEN_FILE', () => {
  const { TOKEN: _omit, ...noToken } = base;
  const { config } = loadConfig({ ...noToken, TOKEN_FILE: '/run/secrets/t' }, { readFile: () => ' abc\n' });
  assert.equal(config.token, 'abc');
  assert.throws(() => loadConfig({ ...base, TOKEN_FILE: '/x' }, { readFile: () => 'abc' }), /only one/);
  assert.throws(
    () => loadConfig({ ...noToken, TOKEN_FILE: '/x' }, { readFile: () => { throw new Error('ENOENT'); } }),
    /could not be read/,
  );
});

test('SCAN_CACHE_PATH is read and described', () => {
  const { describeConfig } = require('../src/config');
  const { config } = loadConfig({ ...base, SCAN_CACHE_PATH: '/data/scan-cache.json' });
  assert.equal(config.scanCachePath, '/data/scan-cache.json');
  assert.ok(describeConfig(config).includes('SCAN_CACHE_PATH: /data/scan-cache.json'));
});

test('describeConfig shows that embeds have their own limit, separate from conversion slots', () => {
  const { describeConfig } = require('../src/config');
  const lines = describeConfig(loadConfig({ ...base, MAX_PENDING_EMBEDS: '4' }).config);
  assert.ok(lines.some((l) => /^MAX_PARALLEL_CONVERSIONS: \d+ \(encodes only/.test(l)));
  assert.ok(lines.includes('MAX_PENDING_EMBEDS: 4 (Audiobookshelf runs embeds one at a time)'));
});

test('LOG_PROGRESS defaults to on and can be disabled', () => {
  assert.equal(loadConfig(base).config.logProgress, true);
  assert.equal(loadConfig({ ...base, LOG_PROGRESS: 'false' }).config.logProgress, false);
  assert.throws(() => loadConfig({ ...base, LOG_PROGRESS: 'sometimes' }), /LOG_PROGRESS/);
});
