import test from 'node:test';
import assert from 'node:assert/strict';

// Drive the same webRequest, panel and native message paths as the extension.
const events = {};
function event(name) {
  return { addListener(fn) { events[name] = fn; } };
}
const tab = { id: 8, url: 'https://player.example/watch', title: 'Sample' };
let session;
let frames;
const noop = async () => {};
globalThis.chrome = {
  runtime: { getManifest: () => ({ version: 'test' }) },
  storage: {
    onChanged: event('storage'),
    session: { get: async () => JSON.parse(JSON.stringify(session || {})), set: async value => { session = value; } },
    local: { get: async () => ({}), set: noop, remove: noop },
  },
  tabs: { get: async () => tab, query: async () => [tab], TAB_ID_NONE: -1 },
  scripting: { executeScript: async () => frames },
  cookies: { getAll: async () => [] },
  notifications: { clear: noop },
  webRequest: {
    onSendHeaders: event('request'), onHeadersReceived: event('response'),
    onCompleted: event('complete'), onErrorOccurred: event('error'),
  },
  declarativeNetRequest: { updateSessionRules: noop },
};
const { state, getTab, restoreState, viewFor } = await import('../extension/bg/state.js');
const { initDetector, onTabUrlChanged, clearTab, enrichTab, probePage, findQualities, cookiesFor } = await import('../extension/bg/detector.js');
const { startMediaAction, startPlaylist, retryCompleted } = await import('../extension/bg/downloads.js');
const { native } = await import('../extension/bg/native.js');
native.request = noop;
native.hold = () => {};
initDetector();

const low = 'https://media.example/a.mp4?q=480';
const high = 'https://other.example/a.webm?q=1080&token=a%2Bb';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function receive(url, ct = 'video/mp4', frameId = 0, size = 1_000_000, type = 'media') {
  const requestId = String(Math.random());
  events.request({ requestId, requestHeaders: [{ name: 'Cookie', value: 'session=fixture' }] });
  events.response({
    tabId: tab.id, requestId, frameId, url, type, statusCode: 200,
    responseHeaders: [{ name: 'content-type', value: ct }, { name: 'content-length', value: String(size) }],
  });
}

test.beforeEach(() => {
  clearTab(tab.id);
  getTab(tab.id).url = tab.url;
  native.request = noop;
  chrome.scripting.executeScript = async () => frames;
  state.jobs.clear();
  state.completed = [];
  Object.assign(state.settings, { preview_mode: 'none', preferred_quality: 1080, download_dir: 'D:\\Downloads', speed_limit: 0 });
  frames = [];
});

test('refresh replaces stale signed sources and respects an explicit quality choice', async () => {
  const player = { current: low, height: 480, sources: [{ url: high, type: 'video/webm', labels: ['1080p'] }] };
  frames = [{ frameId: 0, result: { players: [player] } }];
  receive(low);
  await wait(10);
  await enrichTab(tab.id);
  const [m] = getTab(tab.id).media.values();
  assert.equal(m.variants[0].url, high);
  m.user_selected = true;
  m.selected = 1;
  player.sources[0].url = high + '&renew=1';
  await enrichTab(tab.id);
  assert.deepEqual(m.variants.map(v => v.url), [high + '&renew=1', low]);
  assert.equal(m.variants[m.selected].url, low);
});

test('a second player cannot supply an already protected alternative, in either DOM order', async () => {
  const a = { current: low, height: 480, sources: [{ url: high, type: 'video/webm', labels: ['1080p'] }] };
  const b = { current: high, height: 1080, sources: [], protected: true };
  for (const players of [[a,b],[b,a]]) {
    clearTab(tab.id);
    frames = [{ frameId: 0, result: { players } }];
    receive(low);
    receive(high, 'video/webm');
    await wait(10);
    await enrichTab(tab.id);
    const media = [...getTab(tab.id).media.values()];
    assert.equal(media.length, 2);
    assert.equal(media.find(m => m.url === high).has_drm, true);
    assert.deepEqual(media.find(m => m.url === low).variants.map(v => v.url), [low]);
  }
});

