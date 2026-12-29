import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext, runInNewContext } from 'node:vm';
import { planScan } from '../extension/bg/page-scan.js';
import { sourceHeight, sourceLabel } from '../extension/bg/sources.js';

// The classic script must work at document_start, with no DOM or extension APIs.
const script = readFileSync(new URL('../extension/bg/api-sources.js', import.meta.url), 'utf8');
let apiSources;
runInNewContext(script, { URL, [Symbol.for('VideoHelper.mediaScan')]: { setParser(fn) { apiSources = fn; } } });
const base = 'https://media.example/api/lookup?id=23';
const parse = (data, url = base) => JSON.parse(JSON.stringify(apiSources(data, url)));
const paths = players => players.map(p => p.sources.map(s => new URL(s.url).pathname));

test('real observer and parser extract Fetch and XHR media without disturbing the player or copying response data', async t => {
  const observerScript = readFileSync(new URL('../extension/bg/scan-observer.js', import.meta.url), 'utf8');
  const tag = '884d4231-54eb-40f3-9d87-fc4d9d879919';
  class Reply extends Response {}
  class XHR extends EventTarget {
    getResponseHeader(header) { return header === 'content-type' ? 'application/json' : null; }
    send() { this.dispatchEvent(new Event('load')); this.dispatchEvent(new Event('loadend')); }
  }
  const context = createContext({
    URL: class extends URL {}, document: Object.assign(new EventTarget(), { hidden: true }), Response: Reply,
    XMLHttpRequest: XHR, location: new URL(base), setTimeout, clearTimeout,
    performance: { getEntriesByType: () => [{ serverTiming: [{ name: 'vh-media-scan', description: tag }] }] },
  });
  runInContext(observerScript, context);
  runInContext(script, context);
  const observer = runInContext("globalThis[Symbol.for('VideoHelper.mediaScan')]", context);
  t.after(() => observer.stop(tag));
  const history = { video: { title: 'sensitive', sources: ['ignore.mp4'] } };
  const json = { data: { me: { watchHistory: [history] }, inbox: [history], video: {
    sources: [{ src: '/movie.mp4', height: 480 }, { src: '/movie.webm', height: 1080 }],
  } } };
  const reply = new Reply(JSON.stringify(json), { headers: { 'Content-Type': 'application/json' } });
  Object.defineProperty(reply, 'url', { value: 'https://media.example/graphql' });
  assert.deepEqual(await reply.json(), json);
  const xhr = Object.assign(new XHR(), { responseType: 'text', status: 200, responseURL: base + '&next',
    responseText: JSON.stringify({ payload: JSON.stringify({ player: { hlsManifestUri: '../master?sig=a%2Bb' } }),
      token: 'private-cell' }) });
  xhr.send();
  const snapshot = JSON.parse(JSON.stringify(observer.read(tag)));
  assert.equal(snapshot.inspected, 2);
  assert.doesNotMatch(JSON.stringify(snapshot), /sensitive|private-cell|ignore\.mp4/);
  const plan = planScan([{ frameId: 0, result: { frameUrl: base, players: snapshot.players } }], new Map(), base);
  assert.deepEqual(plan.groups.map(g => g.direct.map(s => sourceHeight(s.labels))), [[480, 1080]]);
  assert.deepEqual(plan.manifests.map(s => [s.type, s.url]), [['hls', 'https://media.example/master?sig=a%2Bb']]);
  context.document.baseURI = 'https://watch.example/player/';
  runInContext(`
    globalThis.__PLAYER_CONFIG__ = { renditions: [480, 1080].map(h => ({ height: h, url: h + 'p.mp4' })) };
    globalThis.videoOptions = { quality: [{ html: "720p", sourceUrl: "../video.mp4" }, { html: "1080p" }] };
    Object.defineProperty(globalThis, 'videoData', {get() { globalThis.getterRan = true; return {}; }});
  `, context);
  const live = JSON.parse(JSON.stringify(observer.read(tag)));
  assert.deepEqual(paths(live.configs), [['/player/480p.mp4', '/player/1080p.mp4'], ['/video.mp4']]);
  assert.equal(sourceHeight(live.configs[1].sources[0].labels), 720);
  assert.equal(live.inspected, 2);
  assert.equal(context.getterRan, undefined);
});

