import assert from 'node:assert/strict';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { readQualityMenus, revealQualityMenu } from '../extension/bg/quality-menu.js';

const base = 'https://cdn.example/clips/';

// An isolated document with just the element attributes, ancestry and simple
// tag/class/attribute selectors used by the injected functions.
function node(localName, attrs = {}, children = []) {
  const el = {
    localName, attrs, children: typeof children === 'string' ? [] : children,
    textContent: typeof children === 'string' ? children : '', id: attrs.id, type: attrs.type,
    isConnected: true, getClientRects: () => [{}], checkVisibility: () => !el.hidden,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 18, height: 18 }),
    getAttribute: key => attrs[key] ?? null, hasAttribute: key => Object.hasOwn(attrs, key),
    matches: selector => selector.split(', ').some(s => {
      const tag = s.match(/^[\w-]+/)?.[0];
      if (tag && tag !== localName) return false;
      const cls = s.match(/\.([\w-]+)/)?.[1];
      if (cls && !attrs.class?.split(' ').includes(cls)) return false;
      for (const [, key, op, val] of s.matchAll(/\[([\w-]+)(?:(\^?=)"([^"]+)")?\]/g)) {
        if (!el.hasAttribute(key) || (op === '=' && attrs[key] !== val) || (op === '^=' && !attrs[key].startsWith(val))) return false;
      }
      return true;
    }),
    closest: s => el.matches(s) ? el : el.parentElement?.closest(s),
    contains: other => !!other && (el === other || el.contains(other.parentElement)),
    getRootNode: () => el.ownerDocument,
    click: () => assert.fail('unexpected click'),
  };
  for (const child of el.children) child.parentElement = el;
  return el;
}

function page(children) {
  function* walk(root) {
    for (const child of root.children) {
      child.ownerDocument = document;
      yield child;
      yield* walk(child);
    }
  }
  const document = {
    hidden: true, visibilityState: 'hidden', baseURI: base, location: new URL('https://watch.example/post'),
    hasFocus: () => false,
    elementFromPoint: () => [...walk(document)].find(n => n.attrs['aria-expanded'] === 'false' && !n.hidden),
    children: [node('body', {}, children)],
    getElementById: id => [...walk(document)].find(n => n.id === id),
    createTreeWalker(root) {
      const iterator = walk(root);
      return { nextNode: () => iterator.next().value };
    },
  };
  const context = createContext({ URL, document });
  const run = (fn, args = []) => JSON.parse(JSON.stringify(runInContext('(' + fn.toString() + ')(...' + JSON.stringify(args) + ')', context)));
  return { document, read: () => run(readQualityMenus), reveal: (...args) => run(revealQualityMenu, args) };
}

const menu = children => node('ul', { class: 'quality-menu' }, children);
const choice = (src, label = '720p') => node('button', { 'data-url': src }, label);

test('a unique anonymous player retains its extensionless menu endpoints without guessing a type', () => {
  const choices = () => [
    node('button', { 'data-quality': '480p', 'data-url': '/media/content/a' }),
    node('button', { 'data-quality': '720', 'data-url': '/media/content/b?sig=x%2By+z' }),
  ];
  const player = children => node('div', { class: 'video-player' }, children);
  const result = page([player([node('video'), ...choices()])]).read();
  assert.deepEqual(result.players, [{ current: '', menu: true, metadata: true, sources: [
    { url: 'https://cdn.example/media/content/a', type: '', labels: ['480p'] },
    { url: 'https://cdn.example/media/content/b?sig=x%2By+z', type: '', labels: ['720p'] },
  ] }]);
  assert.deepEqual(result.labels, ['480p', '720p']);
  assert.deepEqual(page([player(choices())]).read().players, []);
  assert.deepEqual(page([player([node('video'), node('video'), ...choices()])]).read().players, []);
});

