import assert from 'node:assert/strict';
import test from 'node:test';
import {
  dashVariants, hlsVariants, isHlsMaster, parseDash, parseHlsMaster, parseHlsMedia, pickVariant, probeVariants,
} from '../extension/bg/manifests.js';

// A fallback to "best" could silently download a different quality under the chosen label.
function checkHeights(variants) {
  for (const { height, format } of variants) {
    for (const step of format.split('/')) {
      assert.ok(step.includes(`[height=${height}]`), `unconstrained fallback: ${step}`);
    }
  }
}

const base = 'https://cdn.example/video/master.m3u8?token=master';

test('HLS master detection ignores tags embedded in segment titles', () => {
  const media = '#EXTM3U\n#EXTINF:5,Guide to #EXT-X-STREAM-INF:\nfirst.ts\n#EXT-X-ENDLIST';
  assert.equal(isHlsMaster(media), false);
  assert.equal(parseHlsMedia(media).duration, 5);
  assert.equal(isHlsMaster('#EXTM3U\r\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\r\nindex.m3u8'), true);
});

test('HLS offers higher qualities and alternate audio before playback switches', () => {
  const master = parseHlsMaster(`#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="en",NAME="English",URI="../en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1300000,RESOLUTION=854x480
low.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5400000,AVERAGE-BANDWIDTH=5000000,RESOLUTION=1920x1080,AUDIO="aud",CODECS="avc1.640029,mp4a.40.2",FRAME-RATE=30
stream.m3u8?q=full
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,AUDIO="aud",CODECS="avc1.640029,mp4a.40.2",FRAME-RATE=59.940
stream.m3u8?q=fast
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,AUDIO="aud",CODECS="avc1.640029,mp4a.40.2",FRAME-RATE=59.940
mirror.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="mp4a.40.2"
audio.m3u8`, base);
  const choices = hlsVariants(master, 16);
  assert.deepEqual(choices.map(v => v.label), ['1080p60', '1080p', '480p']);
  assert.equal(choices[0].url, 'https://cdn.example/video/stream.m3u8?q=fast');
  assert.equal(choices[0].separate_audio, true);
  assert.equal(choices[1].size, 10_000_000);
  assert.match(choices[0].format, /\[fps>=59\.5\]/);
  assert.notEqual(choices[0].format, choices[1].format);
  assert.equal(pickVariant(choices, 1080), 0);
  assert.equal(pickVariant(choices, 720), 2);
  checkHeights(choices);
});

test('a missing HLS URI cannot consume the next variant or hide a session key', () => {
  const master = parseHlsMaster(`#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=854x480
#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://example"
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920X1080
# comment
hd.m3u8`, base);
  assert.equal(master.drm, true);
  assert.deepEqual(master.variants.map(v => v.height), [1080]);
  assert.equal(parseHlsMedia('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key"').drm, false);
  assert.equal(parseHlsMedia('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://example"').drm, true);
});

test('HLS ignores non-web URLs, keeps signed URLs, and never guesses missing resolution', () => {
  const master = parseHlsMaster(`#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=1500000
data:text/plain,unused
#EXT-X-STREAM-INF:BANDWIDTH=1600000
file:///invalid.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1700000
https://user@media.example/private.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2300000
//media.example/1080p.m3u8?sig=one%2Btwo&index=4`, base);
  const choices = hlsVariants(master);
  assert.equal(choices.length, 1);
  assert.equal(choices[0].url, 'https://media.example/1080p.m3u8?sig=one%2Btwo&index=4');
  assert.equal(choices[0].label, '2300 kbps');
});