test('gallery items with their own dimensions cannot become alternate qualities of a single video', () => {
  const entries = [
    { id: 1, slug: 'first', height: 480, duration: 20, url: '/one.mp4' },
    { id: 2, slug: 'second', height: 1080, duration: 50, url: '/two.mp4' },
  ];
  assert.deepEqual(paths(parse({ data: entries })), [['/one.mp4'], ['/two.mp4']]);
  assert.deepEqual(paths(parse({ sources: entries.map(({ slug, duration, ...format }) => format) })), [['/one.mp4', '/two.mp4']]);
});

test('untyped labelled media URLs stay out of downloadable results pending content-type verification', () => {
  const players = parse({ sources: [{ src: '/media/one', height: 480 }, { src: '/media/two', height: 720 },
    { src: '/user/profile', height: 720 }, { src: '/media/no-height' }] });
  assert.deepEqual(paths(players), [['/media/one', '/media/two']]);
  const plan = planScan([{ frameId: 0, result: { frameUrl: base, players } }], new Map(), base);
  assert.equal(plan.groups.length, 0);
});

test('nested JSON exposes signed alternatives that can enrich a mounted player', () => {
  const low = 'https://media.example/api/small.mp4?token=a%2Bb&v=1+2';
  const high = 'https://cdn.example/stream?id=2';
  const players = parse({ data: { watch: { video: {
    title: '  Session   three  ', playback: { sources: [
      { file: 'small.mp4?token=a%2Bb&v=1+2', label: '480p' },
      { url: '//cdn.example/stream?id=2', mime_type: 'video/mp4; codecs="avc1"', resolution: '1920x1080' },
      { src: low, height: 480 },
    ] },
  } } } });
  assert.equal(players.length, 1);
  assert.equal(players[0].title, 'Session three');
  assert.equal(players[0].current, '');
  assert.equal(players[0].metadata, true);
  assert.deepEqual(players[0].sources.map(s => [s.url, sourceHeight(s.labels)]), [[low, 480], [high, 1080]]);
  const existing = { current: low, sources: [] };
  const plan = planScan([{ frameId: 0, result: { frameUrl: base, players: [existing, ...players] } }], new Map(), base);
  assert.equal(plan.groups.length, 1);
  assert.deepEqual(plan.groups[0].direct.map(s => [s.url, sourceHeight(s.labels)]), [[low, 480], [high, 1080]]);
});

test('playlist entries, GraphQL nodes and named file maps keep separate videos apart', () => {
  const players = parse({ data: { videos: { edges: [
    { node: { title: 'First', mediaDefinitions: [
      { videoUrl: '/v/first-small', format: 'mp4', quality: '360' },
      { video_url: '/first-hd.webm', qualityLabel: '720p' },
    ] } },
    { node: { title: 'Second', files: { progressive: [
      { link: '/second.mp4', height: 540 }, { url: '/2.m4v', height: { value: 1080 } },
    ] } } },
  ] } }, playlist: [
    { title: 'Third', streams: { '480p': '/third.mp4', HD: { src: '/third-high.mp4' } } },
    { title: 'Fourth', qualities: { '720': [{ type: 'video/webm', src: '/v/fourth' }] } },
  ] });
  assert.deepEqual(players.map(p => p.title), ['First', 'Second', 'Third', 'Fourth']);
  assert.deepEqual(paths(players), [
    ['/v/first-small', '/first-hd.webm'], ['/second.mp4', '/2.m4v'], ['/third.mp4', '/third-high.mp4'], ['/v/fourth'],
  ]);
  assert.deepEqual(players.map(p => p.sources.map(s => sourceHeight(s.labels) || sourceLabel(s.labels))),
    [[360, 720], [540, 1080], [480, 'HD'], [720]]);
});