test('a manual scan can improve a 360/480 list via a matching API without probing or losing it on reopen', async () => {
  let probes = 0;
  native.request = () => { probes++; };
  const player = { current: low, height: 480, sources: [{ url: low + '&small=1', type: 'video/mp4', labels: ['360p'] }] };
  chrome.scripting.executeScript = async ({world}) => world === 'MAIN'
    ? [{ documentId: 'player', result: [
      [{ url: 'https://other.example/other.mp4', type: 'video/mp4', labels: ['2160p'] }],
      [{ url: low, type: 'video/mp4', labels: ['480p'] }, { url: high, type: 'video/webm', labels: ['1080p'] }],
    ] }]
    : [{ frameId: 0, documentId: 'player', result: { players: [structuredClone(player)] } }];
  receive(low);
  await wait(10);
  await enrichTab(tab.id);
  const [m] = getTab(tab.id).media.values();
  assert.deepEqual(m.variants.map(v => v.height), [480, 360]);
  await findQualities(tab.id);
  await enrichTab(tab.id);
  assert.deepEqual(m.variants.map(v => v.height), [1080, 480, 360]);
  assert.equal(probes, 0);
});

test('starting a second player on a grouped alternative gives each player its own card', async () => {
  const a = { current: low, height: 480, sources: [{ url: high, type: 'video/webm', labels: ['1080p'] }] };
  const b = { current: high, height: 1080, sources: [] };
  for (const order of [[a, b], [b, a]]) {
    clearTab(tab.id);
    frames = [{ frameId: 0, result: { players: [a] } }];
    receive(low);
    await wait(10);
    await enrichTab(tab.id);
    const [group] = getTab(tab.id).media.values();
    assert.equal(group.variants.length, 2);
    frames[0].result.players = order;
    receive(high, 'video/webm');
    await wait(10);
    await enrichTab(tab.id);
    const media = [...getTab(tab.id).media.values()];
    assert.deepEqual(media.map(m => m.variants.map(v => v.height)), [[480], [1080]]);
    assert.equal(media[1].url, high);
  }
});

test('learning the current height alone must not skip the helper scan', async () => {
  let probes = 0;
  native.request = async () => {
    probes++;
    return { formats: [{ height: 480 }, { height: 1080 }] };
  };
  frames = [{ frameId: 0, result: { players: [{ current: low, height: 480, sources: [] }] } }];
  receive(low);
  await wait(10);
  await findQualities(tab.id);
  assert.equal(probes, 1);
  const analysis = [...getTab(tab.id).media.values()].find(m => m.type === 'ytdlp');
  assert.deepEqual(analysis.variants.map(v => v.height), [1080, 480]);
});

test('a fresh page scan upgrades an automatic choice but preserves manual selections', async () => {
  let formats = [{ height: 480 }];
  native.request = async () => ({ formats, title: 'Test' });
  const probe = () => probePage(tab.id, tab.url, { force: true, refresh: true });
  await probe();
  formats = [...formats, { height: 1080 }];
  await probe();
  const [m] = getTab(tab.id).media.values();
  assert.equal(m.variants[m.selected].height, 1080);
  m.selected = 1;
  m.user_selected = true;
  await probe();
  await probe();
  const [updated] = getTab(tab.id).media.values();
  assert.equal(updated.variants[updated.selected].height, 480);
});

test('closed private tabs never fall back to the normal cookie store', async () => {
  chrome.cookies.getAllCookieStores = async () => [];
  const get = chrome.cookies.getAll;
  chrome.cookies.getAll = async () => [{ name: 'regular' }];
  try { assert.deepEqual(await cookiesFor([tab.url], true, 42), []); }
  finally { chrome.cookies.getAll = get; }
});

