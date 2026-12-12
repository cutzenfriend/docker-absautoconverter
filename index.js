const axios = require('axios');
const cron = require('node-cron');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function log(message) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const timestamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  console.log(`[${timestamp}] ${message}`);
}

// e.g. "1h 5m", "12m 30s", "45s"
function formatDuration(ms) {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const sec = totalSeconds % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${sec}s`;
  return `${sec}s`;
}

// e.g. "412.3 MB", "1.24 GB"
function formatBytes(bytes) {
  if (bytes >= 1e9) return (bytes / 1e9).toFixed(2) + ' GB';
  return (bytes / 1e6).toFixed(1) + ' MB';
}

// e.g. "548.2 MB -> 182.0 MB, 366.2 MB (67%) smaller"
function formatSizeChange(beforeBytes, afterBytes) {
  const diff = beforeBytes - afterBytes;
  const pct = beforeBytes > 0 ? Math.round(Math.abs(diff) / beforeBytes * 100) : 0;
  return `${formatBytes(beforeBytes)} -> ${formatBytes(afterBytes)}, ${formatBytes(Math.abs(diff))} (${pct}%) ${diff >= 0 ? 'smaller' : 'larger'}`;
}

var DOMAIN;
var LIBRARY_IDS;
var MAX_PARALLEL_CONVERSIONS;
var CRON_SETTING;
var TOKEN;
var BITRATE;
var MAX_CONVERSION_FAILURES;
var FAILURE_PERSIST_PATH;
var CODEC;
var EMBED_METADATA;
var BITRATE_CAP;
var CONVERSION_LOG_PATH;
var CONVERT_SINGLE_FILES;
var CONVERT_NON_M4B;
var RUN_ON_START;
var DO_NOT_MERGE_M4B;
var HTTP_TIMEOUT_MS;
var LOG_PROGRESS;
var PENDING_PERSIST_PATH;

if (process.env.TZ) {
  log('Timezone is set to: ' + process.env.TZ);
} else {
  process.env.TZ = 'Europe/Berlin';
}
if (process.env.DOMAIN) {
  log('DOMAIN is set to: ' + process.env.DOMAIN);
  DOMAIN = process.env.DOMAIN;
} else {
  log('DOMAIN is mandatory, exiting');
  process.exit();
}
if (process.env.LIBRARY_ID) {
  LIBRARY_IDS = process.env.LIBRARY_ID.split(',').map(s => s.trim());
  log('LIBRARY_IDS is set to: ' + LIBRARY_IDS.join(', '));
} else {
  log('LIBRARY_ID is mandatory, exiting');
  process.exit();
}
if (process.env.MAX_PARALLEL_CONVERSIONS) {
  MAX_PARALLEL_CONVERSIONS = parseInt(process.env.MAX_PARALLEL_CONVERSIONS);
  log('MAX_PARALLEL_CONVERSIONS is set to: ' + MAX_PARALLEL_CONVERSIONS);
} else {
  MAX_PARALLEL_CONVERSIONS = 5;
  log('MAX_PARALLEL_CONVERSIONS set to default 5');
}
if (process.env.CRON_SETTING) {
  log('CRON_SETTING is set to: ' + process.env.CRON_SETTING);
  CRON_SETTING = process.env.CRON_SETTING;
} else {
  CRON_SETTING = '20 * * * *';
  log('CRON_SETTING set to default (20 * * * *)');
}
if (['true', '1', 'yes'].includes(String(process.env.RUN_ON_START).toLowerCase())) {
  RUN_ON_START = true;
  log('RUN_ON_START is enabled');
} else {
  RUN_ON_START = false;
}
if (process.env.TOKEN) {
  log('TOKEN is set');
  TOKEN = process.env.TOKEN;
} else {
  log('TOKEN is mandatory, exiting');
  process.exit();
}
if (process.env.BITRATE) {
  BITRATE = process.env.BITRATE;
  if (BITRATE === 'source') {
    log('BITRATE mode: source (will match each item\'s original bitrate)');
  } else {
    log('BITRATE is set to: ' + BITRATE);
  }
} else {
  BITRATE = '128k';
  log('BITRATE set to default 128k');
}
if (process.env.CODEC) {
  CODEC = process.env.CODEC;
  log('CODEC is set to: ' + CODEC);
} else {
  CODEC = null;
  log('CODEC not set, using Audiobookshelf default (aac)');
}
if (process.env.BITRATE_CAP) {
  BITRATE_CAP = process.env.BITRATE_CAP;
  log('BITRATE_CAP is set to: ' + BITRATE_CAP + ' (will use lower of source bitrate and cap)');
} else {
  BITRATE_CAP = null;
}
if (process.env.MAX_CONVERSION_FAILURES) {
  MAX_CONVERSION_FAILURES = parseInt(process.env.MAX_CONVERSION_FAILURES);
  log('MAX_CONVERSION_FAILURES is set to: ' + MAX_CONVERSION_FAILURES);
} else {
  MAX_CONVERSION_FAILURES = 3;
  log('MAX_CONVERSION_FAILURES set to default 3');
}
if (process.env.FAILURE_PERSIST_PATH) {
  FAILURE_PERSIST_PATH = process.env.FAILURE_PERSIST_PATH;
  log('FAILURE_PERSIST_PATH is set to: ' + FAILURE_PERSIST_PATH);
} else {
  FAILURE_PERSIST_PATH = null;
  log('FAILURE_PERSIST_PATH not set, failure counts will reset on container restart');
}
// Encodes and embeds in flight, so their outcome is still checked after a
// restart. Defaults to pending.json next to the failures file.
if (process.env.PENDING_PERSIST_PATH) {
  PENDING_PERSIST_PATH = process.env.PENDING_PERSIST_PATH;
  log('PENDING_PERSIST_PATH is set to: ' + PENDING_PERSIST_PATH);
} else if (FAILURE_PERSIST_PATH) {
  PENDING_PERSIST_PATH = path.join(path.dirname(FAILURE_PERSIST_PATH), 'pending.json');
  log('PENDING_PERSIST_PATH set to default: ' + PENDING_PERSIST_PATH);
} else {
  PENDING_PERSIST_PATH = null;
}
if (process.env.CONVERSION_LOG_PATH) {
  CONVERSION_LOG_PATH = process.env.CONVERSION_LOG_PATH;
  log('CONVERSION_LOG_PATH is set to: ' + CONVERSION_LOG_PATH);
} else {
  CONVERSION_LOG_PATH = null;
  log('CONVERSION_LOG_PATH not set, conversion results will only appear in the container log');
}
if (['true', '1', 'yes'].includes(String(process.env.EMBED_METADATA).toLowerCase())) {
  EMBED_METADATA = true;
  log('EMBED_METADATA is enabled: single-file books whose embedded tags differ from Audiobookshelf will get their metadata embedded (quick embed, no backup)');
} else {
  EMBED_METADATA = false;
}
if (['true', '1', 'yes'].includes(String(process.env.CONVERT_SINGLE_FILES).toLowerCase())) {
  if (BITRATE === 'source' && !BITRATE_CAP) {
    CONVERT_SINGLE_FILES = false;
    log('CONVERT_SINGLE_FILES has no effect with BITRATE=source and no BITRATE_CAP, disabling');
  } else {
    CONVERT_SINGLE_FILES = true;
    log('CONVERT_SINGLE_FILES is enabled: single-file books above the target bitrate will be re-encoded');
  }
} else {
  CONVERT_SINGLE_FILES = false;
}
if (['true', '1', 'yes'].includes(String(process.env.CONVERT_NON_M4B).toLowerCase())) {
  CONVERT_NON_M4B = true;
  log('CONVERT_NON_M4B is enabled: single-file books that are not m4b will be converted regardless of bitrate');
} else {
  CONVERT_NON_M4B = false;
}
if (['true', '1', 'yes'].includes(String(process.env.DO_NOT_MERGE_M4B).toLowerCase())) {
  DO_NOT_MERGE_M4B = true;
  log('DO_NOT_MERGE_M4B is enabled: multi-file books containing m4b files will be skipped');
} else {
  DO_NOT_MERGE_M4B = false;
}
if (process.env.HTTP_TIMEOUT_MS) {
  HTTP_TIMEOUT_MS = parseInt(process.env.HTTP_TIMEOUT_MS);
  log('HTTP_TIMEOUT_MS is set to: ' + HTTP_TIMEOUT_MS);
} else {
  HTTP_TIMEOUT_MS = 60000;
}
if (['true', '1', 'yes'].includes(String(process.env.LOG_PROGRESS).toLowerCase())) {
  LOG_PROGRESS = true;
  log('LOG_PROGRESS is enabled: live encode progress and completions are read from the Audiobookshelf Socket.IO feed');
} else {
  LOG_PROGRESS = false;
}

// Every request authenticates via header, so the token never ends up in a
// URL (and from there in Audiobookshelf or reverse proxy access logs)
const headers = { Authorization: 'Bearer ' + TOKEN };
// Without a timeout a hanging request would stall the cycle forever
axios.defaults.timeout = HTTP_TIMEOUT_MS;
// Never follow redirects: on a 301/302 Node turns the encode POST into a GET,
// which ABS answers with item JSON, so the encode silently never starts.
// Fail loudly instead and say where DOMAIN should point.
axios.defaults.maxRedirects = 0;
axios.interceptors.response.use(undefined, (error) => {
  const status = error.response?.status;
  if (status >= 300 && status < 400) {
    const location = error.response.headers?.location;
    error.message += ` (Audiobookshelf redirected${location ? ` to ${location}` : ''}; set DOMAIN to the final URL)`;
  }
  return Promise.reject(error);
});

// Write via a temp file and rename, so a crash mid-write can't leave a
// truncated state file behind
function writeJsonAtomic(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

const failureCounts = new Map();

function loadFailureCounts() {
  if (!FAILURE_PERSIST_PATH) return;
  try {
    if (fs.existsSync(FAILURE_PERSIST_PATH)) {
      const data = JSON.parse(fs.readFileSync(FAILURE_PERSIST_PATH, 'utf8'));
      for (const [itemId, value] of Object.entries(data)) {
        // Files written before v1.6.3 stored a plain number instead of { title, count }
        failureCounts.set(itemId, typeof value === 'number' ? { title: null, count: value } : value);
      }
      log(`Loaded failure counts for ${failureCounts.size} item(s) from ${FAILURE_PERSIST_PATH}`);
    }
  } catch (error) {
    log('Warning: failed to load failure counts from ' + FAILURE_PERSIST_PATH + ': ' + error.message);
  }
}

function saveFailureCounts() {
  if (!FAILURE_PERSIST_PATH) return;
  try {
    writeJsonAtomic(FAILURE_PERSIST_PATH, Object.fromEntries(failureCounts));
  } catch (error) {
    log('Warning: failed to save failure counts to ' + FAILURE_PERSIST_PATH + ': ' + error.message);
  }
}

loadFailureCounts();

// Fingerprint of an item's metadata as listed by ABS. It only changes when
// the book is edited in Audiobookshelf, unlike updatedAt, which also moves
// when ABS rescans the files (e.g. after our own encode or embed).
function metadataKeyOf(metadata) {
  return crypto.createHash('sha1').update(JSON.stringify(metadata || {})).digest('hex').slice(0, 16);
}

function collectItems(obj, results = []) {
  if (Array.isArray(obj)) {
    obj.forEach(item => collectItems(item, results));
  } else if (obj && typeof obj === 'object') {
    if (obj.id && obj.media?.metadata?.title) {
      results.push({
        id: obj.id,
        title: obj.media.metadata.title,
        updatedAt: obj.updatedAt || null,
        isFile: !!obj.isFile,
        metadataKey: metadataKeyOf(obj.media.metadata),
      });
    }
    Object.values(obj).forEach(value => collectItems(value, results));
  }
  return results;
}

async function getItemDetails(itemId) {
  try {
    const response = await axios.get(`${DOMAIN}/api/items/${itemId}?expanded=1`, { headers });
    const audioFiles = response.data?.media?.audioFiles || [];
    return {
      updatedAt: response.data?.updatedAt || null,
      metadata: response.data?.media?.metadata || {},
      files: audioFiles.map(f => {
        const reportedKbps = f.bitRate ? Math.round(f.bitRate / 1000) : null;
        const sizeBytes = f.metadata?.size > 0 ? f.metadata.size : null;
        // ABS keeps the bitrate it read at the first scan, even after the file
        // was re-encoded, so a book converted to 64k can still show 126k and
        // would be re-encoded every cycle. Size over duration can't go stale;
        // it includes container overhead and cover art, so it only ever reads
        // a bit high, and the lower of both figures is the real one.
        const fromSizeKbps = sizeBytes && f.duration > 0 ? Math.round(sizeBytes * 8 / f.duration / 1000) : null;
        const bitrateKbps = reportedKbps && fromSizeKbps ? Math.min(reportedKbps, fromSizeKbps) : (reportedKbps || fromSizeKbps);
        return {
          path: f.metadata?.path || f.metadata?.filename || null,
          codec: f.codec || null,
          bitrateKbps,
          reportedKbps,
          sizeBytes,
          channels: f.channels || null,
          metaTags: f.metaTags || {},
        };
      }),
    };
  } catch (error) {
    log('Warning: failed to fetch audio info for item ' + itemId + ': ' + error.message);
    return null;
  }
}

async function getItemAudioInfo(itemId) {
  const details = await getItemDetails(itemId);
  return details ? details.files : null;
}

// Mirrors getFFMetadataObject() in Audiobookshelf: the tags ABS writes when
// embedding metadata, keyed by the field its scanner reads them back into.
// ABS skips empty values instead of clearing the tag, so fields without a
// value in ABS are not compared either.
function getExpectedTags(metadata) {
  return {
    tagTitle: metadata.title,
    tagArtist: (metadata.authors || []).map(a => a.name).join(', '),
    tagAlbum: (metadata.title || '') + (metadata.subtitle ? `: ${metadata.subtitle}` : ''),
    tagComposer: (metadata.narrators || []).join(', '),
    tagGenre: (metadata.genres || []).join('; '),
    tagDate: metadata.publishedYear,
    tagGrouping: (metadata.series || []).map(s => s.name + (s.sequence ? ` #${s.sequence}` : '')).join('; '),
  };
}