test('DASH accepts namespace prefixes, inherited attributes, and different codecs at equal rates', () => {
  const dash = parseDash(`<d:MPD xmlns:d="urn:mpeg:dash:schema:mpd:2011" mediaPresentationDuration="PT1M4S">
    <d:Period>
      <d:AdaptationSet mimeType="audio/mp4" lang="en"><d:Representation id="en" bandwidth="128000"/></d:AdaptationSet>
      <d:AdaptationSet mimeType="video/mp4" codecs="avc1.64002a" frameRate="60000/1001">
        <d:Representation id="low" height="480" bandwidth="1200000"/>
        <d:Representation id="full" height="1080" bandwidth="5500000"/>
        <d:Representation id="other" height="1080" bandwidth="5500000" codecs="hev1.1.6"/>
      </d:AdaptationSet>
    </d:Period>
  </d:MPD>`);
  const choices = dashVariants(dash);
  assert.equal(dash.duration, 64);
  assert.equal(dash.drm, false);
  assert.equal(dash.audio[0].language, 'en');
  assert.deepEqual(choices.map(v => v.height), [1080, 1080, 480]);
  assert.equal(choices[0].label, '1080p60');
  assert.equal(choices[0].bandwidth, 5_628_000);
  assert.notEqual(choices[0].format, choices[1].format);
  checkHeights(choices);
});

test('DASH recognizes protection in prefixed manifests and does not treat comments as media', () => {
  for (const scheme of ['urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed', 'urn:mpeg:dash:mp4protection:2011']) {
    const dash = parseDash(`<MPD xmlns:d="urn:mpeg:dash:schema:mpd:2011" type="dynamic"><Period>
      <AdaptationSet contentType="video">
        <d:ContentProtection schemeIdUri="${scheme}" value="cenc"/>
        <!-- <Representation height="2160" bandwidth="9000000"/> -->
        <Representation height="480" bandwidth="1000000"/>
      </AdaptationSet>
    </Period></MPD>`);
    assert.equal(dash.drm, true);
    assert.equal(dash.live, true);
    assert.deepEqual(dash.video.map(v => v.height), [480]);
  }
});

test('site analysis includes unknown-codec video and excludes audio-only and protected variants', () => {
  const choices = probeVariants({ formats: [
    { height: 480, vcodec: 'avc1', acodec: 'mp4a' },
    { height: 1080, width: 1920, vcodec: null, acodec: 'mp4a' },
    { height: 2160, vcodec: 'av01', has_drm: true },
    { vcodec: 'none', acodec: 'mp4a' },
  ] });
  assert.deepEqual(choices.map(v => v.label), ['1080p', '480p']);
  checkHeights(choices);
});

test('HTML5 probe results can omit both codecs and still list declared heights', () => {
  const choices = probeVariants({ formats: [
    { height: null, vcodec: null, acodec: null },
    { height: 480, vcodec: null, acodec: null },
    { height: 1080, vcodec: null, acodec: null },
  ] });
  assert.deepEqual(choices.map(v => v.label), ['1080p', '480p']);
  assert.equal(pickVariant(choices, null), 0);
  assert.equal(pickVariant(choices, 480), 1);
  checkHeights(choices);
});

test('probe selectors distinguish advertised 60 and 120 fps variants', () => {
  const choices = probeVariants({ formats: [29.97, 30.001, 59.94, 120].map(fps => ({ height: 1080, fps })) });
  assert.deepEqual(choices.map(v => v.label), ['1080p120', '1080p60', '1080p']);
  assert.equal(new Set(choices.map(v => v.format)).size, 3);
  checkHeights(choices);
});

test('a video of unknown height with separate audio is not converted to audio-only', () => {
  const audio = { vcodec: 'none', acodec: 'mp4a', ext: 'm4a' };
  const video = { vcodec: 'avc1', acodec: 'none' };
  assert.equal(probeVariants({ formats: [audio] })[0].audio_only, true);
  assert.equal(probeVariants({ formats: [video, audio] })[0].audio_only, false);
});

test('untrusted metadata cannot inject yt-dlp format expressions', () => {
  const choices = probeVariants({ formats: [
    { height: '1080]/all/b[height=720', vcodec: 'avc1' },
    { height: '480', fps: '60]/all', vcodec: 'avc1', format_id: 'a]/all' },
  ] });
  assert.deepEqual(choices.map(v => v.height), [480]);
  assert.doesNotMatch(choices[0].format, /all/);
  const dash = parseDash(`<MPD><Period><AdaptationSet mimeType="video/mp4">
    <Representation height="1080" id="a]/all" codecs="avc1]/all" bandwidth="5000000"/>
  </AdaptationSet></Period></MPD>`);
  assert.doesNotMatch(dashVariants(dash)[0].format, /all/);
});
