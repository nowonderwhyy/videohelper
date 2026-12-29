import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { collectPageInfo, playerSourceLists, sourceHeight, urlHeight } from '../extension/bg/sources.js';
import { planScan } from '../extension/bg/page-scan.js';
import { mediaHeaders, mediaUrl, outputExtension } from '../extension/lib/util.js';

const base = 'https://cdn.example/clips/';
const element = attrs => ({ getAttribute: key => attrs[key] ?? null });
const node = (localName, attrs = {}, props = {}) => ({
  ...element(attrs), localName, type: attrs.type, hasAttribute: key => Object.hasOwn(attrs, key),
  querySelectorAll: () => [], querySelector: () => null, closest: () => null, ...props,
});
const frameUrl = 'https://player.example/watch/first';

// Like executeScript, inject the function by itself with no access to module
// variables. Only the APIs used for a read-only snapshot exist in this frame.
function scan(elements, resources = [], top = false, since = 0) {
  const document = {
    elements, location: { href: frameUrl }, baseURI: base, title: 'Sample',
    querySelectorAll: tag => elements.filter(el => el.localName === tag), querySelector: () => null,
    createTreeWalker(root) {
      const it = root.elements.values();
      return { nextNode: () => it.next().value };
    },
  };
  const window = { performance: { timeOrigin: 1000, getEntriesByType: type => type === 'resource' ? resources : [] } };
  if (top) window.top = window;
  const getComputedStyle = el => ({ visibility: 'visible', display: 'block', opacity: '1', ...el.style });
  const result = runInNewContext('(' + collectPageInfo.toString() + ')([], true, true, since)', { URL, document, window, since, getComputedStyle });
  return JSON.parse(JSON.stringify(result));
}

test('explicit scan reads lazy and shadow players before any network activity, without inventing a current file', () => {
  const signed = 'high.webm?sig=one%2Btwo&x=a+b';
  const result = scan([
    node('a', { href: 'trailer.mp4' }),
    node('video', { src: 'low.mp4', height: '900', poster: '../cover.jpg', 'aria-label': '  Episode   one  ',
      'data-setup': JSON.stringify({ sources: [{ src: signed, label: '1080p' }] }) }, {
      src: base + 'low.mp4', currentSrc: '', querySelectorAll: () => [
        node('source', { src: 'low.mp4', size: '360' }),
        node('source', { 'data-src': 'medium.mp4', 'data-quality': '720' }),
        node('source', { src: 'blob:https://example.org/a' }),
      ],
    }),
    node('custom-player', {}, { shadowRoot: { elements: [
      node('video-js', { 'data-src': 'unplayed.m3u8', 'data-dash': 'true', 'data-sources': '[{"file":"backup","type":"mp4","quality":"480p"}]' }),
      node('video', { 'data-setup': '{bad' }, { currentSrc: base + 'locked.mp4', mediaKeys: {} }),
    ] } }),
  ], [], true);
  assert.equal(result.frameUrl, frameUrl);
  assert.equal(result.title, 'Sample');
  const [first, second, protectedPlayer, trailer] = result.players;
  assert.equal(first.current, '');
  assert.equal(first.title, 'Episode one');
  assert.equal(first.poster, 'https://cdn.example/cover.jpg');
  assert.deepEqual(first.sources.map(s => [s.url, sourceHeight(s.labels)]), [
    [base + 'low.mp4', 360], [base + 'medium.mp4', 720], [base + signed, 1080],
  ]);
  assert.deepEqual(second.sources.map(s => s.url), [base + 'unplayed.m3u8', base + 'backup']);
  assert.equal(second.sources[1].type, 'video/mp4');
  assert.equal(protectedPlayer.current, base + 'locked.mp4');
  assert.ok(protectedPlayer.protected);
  assert.ok(trailer.hint);
});

test('idle player containers expose lazy playlists and a precise ID for a public API lookup', () => {
  const result = scan([
    node('div', { id: 'jw', class: 'widget jwplayer' }, { id: 'jw' }),
    node('div', { id: 'vjs', class: 'video-js' }, { id: 'vjs' }),
    node('div', { id: 'parent', class: 'jwplayer' }, { id: 'parent', querySelector: () => ({}) }),
    node('div', { 'data-hls': 'live.m3u8?sig=%2B', 'data-dash': 'alt.mpd', title: 'Main' }),
    node('div', { 'data-hls': 'true', 'data-dash': '0' }),
    node('div', { class: 'jwplayer-old', 'data-src': 'poster.jpg' }, { id: 'unrelated' }),
    node('div', { 'data-hls': 'private.m3u8', 'data-setup': '{"drm":true}' }),
  ]);
  assert.deepEqual(result.players.map(p => [p.playerId, p.protected, p.sources.map(s => s.url)]), [
    ['jw', false, []], ['vjs', false, []],
    ['', false, [base + 'live.m3u8?sig=%2B', base + 'alt.mpd']],
    ['', true, [base + 'private.m3u8']],
  ]);
});

test('structured video metadata and JSON player lists stay grouped independently and skip unrelated script data', () => {
  const script = data => node('script', { type: 'application/ld+json' }, { textContent: JSON.stringify(data) });
  const scope = node('div', { itemtype: 'https://schema.org/VideoObject' });
  const prop = (itemprop, content) => node('meta', { itemprop, content }, { closest: () => scope });
  const result = scan([
    prop('name', 'Microdata'), prop('contentUrl', 'item.mp4'), prop('height', '540'),
    script({ '@graph': [
      { '@type': 'ImageObject', contentUrl: 'unrelated.mp4' },
      { '@type': ['Thing', 'https://schema.org/VideoObject'], name: 'Talk', contentUrl: 'talk.mp4', height: 360,
        encoding: [{ contentUrl: 'talk-hd.webm', height: { value: 1080 } }], thumbnailUrl: ['/poster.jpg'], embedUrl: '/custom/widget/1' },
    ] }),
    node('script', { type: 'application/json' }, { textContent: JSON.stringify({ props: { player: {
      title: 'Lecture', sources: [{ file: 'first.mp4', label: '720p' }, { src: 'second.webm', label: '480p' },
        { file: 'ad.jpg' }, { src: 'secret.mp4', drm: {} }],
    } } }) }),
    node('div', { 'data-sources': '[{"src":"live.mpd"}]' }),
    node('script', { type: 'application/json' }, { textContent: 'not json' }),
    node('script', { type: 'application/javascript' }, { textContent: 'throw new Error("never run this")' }),
  ]);
  assert.equal(result.frameUrl, frameUrl);
  assert.deepEqual(result.players.map(p => [p.title, p.sources.map(s => s.url)]), [
    ['Microdata', [base + 'item.mp4']], ['Talk', [base + 'talk.mp4', base + 'talk-hd.webm']],
    ['Lecture', [base + 'first.mp4', base + 'second.webm']], ['', [base + 'live.mpd']],
  ]);
  assert.deepEqual(result.players[1].sources.map(s => sourceHeight(s.labels)), [360, 1080]);
  assert.equal(result.players[1].poster, 'https://cdn.example/poster.jpg');
  assert.deepEqual(result.links, [{ url: 'https://cdn.example/custom/widget/1', title: 'Talk', embed: true }]);
});

