'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { ProgressFeed } = require('../src/progress-feed');

/** Minimal socket.io-client stand-in: server events are fired with `fire()` */
function fakeIo() {
  const created = [];
  const io = (origin, options) => {
    const socket = new EventEmitter();
    const clientEmit = socket.emit.bind(socket);
    socket.sent = [];
    socket.disconnected = false;
    // emit() from the feed goes to the "server"; fire() delivers server events
    socket.emit = (event, ...args) => { socket.sent.push([event, ...args]); return true; };
    socket.fire = (event, ...args) => clientEmit(event, ...args);
    socket.disconnect = () => { socket.disconnected = true; };
    created.push({ origin, options, socket });
    return socket;
  };
  return { io, created };
}

function make(domain = 'http://audiobookshelf:13378') {
  const logs = [];
  const progress = [];
  const { io, created } = fakeIo();
  const feed = new ProgressFeed({ domain, token: 'tok', log: (m) => logs.push(m), onProgress: (id, p) => progress.push([id, p]), io });
  feed.start();
  return { feed, socket: created[0].socket, created, logs, progress };
}

test('authenticates on connect and forwards task_progress', () => {
  const { socket, logs, progress } = make();
  socket.fire('connect');
  assert.deepEqual(socket.sent, [['auth', 'tok']]);
  socket.fire('init', {});
  assert.match(logs.join('\n'), /Live progress: connected/);
  socket.fire('task_progress', { libraryItemId: 'li1', progress: 42.5 });
  socket.fire('task_progress', { libraryItemId: 'li1', progress: 'garbage' });
  socket.fire('task_progress', null);
  assert.deepEqual(progress, [['li1', 42.5]]);
});

test('uses the DOMAIN base path for the socket.io endpoint', () => {
  const { created } = make('https://example.com/audiobookshelf/');
  assert.equal(created[0].origin, 'https://example.com');
  assert.equal(created[0].options.path, '/audiobookshelf/socket.io');
  assert.equal(make('http://abs:13378').created[0].options.path, '/socket.io');
});

test('auth_failed stops the feed with an admin hint', () => {
  const { socket, logs } = make();
  socket.fire('auth_failed', { message: 'Invalid API key' });
  assert.equal(socket.disconnected, true);
  assert.match(logs.join('\n'), /Invalid API key.*admin/);
});

test('connection errors are logged once per outage', () => {
  const { socket, logs } = make();
  socket.fire('connect_error', new Error('ECONNREFUSED'));
  socket.fire('connect_error', new Error('ECONNREFUSED'));
  assert.equal(logs.filter((l) => /unavailable/.test(l)).length, 1);
  socket.fire('connect');
  socket.fire('init');
  socket.fire('disconnect', 'transport close');
  socket.fire('disconnect', 'transport close');
  assert.equal(logs.filter((l) => /connection lost/.test(l)).length, 1);
  socket.fire('init');
  assert.equal(logs.filter((l) => /connected to/.test(l)).length, 2);
});