test('typed HLS, DASH and progressive endpoints resolve relative to the response URL', () => {
  const players = parse({ player: { sources: {
    hlsManifestUrl: '../play?sig=abc%2Bdef',
    dash: { url: '/get?id=123' },
    mp4: { '480p': '/media?item=4', '1080p': '/media?item=8' },
  } } });
  const plan = planScan([{ frameId: 0, result: { frameUrl: base, players } }], new Map(), base);
  assert.deepEqual(plan.manifests.map(m => [m.type, m.url]), [
    ['hls', 'https://media.example/play?sig=abc%2Bdef'], ['dash', 'https://media.example/get?id=123'],
  ]);
  assert.deepEqual(plan.groups.map(g => g.direct.map(s => [s.url, s.ext, sourceHeight(s.labels)])), [[
    ['https://media.example/media?item=4', 'mp4', 480], ['https://media.example/media?item=8', 'mp4', 1080],
  ]]);
});

test('top-level rendition lists, manifests and quality maps work without a site-specific API path', () => {
  assert.deepEqual(paths(parse([
    { src: '/first.mp4', quality: 'SD' }, { src: '/second.mp4', quality: 'HD' },
  ])), [['/first.mp4', '/second.mp4']]);
  assert.deepEqual(paths(parse({ result: { '480p': '/one.mp4', '1080p': '/two.mp4' } })), [['/one.mp4', '/two.mp4']]);
  assert.deepEqual(paths(parse({ manifest_url: '/live/stream.m3u8?sig=42' })), [['/live/stream.m3u8']]);
  assert.deepEqual(paths(parse({ data: { player: { file: '/movie.mp4' } } })), [['/movie.mp4']]);
  assert.deepEqual(paths(parse({ type: 'application/dash+xml', url: '/stream?token=f' })), [['/stream']]);
  assert.deepEqual(paths(parse({ playlist: [{ file: 'a.mp4' }, { file: 'b.mp4' }] })), [['/api/a.mp4'], ['/api/b.mp4']]);
});

test('transparent response wrappers carry source lists while distinct video IDs remain separate', () => {
  const data = { payload: { result: { data: [
    { video_id: 'a', height: 360, file: 'first.mp4' },
    { video_id: 'b', height: 480, file: 'second.mp4' },
    { video_id: 'a', height: 720, file: 'first-high.mp4' },
  ] } } };
  assert.deepEqual(paths(parse(data)), [['/api/first.mp4', '/api/first-high.mp4'], ['/api/second.mp4']]);
  assert.deepEqual(paths(parse([
    { title: 'One', height: 360, url: 'episode-one.mp4' }, { title: 'Two', height: 720, url: 'episode-two.mp4' },
  ])), [['/api/episode-one.mp4'], ['/api/episode-two.mp4']]);
  assert.deepEqual(paths(parse({ response: { data: { file: '/download.mp4' } } })), [['/download.mp4']]);
  assert.deepEqual(paths(parse({ data: { videos: { edges: [
    { node: { title: 'One', url: '/first.mp4' } }, { node: { title: 'Two', file: '/second.mp4' } },
  ] } } })), [['/first.mp4'], ['/second.mp4']]);
});

test('common quality and typed stream descriptors expose useful labels only', () => {
  const players = parse({ video: { videoSources: [
    { src: 'one', streamType: 'hls' },
    { src: 'track/low', format: 'mp4', dimensions: { height: 360 } },
    { url: 'track/medium', container: 'mp4', resolution: '1280×720' },
    { file: 'high.mp4', rendition: '1080p' },
  ] } });
  assert.deepEqual(paths(players), [['/api/track/low', '/api/track/medium', '/api/high.mp4']]);
  assert.deepEqual(players[0].sources.map(s => sourceHeight(s.labels)), [360, 720, 1080]);
  assert.deepEqual(paths(parse({ player: { source: { src: '/endpoint?token=1', streamType: 'hls' } } })), [['/endpoint']]);
});