test('a declared video type cannot disguise page links, navigation, account actions or telemetry as menu files', () => {
  const destinations = ['/watch?v=1', '/media/watch/1', '/media/a.json', '/media/a.html', '/media/auth/a',
    '/media/log%6fut', '/media/a?redirect=/settings', '/media/telemetry/collect', '/media/delete/one', '/media/metrics',
    '/media/account/1', '/media/session/active', '/media/player/1', '/media/private', '/graphql', '/page/1', '/about',
    '/media/redirect%2Flogin', '/media/a?redirect%5furi=/login', '/media/a?format=json', '/media/a?type=text%2Fhtml',
    '/analytics/clip.mp4', 'https://tracker.example/clip.mp4', '/media/preview/1.mp4'];
  const typed = destinations.map(src => node('button', { 'data-mime': 'video/mp4', 'data-url': src }, '720p'));
  const result = page([node('div', { class: 'video-player' }, [node('video'), menu([
    ...typed, node('a', { type: 'video/mp4', href: '/media/content/a' }, '1080p'),
    node('a', { href: '#upgrade' }, '1080p'), node('button', { 'data-href': '/media/content/b' }, '720p'),
  ])])]).read();
  assert.deepEqual(result, { labels: [], players: [] });
});

test('localized controls, nested labels and source attributes yield only the corresponding option', () => {
  const result = page([node('div', { class: 'video-player' }, [
    node('video', { id: 'vid' }),
    node('div', { 'aria-label': 'Calidad del vídeo' }, [
      node('button', { 'data-source-url': '/movies/low.mp4' }, [node('span', { 'data-quality-label': '360p' })]),
      node('button', { 'data-height': '480' }, [node('span', { 'data-file-url': 'medium.mp4' })]),
      node('media-rendition-menu-item', { 'data-stream-url': 'high.webm', 'data-resolution-label': '７２０ｐ' }),
    ]),
    node('div', { 'aria-label': '画質' }, [
      node('button', { 'data-src': '1080.mp4' }, '高画質 1080pHD'),
      node('button', { 'data-quality-url': '1440.mp4' }, '１４４０ｐ'),
    ]),
    node('div', { 'aria-label': 'Качество' }, [node('button', {}, '2160р')]),
  ])]).read();
  assert.deepEqual(result.labels, ['360p', '480p', '720p', '1080p', '1440p', '2160p']);
  assert.equal(result.players.length, 1);
  assert.deepEqual(result.players[0].sources.map(s => [s.url, s.labels]), [
    ['https://cdn.example/movies/low.mp4', ['360p']], [base + 'medium.mp4', ['480p']],
    [base + 'high.webm', ['720p']], [base + '1080.mp4', ['1080p']], [base + '1440.mp4', ['1440p']],
  ]);
});

test('a label and a separate unlabeled sibling URL cannot supply each other’s evidence', () => {
  const result = page([node('div', { class: 'video-player' }, [node('video'),
    menu([node('button', { 'data-quality': '480p' }), node('button', { 'data-source-url': 'other.mp4' })]),
  ])]).read();
  assert.deepEqual(result, { labels: ['480p'], players: [] });
});

test('menus group only real source URLs by player, even when the menu appears before its video', () => {
  const signed = 'low.mp4?sig=v%2Bx&ts=2+4';
  const { read } = page([
    node('div', { class: 'video-js', id: 'one' }, [
      menu([node('a', { href: signed }, '360p'), choice(signed, '360p'),
        node('li', { 'data-src': '../hd.webm', 'aria-label': 'Quality 1080p60' })]),
      node('video', { id: 'tech' }),
    ]),
    node('section', {}, [
      node('video', { id: 'two' }),
      node('select', { name: 'resolution' }, [
        node('option', { value: 'second.mp4' }, '1280 × 720'),
        node('option', { value: '/stream/5', 'data-type': 'video/mp4' }, 'HD'),
        node('option', { value: '1080', 'data-type': 'video/mp4' }, '1080p'),
      ]),
    ]),
  ]);
  const result = read();
  assert.deepEqual(result.labels, ['360p', '1080p60', '720p', 'HD', '1080p']);
  assert.deepEqual(result.players.map(p => [p.playerId, p.current, p.metadata]), [['one', '', true], ['two', '', true]]);
  assert.ok(result.players.every(p => p.menu));
  assert.deepEqual(result.players[0].sources, [
    { url: base + signed, type: '', labels: ['360p'] },
    { url: 'https://cdn.example/hd.webm', type: '', labels: ['1080p60'] },
  ]);
  assert.deepEqual(result.players[1].sources.map(s => s.url), [base + 'second.mp4', 'https://cdn.example/stream/5']);
  assert.deepEqual(read(), result);
});

