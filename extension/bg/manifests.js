// HLS (.m3u8) and DASH (.mpd) parsing: turns a manifest into a list of quality variants.
// Runs in the service worker, so no DOMParser: plain text / regex parsing.

const DRM_KEYFORMATS = /widevine|playready|fairplay|com\.apple\.streamingkeydelivery|urn:uuid:(edef8ba9|9a04f079|94ce86fb)/i;

function parseAttributes(str) {
  const attrs = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/gi;
  let m;
  while ((m = re.exec(str))) {
    let v = m[2];
    if (v.startsWith('"')) v = v.slice(1, -1);
    attrs[m[1].toUpperCase()] = v;
  }
  return attrs;
}

function resolveUrl(base, rel) {
  try {
    return new URL(rel, base).toString();
  } catch {
    return rel;
  }
}

export function isHlsMaster(text) {
  return /#EXT-X-STREAM-INF/i.test(text);
}

// Parse a media (non-master) playlist: duration, live flag, DRM.
export function parseHlsMedia(text) {
  let duration = 0;
  let segments = 0;
  for (const m of text.matchAll(/#EXTINF:\s*([\d.]+)/gi)) {
    duration += parseFloat(m[1]) || 0;
    segments++;
  }
  const ended = /#EXT-X-ENDLIST/i.test(text) || /#EXT-X-PLAYLIST-TYPE:\s*VOD/i.test(text);
  let drm = false;
  let encrypted = false;
  for (const m of text.matchAll(/#EXT-X-(?:SESSION-)?KEY:(.*)/gi)) {
    const a = parseAttributes(m[1]);
    if (a.METHOD && a.METHOD !== 'NONE') encrypted = true;
    if ((a.METHOD || '').startsWith('SAMPLE-AES') || DRM_KEYFORMATS.test(a.KEYFORMAT || '') || DRM_KEYFORMATS.test(a.URI || '')) {
      if (!/identity/i.test(a.KEYFORMAT || 'identity') || (a.METHOD || '').startsWith('SAMPLE-AES')) drm = true;
    }
  }
  return { duration, segments, live: !ended, drm, encrypted };
}

export function parseHlsMaster(text, baseUrl) {
  const lines = text.split(/\r?\n/);
  const variants = [];
  const audio = [];
  const subtitles = [];
  let drm = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const a = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
      let uri = '';
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j].trim();
        if (!l) continue;
        if (l.startsWith('#')) continue;
        uri = l;
        i = j;
        break;
      }
      if (!uri) continue;
      const [w, h] = (a.RESOLUTION || '').split('x').map((x) => parseInt(x, 10));
      const bandwidth = parseInt(a['AVERAGE-BANDWIDTH'] || a.BANDWIDTH || '0', 10) || 0;
      variants.push({
        url: resolveUrl(baseUrl, uri),
        width: w || null,
        height: h || null,
        bandwidth,
        peak_bandwidth: parseInt(a.BANDWIDTH || '0', 10) || bandwidth,
        codecs: a.CODECS || '',
        fps: a['FRAME-RATE'] ? Math.round(parseFloat(a['FRAME-RATE'])) : null,
        audio_group: a.AUDIO || null,
      });
    } else if (line.startsWith('#EXT-X-MEDIA:')) {
      const a = parseAttributes(line.slice('#EXT-X-MEDIA:'.length));
      const item = {
        type: (a.TYPE || '').toUpperCase(),
        group: a['GROUP-ID'] || '',
        language: a.LANGUAGE || '',
        name: a.NAME || '',
        url: a.URI ? resolveUrl(baseUrl, a.URI) : null,
        default: a.DEFAULT === 'YES',
      };
      if (item.type === 'AUDIO') audio.push(item);
      else if (item.type === 'SUBTITLES') subtitles.push(item);
    } else if (/^#EXT-X-SESSION-KEY:/i.test(line)) {
      const a = parseAttributes(line.slice(line.indexOf(':') + 1));
      if ((a.METHOD || '').startsWith('SAMPLE-AES') || DRM_KEYFORMATS.test(a.KEYFORMAT || '')) drm = true;
    }
  }
  // Video-less variants (audio only) have codecs like mp4a only.
  return { variants, audio, subtitles, drm };
}

// ---- DASH -------------------------------------------------------------------

function parseIsoDuration(str) {
  if (!str) return 0;
  const m = /P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?/.exec(str);
  if (!m) return 0;
  const [, d, h, mi, s] = m.map((x) => parseFloat(x || '0'));
  return d * 86400 + h * 3600 + mi * 60 + s;
}