test('480p playback exposes the 1080p direct source in that frame, and actions use its real URL', async () => {
  const player = { current: low, height: 480, width: 854, sources: [
    { url: low, labels: ['480'], type: 'video/mp4' }, { url: high, labels: ['1080p'], type: 'video/webm' },
  ] };
  frames = [
    { frameId: 0, result: { players: [{ ...player, sources: [{ url: 'https://wrong.example/movie.mp4', height: 2160 }] }] } },
    { frameId: 3, result: { players: [player] } },
  ];
  receive(low, 'video/mp4', 3);
  await wait(500);
  const [m] = getTab(tab.id).media.values();
  assert.deepEqual(m.variants.map(v => v.height), [1080, 480]);
  assert.equal(m.variants[m.selected].url, high);
  assert.equal(m.variants[0].size, null);
  assert.equal(m.variants[1].size, 1_000_000);
  assert.equal((await startMediaAction(m, { action: 'copy' })).copy, high);
  const { job_id } = await startMediaAction(m);
  const job = state.jobs.get(job_id);
  assert.equal(job.request.url, high);
  assert.equal(job.request.ext, 'webm');
  assert.equal(job.size_estimate, null);
  assert.equal(job.request.cookie_header, null);
  assert.ok(!JSON.stringify(viewFor(tab.id)).includes('session=fixture'));
  receive(high, 'video/webm', 3, 5_000_000);
  await wait(10);
  assert.equal(getTab(tab.id).media.size, 1);
  assert.equal(m.variants[0].size, 5_000_000);
  assert.equal(m.variants[1].size, 1_000_000);
  const { job_id: second } = await startMediaAction(m, { variantIndex: 1 });
  assert.equal(state.jobs.get(second).request.url, low);
  assert.equal(state.jobs.get(second).request.cookie_header, 'session=fixture');
  state.completed.push({ ...job, id: 'retry', status: 'failed' });
  state.jobs.delete(job_id);
  m.selected = 1;
  await retryCompleted('retry');
  const retry = [...state.jobs.values()].at(-1);
  assert.equal(retry.request.url, high);
  assert.equal(retry.request.cookie_header, null);
});

test('simultaneous clicks share one job per file and reserve distinct names across resolutions', async () => {
  const media = { type: 'http', hash: 'race', tab_id: tab.id, page_url: tab.url, url: low, filename: 'Movie',
    variants: [{ url: high, height: 1080, label: '1080p' }, { url: low, height: 480, label: '480p' }] };
  const [first, repeat, other] = await Promise.all([0, 0, 1].map(variantIndex => startMediaAction(media, { variantIndex })));
  assert.equal(state.jobs.size, 2);
  assert.equal(repeat.duplicate, true);
  assert.equal(repeat.job_id, first.job_id);
  assert.notEqual(other.job_id, first.job_id);
  assert.deepEqual([...state.jobs.values()].map(j => [j.request.url, j.request.filename]), [[high, 'Movie'], [low, 'Movie [2]']]);
});

test('child-first HLS on one endpoint preserves query identity, even across a worker restart', async () => {
  const url = 'https://media.example/get.m3u8?quality=';
  const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=854x480\n?quality=480\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080\n?quality=1080';
  const child = '#EXTM3U\n#EXTINF:5,\nfirst.ts\n#EXT-X-ENDLIST';
  globalThis.fetch = async u => new Response(u.endsWith('master') ? master : child);
  receive(url + '480');
  await wait(10);
  receive(url + 'master');
  await wait(1600);
  const media = [...getTab(tab.id).media.values()];
  assert.equal(media.length, 1);
  assert.deepEqual(media[0].variants.map(v => v.height), [1080, 480]);
  await restoreState();
  receive(url.replace('get.', 'second.') + 'master');
  await wait(50);
  assert.equal(getTab(tab.id).media.size, 2);
});

test('late responses cannot add the prior page’s manifest after navigation', async () => {
  let finish;
  globalThis.fetch = () => new Promise(resolve => { finish = resolve; });
  receive('https://media.example/video.mpd');
  await wait(10);
  onTabUrlChanged(tab.id, 'https://player.example/next');
  finish(new Response('<MPD><Period><AdaptationSet contentType="video"><Representation height="720"/></AdaptationSet></Period></MPD>'));
  await wait(20);
  assert.equal(getTab(tab.id).media.size, 0);
});