test('quality maps and alternate stream lists keep each player’s files together', () => {
  const result = scan([
    node('video', { 'data-sources': JSON.stringify({ '1080p': 'full.mp4', '480p': { src: 'small.mp4' },
      '2160p': { src: 'locked.mp4', drm: true }, poster: 'poster.png' }) }),
    node('script', { type: 'application/json' }, { textContent: JSON.stringify({ episodes: [
      { title: 'One', streams: [{ url: 'one.mp4', height: 720 }, { url: 'one.webm', height: 360 }] },
      { title: 'Two', hlsUrl: 'two.m3u8?key=1%2B2', dash_url: 'two.mpd' },
      { title: 'Three', mediaDefinitions: [{ videoUrl: 'three.mp4', quality: '720' }] },
      { streams: [{ url: 'noise.jpg' }], videoUrl: '/html/watch' }, { drm: {}, hlsUrl: 'locked.m3u8' },
      { sources: { ads: 'advertisement.mp4', '1080p': 'not-an-image.jpg' } },
    ] }) }),
  ]);
  assert.deepEqual(result.players.map(p => [p.title, p.sources.map(s => [s.url, sourceHeight(s.labels)])]), [
    ['', [[base + 'full.mp4', 1080], [base + 'small.mp4', 480]]],
    ['One', [[base + 'one.mp4', 720], [base + 'one.webm', 360]]],
    ['Two', [[base + 'two.m3u8?key=1%2B2', null], [base + 'two.mpd', null]]],
    ['Three', [[base + 'three.mp4', 720]]],
  ]);
});

test('named HLS and DASH endpoints and typed source formats can omit file extensions', () => {
  const result = scan([
    node('script', {}, { textContent: 'window.playerOptions = {"hlsUrl":"/api?id=4","dash_url":"stream?sig=a%2B","videoUrl":"/watch/unrelated"};' }),
    node('script', { type: 'application/json' }, { textContent: '{"mediaDefinitions":[{"videoUrl":"signed/89","format":"mp4","quality":720}]}' }),
  ]);
  assert.deepEqual(result.players.map(p => p.sources.map(s => [s.url, s.type])), [
    [[base + 'signed/89', 'video/mp4']],
    [['https://cdn.example/api?id=4', 'application/vnd.apple.mpegurl'], [base + 'stream?sig=a%2B', 'application/dash+xml']],
  ]);
});

test('a hidden engine waiting to attach can expose a single explicit playlist before load runs', () => {
  for (const [script, expected] of [
    ["window.shakaPlayer=new shaka.Player();await shakaPlayer.attach(video);await shakaPlayer.load('test.mpd?token=a%2Bb');", 'test.mpd?token=a%2Bb'],
    ['const uri="file.m3u8"; const p=new Hls(); p.loadSource(uri);', 'file.m3u8'],
    ["let p=dashjs.MediaPlayer().create();p.initialize(video, 'movie.mpd', false);", 'movie.mpd'],
    ["const player = new shaka.Player(); player.load('playlist.m3u8', 10)", 'playlist.m3u8'],
  ]) {
    const result = scan([node('video', {}, { currentSrc: 'blob:https://watch.example/id' }),
      node('script', {}, { textContent: script })]);
    assert.deepEqual(result.players.map(p => p.sources.map(s => s.url)), [[base + expected]], script);
  }
});

test('inline playlist fallback skips ambiguous calls, comments, strings, computed arguments and protection', () => {
  const init = 'const p = new shaka.Player();';
  for (const textContent of [
    "const p = new Other(); p.load('wrong.mpd');",
    init + "q.load('other.mpd');",
    init + "// p.load('comment.mpd');",
    init + "/* p.load('comment.mpd'); */",
    init + 'const s = "p.load(\'quoted.mpd\')";',
    init + "p.load('partial.mpd' + token);",
    init + "p.load('a.mpd');p.load('b.mpd');",
    init + "p.configure({drm: {}});p.load('protected.mpd');",
    init + "p.load('wrong.mp4');",
  ]) {
    const result = scan([node('video'), node('script', {}, { textContent })]);
    assert.deepEqual(result.players[0].sources, [], textContent);
  }
});

test('page state does not turn account history, recommendations, or sponsored content into player sources', () => {
  const other = { video: { sources: ['not-the-video.mp4'] } };
  const result = scan([
    node('script', { type: 'application/json' }, { textContent: JSON.stringify({ props: {
      watchHistory: [other], me: other, recommendations: [other], inbox: [other],
      preview: other, sponsored: other, next: { isAd: true, sources: ['advert.mp4'] },
      watch: { player: { renditions: [{ src: 'movie.mp4', height: 480 }, { src: 'movie.webm', height: 720 }] } },
    } }) }),
  ]);
  assert.deepEqual(result.players.map(p => p.sources.map(s => s.url)), [[base + 'movie.mp4', base + 'movie.webm']]);
});

test('mixed player settings keep genuine alternatives but exclude ad branches and cap inline setup calls', () => {
  const result = scan([
    node('div', { class: 'video-js', id: 'mounted', 'data-setup': '{"sources":[{"src":"nested.mp4"}]}' },
      { id: 'mounted', querySelector: () => ({}) }),
    node('script', { type: 'application/json' }, { textContent: JSON.stringify({
      player: { sources: [], streams: [{ url: 'normal.mp4', height: 480 }], qualities: { '1080p': 'best.mp4' } },
      ads: { videoUrl: 'ad.mp4' }, tracking: { hlsUrl: 'analytics.m3u8' },
    }) }),
    node('script', {}, { textContent: 'window.player = {};'.repeat(1000) + 'window.player = {"file":"late.mp4"};' }),
  ]);
  assert.deepEqual(result.players.map(p => p.sources.map(s => s.url)), [
    [base + 'nested.mp4'], [base + 'normal.mp4', base + 'best.mp4'],
  ]);
});

