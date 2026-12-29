import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { videoType } from '../extension/bg/video-type.js';

const address = 'https://player.example/media/opaque?sig=a%2Bb';
const mp4 = 'video/mp4';
const generic = 'application/octet-stream';
const head = (type = mp4, status = 200, ranges = 'bytes') => new Response(null, {
  status, headers: { 'content-type': type, 'accept-ranges': ranges, 'content-length': 250000 },
});
const partial = (type = mp4, headers = {}, body = new Uint8Array(32768)) => new Response(body, {
  status: 206, headers: { 'content-type': type, 'content-range': 'bytes 0-32767/250000', 'content-length': 32768, ...headers },
});

function fixture(responses, result = { height: 720 }) {
  const requests = [], samples = [];
  const video = { localName: 'video', isConnected: true, src: address, querySelectorAll: () => [] };
  const document = { hidden: true, hasFocus: () => false, nodes: [video], createTreeWalker(root) {
    const nodes = [...root.nodes];
    return { nextNode: () => nodes.shift() };
  } };
  const check = runInNewContext('(' + videoType.toString() + ')', {
    URL, AbortSignal, document, location: new URL(address),
    [Symbol.for('VideoHelper.mp4Info')]: bytes => { samples.push(bytes.length); return result; },
    fetch: async (url, options) => {
      requests.push({ url, ...options });
      const next = responses.shift();
      return typeof next === 'function' ? next(video, document) : next;
    },
  });
  return { requests, samples, video, document, run: async (...args) => {
    const value = await check(...args);
    return value && JSON.parse(JSON.stringify(value));
  } };
}

test('one small range can measure an extensionless video, with no bytes in the worker result', async () => {
  for (const type of [mp4, generic]) {
    const { run, requests, samples } = fixture([head(type), partial(type)]);
    assert.deepEqual(await run(address, false, true), { type: mp4, height: 720 });
    assert.deepEqual(samples, [32768]);
    assert.deepEqual(requests.map(r => [r.url, r.method || 'GET', r.headers?.Range]), [
      [address, 'HEAD', undefined], [address, 'GET', 'bytes=0-32767'],
    ]);
    assert.ok(requests.every(r => r.credentials === 'same-origin' && r.mode === 'same-origin' && r.redirect === 'error'));
  }
});

test('a labelled API file normally needs only HEAD and never gets session credentials', async () => {
  const { run, requests } = fixture([head()]);
  assert.equal(await run(address, true), mp4);
  assert.deepEqual(requests.map(r => [r.method, r.credentials]), [['HEAD', 'omit']]);
});

test('one video within an open shadow root has the same type check as a light DOM player', async () => {
  const { run, requests, video, document } = fixture([head()]);
  document.nodes = [{ shadowRoot: { nodes: [video] } }];
  assert.equal(await run(address), mp4);
  document.nodes.push({ ...video, src: 'https://player.example/other' });
  assert.equal(await run(address, true), undefined);
  assert.equal(requests.length, 1);
});

test('an already mounted object URL can supply its MP4 height without contacting the server again', async () => {
  const { run, requests, video } = fixture([partial()]);
  const id = 'blob:https://player.example/123';
  video.src = id;
  assert.deepEqual(await run(id, false, true), { type: mp4, height: 720 });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, id);
  assert.equal(requests[0].headers.Range, 'bytes=0-32767');
  assert.equal(await run(id + 'other', false, true), undefined);
  assert.equal(await run(id, true), undefined);
  assert.equal(requests.length, 1);
});

test('servers without HEAD support can return a type on GET, and the reader cancels an ignored range', async () => {
  let cancelled = false;
  const full = new Response(new ReadableStream({ cancel() { cancelled = true; } }), { headers: { 'content-type': mp4 } });
  const { run, requests, samples } = fixture([head('text/html', 405), full]);
  assert.equal(await run(address, true), mp4);
  assert.equal(cancelled, true);
  assert.equal(requests.length, 2);
  assert.ok(requests.every(r => r.credentials === 'omit'));
  assert.deepEqual(samples, []);
});

test('denials, missing range support, non-video types and tab takeover never trigger a file read', async () => {
  for (const response of [head('', 401), head('', 403), head('', 404), head('', 429), head('text/html'),
    head(generic, 200, 'none'), (video, doc) => { doc.hidden = false; return head(); },
    video => { video.src = 'https://player.example/different'; return head(); }]) {
    const { run, requests } = fixture([response]);
    const value = await run(address, false, true);
    if (response.status === 429) assert.deepEqual(value, { rateLimited: true });
    assert.equal(requests.length, 1);
  }
  const { run, requests, video } = fixture([]);
  await run('https://other.example/media/file', true);
  await run(address + 'other');
  video.mediaKeys = {};
  await run(address);
  assert.equal(requests.length, 0);
});

test('invalid partial responses do not supply a resolution or turn generic bytes into video', async () => {
  for (const response of [partial(generic, { 'content-range': 'bytes 1-32768/250000' }),
    partial(generic, { 'content-encoding': 'gzip' }), partial(generic, { 'content-length': '1536' }),
    partial(generic, {}, new Uint8Array(64)), partial(generic, {}, new Uint8Array(32769))]) {
    const { run, samples } = fixture([head(generic), response]);
    assert.equal(await run(address, false, true), undefined);
    assert.deepEqual(samples, []);
  }
  const { run } = fixture([head(), partial()], { protected: true });
  assert.deepEqual(await run(address, false, true), { protected: true });
});