test('singular quality menus use only their own published files and labels, with no inference from menu order', () => {
  const players = parse({ playlist: [
    { video: { quality: [
      { name: '360p', url: './small.mp4?sig=one%2Btwo', type: 'normal' },
      { name: 'HD 720P', url: '../large.webm' }, { name: '1080p' },
    ] } },
    { playerOptions: { quality: [
      { html: 'SD 480P', url: '//cdn.example/film-low.mp4' },
      { html: '<span>1080P</span>', url: 'film-high.mp4' }, { html: '2160P' },
    ] } },
    { sources: [{ type: 'video/mp4', url: 'single.mp4', quality: '720p / 1080p' }] },
  ] });
  assert.deepEqual(paths(players), [['/api/small.mp4', '/large.webm'], ['/film-low.mp4', '/api/film-high.mp4'], ['/api/single.mp4']]);
  assert.equal(players[0].sources[0].url, 'https://media.example/api/small.mp4?sig=one%2Btwo');
  assert.deepEqual(players.slice(0, 2).map(p => p.sources.map(s => sourceHeight(s.labels))), [[360, 720], [480, 1080]]);
  assert.deepEqual(parse({ video: { quality: ['HD', '1080p', { name: '720p' }, 480], qualityOptions: ['SD', 'Full HD'] } }), []);
  assert.deepEqual(parse({ type: 'mp4', quality: '720p/1080p', qualityLabel: 'HD' }), []);
});

test('recognized JSON response and config envelopes may contain structured JSON strings, never arbitrary text', () => {
  const graph = 'https://media.example/graphql';
  const selected = { playerOptions: JSON.stringify({ video: {
    quality: [{ name: '360p', url: '/v/low.mp4' }, { name: '720p', url: '/v/high.mp4' }],
  } }) };
  const json = { data: JSON.stringify({ getVideoById: selected, inbox: { video: selected } }) };
  assert.deepEqual(paths(parse(json, graph)), [['/v/low.mp4', '/v/high.mp4']]);
  assert.deepEqual(paths(parse(JSON.stringify(json), graph)), [['/v/low.mp4', '/v/high.mp4']]);
  assert.deepEqual(parse({ data: '/not-a-source.mp4', result: '{"description":"abc.mp4"}',
    message: JSON.stringify(selected), config: 'usePlayer({"file":"/not-real.mp4"})' }), []);
  assert.deepEqual(parse({ payload: JSON.stringify({ ...selected, padding: 'x'.repeat(65536) }) }), []);
});

test('option values require a quality label and a real media filename, even with a parent MIME type', () => {
  const players = parse({ playerConfig: { type: 'mp4', qualityOptions: [
    { text: '480p', value: '/v/low.mp4?signature=a%2Bb' }, { label: 'Full HD', value: '../full.mp4' },
    { label: '1080p', value: 'private/selector' }, { label: 'HD', value: '/api?id=movie.mp4' },
    { label: '720p', value: 'javascript:call.mp4' }, { label: '360p', value: '/ads/low.mp4' },
    { label: 'SD', value: '/tracking/low.mp4' }, { value: 'unlabelled.mp4' },
    { label: '1080p', value: 'protected.mp4', encrypted: true },
  ] } });
  assert.deepEqual(paths(players), [['/v/low.mp4', '/full.mp4']]);
  assert.deepEqual(players[0].sources.map(s => sourceHeight(s.labels) || sourceLabel(s.labels)), [480, 'Full HD']);
});

test('nested definition lists follow only own player data properties and retain their labels', () => {
  let accessed = false;
  const players = parse({ config: { definition: { list: [
    { definition: '480p', url: 'small.mp4' }, { definition: '1080p', url: 'full.mp4' },
    { definition: '720p', get url() { accessed = true; return 'trap.mp4'; } },
    { definition: '360p', url: 'trailer.mp4', isTrailer: true },
  ] } }, list: [{ definition: '720p', url: 'ignore.mp4' }] });
  assert.equal(accessed, false);
  assert.deepEqual(paths(players), [['/api/small.mp4', '/api/full.mp4']]);
  assert.deepEqual(players[0].sources.map(s => sourceHeight(s.labels)), [480, 1080]);
});