test('inline setup reads only bounded JSON player data, leaving script expressions and unrelated objects alone', () => {
  const inline = (textContent, attrs = {}) => node('script', attrs, { textContent });
  const result = scan([
    inline('window.playerConfig = {"sources":[{"file":"foreign.mp4"}]};', { src: '/external.js' }),
    inline('var playerConfig = {"file":"large.mp4","x":"' + 'a'.repeat(200000) + '"};'),
    inline('const analytics = {"sources":[{"file":"ad.mp4"}]};'),
    inline('window.playerData = {"file":"untrusted.mp4","callback":alert("never run")};'),
    inline('jwplayer("locked").setup({"file":"private.mp4","drm":{}});'),
    inline('window.playerConfig = {"title":"Demo } \\"{","sources":[{"src":"one.mp4?sig=%2B\\u0026x=1","label":"720p"}]}; init();'),
    inline('jwplayer("main").setup({"file":"two.m3u8"}); videojs("alt", {"sources":[{"file":"three.mp4"}]});',
      { type: 'text/javascript' }),
    inline('window.__INITIAL_STATE__ = {"show":{"video":{"streams":[{"url":"four.webm"}]}}};'),
  ]);
  assert.deepEqual(result.players.map(p => p.sources.map(s => s.url)), [
    [base + 'one.mp4?sig=%2B&x=1'], [base + 'two.m3u8'], [base + 'three.mp4'], [base + 'four.webm'],
  ]);
});

test('standalone hints accept typed streams, video links and cached masters but skip posters and fetched MP4 fragments', () => {
  const meta = (property, content) => node('meta', { property, content });
  const resource = (name, initiatorType, responseStatus) => ({ name: base + name, initiatorType, responseStatus });
  const result = scan([
    meta('og:video', 'endpoint?id=4'), meta('og:video:type', 'video/mp4'), meta('og:video:height', '720'),
    meta('twitter:player:stream', 'stream'), meta('twitter:player:stream:content_type', 'application/x-mpegURL'),
    node('link', { rel: 'preload', href: 'preview.webm' }),
    node('a', { type: 'video/webm', href: 'download/4' }),
    node('a', { href: 'audio.mp3' }), node('a', { href: 'image.jpg?name=movie.mp4' }),
  ], [
    resource('preview.webm', 'video'), resource('poster.jpg', 'video'), resource('clip.mov', 'video', 0),
    resource('piece.mp4', 'fetch'), resource('segment.mp4', 'xmlhttprequest'),
    resource('master.m3u8?token=q%2BR', 'fetch'), resource('film.mpd', 'xmlhttprequest'), resource('bad.mpd', 'fetch', 403),
  ]);
  assert.ok(result.players.every(p => p.hint && !p.current && p.sources.length === 1));
  assert.deepEqual(result.players.map(p => p.sources[0].url), [
    'endpoint?id=4', 'stream', 'preview.webm', 'download/4', 'clip.mov', 'master.m3u8?token=q%2BR', 'film.mpd',
  ].map(path => base + path));
  assert.equal(sourceHeight(result.players[0].sources[0].labels), 720);
  assert.equal(result.players[1].sources[0].type, 'application/x-mpegURL');
  assert.deepEqual(result.links, []);
});

test('resource timing recognizes typed endpoints without accepting unrelated preloads, redirects, HTML, fragments or failed requests', () => {
  const hls = 'application/vnd.apple.mpegurl', dash = 'application/dash+xml', mp4 = 'video/mp4';
  const request = (path, initiatorType, contentType, responseStatus = 200) => ({
    name: base + path, initiatorType, contentType, responseStatus, startTime: 400,
  });
  const result = scan([], [
    request('stream?id=1%2B2', 'fetch', 'application/vnd.apple.mpegURL; charset=UTF-8'),
    request('manifest', 'xmlhttprequest', dash), request('media?id=3', 'video', mp4, 206),
    request('movie', 'link', hls), request('chunk', 'fetch', mp4), request('piece', 'xmlhttprequest', mp4),
    request('denied', 'fetch', hls, 403), request('empty', 'video', mp4, 204), request('elsewhere', 'fetch', hls, 302),
    request('ad.html', 'video', mp4), request('endpoint.json', 'fetch', hls), request('fake.mp4', 'video', 'text/html'),
    request('part.m4s', 'fetch', hls), request('segment-4', 'video', mp4), request('media?range=0-99', 'video', mp4),
    request('bad', 'fetch', 'application/x-mpegurl_fake'), request('source', 'video', 'video/youtube'),
    request('feed', 'fetch', 'application/xml'), request('posters.jpg', 'video', mp4),
    { ...request('previous', 'fetch', hls), startTime: 20 },
  ], false, 1100);
  assert.deepEqual(result.players.map(p => [p.sources[0].url, p.sources[0].type]), [
    [base + 'stream?id=1%2B2', hls], [base + 'manifest', dash], [base + 'media?id=3', mp4],
  ]);
  assert.deepEqual(result.links, []);
});

test('gallery candidate links need video evidence and never include unrelated frames or arbitrary page links', () => {
  const thumbnail = { querySelector: s => s.startsWith('img') ? {} : null };
  const result = scan([
    node('a', { href: 'about' }), node('a', { href: 'article' }, thumbnail),
    node('a', { href: '/about' }), node('a', { href: '/article?redirect=/watch/test' }, thumbnail),
    node('a', { href: '/lecture', title: 'Example 12:34' }, thumbnail), node('a', { href: 'clip-123' }),
    node('a', { href: 'https://example.org/watch?v=42' }), node('a', { href: 'https://vimeo.com/23123' }),
    node('iframe', { src: 'https://example.com/ads' }), node('iframe', { 'data-src': '/widget', allowfullscreen: '' }),
    node('iframe', { src: 'https://www.youtube-nocookie.com/embed/clip' }),
    node('meta', { property: 'og:video:url', content: 'some-player.html' }), node('meta', { property: 'og:video:type', content: 'text/html' }),
    node('a', { href: 'javascript:play()' }), node('a', { href: 'file:///movie.mp4' }),
    node('a', { href: 'https://user:pw@site.example/private.mp4' }),
  ]);
  assert.equal(result.players.length, 0);
  assert.ok(result.links.find(l => l.url.endsWith('/widget'))?.embed);
  assert.ok(!result.links.find(l => l.url.endsWith('/lecture'))?.embed);
  assert.deepEqual(result.links.map(l => l.url).sort(), [
    'https://cdn.example/lecture', base + 'clip-123', 'https://example.org/watch?v=42', 'https://vimeo.com/23123', 'https://cdn.example/widget',
    'https://www.youtube-nocookie.com/embed/clip', base + 'some-player.html',
  ].sort());
});

