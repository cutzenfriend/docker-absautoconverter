'use strict';

/** Re-encode single files only when more than this far above target */
const SINGLE_FILE_TOLERANCE = 1.1;
/** Default when neither source nor target bitrate is known */
const FALLBACK_KBPS = 128;

/**
 * Highest known bitrate across an item's audio files, in kbps.
 * @param {Array<{ bitrateKbps: number | null }>} files
 * @returns {number | null}
 */
function sourceKbpsOf(files) {
  if (!files || files.length === 0) return null;
  const max = Math.max(...files.map((f) => f.bitrateKbps || 0));
  return max > 0 ? max : null;
}

/**
 * Total size of an item's audio files in bytes, or null if any size is unknown
 * (a partial total would make the before/after comparison misleading).
 * @param {Array<{ sizeBytes?: number | null }>} files
 * @returns {number | null}
 */
function totalSizeBytes(files) {
  if (!files || files.length === 0) return null;
  let total = 0;
  for (const f of files) {
    if (!(f.sizeBytes > 0)) return null;
    total += f.sizeBytes;
  }
  return total;
}

const SIZE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

/**
 * Human-readable size with 1024-based units, e.g. 412.3 MB.
 * @param {number} bytes
 * @returns {string}
 */
function formatBytes(bytes) {
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < SIZE_UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  return unit === 0 ? `${value} B` : `${value.toFixed(1)} ${SIZE_UNITS[unit]}`;
}

/**
 * Size change for the completion line, e.g. "412.3 MB -> 206.1 MB, 50% smaller".
 * @param {number | null | undefined} beforeBytes
 * @param {number | null | undefined} afterBytes
 * @returns {string | null} null when either size is unknown
 */
function describeSizeChange(beforeBytes, afterBytes) {
  if (!(beforeBytes > 0) || !(afterBytes > 0)) return null;
  const pct = Math.round((1 - afterBytes / beforeBytes) * 100);
  let change;
  if (pct > 0) change = `${pct}% smaller`;
  else if (pct < 0) change = `${-pct}% larger`;
  else change = 'about the same size';
  return `${formatBytes(beforeBytes)} -> ${formatBytes(afterBytes)}, ${change}`;
}

/**
 * Compact before/after description of an item's audio files.
 * @param {Array<{ path: string | null, codec: string | null, bitrateKbps: number | null, sizeBytes?: number | null, channels: number | null }>} files
 */
function summarizeAudioFiles(files) {
  if (!files || files.length === 0) return null;
  const first = files[0];
  const kbps = sourceKbpsOf(files);
  return {
    fileCount: files.length,
    // For multi-file books log the containing folder, for single files the full path
    path: files.length === 1 ? first.path : (first.path ? first.path.substring(0, first.path.lastIndexOf('/')) : null),
    codec: first.codec,
    bitrate: kbps ? `${kbps}k` : null,
    sizeBytes: totalSizeBytes(files),
    channels: first.channels,
  };
}

/** @param {string | null} path */
const isM4bPath = (path) => (path || '').toLowerCase().endsWith('.m4b');

/**
 * Target bitrate used to decide whether a single file needs re-encoding:
 * BITRATE_CAP if set, otherwise BITRATE (null for BITRATE=source).
 * @param {{ bitrateCapKbps: number | null, bitrateKbps: number | null }} config
 */
function singleFileTargetKbps(config) {
  return config.bitrateCapKbps || config.bitrateKbps || null;
}

/**
 * Bitrate for a multi-file merge.
 * - BITRATE_CAP: lower of source and cap (cap if source unknown)
 * - BITRATE=source: source (128k if unknown)
 * - otherwise: BITRATE
 * @param {{ bitrateSource: boolean, bitrateKbps: number | null, bitrateCapKbps: number | null }} config
 * @param {number | null} sourceKbps
 * @returns {number}
 */
function multiFileBitrate(config, sourceKbps) {
  if (config.bitrateCapKbps) return sourceKbps ? Math.min(sourceKbps, config.bitrateCapKbps) : config.bitrateCapKbps;
  if (config.bitrateSource) return sourceKbps || FALLBACK_KBPS;
  return config.bitrateKbps;
}

/**
 * Bitrate for a single-file re-encode: never above the source, so nothing is
 * upscaled; target (or 128k) when the source bitrate is unknown.
 * @param {{ bitrateKbps: number | null, bitrateCapKbps: number | null }} config
 * @param {number | null} sourceKbps
 * @returns {number}
 */
function singleFileBitrate(config, sourceKbps) {
  const target = singleFileTargetKbps(config);
  if (sourceKbps) return target ? Math.min(sourceKbps, target) : sourceKbps;
  return target || FALLBACK_KBPS;
}

/**
 * True if this converter already encoded the book at or below the current
 * target (+10%), so encoding it again could only lose quality. With no
 * bitrate target (CONVERT_NON_M4B only), any earlier encode counts.
 * @param {number | null} targetKbps
 * @param {number | null | undefined} encodedKbps kbps recorded when we encoded it
 */
