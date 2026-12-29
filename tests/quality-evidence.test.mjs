import test from 'node:test';
import assert from 'node:assert/strict';
import { recordSelection, collectSelections } from '../extension/bg/quality-evidence.js';

const url = 'https://media.example/file.mp4?sig=a%2Bb';
const file = (address = url, labels = ['720p']) => ({ url: address, type: 'video/mp4', labels });
const group = (...sources) => ({ metadata: true, api: true, sources });
const player = () => ({ playerId: 'movie', current: '', sources: [] });
const response = group(file());
const earlier = group(file('https://media.example/previous.mp4', ['480p']));

function match(before, after, overrides = {}) {
  const visit = {}, stats = {};
  const frame = { documentId: 'watch', result: { frameUrl: 'https://player.example/watch', players: [player()] }, responses: before };
  const action = { label: '720p', playerId: 'movie', available: ['480p', '720p'] };
  assert.equal(recordSelection(visit, frame, frame.result.players[0], action, stats), true);
  collectSelections(visit, [{ ...frame, responses: after, ...overrides }], stats);
  return [...visit.selection.files.values()];
}

test('only a newly returned source with its own matching height can identify an API-only selection', () => {
  assert.deepEqual(match([earlier], [earlier, response]), [file()]);
  assert.deepEqual(match([], [group(file(url, []))]), []);
  assert.deepEqual(match([], [group(file(url, ['480p']))]), []);
  assert.deepEqual(match([], [group(file('https://media.example/chunk-001.mp4'))]), []);
  assert.deepEqual(match([], [group(file('https://ads.example/preroll.mp4'))]), []);
});

test('ambiguous responses, old sources and unrelated documents never advance the quality check', () => {
  const other = file('https://media.example/another.mp4');
  assert.deepEqual(match([], [response, group(other)]), []);
  assert.deepEqual(match([], [group(file(), other)]), []);
  assert.deepEqual(match([response], [response, response]), []);
  assert.deepEqual(match([earlier], [group(other), response]), []);
  assert.deepEqual(match(undefined, [response]), []);
  assert.deepEqual(match([], undefined), []);
  assert.deepEqual(match([], [response], { documentId: 'other' }), []);
  for (const players of [[player(), player()], [{ ...player(), protected: true }], [{ ...player(), blob: 'blob:opaque' }]]) {
    assert.deepEqual(match([], [response], { result: { frameUrl: 'https://player.example/watch', players } }), []);
  }
});