const TAG_LABELS = {
  tagTitle: 'title',
  tagArtist: 'author',
  tagAlbum: 'album',
  tagComposer: 'narrator',
  tagGenre: 'genre',
  tagDate: 'year',
  tagGrouping: 'series',
};

// Returns the labels of all fields whose embedded tag differs from ABS
function getMetadataDifferences(metadata, metaTags) {
  const differences = [];
  for (const [tag, expected] of Object.entries(getExpectedTags(metadata))) {
    const want = expected == null ? '' : String(expected).trim();
    if (!want) continue;
    const have = metaTags[tag] == null ? '' : String(metaTags[tag]).trim();
    if (want !== have) differences.push(TAG_LABELS[tag]);
  }
  return differences;
}

function summarizeAudioFiles(files) {
  if (!files || files.length === 0) return null;
  const first = files[0];
  const maxKbps = Math.max(...files.map(f => f.bitrateKbps || 0));
  return {
    fileCount: files.length,
    // For multi-file books log the containing folder, for single files the full path
    path: files.length === 1 ? first.path : (first.path ? first.path.substring(0, first.path.lastIndexOf('/')) : null),
    codec: first.codec,
    bitrate: maxKbps > 0 ? maxKbps + 'k' : null,
    channels: first.channels,
    // Only when ABS reports a size for every file, a partial sum would mislead
    totalBytes: files.every(f => f.sizeBytes) ? files.reduce((sum, f) => sum + f.sizeBytes, 0) : null,
  };
}

