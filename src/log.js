'use strict';

const pad = (n) => String(n).padStart(2, '0');

/**
 * Write a line to stdout prefixed with a local-time timestamp
 * (`YYYY-MM-DD HH:MM:SS`, honouring the container's TZ).
 * @param {string} message
 */
function log(message) {
  const now = new Date();
  const timestamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  console.log(`[${timestamp}] ${message}`);
}

const MAX_BODY_CHARS = 200;

/**
 * Turn an axios (or any) error into a one-line description that includes the
 * HTTP status and a trimmed response body when available. Never includes the
 * request URL or headers, so credentials can't leak into the log.
 * @param {unknown} error
 * @returns {string}
 */
function describeError(error) {
  if (!error || typeof error !== 'object') return String(error);
  const response = error.response;
  if (response) {
    let body = '';
    if (response.data != null && response.data !== '') {
      body = typeof response.data === 'string' ? response.data : JSON.stringify(response.data);
      body = body.replace(/\s+/g, ' ').trim();
      if (body.length > MAX_BODY_CHARS) body = body.slice(0, MAX_BODY_CHARS) + '…';
    }
    const status = `HTTP ${response.status}${response.statusText ? ' ' + response.statusText : ''}`;
    return body ? `${status}: ${body}` : status;
  }
  if (error.code) return `${error.code}: ${error.message}`;
  return error.message || String(error);
}

/**
 * True when the error is an HTTP 4xx response, i.e. ABS rejected the request
 * itself (as opposed to a network problem or server error).
 * @param {unknown} error
 * @returns {boolean}
 */
function isClientError(error) {
  const status = error && error.response && error.response.status;
  return typeof status === 'number' && status >= 400 && status < 500;
}

module.exports = { log, describeError, isClientError };
