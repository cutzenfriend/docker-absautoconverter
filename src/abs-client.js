'use strict';

const crypto = require('crypto');
const axios = require('axios');

const PAGE_SIZE = 100;

/** ABS list filters are `<group>.<base64 value>` */
const tracksFilter = (value) => 'tracks.' + Buffer.from(value).toString('base64');

/**
 * Stable key for an item's metadata as returned by the library list endpoint.
 * Changes whenever the user edits the book's metadata in Audiobookshelf; used
 * to reset failure counts after a fix.
 * @param {object} metadata
 * @returns {string}
 */
function metadataKey(metadata) {
  return crypto.createHash('sha1').update(JSON.stringify(metadata || {})).digest('hex').slice(0, 16);
}

/**
 * Effective bitrate of an Audiobookshelf audio file, in kbps.
 *
 * ABS's stored `bitRate` can be stale: it has reported 126k for files already
 * re-encoded to 64k, which made the single-file scan re-encode them every
 * cycle. The file's average rate (size × 8 / duration) includes cover art and
 * container overhead, so it is never below the real audio bitrate; taking the
 * lower of the two only ever corrects an over-report.
 * @param {{ bitRate?: number, duration?: number, metadata?: { size?: number } }} f ABS audioFile
 * @returns {{ bitrateKbps: number | null, reportedKbps: number | null }}
 */
function fileBitrateKbps(f) {
  const reported = f.bitRate > 0 ? f.bitRate / 1000 : null;
  const size = f.metadata && f.metadata.size;
  const averaged = size > 0 && f.duration > 0 ? (size * 8) / f.duration / 1000 : null;
  const known = [reported, averaged].filter((v) => v != null);
  return {
    bitrateKbps: known.length > 0 ? Math.round(Math.min(...known)) : null,
    reportedKbps: reported != null ? Math.round(reported) : null,
  };
}

/**
 * Thin wrapper around the Audiobookshelf HTTP API. Every request uses Bearer
 * auth from a single axios instance with a timeout, so the token never
 * appears in a URL.
 */
class AbsClient {
  /**
   * @param {{ domain: string, token: string, httpTimeoutMs: number }} config
   * @param {import('axios').AxiosInstance} [http] injectable for tests
   */
  constructor(config, http) {
    this.http = http || axios.create({
      baseURL: config.domain,
      timeout: config.httpTimeoutMs,
      headers: { Authorization: `Bearer ${config.token}` },
    });
  }

  /**
   * Active encode tasks plus embeds that are running or queued.
   * @returns {Promise<{ activeCount: number, activeItemIds: Set<string>, embedBusyItemIds: Set<string> }>}
   */
  async getTasks() {
    // include=queue also returns embeds waiting in ABS's metadata queue,
    // which only show up as tasks once they start running
    const { data } = await this.http.get('/api/tasks', { params: { include: 'queue' } });
    const tasks = (data && data.tasks) || [];
    const isRunning = (t) => !t.isFinished && !t.isFailed;
    const active = tasks.filter((t) => t.action && t.action.includes('encode-m4b') && isRunning(t));
    return {
      activeCount: active.length,
      activeItemIds: new Set(active.map((t) => t.data && t.data.libraryItemId).filter(Boolean)),
      embedBusyItemIds: new Set([
        ...tasks.filter((t) => t.action === 'embed-metadata' && isRunning(t)).map((t) => t.data && t.data.libraryItemId),
        ...((data && data.queuedTaskData && data.queuedTaskData.embedMetadata) || []).map((d) => d.libraryItemId),
      ].filter(Boolean)),
    };
  }

  /**
   * Libraries visible to the token's user.
   * @returns {Promise<Array<{ id: string, name: string }>>}
   */
  async listLibraries() {
    const { data } = await this.http.get('/api/libraries');
    const libraries = (data && Array.isArray(data.libraries)) ? data.libraries : [];
    return libraries.filter((l) => l && l.id).map((l) => ({ id: l.id, name: l.name || '' }));
  }

  /**
   * One page of library items filtered by track count.
   * @param {string} libraryId
   * @param {'single' | 'multi'} tracks
   * @param {number} page zero-based
   * @returns {Promise<Array<{ id: string, title: string, updatedAt: number | null, isFile: boolean, metadataKey: string }>>}
   */
  async listItems(libraryId, tracks, page) {
    const { data } = await this.http.get(`/api/libraries/${encodeURIComponent(libraryId)}/items`, {
      params: { limit: PAGE_SIZE, page, filter: tracksFilter(tracks) },
    });
    const results = (data && Array.isArray(data.results)) ? data.results : [];
    return results
      .filter((r) => r && r.id && r.media && r.media.metadata && r.media.metadata.title)
      .map((r) => ({
        id: r.id,
        title: r.media.metadata.title,
        updatedAt: r.updatedAt || null,
        isFile: !!r.isFile,
        metadataKey: metadataKey(r.media.metadata),
      }));
  }

  /**
   * Expanded item with its audio files.
   * @param {string} itemId
   */
  async getItemDetails(itemId) {
    const { data } = await this.http.get(`/api/items/${encodeURIComponent(itemId)}`, { params: { expanded: 1 } });
    const audioFiles = (data && data.media && data.media.audioFiles) || [];
    return {
      updatedAt: (data && data.updatedAt) || null,
      metadata: (data && data.media && data.media.metadata) || {},
      files: audioFiles.map((f) => ({
        path: (f.metadata && (f.metadata.path || f.metadata.filename)) || null,
        codec: f.codec || null,
        ...fileBitrateKbps(f),
        sizeBytes: (f.metadata && f.metadata.size > 0) ? f.metadata.size : null,
        channels: f.channels || null,
        metaTags: f.metaTags || {},
      })),
    };
  }

  /** Ask ABS to rescan an item's files. */
  async scanItem(itemId) {
    await this.http.post(`/api/items/${encodeURIComponent(itemId)}/scan`, null);
  }

  /**
   * Start an m4b encode.
   * @param {string} itemId
   * @param {number} bitrateKbps
   * @param {string | null} codec
   */
  async encodeM4b(itemId, bitrateKbps, codec) {
    const params = { bitrate: `${bitrateKbps}k` };
    if (codec) params.codec = codec;
    await this.http.post(`/api/tools/item/${encodeURIComponent(itemId)}/encode-m4b`, null, { params });
  }

  /** Quick metadata embed (in place, no backup copy). */
  async embedMetadata(itemId) {
    await this.http.post(`/api/tools/item/${encodeURIComponent(itemId)}/embed-metadata`, null, { params: { backup: 0 } });
  }
}

module.exports = { AbsClient, PAGE_SIZE, metadataKey, tracksFilter, fileBitrateKbps };
