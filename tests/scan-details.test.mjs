import test from 'node:test';
import assert from 'node:assert/strict';
import { noteScanError, qualityHint, scanDetails, scanReport } from '../extension/bg/scan-details.js';

test('the shareable scan report explains failures without copying error messages or page data', () => {
  for (const [code, expected] of [
    ['HTTP Error 429', /rate-limited/], ['HTTP 403', /denied access/],
    ['Player took too long', /time limit/], ['Cannot access the page', /site access|extension access/],
    ['Link check cancelled.', /cancelled/], ['DRM', /Protected media/],
  ]) {
    const stats = scanDetails('link');
    stats.labels = new Set(['720p', 'HD', 'personal detail', 'https://player.example/watch?id=sample']);
    noteScanError(stats, new Error(code + ' GET https://player.example/watch?id=sample Cookie: secret'));
    const copy = JSON.stringify(scanReport(stats, []));
    assert.match(copy, expected);
    assert.match(copy, /720p, HD/);
    assert.doesNotMatch(copy, /Cookie|secret|sample|example|personal detail|https?:/i);
  }
});

test('unresolved menu guidance follows the available controls and reports actual attempts separately', () => {
  const stats = scanDetails('page');
  stats.labels = new Set(['480p', '720p']);
  assert.match(qualityHint(stats), /Deep scan/);
  Object.assign(stats, { browser: true, players: 1 });
  assert.match(qualityHint(stats), /muted playback/);
  stats.active = true;
  assert.match(qualityHint(stats), /Try quality options/);
  stats.qualityEnabled = true;
  assert.match(qualityHint(stats), /safe|eligible/i);
  Object.assign(stats, { attempts: 2, matched: 1, unmatched: true });
  const lines = scanReport(stats, []).lines.join(' ');
  assert.match(lines, /tried 2 quality options/);
  assert.match(lines, /1 file/);
  assert.match(lines, /stopped/i);
  assert.doesNotMatch(lines, /No player action|Try quality options/);
});

test('diagnostics distinguish disabled playback, blocked activation, and deferred metadata', () => {
  const stats = { ...scanDetails('deep'), browser: true, players: 1, early: true };
  const lines = () => scanReport(stats, []).lines.join(' ');
  assert.match(lines(), /Enable muted playback/);
  Object.assign(stats, { active: true, play: true, waiting: true });
  assert.match(lines(), /waiting for video metadata/);
  stats.blocked = true;
  assert.match(lines(), /refused an action/);
  assert.doesNotMatch(lines(), /waiting for video metadata/);
});
