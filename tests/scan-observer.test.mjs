import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../extension/bg/scan-observer.js', import.meta.url), 'utf8');
const slot = Symbol.for('VideoHelper.mediaScan');
const tag = '6fc91d0f-4a2e-420d-a634-937de2f729ae';
const base = 'https://watch.example/api/player';
const tick = () => new Promise(resolve => setTimeout(resolve, 10));

function page(t, { marked = true, hidden = true } = {}) {
  class Reply extends Response {
    constructor(body, url = base, options = {}) {
      super(body, { headers: { 'Content-Type': 'application/json' }, ...options });
      Object.defineProperty(this, 'url', { value: url });
    }
  }
  class XHR extends EventTarget {
    getResponseHeader(key) { return key === 'content-type' ? 'application/json' : null; }
    send() { this.dispatchEvent(new Event('load')); this.dispatchEvent(new Event('loadend')); }
  }
  const document = Object.assign(new EventTarget(), { hidden });
  const before = { json: Reply.prototype.json, send: XHR.prototype.send };
  const sandbox = {
    URL: class extends URL {}, TextDecoder, document, Response: Reply, XMLHttpRequest: XHR, location: new URL(base), setTimeout, clearTimeout,
    fetch: async () => new Reply('{"media": "probe.mp4"}'),
    performance: { getEntriesByType: () => [{ serverTiming: marked ? [{ name: 'vh-media-scan', description: tag }] : [] }] },
  };
  const reads = [];
  const realm = runInNewContext(source + '\nglobalThis;', sandbox);
  const observer = realm[slot];
  observer?.setParser((data, url) => {
    reads.push(url);
    if (!data?.media) return [];
    return [{ metadata: true, sources: [{ type: 'mp4', url: new URL(data.media, url).href, labels: [] }] }];
  });
  t.after(() => { observer?.stop(tag); });
  return { sandbox: realm, observer, Reply, XHR, before, reads };
}

test('only a marked, hidden page receives early response observation', t => {
  for (const options of [{ marked: false }, { hidden: false }]) {
    const { observer, before, Reply, XHR } = page(t, options);
    assert.equal(observer, undefined);
    assert.equal(Reply.prototype.json, before.json);
    assert.equal(XHR.prototype.send, before.send);
  }
});

test('reads prefixed or serialized JSON already consumed by a player without interpreting script', async t => {
  const { observer, Reply, XHR } = page(t);
  const plain = JSON.stringify({ media: 'first.mp4' });
  const response = ")]}',\n" + plain;
  assert.equal(await new Reply(response).text(), response);
  Object.assign(new XHR(), { status: 200, responseURL: base, responseType: 'text',
    responseText: ")]}'\r\n" + JSON.stringify({ media: 'second.mp4' }) }).send();
  await new Reply(JSON.stringify(JSON.stringify({ media: 'third.mp4' }))).json();
  await new Reply(")]}',\n" + plain + ';doSomething()').text();
  await new Reply('callback({"media":"ignore.mp4"})').text();
  await tick();
  const snapshot = observer.read(tag);
  assert.equal(snapshot.inspected, 3);
  assert.deepEqual(Array.from(snapshot.players, p => p.sources[0].url.split('/').pop()), ['first.mp4', 'second.mp4', 'third.mp4']);
});

test('observes early Fetch JSON and XHR without consuming or returning unrelated response data', async t => {
  const { observer, Reply, XHR, reads } = page(t);
  const raw = JSON.stringify({ media: 'first.mp4', other: 'private fixture' });
  const r = new Reply(raw);
  const data = await r.json();
  assert.equal(data.other, 'private fixture');
  assert.equal(r.bodyUsed, true);
  const x = Object.assign(new XHR(), { status: 200, responseURL: base, responseType: 'json', response: { media: 'second.mp4' } });
  x.send();
  x.responseType = 'text';
  x.responseText = '{"media":"third.mp4"}';
  x.send();
  assert.equal(await new Reply(raw).text(), raw);
  await tick();
  assert.equal(observer.read('wrong'), null);
  const report = observer.read(tag);
  assert.equal(report.early, true);
  assert.equal(reads.length, 4);
  assert.deepEqual(Array.from(report.players, p => p.sources[0].url),
    ['first', 'second', 'third'].map(file => 'https://watch.example/api/' + file + '.mp4'));
  assert.doesNotMatch(JSON.stringify(report), /private fixture/);
});

test('ignores private, oversized and failed responses and never swallows application errors', async t => {
  const { observer, Reply, reads } = page(t);
  for (const path of ['/api/auth/session', '/api/profile', '/ads/promo', '/license', '/api/comments']) {
    await new Reply('{"media":"ignore.mp4"}', 'https://watch.example' + path).json();
  }
  await new Reply('{"media":"denied.mp4"}', base, { status: 403 }).json();
  await new Reply('{"media":"huge.mp4"}', base, { headers: { 'Content-Type': 'application/json', 'Content-Length': '5000000' } }).json();
  await assert.rejects(new Reply('{bad JSON').json(), SyntaxError);
  await tick();
  assert.deepEqual(reads, []);
  assert.equal(observer.read(tag).players.length, 0);
});

test('recognizes a fetched playlist at a typed endpoint without retaining playlist contents', async t => {
  const { observer, Reply } = page(t);
  const body = '#EXTM3U\n#EXTINF:7,\nprivate-segment.ts';
  const r = new Reply(body, base, { headers: { 'Content-Type': 'text/plain' } });
  assert.equal(await r.text(), body);
  const report = observer.read(tag);
  assert.equal(report.players[0].sources[0].url, base);
  assert.doesNotMatch(JSON.stringify(report), /private-segment/);
});