test('playlists and recommendations inside a player cannot masquerade as alternate resolutions', () => {
  const wrapper = children => node('div', { class: 'video-js vjs-quality-menu', id: 'player' }, [node('video'), ...children]);
  const links = [node('a', { href: 'related.mp4' }, 'Related clip 480p'), node('a', { href: 'trailer.mp4' }, 'Another trailer 1080p')];
  assert.deepEqual(page([wrapper([node('ul', { class: 'playlist' }, links)])]).read(), { players: [], labels: [] });
  const blocked = ['related', 'recommended', 'recommendations', 'vjs-playlist', 'preview', 'subtitle-menu'].map(cls =>
    node('ul', { class: cls + ' quality' }, [node('a', { href: cls + '.mp4' }, '480p')]));
  const unmarked = node('ul', {}, [
    node('a', { href: 'other.mp4' }, 'Other clip 360p'),
    node('a', { href: 'movie.mp4', title: 'Unrelated movie 1080p' }, '1080p'),
    node('a', { href: 'real.mp4' }, '720p'),
  ]);
  const result = page([wrapper([...blocked, unmarked])]).read();
  assert.deepEqual(result.labels, ['720p']);
  assert.deepEqual(result.players.flatMap(p => p.sources.map(s => s.url)), [base + 'real.mp4']);
});

test('only a unique mounted player in the same container can give a menu its player ID', () => {
  const unmounted = node('div', { class: 'jwplayer', id: 'unmounted' }, [menu([choice('detached.mp4')])]);
  const multi = node('div', { class: 'video-js', id: 'shared' }, [node('video'), node('video'), menu([choice('either.mp4')])]);
  const mounted = node('div', { class: 'plyr', id: 'managed' }, [node('video'), menu([choice('linked.mp4')])]);
  const result = page([node('div', {}, [unmounted, multi, mounted, menu([choice('outside.mp4')])])]).read();
  assert.equal(result.players.length, 4);
  assert.deepEqual(result.players.filter(p => p.menu).map(p => p.playerId), ['managed']);
  assert.ok(result.players.filter(p => !p.menu).every(p => !p.playerId));
  const adjacent = page([node('section', {}, [node('video', { id: 'neighbor' }), unmounted, multi])]).read();
  assert.ok(adjacent.players.every(p => !p.menu && !p.playerId));
});

test('UI-only qualities in an open shadow root stay diagnostic even when a value or index exists', () => {
  const host = node('media-player');
  host.shadowRoot = { host, children: [menu([
    node('button', { 'data-plyr': 'quality', role: 'menuitemradio', value: '720' }, '720pHD'),
    node('div', { role: 'option', 'data-value': '1' }, '720P'),
    node('button', { value: '2', 'data-type': 'video/mp4' }, '4K'),
    node('li', {}, 'Auto'), node('li', {}, '1080 kbps'), node('li', {}, '2026'),
  ])] };
  assert.deepEqual(page([host]).read(), { players: [], labels: ['720p', '4K'] });
});

test('unrelated links, ads, forms, account settings, tracks and protected players are excluded', () => {
  const locked = node('video');
  locked.mediaKeys = {};
  const children = [node('a', { href: 'promo.mp4' }, '720p'), node('form', {}, [menu([choice('form.mp4')])]),
    ...['settings', 'profile', 'account', 'ad-slot', 'drm', 'subtitles', 'audio-tracks', 'playback-speed'].map(cls =>
      node('div', { class: cls }, [node('video'), menu([choice('out.mp4')])]))];
  assert.deepEqual(page(children).read(), { players: [], labels: [] });
  assert.deepEqual(page([node('div', {}, [menu([choice('locked.mp4')]), locked])]).read(), { players: [], labels: [] });
  const config = node('video', { 'data-setup': '{"drm":true}' });
  assert.deepEqual(page([node('div', {}, [config, menu([choice('locked.mp4')])])]).read(), { players: [], labels: [] });
});

