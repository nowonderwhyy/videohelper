import assert from 'node:assert/strict';
import test from 'node:test';
import { collectPageInfo, playerSourceLists, sourceHeight, urlHeight } from '../extension/bg/sources.js';
import { mediaHeaders, mediaUrl, outputExtension } from '../extension/lib/util.js';

const base = 'https://cdn.example/clips/';
const element = attrs => ({ getAttribute: key => attrs[key] ?? null });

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
