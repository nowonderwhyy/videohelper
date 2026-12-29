import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const load = name => readFileSync(new URL('../extension/bg/' + name + '.js', import.meta.url), 'utf8');
let inline, api, touched = false;
const script = load('inline-player');
const context = {
  URL, touch() { touched = true; },
  [Symbol.for('VideoHelper.mediaScan')]: {
    setInlineParser(fn) { inline = fn; }, setParser(fn) { api = fn; },
  },
};
runInNewContext(script, context);
runInNewContext(load('api-sources'), context);
const read = text => JSON.parse(JSON.stringify(inline(text).flatMap(value => api(value, 'https://example.org/watch/'))));
const files = text => read(text).map(p => p.sources.map(s => s.url.split('/').at(-1)));

test('the classic parser only registers with an existing observer', () => {
  const empty = {};
  runInNewContext(script, empty);
  assert.equal(Reflect.ownKeys(empty).length, 0);
  assert.equal(typeof inline, 'function');
});

test('JW Player literals preserve labels, escapes and signed URLs through the API filter', () => {
  const [player] = read([
    "jwplayer('main').setup({ title:'It\\'s } // fine', autoplay:false, /*renditions*/ sources:[",
    "{ file:'small.mp4?sig=a%2Bb\\u0026id=1', label:'480p' }, // SD",
    '{ file:"https:\\/\\/video.example\\x2Fbig.mp4", label:"720p", default:true, },',
    '], volume:0.7, image:null, });',
  ].join('\n'));
  assert.equal(player.title, "It's } // fine");
  assert.deepEqual(player.sources.map(s => [s.url, s.labels]), [
    ['https://example.org/watch/small.mp4?sig=a%2Bb&id=1', ['480p']],
    ['https://video.example/big.mp4', ['720p']],
  ]);
});

test('named options, quality maps and player constructors keep each source list separate', () => {
  const text = [
    "const playerConfig = {quality:[{url:'a.mp4',html:'HD 720p'},{url:'b.mp4',name:'480p'}]};",
    "window.__VIDEO_DATA__ = {sources:{720:'c.mp4', '1080p':'d.mp4'}};",
    "let videoSources = [{src:'e.webm',height:360},{src:'f.webm',height:720}];",
    "const qualityMap = {hd:'g.mp4',sd:'h.mp4'};",
    "videojs('id', {sources:[{src:'i.webm'}]});",
    "const art = new Artplayer({quality:[{url:'j.mp4',html:'720P'}]});",
    "new DPlayer({video:{quality:[{name:'1080p',url:'k.mp4'}]}})",
  ].join('\n');
  assert.deepEqual(files(text), [['a.mp4', 'b.mp4'], ['c.mp4', 'd.mp4'], ['e.webm', 'f.webm'],
    ['g.mp4', 'h.mp4'], ['i.webm'], ['j.mp4'], ['k.mp4']]);
  assert.deepEqual(read(text)[0].sources.map(s => s.labels), [['720p'], ['480p']]);
});

test('decoy calls, unrelated declarations and advertising cannot supply files', () => {
  const text = [
    "/* jwplayer('id').setup({file:'comment.mp4'}); */",
    "// const playerConfig = {file:'comment.mp4'};",
    'const quote = "; jwplayer().setup({ file: \'text.mp4\' });";',
    "const analytics = {sources:['analytics.mp4']}; tracker.playerConfig={file:'tracker.mp4'};",
    "jwplayer('ad-player').setup({file:'promo.mp4'});",
    "jwplayer('player-ad-2').setup({file:'promo.mp4'});",
    "jwplayer('ad_1').setup({file:'promo.mp4'});",
    "var adPlayer = new DPlayer({video:{url:'promo.mp4'}});",
    "playerConfig = { user:{file:'other.mp4'}, token:'private', advertising:{sources:['commercial.mp4']}, file:'main.mp4' };",
    "jwplayer().setup({file:'locked.mp4', drm:{}});",
  ].join('\n');
  assert.deepEqual(files(text), [['main.mp4']]);
  assert.doesNotMatch(JSON.stringify(inline(text)), /private|other\.mp4|commercial\.mp4/);
  assert.equal(inline("const playerConfig={tracking:{sources:['abc.mp4']},token:'private'};").length, 0);
});

test('an unsupported expression anywhere invalidates its whole object without running code', () => {
  for (const code of [
    'f:touch()', 'ads:{onload:touch()}', 'callback:function(){touch()}', '...fallback', 'value',
    "get token(){touch()}", "['file']:'other.mp4'", "src:'pre'+suffix", 'x:undefined',
    'x:\x60template\x60', 'x:/a/', 'x:1e999', "x:'bad\\xQ2'", "x:'bad\\u000Z'", 'x:[,,]',
    "'__proto__':{file:'bad.mp4'}", "constructor:{prototype:{}}", "x:1,x:2",
    "callback:()=>{jwplayer().setup({file:'nested.mp4'});}",
  ]) assert.equal(inline("const videoConfig={file:'bad.mp4'," + code + '};').length, 0, code);
  assert.equal(inline("const videoConfig = {file:'bad.mp4'} || fallback;").length, 0);
  assert.equal(inline("const playerConfig = new {file:'bad.mp4'};").length, 0);
  assert.equal(inline("jwplayer(touch()).setup({file:'bad.mp4'});").length, 0);
  assert.equal(touched, false);
});

test('strict limits bound untrusted scripts and parser recovery starts at a new statement', () => {
  const call = "jwplayer().setup({file:'clip.mp4'});";
  assert.equal(inline(call.repeat(20)).length, 8);
  assert.equal(inline(' '.repeat(65536) + call).length, 0);
  assert.equal(inline("videoData={file:'x.mp4', extra:" + '['.repeat(50) + '1' + ']'.repeat(50) + '};').length, 0);
  assert.equal(inline("videoData={file:'x.mp4', extra:[" + '0,'.repeat(4000) + ']};').length, 0);
  assert.deepEqual(files("playerConfig={file:'bad.mp4',f:alert()};" + call), [['clip.mp4']]);
  assert.equal(inline('/* ' + call).length, 0);
  assert.equal(inline(null).length, 0);
  assert.deepEqual(files("window.jwplayer('id').setup({file:'clip.mp4',},);"), [['clip.mp4']]);
});
