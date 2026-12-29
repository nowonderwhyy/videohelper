import assert from 'node:assert/strict';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { initializePlayer } from '../extension/bg/active-player.js';

const box = (width, height, left = 0, top = 0) =>
  ({ width, height, left, top, right: left + width, bottom: top + height });

// chrome.scripting serializes the function on each call, but the isolated
// world and the DOM belong to the same document across successive injections.
function fixture() {
  const actions = [];
  const document = {
    visibilityState: 'hidden', nodes: [], hasFocus: () => false,
    createTreeWalker(root) {
      const it = root.nodes.values();
      return { nextNode: () => it.next().value };
    },
    elementFromPoint: () => document.hit,
  };
  const window = { innerWidth: 1024, innerHeight: 768 };
  const context = createContext({
    window, document, getComputedStyle: el => ({
      display: 'block', visibility: 'visible', opacity: '1', pointerEvents: 'auto', ...el.style,
    }),
  });
  function add(localName, attrs = {}, parent = null, props = {}) {
    const root = parent?.nodes ? parent : parent?.getRootNode() || document;
    const el = {
      localName, textContent: '', isConnected: true, parentElement: parent === root ? null : parent,
      hasAttribute: key => Object.hasOwn(attrs, key), getAttribute: key => attrs[key] ?? null,
      getRootNode: () => root,
      contains(child) { for (let p = child; p; p = p.parentElement) if (p === el) return true; return false; },
      getBoundingClientRect: () => el.rect,
      rect: localName === 'button' ? box(80, 50, 240, 180) : box(640, 360),
      scrollIntoView() { actions.push(['scroll', el]); el.rect = box(640, 360); },
      click() { actions.push(['click', el]); },
      paused: true, preload: 'none', readyState: 0, networkState: 0, muted: false, volume: 0.8,
      play() { actions.push(['play', el]); return new Promise(() => {}); },
      addEventListener(name, listener) { el['on' + name] = listener; },
      ...props,
    };
    root.nodes.push(el);
    document.hit = el;
    return el;
  }
  const run = stage => JSON.parse(JSON.stringify(runInContext('(' + initializePlayer.toString() + ')(' + stage + ')', context)));
  return { add, document, window, actions, run };
}

test('prepares the primary lazy video once without resetting or starting it', () => {
  const { add, run, actions } = fixture();
  add('video', {}, null, { rect: box(140, 86) });
  const video = add('video', { src: '/stream' }, null, { rect: box(720, 405, 0, 1600), src: '/stream' });
  assert.equal(run(-1).hasVideo, true);
  assert.equal(actions.length, 0);
  assert.equal(run(0).attempted, 1);
  assert.equal(run(0).attempted, 0);
  assert.deepEqual(actions, [['scroll', video]]);
  assert.equal(video.preload, 'metadata');
  assert.equal(video.muted, false);
});

test('scrolls a lazy player shell or video iframe before it creates a native player', () => {
  for (const [tag, attrs] of [
    ['div', { class: 'video-player' }], ['div', { id: 'jwplayer' }],
    ['iframe', { title: 'Video player' }], ['video-js', {}],
  ]) {
    const { add, run, actions } = fixture();
    const host = add(tag, attrs, null, { rect: box(640, 360, 0, 1600) });
    const info = run(-1);
    assert.ok(info.score > 0 && info.score < 50 && !info.hasControl && !info.hasVideo);
    for (const stage of [0, 1, 2]) run(stage);
    assert.deepEqual(actions, [['scroll', host]]);
    if (tag === 'iframe') continue; // A separate injection handles the frame's own document.
    const video = add('video', {}, host);
    assert.ok(run(-1).score >= 50);
    assert.equal(run(1).attempted, 1);
    assert.deepEqual(actions.at(-1), ['play', video]);
  }
});

test('requests muted playback once on a source-less video and never waits for play()', () => {
  const { add, run, actions } = fixture();
  const video = add('video');
  assert.equal(run(1).attempted, 1);
  assert.equal(video.muted, true);
  assert.equal(video.volume, 0.8);
  assert.equal(run(1).attempted, 0);
  assert.deepEqual(actions, [['play', video]]);
});

test('a native play rejection is consumed and a scoped overlay can still initialize the player', async () => {
  const { add, run, actions } = fixture();
  const host = add('div', { class: 'video-js' });
  add('video', {}, host, { play: () => Promise.reject(new Error('not initialized')) });
  const play = add('button', { class: 'vjs-big-play-button', 'aria-label': 'Play Video' }, host);
  assert.equal(run(-1).hasControl, true);
  assert.equal(run(1).attempted, 1);
  await new Promise(resolve => setImmediate(resolve));
  const next = run(2);
  assert.equal(next.blocked, 1);
  assert.equal(next.controls, 1);
  assert.equal(run(2).controls, 0);
  assert.deepEqual(actions, [['click', play]]);
});