test('quality maps support MIME keys and format suffixes without guessing a container from the resolution', () => {
  const players = parse({ playback: { qualityMap: {
    'video/mp4': { '360p': './serve?id=1', p480: '/delivery/second' },
    '720p60_mp4': '/delivery/third', '1080p_webm_url': '/delivery/fourth',
    'application/x-mpegURL': { src: '/play/live?id=5' }, 'application/dash+xml': '/play/vod?id=6',
    'audio/mp4': '/sound.mp4', '2160p': '/unknown', HD: 'javascript:void(0)',
  } } });
  const plan = planScan([{ frameId: 0, result: { frameUrl: base, players } }], new Map(), base);
  assert.deepEqual(plan.groups.map(g => g.direct.map(s => [s.ext, sourceHeight(s.labels), new URL(s.url).pathname])), [[
    ['mp4', 360, '/api/serve'], ['mp4', 480, '/delivery/second'], ['mp4', 720, '/delivery/third'], ['webm', 1080, '/delivery/fourth'],
  ]]);
  assert.deepEqual(plan.manifests.map(s => [s.type, s.url]), [
    ['hls', 'https://media.example/play/live?id=5'], ['dash', 'https://media.example/play/vod?id=6'],
  ]);
});

test('explicit source aliases preserve nested resolution labels and typed manifest URIs on extensionless URLs', () => {
  const players = parse({ player: { renditions: [
    { source_url: '/download?id=a', file_type: 'video/mp4', resolution: { label: '480p' } },
    { mediaUri: '../v/b', sourceType: 'webm', quality: { value: '720p' } },
    { playbackSrc: 'clip.mp4', videoHeight: 1080 },
    { hlsManifestUri: '/manifest?source=one&signature=A%2BB' },
    { manifestUri: '/manifest?source=two', format: 'dash' },
    { sourceUrl: 'wrong.mp4', sourceType: 'audio/mp4' },
    { sourceUrl: 'wrong-again.mp4', fileType: 'application/json' },
    { mediaUri: '/tracking/reel.mp4', sourceType: 'mp4' },
    { sourceUrl: '/v/preview.mp4', videoHeight: 720 },
    { sourceUrl: 'locked.mp4', fileType: 'mp4', drm: true },
  ] } });
  assert.deepEqual(paths(players), [['/download', '/v/b', '/api/clip.mp4', '/manifest', '/manifest']]);
  assert.deepEqual(players[0].sources.map(s => [s.type, sourceHeight(s.labels)]), [
    ['video/mp4', 480], ['video/webm', 720], ['', 1080], ['application/vnd.apple.mpegurl', null], ['application/dash+xml', null],
  ]);
});

test('quality labels from localized menus are normalized without altering the URL or arbitrary display text', () => {
  const players = parse({ video: { quality: [
    { html: '画質 ７２０ｐ', url: 'small.mp4?sig=A%2Bb' },
    { name: 'Качество 1080р', url: 'full.mp4' },
    { text: '高画質 1440pHD', url: 'large.mp4' },
  ] } });
  assert.deepEqual(players[0].sources.map(s => sourceHeight(s.labels)), [720, 1080, 1440]);
  assert.equal(players[0].sources[0].url, 'https://media.example/api/small.mp4?sig=A%2Bb');
  assert.doesNotMatch(JSON.stringify(players), /画質|Качество/);
});

test('an explicit format cannot turn a tracking, account, navigation or action endpoint into an API source', () => {
  const urls = ['/media/auth/a', '/media/log%6fut', '/media/a?redirect=/settings', '/media/telemetry/collect',
    '/media/delete/one', '/media/metrics', '/media/account/1', '/media/session/active', '/media/private',
    '/api/login', '/page/1', '/about', '/analytics/clip.mp4', 'https://tracker.example/video.mp4'];
  assert.deepEqual(parse({ quality: urls.map(sourceUrl => ({ sourceUrl, fileType: 'video/mp4', name: '720p' })) }), []);
});