test('an opaque endpoint needs a real manifest signature and never exposes arbitrary text or segment URLs', async t => {
  const { observer, Reply, reads, XHR } = page(t);
  const origin = 'https://media.example/';
  const body = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800,RESOLUTION=1280x720\nprivate.m3u8\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=400,RESOLUTION=854x480\nother.m3u8';
  const plain = { headers: { 'Content-Type': 'text/plain' } };
  for (const [url, text] of [['one', body], ['two', '{"media":"private.mp4"}'], ['account/three', body], ['four', '#EXTM3Uthis is text']]) {
    await new Reply(text, origin + url, plain).text();
  }
  const x = Object.assign(new XHR(), { status: 200, responseURL: origin + 'five', responseType: 'arraybuffer',
    getResponseHeader: k => k === 'content-type' ? 'application/octet-stream' : null,
    response: new TextEncoder().encode('<?xml version="1.0"?><MPD><Period/></MPD>').buffer });
  x.send();
  await tick();
  const report = observer.read(tag);
  assert.deepEqual(Array.from(report.players, p => p.sources[0].url), [origin + 'one', origin + 'five']);
  assert.equal(report.players[0].master, true);
  assert.deepEqual(reads, []);
  assert.doesNotMatch(JSON.stringify(report), /private|other\.m3u8|Period/);
});

test('the registered observer reads literal player setup data once and only bounded JSON in named config strings', t => {
  const document = Object.assign(new EventTarget(), { hidden: true, baseURI: 'https://watch.example/', scripts: [] });
  const fixture = { URL, document, setTimeout, clearTimeout,
    performance: { getEntriesByType: () => [{ serverTiming: [{ name: 'vh-media-scan', description: tag }] }] },
    videoConfig: JSON.stringify({ sources: [{ height: 360, url: 'current.mp4' }] }),
    playerOptions: ' '.repeat(66000) + '{"sources":["ignore.mp4"]}',
  };
  let reads = 0;
  const script = text => ({ get textContent() { reads++; return text; }, firstChild: { length: text.length } });
  document.scripts.push(script("const playerConfig={quality:[{url:'low.mp4',name:'480p'}, {url:'high.mp4',name:'720p'}]};"),
    { ...script("const playerConfig={sources:['external.mp4']};"), src: '/script.js' },
    script('0'.repeat(66000)), script("const playerConfig={sources:['history.mp4'], drm:true}"));
  const load = name => readFileSync(new URL('../extension/bg/' + name + '.js', import.meta.url), 'utf8');
  const observer = runInNewContext([source, load('api-sources'), load('inline-player'), 'globalThis;'].join('\n'), fixture)[slot];
  t.after(() => observer.stop(tag));
  const report = observer.read(tag);
  const count = reads;
  assert.equal(JSON.stringify(observer.read(tag)), JSON.stringify(report));
  assert.equal(reads, count);
  assert.deepEqual(Array.from(report.configs, p => Array.from(p.sources, s => s.url.split('/').at(-1))),
    [['current.mp4'], ['low.mp4', 'high.mp4']]);
});

test('captures small JSON byte reads without changing the bytes or decoding large or binary payloads', async t => {
  const { observer, Reply, XHR } = page(t);
  const body = '{"media":"from-fetch.mp4"}';
  const data = await new Reply(body).arrayBuffer();
  assert.equal(new TextDecoder().decode(data), body);
  const x = Object.assign(new XHR(), { status: 200, responseURL: base, responseType: 'arraybuffer',
    response: new TextEncoder().encode('{"media":"from-xhr.mp4"}').buffer });
  x.send();
  await new Reply(new Uint8Array([255, 128, 2])).arrayBuffer();
  await new Reply(' '.repeat(1024 * 1024) + body).arrayBuffer();
  await tick();
  const snapshot = observer.read(tag);
  assert.equal(snapshot.limited, true);
  assert.deepEqual(Array.from(snapshot.players, p => p.sources[0].url.split('/').pop()), ['from-fetch.mp4', 'from-xhr.mp4']);
});

test('tracks object URLs of complete video responses without inspecting bytes or exporting a blob as a file', async t => {
  const { sandbox, observer, Reply } = page(t);
  const urls = [];
  t.after(() => { for (const url of urls) sandbox.URL.revokeObjectURL(url); });
  for (const [type, status] of [['video/mp4', 200], ['video/mp4', 206], ['video/iso.segment', 200], ['text/html', 200]]) {
    const blob = await new Reply('private file content', base, { status, headers: { 'Content-Type': type } }).blob();
    urls.push(sandbox.URL.createObjectURL(blob));
  }
  const snapshot = observer.read(tag);
  assert.equal(snapshot.blobs.length, 1);
  assert.equal(snapshot.blobs[0].url, base);
  assert.equal(snapshot.blobs[0].id, urls[0]);
  assert.equal(snapshot.players.length, 0);
  assert.doesNotMatch(JSON.stringify(snapshot), /private file/);
  sandbox.document.dispatchEvent(new Event('encrypted'));
  assert.equal(observer.read(tag).blobs.length, 0);
});

test('stops on takeover, restores original methods and leaves later site replacements intact', async t => {
  const { sandbox, observer, Reply, XHR, before, reads } = page(t);
  const siteChange = () => {};
  Reply.prototype.text = siteChange;
  sandbox.document.hidden = false;
  sandbox.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(Reply.prototype.json, before.json);
  assert.equal(Reply.prototype.text, siteChange);
  assert.equal(XHR.prototype.send, before.send);
  await new Reply('{"media":"late.mp4"}').json();
  assert.equal(observer.read(tag), null);
  assert.deepEqual(reads, []);
  assert.equal(sandbox[slot], undefined);
});
