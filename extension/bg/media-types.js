// Classification shared by observed network responses and unplayed page sources.

const HLS_TYPES = new Set(['application/vnd.apple.mpegurl', 'application/x-mpegurl', 'audio/mpegurl', 'audio/x-mpegurl', 'application/mpegurl', 'vnd.apple.mpegurl']);
const DASH_TYPES = new Set(['application/dash+xml']);
const SEGMENT_TYPES = new Set(['video/mp2t', 'video/iso.segment', 'audio/mp2t', 'video/vnd.dlna.mpeg-tts', 'audio/aac', 'text/vtt']);
const MEDIA_EXT = /\.(mp4|m4v|webm|mkv|mov|flv|avi|wmv|3gp|ogv|mp3|m4a|ogg|oga|opus|wav|flac)$/i;
const SEGMENT_EXT = /\.(ts|m4s|m4f|m4v_\d+|cmfv|cmfa|aac|vtt|webvtt|key|srt|ttml|dfxp)$/i;
const CT_EXT = {
  'video/mp4': 'mp4', 'video/x-m4v': 'm4v', 'video/webm': 'webm', 'video/x-matroska': 'mkv', 'video/quicktime': 'mov', 'video/x-flv': 'flv',
  'video/x-msvideo': 'avi', 'video/x-ms-wmv': 'wmv', 'video/3gpp': '3gp', 'video/ogg': 'ogv', 'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/ogg': 'ogg', 'audio/opus': 'opus', 'audio/webm': 'webm',
  'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/flac': 'flac', 'audio/x-flac': 'flac',
};
export const AUDIO_EXT = new Set(['mp3', 'm4a', 'ogg', 'oga', 'opus', 'wav', 'flac']);

// Ad / tracking / segment hosts we never report.
const BLOCKED_HOSTS = [
  'googlevideo.com', 'doubleclick.net', 'googlesyndication.com', '2mdn.net', 'imasdk.googleapis.com', 'googleadservices.com',
  'adnxs.com', 'advertising.com', 'moatads.com', 'spotxchange.com', 'springserve.com', 'teads.tv', 'innovid.com', 'tremorhub.com',
  'adsrvr.org', 'serving-sys.com', 'flashtalking.com', 'jwpltx.com', 'scorecardresearch.com', 'amazon-adsystem.com', 'adform.net',
  'smartadserver.com', 'pubmatic.com', 'rubiconproject.com', 'criteo.com', 'outbrain.com', 'taboola.com',
];

