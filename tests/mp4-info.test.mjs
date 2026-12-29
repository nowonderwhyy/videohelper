import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';

const script = readFileSync(new URL('../extension/bg/mp4-info.js', import.meta.url), 'utf8');
const context = createContext({});
runInContext(script, context);
const mp4Info = runInContext("globalThis[Symbol.for('VideoHelper.mp4Info')]", context);
const parse = bytes => JSON.parse(JSON.stringify(mp4Info(bytes)));

function word(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}
const concat = (...parts) => Buffer.concat(parts.map(p => typeof p === 'string' ? Buffer.from(p) : p));
const box = (type, ...parts) => {
  const data = concat(...parts);
  return concat(word(data.length + 8), type, data);
};
const ftyp = box('ftyp', 'isom', word(512), 'iso2avc1mp41');
const movie = (...tracks) => concat(ftyp, box('moov', ...tracks));

function track({ type = 'vide', codec = type === 'vide' ? 'avc1' : 'mp4a', height = 720,
  display = height, version = 0, extra = [], count = 1, other = [] } = {}) {
  const video = type === 'vide';
  const header = Buffer.alloc(version === 1 ? 96 : 84);
  header[0] = version;
  header[3] = 3;
  header.writeUInt32BE(video ? 1 : 2, version === 1 ? 20 : 12);
  if (video) {
    header.writeUInt32BE(1280 * 65536, header.length - 8);
    header.writeUInt32BE(display * 65536, header.length - 4);
  }
  const handler = box('hdlr', Buffer.alloc(8), type, Buffer.alloc(13));
  const entry = Buffer.alloc(video ? 78 : 28);
  entry.writeUInt16BE(1, 6);
  if (video) {
    entry.writeUInt16BE(1280, 24);
    entry.writeUInt16BE(height, 26);
  }
  const desc = box('stsd', word(0), word(count), box(codec, entry, ...extra));
  const table = box('stbl', desc, ...other);
  return box('trak', box('tkhd', header), box('mdia', handler, box('minf', table)));
}

test('reads one video height in an offset view and ignores partial mdat payloads', () => {
  const data = concat('prefix', movie(track({ type: 'soun' }), track({ version: 1, codec: 'hvc1' })),
    box('free', 'encv'), word(1), 'mdat', word(1), word(42), 'pssh');
  assert.deepEqual(parse(data.subarray(6)), { height: 720 });
  assert.deepEqual(parse(movie(track({ codec: 'av01', height: 480 }))), { height: 480 });
  assert.deepEqual(parse(movie(track({ other: [box('sgpd', word(1), 'roll')] }))), { height: 720 });
});

test('rejects audio only, missing or contradictory video metadata and ambiguous heights', () => {
  for (const sample of [movie(), movie(track({ type: 'soun' })), movie(track({ codec: 'fake' })),
    movie(track(), track({ height: 1080 })), movie(track({ count: 2 })), movie(track({ display: 1080 })),
    movie(track({ height: 0 })), movie(track({ height: 9999 })), movie(track({ version: 2 })),
    movie(box('trak', box('tkhd', Buffer.alloc(84)))), box('moov', track()),
    concat(box('ftyp', 'junk', word(0)), box('moov', track())), concat(ftyp, ftyp, box('moov', track())),
    concat(movie(track()), box('moov', track())), concat(ftyp, box('mdat', box('moov', track())))]) {
    assert.equal(parse(sample), null);
  }
});

test('rejects fragmented media and reports protection even on the audio track', () => {
  for (const sample of [movie(track(), box('mvex')), concat(movie(track()), box('moof')),
    concat(box('ftyp', 'isom', word(0), 'dash'), box('moov', track()))]) assert.equal(parse(sample), null);
  for (const sample of [movie(track({ codec: 'encv' })), movie(track(), track({ type: 'soun', codec: 'enca' })),
    movie(track({ extra: [box('sinf', box('schi', box('tenc')))] })), movie(track(), box('pssh')),
    movie(track({ other: [box('senc')] })), movie(track({ other: [box('sgpd', word(0), 'seig')] })),
    movie(track({ codec: 'encv' }), box('mvex'))]) assert.deepEqual(parse(sample), { protected: true });
});

test('a protection-compatible brand alone does not mark a file as encrypted', () => {
  for (const brand of ['M4V ', 'M4P ', 'piff', 'isc2']) {
    for (const type of [box('ftyp', brand, word(0)), box('ftyp', 'isom', word(0), brand)]) {
      assert.equal(mp4Info(concat(type, box('moov', track()))), null);
      assert.deepEqual(parse(concat(type, box('moov', track({ codec: 'encv' })))), { protected: true });
    }
  }
});

test('every partial movie and malformed nested box fails closed without throwing', () => {
  const sample = movie(track({ extra: [box('avcC', Buffer.alloc(12))] }));
  for (let n = 0; n < sample.length; n++) assert.equal(mp4Info(sample.subarray(0, n)), null);
  for (const tag of ['ftyp', 'moov', 'trak', 'mdia', 'minf', 'stbl', 'stsd', 'avc1', 'avcC']) {
    for (const size of [0, 1, 7, 0xffffffff]) {
      const copy = Buffer.from(sample);
      copy.writeUInt32BE(size, copy.lastIndexOf(tag) - 4);
      assert.equal(mp4Info(copy), null, tag + ' size ' + size);
    }
  }
  const large = concat(sample, word(40000), 'mdat', Buffer.alloc(32768));
  assert.deepEqual(parse(large.subarray(0, 32768)), { height: 720 });
  for (const invalid of [large, null, undefined, {}, sample.buffer, new Uint16Array(64)]) assert.equal(mp4Info(invalid), null);
});
