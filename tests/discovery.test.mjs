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
const { initDetector, onTabUrlChanged, clearTab, enrichTab, probePage, findQualities, discoverPage, discoverLink, cookiesFor, analyseLink } = await import('../extension/bg/detector.js');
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
  chrome.webNavigation = { getAllFrames: async () => [] };
  state.jobs.clear();
  state.completed = [];
  Object.assign(state.settings, { preview_mode: 'none', preferred_quality: 1080, download_dir: 'D:\\Downloads', speed_limit: 0 });
  frames = [];
});

const src = (url, height, type = '') => ({ url, labels: height ? [String(height)] : [], type });
const idle = (...sources) => ({ current: '', sources });
function documentFrame(players, links = []) {
  return { frameId: 0, documentId: 'main', result: { frameUrl: tab.url, players, links } };
}

test('Scan page seeds an empty panel, groups declarations and honours the chosen signed URL before and after playback', async () => {
  const player = idle(src(low, 480), src(high, 1080));
  const repeated = { ...idle(src(high, 1080), src(low, 480)), metadata: true };
  frames = [documentFrame([player, repeated, { ...idle(src(high)), hint: true }])];
  const calls = [];
  state.settings.preview_mode = 'image';
  native.request = async cmd => calls.push(cmd);
  await discoverPage(tab.id);
  const first = viewFor(tab.id);
  assert.equal(first.tab.scan.status, 'done');
  assert.match(first.tab.scan.message, /1 video.*2 quality options/);
  assert.equal(first.media.length, 1);
  assert.deepEqual(calls, []); // No ffmpeg preview or page probe.
  const [m] = getTab(tab.id).media.values();
  assert.deepEqual(m.variants.map(v => [v.url, v.height, v.playing]), [[high, 1080, false], [low, 480, false]]);
  assert.equal((await startMediaAction(m, { action: 'copy' })).copy, high);
  const { job_id } = await startMediaAction(m);
  const job = state.jobs.get(job_id);
  assert.equal(job.request.url, high);
  assert.equal(job.request.ext, 'webm');
  assert.equal(job.request.cookie_header, null);
  assert.equal(job.request.headers.Referer, 'https://player.example/');
  Object.assign(m, { user_selected: true, selected: 1, user_renamed: true, filename: 'My clip' });
  await discoverPage(tab.id);
  assert.equal(m.filename, 'My clip');
  assert.equal(m.variants[m.selected].url, low);
  state.settings.preview_mode = 'none';
  receive(low);
  receive(high, 'video/webm');
  await wait(15);
  frames = [documentFrame([{ current: low, height: 480, sources: [] }])];
  await enrichTab(tab.id);
  assert.equal(getTab(tab.id).media.size, 1);
  assert.equal(m.cookie_header, 'session=fixture');
  assert.equal(m.variants.length, 2);
  assert.equal(m.variants[m.selected].playing, true);
  assert.ok(!JSON.stringify(viewFor(tab.id)).includes('session=fixture'));
  m.dismissed = true;
  await discoverPage(tab.id);
  assert.deepEqual(viewFor(tab.id).media, []);
});

test('independent documents survive a blocked frame and only matching player API sources can add a quality', async () => {
  const embedded = 'https://embed.example/widget?private=1';
  const nested = 'https://cdn.example/second-720p.mp4';
  const docs = [tab.url, embedded, 'about:srcdoc', 'https://denied.example/'].map((url, frameId) =>
    ({ frameId, parentFrameId: frameId === 2 ? 1 : 0, documentId: 'doc' + frameId, url }));
  const calls = [];
  chrome.webNavigation.getAllFrames = async () => docs;
  chrome.scripting.executeScript = async ({ target, args, world, func }) => {
    if (func.name === 'readQualityMenus') return [];
    if (world === 'MAIN') return [
      { documentId: 'doc1', result: [[src(nested), src(low + '&bad', 2160)], [src(low), src(high, 1080)]] },
      { documentId: 'doc0', result: [[src(low), src(low + '&wrong-frame', 2160)]] },
    ];
    const doc = docs.find(d => d.documentId === target.documentIds[0]);
    calls.push([doc.frameId, args[2]]);
    if (doc.frameId === 3) throw new Error('Cannot access frame');
    const players = [[], [idle(src(low, 480))], [idle(src(nested))]][doc.frameId];
    return [{ ...doc, result: { frameUrl: doc.url, players } }];
  };
  await discoverPage(tab.id);
  assert.deepEqual(calls, [[0, true], [1, true], [2, true], [3, true]]);
  const items = [...getTab(tab.id).media.values()];
  assert.deepEqual(items.map(m => m.variants.map(v => v.url)), [[high, low], [nested]]);
  assert.ok(items.every(m => m.headers.Referer === 'https://embed.example/'));
});

test('an idle player with no declared URLs can use its own API list and descriptive quality labels', async () => {
  chrome.scripting.executeScript = async ({ world }) => world === 'MAIN'
    ? [{ documentId: 'main', result: [
      [{ ...src(low, 'HD'), playerId: 'wrong' }],
      [{ ...src('https://cdn.example/stream?a', 'SD', 'mp4'), playerId: 'lecture' },
        { ...src('https://cdn.example/stream?b', 'HD', 'mp4'), playerId: 'lecture' }],
    ] }]
    : [documentFrame([{ ...idle(), playerId: 'lecture' }])];
  await discoverPage(tab.id);
  const [m] = viewFor(tab.id).media;
  assert.deepEqual(m.variants.map(v => v.label), ['SD', 'HD']);
  assert.ok(m.variants.every(v => !v.height && !v.playing && v.url !== low));
});

test('scanned sources reject credentials, local services, ads, fragments, HTML player types and protected alternatives', async () => {
  frames = [documentFrame([
    idle(src(low, 480), src(high, 1080), src('https://user:pass@cdn.example/video.mp4'), src('http://media.example/downgrade.mp4'),
      src('https://127.0.0.1/private.m3u8'), src('https://doubleclick.net/ad.mp4'), src('https://cdn.example/chunk-19.mp4'),
      src('https://cdn.example/temp.mp4?range=1-3'), src('https://video.example/watch?id=9', 720, 'video/youtube')),
    { ...idle(src(high)), protected: true },
    { ...idle(src('https://media.example/locked.mpd')), protected: true },
  ])];
  let fetches = 0;
  globalThis.fetch = async () => { fetches++; };
  await discoverPage(tab.id);
  const [free, locked, dash] = getTab(tab.id).media.values();
  assert.equal(fetches, 0);
  assert.deepEqual(free.variants.map(v => v.url), [low]);
  await assert.rejects(startMediaAction(locked), /DRM/);
  await assert.rejects(startMediaAction(dash), /DRM/);
});

const mpd = '<MPD><Period><AdaptationSet contentType="video"><Representation height="480"/><Representation height="1080"/></AdaptationSet></Period></MPD>';
test('an idle page advertises HLS and DASH, with no media segments or pre-emptive previews requested', async () => {
  const hls = 'https://streams.example/master.m3u8?sig=a%2Bb';
  const dash = 'https://player.example/stream.mpd';
  const remote = 'https://streams.example/high';
  frames = [documentFrame([idle(src(hls)), idle(src(dash)), { ...idle(src(dash)), hint: true }])];
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push([url, options.credentials]);
    if (url === dash) return new Response(mpd);
    if (url === hls) return new Response('#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="en",URI="audio.m3u8"\n' +
      '#EXT-X-STREAM-INF:BANDWIDTH=100000,RESOLUTION=854x480\nlow\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1920x1080,AUDIO="en"\nhigh');
    return new Response('#EXTM3U\n#EXTINF:10,\nnever.ts\n#EXT-X-ENDLIST');
  };
  await discoverPage(tab.id);
  const media = [...getTab(tab.id).media.values()];
  assert.deepEqual(media.map(m => m.variants.map(v => v.height)), [[1080, 480], [1080, 480]]);
  assert.deepEqual(requests, [[hls, 'omit'], [dash, 'include'], [remote, 'omit']]);
  const stream = media.find(m => m.url === hls);
  const { job_id } = await startMediaAction(stream, { variantIndex: 1 });
  assert.equal(state.jobs.get(job_id).request.url, hls);
  assert.match(state.jobs.get(job_id).request.format, /height=480/);
});

test('a player request during a refused scan retries the manifest with its actual request context', async () => {
  const url = 'https://streams.example/manifest.mpd';
  frames = [documentFrame([idle(src(url))])];
  let finish;
  globalThis.fetch = async (_, options) => options.credentials === 'include'
    ? new Response(mpd) : new Promise(resolve => { finish = resolve; });
  const scan = discoverPage(tab.id);
  await wait(10);
  receive(url, 'application/dash+xml');
  await wait(10);
  finish(new Response(null, { status: 403 }));
  await scan;
  const [m] = getTab(tab.id).media.values();
  assert.deepEqual(m.variants.map(v => v.height), [1080, 480]);
  assert.equal(m.cookie_header, 'session=fixture');
});