test('a resolution label cannot turn a page, tracker, media fragment or unsafe address into a file', () => {
  const invalid = ['javascript:play()', 'data:video/mp4,xyz', 'https://user:pw@host.example/hi.mp4', 'http://weak.example/hi.mp4',
    'https://ads.example/hi.mp4', '/tracking/hi.mp4', '/segment-42.mp4', '/movie.mp4?range=1', 'poster.jpg', '/watch?v=720p'];
  const result = page([menu([...invalid.map(url => choice(url, '480p')), choice('/ok/master.m3u8?x=3')])]).read();
  assert.deepEqual(result.players.flatMap(p => p.sources.map(s => s.url)), ['https://cdn.example/ok/master.m3u8?x=3']);
  assert.deepEqual(result.labels, ['720p']);
});

test('the collector bounds per-menu and total results on long pages', () => {
  const groups = Array.from({ length: 30 }, (_, i) => menu(Array.from({ length: 48 }, (_, j) => choice(i + '/' + j + '.mp4'))));
  const result = page(groups).read();
  assert.equal(result.players.length, 24);
  assert.ok(result.players.every(p => p.sources.length === 32));
  assert.deepEqual(result.labels, ['720p']);
  const large = page([menu(Array.from({ length: 64 }, (_, i) => choice(i + '.mp4?' + 's'.repeat(7500))))]).read();
  assert.ok(JSON.stringify(large).length < 132 * 1024);
});

function opener(cls, attrs = {}) {
  return node('button', { class: cls, type: 'button', 'aria-haspopup': 'true', 'aria-expanded': 'false', ...attrs });
}
const shaka = (controls, video = node('video')) => node('div', { class: 'shaka-video-container' },
  [video, node('div', { class: 'shaka-controls-container' }, controls)]);

test('only the player popup opens, one stage per invocation and no toggles on repeat', () => {
  const settings = opener('shaka-overflow-menu-button'), quality = opener('shaka-resolution-button');
  const option = opener('shaka-resolution-button', { role: 'menuitemradio', value: '1080' });
  const calls = [];
  quality.hidden = true;
  settings.click = () => { calls.push('settings'); settings.attrs['aria-expanded'] = 'true'; quality.hidden = false; };
  quality.click = () => { calls.push('quality'); quality.attrs['aria-expanded'] = 'true'; };
  const { reveal } = page([shaka([settings, quality, option])]);
  assert.equal(reveal(), true);
  assert.deepEqual(calls, ['settings']);
  assert.equal(reveal(), true);
  settings.attrs['aria-expanded'] = quality.attrs['aria-expanded'] = 'false';
  assert.equal(reveal(), false);
  assert.deepEqual(calls, ['settings', 'quality']);
});

test('a menu can mount its quality submenu after settings open, without activating a quality', () => {
  const settings = opener('shaka-overflow-menu-button'), quality = opener('shaka-resolution-button');
  const player = shaka([settings], node('video', { id: 'movie' }));
  const controls = player.children[1];
  const append = el => { controls.children.push(el); el.parentElement = controls; };
  settings.click = () => { settings.attrs['aria-expanded'] = 'true'; append(quality); };
  quality.click = () => {
    quality.attrs['aria-expanded'] = 'true';
    append(node('div', { role: 'menu', class: 'shaka-settings-menu shaka-resolutions' }, [
      choice('low.mp4', '480p'), choice('high.mp4'),
    ]));
  };
  const fixture = page([player]);
  assert.equal(fixture.reveal(), true);
  assert.deepEqual(fixture.read().labels, []);
  assert.equal(fixture.reveal(), true);
  const result = fixture.read();
  assert.deepEqual(result.labels, ['480p', '720p']);
  assert.equal(result.players[0].playerId, 'movie');
  assert.ok(result.players[0].menu);
  assert.equal(fixture.reveal(), false);
});

