import test from 'node:test';
import assert from 'node:assert/strict';
import { linkProbeQuality, noExtractor } from '../extension/bg/link-scan.js';

test('unsupported or missing formats can be checked in the browser while access and transport errors remain specific', () => {
  for (const error of ["This URL isn't supported.", 'This link isn’t supported.', 'Unsupported URL: https://video.example/watch/404',
    'No video formats found', 'Unable to extract player configuration']) {
    assert.equal(noExtractor(new Error(error)), true, error);
  }
  for (const error of ['No formats found (DRM protected)', 'Private video', 'HTTP Error 429', 'Network error',
    'Unable to extract video (login required)', 'The local helper is not installed.', 'HTTP 403: Unsupported URL']) {
    assert.equal(noExtractor(new Error(error)), false, error);
  }
});

test('empty, blob and HTML formats need a new source, unlabelled HTML video can retain its helper result', () => {
  const probe = (...formats) => linkProbeQuality({ extractor: 'HTML5MediaEmbed', formats });
  assert.equal(probe(), 'empty');
  assert.equal(probe({ protocol: 'blob' }, { ext: 'html' }), 'empty');
  assert.equal(probe({ ext: 'mp4' }, { ext: 'mp4', height: null }), 'partial');
  assert.equal(probe({ height: 480 }, { height: 1080 }), 'ready');
  assert.equal(probe({ vcodec: 'none', acodec: 'aac' }), 'ready');
  assert.equal(probe({ has_drm: true }), 'ready');
  assert.equal(linkProbeQuality({ is_live: true }), 'ready');
  assert.equal(linkProbeQuality({ has_drm: true }), 'ready');
});
