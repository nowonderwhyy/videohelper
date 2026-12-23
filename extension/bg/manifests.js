// HLS (.m3u8) and DASH (.mpd) parsing: turns a manifest into a list of quality variants.
// Runs in the service worker, so no DOMParser: plain text / regex parsing.

const DRM_KEYFORMATS = /widevine|playready|fairplay|com\.apple\.streamingkeydelivery|urn:uuid:(edef8ba9|9a04f079|94ce86fb)/i;

function parseAttributes(str) {
  const attrs = {};
  const re = /(?:^|,)\s*([A-Z0-9-]+)\s*=\s*(?:"([^"]*)"|([^,]*))/gi;
  for (const m of str.matchAll(re)) {
    attrs[m[1].toUpperCase()] = m[2] ?? m[3].trim();
  }
  return attrs;
}

function resolveUrl(base, rel) {
  try {
    const url = new URL(rel, base);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

function positiveInt(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function roundedFps(rate) {
  const [num, den = 1] = String(rate || '').split('/').map(Number);
  return positiveInt(Math.round(num / den));
}

function isDrmKey(a) {
  const identity = /^identity$/i.test(a.KEYFORMAT || 'identity');
  return /^SAMPLE-AES/i.test(a.METHOD || '') || DRM_KEYFORMATS.test(a.KEYFORMAT || '') ||
    /^skd:/i.test(a.URI || '') || (!identity && DRM_KEYFORMATS.test(a.URI || ''));
}

export function isHlsMaster(text) {
  return /^[ \t]*#EXT-X-STREAM-INF:/im.test(text);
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
    if (isDrmKey(a)) drm = true;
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
    if (/^#EXT-X-STREAM-INF:/i.test(line)) {
      const a = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
      let uri = '';
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j].trim();
        if (!l) continue;
        if (/^#EXT/i.test(l)) break; // Missing URI: don't steal the next variant's URL or skip a key.
        if (l.startsWith('#')) continue;
        uri = resolveUrl(baseUrl, l);
        i = j;
        break;
      }
      if (!uri) continue;
      const [w, h] = (a.RESOLUTION || '').split(/x/i).map(positiveInt);
      const bandwidth = positiveInt(a['AVERAGE-BANDWIDTH']) || positiveInt(a.BANDWIDTH) || 0;
      variants.push({
        url: uri,
        width: w || null,
        height: h || null,
        bandwidth,
        peak_bandwidth: positiveInt(a.BANDWIDTH) || bandwidth,
        codecs: a.CODECS || '',
        fps: roundedFps(a['FRAME-RATE']),
        audio_group: a.AUDIO || null,
      });
    } else if (/^#EXT-X-MEDIA:/i.test(line)) {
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
    } else if (/^#EXT-X-(?:SESSION-)?KEY:/i.test(line)) {
      const a = parseAttributes(line.slice(line.indexOf(':') + 1));
      if (isDrmKey(a)) drm = true;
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
  for (const m of tag.matchAll(/(?:^|\s)([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) {
    attrs[m[1]] = m[3] ?? m[4] ?? '';
  }
  return attrs;
}

export function parseDash(text) {
  let mpd = null;
  let set = null;
  let drm = false;
  const video = [];
  const audio = [];
  const subtitles = [];

  // Read just the tags needed for the picker. DASH can use a default XML namespace or a prefix.
  const xml = text.replace(/<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)/g, '');
  const tags = /<(\/?)(?:[\w.-]+:)?(MPD|AdaptationSet|Representation|ContentProtection)(?=[\s/>])([^<>]*)>/gi;
  for (const [, closing, tag, attrs] of xml.matchAll(tags)) {
    const name = tag.toLowerCase();
    if (name === 'mpd') {
      if (closing) break;
      mpd = xmlAttrs(attrs);
      continue;
    }
    if (!mpd) continue;
    if (name === 'contentprotection') {
      // Common Encryption can be signalled without a vendor-specific DRM UUID.
      if (/\bschemeIdUri\s*=\s*["']urn:(?:uuid:|mpeg:dash:mp4protection:)/i.test(attrs)) drm = true;
      continue;
    }
    if (name === 'adaptationset') {
      set = closing || /\/\s*$/.test(attrs) ? null : xmlAttrs(attrs);
      continue;
    }
    if (closing || !set) continue;
    const r = xmlAttrs(attrs);
    const setType = (set.contentType || set.mimeType || '').toLowerCase();
    const mime = (r.mimeType || set.mimeType || '').toLowerCase();
    const codecs = r.codecs || set.codecs || '';
    const kind = mime.startsWith('video') || setType.startsWith('video') ? 'video'
      : mime.startsWith('audio') || setType.startsWith('audio') ? 'audio'
      : mime.includes('text') || mime.includes('ttml') || setType.startsWith('text') ? 'text'
      : /avc|hvc|hev|vp0?[89]|av01/i.test(codecs) ? 'video'
      : /mp4a|opus|ac-3|ec-3|vorbis/i.test(codecs) ? 'audio' : 'other';
    const item = {
      id: r.id || '',
      bandwidth: positiveInt(r.bandwidth) || 0,
      width: positiveInt(r.width || set.width),
      height: positiveInt(r.height || set.height),
      codecs,
      mime,
      language: r.lang || set.lang || '',
      fps: roundedFps(r.frameRate || set.frameRate),
    };
    if (kind === 'video') video.push(item);
    else if (kind === 'audio') audio.push(item);
    else if (kind === 'text') subtitles.push(item);
  }
  const live = (mpd?.type || '').toLowerCase() === 'dynamic';
  const duration = parseIsoDuration(mpd?.mediaPresentationDuration);
  return { live, duration, drm, video, audio, subtitles };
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

// Try the advertised representation first. Extractors can omit bitrate, codec or frame rate,
// but a requested height must never silently fall back to another resolution.
function selectorFor(variant) {
  const filters = new Set();
  const { id, codecs } = variant;
  const height = positiveInt(variant.height);
  const bandwidth = positiveInt(variant.bandwidth);
  const fps = positiveInt(variant.fps);
  const size = height ? `[height=${height}]` : '';
  const rate = bandwidth ? `[tbr=${bandwidth / 1000}]` : '';
  const vc = videoCodecPrefix(codecs);
  const codec = vc ? `[vcodec^=${vc}]` : '';
  // Match the rounded label, e.g. 59.94 and 60 both appear as 60.
  const frames = fps > 30 ? `[fps>=${fps - 0.5}][fps<${fps + 0.5}]` : fps ? '[fps<=?30]' : '';
  // A DASH representation ID can distinguish equal bitrates when yt-dlp omits fractional fps.
  if (typeof id === 'string' && /^[\w.-]{1,80}$/.test(id)) filters.add(`${size}[format_id=${id}]`);
  filters.add(size + frames + codec + rate);
  if (height) filters.add(size + frames);
  filters.add(size + codec + rate);
  if (!height) filters.add(rate);
  filters.add(size);
  return [...filters].flatMap(f => [`bv*${f}+ba`, `b${f}`]).join('/');
}

// Collapse identical CDN mirrors without losing different frame rates or video codecs.
function distinctVariants(variants) {
  const seen = new Set();
  const sorted = [...variants].sort((a, b) => (b.height || 0) - (a.height || 0) ||
    b.bandwidth - a.bandwidth || (b.fps || 0) - (a.fps || 0));
  return sorted.filter(v => {
    const key = `${v.height}_${v.fps > 30 ? v.fps : 0}_${v.bandwidth}_${videoCodecPrefix(v.codecs)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function estimatedBytes(duration, bandwidth) {
  return duration && bandwidth ? Math.round(bandwidth * duration / 8) : null;
}

export function hlsVariants(master, duration) {
  const withVideo = master.variants.filter((v) => v.height || !/^(mp4a|ac-3|ec-3|opus)[^,]*$/i.test(v.codecs));
  const source = withVideo.length ? withVideo : master.variants;
  const separateAudio = new Set((master.audio || []).filter(a => a.url).map(a => a.group));
  return distinctVariants(source)
    .map((v) => {
      const kbps = v.bandwidth / 1000;
      return {
        label: heightLabel(v.height, v.fps) || (kbps ? `${Math.round(kbps)} kbps` : 'stream'),
        height: v.height,
        width: v.width,
        fps: v.fps,
        bandwidth: v.bandwidth,
        codecs: v.codecs,
        size: estimatedBytes(duration, v.bandwidth),
        format: selectorFor(v),
        url: v.url,
        separate_audio: separateAudio.has(v.audio_group),
        demuxer: 'hls',
      };
    });
}

export function dashVariants(dash) {
  const bestAudio = dash.audio.reduce((m, a) => Math.max(m, a.bandwidth), 0);
  const out = [];
  for (const v of distinctVariants(dash.video)) {
    const kbps = v.bandwidth / 1000;
    out.push({
      label: heightLabel(v.height, v.fps) || (kbps ? `${Math.round(kbps)} kbps` : 'stream'),
      height: v.height,
      width: v.width,
      fps: v.fps,
      bandwidth: v.bandwidth + bestAudio,
      codecs: v.codecs,
      size: estimatedBytes(dash.duration, v.bandwidth + bestAudio),
      format: selectorFor(v),
      demuxer: 'dash',
    });
  }
  if (!out.length && dash.audio.length) {
    out.push({ label: 'audio', height: null, bandwidth: bestAudio, codecs: '', size: estimatedBytes(dash.duration, bestAudio), format: 'ba/b', demuxer: 'dash', audio_only: true });
  }
  return out;
}

// Build variants from a yt-dlp probe result (YouTube and other supported sites).
export function probeVariants(probe) {
  const formats = Array.isArray(probe.formats) ? probe.formats.filter(f => f && !f.has_drm) : [];
  // The generic HTML5 extractor can supply a height without knowing the video codec.
  const isVideo = f => f.vcodec !== 'none' && !!(f.vcodec || positiveInt(f.height) || positiveInt(f.width));
  const videoFormats = formats.filter(isVideo);
  const audioFormats = formats.filter(f => !isVideo(f) && f.acodec && f.acodec !== 'none');
  const bestAudioSize = audioFormats.reduce((m, f) => Math.max(m, f.filesize || f.filesize_approx || 0), 0);
  const byHeight = new Map();
  for (const f of videoFormats) {
    const height = positiveInt(f.height);
    if (!height) continue;
    const rounded = roundedFps(f.fps);
    const fps = rounded > 30 ? rounded : null;
    const key = `${height}_${fps || ''}`;
    const prev = byHeight.get(key);
    const size = f.filesize || f.filesize_approx || 0;
    if (!prev || (f.tbr || 0) > (prev.tbr || 0)) {
      byHeight.set(key, { height, width: f.width, fps, tbr: f.tbr || 0, size, hasAudio: f.acodec && f.acodec !== 'none', vcodec: f.vcodec, protocol: f.protocol || '' });
    }
  }
  const variants = [...byHeight.values()]
    .sort((a, b) => b.height - a.height || (b.fps || 0) - (a.fps || 0))
    .map((v) => {
      return {
        label: heightLabel(v.height, v.fps),
        height: v.height,
        width: v.width,
        fps: v.fps,
        bandwidth: v.tbr ? v.tbr * 1000 : null,
        codecs: v.vcodec,
        size: v.size ? v.size + (v.hasAudio ? 0 : bestAudioSize) : null,
        format: selectorFor({ height: v.height, fps: v.fps || 30 }),
        demuxer: (v.protocol || '').includes('m3u8') ? 'hls' : 'fmt',
      };
    });
  if (!variants.length) {
    // Audio-only source (e.g. SoundCloud) or unknown formats.
    const best = !videoFormats.length && audioFormats.sort((a, b) => (b.abr || b.tbr || 0) - (a.abr || a.tbr || 0))[0];
    variants.push({
      label: best ? `${best.ext || 'audio'}${best.abr ? ` ${Math.round(best.abr)}k` : ''}` : 'best',
      height: null,
      bandwidth: best?.tbr ? best.tbr * 1000 : null,
      codecs: best?.acodec || '',
      size: best ? best.filesize || best.filesize_approx || null : null,
      format: best ? 'ba/b' : 'bv*+ba/b',
      demuxer: 'fmt',
      audio_only: !!best,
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