test('gallery discovery skips account and action routes even when thumbnails or SPA paths advertise a video', () => {
  const card = href => node('a', { href, title: 'Watch video' }, { querySelector: () => ({}) });
  const result = scan([
    card('/video/12/edit'), card('/video/12/delete'), card('/login'), card('/sign-in'), card('/signin.php?return=/video/12'),
    node('a', { href: '/account/subscribe' }, { querySelector: s => s.includes('play-icon') ? {} : null }),
    card('/watch?v=12&action=unsubscribe'), card('/watch?v=12&%61ction=%64elete'),
    card('#!/watch?v=12&action=remove'), card('#/video/12/%65dit'), card('/logout#/video/12'),
    card('#/\\[bad/watch/12'), card('/watch?v=12&_method=PATCH'), card('/watch?v=12&redirect=/account'),
    node('div', { 'data-video-url': '/video/12/delete' }),
    node('meta', { property: 'og:video', content: 'https://ads.example/embed/12' }),
    card('/video/12'), card('/videos/edit-a-film-123'), card('#/watch?v=12&action=play'),
    node('a', { href: '/watch?v=edit&sig=a%2Bb%3D', title: 'How to edit and delete your account' }),
  ]);
  const expected = ['https://cdn.example/video/12', 'https://cdn.example/videos/edit-a-film-123',
    base + '#/watch?v=12&action=play', 'https://cdn.example/watch?v=edit&sig=a%2Bb%3D'];
  assert.deepEqual(result.links.map(l => l.url), expected);
  assert.deepEqual(planScan([{ frameId: 0, result }], new Map(), frameUrl).links.map(l => l.url), expected);
});

test('gallery action controls, hidden links and sponsored cards cannot nominate pages or alternate video URLs', () => {
  const result = scan([
    node('a', { href: '/video/12/delete', role: 'button', 'data-method': 'delete' }),
    node('a', { href: '/video/13', 'data-method': 'POST', 'data-video-url': '/embed/13' }),
    node('a', { href: '/watch/14', 'data-turbo-method': 'PATCH' }),
    node('a', { href: '/watch/15', 'data-confirm': 'Are you sure?' }),
    node('a', { href: '/watch/16', 'data-action': 'playlist#remove' }),
    node('a', { href: '/watch/17', hidden: '' }),
    node('a', { href: '/watch/18', rel: 'nofollow sponsored' }),
    node('a', { href: '/watch/19', 'aria-disabled': 'true' }),
    node('a', { href: '/video/12/delete', 'data-video-url': '/embed/delete-alternate' }),
    node('span', { 'data-video-url': '/embed/13' }, { parentElement: node('a', { 'data-method': 'delete' }) }),
    node('a', { href: '/watch/20', 'data-method': 'get', rel: 'nofollow' }),
    node('button', { 'data-video-url': '/embed/21', 'data-action': 'play-video' }),
  ]);
  assert.deepEqual(result.links.map(l => l.url), ['https://cdn.example/watch/20', 'https://cdn.example/embed/21']);
});

test('hidden and promotional embeds are excluded before staging while small cards and visible lazy players remain', () => {
  const box = { getBoundingClientRect: () => ({ width: 640, height: 360 }) };
  const result = scan([
    node('iframe', { src: 'https://ads.example/embed/12', hidden: '' }, box),
    node('iframe', { src: 'https://ads.example/embed/13' }, box),
    node('iframe', { src: '/embed/14', hidden: '', 'data-video-url': '/embed/14a' }, box),
    node('iframe', { src: '/embed/15', class: 'sponsored-video' }, box),
    node('iframe', { src: '/embed/16', title: 'Advertisement player' }, box),
    node('iframe', { src: '/embed/17', 'aria-hidden': 'true' }, box),
    node('iframe', { src: '/embed/18' }, { ...box, parentElement: node('div', { 'data-ad-slot': 'preroll' }) }),
    node('iframe', { src: '/embed/19' }, { ...box, style: { visibility: 'hidden' } }),
    node('iframe', { src: '/embed/20' }, { ...box, style: { opacity: '0' } }),
    node('iframe', { src: '/embed/21' }, { getBoundingClientRect: () => ({ width: 1, height: 1 }) }),
    node('iframe', { src: '/ads-player/embed/25' }, box),
    node('iframe', { src: '/preview/embed/25' }, box),
    node('a', { href: '/preview/watch/26' }), node('iframe', { src: '/preview/watch/26' }, box),
    node('iframe', { src: '/embed/27' }, { ...box, parentElement: node('div', { class: 'ad-slot' }) }),
    node('iframe', { src: '/embed/28' }, { ...box, checkVisibility: () => false }),
    node('iframe', { src: '/embed/22' }, { getBoundingClientRect: () => ({ width: 120, height: 68 }) }),
    node('iframe', { src: '/embed/23' }, box),
    node('iframe', { 'data-src': '/embed/24', src: 'about:blank' }, box),
  ]);
  assert.deepEqual(result.links.map(l => [l.url, !!l.mounted, !!l.lazy]), [
    ['https://cdn.example/preview/watch/26', false, false],
    ['https://cdn.example/embed/22', false, false],
    ['https://cdn.example/embed/23', true, false],
    ['https://cdn.example/embed/24', false, true],
  ]);
});

test('typed player links, player-host frames and application routes stay navigable without admitting ordinary anchors', () => {
  const result = scan([
    node('a', { href: 'https://www.youtube.com/watch?v=1234', type: 'video/youtube' }),
    node('a', { href: '/widget/abc', type: 'video/vimeo' }),
    node('iframe', { 'data-src': 'https://player.example.org/abc' }),
    node('iframe', { src: 'https://notaplayer.example.org/abc' }),
    node('a', { href: '#/watch/123' }), node('a', { href: '#!/watch?v=456' }),
    node('a', { href: '/app/#/video/789' }), node('a', { href: '#/about' }),
    node('a', { href: '#chapter' }, { querySelector: () => ({}) }),
    node('a', { href: '#//evil.example/watch/0' }),
  ]);
  assert.deepEqual(result.players, []);
  assert.deepEqual(result.links.map(l => l.url), [
    'https://www.youtube.com/watch?v=1234', 'https://cdn.example/widget/abc', 'https://player.example.org/abc',
    base + '#/watch/123', base + '#!/watch?v=456', 'https://cdn.example/app/#/video/789',
  ]);
});

test('a video source with a player MIME type is a watch link and respects protection', () => {
  const result = scan([
    node('video', { title: 'Talk' }, { querySelectorAll: () => [
      node('source', { 'data-src': '/talk', type: 'video/youtube' }),
      node('source', { src: 'talk.mp4', type: 'video/mp4' }),
    ] }),
    node('video', { src: '/locked', type: 'video/vimeo' }, { mediaKeys: {} }),
  ]);
  assert.deepEqual(result.links, [{ url: 'https://cdn.example/talk', title: 'Talk', embed: true }]);
  assert.deepEqual(result.players[0].sources.map(s => s.url), [base + 'talk.mp4']);
});