test('a rescan refreshes quality lists without resetting an explicit resolution or losing it to a transient error', async () => {
  frames = [documentFrame([idle(src('https://streams.example/movie.mpd'))])];
  let body = mpd;
  globalThis.fetch = async () => body ? new Response(body) : new Response(null, { status: 403 });
  await discoverPage(tab.id);
  const t = getTab(tab.id);
  const [card] = t.media.values();
  Object.assign(card, { selected: 1, user_selected: true, filename: 'Renamed', user_renamed: true });
  body = mpd.replace('</AdaptationSet>', '<Representation height="720"/></AdaptationSet>');
  await discoverPage(tab.id);
  body = null;
  await discoverPage(tab.id);
  const fresh = t.media.get(card.hash);
  assert.equal(fresh.filename, 'Renamed');
  assert.deepEqual(fresh.variants.map(v => v.height), [1080, 720, 480]);
  assert.equal(fresh.variants[fresh.selected].height, 480);
  assert.equal(fresh.manifest_error, undefined);
});

test('manifest reads are bounded across the tab and an oversized body cannot suppress other players', async () => {
  frames = [documentFrame(Array.from({ length: 25 }, (_, i) => idle(src('https://streams.example/' + i + '.mpd'))))];
  let active = 0, peak = 0, count = 0;
  globalThis.fetch = async url => {
    count++;
    peak = Math.max(peak, ++active);
    await wait(3);
    active--;
    return new Response(url.endsWith('/0.mpd') ? mpd + ' '.repeat(2 * 1024 * 1024) : mpd);
  };
  await discoverPage(tab.id);
  const view = viewFor(tab.id);
  assert.equal(count, 12);
  assert.equal(peak, 3);
  assert.ok(view.tab.scan.limited);
  assert.equal(view.media.filter(m => m.variants.length === 2).length, 11);
  assert.equal(view.media.filter(m => m.manifest_error).length, 1);
});

test('gallery links are checked only on request, stay separate and survive a fresh page analysis', async () => {
  const links = Array.from({ length: 52 }, (_, id) => ({ url: 'https://video.example/watch?id=' + id }));
  frames = [documentFrame([], [...links, links[0]])];
  const probes = [];
  native.request = async (cmd, args) => {
    probes.push(args.url);
    if (probes.length === 1) throw new Error('Temporarily unavailable');
    return { formats: [{ height: 480 }, { height: 720 }], webpage_url: args.url, title: 'Lecture' };
  };
  await discoverPage(tab.id);
  const t = getTab(tab.id);
  assert.equal(t.scan.links.length, 48);
  assert.ok(t.scan.limited);
  await discoverLink(tab.id, 'https://unlisted.example/watch?v=anything');
  assert.deepEqual(probes, []);
  await discoverLink(tab.id, links[0].url);
  assert.equal(t.scan.links[0].status, 'error');
  const first = await discoverLink(tab.id, links[0].url);
  const second = await discoverLink(tab.id, links[1].url);
  assert.deepEqual(probes, [links[0].url, links[0].url, links[1].url]);
  await probePage(tab.id, tab.url);
  await discoverPage(tab.id);
  assert.equal(t.media.size, 3);
  assert.deepEqual(t.media.get(first.media_hash).variants.map(v => v.height), [720, 480]);
  assert.equal(t.media.get(second.media_hash).url, links[1].url);
  assert.equal(t.scan.links.at(-1).url, links[49].url);
  onTabUrlChanged(tab.id, tab.url + '/next', { spa: true });
  assert.equal(t.media.size, 0);
  assert.equal(t.scan, null);
});

const watchUrl = 'https://video.example/watch/17';
async function mockWatch(t, url = watchUrl) {
  const watch = { id: 87, windowId: 9, active: false, incognito: false, mutedInfo: { muted: false }, status: 'complete', title: 'Demo' };
  frames = [documentFrame([], [{ url }])];
  await discoverPage(tab.id);
  const closed = [], visited = [];
  const previous = chrome.tabs;
  const settings = state.settings;
  const listener = { addListener() {}, removeListener() {} };
  t.after(() => { chrome.tabs = previous; state.settings = settings; });
  state.settings = { ...settings };
  chrome.tabs = {
    ...previous, get: async id => id === tab.id ? { ...tab, windowId: 9, incognito: false } : watch,
    create: async options => Object.assign(watch, options),
    update: async (_, options) => {
      if (options.muted !== undefined) watch.mutedInfo.muted = options.muted;
      if (options.url) {
        assert.equal(watch.active, false);
        assert.equal(watch.mutedInfo.muted, true);
        visited.push(options.url);
      }
      return Object.assign(watch, options);
    },
    onRemoved: listener, onActivated: listener, onDetached: listener, onMoved: listener,
    remove: async id => closed.push(id),
  };
  native.request = async cmd => { if (cmd === 'probe') throw new Error("This URL isn't supported."); };
  return { watch, closed, visited };
}

test('Check qualities recovers an unsupported watch link with a script-rendered player', async t => {
  const url = watchUrl;
  const { watch, closed, visited } = await mockWatch(t);
  let reads = 0;
  chrome.scripting.executeScript = async ({ target, world }) => {
    if (target.tabId !== watch.id || world === 'MAIN') return [];
    return [{ frameId: 0, documentId: 'rendered', result: {
      frameUrl: url, title: 'Demo', players: ++reads === 1 ? [] : [idle(src(low, 480), src(high, 1080))],
    } }];
  };
  const result = await discoverLink(tab.id, url);
  const owner = getTab(tab.id);
  assert.ok(result?.media_hash, owner.scan.links[0]?.error);
  const card = owner.media.get(result.media_hash);
  assert.deepEqual(card.variants.map(v => v.height), [1080, 480]);
  assert.equal(owner.scan.links.length, 0);
  assert.deepEqual(closed, [watch.id]);
  assert.deepEqual(visited, [url]);
  assert.equal(card.page_url, url);
  assert.equal(card.tab_id, tab.id);
  const { job_id } = await startMediaAction(card, { variantIndex: 1 });
  const req = state.jobs.get(job_id).request;
  assert.equal(req.url, low);
  assert.equal(req.headers.Referer, 'https://video.example/');
  chrome.scripting.executeScript = async () => frames;
  await discoverPage(tab.id);
  await enrichTab(tab.id);
  assert.equal(owner.media.size, 1);
  assert.equal(owner.scan.links.length, 0);
  assert.equal(card.page_title, 'Demo');
  onTabUrlChanged(tab.id, tab.url + '/next', { spa: true });
  assert.equal(owner.media.size, 0);
});

test('Deep scan joins early API formats on the copy, preserves them on passive scans and keeps diagnostics local', async t => {
  const { watch, visited, closed } = await mockWatch(t);
  const actions = [];
  chrome.scripting.executeScript = async ({ target, func, world }) => {
    if (func.name === 'collectPageInfo') return [documentFrame([idle(src(low, 480))])];
    if (func.name === 'responseSnapshot') {
      assert.equal(target.tabId, watch.id);
      assert.equal(world, 'MAIN');
      return [{ documentId: 'main', result: { early: true, inspected: 3, players: [{
        ...idle(src(low, 480), src(high, 1080)), title: 'Private watch title',
      }] } }];
    }
    if (func.name === 'initializePlayer' || func.name === 'revealQualityMenu') actions.push(target.tabId);
    return [];
  };
  await discoverPage(tab.id);
  assert.deepEqual(visited, []);
  await discoverPage(tab.id, { deep: true });
  assert.deepEqual(visited, [tab.url]);
  assert.deepEqual(closed, [watch.id]);
  assert.deepEqual(actions, []);
  const owner = getTab(tab.id);
  assert.equal(owner.media.size, 1);
  const [m] = owner.media.values();
  assert.deepEqual(m.variants.map(v => v.url), [high, low]);
  const text = JSON.stringify(viewFor(tab.id).tab.scan.diagnostics);
  assert.match(text, /API check from page load.*3 responses.*1 media group/);
  assert.doesNotMatch(text, /token|https|example|private watch|a%2B/i);
  await discoverPage(tab.id);
  assert.deepEqual(m.variants.map(v => v.url), [high, low]);
  await discoverPage(tab.id, { deep: true, browser: false });
  assert.equal(owner.scan.status, 'error');
  assert.deepEqual(visited, [tab.url]);
});