export function isBlockedHost(host) {
  return BLOCKED_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

export function classify(url, contentType = '') {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (isBlockedHost(u.hostname)) return null;
  const ct = contentType.split(';')[0].trim().toLowerCase();
  let path = u.pathname;
  try { path = decodeURIComponent(path); } catch {} // A literal % should not break MIME detection.
  path = path.toLowerCase();
  if (HLS_TYPES.has(ct) || path.endsWith('.m3u8') || path.endsWith('.m3u')) return { type: 'hls', ct };
  if (DASH_TYPES.has(ct) || path.endsWith('.mpd')) return { type: 'dash', ct };
  if (SEGMENT_TYPES.has(ct) || SEGMENT_EXT.test(path)) return null;
  // Byte-range fragment URLs (Facebook/Instagram DASH, YouTube) are not whole files.
  if (/[?&](bytestart|byteend|range)=/i.test(u.search)) return null;
  if (/\/(seg|segment|frag|fragment|chunk)[-_]?\d+/i.test(path) && !MEDIA_EXT.test(path)) return null;
  const extMatch = MEDIA_EXT.exec(path);
  const isOctet = ct === '' || ct.includes('octet-stream') || ct === 'binary/octet-stream';
  if ((ct.startsWith('video/') || ct.startsWith('audio/')) && !ct.includes('mpegurl')) {
    return { type: 'http', ct, ext: CT_EXT[ct] || extMatch?.[1]?.toLowerCase() || (ct.startsWith('audio') ? 'mp3' : 'mp4') };
  }
  if (extMatch && isOctet) return { type: 'http', ct, ext: extMatch[1].toLowerCase() };
  return null;
}

// A declaration is weaker evidence than a network response. Don't let a
// public page point the scanner at local services or supply credentials.
export function pageUrl(value, frameUrl, { keepRoute = false } = {}) {
  if (typeof value !== 'string' || value.length > 8192 || !/^https?:\/\//i.test(value)) return null;
  try {
    const u = new URL(value);
    if (u.username || u.password || (frameUrl.startsWith('https:') && u.protocol !== 'https:')) return null;
    const host = u.hostname.replace(/\.$/, '');
    if (isBlockedHost(host)) return null;
    if (host !== new URL(frameUrl).hostname &&
        (!host.includes('.') || /(?:^|\.)(localhost|local|internal)$|^(?:0|10|127|169\.254|172\.(?:1[6-9]|2\d|3[01])|192\.168)\./i.test(host))) return null;
    // Client-side routes identify distinct watch pages. Files, referrers
    // and ordinary in-page anchors never need a fragment.
    if (!keepRoute || !/^#!?\//.test(u.hash)) u.hash = '';
    return u.href;
  } catch {
    return null;
  }
}

// Check both structured links and previously saved scan rows before a
// visit. Keep the original signed query unchanged. Never follow a mutation
// or account route just because it also contains a watch path or thumbnail.
export function watchLink(value, frameUrl) {
  const url = pageUrl(value, frameUrl, { keepRoute: true });
  if (!url) return null;
  const u = new URL(url);
  if (/(?:^|\.)(?:ads?|adserver|tracking|analytics|login|accounts?)\./i.test(u.hostname)) return null;
  const blocked = /^(?:ads?|advertisements?|tracking|analytics|accounts?|auth|oauth2?|log[-_]?in|log[-_]?out|sign[-_]?(?:up|in|out)|register|password|profile|preferences|settings|billing|payment|checkout|purchase|buy|unsubscribe|subscribe|delete|remove|edit|update|destroy|report|block)(?:\.(?:php|aspx?|html?))?$/i;
  for (const route of [u.pathname + u.search, u.hash.slice(1)]) {
    if (!route) continue;
    const q = route.indexOf('?');
    let path = q < 0 ? route : route.slice(0, q);
    try { path = decodeURIComponent(path); } catch { return null; }
    if (path.split(/[\/\\;]/).some(segment => blocked.test(segment))) return null;
    if (q < 0) continue;
    for (const [key, val] of new URLSearchParams(route.slice(q + 1))) {
      if (/^(?:redirect(?:_?ur[il])?|delete|remove|logout|unsubscribe|checkout|purchase)$/i.test(key) ||
          (/^_?method$/i.test(key) && !/^get$/i.test(val)) ||
          (/^(?:action|do|operation|cmd)$/i.test(key) && !/^(?:watch|play|show|view|stream|embed|video)$/i.test(val))) return null;
    }
  }
  return url;
}

const PLAYER_TYPES = new Map([['hls', 'application/vnd.apple.mpegurl'], ['m3u8', 'application/vnd.apple.mpegurl'],
  ['dash', 'application/dash+xml'], ['mpd', 'application/dash+xml'], ['mp4', 'video/mp4'], ['webm', 'video/webm']]);

export function declaredSource(source, frameUrl) {
  const url = pageUrl(source?.url, frameUrl);
  if (!url || typeof source.type !== 'string') return null;
  const address = new URL(url);
  let path = address.pathname;
  try { path = decodeURIComponent(path); } catch {}
  // Some players swap a preroll into the very same element. Apply the
  // exclusion to the native declaration as well as menu and API entries.
  if (/(?:^|\.)(?:ads?|adserver|adservice|tracking|analytics)\./i.test(address.hostname) ||
      /\/(?:ads?|advertisements?|(?:pre|mid|post)[-_]?roll|ad[-_]?(?:slot|break)|vast|tracking|telemetry)(?:[./_-]|$)/i.test(path)) return null;
  const type = source.type.slice(0, 80).split(';')[0].trim().toLowerCase();
  // Some player plugins use "video/youtube" etc. for HTML watch pages.
  const mime = type.includes('/') ? type : PLAYER_TYPES.get(type) || '';
  if (mime.startsWith('video/') && !CT_EXT[mime] && !HLS_TYPES.has(mime)) return null;
  const c = classify(url, mime);
  if (!c) return null;
  if (c.type === 'http' && (AUDIO_EXT.has(c.ext) || c.ct.startsWith('audio/') ||
      /\/(?:init|(?:seg(?:ment)?|frag(?:ment)?|chunk)[-_]?\d+)[-_.]/i.test(path))) return null;
  return { ...c, url, labels: source.labels };
}