// e.g. "12 files, 412.3 MB" or "12 files, size unknown"
function describeFiles(files) {
  const summary = summarizeAudioFiles(files);
  if (!summary) return 'no audio files';
  const count = `${summary.fileCount} file${summary.fileCount === 1 ? '' : 's'}`;
  return `${count}, ${summary.totalBytes ? formatBytes(summary.totalBytes) : 'size unknown'}`;
}

function sourceBitrateOf(files) {
  if (!files || files.length === 0) return null;
  const maxKbps = Math.max(...files.map(f => f.bitrateKbps || 0));
  return maxKbps > 0 ? maxKbps + 'k' : null;
}

// Encodes and embeds we started, by item id, until their outcome is checked.
// Mirrored to PENDING_PERSIST_PATH, so after a restart (e.g. an image update)
// the outcome of work still running in ABS is checked instead of forgotten.
const pendingConversions = new Map();
const TRANSIENT_PENDING_FIELDS = ['resolving', 'progressStep'];

function savePending() {
  if (!PENDING_PERSIST_PATH) return;
  try {
    const data = {};
    for (const [itemId, pending] of pendingConversions) {
      data[itemId] = Object.fromEntries(Object.entries(pending).filter(([key]) => !TRANSIENT_PENDING_FIELDS.includes(key)));
    }
    writeJsonAtomic(PENDING_PERSIST_PATH, data);
  } catch (error) {
    log('Warning: failed to save pending conversions to ' + PENDING_PERSIST_PATH + ': ' + error.message);
  }
}

function loadPending() {
  if (!PENDING_PERSIST_PATH) return;
  try {
    if (!fs.existsSync(PENDING_PERSIST_PATH)) return;
    const data = JSON.parse(fs.readFileSync(PENDING_PERSIST_PATH, 'utf8'));
    for (const [itemId, pending] of Object.entries(data)) {
      if (pending && pending.title && pending.startedAt) pendingConversions.set(itemId, pending);
    }
    if (pendingConversions.size > 0) {
      log(`Resuming ${pendingConversions.size} conversion(s)/embed(s) started before the restart, their outcome is checked next cycle`);
    }
  } catch (error) {
    log('Warning: failed to load pending conversions from ' + PENDING_PERSIST_PATH + ': ' + error.message);
  }
}