test('active initialization is scoped to a hidden owned document and rereads responses after an overlay', async t => {
  const { watch, closed } = await mockWatch(t);
  const stages = [];
  chrome.scripting.executeScript = async ({ target, func, args }) => {
    assert.equal(target.tabId, watch.id);
    const reply = result => [{ frameId: 0, documentId: 'watch-doc', result }];
    if (func.name === 'collectPageInfo') return [
      ...reply({ frameUrl: watchUrl, players: [idle()] }),
      { documentId: 'sidebar', frameId: 1, result: { frameUrl: 'https://side.example/widget', players: [
        idle(src('https://side.example/ad1.mp4', 480), src('https://side.example/ad2.mp4', 720)),
      ] } },
    ];
    if (target.documentIds[0] === 'sidebar') return [];
    assert.deepEqual(target.documentIds, ['watch-doc']);
    if (func.name === 'initializePlayer') {
      const phase = args[0];
      if (phase === -1) return reply({ score: 85, hasVideo: true, hasControl: true });
      stages.push(phase);
      // The video itself is covered, only its dedicated control can be used.
      return reply({ attempted: phase === 2 ? 1 : 0 });
    }
    if (func.name === 'responseSnapshot') return reply({ early: true, inspected: 1,
      players: stages.includes(2) ? [idle(src(low, 480), src(high, 1080))] : [] });
    return [];
  };
  const result = await discoverLink(tab.id, watchUrl);
  const owner = getTab(tab.id);
  assert.ok(result?.media_hash, owner.scan.links[0]?.error);
  assert.deepEqual(owner.media.get(result.media_hash).variants.map(v => v.url), [high, low]);
  assert.equal(stages[0], 0);
  assert.ok(stages.includes(1));
  assert.equal(stages.filter(s => s === 2).length, 1);
  assert.deepEqual(closed, [watch.id]);
  assert.equal(owner.media.size, 1);
  assert.match(owner.scan.diagnostics.lines.join(' '), /play control/);
});

test('a successful deep rescan can retire stale labelled files, while a failed read preserves them', async t => {
  const { watch } = await mockWatch(t);
  let mode = 'loaded';
  chrome.scripting.executeScript = async ({ target, func }) => {
    if (func.name === 'collectPageInfo') {
      if (mode === 'unreadable' && target.tabId === watch.id) return [];
      return [documentFrame([idle()])];
    }
    if (func.name === 'readQualityMenus') return [{ documentId: 'main', result: { labels: ['480p', '1080p'], players: [] } }];
    if (func.name === 'responseSnapshot') return [{ documentId: 'main', result: {
      early: true, players: mode === 'loaded' ? [idle(src(low, 480), src(high, 1080))] : [],
    } }];
    return [];
  };
  const scan = () => driveClock(t, () => discoverPage(tab.id, { deep: true }));
  const owner = getTab(tab.id);
  await scan();
  const [existing] = owner.media.values();
  assert.deepEqual(existing.variants.map(v => v.url), [high, low]);
  mode = 'unreadable';
  await scan();
  assert.deepEqual([...owner.media.values()], [existing]);
  mode = 'labels';
  await scan();
  assert.equal(owner.media.size, 0);
  assert.match(owner.scan.hint, /quality|labels/i);
});

test('protection on a later scan retires old files even after the temporary player unmounts', async t => {
  const { watch } = await mockWatch(t);
  let mode = 'clear';
  chrome.scripting.executeScript = async ({ target, func }) => {
    if (func.name === 'collectPageInfo') {
      if (mode === 'unmounted' && target.tabId === watch.id) return [documentFrame([])];
      return [documentFrame([{ ...idle(), protected: mode === 'protected' }])];
    }
    if (func.name === 'responseSnapshot') return [{ documentId: 'main', result: { early: true,
      protected: mode === 'unmounted', players: mode === 'clear' ? [idle(src(low, 480), src(high, 1080))] : [],
    } }];
    return [];
  };
  const owner = getTab(tab.id);
  for (const detection of ['unmounted', 'protected']) {
    mode = 'clear';
    await driveClock(t, () => discoverPage(tab.id, { deep: true }));
    assert.equal(owner.media.size, 1);
    mode = detection;
    await driveClock(t, () => discoverPage(tab.id, { deep: true }));
    assert.equal(owner.media.size, 0, detection);
    assert.match(owner.scan.hint, /protected/i);
  }
});

test('protection survives player removal and blocks both buffered hints and a partial helper result', async t => {
  const { watch, closed } = await mockWatch(t);
  native.request = async () => ({ extractor: 'Generic', formats: [{ ext: 'mp4', height: 720 }] });
  chrome.scripting.executeScript = async ({ func }) => {
    const reply = result => [{ frameId: 0, documentId: 'watch-doc', result }];
    if (func.name === 'collectPageInfo') {
      events.response({ tabId: watch.id, requestId: 'protected', frameId: 0, documentId: 'watch-doc',
        url: low, type: 'media', statusCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }] });
      return reply({ frameUrl: watchUrl, players: [] });
    }
    if (func.name === 'responseSnapshot') return reply({ early: true, protected: true, players: [] });
    return [];
  };
  await discoverLink(tab.id, watchUrl);
  const owner = getTab(tab.id);
  assert.equal(owner.media.size, 0);
  assert.match(owner.scan.links[0].error, /protected/i);
  assert.deepEqual(closed, [watch.id]);
});

test('a labelled file-type check is same-origin, rejects non-media MIME types and never plays when sufficient', async t => {
  const { watch } = await mockWatch(t);
  const paths = ['/media/low?sig=a%2Bb', '/media/high', '/media/bad', '/media/account/login'];
  const urls = paths.map(path => new URL(path, watchUrl).href);
  const inspected = [], actions = [];
  chrome.scripting.executeScript = async ({ func, args, target }) => {
    assert.equal(target.tabId, watch.id);
    const reply = result => [{ frameId: 0, documentId: 'main', result }];
    if (func.name === 'collectPageInfo') return reply({ frameUrl: watchUrl, players: [idle()] });
    if (func.name === 'responseSnapshot') return reply({ early: true, inspected: 1, players: [
      idle(src(urls[0], 480), src(urls[1], 720), src(urls[2], 2160), src(urls[3], 360), src('https://cdn.example/media/foo', 1440)),
    ] });
    if (func.name === 'initializePlayer') {
      if (args[0] > 0) actions.push(args[0]);
      return reply({ score: 75, hasVideo: true });
    }
    if (func.name === 'videoType') {
      inspected.push(args);
      return reply(args[0] === urls[2] ? 'text/html' : 'video/mp4');
    }
    return [];
  };
  const result = await discoverLink(tab.id, watchUrl);
  assert.ok(result?.media_hash);
  assert.deepEqual(inspected, urls.slice(0, 3).map(url => [url, true]));
  assert.deepEqual(actions, []);
  const card = getTab(tab.id).media.get(result.media_hash);
  assert.deepEqual(card.variants.map(v => v.url), [urls[1], urls[0]]);
});

// Advance through the full temporary visit without making each slow-player
// fixture wait ten real seconds. Let the worker drain promises between polls.
async function checkLatePlayer(t, { availableAfter, sources, hints = [] }) {
  const { watch, closed } = await mockWatch(t);
  const start = Date.now() - 15_000;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const checked = [];
  chrome.scripting.executeScript = async ({ target, func, args }) => {
    assert.equal(target.tabId, watch.id);
    const reply = result => [{ frameId: 0, documentId: 'watch-doc', result }];
    if (func.name === 'collectPageInfo') return reply({ frameUrl: watchUrl, players: [idle(), ...hints] });
    if (func.name === 'readQualityMenus') return reply({ labels: ['480p', '1080p'], players: [] });
    if (func.name === 'initializePlayer') return reply({ score: 85, hasVideo: true });
    if (func.name === 'responseSnapshot') return reply({ early: true,
      players: Date.now() - start >= availableAfter ? [idle(...sources)] : [] });
    if (func.name === 'videoType') {
      checked.push(args[0]);
      return reply('video/mp4');
    }
    return [];
  };
  const pending = discoverLink(tab.id, watchUrl);
  for (let ms = 0; ms <= 15_000; ms += 100) {
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(100);
  }
  const result = await pending;
  const owner = getTab(tab.id);
  assert.deepEqual(closed, [watch.id]);
  assert.ok(result?.media_hash, owner.scan.links[0]?.error);
  assert.equal(owner.media.size, 1);
  return { checked, variants: owner.media.get(result.media_hash).variants.map(v => v.url) };
}

test('a final-poll HEAD confirmation produces download options for the labelled player', async t => {
  const urls = ['/media/episode/480', '/media/episode/1080'].map(path => new URL(path, watchUrl).href);
  const { checked, variants } = await checkLatePlayer(t, {
    availableAfter: 9_500, sources: [src(urls[0], 480), src(urls[1], 1080)],
  });
  assert.deepEqual(checked, urls);
  assert.deepEqual(variants, [urls[1], urls[0]]);
});

test('an unrelated preview cannot resolve a labelled player before its late sources arrive', async t => {
  const { variants } = await checkLatePlayer(t, {
    availableAfter: 7_000, sources: [src(low, 480), src(high, 1080)],
    hints: [{ ...idle(src('https://media.example/gallery/preview.mp4')), hint: true }],
  });
  assert.deepEqual(variants, [high, low]);
});

test('an untyped quality menu is checked even if an earlier unrelated response has no eligible endpoints', async t => {
  const urls = ['elm', 'ash'].map(path => new URL('/media/files/' + path, watchUrl).href);
  const { checked, variants } = await checkLatePlayer(t, {
    availableAfter: Infinity, sources: [], hints: [
      { ...idle(src('https://others.example/media/one', 480), src('https://others.example/media/two', 1080)), api: true, metadata: true },
      { ...idle(src(urls[0], 480), src(urls[1], 1080)), menu: true, metadata: true },
    ],
  });
  assert.deepEqual(checked, urls);
  assert.deepEqual(variants, [urls[1], urls[0]]);
});