test('Plyr only opens the paired quality pane, requiring opt-in if choices are already mounted', () => {
  function create({ mounted = false, mismatched = false, unrelated = false, pressed = false } = {}) {
    const id = 'plyr-settings-9';
    const settings = opener('plyr__control', { 'data-plyr': 'settings', 'aria-controls': id });
    // Plyr 3.8.5 also sets aria-pressed=false on its closed settings toggle.
    if (pressed) settings.attrs['aria-pressed'] = 'false';
    const forward = () => node('button', { class: 'plyr__control plyr__control--forward', type: 'button',
      'aria-haspopup': 'true', role: 'menuitem', 'data-plyr': 'settings' });
    const quality = forward();
    const home = node('div', { id: id + '-home' }, [node('div', { role: 'menu' }, [forward(), quality])]);
    const radio = node('button', { type: 'button', role: 'menuitemradio', 'data-plyr': 'quality', value: '720', 'aria-checked': 'true' }, '720p');
    const alt = node('button', { ...radio.attrs, 'data-plyr': unrelated ? 'speed' : 'quality', value: '480', 'aria-checked': 'false' }, '480p');
    const list = node('div', { role: 'menu' }, mounted ? [radio, alt] : []);
    const pane = node('div', { id: id + '-quality' }, [node('button', { type: 'button' }), list]);
    pane.hidden = true;
    const panels = [home, node('div', { id: id + '-speed' }), pane];
    if (mismatched) panels.push(node('div'));
    const popup = node('div', { class: 'plyr__menu__container', id }, [node('div', {}, panels)]);
    const controls = node('div', { class: 'plyr__controls' }, [node('div', { class: 'plyr__menu' }, [settings, popup])]);
    const fixture = page([node('div', { class: 'plyr' }, [node('video'), controls])]);
    fixture.document.elementFromPoint = () => settings.attrs['aria-expanded'] === 'false' ? settings : quality;
    settings.click = () => { settings.attrs['aria-expanded'] = 'true'; };
    if (!mismatched && !unrelated) quality.click = () => {
      pane.hidden = false;
      if (mounted) return;
      list.children.push(radio);
      radio.parentElement = list;
    };
    assert.equal(fixture.reveal(), true);
    return fixture;
  }
  const fixture = create();
  assert.equal(fixture.reveal(), true);
  assert.deepEqual(fixture.read(), { players: [], labels: ['720p'] });
  assert.equal(fixture.reveal(), false);
  const populated = create({ mounted: true, pressed: true });
  assert.deepEqual(populated.read().labels, ['720p', '480p']);
  assert.equal(populated.reveal(), false);
  assert.equal(populated.reveal(true), true);
  assert.equal(populated.reveal(true), false);
  assert.equal(create({ mounted: true, unrelated: true }).reveal(true), false);
  assert.equal(create({ mismatched: true }).reveal(), false);
});

test('the Plyr pressed-state exception requires a closed toggle targeting its own popup', () => {
  function create(pressed, cls, outside = false) {
    const id = 'plyr-settings-2004';
    const settings = opener('plyr__control', { 'data-plyr': 'settings', 'aria-controls': id, 'aria-pressed': pressed });
    const popup = node('div', { class: cls, id });
    const wrap = node('div', { class: 'plyr__menu' }, outside ? [settings] : [settings, popup]);
    const controls = node('div', { class: 'plyr__controls' }, outside ? [wrap, popup] : [wrap]);
    return page([node('div', { class: 'plyr' }, [node('video'), controls])]);
  }
  assert.equal(create('true', 'plyr__menu__container').reveal(true), false);
  assert.equal(create('false', 'unrelated').reveal(true), false);
  assert.equal(create('false', 'plyr__menu__container', true).reveal(true), false);
});

test('opt-in can reopen a closed quality popup once for each new attempt on this exact player', () => {
  const quality = opener('shaka-resolution-button');
  const video = node('video');
  const player = shaka([quality], video);
  const fixture = page([player]);
  let clicks = 0;
  quality.click = () => { quality.attrs['aria-expanded'] = 'true'; clicks++; };
  assert.equal(fixture.reveal(true), true);
  quality.attrs['aria-expanded'] = 'false';
  assert.equal(fixture.reveal(true), false);
  const attempt = { player, video: node('video'), tried: new Set(['720p']), last: '720p' };
  fixture.document[Symbol.for('VideoHelper.qualityOption')] = attempt;
  assert.equal(fixture.reveal(true), false);
  attempt.video = video;
  assert.equal(fixture.reveal(), false);
  assert.equal(fixture.reveal(true), true);
  quality.attrs['aria-expanded'] = 'false';
  assert.equal(fixture.reveal(true), false);
  attempt.last = '1080p';
  attempt.tried.add('1080p');
  assert.equal(fixture.reveal(true), true);
  assert.equal(clicks, 3);
});