test('named CDN manifests, direct format names and nested quality descriptors retain their evidence', () => {
  const players = parse({ video: { files: {
    progressive: [
      { file: 'video-one.mp4', name: '360p' }, { file: 'video-two.mp4', title: 'HD 720p' },
      { file: 'video-three.mp4', quality: { label: 'Full HD 1080p' } },
    ],
    hls: { default_cdn: 'east', cdns: { west: { url: '/other/master.m3u8' }, east: { url: '/primary?id=1' } } },
  } } });
  const plan = planScan([{ frameId: 0, result: { frameUrl: base, players } }], new Map(), base);
  assert.deepEqual(plan.groups.map(g => g.direct.map(s => sourceHeight(s.labels))), [[360, 720, 1080]]);
  assert.deepEqual(plan.manifests.map(m => [m.type, m.url]), [['hls', 'https://media.example/primary?id=1']]);
});

test('player-specific JSON strings and nested src maps preserve types and labels, never raw configuration text', () => {
  const players = parse({ player: {
    sources: JSON.stringify([{ src: { hdUrl: 'hi.mp4', sd_url: 'lo.mp4' } }, { file: [{ src: 'mid.mp4', height: 540 }] }]),
    hls: JSON.stringify({ url: '/endpoint?sig=%2B', headers: { Authorization: 'private' } }),
    mp4_1080p: '/playback?id=large',
    dash: '{bad-json "token":"private", "url":"/opaque"}',
    description: JSON.stringify({ sources: ['ignore.mp4'] }),
  } });
  assert.deepEqual(paths(players), [['/api/hi.mp4', '/api/lo.mp4', '/api/mid.mp4', '/endpoint', '/playback']]);
  assert.deepEqual(players[0].sources.map(s => sourceHeight(s.labels) || sourceLabel(s.labels) || ''),
    ['HD', 'SD', 540, '', 1080]);
  assert.equal(players[0].sources[3].url, 'https://media.example/endpoint?sig=%2B');
  assert.equal(players[0].sources[3].type, 'application/vnd.apple.mpegurl');
  assert.equal(players[0].sources[4].type, 'video/mp4');
  assert.doesNotMatch(JSON.stringify(players), /private|headers|Authorization/);
});

test('handles nested player files, video versions and playlist descriptors while ignoring unrelated request fields', () => {
  const players = parse({ playlist: [
    { request: { files: { progressive: [{ url: 'movie.mp4', quality: 'HD' }], hls: { url: '/hls?id=1' } },
      headers: { Authorization: 'private' }, url: 'decoy.mp4', body: { videoUrl: 'ignore.mp4' } } },
    { video_versions: [{ url: 'small.mp4', height: 360 }, { url: 'large.mp4', height: 1080 }] },
    { streamingPlaylists: [{ playlistUrl: 'live.m3u8' }] },
    { playbackSources: [{ href: 'stream.webm' }, { format: 'dash', path: '/playback/version' }] },
    { request: { isDrm: true, files: { progressive: [{ url: 'protected.mp4' }] } } },
    { request: { files: [{ url: 'attachment.mp4' }] } },
  ] });
  assert.deepEqual(paths(players), [
    ['/api/movie.mp4', '/hls'], ['/api/small.mp4', '/api/large.mp4'], ['/api/live.m3u8'], ['/api/stream.webm', '/playback/version'],
  ]);
  assert.doesNotMatch(JSON.stringify(players), /private|decoy|ignore|protected|attachment/);
});