test('direct videos survive a manifest sharing their directory, but stream pieces stay hidden', async () => {
  globalThis.fetch = async () => new Response('<MPD><Period><AdaptationSet contentType="video"><Representation height="480"/></AdaptationSet></Period></MPD>');
  const folder = 'https://media.example/clips/';
  receive(folder + 'movie.mp4');
  await wait(10);
  receive(folder + 'stream.mpd');
  await wait(10);
  receive(folder + 'trailer.mp4');
  receive(folder + 'segment-123.mp4', 'video/mp4', 0, 1_000_000, 'xmlhttprequest');
  await wait(10);
  assert.deepEqual([...getTab(tab.id).media.values()].map(m => m.url.slice(folder.length)).sort(),
    ['movie.mp4', 'stream.mpd', 'trailer.mp4']);
});

test('a refused manifest still leaves a usable fallback and no unhandled rejection', async () => {
  globalThis.fetch = async () => new Response(null, { status: 403 });
  receive('https://media.example/restricted.mpd');
  await wait(15);
  assert.equal([...getTab(tab.id).media.values()][0].manifest_error, 'HTTP 403');
});

test('a live child uses its own scoped cookies and no master height filter', async () => {
  const lookups = [];
  const get = chrome.cookies.getAll;
  chrome.cookies.getAll = async ({ url }) => { lookups.push(url); return []; };
  try {
    const child = 'https://video.example/stream.m3u8';
    const { job_id } = await startMediaAction({
      tab_id: tab.id, hash: 'live', type: 'hls', live: true, page_url: tab.url,
      url: 'https://other.example/master.m3u8', cookie_header: 'private=fixture',
      headers: { Referer: tab.url + '?test=1' },
      variants: [{ label: '1080p', format: 'b[height=1080]', url: child }],
    });
    const { request } = state.jobs.get(job_id);
    assert.equal(request.url, child);
    assert.equal(request.cookie_header, null);
    assert.equal(request.headers.Referer, 'https://player.example/');
    assert.equal(request.format, null);
    assert.deepEqual(lookups, [child]);
  } finally { chrome.cookies.getAll = get; }
});

test('playlists use the tighter of the per-download and site speed limits', async () => {
  const t = getTab(tab.id);
  t.playlists = [{ hash: 'list', title: 'Videos', entries: [
    { index: 1, url: 'https://www.youtube.com/watch?v=example', title: 'A' },
    { index: 2, url: tab.url, title: 'B' },
  ] }];
  state.settings.speed_limit = 2;
  state.settings.youtube_throttle = true;
  await startPlaylist(t.id, 'list');
  assert.deepEqual([...state.jobs.values()].map(j => j.request.rate_limit), ['2M', '2M']);
  state.jobs.clear();
  state.settings.speed_limit = 10;
  await startPlaylist(t.id, 'list');
  assert.deepEqual([...state.jobs.values()].map(j => j.request.rate_limit), ['4M', '10M']);
});

test('Retry retains the requested height when a later analysis lists only 480p', async () => {
  const m = { type: 'ytdlp', hash: 'movie', tab_id: tab.id, page_url: tab.url, url: tab.url, selected: 0,
    variants: [{ label: '480p', height: 480, format: 'b[height=480]' }] };
  getTab(tab.id).media.set(m.hash, m);
  state.completed.push({ type: m.type, id: 'failed', job_id: 'old', tab_id: tab.id, media_hash: m.hash,
    quality_label: '1080p', page_url: tab.url, action: 'download', status: 'failed',
    request: { url: tab.url, kind: 'ytdlp', filename: 'movie', ext: 'mp4', format: 'b[height=1080]' } });
  await retryCompleted('failed');
  const [job] = state.jobs.values();
  assert.equal(job.quality_label, '1080p');
  assert.equal(job.request.format, 'b[height=1080]');
});