function addPending(itemId, pending) {
  pendingConversions.set(itemId, pending);
  savePending();
}

// Totals of the current batch of work, logged once everything has finished
const batch = { converted: 0, embedded: 0, failed: 0, bytesBefore: 0, bytesAfter: 0 };

function removePending(itemId) {
  if (!pendingConversions.delete(itemId)) return;
  savePending();
  if (pendingConversions.size > 0) return;
  // A batch of one would just repeat that book's completion line
  if (batch.converted + batch.embedded + batch.failed > 1) {
    const sizeText = batch.bytesBefore > 0 ? ` (${formatSizeChange(batch.bytesBefore, batch.bytesAfter)})` : '';
    log(`All work finished: ${batch.converted} converted${sizeText}, ${batch.embedded} metadata embed(s), ${batch.failed} failed`);
  }
  Object.assign(batch, { converted: 0, embedded: 0, failed: 0, bytesBefore: 0, bytesAfter: 0 });
}

loadPending();

// Single-file items already checked and found to need nothing, mapped to the
// item's updatedAt at that time. Avoids re-fetching them every cycle, while
// an item changed in ABS (e.g. edited metadata) gets checked again.
const checkedSingleFileItems = new Map();
// Limit expanded item fetches per cycle so large libraries are scanned
// gradually instead of hammering the server in one go
const SINGLE_FILE_CHECK_BUDGET = 100;
// ABS runs metadata embeds one at a time in its own queue; cap how many of
// ours wait there so the queue doesn't fill up with a whole library
const MAX_PENDING_EMBEDS = 10;
// 100 items per page, so this covers libraries of up to 100,000 books
const MAX_PAGES = 1000;
// Multi-file books skipped by DO_NOT_MERGE_M4B. Counted into the library
// fetch limit so they can't fill the fetch window and starve the books behind
// them, and not re-fetched or re-logged every cycle. Resets on restart.
const skippedM4bItems = new Set();

function writeConversionLog(entry) {
  try {
    fs.appendFileSync(CONVERSION_LOG_PATH, JSON.stringify(entry) + '\n', 'utf8');
  } catch (error) {
    log('Warning: failed to write conversion log to ' + CONVERSION_LOG_PATH + ': ' + error.message);
  }
}

function recordFailure(itemId, title, metadataKey, kind = 'Conversion') {
  const previous = failureCounts.get(itemId);
  const count = (previous?.count || 0) + 1;
  failureCounts.set(itemId, { title, count, metadataKey: metadataKey || previous?.metadataKey || null });
  if (count >= MAX_CONVERSION_FAILURES) {
    log(`WARNING: ${kind} failed for "${title}" (${count}/${MAX_CONVERSION_FAILURES}) — item will be skipped until the book is edited in Audiobookshelf`);
  } else {
    log(`${kind} failed for "${title}" (${count}/${MAX_CONVERSION_FAILURES})`);
  }
  saveFailureCounts();
}

// A success means the item is fine again, so forget earlier failed attempts
function clearFailures(itemId) {
  if (failureCounts.delete(itemId)) saveFailureCounts();
}

// Whether an item has reached the failure limit. Editing the book in ABS
// (different metadataKey) resets its count, so a fixed book is retried
// without a restart. Entries without a key (written by older versions) take
// the current key as their baseline.
function isBlocked(item) {
  const entry = failureCounts.get(item.id);
  if (!entry) return false;
  if (item.metadataKey) {
    if (!entry.metadataKey) {
      entry.metadataKey = item.metadataKey;
      saveFailureCounts();
    } else if (entry.metadataKey !== item.metadataKey) {
      failureCounts.delete(item.id);
      saveFailureCounts();
      log(`Metadata changed for "${item.title}", failure count reset`);
      return false;
    }
  }
  return entry.count >= MAX_CONVERSION_FAILURES;
}

// Error text including ABS's response body (e.g. "Invalid audiobook: no audio tracks")
function describeError(error) {
  const body = error.response?.data;
  return typeof body === 'string' && body ? `${error.message}: ${body}` : error.message;
}

// Start an m4b encode. Returns whether ABS accepted it. A 4xx rejection counts
// as a failed attempt; timeouts, network errors and 5xx don't, so an ABS
// outage can't block books.
async function startEncode(item, bitrate) {
  const params = { bitrate };
  if (CODEC) params.codec = CODEC;
  try {
    await axios.post(`${DOMAIN}/api/tools/item/${item.id}/encode-m4b`, null, { headers, params });
    return true;
  } catch (error) {
    log(`Error starting conversion for ${item.title}: ${describeError(error)}`);
    const status = error.response?.status;
    const alreadyRunning = String(error.response?.data || '').includes('already processing');
    if (status >= 400 && status < 500 && !alreadyRunning) {
      recordFailure(item.id, item.title, item.metadataKey, 'Starting conversion');
    }
    return false;
  }
}

// Count a failed outcome check; give up after a few attempts so a broken
// item doesn't stay tracked forever
function retryOutcomeCheck(itemId, pending, what) {
  pending.checkAttempts = (pending.checkAttempts || 0) + 1;
  if (pending.checkAttempts >= 3) {
    log(`Warning: could not determine ${what} outcome for "${pending.title}", giving up`);
    removePending(itemId);
  }
}

// ABS doesn't re-read the tags after embedding, so the stored tags would still
// show the old values. Rescan the item first, then compare against ABS again.
async function checkEmbedOutcome(itemId, pending) {
  try {
    await axios.post(`${DOMAIN}/api/items/${itemId}/scan`, null, { headers });
  } catch (error) {
    log(`Warning: failed to rescan "${pending.title}" after metadata embed: ${error.message}`);
    retryOutcomeCheck(itemId, pending, 'metadata embed');
    return;
  }

  const details = await getItemDetails(itemId);
  if (details === null || details.files.length !== 1) {
    retryOutcomeCheck(itemId, pending, 'metadata embed');
    return;
  }

  const remaining = getMetadataDifferences(details.metadata, details.files[0].metaTags);
  if (remaining.length === 0) {
    log(`Metadata embedded: ${pending.title} (updated: ${pending.differences.join(', ')})`);
    checkedSingleFileItems.set(itemId, details.updatedAt);
    clearFailures(itemId);
    batch.embedded++;
    if (CONVERSION_LOG_PATH) {
      writeConversionLog({
        type: 'embed-metadata',
        title: pending.title,
        itemId,
        startedAt: pending.startedAt,
        finishedAt: new Date().toISOString(),
        updatedFields: pending.differences,
      });
    }
  } else {
    log(`Metadata embed for "${pending.title}" did not apply, still differs in: ${remaining.join(', ')}`);
    recordFailure(itemId, pending.title, pending.metadataKey, 'Metadata embed');
    batch.failed++;
  }
  removePending(itemId);
}