test('a pending hidden-tab play with a placeholder URL still permits the dedicated overlay', () => {
  const { add, run, actions } = fixture();
  const host = add('div', { class: 'video-js' });
  const video = add('video', {}, host, { currentSrc: 'https://example.test/initial', readyState: 0 });
  const control = add('button', { class: 'vjs-big-play-button' }, host);
  run(1);
  video.paused = false;
  assert.equal(run(2).controls, 1);
  assert.deepEqual(actions, [['play', video], ['click', control]]);
});

test('only a mounted, visible dedicated player control can initialize an empty shell', () => {
  for (const [container, attrs] of [
    ['plyr', { 'data-plyr': 'play', class: 'plyr__control--overlaid' }],
    ['jwplayer', { role: 'button', class: 'jw-icon-display', 'aria-label': 'Play' }],
    ['video-player', { class: 'video-play-button', 'aria-label': 'Play video' }],
    ['video-player', { 'aria-label': 'Play video', type: 'button' }],
    ['video-player', { role: 'button', 'data-testid': 'video-play-button' }],
    ['player', { 'data-action': 'play-video' }],
    ['video-js', { class: 'vjs-play-control vjs-paused', title: 'Play' }],
    ['jwplayer', { role: 'button', class: 'jw-icon-playback', 'aria-label': 'Play' }],
    ['video-player', { class: 'play-button', 'aria-label': 'Play' }],
  ]) {
    const { add, run, actions } = fixture();
    const host = add('div', { class: container });
    const play = add(attrs.role ? 'div' : 'button', attrs, host);
    const assessment = run(-1);
    assert.ok(assessment.score >= 50 && assessment.hasControl && !assessment.hasVideo, container);
    assert.equal(run(2).controls, 1, container);
    assert.deepEqual(actions, [['click', play]]);
  }
});

test('a custom localized play button requires a unique overlay centered over a real video', () => {
  for (const mode of ['center', 'no-video', 'corner', 'two', 'obscured']) {
    const { add, run, actions, document } = fixture();
    const container = add('div', { class: 'clip-shell' });
    const video = mode !== 'no-video' && add('video', {}, container);
    const attrs = { 'aria-label': 'Reproducir', type: 'button' };
    const button = add('button', attrs, container, { rect: box(80, 60, mode === 'corner' ? 0 : 280, 150) });
    if (mode === 'two') add('button', attrs, container, { rect: button.rect });
    if (mode === 'obscured') document.hit = video;
    assert.equal(run(2).controls, mode === 'center' ? 1 : 0, mode);
    assert.deepEqual(actions, mode === 'center' ? [['click', button]] : []);
  }
});

test('hidden, unsafe or ambiguous controls never get clicked', () => {
  for (const [container, attrs, props, tag] of [
    ['div', {}, { textContent: 'Play' }], ['form', { class: 'vjs-big-play-button' }],
    ['a', { class: 'vjs-big-play-button' }], ['div', { class: 'vjs-big-play-button', type: 'submit' }],
    ['div', { class: 'vjs-big-play-button', href: '/claim' }, {}, 'a'],
    ['div', { class: 'vjs-big-play-button', form: 'purchase' }],
    ['div', { class: 'vjs-big-play-button', disabled: '' }],
    ['div', { class: 'vjs-big-play-button', 'aria-label': 'Subscribe to play' }],
    ['div', { class: 'vjs-big-play-button', 'aria-label': 'Sign in' }],
    ['div', { class: 'vjs-big-play-button', 'aria-label': 'Delete account' }],
    ['div', { class: 'vjs-big-play-button', 'data-action': 'upgrade' }],
    ['div', { class: 'play-button' }, { textContent: 'Play' }],
    ['div', { class: 'vjs-big-play-button', 'data-testid': 'subscribe' }],
    ['div', { class: 'vjs-big-play-button', role: 'checkbox' }],
    ['div', { class: 'vjs-big-play-button', 'aria-label': 'Pause' }],
    ['div', { class: 'vjs-big-play-button' }, { textContent: 'Buy video' }],
    ['div', { class: 'vjs-big-play-button', 'aria-haspopup': 'dialog' }],
    ['div', { class: 'vjs-big-play-button', 'data-href': '/redirect' }],
    ['div', { class: 'vjs-big-play-button', hidden: '' }],
    ['div', { class: 'vjs-big-play-button' }, { style: { opacity: '0' } }],
    ['div', { class: 'vjs-big-play-button' }, { isConnected: false }],
    ['div', { class: 'vjs-big-play-button' }, { rect: box(1, 1) }],
    ['div', { class: 'vjs-big-play-button' }, { rect: box(80, 50, -800) }],
  ]) {
    const { add, run, actions } = fixture();
    add(tag || 'button', attrs, add(container, { class: 'video-js' }), props);
    assert.equal(run(2).controls, 0, JSON.stringify(attrs));
    assert.deepEqual(actions, []);
  }
});

