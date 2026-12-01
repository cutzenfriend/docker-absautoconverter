'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const media = require('../src/media');

const cfg = (over = {}) => ({
  bitrateSource: false, bitrateKbps: 128, bitrateCapKbps: null, convertSingleFiles: false, convertNonM4b: false, ...over,
});

test('multiFileBitrate', () => {
  assert.equal(media.multiFileBitrate(cfg(), 320), 128); // fixed BITRATE
  assert.equal(media.multiFileBitrate(cfg({ bitrateCapKbps: 64 }), 128), 64);
  assert.equal(media.multiFileBitrate(cfg({ bitrateCapKbps: 64 }), 32), 32); // never upscale
  assert.equal(media.multiFileBitrate(cfg({ bitrateCapKbps: 64 }), null), 64);
  assert.equal(media.multiFileBitrate(cfg({ bitrateSource: true, bitrateKbps: null }), 96), 96);
  assert.equal(media.multiFileBitrate(cfg({ bitrateSource: true, bitrateKbps: null }), null), 128);
});

test('singleFileBitrate never exceeds the source', () => {
  assert.equal(media.singleFileBitrate(cfg({ bitrateCapKbps: 64 }), 128), 64);
  assert.equal(media.singleFileBitrate(cfg({ bitrateCapKbps: 64 }), 48), 48);
  assert.equal(media.singleFileBitrate(cfg({ bitrateCapKbps: 64 }), null), 64);
  assert.equal(media.singleFileBitrate(cfg({ bitrateKbps: null }), null), 128);
});

test('singleFileDecision', () => {
  const cap = cfg({ bitrateCapKbps: 64, convertSingleFiles: true });
  assert.equal(media.singleFileDecision(cap, { path: '/a/b.m4b', bitrateKbps: 70 }).convert, false); // within 10%
  assert.equal(media.singleFileDecision(cap, { path: '/a/b.m4b', bitrateKbps: 71 }).convert, true);
  const nonM4b = cfg({ convertNonM4b: true });
  assert.equal(media.singleFileDecision(nonM4b, { path: '/a/b.mp3', bitrateKbps: 32 }).convert, true);
  assert.equal(media.singleFileDecision(nonM4b, { path: '/a/b.M4B', bitrateKbps: 32 }).convert, false);
});

test('getMetadataDifferences ignores empty ABS fields', () => {
  const metadata = { title: 'Book', authors: [{ name: 'A' }], narrators: [], genres: [], series: [{ name: 'S', sequence: '2' }] };
  assert.deepEqual(
    media.getMetadataDifferences(metadata, { tagTitle: 'Book', tagArtist: 'A', tagAlbum: 'Book', tagGrouping: 'S #2' }),
    [],
  );
  assert.deepEqual(media.getMetadataDifferences(metadata, { tagTitle: 'Old', tagArtist: 'A', tagAlbum: 'Book' }), ['title', 'series']);
});

test('evaluateEncodeOutcome: multi-file', () => {
  const pending = { requestedKbps: 64 };
  assert.deepEqual(media.evaluateEncodeOutcome(pending, [{ path: '/x.m4b', bitrateKbps: 63 }]), { succeeded: true, bitrateMatched: true });
  assert.deepEqual(media.evaluateEncodeOutcome(pending, [{ path: '/x.m4b', bitrateKbps: 128 }]), { succeeded: true, bitrateMatched: false });
  assert.equal(media.evaluateEncodeOutcome(pending, [{}, {}]).succeeded, false);
});

test('evaluateEncodeOutcome: single-file', () => {
  const pending = { requestedKbps: 64, singleFile: true };
  assert.equal(media.evaluateEncodeOutcome(pending, [{ path: '/x.m4b', bitrateKbps: 65 }]).succeeded, true);
  assert.equal(media.evaluateEncodeOutcome(pending, [{ path: '/x.m4b', bitrateKbps: 128 }]).succeeded, false); // unchanged
  assert.equal(media.evaluateEncodeOutcome(pending, [{ path: '/x.mp3', bitrateKbps: 64 }]).succeeded, false);
});

test('summarizeAudioFiles', () => {
  assert.equal(media.summarizeAudioFiles([]), null);
  assert.deepEqual(
    media.summarizeAudioFiles([
      { path: '/lib/A/1.mp3', codec: 'mp3', bitrateKbps: 128, channels: 2 },
      { path: '/lib/A/2.mp3', codec: 'mp3', bitrateKbps: 192, channels: 2 },
    ]),
    { fileCount: 2, path: '/lib/A', codec: 'mp3', bitrate: '192k', channels: 2 },
  );
});

test('singleFileDecision never re-encodes a book this converter already encoded at target', () => {
  const cap = cfg({ bitrateCapKbps: 64, convertSingleFiles: true, convertNonM4b: true });
  const staleAbs = { path: '/a/b.m4b', bitrateKbps: 126 };
  assert.equal(media.singleFileDecision(cap, staleAbs).convert, true);
  const guarded = media.singleFileDecision(cap, staleAbs, 64);
  assert.equal(guarded.convert, false);
  assert.equal(guarded.alreadyEncoded, true);
  // Encoded at a higher bitrate than today's target (cap was lowered): re-encode is legitimate
  assert.equal(media.singleFileDecision(cfg({ bitrateCapKbps: 48, convertSingleFiles: true }), staleAbs, 64).convert, true);
});

test('alreadyEncoded', () => {
  assert.equal(media.alreadyEncoded(64, undefined), false);
  assert.equal(media.alreadyEncoded(64, 70), true); // within 10%
  assert.equal(media.alreadyEncoded(64, 71), false);
  assert.equal(media.alreadyEncoded(null, 128), true); // CONVERT_NON_M4B only: any earlier encode counts
  assert.equal(media.alreadyEncoded(64, '64'), false); // malformed entry is ignored
});