// ABS removes encode tasks from /api/tasks as soon as they end (success or
// failure), so the outcome cannot be read from the task list. Instead, once a
// task we started is no longer active, the item's file state tells the result:
// a successful encode replaces the audio files with a single m4b.
async function checkEncodeOutcome(itemId, pending) {
  // ABS doesn't rescan the item after an encode; its file watcher picks the
  // change up later (or never, if disabled). Rescan so the check sees the new
  // file. Items stored directly in the library folder can't be rescanned, so
  // an error here just means checking with what ABS has.
  try {
    await axios.post(`${DOMAIN}/api/items/${itemId}/scan`, null, { headers });
  } catch (error) {
    // Fall through
  }

  const files = await getItemAudioInfo(itemId);
  if (files === null) {
    retryOutcomeCheck(itemId, pending, 'conversion');
    return;
  }

  if (files.length === 0) {
    log(`Warning: "${pending.title}" has no audio files anymore, cannot determine conversion outcome`);
    removePending(itemId);
    return;
  }

  let succeeded;
  if (pending.singleFile) {
    // A single-file conversion keeps one file either way, so the outcome
    // shows in the result itself: it must be an m4b at (or below) the
    // requested bitrate — an unchanged file means the encode failed
    const actualKbps = files[0].bitrateKbps || 0;
    const requestedKbps = parseInt(pending.requestedBitrate) || 0;
    const resultPath = (files[0].path || '').toLowerCase();
    const isM4b = resultPath === '' || resultPath.endsWith('.m4b');
    succeeded = files.length === 1 && isM4b && requestedKbps > 0 && actualKbps > 0 && actualKbps <= requestedKbps * 1.1;
  } else {
    succeeded = files.length === 1;
  }

  if (succeeded) {
    const after = summarizeAudioFiles(files);
    const before = pending.before;
    const beforeText = before ? `${before.fileCount} file(s), ${before.codec || '?'} @ ${before.bitrate || '?'}` : 'unknown source';
    const finishedAt = new Date();
    const took = formatDuration(finishedAt.getTime() - Date.parse(pending.startedAt));
    let sizeText = '';
    if (before?.totalBytes && after.totalBytes) {
      sizeText = `, ${formatSizeChange(before.totalBytes, after.totalBytes)}`;
      batch.bytesBefore += before.totalBytes;
      batch.bytesAfter += after.totalBytes;
    }
    batch.converted++;
    log(`Conversion completed: ${pending.title} (${beforeText} -> ${after.codec || '?'} @ ${after.bitrate || '?'})${sizeText}, took ${took}`);

    // Verify the result matches the requested bitrate. Encoders never hit
    // the target exactly, so allow 10% (at least 8 kbps) deviation.
    let bitrateMatched = null;
    const requestedKbps = parseInt(pending.requestedBitrate);
    const actualKbps = after.bitrate ? parseInt(after.bitrate) : null;
    if (requestedKbps && actualKbps) {
      bitrateMatched = Math.abs(actualKbps - requestedKbps) <= Math.max(requestedKbps * 0.1, 8);
      if (!bitrateMatched) {
        log(`WARNING: "${pending.title}" was encoded at ${after.bitrate} but ${pending.requestedBitrate} was requested`);
      }
    }

    // The converted file is a new state, so let the next scan check it again
    if (pending.singleFile) checkedSingleFileItems.delete(itemId);
    clearFailures(itemId);

    if (CONVERSION_LOG_PATH) {
      writeConversionLog({
        type: 'encode',
        title: pending.title,
        itemId,
        startedAt: pending.startedAt,
        finishedAt: finishedAt.toISOString(),
        requestedBitrate: pending.requestedBitrate,
        bitrateMatched,
        before,
        after,
      });
    }
  } else {
    recordFailure(itemId, pending.title, pending.metadataKey);
    batch.failed++;
  }
  removePending(itemId);
}

// Check the outcome of one encode or embed we started. Both the cron cycle
// and the live progress feed (task_finished) can get here for the same item;
// the flag is set before the first await, so the second caller skips it.
async function resolvePending(itemId, pending) {
  if (pending.resolving) return;
  pending.resolving = true;
  try {
    if (pending.embed) await checkEmbedOutcome(itemId, pending);
    else await checkEncodeOutcome(itemId, pending);
  } finally {
    pending.resolving = false;
  }
}

async function processPendingConversions(activeItemIds, embedBusyItemIds) {
  for (const [itemId, pending] of [...pendingConversions]) {
    // Already resolved via task_finished since the snapshot was taken
    if (pendingConversions.get(itemId) !== pending) continue;
    // Queued embeds are not in the task list yet, so check the queue too
    if (pending.embed ? embedBusyItemIds.has(itemId) : activeItemIds.has(itemId)) continue; // still running
    await resolvePending(itemId, pending);
  }
}