async function driveClock(t, task) {
  const start = Date.now() - 18_000;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const result = task();
  for (let ms = 0; ms <= 18_000; ms += 100) {
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(100);
  }
  t.mock.timers.reset();
  return result;
}

test('matched request MIME fills the corresponding extensionless declaration without adding unrelated responses', async t => {
  const { watch } = await mockWatch(t);
  const url = 'https://other.example/media/opaque?sig=a%2Bb';
  chrome.scripting.executeScript = async ({ func }) => {
    if (func.name !== 'collectPageInfo') return [];
    for (const [link, doc] of [[url, 'movie'], [url + 'x', 'old'], [url + 'preview', 'movie']]) {
      events.response({ tabId: watch.id, requestId: link, frameId: 0, documentId: doc, url: link, method: 'GET',
        type: 'media', statusCode: 206, responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }] });
    }
    return [{ frameId: 0, documentId: 'movie', result: { frameUrl: watchUrl,
      players: [idle(src(low, 480), src(url, 1080), src(url + 'x', 2160))] } }];
  };
  const result = await driveClock(t, () => discoverLink(tab.id, watchUrl));
  assert.deepEqual(getTab(tab.id).media.get(result.media_hash).variants.map(v => [v.height, v.url]), [[1080, url], [480, low]]);
});

for (const mode of ['off', 'disabled', 'fast', 'async', 'no-change', 'already-selected', 'closed-menu', 'api-only', 'api-files', 'protected', 'cancelled']) {
  test('quality selection in the temporary player · ' + mode, async t => {
    const { watch, closed } = await mockWatch(t);
    const labels = ['1080p', '480p'];
    const first = mode === 'api-files' ? 'https://video.example/media/ash?sig=a%2Bb' : 'https://other.example/ash.mp4?token=a%2Bb';
    const second = mode === 'api-files' ? 'https://video.example/media/elm' : 'https://other.example/elm.mp4';
    state.settings.quality_option_scan = mode !== 'disabled';
    const changes = [];
    let current = mode === 'already-selected' ? second : '', pending = '', ready = 0;
    const play = [], api = [];
    let opened = 0;
    chrome.scripting.executeScript = async ({ target, func, args }) => {
      assert.equal(target.tabId, watch.id);
      const reply = result => [{ frameId: 0, documentId: 'movie', result }];
      if (func.name === 'collectPageInfo') {
        if (pending && Date.now() >= ready) { current = pending; pending = ''; }
        return reply({ frameUrl: watchUrl, players: [{ ...idle(...(current ? [src(current)] : [])), current, playerId: 'player' }] });
      }
      if (func.name === 'readQualityMenus') return reply({ labels, players: [] });
      if (func.name === 'initializePlayer') {
        if (args[0] > 0) play.push(args[0]);
        return reply({ score: 80, hasVideo: true });
      }
      if (func.name === 'responseSnapshot') return reply({ early: true, protected: mode === 'protected' && !!changes.length,
        players: current ? [idle(src(current))] : api });
      if (func.name === 'videoType' && mode === 'api-files' && args[1]) return reply('video/mp4');
      if (func.name === 'revealQualityMenu' && mode === 'closed-menu') return reply(++opened <= 2);
      if (func.name !== 'tryQualityOption') return [];
      if (mode === 'closed-menu' && opened < 2) return reply(null);
      if (pending) changes.push('overlap');
      const label = labels.find(value => !args[0].includes(value) && (mode !== 'already-selected' || value !== '480p'));
      if (!label) return reply({ available: labels });
      changes.push(label);
      if (mode === 'cancelled') state.settings.quality_option_scan = false;
      const chosen = label === labels[0] ? first : second, before = current;
      if (mode === 'api-only' || mode === 'api-files') api.push(idle(src(chosen, parseInt(label))));
      else if (mode === 'async') { pending = chosen; ready = Date.now() + 800; }
      else if (mode !== 'no-change') current = chosen;
      return reply({ label, available: labels, playerId: 'player', before, current,
        previousLabel: before === second ? '480p' : '' });
    };
    const result = await driveClock(t, () => discoverLink(tab.id, watchUrl, { qualities: mode !== 'off' }));
    const owner = getTab(tab.id);
    assert.deepEqual(closed, [watch.id]);
    if (mode === 'off' || mode === 'disabled') assert.deepEqual(changes, []);
    else if (['protected', 'cancelled', 'already-selected', 'no-change'].includes(mode)) assert.deepEqual(changes, ['1080p']);
    else assert.deepEqual(changes, labels);
    assert.doesNotMatch(JSON.stringify(owner.scan.diagnostics), /token|https|example|ash\.mp4/i);
    if (['off', 'disabled', 'no-change', 'protected'].includes(mode)) {
      assert.equal(owner.media.size, 0);
      assert.match(owner.scan.links[0].error, mode === 'protected' ? /protected/i : /qualit/i);
    } else if (mode !== 'cancelled') {
      assert.deepEqual(play, []);
      assert.equal(owner.media.size, 1);
      const card = owner.media.get(result.media_hash);
      assert.deepEqual(card.variants.map(v => [v.height, v.url]), [[1080, first], [480, second]]);
      for (const [index, url] of [first, second].entries()) {
        const { job_id } = await startMediaAction(card, { variantIndex: index });
        assert.equal(state.jobs.get(job_id).request.url, url);
      }
    }
  });
}

test('measure unlabelled same-origin MP4 alternatives in the hidden player without changing playback', async t => {
  const { watch } = await mockWatch(t);
  const files = ['elm', 'ash'].map(id => 'https://video.example/media/' + id + '.mp4');
  const actions = [], measurements = [];
  chrome.scripting.executeScript = async ({ func, args, target }) => {
    assert.equal(target.tabId, watch.id);
    const reply = result => [{ frameId: 0, documentId: 'movie', result }];
    if (func?.name === 'collectPageInfo') return reply({ frameUrl: watchUrl, players: [idle(
      ...files.map(file => src(file)), src('https://other.example/media/cross.mp4'), src('https://video.example/media/360p.mp4', 360),
    )] });
    if (func?.name === 'initializePlayer' && args[0] === -1) return reply({ score: 85, hasVideo: true });
    if (func?.name === 'videoType') {
      measurements.push(args);
      return reply({ type: 'video/mp4', height: args[0] === files[0] ? 480 : 720 });
    }
    if (['initializePlayer', 'tryQualityOption', 'revealQualityMenu'].includes(func?.name)) actions.push(func.name);
    return [];
  };
  const result = await driveClock(t, () => discoverLink(tab.id, watchUrl));
  assert.deepEqual(measurements, files.map(file => [file, false, true]));
  assert.deepEqual(actions, []);
  const card = getTab(tab.id).media.get(result.media_hash);
  assert.deepEqual(card.variants.map(v => v.height || null), [720, 480, 360, null]);
});

test('a two-level menu that closes each time can yield up to six distinct quality choices', async t => {
  await mockWatch(t);
  state.settings.quality_option_scan = true;
  const labels = ['2160p', '1440p', '1080p60', '720p60', '480p', '360p', '240p'];
  const changes = [], plays = [];
  let page = 0, current = '';
  chrome.scripting.executeScript = async ({ func, args }) => {
    const reply = result => [{ frameId: 0, documentId: 'movie', result }];
    if (func.name === 'collectPageInfo') return reply({ frameUrl: watchUrl, players: [{
      playerId: 'movie', current, sources: current ? [src(current)] : [],
    }] });
    if (func.name === 'initializePlayer') {
      if (args[0] > 0) plays.push(args[0]);
      return reply({ score: 85, hasVideo: true, hasControl: true });
    }
    if (func.name === 'readQualityMenus') return reply({ labels, players: [] });
    if (func.name === 'revealQualityMenu') return reply(++page <= 2);
    if (func.name === 'tryQualityOption' && page === 2) {
      const available = labels.map(l => parseInt(l, 10) + 'p');
      const label = available.find(l => !args[0].includes(l));
      changes.push(label);
      page = 0;
      const before = current;
      current = 'https://media.example/file-' + changes.length + '.mp4';
      return reply({ label, available, playerId: 'movie', before, current });
    }
    return [];
  };
  const result = await driveClock(t, () => discoverLink(tab.id, watchUrl, { qualities: true }));
  const owner = getTab(tab.id);
  assert.deepEqual(plays, []);
  assert.deepEqual(changes, ['2160p', '1440p', '1080p', '720p', '480p', '360p']);
  assert.deepEqual(owner.media.get(result.media_hash).variants.map(v => v.height), [2160, 1440, 1080, 720, 480, 360]);
});

