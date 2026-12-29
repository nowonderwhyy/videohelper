import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeDeepPlan, planScan, playerDocuments, readScanFrames } from '../extension/bg/page-scan.js';
import { pageUrl } from '../extension/bg/media-types.js';

const gallery = 'https://gallery.example/app?session=abc';
function frame(frameId, frameUrl, urls, file) {
  const players = file ? [{ sources: [{ url: file, type: 'video/mp4' }] }] : [];
  return { frameId, result: { frameUrl, links: urls.map(url => ({ url })), players } };
}

test('response inspection and activation only follow real mounted player ancestors', () => {
  const main = frame(0, gallery, []);
  const child = frame(4, 'https://player.example/embed/1', []);
  const nested = frame(8, 'https://player.example/embed/2', []);
  const side = frame(7, 'https://side.example/box', []);
  const decoy = frame(9, 'https://ad.example/embed/1', []);
  for (const row of [main, child, nested, side, decoy]) row.documentId = 'doc' + row.frameId;
  const link = target => ({ url: target.result.frameUrl, embed: true, mounted: true });
  main.result.links = [link(child), { ...link(side), mounted: false }, link(decoy)];
  child.parentFrameId = side.parentFrameId = 0;
  child.result.links = [link(nested)];
  nested.parentFrameId = child.frameId;
  decoy.parentFrameId = side.frameId;
  side.result.links = [link(decoy)];
  const usable = playerDocuments([nested, side, child, main, decoy]);
  assert.deepEqual([...usable].sort(), ['doc0', 'doc4', 'doc8']);
  child.redirectedFrom = child.result.frameUrl;
  child.result.frameUrl = 'https://embed.example/player/1';
  child.crossOriginRedirect = true;
  assert.deepEqual([...playerDocuments([main, child, nested])], ['doc0', 'doc4', 'doc8']);
  assert.deepEqual([...playerDocuments([main, child, nested], { actions: true })], ['doc0']);
  child.result.players = [{ sources: [{ url: 'https://cdn.example/movie.mp4', type: '' }] }];
  assert.ok(!planScan([main, child], new Map(), gallery).links.some(l => l.url === child.redirectedFrom));
});

test('only a sole anonymous, empty player can use an attached source list with no shared URL', () => {
  const f = { ...frame(0, gallery, []), documentId: 'doc' };
  const attached = [{ url: 'https://cdn.example/movie.mp4', type: '', bound: true }];
  const check = (players, list) => {
    f.result.players = players;
    return planScan([f], new Map([['doc', [list]]]), gallery).groups.length;
  };
  assert.equal(check([{}], attached), 1);
  assert.equal(check([{}, {}], attached), 0);
  assert.equal(check([{ metadata: true }], attached), 0);
  assert.equal(check([{ playerId: 'some-player' }], attached), 0);
  assert.equal(check([{}], [{ ...attached[0], bound: false }]), 0);
});

test('a physically matched menu adds missing heights without combining neighboring players', () => {
  const make = (id, name) => ({ playerId: id, sources: [{ url: 'https://cdn.example/' + name + '.mp4', type: '' }] });
  const main = frame(0, gallery, []);
  main.result.players = [make('left', '480p'), make('right', 'other'),
    { ...make('left', '720p'), menu: true, metadata: true },
    { ...make('left', 'other'), menu: true, metadata: true }];
  const { groups } = planScan([main], new Map(), gallery);
  assert.deepEqual(groups.map(g => g.direct.map(s => s.url.split('/').at(-1))), [['480p.mp4', '720p.mp4'], ['other.mp4']]);
});

test('action, account and ad links cannot become watch visits even when supplied as structured data', () => {
  const paths = ['/watch/42/delete', '/watch?v=3&action=unsubscribe', '/login?next=video', '/#/video/12/edit',
    '/video/12/%64elete', '/video/12?method=DELETE', '/watch/42?redirect=https://example.com',
    'https://ads.example/embed/12', '/accounts/sign-in', '/watch/35?sig=a%2Bb', '/watch/playlist-8',
    '/#/video/how-to-delete-a-row', '/watch/12?action=play'];
  const urls = paths.map(p => new URL(p, gallery).href);
  const f = frame(0, gallery, urls);
  assert.deepEqual(planScan([f], new Map(), gallery).links.map(l => l.url), urls.slice(-4));
});

test('a typed API list can identify the exact cross-origin extensionless native src before playback', () => {
  const current = 'https://cdn.example/stream?q=480';
  const high = 'https://cdn.example/stream?q=1080';
  const main = { frameId: 0, documentId: 'doc', result: { frameUrl: gallery,
    players: [{ sources: [{ url: current, type: '' }] }] } };
  const lists = new Map([['doc', [
    [{ url: current + '&other=1', type: 'video/mp4' }],
    [{ url: current, type: 'video/mp4' }, { url: high, type: 'video/mp4' }, { url: 'https://account.local/admin', type: 'video/mp4' }],
  ]]]);
  assert.equal(planScan([main], new Map(), gallery).groups.length, 0);
  const plan = planScan([main], lists, gallery);
  assert.deepEqual(plan.groups.map(g => g.direct.map(s => s.url)), [[current, high]]);
});