// Process single-file books. Three independent opt-ins share this scan:
// CONVERT_SINGLE_FILES re-encodes books whose bitrate is more than 10% above
// the target (BITRATE_CAP if set, otherwise BITRATE); CONVERT_NON_M4B
// converts books that are not m4b regardless of bitrate; EMBED_METADATA
// embeds the ABS metadata into books that don't need a conversion but whose
// embedded tags differ. Encoding always uses min(source, target) so nothing
// gets upscaled. Conversions only use slots left over after the multi-file
// books; embeds don't take conversion slots. Returns the number of
// conversions and embeds started.
async function processSingleFileItems(slotsAvailable, activeItemIds, embedBusyItemIds) {
  const targetKbps = parseInt(BITRATE_CAP || BITRATE) || null;
  let checkBudget = SINGLE_FILE_CHECK_BUDGET;
  let started = 0;
  let embedsStarted = 0;
  let checkedThisCycle = 0;
  let embedsInFlight = [...pendingConversions.values()].filter(p => p.embed).length;
  const hasCapacity = () => slotsAvailable > 0 || (EMBED_METADATA && embedsInFlight < MAX_PENDING_EMBEDS);

  for (const libraryId of LIBRARY_IDS) {
    if (checkBudget <= 0 || !hasCapacity()) break;

    let page = 0;
    while (checkBudget > 0 && hasCapacity()) {
      // filter=tracks.c2luZ2xl is base64 for "single"
      const url = `${DOMAIN}/api/libraries/${libraryId}/items?limit=100&page=${page}&filter=tracks.c2luZ2xl`;
      let response;
      try {
        response = await axios.get(url, { headers });
      } catch (error) {
        log('Error fetching single-file items from library ' + libraryId + ': ' + error.message);
        break;
      }

      const items = collectItems(response.data);
      // Decide about the next page from what ABS returned, not from the
      // collected items: collectItems drops books without a title, and a
      // short page caused by that must not end the scan early
      const rawCount = Array.isArray(response.data?.results) ? response.data.results.length : items.length;
      const total = Number(response.data?.total);
      const hasMore = Number.isFinite(total) ? (page + 1) * 100 < total : rawCount >= 100;

      for (const item of items) {
        if (checkBudget <= 0 || !hasCapacity()) break;
        if (checkedSingleFileItems.has(item.id) && checkedSingleFileItems.get(item.id) === item.updatedAt) continue;
        if (activeItemIds.has(item.id) || embedBusyItemIds.has(item.id) || pendingConversions.has(item.id)) continue;
        if (isBlocked(item)) {
          log(`Single-file skip: ${item.title} — too many failed attempts`);
          checkedSingleFileItems.set(item.id, item.updatedAt);
          continue;
        }

        checkBudget--;
        checkedThisCycle++;
        const details = await getItemDetails(item.id);
        if (details === null) continue; // fetch failed, retry next cycle
        const files = details.files;
        if (files.length !== 1) {
          log(`Single-file skip: ${item.title} — item no longer has exactly one audio file`);
          checkedSingleFileItems.set(item.id, item.updatedAt);
          continue;
        }

        const codec = files[0].codec || 'unknown codec';
        const sourceKbps = files[0].bitrateKbps || 0;
        // ABS's own figure, if it's clearly off from the file size (see getItemDetails)
        const reported = files[0].reportedKbps;
        const staleText = reported && sourceKbps > 0 && reported > sourceKbps * 1.1 ? `, ABS reports ${reported}k` : '';
        const sourceText = (sourceKbps > 0 ? sourceKbps + 'k' : 'unknown') + staleText;
        const sizeText = files[0].sizeBytes ? `, ${formatBytes(files[0].sizeBytes)}` : '';
        const isM4b = (files[0].path || '').toLowerCase().endsWith('.m4b');

        const wantsFormat = CONVERT_NON_M4B && !isM4b;
        const wantsBitrate = CONVERT_SINGLE_FILES && targetKbps && sourceKbps > targetKbps * 1.1;
        if (wantsFormat || wantsBitrate) {
          if (slotsAvailable <= 0) continue; // no free slot, pick it up next cycle

          // min(source, target) so low-bitrate books never get upscaled; if the
          // source bitrate is unknown, fall back to the target (or 128k)
          const encodeKbps = sourceKbps > 0
            ? (targetKbps ? Math.min(sourceKbps, targetKbps) : sourceKbps)
            : (targetKbps || 128);
          const bitrate = encodeKbps + 'k';
          log(`Starting single-file conversion: ${item.title} (${codec} @ ${sourceText}${sizeText} -> m4b @ ${bitrate})`);
          if (await startEncode(item, bitrate)) {
            addPending(item.id, {
              title: item.title,
              metadataKey: item.metadataKey,
              startedAt: new Date().toISOString(),
              requestedBitrate: bitrate,
              before: summarizeAudioFiles(files),
              singleFile: true,
            });
            slotsAvailable--;
            started++;
          }
          continue;
        }

        const differences = EMBED_METADATA ? getMetadataDifferences(details.metadata, files[0].metaTags) : [];
        if (differences.length > 0) {
          if (item.isFile) {
            // ABS can't rescan items stored directly in the library folder,
            // so the embed could never be verified
            log(`Single-file skip: ${item.title} — metadata differs (${differences.join(', ')}) but the file is not in its own folder, so the embed can't be verified`);
            checkedSingleFileItems.set(item.id, item.updatedAt);
            continue;
          }
          if (embedsInFlight >= MAX_PENDING_EMBEDS) continue; // embed queue full, pick it up next cycle

          // backup=0 is ABS's "Quick Embed": tag the file in place without a backup copy
          log(`Starting metadata embed: ${item.title} (differs in: ${differences.join(', ')})`);
          try {
            await axios.post(`${DOMAIN}/api/tools/item/${item.id}/embed-metadata?backup=0`, null, { headers });
            addPending(item.id, {
              title: item.title,
              metadataKey: item.metadataKey,
              startedAt: new Date().toISOString(),
              embed: true,
              differences,
            });
            embedsInFlight++;
            embedsStarted++;
          } catch (error) {
            log('Error starting metadata embed for ' + item.title + ': ' + error.message);
          }
          continue;
        }

        const reasons = [];
        if (CONVERT_NON_M4B && isM4b) reasons.push('already m4b');
        if (CONVERT_SINGLE_FILES && targetKbps) reasons.push(sourceKbps > 0 ? `within target ${targetKbps}k (+10% tolerance)` : 'bitrate unknown');
        if (EMBED_METADATA) reasons.push('embedded tags match Audiobookshelf');
        log(`Single-file skip: ${item.title} (${codec} @ ${sourceText}) — ${reasons.join(', ')}, nothing to do`);
        checkedSingleFileItems.set(item.id, item.updatedAt);
      }

      // MAX_PAGES guards against a server that ignores `page`
      if (!hasMore || rawCount === 0 || page + 1 >= MAX_PAGES) break;
      page++;
    }
  }

  // Books already checked in earlier cycles are cached and skipped silently,
  // so a quiet cycle after the initial scan is expected
  if (checkedThisCycle > 0 || started > 0 || embedsStarted > 0) {
    const embedText = EMBED_METADATA ? `, ${embedsStarted} metadata embed(s)` : '';
    log(`Single-file scan: checked ${checkedThisCycle} book(s) this cycle, started ${started} conversion(s)${embedText}`);
  }

  return { started, embedsStarted };
}