test('only attach a blob-backed file after a matching complete GET in that player document', async t => {
  const { watch } = await mockWatch(t);
  const files = ['full', 'prefetch', 'partial', 'form', 'different-doc'].map(path => 'https://video.example/media/' + path);
  const id = 'blob:https://video.example/abc';
  chrome.scripting.executeScript = async ({ func }) => {
    const reply = result => [{ frameId: 0, documentId: 'main', result }];
    if (func.name === 'collectPageInfo') {
      for (const [i, url] of files.entries()) {
        events.response({ tabId: watch.id, requestId: 'blob-' + i, frameId: 0,
          documentId: i === 4 ? 'other' : 'main', method: i === 3 ? 'POST' : 'GET', url, type: 'xmlhttprequest',
          statusCode: i === 2 ? 206 : 200, responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }] });
      }
      return reply({ frameUrl: watchUrl, players: [{ ...idle(src(low, 480)), blob: id }] });
    }
    if (func.name === 'responseSnapshot') return reply({ early: true, players: [], blobs:
      files.map((url, i) => ({ id: i === 1 ? id + '-unused' : id, url })) });
    return [];
  };
  const result = await discoverLink(tab.id, watchUrl);
  const owner = getTab(tab.id);
  assert.equal(owner.media.size, 1);
  assert.deepEqual(owner.media.get(result.media_hash).variants.map(v => v.url), [low, files[0]]);
  assert.match(owner.scan.diagnostics.lines.join(' '), /complete video request/);
});

test('a verified MP4 Blob is measured locally, with only its HTTP address used for the download', async t => {
  const { watch } = await mockWatch(t);
  const file = 'https://cdn.example/media/opaque', id = 'blob:https://video.example/b01';
  const requests = [];
  chrome.scripting.executeScript = async ({ func, args }) => {
    const reply = result => [{ frameId: 0, documentId: 'movie', result }];
    if (func?.name === 'collectPageInfo') {
      events.response({ tabId: watch.id, frameId: 0, documentId: 'movie', requestId: 'one', method: 'GET',
        url: file, type: 'xmlhttprequest', statusCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }] });
      return reply({ frameUrl: watchUrl, players: [{ ...idle(), blob: id }] });
    }
    if (func?.name === 'responseSnapshot') return reply({ early: true, players: [], blobs: [{ id, url: file }] });
    if (func?.name === 'initializePlayer' && args[0] === -1) return reply({ score: 80, hasVideo: true });
    if (func?.name === 'videoType') {
      requests.push(args);
      return reply({ type: 'video/mp4', height: 720 });
    }
    return [];
  };
  const result = await driveClock(t, () => discoverLink(tab.id, watchUrl));
  assert.deepEqual(requests, [[id, false, true]]);
  const media = getTab(tab.id).media.get(result.media_hash);
  assert.deepEqual(media.variants.map(v => [v.height, v.url]), [[720, file]]);
  const { job_id } = await startMediaAction(media);
  assert.equal(state.jobs.get(job_id).request.url, file);
});

test('disabling player actions leaves late API checks on and never attaches to a sidebar', async t => {
  const { watch } = await mockWatch(t);
  let steps = 0;
  const actions = [], documents = [];
  state.settings.active_player_scan = false;
  chrome.scripting.executeScript = async ({ target, func }) => {
    if (func.name === 'collectPageInfo') return [
      { frameId: 0, documentId: 'watch-doc', result: { frameUrl: watchUrl, players: [idle()] } },
      { frameId: 2, documentId: 'sidebar', result: { frameUrl: 'https://side.example/ad', players: [] } },
    ];
    if (func.name === 'responseSnapshot') {
      documents.push([target.tabId, ...target.documentIds]);
      return [{ documentId: 'watch-doc', result: { early: false, inspected: 2,
        players: ++steps > 2 ? [idle(src(low, 480), src(high, 1080))] : [] } }];
    }
    if (['initializePlayer', 'revealQualityMenu', 'mountPlayerFrame', 'videoType'].includes(func.name)) actions.push(func.name);
    return [];
  };
  const result = await discoverLink(tab.id, watchUrl, { active: true });
  const owner = getTab(tab.id);
  assert.ok(result?.media_hash);
  assert.equal(owner.media.get(result.media_hash).variants.length, 2);
  assert.ok(documents.every(([tabId, id]) => tabId === watch.id && id === 'watch-doc'));
  assert.deepEqual(actions, []);
  assert.match(owner.scan.diagnostics.lines.join(' '), /API check after page load.*Active playback was off/);
});

test('link checks honour the tab preference and specific access errors, never visiting the page', async t => {
  const { visited } = await mockWatch(t);
  const owner = getTab(tab.id);
  state.settings.browser_link_scan = false;
  await discoverLink(tab.id, watchUrl);
  assert.match(owner.scan.links[0].error, /muted tab|browser check/i);
  state.settings.browser_link_scan = true;
  for (const error of ['HTTP Error 429', 'Sign in first.', 'This video is DRM protected.', 'HTTP Error 403: Forbidden']) {
    native.request = async () => { throw new Error(error); };
    await discoverLink(tab.id, watchUrl);
    assert.equal(owner.scan.links[0].error, error);
  }
  assert.deepEqual(visited, []);
});

test('a generic best-only response gains labelled options from the player and allows a recheck after dismissal', async t => {
  const { visited } = await mockWatch(t);
  native.request = async () => ({ extractor: 'HTML5MediaEmbed', formats: [{ ext: 'mp4' }, { ext: 'mp4' }] });
  chrome.scripting.executeScript = async () => [{ frameId: 0, result: {
    frameUrl: watchUrl, players: [idle(src(low, 480), src(high, 1080)), { ...idle(src('https://cdn.example/preview.mp4')), hint: true }],
  } }];
  const { media_hash } = await discoverLink(tab.id, watchUrl);
  const owner = getTab(tab.id);
  assert.equal(owner.media.size, 1);
  const card = owner.media.get(media_hash);
  assert.deepEqual(card.variants.map(v => v.height), [1080, 480]);
  card.dismissed = true;
  chrome.scripting.executeScript = async () => frames;
  await discoverPage(tab.id);
  assert.equal(owner.scan.links[0].url, watchUrl);
  state.settings.browser_link_scan = false;
  const retry = await discoverLink(tab.id, watchUrl);
  assert.equal(owner.media.get(retry.media_hash).type, 'ytdlp');
  assert.deepEqual(visited, [watchUrl]);
});

test('a linked player with empty helper formats resolves an extensionless manifest in the right document', async t => {
  const { watch, visited } = await mockWatch(t);
  const manifest = 'https://stream.example/signed?id=90';
  const calls = [];
  native.request = async (_, request) => {
    assert.equal(request.headers.Referer, 'https://player.example/');
    return { formats: [] };
  };
  const embed = 'https://embed.example/player/1';
  chrome.scripting.executeScript = async ({ world }) => {
    if (world === 'MAIN') return [];
    for (const [doc, url] of [['stale', 'https://ad.example/banner.mpd'], ['player', manifest]]) {
      events.response({ tabId: watch.id, requestId: doc, frameId: 7, documentId: doc, url, type: 'xmlhttprequest',
        statusCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'application/dash+xml' }] });
    }
    return [
      { ...documentFrame([]), result: { frameUrl: watchUrl, players: [] } },
      { documentId: 'player', frameId: 7, result: { frameUrl: embed, players: [] } },
    ];
  };
  globalThis.fetch = async url => { calls.push(url); return new Response(mpd); };
  const result = await discoverLink(tab.id, watchUrl);
  const owner = getTab(tab.id);
  assert.ok(result?.media_hash, owner.scan.links[0]?.error);
  assert.deepEqual(visited, [watchUrl]);
  assert.deepEqual(calls, [manifest]);
  assert.equal(state.tabs.has(watch.id), false);
  const m = owner.media.get(result.media_hash);
  assert.deepEqual(m.variants.map(v => v.height), [1080, 480]);
  assert.equal(m.headers.Referer, 'https://embed.example/');
  assert.equal(m.frame_url, embed);
  assert.equal(m.url, manifest);
});

test('a navigation during a rendered link check discards the result and closes the temporary tab', async t => {
  const { watch, closed } = await mockWatch(t);
  chrome.scripting.executeScript = async () => {
    onTabUrlChanged(tab.id, tab.url + '/next', { spa: true });
    return [{ frameId: 0, result: { frameUrl: watchUrl, players: [idle(src(low))] } }];
  };
  await discoverLink(tab.id, watchUrl);
  assert.equal(getTab(tab.id).scan, null);
  assert.equal(getTab(tab.id).media.size, 0);
  assert.deepEqual(closed, [watch.id]);
});

test('a lazy embedded player is offered separately without visiting it or following recommendations', async t => {
  const { visited } = await mockWatch(t);
  const embedded = 'https://player.example/embed/42';
  const watchFrame = { frameUrl: watchUrl, players: [], links: [
    { url: 'https://video.example/watch/42' }, { url: embedded, embed: true },
  ] };
  chrome.scripting.executeScript = async () => [{ frameId: 0, result: watchFrame }];
  await discoverLink(tab.id, watchUrl);
  const owner = getTab(tab.id);
  assert.deepEqual(visited, [watchUrl]);
  assert.deepEqual(owner.scan.links.map(l => l.url), [embedded]);
  assert.equal(owner.scan.links[0].parent, watchUrl);
  native.request = async (_, request) => {
    assert.equal(request.url, embedded);
    return { formats: [{ height: 720 }] };
  };
  const result = await discoverLink(tab.id, embedded);
  assert.equal(owner.media.get(result.media_hash).scan_link, watchUrl);
  chrome.scripting.executeScript = async () => frames;
  await discoverPage(tab.id);
  assert.equal(owner.scan.links.length, 0);
});