test('ad sources and controls nested in clickable navigation containers do not trigger playback', () => {
  for (const attrs of [
    { url: 'https://ad.example.test/movie.mp4' },
    { url: 'https://cdn.example.test/preroll/intro.mp4' },
    { url: 'https://example.doubleclick.net/asset.mp4' },
    { parent: { 'data-href': '/subscribe' } },
    { parent: { 'data-action': 'purchase' } },
  ]) {
    const { add, run, actions } = fixture();
    const host = add('div', { class: 'video-js', ...attrs.parent });
    add('video', { src: attrs.url || '' }, host);
    add('button', { class: 'vjs-big-play-button' }, host);
    run(1);
    run(2);
    assert.deepEqual(actions, [], JSON.stringify(attrs));
  }
});

test('a play icon nested inside an external submit button is never activated', () => {
  const { add, run, actions } = fixture();
  const host = add('div', { class: 'video-js' });
  const submit = add('button', { type: 'submit', form: 'checkout' }, host);
  add('span', { class: 'vjs-big-play-button' }, submit);
  assert.equal(run(2).controls, 0);
  assert.deepEqual(actions, []);
});

test('a very large page cannot exceed the scan budget', () => {
  const { add, run, document } = fixture();
  const entry = add('section');
  document.nodes = Array(16000).fill(entry);
  add('video');
  assert.equal(run(-1).hasVideo, false);
});

test('an icon hidden from assistive technology does not hide its containing Play button', () => {
  const { add, run, actions } = fixture();
  const host = add('div', { class: 'video-js' });
  const control = add('button', { class: 'vjs-big-play-button', 'aria-label': 'Play video' }, host);
  add('span', { 'aria-hidden': 'true', class: 'vjs-icon-placeholder' }, control);
  assert.equal(run(2).controls, 1);
  assert.deepEqual(actions, [['click', control]]);
});

test('nested player icons select the actual icon button, never its outer display area', () => {
  const { add, run, actions } = fixture();
  const host = add('div', { class: 'jwplayer' });
  const area = add('div', { class: 'jw-display-icon-display' }, host);
  const target = add('div', { class: 'jw-icon-display', role: 'button', 'aria-label': 'Play' }, area);
  assert.equal(run(2).controls, 1);
  assert.deepEqual(actions, [['click', target]]);
});

test('refuses visible, focused, prerendered and tiny documents and obscured overlays', () => {
  for (const mode of ['visible', 'focused', 'prerendered', 'tiny', 'obscured']) {
    const { add, run, actions, document, window } = fixture();
    const host = add('div', { class: 'video-js' });
    add('video', {}, host);
    add('button', { class: 'vjs-big-play-button' }, host);
    if (mode === 'visible') document.visibilityState = 'visible';
    if (mode === 'focused') document.hasFocus = () => true;
    if (mode === 'prerendered') document.prerendering = true;
    if (mode === 'tiny') window.innerWidth = 10;
    if (mode === 'obscured') add('div', { role: 'dialog' });
    run(1);
    run(2);
    assert.deepEqual(actions, [], mode);
  }
});

test('leaves playing, protected, stream-backed and promotional players alone', () => {
  for (const [attrs, props] of [
    [{}, { paused: false, readyState: 3 }], [{}, { mediaKeys: {} }], [{}, { srcObject: {} }],
    [{ 'data-drm': 'widevine' }], [{ 'data-setup': '{"keySystems":{}}' }],
    [{ class: 'vjs-ad-playing' }], [{ class: 'sponsored' }], [{ class: 'video-preview' }],
    [{ class: 'subscribe' }], [{ class: 'signup' }], [{ class: 'paywall' }],
  ]) {
    const { add, run, actions } = fixture();
    const host = add('div', { class: 'video-js' }, add('div', attrs));
    add('video', {}, host, props);
    add('button', { class: 'vjs-big-play-button' }, host);
    for (const stage of [0, 1, 2]) run(stage);
    assert.deepEqual(actions, []);
  }
});

test('an encrypted event during initialization blocks the overlay fallback', () => {
  const { add, run } = fixture();
  const host = add('div', { class: 'video-js' });
  const video = add('video', {}, host);
  add('button', { class: 'vjs-big-play-button' }, host);
  run(1);
  video.onencrypted();
  assert.equal(run(-1).protected, true);
  assert.equal(run(2).controls, 0);
});

test('resolves nested open shadow players and rejects unsafe ancestors across the boundary', () => {
  for (const tag of ['div', 'a']) {
    const { add, run, actions, document } = fixture();
    const host = add('custom-player', {}, add(tag));
    const shadow = host.shadowRoot = { host, nodes: [] };
    const video = add('video', {}, shadow);
    document.hit = host;
    shadow.elementFromPoint = () => video;
    run(1);
    assert.deepEqual(actions, tag === 'div' ? [['play', video]] : []);
  }
});