async function getActiveConversions() {
  try {
    // include=queue also returns embeds waiting in ABS's metadata queue,
    // which only show up as tasks once they start running
    const response = await axios.get(`${DOMAIN}/api/tasks?include=queue`, { headers });
    const tasks = response.data?.tasks || [];
    const isRunning = t => !t.isFinished && !t.isFailed;
    const active = tasks.filter(t => t.action && t.action.includes('encode-m4b') && isRunning(t));
    const activeItemIds = new Set(active.map(t => t.data?.libraryItemId).filter(Boolean));
    const embedBusyItemIds = new Set([
      ...tasks.filter(t => t.action === 'embed-metadata' && isRunning(t)).map(t => t.data?.libraryItemId),
      ...(response.data?.queuedTaskData?.embedMetadata || []).map(d => d.libraryItemId),
    ].filter(Boolean));
    return { count: active.length, activeItemIds, embedBusyItemIds };
  } catch (error) {
    log('Warning: failed to fetch tasks, skipping this cycle: ' + error.message);
    return null;
  }
}

// Forget failure counts of books that were deleted from Audiobookshelf, so
// failures.json doesn't collect dead entries forever. Only a 404 counts as
// deleted; any other error keeps the entry. Books ABS merely marks as
// missing still exist and are kept.
async function pruneDeletedFailures() {
  let pruned = 0;
  for (const [itemId, entry] of [...failureCounts]) {
    try {
      await axios.get(`${DOMAIN}/api/items/${itemId}`, { headers });
    } catch (error) {
      if (error.response?.status !== 404) continue;
      failureCounts.delete(itemId);
      pruned++;
      log(`Forgot failure count of "${entry.title || itemId}", the book no longer exists in Audiobookshelf`);
    }
  }
  if (pruned > 0) saveFailureCounts();
}

async function start() {
  // Without the task list neither free slots nor "no longer active" can be
  // known, and guessing could start duplicate encodes, so wait for next cycle
  const tasks = await getActiveConversions();
  if (tasks === null) return;
  const { count: activeCount, activeItemIds, embedBusyItemIds } = tasks;

  // Determine the outcome of conversions we started
  await processPendingConversions(activeItemIds, embedBusyItemIds);
  await pruneDeletedFailures();

  let slotsAvailable = MAX_PARALLEL_CONVERSIONS - activeCount;
  log(`Active conversions: ${activeCount}, available slots: ${slotsAvailable}`);
  if (slotsAvailable <= 0) {
    log('No available conversion slots, skipping this cycle');
    return;
  }

  const blockedCount = [...failureCounts.values()].filter(f => f.count >= MAX_CONVERSION_FAILURES).length;
  let totalStarted = 0;

  for (const libraryId of LIBRARY_IDS) {
    if (slotsAvailable <= 0) break;

    const fetchLimit = slotsAvailable + activeItemIds.size + blockedCount + skippedM4bItems.size;
    const url = `${DOMAIN}/api/libraries/${libraryId}/items?limit=${fetchLimit}&page=0&filter=tracks.bXVsdGk%3D`;

    let response;
    try {
      response = await axios.get(url, { headers });
    } catch (error) {
      log('Error fetching library ' + libraryId + ': ' + error.message);
      continue;
    }

    const items = collectItems(response.data);
    if (items.length === 0) {
      log('No multi-file audiobooks found in library ' + libraryId);
      continue;
    }

    log('Found ' + items.length + ' multi-file audiobook(s) in library ' + libraryId);

    for (const item of items) {
      if (slotsAvailable <= 0) break;
      if (skippedM4bItems.has(item.id)) continue;

      if (activeItemIds.has(item.id)) {
        log('Skipping (already converting): ' + item.title);
        continue;
      }

      if (isBlocked(item)) {
        log(`Skipping (too many failures): ${item.title}`);
        continue;
      }

      const sourceFiles = await getItemAudioInfo(item.id);
      if (DO_NOT_MERGE_M4B) {
        // Without the file list we can't rule out m4b parts, so don't risk a merge
        if (sourceFiles === null) continue;
        if (sourceFiles.some(file => file.path?.toLowerCase().endsWith('.m4b'))) {
          log(`Skipping (contains an m4b file): ${item.title} (${describeFiles(sourceFiles)})`);
          skippedM4bItems.add(item.id);
          continue;
        }
      }
      const sourceBitrate = sourceBitrateOf(sourceFiles);

      let bitrate = BITRATE;
      if (BITRATE_CAP) {
        if (sourceBitrate) {
          const sourceKbps = parseInt(sourceBitrate);
          const capKbps = parseInt(BITRATE_CAP);
          bitrate = Math.min(sourceKbps, capKbps) + 'k';
          log(`Using ${bitrate} for: ${item.title} (source: ${sourceBitrate}, cap: ${BITRATE_CAP})`);
        } else {
          bitrate = BITRATE_CAP;
          log(`Could not determine source bitrate for: ${item.title}, falling back to cap ${BITRATE_CAP}`);
        }
      } else if (BITRATE === 'source') {
        if (sourceBitrate) {
          bitrate = sourceBitrate;
          log(`Using source bitrate ${bitrate} for: ${item.title}`);
        } else {
          bitrate = '128k';
          log(`Could not determine source bitrate for: ${item.title}, falling back to 128k`);
        }
      }

      log(`Starting conversion: ${item.title} (${sourceFiles ? describeFiles(sourceFiles) : 'file info unavailable'}, ${bitrate})`);
      // A rejected start doesn't use up a slot, so the next book can have it
      if (!(await startEncode(item, bitrate))) continue;
      addPending(item.id, {
        title: item.title,
        metadataKey: item.metadataKey,
        startedAt: new Date().toISOString(),
        requestedBitrate: bitrate,
        before: summarizeAudioFiles(sourceFiles),
      });
      slotsAvailable--;
      totalStarted++;
    }
  }

  let embedsStarted = 0;
  if (((CONVERT_SINGLE_FILES || CONVERT_NON_M4B) && slotsAvailable > 0) || EMBED_METADATA) {
    const result = await processSingleFileItems(slotsAvailable, activeItemIds, embedBusyItemIds);
    slotsAvailable -= result.started;
    totalStarted += result.started;
    embedsStarted = result.embedsStarted;
  }

  if (totalStarted === 0 && embedsStarted === 0 && pendingConversions.size === 0) {
    log('Conversion cycle complete: no audiobooks to convert');
  } else {
    const embedText = EMBED_METADATA ? `, ${embedsStarted} metadata embed(s)` : '';
    log(`Conversion cycle complete: ${totalStarted} conversion(s)${embedText} started`);
  }
}

