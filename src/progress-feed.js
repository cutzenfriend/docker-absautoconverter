'use strict';

const { describeError } = require('./log');

/**
 * Live task progress from Audiobookshelf.
 *
 * ABS doesn't include progress in GET /api/tasks. Encodes (AbMergeManager)
 * and metadata embeds (AudioMetadataManager) emit `task_progress`
 * `{ libraryItemId, progress }` over Socket.IO instead, to admin sockets only.
 * A socket authenticates by emitting `auth` with the same API key/JWT used
 * for REST and is answered with `init` (ok) or `auth_failed`.
 *
 * Progress is informational: connection problems are logged once per outage
 * and never affect conversion cycles. After `auth_failed` (bad key, or a key
 * for a non-admin user) the feed stops instead of retrying forever.
 */
class ProgressFeed {
  /**
   * @param {{
   *   domain: string,
   *   token: string,
   *   log: (msg: string) => void,
   *   onProgress: (itemId: string, progress: number) => void,
   *   onFinished?: (itemId: string, task: object) => void,
   *   io?: Function,
   * }} options `onFinished` gets ABS's `task_finished` events (task JSON with
   *   `action`, `data.libraryItemId`, `isFailed`, `error`); `io` is
   *   socket.io-client's `io`, injectable for tests
   */
  constructor({ domain, token, log, onProgress, onFinished, io }) {
    this.domain = domain;
    this.token = token;
    this.log = log;
    this.onProgress = onProgress;
    this.onFinished = onFinished || (() => {});
    this.io = io || require('socket.io-client').io;
    this.socket = null;
    /** True while an outage has already been logged, so retries stay quiet */
    this.outageLogged = false;
    this.stopped = false;
    this.connectedOnce = false;
  }

  /**
   * Socket.IO endpoint for DOMAIN. ABS serves `<base path>/socket.io`, so a
   * DOMAIN like https://host/audiobookshelf works behind a sub-path proxy.
   * @returns {{ origin: string, path: string }}
   */
  endpoint() {
    const url = new URL(this.domain);
    return { origin: url.origin, path: `${url.pathname.replace(/\/+$/, '')}/socket.io` };
  }

  /** Connect and keep reconnecting (socket.io's backoff) until stop(). */
  start() {
    const { origin, path } = this.endpoint();
    const socket = this.io(origin, {
      path,
      reconnectionDelay: 5000,
      reconnectionDelayMax: 60000,
    });
    this.socket = socket;

    socket.on('connect', () => socket.emit('auth', this.token));

    socket.on('init', () => {
      if (this.outageLogged || !this.connectedOnce) {
        this.log('Live progress: connected to Audiobookshelf');
      }
      this.connectedOnce = true;
      this.outageLogged = false;
    });

    socket.on('auth_failed', (data) => {
      const reason = (data && data.message) || 'unknown reason';
      this.log(`WARNING: Live progress disabled: Audiobookshelf rejected the socket login (${reason}). Progress needs an API key that belongs to an admin user`);
      this.stop();
    });

    socket.on('connect_error', (error) => {
      if (this.outageLogged || this.stopped) return;
      this.outageLogged = true;
      this.log(`Live progress unavailable (${describeError(error)}), retrying in the background`);
    });

    socket.on('disconnect', (reason) => {
      if (this.stopped || this.outageLogged || reason === 'io client disconnect') return;
      this.outageLogged = true;
      this.log(`Live progress connection lost (${reason}), reconnecting`);
    });

    socket.on('task_progress', (data) => {
      if (!data || typeof data.libraryItemId !== 'string') return;
      const progress = Number(data.progress);
      if (Number.isFinite(progress)) this.onProgress(data.libraryItemId, progress);
    });

    // Sent to every socket when any ABS task ends, after an encode's m4b is in place
    socket.on('task_finished', (task) => {
      const itemId = task && task.data && task.data.libraryItemId;
      if (typeof itemId === 'string') this.onFinished(itemId, task);
    });
  }

  /** Close the connection and stop reconnecting. Safe to call repeatedly. */
  stop() {
    this.stopped = true;
    if (this.socket) this.socket.disconnect();
  }
}

module.exports = { ProgressFeed };