test('an opt-out while the helper is busy stops a fallback, as does a per-click opt-out', async t => {
  const { visited } = await mockWatch(t);
  native.request = async () => {
    state.settings.browser_link_scan = false;
    throw new Error('Unsupported URL');
  };
  await discoverLink(tab.id, watchUrl);
  state.settings.browser_link_scan = true;
  native.request = async () => { throw new Error('Unsupported URL'); };
  await discoverLink(tab.id, watchUrl, { browser: false });
  assert.deepEqual(visited, []);
});

test('SPA watch routes invalidate the previous scan but ordinary in-page anchors do not', async () => {
  const current = getTab(tab.id);
  current.scan = { status: 'done', links: [] };
  onTabUrlChanged(tab.id, tab.url + '#section', { spa: true });
  assert.equal(current.scan.status, 'done');
  onTabUrlChanged(tab.id, tab.url + '#/watch/42', { spa: true });
  assert.equal(current.scan, null);
});

test('a recycled URL cannot displace a different card after the player changes its first file', async () => {
  const mid = 'https://media.example/mid.mp4';
  for (const players of [[idle(src(low, 480), src(high, 1080))],
    [idle(src(mid, 720), src(high, 1080))],
    [idle(src(mid, 720), src(high, 1080)), idle(src(low, 480))]]) {
    frames = [documentFrame(players)];
    await discoverPage(tab.id);
  }
  assert.deepEqual([...getTab(tab.id).media.values()].map(m => m.variants.map(v => v.url)), [[high, mid], [low]]);
});

test('rescan retires replaced signed sources, keeping unrelated sniffed files', async () => {
  receive('https://cdn.example/observed.mp4');
  await wait(10);
  for (const signature of ['&sig=1', '&sig=2']) {
    frames = [documentFrame([idle(src(low + signature, 480), src(high + signature, 1080))])];
    await discoverPage(tab.id);
  }
  const items = [...getTab(tab.id).media.values()];
  assert.equal(items.length, 2);
  assert.equal(items[0].url, 'https://cdn.example/observed.mp4');
  assert.equal(items[1].url, low + '&sig=2');
});

test('a second scan cannot race the first, and navigation drops late scan, manifest and link results', async () => {
  const url = 'https://cdn.example/embed';
  for (const phase of ['dom', 'manifest', 'link']) {
    const t = getTab(tab.id);
    t.url = tab.url;
    let finish, reads = 0;
    const deferred = () => new Promise(resolve => { finish = resolve; });
    chrome.scripting.executeScript = async ({ world, func }) => {
      if (world || func.name === 'readQualityMenus') return [];
      reads++;
      if (phase === 'dom') return deferred();
      return phase === 'manifest' ? [documentFrame([idle(src(url + '.mpd'))])] : [documentFrame([], [{ url }])];
    };
    globalThis.fetch = native.request = deferred;
    if (phase === 'link') await discoverPage(tab.id);
    const pending = phase === 'link' ? discoverLink(tab.id, url) : discoverPage(tab.id);
    await wait(10);
    await discoverPage(tab.id);
    assert.equal(reads, 1);
    onTabUrlChanged(tab.id, tab.url + '/next', { spa: true });
    finish(phase === 'dom' ? [documentFrame([idle(src(low))])] : phase === 'manifest' ? new Response(mpd) : { formats: [{ height: 720 }] });
    await pending;
    assert.equal(t.media.size, 0);
    assert.equal(t.scan, null);
  }
});

test('only an accessible page without usable candidates falls back to a fresh page probe', async () => {
  const calls = [];
  native.request = async (cmd, args) => {
    calls.push([cmd, args.url, args.refresh]);
    return { title: 'Extracted', formats: [{ height: 720 }] };
  };
  await discoverPage(tab.id);
  assert.equal(viewFor(tab.id).tab.scan.status, 'error');
  assert.deepEqual(calls, []);
  frames = [documentFrame([])];
  await discoverPage(tab.id);
  assert.deepEqual(calls, [['probe', tab.url, true]]);
  assert.equal(viewFor(tab.id).media[0].variants[0].height, 720);
});