// Live progress from Audiobookshelf's Socket.IO feed. ABS doesn't include
// progress in GET /api/tasks; encodes emit `task_progress` to admin sockets
// instead, and every task end is announced with `task_finished`. A socket logs
// in by emitting `auth` with the same API token used for REST. The feed is
// informational only: connection problems are logged once per outage and
// never affect the conversion cycles, which keep working without it.
const PROGRESS_MILESTONES = [25, 50, 75];

function reportProgress(itemId, progress) {
  const pending = pendingConversions.get(itemId);
  if (!pending || pending.embed || !Number.isFinite(progress)) return;
  // Updates can jump past several milestones at once; log only the highest
  const step = PROGRESS_MILESTONES.filter(m => progress >= m).pop() || 0;
  if (step <= (pending.progressStep || 0)) return;
  pending.progressStep = step;

  // Linear estimate from the time so far. Rough: parallel encodes speed up
  // when others finish, and moving the m4b into place comes after 100%.
  let etaText = '';
  const elapsedMs = Date.now() - Date.parse(pending.startedAt);
  if (elapsedMs > 0 && progress > 0 && progress < 100) {
    const remainingMs = elapsedMs * (100 - progress) / progress;
    const eta = new Date(Date.now() + remainingMs);
    const pad = (n) => String(n).padStart(2, '0');
    etaText = ` (~${formatDuration(remainingMs)} left, ETA ${pad(eta.getHours())}:${pad(eta.getMinutes())})`;
  }
  log(`Encoding: ${pending.title} — ${step}%${etaText}`);
}

// Resolve a finished encode or embed right away, so its completion line and
// conversion log entry appear when the book is done instead of next cycle
function handleTaskFinished(task) {
  const itemId = task?.data?.libraryItemId;
  const pending = itemId ? pendingConversions.get(itemId) : null;
  if (!pending) return;
  const isEmbedTask = task.action === 'embed-metadata';
  const isEncodeTask = String(task.action || '').includes('encode-m4b');
  if (pending.embed ? !isEmbedTask : !isEncodeTask) return;
  if (task.isFailed) {
    const what = pending.embed ? 'metadata embed' : 'encode';
    log(`Audiobookshelf reported the ${what} of "${pending.title}" as failed${task.error ? `: ${task.error}` : ''}`);
  }
  resolvePending(itemId, pending).catch(error => {
    log(`Error checking finished task for "${pending.title}": ${error.message}`);
  });
}

function startProgressFeed() {
  const { io } = require('socket.io-client');
  // ABS serves Socket.IO under its base path, so a DOMAIN like
  // https://host/audiobookshelf works behind a sub-path proxy too
  const url = new URL(DOMAIN);
  const socket = io(url.origin, {
    path: `${url.pathname.replace(/\/+$/, '')}/socket.io`,
    reconnectionDelay: 5000,
    reconnectionDelayMax: 60000,
  });
  let connectedOnce = false;
  let outageLogged = false;

  socket.on('connect', () => socket.emit('auth', TOKEN));
  socket.on('init', () => {
    if (!connectedOnce || outageLogged) log('Live progress: connected to Audiobookshelf');
    connectedOnce = true;
    outageLogged = false;
  });
  socket.on('auth_failed', (data) => {
    log(`WARNING: Live progress disabled: Audiobookshelf rejected the socket login (${data?.message || 'unknown reason'}). It needs an API key of an admin user`);
    socket.disconnect();
  });
  socket.on('connect_error', (error) => {
    if (outageLogged) return;
    outageLogged = true;
    log(`Live progress unavailable (${error.message}), retrying in the background`);
  });
  socket.on('disconnect', (reason) => {
    if (outageLogged || reason === 'io client disconnect') return;
    outageLogged = true;
    log(`Live progress connection lost (${reason}), reconnecting`);
  });
  socket.on('task_progress', (data) => {
    if (typeof data?.libraryItemId === 'string') reportProgress(data.libraryItemId, Number(data.progress));
  });
  socket.on('task_finished', handleTaskFinished);
}

// Never run two cycles at once: a slow cycle (large library, slow server)
// overlapping the next one could start duplicate encodes
let cycleRunning = false;

async function runCycle(reason) {
  if (cycleRunning) {
    log(`Previous cycle still running, skipping ${reason} run`);
    return;
  }
  cycleRunning = true;
  try {
    await start();
  } catch (error) {
    log('Unhandled error in conversion cycle: ' + error.message);
  } finally {
    cycleRunning = false;
  }
}

if (LOG_PROGRESS) startProgressFeed();
cron.schedule(CRON_SETTING, () => runCycle('scheduled'));
if (RUN_ON_START) runCycle('startup');