test('discards personal data, ad placements, recommendations and unrelated media-shaped strings', () => {
  const decoy = { title: 'private-name', sources: ['decoy.mp4'] };
  const output = parse({
    user: decoy, profile: decoy, comments: [decoy], recommendations: [decoy], relatedVideos: [decoy],
    ads: decoy, tracking: decoy, analytics: decoy, metadata: decoy, request: decoy, headers: decoy, thumbnails: decoy,
    userPreferences: decoy, viewerProfile: decoy, adPlacements: decoy, analyticsData: decoy, accountInfo: decoy,
    newsletter: { url: 'ignore.mp4' }, message: 'videoUrl: "/private.mp4"',
    player: { advertising: decoy, poster: '/private.mp4', preview: decoy, sources: [
      { type: 'ad', src: 'sponsor.mp4' }, { file: 'teaser.mp4', isAd: true }, '/ads/intro.mp4', '/preroll.mp4',
      'https://ads.example/clip.mp4', 'https://doubleclick.net/video.mp4',
      { file: 'valid.mp4', label: 'Bearer should-not-surface', token: 'private-name', height: 720 },
    ] },
  });
  assert.deepEqual(paths(output), [['/api/valid.mp4']]);
  assert.doesNotMatch(JSON.stringify(output), /private|Bearer|should-not-surface/);
});

test('GraphQL visits the current player and playlist without mining unrelated personal lists or arbitrary aliases', () => {
  const decoy = { video: { title: 'Private item', sources: ['private-history.mp4'] } };
  const unrelated = {
    me: { watchHistory: [decoy] }, inbox: [decoy], viewer: { playlists: [decoy] }, myVideos: [decoy],
    notifications: [{ payload: decoy }], recentlyWatched: [decoy], direct_messages: [decoy],
    chat: { attachments: [decoy] }, savedItems: [decoy], bookmarks: [decoy], getRecommendations: [decoy],
    continue_watching: [decoy], recommendedForYou: [decoy], otherWidget: { data: { node: decoy } },
  };
  const graph = 'https://media.example/graphql';
  assert.deepEqual(parse({ data: unrelated }, graph), []);
  const output = parse({ data: { ...unrelated,
    getVideoBySlug: { playerConfig: { title: 'Current', sources: ['current.mp4'] }, related: [decoy] },
    playlist: { edges: [
      { node: { title: 'Episode two', sources: ['next.mp4'] } },
      { node: { __typename: 'WatchHistoryItem', ...decoy } },
      { node: { __typename: 'Notification', ...decoy } },
      { node: { __typename: 'ActivityNotification', ...decoy } },
      { node: { __typename: 'VideoRecommendation', ...decoy } },
      { node: { __typename: 'DirectMessage', ...decoy } },
      { node: { __typename: 'UserAccount', ...decoy } },
      { node: { type: 'recommendation', ...decoy } },
      { node: { type: 'TEASER', ...decoy } },
      { node: { isPreview: true, ...decoy } },
      { node: { isSponsored: true, ...decoy } },
    ] },
  } }, graph);
  assert.deepEqual(paths(output), [['/current.mp4'], ['/next.mp4']]);
  assert.deepEqual(output.map(p => p.title), ['Current', 'Episode two']);
  assert.doesNotMatch(JSON.stringify(output), /private/i);
});

test('private or recommendation endpoints cannot export even a bare playlist response', () => {
  for (const endpoint of ['me', 'notifications', 'inbox', 'messages', 'saved-items', 'watch_history',
    'users/42/history', 'recently-watched', 'suggestions', 'recommendations', 'graphql?operationName=GetWatchHistory']) {
    assert.deepEqual(parse([{ title: 'private', video: { sources: ['secret.mp4'] } }], 'https://site.example/' + endpoint), [], endpoint);
  }
});

test('rejects JSON and GraphQL descriptors and previews even when mislabeled as media', () => {
  const players = parse({ sources: [
    { type: 'mp4', url: '/api/lookup?id=other' }, { type: 'mp4', url: '/graphql?operationName=GetPlayback' },
    { type: 'hls', url: '/service.jsonp?callback=play' }, { type: 'mp4', url: '/video.graphql' },
    { type: 'hls', url: '/service?format=json' }, { type: 'mp4', url: '/other?output=application%2Fjson' },
    { format: 'mp4', response_type: 'json', url: '/service/123' },
    { format: 'mp4', mimeType: 'application/vnd.api+json', url: '/service/456' },
    { format: 'mp4', src: '/teaser/1.mp4' }, { role: 'preview', src: '/sample.mp4' },
    { file: '/preview-720.mp4' }, { file: '/full.mp4?sig=json%2Bfile' }, { type: 'mp4', url: '/api/download?id=4' },
  ] });
  assert.deepEqual(paths(players), [['/full.mp4', '/api/download']]);
});