function xmlAttrs(tag) {
  const attrs = {};
  for (const m of tag.matchAll(/([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) {
    attrs[m[1]] = m[3] ?? m[4] ?? '';
  }
  return attrs;
}

export function parseDash(text) {
  const mpdTag = /<MPD\b[^>]*>/i.exec(text)?.[0] || '';
  const mpd = xmlAttrs(mpdTag);
  const live = (mpd.type || '').toLowerCase() === 'dynamic';
  const duration = parseIsoDuration(mpd.mediaPresentationDuration);
  const drm = /<ContentProtection\b[^>]*schemeIdUri\s*=\s*["']urn:uuid:(edef8ba9|9a04f079|94ce86fb)/i.test(text);
  const video = [];
  const audio = [];
  const subtitles = [];

  const adaptationRe = /<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/gi;
  let am;
  while ((am = adaptationRe.exec(text))) {
    const set = xmlAttrs(`<x ${am[1]}>`);
    const body = am[2];
    const setType = (set.contentType || set.mimeType || '').toLowerCase();
    const repRe = /<Representation\b([^>]*?)(\/>|>)/gi;
    let rm;
    while ((rm = repRe.exec(body))) {
      const r = xmlAttrs(`<x ${rm[1]}>`);
      const mime = (r.mimeType || set.mimeType || '').toLowerCase();
      const codecs = r.codecs || set.codecs || '';
      const kind = mime.startsWith('video') || setType.startsWith('video') ? 'video'
        : mime.startsWith('audio') || setType.startsWith('audio') ? 'audio'
        : mime.includes('text') || mime.includes('ttml') || setType.startsWith('text') ? 'text'
        : /avc|hvc|hev|vp0?9|av01/i.test(codecs) ? 'video'
        : /mp4a|opus|ac-3|ec-3|vorbis/i.test(codecs) ? 'audio' : 'other';
      const item = {
        id: r.id || '',
        bandwidth: parseInt(r.bandwidth || '0', 10) || 0,
        width: parseInt(r.width || set.width || '0', 10) || null,
        height: parseInt(r.height || set.height || '0', 10) || null,
        codecs,
        mime,
        language: set.lang || r.lang || '',
        fps: r.frameRate || set.frameRate ? Math.round(evalFraction(r.frameRate || set.frameRate)) : null,
      };
      if (kind === 'video') video.push(item);
      else if (kind === 'audio') audio.push(item);
      else if (kind === 'text') subtitles.push(item);
    }
  }
  return { live, duration, drm, video, audio, subtitles };
}

function evalFraction(s) {
  if (!s) return 0;
  const [a, b] = String(s).split('/').map(Number);
  return b ? a / b : a;
}

// ---- Variant builders (yt-dlp format selectors) ----------------------------

function heightLabel(height, fps) {
  if (!height) return null;
  return fps && fps > 30 ? `${height}p${fps}` : `${height}p`;
}

// Short codec family from an RFC 6381 codecs string ("avc1.640028,mp4a.40.2" -> "avc1").
export function videoCodecPrefix(codecs) {
  const m = /(avc1|avc3|hvc1|hev1|av01|vp09|vp9|vp8)/i.exec(codecs || '');
  return m ? m[1].toLowerCase() : null;
}

export function codecName(codecs) {
  const p = videoCodecPrefix(codecs);
  return { avc1: 'H.264', avc3: 'H.264', hvc1: 'HEVC', hev1: 'HEVC', av01: 'AV1', vp09: 'VP9', vp9: 'VP9', vp8: 'VP8' }[p] || null;
}

// HLS/DASH selector for one variant, applied to the master/mpd URL by yt-dlp.
function selectorFor(height, kbps, codecs) {
  const parts = [];
  const tbr = kbps ? `[tbr<=${Math.ceil(kbps) + 1}]` : '';
  const vc = videoCodecPrefix(codecs);
  const vcf = vc ? `[vcodec^=${vc}]` : '';
  if (height) {
    if (vcf) parts.push(`bv*[height=${height}]${tbr}${vcf}+ba`, `b[height=${height}]${tbr}${vcf}`);
    parts.push(`bv*[height=${height}]${tbr}+ba`, `b[height=${height}]${tbr}`, `bv*[height=${height}]+ba`, `b[height=${height}]`);
  } else if (kbps) {
    parts.push(`b${tbr}`, `bv*${tbr}+ba`);
  }
  parts.push('bv*+ba', 'b');
  return parts.join('/');
}

export function hlsVariants(master, duration) {
  const withVideo = master.variants.filter((v) => v.height || !/^(mp4a|ac-3|ec-3|opus)[^,]*$/i.test(v.codecs));
  const source = withVideo.length ? withVideo : master.variants;
  const list = source
    .map((v) => {
      const kbps = v.bandwidth / 1000;
      return {
        label: heightLabel(v.height, v.fps) || (kbps ? `${Math.round(kbps)} kbps` : 'stream'),
        height: v.height,
        width: v.width,
        fps: v.fps,
        bandwidth: v.bandwidth,
        codecs: v.codecs,
        size: duration && v.bandwidth ? Math.round((v.bandwidth * duration) / 8) : null,
        format: selectorFor(v.height, kbps, v.codecs),
        url: v.url,
        separate_audio: !!(v.audio_group && master.audio.some((a) => a.group === v.audio_group && a.url)),
        demuxer: 'hls',
      };
    });
  // De-duplicate identical height+bandwidth
  const seen = new Set();
  const out = [];
  for (const v of list.sort((a, b) => (b.height || 0) - (a.height || 0) || b.bandwidth - a.bandwidth)) {
    const key = `${v.height}_${v.bandwidth}_${videoCodecPrefix(v.codecs)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(v);
  }
  return out;
}

export function dashVariants(dash) {
  const bestAudio = dash.audio.reduce((m, a) => Math.max(m, a.bandwidth), 0);
  const seen = new Set();
  const out = [];
  const sorted = [...dash.video].sort((a, b) => (b.height || 0) - (a.height || 0) || b.bandwidth - a.bandwidth);
  for (const v of sorted) {
    const key = `${v.height}_${v.bandwidth}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const kbps = v.bandwidth / 1000;
    out.push({
      label: heightLabel(v.height, v.fps) || `${Math.round(kbps)} kbps`,
      height: v.height,
      width: v.width,
      fps: v.fps,
      bandwidth: v.bandwidth + bestAudio,
      codecs: v.codecs,
      size: dash.duration ? Math.round(((v.bandwidth + bestAudio) * dash.duration) / 8) : null,
      format: selectorFor(v.height, kbps, v.codecs),
      demuxer: 'dash',
    });
  }
  if (!out.length && dash.audio.length) {
    out.push({ label: 'audio', height: null, bandwidth: bestAudio, codecs: '', size: dash.duration ? Math.round((bestAudio * dash.duration) / 8) : null, format: 'ba/b', demuxer: 'dash', audio_only: true });
  }
  return out;
}

// Build variants from a yt-dlp probe result (YouTube and other supported sites).
export function probeVariants(probe) {
  const formats = Array.isArray(probe.formats) ? probe.formats : [];
  const videoFormats = formats.filter((f) => f.vcodec && f.vcodec !== 'none' && f.height);
  const audioFormats = formats.filter((f) => (!f.vcodec || f.vcodec === 'none') && f.acodec && f.acodec !== 'none');
  const bestAudioSize = audioFormats.reduce((m, f) => Math.max(m, f.filesize || f.filesize_approx || 0), 0);
  const byHeight = new Map();
  for (const f of videoFormats) {
    const fps = f.fps && f.fps > 30 ? Math.round(f.fps) : null;
    const key = `${f.height}_${fps || ''}`;
    const prev = byHeight.get(key);
    const size = f.filesize || f.filesize_approx || 0;
    if (!prev || (f.tbr || 0) > (prev.tbr || 0)) {
      byHeight.set(key, { height: f.height, width: f.width, fps, tbr: f.tbr || 0, size, hasAudio: f.acodec && f.acodec !== 'none', vcodec: f.vcodec, protocol: f.protocol || '' });
    }
  }
  const variants = [...byHeight.values()]
    .sort((a, b) => b.height - a.height || (b.fps || 0) - (a.fps || 0))
    .map((v) => {
      const fpsFilter = v.fps ? `[fps>30]` : '[fps<=?30]';
      const fpsFilterAlt = v.fps ? `[fps>30]` : '';
      return {
        label: heightLabel(v.height, v.fps),
        height: v.height,
        width: v.width,
        fps: v.fps,
        bandwidth: v.tbr ? v.tbr * 1000 : null,
        codecs: v.vcodec,
        size: v.size ? v.size + (v.hasAudio ? 0 : bestAudioSize) : null,
        format: [
          `bv*[height=${v.height}]${fpsFilter}+ba`,
          `b[height=${v.height}]${fpsFilterAlt}`,
          `bv*[height=${v.height}]+ba`,
          `b[height=${v.height}]`,
          'bv*+ba',
          'b',
        ].join('/'),
        demuxer: (v.protocol || '').includes('m3u8') ? 'hls' : 'fmt',
      };
    });
  if (!variants.length) {
    // Audio-only source (e.g. SoundCloud) or unknown formats.
    const best = audioFormats.sort((a, b) => (b.abr || b.tbr || 0) - (a.abr || a.tbr || 0))[0];
    variants.push({
      label: best ? `${best.ext || 'audio'}${best.abr ? ` ${Math.round(best.abr)}k` : ''}` : 'best',
      height: null,
      bandwidth: best?.tbr ? best.tbr * 1000 : null,
      codecs: best?.acodec || '',
      size: best ? best.filesize || best.filesize_approx || null : null,
      format: audioFormats.length ? 'ba/b' : 'b/bv*+ba',
      demuxer: 'fmt',
      audio_only: audioFormats.length > 0 && !videoFormats.length,
    });
  }
  return variants;
}

// Pick the variant index that matches the preferred quality (null = highest).
export function pickVariant(variants, preferredHeight) {
  if (!variants.length) return 0;
  if (!preferredHeight) return 0;
  let best = -1;
  for (let i = 0; i < variants.length; i++) {
    const h = variants[i].height;
    if (h && h <= preferredHeight && (best < 0 || h > variants[best].height || (h === variants[best].height && (variants[i].bandwidth || 0) > (variants[best].bandwidth || 0)))) best = i;
  }
  if (best >= 0) return best;
  // Nothing at or below preference: take the smallest.
  let smallest = 0;
  for (let i = 0; i < variants.length; i++) {
    if ((variants[i].height || Infinity) < (variants[smallest].height || Infinity)) smallest = i;
  }
  return smallest;
}
