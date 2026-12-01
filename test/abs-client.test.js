'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const { AbsClient, tracksFilter, metadataKey } = require('../src/abs-client');

/** axios instance whose adapter records requests instead of sending them */
function recordingHttp(responseData = {}) {
  const requests = [];
  const http = axios.create({
    baseURL: 'https://abs.example.com',
    headers: { Authorization: 'Bearer secret-token' },
    adapter: async (config) => {
      requests.push({ url: http.getUri(config), headers: config.headers, method: config.method });
      return { data: responseData, status: 200, statusText: 'OK', headers: {}, config };
    },
  });
  return { http, requests };
}

test('encode uses Bearer auth and never puts the token in the URL', async () => {
  const { http, requests } = recordingHttp();
  const client = new AbsClient({}, http);
  await client.encodeM4b('li_1', 64, 'aac');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'post');
  assert.equal(requests[0].url, 'https://abs.example.com/api/tools/item/li_1/encode-m4b?bitrate=64k&codec=aac');
  assert.doesNotMatch(requests[0].url, /token/);
  assert.equal(requests[0].headers.Authorization, 'Bearer secret-token');
});

test('listItems maps results and builds the base64 filter', async () => {
  const { http, requests } = recordingHttp({
    results: [
      { id: 'li_1', updatedAt: 5, isFile: true, media: { metadata: { title: 'A' } } },
      { id: 'li_2', media: { metadata: {} } }, // no title → ignored
    ],
  });
  const items = await new AbsClient({}, http).listItems('lib 1', 'multi', 2);
  assert.equal(items.length, 1);
  assert.deepEqual({ ...items[0], metadataKey: undefined }, { id: 'li_1', title: 'A', updatedAt: 5, isFile: true, metadataKey: undefined });
  assert.equal(items[0].metadataKey, metadataKey({ title: 'A' }));
  assert.equal(tracksFilter('multi'), 'tracks.bXVsdGk=');
  assert.equal(requests[0].url, 'https://abs.example.com/api/libraries/lib%201/items?limit=100&page=2&filter=tracks.bXVsdGk%3D');
});

test('getTasks splits encode and embed work', async () => {
  const { http } = recordingHttp({
    tasks: [
      { action: 'encode-m4b', data: { libraryItemId: 'a' } },
      { action: 'encode-m4b', isFinished: true, data: { libraryItemId: 'b' } },
      { action: 'embed-metadata', data: { libraryItemId: 'c' } },
    ],
    queuedTaskData: { embedMetadata: [{ libraryItemId: 'd' }] },
  });
  const tasks = await new AbsClient({}, http).getTasks();
  assert.equal(tasks.activeCount, 1);
  assert.deepEqual([...tasks.activeItemIds], ['a']);
  assert.deepEqual([...tasks.embedBusyItemIds].sort(), ['c', 'd']);
});

test('listLibraries returns id and name only', async () => {
  const { http, requests } = recordingHttp({ libraries: [{ id: 'l1', name: 'Audiobooks', folders: [] }, { id: 'l2' }, null] });
  const client = new AbsClient({}, http);
  assert.deepEqual(await client.listLibraries(), [{ id: 'l1', name: 'Audiobooks' }, { id: 'l2', name: '' }]);
  assert.equal(requests[0].url, 'https://abs.example.com/api/libraries');
});