test('requires usable video evidence, omitting watch pages, API calls, script URLs, credentials and fragments', () => {
  assert.deepEqual(parse({ sources: [
    'javascript:alert(1)', 'data:video/mp4,foo', 'blob:https://site.example/123', 'https://user:pass@site.example/v.mp4',
    'http://media.example/plain.mp4', '/watch?v=1', '/api?id=movie.mp4', '#poster',
    { src: 'x.mp4', type: 'text/html' }, { src: '/embed/12', type: 'video/youtube' },
    { type: 'video/mp4', src: '/watch?v=1' }, { format: 'mp4', url: '/poster.jpg' }, { type: 'mp4', url: 'stuff.json' },
    { type: 'video/mp4', src: '/seg-1.m4s' }, '/frag_5.mp4', '/path/chunk-041.mp4', '/media.mp4?range=0-802',
    { type: 'video/mp4', src: '?video=1' }, { type: 'application/json', src: 'index.mp4' },
    { type: 'video/mp4', src: '/watch/17' }, { type: 'video/mp4', src: '/embed/12?theme=auto' },
    { type: 'hls', url: '/track.ts' }, 'init.mp4', { type: 'mp4', url: base },
    { type: 'hls', url: 'Bearer abc.xyz.123' }, { type: 'video/mp4', src: 'abc.xyz.123' },
    { type: 'hls', url: '<div src="/video.mp4">' }, { type: 'video/mp4', src: '/movie\n.mp4' },
  ], hls: true, dash: 'auto', description: '/fake.mp4' }), []);
});

test('skips protected and separated media without hiding unrelated playable formats', () => {
  const players = parse({ playlist: [
    { drm: { scheme: 'widevine' }, sources: ['secret.mp4'] },
    { key_systems: {}, playback: { hls: '/restricted.m3u8' } },
    { has_drm: true, videoUrl: 'locked.webm' },
    { dash: { audio: [{ url: 'atrack.mp4' }], video: [{ url: 'vtrack.mp4' }] } },
    { streams: [
      { src: 'encrypted.mp4', encrypted: true }, { src: 'video.mp4', hasAudio: false }, { url: 'video2.mp4', acodec: 'none' },
      { src: 'audio.mp4', type: 'audio/mp4' }, { url: 'audio2.mp4', vcodec: 'none' },
      { src: 'video3.mp4', videoOnly: true }, { src: 'audio3.mp4', isAudioOnly: true },
      { src: 'playable.mp4', drm: 'none' },
    ], adaptiveFormats: [{ url: '/unmuxed.mp4' }] },
  ] });
  assert.deepEqual(paths(players), [['/api/playable.mp4']]);
});

test('bounds output and traversal on malformed, cyclic, deeply nested and unusually large responses', () => {
  for (const data of [null, 7, 'ignore.mp4', { quality: [{}, null] }]) assert.deepEqual(parse(data), []);
  const invalid = { sources: ['video.mp4'] };
  assert.deepEqual(parse(invalid, 'invalid'), []);
  const nested = { sources: ['deep.mp4'] };
  let root = nested;
  for (let i = 0; i < 60; i++) root = { data: root };
  root.loop = root;
  assert.deepEqual(parse(root), []);
  const sources = Array.from({ length: 90 }, (_, i) => ({ url: '/track-' + i + '.mp4?sig=' + 'a'.repeat(6700), height: 720 }));
  const output = parse({ playlist: Array.from({ length: 80 }, () => ({ sources })) });
  assert.ok(output.length > 0 && output.length <= 16);
  assert.ok(output.every(p => p.sources.length <= 32));
  assert.ok(JSON.stringify(output).length <= 128 * 1024);
});