test('an in-page navigation drops earlier resource timings and a thumbnail can name a gallery link', () => {
  const result = scan([
    node('a', { href: '/watch?id=123' }, { querySelector: s => s === 'img[alt]' ? { alt: 'Episode 3' } : null }),
  ], [
    { name: base + 'old.mpd', initiatorType: 'fetch', startTime: 125 },
    { name: base + 'new.mpd', initiatorType: 'fetch', startTime: 325 },
  ], false, 1200);
  assert.equal(result.links[0].title, 'Episode 3');
  assert.deepEqual(result.players.map(p => p.sources[0].url), [base + 'new.mpd']);
});

test('large pages cannot send unbounded source lists or script text', () => {
  const list = Array.from({ length: 50 }, (_, i) => ({ src: 'clip' + i + '.mp4' }));
  const result = scan([
    node('video', { 'data-sources': JSON.stringify(list) }),
    node('script', { type: 'application/json' }, { textContent: JSON.stringify({ sources: list, huge: 'x'.repeat(240000) }) }),
    ...Array.from({ length: 250 }, (_, i) => node('a', { href: 'clip' + i + '.mp4?x=' + 'z'.repeat(6000) })),
  ]);
  assert.equal(result.players[0].sources.length, 32);
  assert.ok(result.players.slice(1).every(p => p.hint));
  assert.ok(JSON.stringify(result).length < 350 * 1024);
});

test('source tags and Video.js data-setup resolve against the document base without starting playback', () => {
  const video = {
    ...element({ 'data-setup': JSON.stringify({ sources: [
      { src: '../hi.mp4?sig=ab%2Bcd', label: 'HD (1080p)' },
      { src: 'protected.mp4', height: 2160, drm: {} },
    ] }) }),
    currentSrc: base + 'low.mp4', videoWidth: 854, videoHeight: 480, duration: 62,
    querySelectorAll: () => [
      element({ src: 'low.mp4', size: '480' }),
      element({ 'data-src': 'medium.webm', 'data-resolution': '1280x720' }),
      element({ src: 'blob:https://cdn.example/uuid', label: '1080p' }),
    ],
    play: () => assert.fail('must not start playback'),
  };
  globalThis.window = { top: {} };
  globalThis.document = { baseURI: base, querySelectorAll: () => [video] };
  const { players } = collectPageInfo([], true);
  assert.equal(players[0].current, video.currentSrc);
  assert.deepEqual(players[0].sources.map(s => [s.url, sourceHeight(s.labels)]), [
    [base + 'low.mp4', 480], [base + 'medium.webm', 720], ['https://cdn.example/hi.mp4?sig=ab%2Bcd', 1080],
  ]);
  assert.deepEqual(collectPageInfo([], false).players, []);
});

test('the manual player pass reads the current playlist entry and tolerates a disposed player', () => {
  globalThis.document = { baseURI: base, querySelectorAll: () => [] };
  globalThis.window = {
    videojs: { getPlayers: () => ({
      stale: { currentSources() { throw new Error('gone'); } },
      ready: { currentSources: () => [{ src: 'low.mp4', res: 480 }, { src: 'mid.mp4', res: 720 }] },
    }) },
    jwplayer: () => ({ getPlaylistItem: () => ({
      sources: [{ file: 'current.mp4' }],
      allSources: [{ file: 'current.mp4', label: '480p' }, { file: 'full.mp4', label: '1080p' }],
    }) }),
  };
  assert.deepEqual(playerSourceLists().map(list => list.map(s => sourceHeight(s.labels))), [[480, 720], [480, 1080]]);
});

test('Video.js can reduce currentSources to the playing URL but keep all renditions in options', () => {
  globalThis.document = { baseURI: base, querySelectorAll: () => [] };
  const sources = [{ src: 'low.mp4', res: 480 }, { src: 'full.mp4?sig=a%2Bb', res: 1080 }];
  const currentSources = () => [{ src: base + 'low.mp4', type: 'video/mp4' }];
  globalThis.window = { videojs: { getPlayers: () => ({
    reduced: { currentSources, options: () => ({ sources }) },
    protected: { currentSources, options: () => ({ sources, keySystems: {} }) },
    drm: { currentSources: () => [{ ...sources[0], drm: {} }], options: () => ({ sources }) },
    complete: { currentSources: () => sources, options: () => ({ sources: sources.slice().reverse() }) },
  }) } };
  const urls = [base + 'low.mp4', base + 'full.mp4?sig=a%2Bb'];
  assert.deepEqual(playerSourceLists().map(list => list.map(s => s.url)), [urls, urls]);
});

function playerApis(videos, window = {}) {
  const document = {
    baseURI: base, location: { href: frameUrl }, elements: videos,
    querySelectorAll: tag => videos.filter(v => v.localName === tag),
    createTreeWalker(root) {
      const it = root.elements.values();
      return { nextNode: () => it.next().value };
    },
  };
  const lists = runInNewContext('(' + playerSourceLists.toString() + ')()', { URL, document, window });
  return JSON.parse(JSON.stringify(lists));
}

function attachedVideoJs(id = 'episode') {
  const files = [{ src: 'small.mp4', label: '480P' }, { src: 'full.mp4?sig=A%2Bc+2', label: '1080P' }];
  const host = node('div', { class: 'video-js', id }, { id, isConnected: true });
  const video = node('video', {}, { isConnected: true, currentSrc: base + 'small.mp4',
    closest: selector => selector.includes('.video-js[id]') ? host : null });
  host.querySelectorAll = selector => selector === 'video' ? [video] : [];
  host.player = { id: () => id, el: () => host, isDisposed: () => false,
    currentSources: () => files, options: () => ({ sources: files }) };
  return { video, host, player: host.player, files };
}

test('a bundled Video.js instance on its mounted wrapper exposes the current files without window.videojs', () => {
  const full = attachedVideoJs('full'), reduced = attachedVideoJs('reduced');
  reduced.player.currentSources = () => [{ src: reduced.video.currentSrc }];
  const shadow = node('lesson-card', {}, { shadowRoot: { elements: [reduced.video] } });
  const groups = playerApis([full.video, shadow]);
  assert.deepEqual(groups.map(group => group.map(s => [s.playerId, s.url, sourceHeight(s.labels)])),
    ['full', 'reduced'].map(id => [[id, base + 'small.mp4', 480], [id, base + 'full.mp4?sig=A%2Bc+2', 1080]]));
  const elements = [reduced.video];
  const plan = planScan([{ frameId: 0, documentId: 'frame', result: scan(elements) }],
    new Map([['frame', playerApis(elements)]]), frameUrl);
  assert.equal(plan.groups.length, 1);
  assert.equal(plan.groups[0].direct.length, 2);
});

