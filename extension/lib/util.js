// Small helpers shared by background and UI code.

// Direct sources are separate files. Adaptive streams still need the master
// URL so yt-dlp can pair the selected picture with its audio and subtitles.
export function mediaUrl(media, variant = media.variants?.[media.selected || 0]) {
  if (media.type === 'http' && variant?.url) return variant.url;
  return media.url || media.page_url;
}

// X serves silent GIFs as MP4. Keep explicit Copy and Save As preferences,
// but don't try to extract audio from a GIF.
export function defaultMediaAction(media, settings) {
  const host = baseDomain(hostnameOf(media.page_url));
  const action = settings.default_action_per_hostname?.[host] || settings.default_action || 'download';
  return media.gif && (action === 'download' || action === 'download_audio') ? 'download_gif' : action;
}

// Keep the panel, Save As dialog and native job in agreement.
export function outputExtension(media, action, variant, settings) {
  if (action === 'download_gif') return 'gif';
  if (action === 'download_audio' || variant?.audio_only) {
    if (media.type === 'http' && media.audio_source && action !== 'download_audio') return media.extension || settings.audio_format;
    return settings.audio_format || 'mp3';
  }
  if (settings.preferred_av_muxer === 'mkv') return 'mkv';
  if (media.type !== 'http') return 'mp4';
  const ext = variant?.extension || media.extension || 'mp4';
  return ext === 'mov' || ext === 'ts' ? 'mp4' : ext;
}

export function canFindQualities(media, preferredHeight) {
  if (media.dismissed || media.has_drm || media.gif || media.audio_source || media.from_link || media.scan_link || media.type === 'ytdlp') return false;
  return media.type === 'http' || media.variants.length === 1 || !preferredHeight || !media.variants.some(v => v.height >= preferredHeight);
}

export function isRestrictedUrl(url) {
  try {
    const u = new URL(url);
    return !/^https?:$/.test(u.protocol) || !!u.username || !!u.password ||
      u.hostname === 'chromewebstore.google.com' ||
      (u.hostname === 'chrome.google.com' && u.pathname.startsWith('/webstore')) ||
      (u.hostname === 'microsoftedge.microsoft.com' && u.pathname.startsWith('/addons'));
  } catch {
    return true;
  }
}

// A different CDN needs at most the referring origin, never the original
// path or its query string. Keep the browser's headers for the original URL.
export function mediaHeaders(headers, originalUrl, targetUrl) {
  const out = Object.fromEntries(Object.entries(headers || {}).filter(([, value]) => value));
  if (!out.Referer || originalUrl === targetUrl) return out;
  try {
    if (new URL(originalUrl).origin !== new URL(targetUrl).origin) {
      const ref = new URL(out.Referer);
      if (ref.protocol === 'https:' && !targetUrl.startsWith('https:')) delete out.Referer;
      else out.Referer = ref.origin + '/';
    }
  } catch {
    delete out.Referer;
  }
  return out;
}

export function formatBytes(bytes) {
  if (bytes == null || !isFinite(bytes) || bytes < 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let n = bytes;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  const digits = n >= 100 || i === 0 ? 0 : n >= 10 ? 1 : 2;
  return `${n.toFixed(digits)} ${units[i]}`;
}

export function formatSpeed(bytesPerSec) {
  if (!bytesPerSec) return '';
  return `${formatBytes(bytesPerSec)}/s`;
}

export function formatBitrate(bitsPerSec) {
  if (!bitsPerSec) return '';
  if (bitsPerSec >= 1e6) return `${(bitsPerSec / 1e6).toFixed(1)} Mbps`;
  return `${Math.round(bitsPerSec / 1e3)} kbps`;
}

export function formatDuration(seconds) {
  if (seconds == null || !isFinite(seconds) || seconds <= 0) return '';
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (x) => String(x).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

// "90", "1:30", "1:02:03" (also "1:30.5") -> seconds; NaN when it isn't a time.
export function parseTime(text) {
  const t = String(text ?? '').trim();
  if (!/^(?:\d+:){0,2}\d+(?:\.\d+)?$/.test(t)) return NaN;
  const parts = t.split(':').map(Number);
  if (parts.slice(1).some((p) => p >= 60)) return NaN;
  return parts.reduce((total, p) => total * 60 + p, 0);
}

// 90 -> "1m30s", 3723.5 -> "1h02m03.5s" (file names can't contain ":").
export function formatPartTime(seconds) {
  const ms = Math.round(seconds * 1000);
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = (ms % 60_000) / 1000;
  const ss = `${s < 10 ? '0' : ''}${s}`;
  return h ? `${h}h${String(m).padStart(2, '0')}m${ss}s` : `${m}m${ss}s`;
}

// File name suffix of a downloaded part: "1m30s–2m45s".
export function partLabel(start, end) {
  return `${formatPartTime(start)}–${formatPartTime(end)}`;
}

export function formatEta(seconds) {
  if (seconds == null || !isFinite(seconds) || seconds <= 0) return '';
  return formatDuration(seconds);
}

export function hostnameOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

// "www.youtube.com" -> "youtube.com"
export function baseDomain(hostname) {
  if (!hostname) return '';
  const parts = hostname.split('.');
  if (parts.length <= 2) return hostname;
  const twoPartTlds = ['co.uk', 'com.au', 'co.jp', 'com.br', 'co.in', 'co.kr', 'com.tr', 'com.mx', 'co.nz', 'org.uk'];
  const last2 = parts.slice(-2).join('.');
  if (twoPartTlds.includes(last2)) return parts.slice(-3).join('.');
  return last2;
}

export function faviconUrl(pageUrl, size = 32) {
  // Chrome's built-in favicon cache (needs the "favicon" permission in some builds); fall back gracefully.
  try {
    const u = new URL(chrome.runtime.getURL('/_favicon/'));
    u.searchParams.set('pageUrl', pageUrl);
    u.searchParams.set('size', String(size));
    return u.toString();
  } catch {
    return '';
  }
}

// Stable 53-bit string hash (cyrb53).
export function hashString(str, seed = 0) {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

export function randomId(prefix = '') {
  return `${prefix}${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function qualityClass(height) {
  if (!height) return null;
  if (height < 1080) return 'meh';
  if (height === 1080) return 'good';
  return 'very_good';
}

export function debounce(fn, ms) {
  let t = null;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