test('takeover cancels both stages and closes the race between hit testing and activation', () => {
  const key = Symbol.for('VideoHelper.scanCancelled');
  const settings = opener('shaka-overflow-menu-button'), quality = opener('shaka-resolution-button');
  const one = page([shaka([settings])]);
  one.document[key] = true;
  assert.equal(one.reveal(), false);
  const two = page([shaka([settings, quality])]);
  quality.hidden = true;
  settings.click = () => { settings.attrs['aria-expanded'] = 'true'; quality.hidden = false; };
  assert.equal(two.reveal(), true);
  two.document[key] = true;
  assert.equal(two.reveal(), false);
  const pending = page([shaka([quality])]);
  pending.document.elementFromPoint = () => { pending.document[key] = true; return quality; };
  assert.equal(pending.reveal(), false);
  const video = node('video'), control = opener('shaka-resolution-button');
  const encrypted = page([shaka([control], video)]);
  encrypted.document.elementFromPoint = () => { video.mediaKeys = {}; return control; };
  assert.equal(encrypted.reveal(true), false);
});

test('visible, prerendered, detached, ambiguous and encrypted documents cannot open menus', () => {
  const player = shaka([opener('shaka-resolution-button')]);
  const fixture = page([player]);
  fixture.document.hidden = false;
  assert.equal(fixture.reveal(), false);
  fixture.document.hidden = true;
  fixture.document.prerendering = true;
  assert.equal(fixture.reveal(), false);
  fixture.document.prerendering = false;
  fixture.document[Symbol.for('VideoHelper.playerInitialization')] = { encrypted: true };
  assert.equal(fixture.reveal(), false);
  delete fixture.document[Symbol.for('VideoHelper.playerInitialization')];
  player.children[0].isConnected = false;
  assert.equal(fixture.reveal(), false);
  player.children[0].isConnected = true;
  player.children[0].mediaKeys = {};
  assert.equal(fixture.reveal(), false);
  assert.equal(page([shaka([opener('shaka-resolution-button')], node('video', { 'data-setup': '{"drm":true}' }))]).reveal(), false);
  assert.equal(page([shaka([opener('shaka-resolution-button')]), node('video')]).reveal(), false);
  const covered = page([shaka([opener('shaka-resolution-button')])]);
  covered.document.elementFromPoint = () => node('div', { class: 'paywall' });
  assert.equal(covered.reveal(), false);
  assert.equal(page([shaka([opener('shaka-resolution-button'), opener('shaka-resolution-button')])]).reveal(), false);
});

test('only recognized non-navigating popup controls on the video’s own player qualify', () => {
  for (const tag of ['form', 'a', 'nav']) {
    assert.equal(page([shaka([node(tag, {}, [opener('shaka-resolution-button')])])]).reveal(), false);
  }
  for (const cls of ['paywall', 'account', 'ad-slot']) {
    assert.equal(page([node('div', { class: cls }, [shaka([opener('shaka-resolution-button')])])]).reveal(), false);
  }
  for (const attrs of [{ value: '720' }, { role: 'radio' }, { form: 'form' }, { disabled: '' }, { 'aria-controls': 'unknown' },
    { 'data-file': 'other.mp4' }, { 'data-action': 'subscribe' }, { 'aria-pressed': 'false' }]) {
    assert.equal(page([shaka([opener('shaka-resolution-button', attrs)])]).reveal(), false);
  }
  const radio = opener('jw-icon-quality', { role: 'menuitemradio' });
  const jw = node('div', { class: 'jwplayer' }, [node('video'), node('div', { class: 'jw-settings-topbar' }, [radio])]);
  assert.equal(page([jw]).reveal(true), false);
  assert.equal(page([shaka([opener('settings')]), opener('shaka-resolution-button')]).reveal(), false);
  const button = opener('vjs-quality-menu-button');
  const fixture = page([node('div', { class: 'video-js' }, [node('video'), node('div', { class: 'vjs-control-bar' }, [button])])]);
  button.click = () => { button.attrs['aria-expanded'] = 'true'; };
  assert.equal(fixture.reveal(), true);
});