test('Video.js registry entries are read once and take precedence over conflicting wrapper instances', () => {
  const { host, player, video, files } = attachedVideoJs();
  let reads = 0;
  player.currentSources = () => { reads++; return files; };
  const window = { videojs: { getPlayers: () => ({ episode: player }) } };
  assert.equal(playerApis([video], window).length, 1);
  assert.equal(reads, 1);
  host.player = { ...player, currentSources() { reads++; return [{ src: 'conflict.mp4' }]; } };
  assert.equal(playerApis([video], window).length, 1);
  assert.equal(reads, 2);
});

test('wrapper Video.js discovery rejects detached, ambiguous, mismatched and protected players', () => {
  let reads = 0;
  for (const invalidate of [
    ({ host }) => { host.isConnected = false; },
    ({ video }) => { video.isConnected = false; },
    ({ video }) => { video.mediaKeys = {}; },
    ({ host }) => { host.hasAttribute = key => key === 'data-drm'; },
    ({ video }) => { video.hasAttribute = key => key === 'data-protected'; },
    ({ host }) => { Object.defineProperty(host, 'player', { get() { reads++; } }); },
    ({ host, video }) => { host.querySelectorAll = () => [video, node('video')]; },
    ({ player }) => { player.id = () => 'different'; },
    ({ player }) => { player.el = () => node('div'); },
    ({ player }) => { player.isDisposed = () => true; },
    ({ player }) => { player.el = () => { throw new Error('disposed'); }; },
    ({ player }) => { player.keySystems = {}; },
  ]) {
    const fixture = attachedVideoJs();
    fixture.player.currentSources = () => { reads++; return fixture.files; };
    invalidate(fixture);
    assert.deepEqual(playerApis([fixture.video]), []);
  }
  assert.equal(reads, 0);
  assert.deepEqual(playerApis([attachedVideoJs().video, attachedVideoJs().video]), []);
  const locked = attachedVideoJs();
  locked.player.options = () => ({ sources: locked.files, keySystems: {} });
  assert.deepEqual(playerApis([locked.video]), []);
});

test('custom media elements expose declared masters and quality lists in open shadow roots without inventing playback URLs', () => {
  const player = node('media-player', { id: 'episode' }, { id: 'episode', state: {
    sources: [{ src: 'low.mp4', height: 360 }, { src: 'full.mp4?key=%2B', height: 1080 }],
  } });
  const shell = node('lesson-page', {}, { shadowRoot: { elements: [player] } });
  const elements = [
    node('hls-video', { src: '/hls?key=4' }), node('dash-video', { src: '/manifest?id=4' }),
    node('mux-video', { src: 'mux.m3u8' }), node('mux-player', { 'playback-id': 'a-private-id' }),
    node('shaka-video', { src: 'locked.mpd', 'data-drm': 'true' }),
    node('unrelated-player', { src: 'ignore.mp4' }), shell,
  ];
  const { players } = scan(elements);
  assert.deepEqual(players.filter(p => !p.protected).flatMap(p => p.sources.map(s => [s.url, s.type])), [
    ['https://cdn.example/hls?key=4', 'application/vnd.apple.mpegurl'],
    ['https://cdn.example/manifest?id=4', 'application/dash+xml'], [base + 'mux.m3u8', ''],
  ]);
  assert.ok(players.some(p => p.playerId === 'episode'));
  assert.deepEqual(playerApis(elements).map(g => g.map(s => [s.playerId, s.url, sourceHeight(s.labels)])), [
    [['episode', base + 'low.mp4', 360], ['episode', base + 'full.mp4?key=%2B', 1080]],
  ]);
  const plan = planScan([{ frameId: 0, documentId: 'frame', result: scan(elements) }],
    new Map([['frame', playerApis(elements)]]), frameUrl);
  assert.deepEqual(plan.groups.map(g => g.direct.map(s => s.url)), [[base + 'low.mp4', base + 'full.mp4?key=%2B']]);
});

test('a host and its nested native media do not create two cards for one source', () => {
  const elements = [node('mux-video', { src: 'clip.mp4' }, { shadowRoot: { elements: [node('video', { src: 'clip.mp4' })] } })];
  const plan = planScan([{ frameId: 0, documentId: 'frame', result: scan(elements) }], new Map(), frameUrl);
  assert.deepEqual(plan.groups.map(g => g.direct.map(s => s.url)), [[base + 'clip.mp4']]);
});

test('player-owned source descriptors keep signed URL bytes and omit protected or sponsored alternatives', () => {
  const player = node('media-player', { id: 'custom' }, { id: 'custom', source: { src: 'show?x=%2F+%2B', type: 'video/mp4' } });
  const lazy = node('video', { 'data-qualities': JSON.stringify([
    { url: 'wrong.mp4', isAd: true }, { file: 'locked.mp4', contentProtection: {} },
    { src: 'file.mp4', quality: '720p' },
  ]) });
  const elements = [player, lazy];
  const plan = planScan([{ frameId: 0, documentId: 'frame', result: scan(elements) }],
    new Map([['frame', playerApis(elements)]]), frameUrl);
  assert.deepEqual(plan.groups.map(g => g.direct.map(s => s.url)), [[base + 'file.mp4'], [base + 'show?x=%2F+%2B']]);
});

test('directly attached lists, keyed qualities and nested definition options read only own data properties', () => {
  let touched = 0;
  const [files, keys, defs, unsafe] = ['files', 'keys', 'defs', 'unsafe'].map(id => node('video', {}, { id }));
  files.renditions = [{ videoUrl: 'file.mp4', qualityLabel: '720p' }, { src: 'trailer.mp4', isTrailer: true }];
  keys.player = { media: keys, config: { qualities: {
    '360p': 'low.mp4', '1080p': [{ src: '/watchable?f=10', type: 'video/mp4' }],
    get '480p'() { touched++; return 'unsafe.mp4'; }, unrelated: 'ad.mp4', '720p': { drm: true, url: 'locked.mp4' },
  } } };
  defs.player = { video: defs, config: { definition: { list: [
    { url: 'movie.mp4', definition: '480p' }, { url: 'movie-hd.mp4', definition: '1080p' },
  ] } } };
  unsafe.player = { video: unsafe, config: {
    get quality() { touched++; return ['getter.mp4']; },
    sources: [{ get src() { touched++; return 'trap.mp4'; } }, { src: '720p', type: 'mp4' }, { src: 'Auto', type: 'hls' }],
  } };
  const groups = playerApis([files, keys, defs, unsafe]);
  assert.equal(touched, 0);
  assert.deepEqual(Object.fromEntries(groups.map(g => [g[0].playerId, g.map(s => [s.url, sourceHeight(s.labels)])])), {
    files: [[base + 'file.mp4', 720]], keys: [[base + 'low.mp4', 360], ['https://cdn.example/watchable?f=10', 1080]],
    defs: [[base + 'movie.mp4', 480], [base + 'movie-hd.mp4', 1080]],
  });
});