test('an unidentified frame on a new per-visit host cannot duplicate a video in a different document', () => {
  const owner = [frame(0, gallery, []), frame(2, 'https://first.example/demo', [], 'https://first.example/flower.mp4')];
  const copy = [frame(0, gallery, []), frame(9, 'https://second.example/demo', [], 'https://second.example/flower.mp4')];
  const plan = planScan(owner, new Map(), gallery);
  const other = planScan(copy, new Map(), gallery);
  mergeDeepPlan(plan, { ...other, unidentifiedFrames: true }, owner);
  assert.deepEqual(plan.groups.map(g => g.frameId), [2]);
  mergeDeepPlan(plan, other, owner);
  assert.deepEqual(plan.groups.map(g => g.frameId), [2, -11]);
});

test('a rendered copy can supply stronger sources while retaining original frame IDs and links', () => {
  const url = 'https://player.example/embed/1';
  const file = 'https://media.example/480p.mp4';
  const owner = [frame(0, gallery, [gallery + '&watch=2']), frame(2, url, [], file)];
  const copy = [frame(0, gallery, [gallery + '&watch=3']), frame(27, url, [], file)];
  const second = 'https://media.example/file.mp4?token=abc%2B';
  copy[1].result.players[0].sources.push({ url: second, type: '', labels: ['1080p'] });
  const plan = planScan(owner, new Map(), gallery);
  mergeDeepPlan(plan, planScan(copy, new Map(), gallery), owner);
  assert.deepEqual(plan.links.map(l => l.url), [gallery + '&watch=2']);
  assert.equal(plan.groups.length, 1);
  assert.equal(plan.groups[0].frameId, 2);
  assert.equal(plan.groups[0].deep, true);
  assert.deepEqual(plan.groups[0].direct.map(s => s.url), [file, second]);
  copy[1].result.players[0].protected = true;
  mergeDeepPlan(plan, planScan(copy, new Map(), gallery), owner);
  assert.equal(plan.groups[0].player.protected, true);
});

test('hash routes stay distinct while self-links, ordinary anchors and resolved links are omitted', () => {
  const current = gallery + '#/watch/123';
  const next = gallery + '#/watch/456';
  const other = gallery + '#!/video/789?key=a%2Bb';
  const known = gallery + '#/watch/111';
  const regular = 'https://films.example/watch/7';
  const { links } = planScan([frame(0, current, [
    current, next, next, other, known, gallery + '#chapter', regular + '#details', regular + '#more',
  ])], new Map(), current, new Set([known]));
  assert.deepEqual(links.map(l => l.url), [next, other, regular]);
  assert.ok(links.every(l => l.frameUrl === gallery));
  assert.match(links[0].title, /456/);
  assert.doesNotMatch(links[1].title, /key=/);
});

test('only the resolved iframe route is removed and media URLs stay fragment-free', () => {
  const page = 'https://player.example/widget?id=24';
  const resolved = page + '#/watch/1';
  const pending = page + '#/watch/2';
  const file = 'https://video.example/movie.mp4?sig=a%2Bb';
  const { groups, links } = planScan([
    frame(0, gallery, [resolved, pending]),
    frame(1, resolved, [resolved, page + '#!/video/3'], file + '#/watch/9'),
  ], new Map(), gallery);
  assert.deepEqual(links.map(l => [l.url, l.frameUrl]), [[pending, gallery], [page + '#!/video/3', page]]);
  assert.equal(groups[0].frameUrl, page);
  assert.equal(groups[0].anchor.url, file);
  assert.equal(pageUrl(file + '#!/video/123', page), file);
});

test('link route support does not weaken URL restrictions', () => {
  const { links } = planScan([frame(0, gallery, [
    'https://localhost/#/watch/123', 'https://user:pass@player.example/#/watch/456',
    'https://doubleclick.net/#/watch/789', 'http://insecure.example/#/watch/123',
  ])], new Map(), gallery);
  assert.deepEqual(links, []);
});

test('nested blank and srcdoc frames inherit only the nearest web origin, never another frame', async () => {
  const docs = [gallery, 'https://player.example/embed?id=secret', 'about:blank', 'about:srcdoc', 'about:blank']
    .map((url, frameId) => ({ frameId, parentFrameId: frameId - 1, url }));
  docs.push({ frameId: 5, parentFrameId: 5, url: 'about:blank' });
  const watch = 'https://player.example/watch/14';
  globalThis.chrome = {
    webNavigation: { getAllFrames: async () => docs },
    scripting: { executeScript: async ({ target }) => {
      const [id] = target.frameIds;
      return [frame(id, docs[id].url, id === 4 ? [watch] : [])];
    } },
  };
  const frames = await readScanFrames(10, []);
  assert.deepEqual(frames.slice(2, 5).map(f => f.result.frameUrl), Array(3).fill('https://player.example/'));
  assert.equal(frames[5].result.frameUrl, 'about:blank');
  const { links } = planScan(frames, new Map(), gallery);
  assert.deepEqual(links.map(l => [l.url, l.frameUrl]), [[watch, 'https://player.example/']]);
});
