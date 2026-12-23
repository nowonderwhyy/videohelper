// Injected with chrome.scripting in the extension's isolated world. Keep this
// function self-contained. Read the player's declarations without changing src,
// starting playback or requesting any of its other files.
export function collectPageInfo(selectors, readPlayers) {
  const absolute = value => {
    try {
      return value ? new URL(value, document.baseURI).href : null;
    } catch {
      return null;
    }
  };
  function playerInfo(video) {
    const sources = [];
    const add = (src, type, labels) => {
      if (!src || typeof src !== 'string' || src.length > 8192 || sources.length >= 32) return;
      const url = absolute(src);
      if (!url || !/^https?:/i.test(url)) return;
      sources.push({ url, type: String(type || '').slice(0, 80), labels: labels.filter(Boolean).map(s => String(s).slice(0, 64)) });
    };
    for (const source of video.querySelectorAll(':scope > source')) {
      const attr = name => source.getAttribute(name);
      add(attr('src') || attr('data-src') || attr('data-video-src') || attr('data-source'), attr('type'),
        ['size', 'res', 'label', 'height', 'data-quality', 'data-height', 'data-res', 'data-resolution', 'title'].map(attr));
      if (sources.length >= 32) break;
    }
    // Video.js also supports a JSON configuration in data-setup.
    const setup = video.getAttribute('data-setup');
    if (setup && setup.length <= 64 * 1024) {
      try {
        const list = JSON.parse(setup)?.sources;
        if (Array.isArray(list)) for (const s of list.slice(0, 32)) {
          if (s && !s.drm && !s.keySystems) add(s.src, s.type, [s.height, s.size, s.res, s.label, s.quality]);
        }
      } catch {} // A malformed configuration must not hide normal <source> tags.
    }
    return {
      current: video.currentSrc || video.src || '',
      width: video.videoWidth || null, height: video.videoHeight || null,
      duration: Number.isFinite(video.duration) ? video.duration : null,
      protected: !!video.mediaKeys, sources,
    };
  }
  const videos = document.querySelectorAll('video');
  const players = readPlayers ? Array.from(videos).slice(0, 24).map(playerInfo) : [];
  if (window !== window.top) return { players };
  const meta = sel => document.querySelector(sel)?.getAttribute('content') || null;
  const sel = {};
  for (const s of selectors || []) {
    try {
      sel[s] = document.querySelector(s)?.textContent?.trim().replace(/\s+/g, ' ').slice(0, 300) || null;
    } catch {
      sel[s] = null;
    }
  }
  return {
    title: document.title,
    og_title: meta('meta[property="og:title"]'),
    og_image: absolute(meta('meta[property="og:image"]') || meta('meta[name="twitter:image"]') || meta('meta[property="og:image:url"]')),
    posters: [...videos].map(v => absolute(v.getAttribute('poster'))).filter(Boolean).slice(0, 5),
    icon: absolute(document.querySelector('link[rel~="icon"]')?.getAttribute('href')),
    selectors: sel, videos: videos.length, players,
  };
}

// Only for an explicit "Find qualities". Runs in the page world, with no
// extension data or privileges. Read the current item's public APIs only.
export function playerSourceLists() {
  const lists = [];
  const collect = sources => {
    if (!Array.isArray(sources) || lists.length >= 24) return;
    const list = [];
    for (const s of sources.slice(0, 32)) {
      const src = s?.src || s?.file;
      if (typeof src !== 'string' || !src.trim() || src.length > 8192 || s.drm || s.keySystems) continue;
      try {
        const url = new URL(src, document.baseURI).href;
        const labels = [s.height, s.size, s.res, s.label, s.quality].filter(Boolean).map(v => String(v).slice(0, 64));
        list.push({ url, type: String(s.type || '').slice(0, 80), labels });
      } catch {}
    }
    if (list.length > 1) lists.push(list);
  };
  try {
    for (const p of Object.values(window.videojs?.getPlayers?.() || {}).slice(0, 24)) {
      try {
        const current = p?.currentSources?.();
        if (current?.length > 1) collect(current);
        else if (!current?.[0]?.drm && !current?.[0]?.keySystems) {
          // Video.js 8 can replace a relative source list with the one
          // absolute URL now playing. The original options retain the list.
          // Detection still requires an exact match with this video's URL.
          const options = p?.options?.();
          if (!options?.drm && !options?.keySystems) collect(options?.sources);
        }
      } catch {}
    }
  } catch {}
  if (typeof window.jwplayer === 'function') {
    const ids = [...document.querySelectorAll('.jwplayer[id]')].slice(0, 24).map(el => el.id);
    for (const id of ids.length ? ids : [undefined]) {
      try {
        const item = window.jwplayer(id)?.getPlaylistItem?.();
        if (item && !item.drm) collect(item.allSources || item.sources);
      } catch {}
    }
  }
  return lists;
}

export function sourceHeight(labels) {
  if (!Array.isArray(labels)) return null;
  for (const value of labels.slice(0, 10)) {
    if (typeof value !== 'string' && typeof value !== 'number') continue;
    const label = String(value).slice(0, 64).trim();
    const match = /^(\d{2,4})$/.exec(label) || /(?:^|[^a-z\d])(?:\d{2,5}\s*x\s*(\d{2,4})|(\d{2,4})p(?:\d{2,3})?)(?=$|[^a-z\d])/i.exec(label);
    const height = Number(match?.[1] || match?.[2]);
    if (height >= 90 && height <= 8640) return height;
  }
  return null;
}

// A resolution marker in a published URL is a hint, never a template for new
// URLs. Bare numbers in filenames are commonly IDs or dates.
export function urlHeight(url) {
  const u = new URL(url);
  const explicit = /(?:^|[^a-z0-9])(?:\d{2,5}x(\d{2,4})|(\d{2,4})p(?:\d{2,3})?)(?=$|[^a-z0-9])/i.exec(u.pathname);
  const query = /[?&](?:height|quality|res|resolution)=(?:\d{2,5}x)?(\d{2,4})p?(?:&|$)/i.exec(u.search);
  const h = Number(explicit?.[1] || explicit?.[2] || query?.[1]);
  return h >= 90 && h <= 8640 ? h : null;
}