test('bound lists ignore arbitrary accessors, direct ads, range fragments and track-only files', () => {
  let reads = 0;
  const video = node('video', {}, { id: 'lecture' });
  video.player = {
    get config() { reads++; return { sources: ['getter.mp4'] }; },
    media: video, sources: [
      { file: '/ads/intro.mp4' }, { file: 'video.mp4?range=0-10' }, { file: 'clip.mp4', hasAudio: false },
      { file: 'audio.mp4', type: 'audio/mp4' }, { file: '/chunk-9.mp4' },
      { file: '/media/log%6fut', type: 'hls' }, { file: '/watch?v=2', type: 'video/webm' },
      { file: '/subscribe?redirect=/account', type: 'mp4' }, { file: 'real.mp4' },
    ],
  };
  const lists = playerApis([video]);
  assert.equal(reads, 0);
  assert.deepEqual(lists.flat().map(s => s.url), [base + 'real.mp4']);
});

test('JW Player empty arrays fall through to the current sources, then the current file only', () => {
  const read = item => playerApis([], { jwplayer: () => ({ getPlaylistItem: () => item }) }).flat().map(s => s.url);
  assert.deepEqual(read({ allSources: [], sources: [{ file: 'one.mp4' }, { file: 'two.mp4' }], file: 'ignore.mp4' }),
    [base + 'one.mp4', base + 'two.mp4']);
  assert.deepEqual(read({ allSources: [], sources: [], file: 'three.m3u8' }), [base + 'three.m3u8']);
  assert.deepEqual(read({ allSources: [{ file: 'protected.mp4', drm: true }], file: 'protected.mp4' }), []);
});

test('Video.js VHS exposes a real master when its current source is a blob, never a child playlist or synthetic page address', () => {
  const read = main => playerApis([], { videojs: { getPlayers: () => ({ player: {
    currentSources: () => [{ src: 'blob:https://player.example/abc', type: 'application/x-mpegURL' }],
    tech: () => ({ vhs: { playlists: { main } } }),
  } }) } }).flat().map(s => s.url);
  const child = { resolvedUri: base + 'silent.m3u8', attributes: { AUDIO: 'separate' } };
  assert.deepEqual(read({ uri: 'master.m3u8?sig=%2B', playlists: [child] }), [base + 'master.m3u8?sig=%2B']);
  assert.deepEqual(read({ uri: frameUrl, playlists: [child] }), []);
  assert.deepEqual(read({ playlists: [child] }), []);
  assert.deepEqual(read({ uri: 'secret.mpd', playlists: [{ contentProtection: {} }] }), []);
});

test('adaptive player APIs expose the master for their own video even when the player only has a blob URL', () => {
  const stream = node('video', {}, { currentSrc: 'blob:https://player.example/abc' });
  const other = node('video', {}, { id: 'other' });
  const third = node('video', {}, { closest: sel => sel.includes('data-shaka-player-container') ? { id: 'container' } : null });
  const videos = [stream, other, third];
  const groups = playerApis(videos, {
    hls: { media: stream, url: 'signed?token=a%2Bb', levels: [{ height: 720, url: ['video-only.m3u8'] }] },
    dashPlayer: { getVideoElement: () => other, getSource: () => 'manifest?key=1' },
    shakaPlayer: { getMediaElement: () => third, getAssetUri: () => 'show.mpd', getManifestType: () => 'DASH', drmInfo: () => null },
  });
  const players = scan(videos).players;
  assert.deepEqual(players.map(p => p.playerId), ['blob:https://player.example/abc', 'other', 'container']);
  assert.deepEqual(players.map(p => groups.find(g => g[0].playerId === p.playerId)?.map(s => [s.url, s.type])), [
    [[base + 'signed?token=a%2Bb', 'hls']], [[base + 'manifest?key=1', 'dash']], [[base + 'show.mpd', 'dash']],
  ]);
});

test('only a directly attached sole anonymous media element may identify its API list without an ID or source', () => {
  const video = node('video');
  video.player = { config: { sources: ['small.mp4', 'big.mp4'] } };
  const groups = playerApis([video], { jwplayer: () => ({ getPlaylistItem: () => ({ file: 'other.mp4' }) }) });
  assert.deepEqual(groups.filter(g => g[0].bound).map(g => g.map(s => s.url)), [[base + 'small.mp4', base + 'big.mp4']]);
  const plan = planScan([{ frameId: 0, documentId: 'frame', result: scan([video]) }], new Map([['frame', groups]]), frameUrl);
  assert.deepEqual(plan.groups.map(g => g.direct.map(s => s.url)), [[base + 'small.mp4', base + 'big.mp4']]);
  video.player.video = video;
  assert.ok(!playerApis([video, node('video')]).some(g => g[0].bound));
  video.currentSrc = base + 'current.mp4';
  assert.ok(!playerApis([video]).some(g => g[0].bound));
  assert.deepEqual(playerApis([node('video')], { player: video.player }), []);
});

test('Bitmovin exposes its loaded progressive sources and master playlists without assuming every getSource() is DASH', () => {
  const video = node('video', {}, { id: 'live' });
  const inspect = source => playerApis([video], { player: { getVideoElement: () => video, getSource: () => source } });
  const data = { dash: 'dash?token=B', hls: 'hls?token=A', progressive: [
    { url: 'medium.mp4', label: '480p' }, { url: 'original.mp4', label: '1080p' },
  ] };
  assert.deepEqual(inspect(data).flat().map(s => [s.url, s.type, sourceHeight(s.labels)]), [
    [base + 'hls?token=A', 'hls', null], [base + 'dash?token=B', 'dash', null],
    [base + 'medium.mp4', '', 480], [base + 'original.mp4', '', 1080],
  ]);
  assert.deepEqual(inspect({ ...data, drm: { widevine: {} } }), []);
  assert.deepEqual(inspect('self-hosted.mp4').flat().map(s => s.type), ['']);
});