function alreadyEncoded(targetKbps, encodedKbps) {
  if (typeof encodedKbps !== 'number' || encodedKbps <= 0) return false;
  return !targetKbps || encodedKbps <= targetKbps * SINGLE_FILE_TOLERANCE;
}

/**
 * Decide what to do with a single-file book.
 * A book this converter already encoded at or below target is never
 * converted again, whatever bitrate Audiobookshelf reports for it.
 * @param {object} config
 * @param {{ path: string | null, bitrateKbps: number | null }} file
 * @param {number | null} [encodedKbps] kbps recorded when this converter encoded the book
 * @returns {{ convert: boolean, isM4b: boolean, targetKbps: number | null, alreadyEncoded: boolean }}
 */
function singleFileDecision(config, file, encodedKbps = null) {
  const targetKbps = singleFileTargetKbps(config);
  const sourceKbps = file.bitrateKbps || 0;
  const isM4b = isM4bPath(file.path);
  const done = alreadyEncoded(targetKbps, encodedKbps);
  const wantsFormat = config.convertNonM4b && !isM4b;
  const wantsBitrate = !!(config.convertSingleFiles && targetKbps && sourceKbps > targetKbps * SINGLE_FILE_TOLERANCE);
  return { convert: !done && (wantsFormat || wantsBitrate), isM4b, targetKbps, alreadyEncoded: done };
}

// Mirrors getFFMetadataObject() in Audiobookshelf: the tags ABS writes when
// embedding metadata, keyed by the field its scanner reads them back into.
const TAG_LABELS = {
  tagTitle: 'title',
  tagArtist: 'author',
  tagAlbum: 'album',
  tagComposer: 'narrator',
  tagGenre: 'genre',
  tagDate: 'year',
  tagGrouping: 'series',
};

/** @param {object} metadata expanded ABS book metadata */
function getExpectedTags(metadata) {
  return {
    tagTitle: metadata.title,
    tagArtist: (metadata.authors || []).map((a) => a.name).join(', '),
    tagAlbum: (metadata.title || '') + (metadata.subtitle ? `: ${metadata.subtitle}` : ''),
    tagComposer: (metadata.narrators || []).join(', '),
    tagGenre: (metadata.genres || []).join('; '),
    tagDate: metadata.publishedYear,
    tagGrouping: (metadata.series || []).map((s) => s.name + (s.sequence ? ` #${s.sequence}` : '')).join('; '),
  };
}

/**
 * Labels of fields whose embedded tag differs from ABS. ABS skips empty
 * values instead of clearing the tag, so empty ABS fields are not compared.
 * @param {object} metadata
 * @param {Record<string, unknown>} metaTags
 * @returns {string[]}
 */
function getMetadataDifferences(metadata, metaTags) {
  const differences = [];
  for (const [tag, expected] of Object.entries(getExpectedTags(metadata || {}))) {
    const want = expected == null ? '' : String(expected).trim();
    if (!want) continue;
    const have = metaTags[tag] == null ? '' : String(metaTags[tag]).trim();
    if (want !== have) differences.push(TAG_LABELS[tag]);
  }
  return differences;
}

/**
 * Evaluate an encode once its task is no longer active.
 * ABS drops finished tasks from /api/tasks, so success is read from the
 * item's files: multi-file → exactly one file now; single-file → one m4b at
 * or below the requested bitrate (+10%).
 * @param {{ singleFile?: boolean, requestedKbps: number }} pending
 * @param {Array<{ path: string | null, bitrateKbps: number | null }>} files
 * @returns {{ succeeded: boolean, bitrateMatched: boolean | null }}
 */
function evaluateEncodeOutcome(pending, files) {
  let succeeded;
  if (pending.singleFile) {
    const actual = (files[0] && files[0].bitrateKbps) || 0;
    const path = (files[0] && files[0].path) || '';
    const isM4b = path === '' || isM4bPath(path);
    succeeded = files.length === 1 && isM4b && pending.requestedKbps > 0 && actual > 0
      && actual <= pending.requestedKbps * SINGLE_FILE_TOLERANCE;
  } else {
    succeeded = files.length === 1;
  }

  // Encoders never hit the target exactly: allow 10% (at least 8 kbps)
  let bitrateMatched = null;
  const actualKbps = sourceKbpsOf(files);
  if (succeeded && pending.requestedKbps && actualKbps) {
    bitrateMatched = Math.abs(actualKbps - pending.requestedKbps) <= Math.max(pending.requestedKbps * 0.1, 8);
  }
  return { succeeded, bitrateMatched };
}

module.exports = {
  SINGLE_FILE_TOLERANCE,
  sourceKbpsOf,
  summarizeAudioFiles,
  totalSizeBytes,
  formatBytes,
  describeSizeChange,
  isM4bPath,
  singleFileTargetKbps,
  multiFileBitrate,
  singleFileBitrate,
  alreadyEncoded,
  singleFileDecision,
  getMetadataDifferences,
  evaluateEncodeOutcome,
};