test('a worker restart restores idle controls for unfinished scans and selected links', async () => {
  const running = { status: 'running', links: [] };
  const done = { status: 'done', links: [{ status: 'running', url: 'https://embed.example/watch/1' }] };
  for (const scan of [running, done]) {
    session = { vh_state: { tabs: [{ id: tab.id, url: tab.url, media: [], scan, probe: { status: 'running' } }] } };
    await restoreState();
    const t = getTab(tab.id);
    if (scan === running) assert.equal(t.scan, null);
    else assert.equal(t.scan.links[0].status, 'idle');
    assert.equal(t.probe, null);
  }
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

const animation = 'https://video.twimg.com/tweet_video/Ab_C-123.mp4';
const xPost = 'https://x.com/example/status/1234';
function onX(t) {
  const original = { url: tab.url, settings: state.settings };
  t.after(() => {
    clearTab(tab.id);
    state.tabs.delete(tab.id);
    tab.url = original.url;
    state.settings = original.settings;
  });
  tab.url = getTab(tab.id).url = xPost;
  state.settings = { ...state.settings, min_file_size_kb: 300, preferred_av_muxer: 'mkv',
    subtitle_languages: ['en'], show_desktop_notifications: false };
  t.mock.method(native, 'ensure', async () => ({ gif: true }));
  t.mock.method(native, 'release', () => {});
}

test('small X GIFs bypass the size filter, retain their real source and queue separately from video', async t => {
  onX(t);
  const requests = [];
  native.request = async (cmd, request) => requests.push({ cmd, request });
  const url = animation + '?tag=1&sig=a%2Bb';
  receive(url, 'video/mp4', 0, 45000);
  receive(animation.replace('tweet_video', 'amplify_video'), 'video/mp4', 0, 45000);
  receive(animation.replace('twimg.com', 'twimg.com.example.org'), 'video/mp4', 0, 45000);
  await wait(10);
  const media = viewFor(tab.id).media;
  assert.equal(media.length, 1);
  const [m] = media;
  assert.equal(m.gif, true);
  assert.equal(m.size, 45000);
  assert.equal((await startMediaAction(m, { action: 'copy' })).copy, url);
  const [save, again, video] = await Promise.all([startMediaAction(m), startMediaAction(m),
    startMediaAction(m, { action: 'download' })]);
  assert.equal(again.duplicate, true);
  assert.equal(save.job_id, again.job_id);
  assert.notEqual(save.job_id, video.job_id);
  const j = state.jobs.get(save.job_id);
  assert.equal(j.action, 'download_gif');
  assert.equal(j.quality_label, 'GIF');
  assert.equal(j.size_estimate, null);
  const r = requests.find(x => x.request.job_id === save.job_id).request;
  assert.equal(r.url, url);
  assert.equal(r.ext, 'gif');
  assert.equal(r.gif, true);
  assert.equal(r.audio_only, false);
  assert.deepEqual(r.subtitles, []);
  assert.equal(state.jobs.get(video.job_id).ext, 'mkv');
  assert.ok(!state.jobs.get(video.job_id).request.gif);
});

test('cached X players have their own post, poster and GIF, even before a network event', async t => {
  onX(t);
  const poster = 'https://pbs.twimg.com/tweet_video_thumb/Ab_C-123.jpg';
  const other = animation.replace('Ab_C-123', 'Other');
  const players = [
    { current: animation, poster, post: xPost, duration: 3.3, width: 448, height: 398, sources: [] },
    { current: other, poster, protected: true, sources: [], duration: 21, post: 'https://x.com/other/status/5678' },
    { current: low, sources: [] },
  ];
  frames = [{ frameId: 0, result: { players, posters: [poster] } }];
  await enrichTab(tab.id);
  const media = getTab(tab.id).media;
  assert.equal(media.size, 2);
  const [first, second] = media.values();
  assert.equal(first.thumbnail_url, poster);
  assert.equal(first.page_url, xPost);
  assert.equal(first.duration, 3.3);
  assert.equal(viewFor(tab.id).media[0].hash, first.hash);
  assert.equal(second.thumbnail_url, null);
  await assert.rejects(startMediaAction(second), /DRM/);
  first.user_renamed = true;
  first.filename = 'My GIF';
  receive(animation + '?tag=12');
  await wait(10);
  native.request = async () => ({ gif_url: animation, thumbnail: poster, formats: [{ height: 398 }] });
  await probePage(tab.id, xPost, { force: true });
  assert.equal(media.size, 2);
  assert.equal(first.filename, 'My GIF');
  assert.equal(first.url, animation + '?tag=12');
});

test('a pasted X GIF post uses the CDN without sending X cookies and survives navigation', async t => {
  onX(t);
  const cookies = [];
  t.mock.method(chrome.cookies, 'getAll', async ({ url }) => { cookies.push(url); return []; });
  native.request = async () => ({ gif_url: animation });
  const { media_hash } = await analyseLink(tab.id, xPost);
  onTabUrlChanged(tab.id, 'https://example.com/');
  const media = getTab(tab.id).media.get(media_hash);
  assert.equal(media.from_link, true);
  assert.equal(media.gif, true);
  const { job_id } = await startMediaAction(media);
  assert.equal(state.jobs.get(job_id).request.url, animation);
  assert.deepEqual(cookies, [xPost, animation]);
});

test('ordinary X videos cannot be saved as GIFs, and an outdated helper cannot silently save MP4', async t => {
  onX(t);
  receive(animation.replace('tweet_video', 'ext_tw_video'));
  receive(animation);
  await wait(10);
  const [regular, gif] = getTab(tab.id).media.values();
  await assert.rejects(startMediaAction(regular, { action: 'download_gif' }), /animated GIF/);
  native.ensure = async () => ({});
  const calls = t.mock.fn();
  native.request = calls;
  const { job_id } = await startMediaAction(gif);
  assert.equal(calls.mock.callCount(), 0);
  const failure = state.completed.find(c => c.job_id === job_id);
  assert.match(failure.error, /Restart VideoHelper/);
  native.ensure = async () => ({ gif: true });
  await retryCompleted(failure.id);
  assert.equal(calls.mock.calls[0].arguments[1].gif, true);
});

const { discoverAll, stopDiscoverAll } = await import('../extension/bg/detector.js');
const helperOnly = { browser: false, active: false, qualities: false };
const batchResult = url => ({ webpage_url: url, formats: [{ height: 480 }, { height: 1080 }] });

async function batchGallery() {
  const urls = [1, 2, 3].map(id => 'https://gallery.example/watch/' + id);
  frames = [documentFrame([], urls.map(url => ({ url })))];
  await discoverPage(tab.id);
  const owner = getTab(tab.id);
  assert.deepEqual(owner.scan.links.map(l => l.url), urls);
  return { owner, urls };
}

test('Scan all retries failed rows once, serializes probes and keeps going after an ordinary error', async t => {
  const { owner, urls } = await batchGallery();
  native.request = async () => { throw new Error('Temporarily unavailable'); };
  await discoverLink(tab.id, urls[0], helperOnly);
  assert.equal(owner.scan.links[0].status, 'error');

  const first = Promise.withResolvers();
  const calls = [];
  native.request = async (cmd, { url }) => {
    calls.push([cmd, url]);
    if (url === urls[0]) return first.promise;
    if (url === urls[1]) throw new Error('HTTP Error 404');
    return batchResult(url);
  };
  const scan = owner.scan;
  // The panel must get a response even while a helper probe is pending.
  await driveClock(t, () => discoverAll(tab.id, { ...helperOnly, urls: ['https://other.example/watch/unlisted'] }));
  assert.equal(viewFor(tab.id).tab.scan.batch.status, 'running');
  assert.equal(scan.batch.total, 3);
  assert.equal(scan.batch.completed, 0);
  assert.deepEqual(scan.links.map(l => l.status), ['running', 'idle', 'idle']);
  await discoverAll(tab.id, helperOnly);
  await discoverLink(tab.id, urls[2], helperOnly);
  await discoverPage(tab.id);
  assert.equal(owner.scan, scan);
  assert.deepEqual(calls, [['probe', urls[0]]]);

  await driveClock(t, () => first.resolve(batchResult(urls[0])));
  assert.deepEqual(calls, urls.map(url => ['probe', url]));
  assert.deepEqual(scan.batch, { status: 'done', total: 3, completed: 3, resolved: 2, failed: 1, offered: 0 });
  assert.deepEqual(scan.links.map(l => [l.url, l.status]), [[urls[1], 'error']]);
  assert.deepEqual([...owner.media.values()].map(m => m.scan_link), [urls[0], urls[2]]);
  assert.equal(state.jobs.size, 0);
});

test('Scan all leaves newly offered embeds for an explicit check and never follows recommendations', async t => {
  const { visited } = await mockWatch(t);
  const embedded = 'https://player.example/embed/71';
  const probes = [];
  native.request = async (cmd, { url }) => {
    probes.push([cmd, url]);
    throw new Error('Unsupported URL');
  };
  chrome.scripting.executeScript = async ({ func }) => func.name === 'collectPageInfo' ? [{
    frameId: 0, documentId: 'watch-doc', result: { frameUrl: watchUrl, players: [], links: [
      { url: embedded, embed: true }, { url: 'https://video.example/watch/next' },
    ] },
  }] : [];
  await driveClock(t, () => discoverAll(tab.id, { browser: true, active: false, qualities: false }));
  const { scan } = getTab(tab.id);
  assert.deepEqual(probes, [['probe', watchUrl]]);
  assert.deepEqual(visited, [watchUrl]);
  assert.deepEqual(scan.links.map(l => [l.url, l.parent, l.status]), [[embedded, watchUrl, 'idle']]);
  assert.deepEqual(scan.batch, { status: 'done', total: 1, completed: 1, resolved: 0, failed: 0, offered: 1 });
});

test('stopping Scan all keeps earlier videos, resets the active row and ignores a late helper result', async t => {
  const { owner, urls } = await batchGallery();
  const pending = Promise.withResolvers();
  const calls = [];
  native.request = async (_, { url }) => {
    calls.push(url);
    return url === urls[1] ? pending.promise : batchResult(url);
  };
  await driveClock(t, () => discoverAll(tab.id, helperOnly));
  assert.equal(owner.scan.batch.resolved, 1);
  assert.equal(owner.scan.links[0].status, 'running');
  stopDiscoverAll(tab.id);
  assert.ok(['stopping', 'stopped'].includes(owner.scan.batch.status));
  // The panel must be usable again while the native helper is still busy.
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(owner.scan.batch, { status: 'stopped', total: 3, completed: 1, resolved: 1, failed: 0, offered: 0 });
  assert.deepEqual(owner.scan.links.map(l => [l.url, l.status]), [[urls[1], 'idle'], [urls[2], 'idle']]);
  assert.equal(owner.scan.links[0].progress, undefined);
  await driveClock(t, () => pending.resolve(batchResult(urls[1])));
  assert.deepEqual(calls, urls.slice(0, 2));
  assert.deepEqual([...owner.media.values()].map(m => m.scan_link), [urls[0]]);
});

test('Scan all stops on HTTP 429 and leaves the remaining link untouched', async t => {
  const { owner, urls } = await batchGallery();
  const calls = [];
  native.request = async (_, { url }) => {
    calls.push(url);
    if (url === urls[1]) throw new Error('HTTP Error 429: Too Many Requests');
    return batchResult(url);
  };
  await driveClock(t, () => discoverAll(tab.id, helperOnly));
  assert.deepEqual(calls, urls.slice(0, 2));
  assert.deepEqual(owner.scan.batch, { status: 'limited', total: 3, completed: 2, resolved: 1, failed: 1, offered: 0 });
  assert.deepEqual(owner.scan.links.map(l => [l.url, l.status]), [[urls[1], 'error'], [urls[2], 'idle']]);
});

test('navigation abandons Scan all and suppresses outstanding results from the previous gallery', async t => {
  const { owner, urls } = await batchGallery();
  const pending = Promise.withResolvers();
  const calls = [];
  native.request = async (_, { url }) => { calls.push(url); return pending.promise; };
  await driveClock(t, () => discoverAll(tab.id, helperOnly));
  assert.equal(owner.scan.links[0].status, 'running');
  onTabUrlChanged(tab.id, tab.url + '/another', { spa: true });
  await driveClock(t, () => pending.resolve(batchResult(urls[0])));
  assert.deepEqual(calls, [urls[0]]);
  assert.equal(owner.scan, null);
  assert.equal(owner.media.size, 0);
});

test('a restored Scan all batch is interrupted and its unfinished row can be retried', async () => {
  const batch = { status: 'running', total: 2, completed: 1, resolved: 1, failed: 0, offered: 0 };
  const scan = { status: 'done', batch, links: [{ url: watchUrl, status: 'running', progress: 'Checking…' }] };
  session = { vh_state: { tabs: [{ id: tab.id, url: tab.url, media: [], scan }] } };
  await restoreState();
  const restored = getTab(tab.id).scan;
  assert.deepEqual(restored.batch, { ...batch, status: 'interrupted' });
  assert.deepEqual(restored.links, [{ url: watchUrl, status: 'idle' }]);
  native.request = async () => batchResult(watchUrl);
  assert.ok((await discoverLink(tab.id, watchUrl, helperOnly))?.media_hash);
});

test('Scan all stops on a browser watch-page 429 but ignores rate limits on unrelated requests', async t => {
  const { watch, visited } = await mockWatch(t);
  const { owner, urls } = await batchGallery();
  const probes = [];
  native.request = async (_, { url }) => { probes.push(url); throw new Error('Unsupported URL'); };
  const update = chrome.tabs.update;
  chrome.tabs.update = async (id, options) => {
    const result = await update(id, options);
    if (options.url) {
      const limited = options.url === urls[1];
      events.response({ tabId: watch.id, frameId: 0, requestId: 'limit-' + visited.length, method: 'GET',
        url: limited ? options.url : 'https://metrics.example/beacon', type: limited ? 'main_frame' : 'xmlhttprequest',
        statusCode: 429, responseHeaders: [{ name: 'Content-Type', value: 'text/html' }] });
    }
    return result;
  };
  chrome.scripting.executeScript = async ({ func }) => func.name === 'collectPageInfo' ? [{
    frameId: 0, documentId: 'watch-doc', result: { frameUrl: watch.url,
      players: watch.url === urls[0] ? [idle(src(low, 480), src(high, 1080))] : [] },
  }] : [];
  await driveClock(t, () => discoverAll(tab.id, { browser: true, active: false }));
  assert.deepEqual(probes, urls.slice(0, 2));
  assert.deepEqual(visited, urls.slice(0, 2));
  assert.deepEqual(owner.scan.batch, { status: 'limited', total: 3, completed: 2, resolved: 1, failed: 1, offered: 0 });
  assert.deepEqual(owner.scan.links.map(l => [l.url, l.status]), [[urls[1], 'error'], [urls[2], 'idle']]);
});

test('Scan all stops on a stream playlist 429 and keeps the blocked link retryable', async t => {
  const { watch, visited } = await mockWatch(t);
  const { owner, urls } = await batchGallery();
  const before = globalThis.fetch;
  t.after(() => { globalThis.fetch = before; });
  globalThis.fetch = async () => new Response(null, { status: 429 });
  chrome.scripting.executeScript = async ({ func }) => func.name === 'collectPageInfo' ? [{
    frameId: 0, documentId: 'watch-doc', result: { frameUrl: watch.url, players: [idle(src('https://cdn.example/a.m3u8'))] },
  }] : [];
  await driveClock(t, () => discoverAll(tab.id, { browser: true, active: false }));
  assert.deepEqual(visited, urls.slice(0, 1));
  assert.equal(owner.scan.batch.status, 'limited');
  assert.deepEqual(owner.scan.links.map(l => l.status), ['error', 'idle', 'idle']);
  assert.equal(owner.media.size, 0);
});

test('a 429 on a child playlist preserves its master choices but stops Scan all', async t => {
  const { watch, visited } = await mockWatch(t);
  const { owner, urls } = await batchGallery();
  const before = globalThis.fetch;
  t.after(() => { globalThis.fetch = before; });
  globalThis.fetch = async url => url.endsWith('master.m3u8')
    ? new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1100000,RESOLUTION=1280x720\nvideo.m3u8\n')
    : new Response(null, { status: 429 });
  chrome.scripting.executeScript = async ({ func }) => func.name === 'collectPageInfo' ? [{
    frameId: 0, documentId: 'watch-doc', result: { frameUrl: watch.url, players: [idle(src('https://cdn.example/master.m3u8'))] },
  }] : [];
  await driveClock(t, () => discoverAll(tab.id, { browser: true, active: false }));
  assert.deepEqual(visited, urls.slice(0, 1));
  assert.equal(owner.scan.batch.status, 'limited');
  assert.equal(owner.scan.batch.resolved, 1);
  assert.deepEqual(owner.scan.links.map(l => l.status), ['idle', 'idle']);
  assert.equal([...owner.media.values()][0].variants[0].height, 720);
});

test('Stop aborts an ongoing playlist request and resets its Scan all row', async t => {
  const { watch, visited } = await mockWatch(t);
  const { owner, urls } = await batchGallery();
  const before = globalThis.fetch;
  t.after(() => { globalThis.fetch = before; });
  let signal;
  globalThis.fetch = (_, options) => new Promise((resolve, reject) => {
    signal = options.signal;
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    stopDiscoverAll(tab.id);
  });
  chrome.scripting.executeScript = async ({ func }) => func.name === 'collectPageInfo' ? [{
    frameId: 0, documentId: 'watch-doc', result: { frameUrl: watch.url, players: [idle(src('https://cdn.example/a.mpd'))] },
  }] : [];
  await driveClock(t, () => discoverAll(tab.id, { browser: true, active: false }));
  assert.equal(signal?.aborted, true);
  assert.deepEqual(visited, urls.slice(0, 1));
  assert.equal(owner.scan.batch.status, 'stopped');
  assert.deepEqual(owner.scan.links.map(l => l.status), ['idle', 'idle', 'idle']);
  assert.equal(owner.media.size, 0);
});

async function checkDeferredQuality(t, preroll = '') {
  const { watch, closed } = await mockWatch(t);
  state.settings.quality_option_scan = true;
  const changes = [], stages = [];
  const labels = ['480p', '1080p'];
  chrome.scripting.executeScript = async ({ func, args }) => {
    const reply = result => [{ frameId: 0, documentId: 'movie', result }];
    const current = changes.length ? preroll : '';
    if (func.name === 'collectPageInfo') return reply({ frameUrl: watchUrl, players: [
      { playerId: 'movie', current, sources: current ? [src(current)] : [] },
    ] });
    if (func.name === 'readQualityMenus') return reply({ labels, players: [] });
    if (func.name === 'tryQualityOption') {
      changes.push('1080p');
      // The control sets a preference. No file was mounted synchronously.
      return reply({ label: '1080p', available: labels, playerId: 'movie', before: '', current: '' });
    }
    if (func.name === 'initializePlayer') {
      if (args[0] === -1) return reply({ score: current ? 0 : 85, hasVideo: true });
      if (args[0] > 0) stages.push(args[0]);
      return reply({ attempted: args[0] === 1 ? 1 : 0 });
    }
    if (func.name === 'responseSnapshot') return reply({ early: true,
      players: !preroll && stages.includes(1) ? [idle(src(low, 480), src(high, 1080))] : [] });
    return [];
  };
  await driveClock(t, () => discoverLink(tab.id, watchUrl, { browser: true, active: true, qualities: true }));
  assert.deepEqual(changes, ['1080p']);
  assert.deepEqual(closed, [watch.id]);
  return { stages, media: [...getTab(tab.id).media.values()] };
}

test('a quality preference without a file still allows the usual muted playback fallback', async t => {
  const { stages, media } = await checkDeferredQuality(t);
  assert.deepEqual(stages, [1]);
  assert.deepEqual(media.map(m => m.variants.map(v => v.url)), [[high, low]]);
});

test('a preroll mounted after a quality change cannot become the requested video', async t => {
  const { media } = await checkDeferredQuality(t, 'https://ads.example/pre-roll/360p.mp4');
  assert.equal(media.length, 0);
});

test('two codecs at one height do not satisfy a menu offering another resolution', async t => {
  await mockWatch(t);
  state.settings.quality_option_scan = true;
  const labels = ['480p', '1080p'];
  const versions = [src(low, 480), src('https://media.example/low.webm', 480)];
  const changes = [];
  chrome.scripting.executeScript = async ({ func, args }) => {
    const reply = result => [{ frameId: 0, documentId: 'movie', result }];
    if (func.name === 'collectPageInfo') return reply({ frameUrl: watchUrl, players: [{
      playerId: 'movie', current: changes.length ? high : low,
      sources: changes.length ? [...versions, src(high)] : versions,
    }] });
    if (func.name === 'readQualityMenus') return reply({ labels, players: [] });
    if (func.name === 'initializePlayer') return reply({ score: 80, hasVideo: true });
    if (func.name === 'tryQualityOption') {
      const label = labels.find(value => !args[0].includes(value));
      changes.push(label);
      return reply({ label, available: labels, playerId: 'movie', before: low, previousLabel: '480p', current: high });
    }
    return [];
  };
  const result = await driveClock(t, () => discoverLink(tab.id, watchUrl, { qualities: true }));
  assert.deepEqual(changes, ['1080p']);
  const card = getTab(tab.id).media.get(result.media_hash);
  assert.ok(card.variants.some(v => v.url === high && v.height === 1080));
});

test('taking over a temporary tab stops Scan all without closing it or visiting another link', async t => {
  const { watch, closed, visited } = await mockWatch(t);
  const { owner, urls } = await batchGallery();
  let activate;
  chrome.tabs.onActivated = { addListener(fn) { activate = fn; }, removeListener() {} };
  chrome.scripting.executeScript = async ({ func }) => {
    if (func.name !== 'collectPageInfo') return [];
    activate({ tabId: watch.id });
    return [{ frameId: 0, documentId: 'movie', result: { frameUrl: watch.url, players: [idle(src(low))] } }];
  };
  await driveClock(t, () => discoverAll(tab.id, { browser: true, active: true }));
  assert.deepEqual(visited, [urls[0]]);
  assert.deepEqual(closed, []);
  assert.equal(owner.scan.batch.status, 'stopped');
  assert.ok(owner.scan.links.every(l => l.status === 'idle'));
  assert.equal(owner.media.size, 0);
});