test('custom players expose their own quality URLs and labels without activating a menu or fabricating options', () => {
  const [plyr, flow, art, dp, custom] = ['plyr', 'flow', 'art', 'dp', 'custom'].map(id => node('video', {}, { id }));
  let switched = false;
  plyr.plyr = { media: plyr, source: 'small.mp4', quality: 360, download: 'original.mp4', config: { quality: { options: [360, 720, 1080] } } };
  flow.opts = { src: [{ src: 'flow.webm', label: '480p' }, { src: '/high?s=1', type: 'video/webm', height: 1080 }] };
  custom.player = { media: custom, config: { sources: [{ url: 'base.mp4', qualityLabel: '360p' }, { url: 'extra.mp4', resolution: '720p' }] } };
  const groups = playerApis([plyr, flow, art, dp, custom], {
    flowplayer: { instances: [flow] },
    Artplayer: { instances: [{ video: art, option: { quality: [{ html: 'HD 720P', url: 'art.mp4' }, { html: '2160P' }] } }] },
    dp: { video: dp, options: { video: { quality: [{ name: '480p', url: 'clip.mp4', type: 'normal' }, { name: 'Full HD 1080p', url: 'clip2.mp4' }] } },
      switchQuality: () => { switched = true; } },
  });
  assert.equal(switched, false);
  assert.deepEqual(Object.fromEntries(groups.map(g => [g[0].playerId, g.map(s => [s.url, sourceHeight(s.labels)])])), {
    plyr: [[base + 'small.mp4', 360], [base + 'original.mp4', null]],
    flow: [[base + 'flow.webm', 480], ['https://cdn.example/high?s=1', 1080]],
    art: [[base + 'art.mp4', 720]],
    dp: [[base + 'clip.mp4', 480], [base + 'clip2.mp4', 1080]],
    custom: [[base + 'base.mp4', 360], [base + 'extra.mp4', 720]],
  });
});

test('public APIs reject detached players, protected streams, untrusted menu labels and non-media URLs', () => {
  const [stream, drm, keyed, custom, stale] = ['stream', 'drm', 'keyed', 'custom', 'stale'].map(id => node('video', {}, { id }));
  let inspectedDetached = false;
  keyed.mediaKeys = {};
  custom.player = { video: custom, config: { quality: [
    { html: '720p' }, { name: 'untrusted', url: 'javascript:launch()' }, '360p', 'other.jpg',
    { src: 'denied.webm', drm: {} }, 'https://user:pw@other.site/private.mp4',
    { get src() { throw new Error('disposed'); } }, { file: 'allowed.mp4', height: 1080 },
  ] } };
  const groups = playerApis([stream, drm, keyed, custom], {
    hls: { media: stream, levels: [], url: 'unavailable.m3u8', config: { emeEnabled: true } },
    shakaPlayer: { getMediaElement: () => drm, getAssetUri: () => 'private.mpd', drmInfo: () => ({}) },
    player: { media: keyed, sources: ['locked.mp4'] },
    dashPlayer: { getVideoElement: () => stale, getSource: () => { inspectedDetached = true; return 'stale.mpd'; } },
    videoPlayer: { config: { sources: ['disconnected.mp4'] } },
  });
  assert.equal(inspectedDetached, false);
  assert.deepEqual(groups.map(g => g.map(s => s.url)), [[base + 'allowed.mp4']]);
});

test('a numeric menu does not hide actionable custom quality choices and large lists remain bounded', () => {
  const video = node('video', {}, { id: 'widget' });
  video.player = { video, qualities: [240, 360, 480], options: {
    sources: Array.from({ length: 70 }, (_, i) => ({ url: 'q' + i + '.webm', height: 240 + i * 10 })),
  } };
  const groups = playerApis([video]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].length, 32);
  assert.equal(groups[0][0].url, base + 'q0.webm');
});

test('signed endpoints carry the player’s format and custom labels while ad, encrypted and fragment entries stay out', () => {
  const video = node('video', {}, { id: 'vod' });
  video.player = { video, config: { sources: [
    { src: 'signed?sig=A%2Bb', format: 'mp4', label: '720p' },
    { src: 'advert.mp4', isAd: true }, { src: 'encrypted.mp4', encrypted: true },
    { type: 'hls', src: 'piece.ts' }, { src: 'alt.webm', label: '1080p' },
  ] } };
  const groups = playerApis([video]);
  assert.deepEqual(groups.map(g => g.map(s => [s.url, s.type, sourceHeight(s.labels)])), [[
    [base + 'signed?sig=A%2Bb', 'mp4', 720], [base + 'alt.webm', '', 1080],
  ]]);
});

test('filename IDs, bitrate labels and timestamps alone are not quality markers', () => {
  assert.equal(urlHeight(base + 'id-1080.mp4?start=480&token=1080p'), null);
  assert.equal(urlHeight(base + 'movie-1080p60.mp4'), 1080);
  assert.equal(urlHeight(base + '1920x1080/video.mp4'), 1080);
  assert.equal(urlHeight(base + 'video.php?quality=480p'), 480);
  assert.equal(sourceHeight(['1080 kbps', '00:03:20', '9999p', {}]), null);
  assert.equal(sourceHeight(['Full HD 1080p']), 1080);
});

test('direct Copy follows the requested file, while adaptive Copy keeps the master for audio', () => {
  const card = { type: 'http', url: base + 'low.mp4', variants: [{ url: base + 'full.mp4' }], selected: 0 };
  assert.equal(mediaUrl(card), base + 'full.mp4');
  assert.equal(mediaUrl({ ...card, type: 'hls', url: base + 'master.m3u8' }), base + 'master.m3u8');
});

test('output file type follows the selected direct file and the helper remux rules', () => {
  const card = { type: 'http', extension: 'mp4' };
  const selected = { extension: 'webm' };
  assert.equal(outputExtension(card, 'download', selected, {}), 'webm');
  assert.equal(outputExtension(card, 'download', { extension: 'mov' }, {}), 'mp4');
  assert.equal(outputExtension(card, 'download', selected, { preferred_av_muxer: 'mkv' }), 'mkv');
  assert.equal(outputExtension(card, 'download_audio', selected, { audio_format: 'm4a' }), 'm4a');
});

test('a new CDN receives no private referrer path or query, and downgrades receive no referrer', () => {
  const headers = { Referer: 'https://example.org/watch?private=1', 'User-Agent': 'test' };
  assert.equal(mediaHeaders(headers, base, base + 'b').Referer, headers.Referer);
  assert.equal(mediaHeaders(headers, base, 'https://other.example/b').Referer, 'https://example.org/');
  assert.equal(mediaHeaders(headers, base, 'http://other.example/b').Referer, undefined);
  assert.equal(headers.Referer, 'https://example.org/watch?private=1');
});
