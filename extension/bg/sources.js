// Injected with chrome.scripting in the extension's isolated world. Keep this
// function self-contained. Read the player's declarations without changing src,
// starting playback or requesting any of its other files.
export function collectPageInfo(selectors, readPlayers, scan = false, resourcesSince = 0) {
  const absolute = value => {
    try {
      return value ? new URL(value, document.baseURI).href : null;
    } catch {
      return null;
    }
  };
  const hashRoute = /^#!?(\/(?!\/)[^?]*)(\?.*)?$/;
  const web = value => {
    if (typeof value !== 'string' || value.length > 8192 || !value.trim()) return null;
    if (value.trimStart().startsWith('#') && !hashRoute.test(value.trim())) return null;
    try {
      const url = new URL(value, document.baseURI);
      if (/^https?:$/.test(url.protocol) && !url.username && !url.password && url.href.length <= 8192) return url.href;
    } catch {}
    return null;
  };
  const videoFile = /\.(?:mp4|m4v|webm|mkv|mov|flv|avi|wmv|3gp|ogv|m3u8?|mpd)$/i;
  const mediaType = /^(?:video\/|(?:application|audio)\/(?:vnd\.apple\.|x-)?mpegurl|application\/dash\+xml)/i;
  const playerType = /^video\/(?:x-)?(?:youtube|vimeo)(?:;|$)/i;
  const mediaHost = /^(?:media-player|video-player|mux-player|(?:mux|hls|dash|shaka|videojs)-video)$/;
  const isMedia = (url, type) => videoFile.test(url.split(/[?#]/, 1)[0]) || (typeof type === 'string' && mediaType.test(type));
  const aliases = new Map([['hls', 'application/vnd.apple.mpegurl'], ['m3u8', 'application/vnd.apple.mpegurl'],
    ['dash', 'application/dash+xml'], ['mpd', 'application/dash+xml'], ['mp4', 'video/mp4'], ['webm', 'video/webm']]);
  const sourceType = type => typeof type === 'string' ? aliases.get(type.slice(0, 80).toLowerCase()) || type : '';
  const title = value => typeof value === 'string' ? value.slice(0, 300).trim().replace(/\s+/g, ' ') : '';
  let jsonBudget = 512 * 1024;
  function parseConfig(text) {
    if (!text || text.length > 192 * 1024 || text.length > jsonBudget) return;
    jsonBudget -= text.length;
    try { return JSON.parse(text); } catch {} // A malformed widget must not hide other players.
  }
  function add(sources, src, type, labels = []) {
    if (!src || typeof src !== 'string' || src.length > 8192 || sources.length >= 32) return;
    const url = scan ? web(src) : absolute(src);
    if (!url || !/^https?:/i.test(url)) return;
    const hints = labels.filter(v => v && ['string', 'number'].includes(typeof v)).map(s => String(s).slice(0, 64));
    const mime = typeof type === 'string' ? type.slice(0, 80) : '';
    const known = scan && sources.find(s => s.url === url);
    if (known) {
      known.type ||= mime;
      known.labels = [...new Set([...known.labels, ...hints])].slice(0, 10);
    } else sources.push({ url, type: mime, labels: hints });
  }
  const excluded = s => s.drm || s.keySystems || s.contentProtection || s.encrypted || s.has_drm ||
    s.isAd || s.type === 'ad' || s.isPreview || s.isTrailer || s.videoOnly || s.audioOnly || s.hasAudio === false;
  function configured(sources, list, requireMedia = false) {
    if (!list || excluded(list)) return;
    const append = (item, quality) => {
      if (!item || excluded(item)) return;
      const src = typeof item === 'string' ? item : item.src || item.file || item.videoUrl || item.video_url || item.contentUrl || item.contentURL || item.url;
      const mime = sourceType(item.type || item.encodingFormat || item.mimeType || item.mime || item.format);
      if ((requireMedia || quality) && (typeof src !== 'string' || !isMedia(src, mime))) return;
      add(sources, src, mime, [item.height?.value ?? item.height, item.size, item.res, item.label, item.quality, item.resolution, quality]);
    };
    if (Array.isArray(list)) {
      for (const item of list.slice(0, 32)) append(item);
      return;
    }
    append(list);
    // A quality map is one player. Ignore unrelated properties such as ads
    // and posters even if they happen to point at video files.
    if (typeof list === 'object') {
      for (const key of Object.keys(list).slice(0, 32)) {
        if (/^(?:\d{3,4}p?|sd|hd|fhd|uhd|[248]k|original|source)$/i.test(key)) append(list[key], key);
      }
    }
  }
  function declared(sources, element, child = false) {
    const attr = name => element.getAttribute(name);
    // A video element's height is often its layout size. A source's height describes the file.
    const labels = ['size', 'res', 'label', 'data-quality', 'data-height', 'data-res', 'data-resolution', 'data-size', 'data-label', 'title'].map(attr);
    if (child) labels.unshift(attr('height'));
    const mime = sourceType(attr('type') || attr('data-type'));
    const protocol = /^(hls|dash)-video$/.exec(element.localName)?.[1];
    for (const key of ['src', 'data-src', 'data-video-src', 'data-source', 'data-lazy-src', 'data-original', 'data-video-url', 'data-file']) {
      const value = attr(key);
      if (protocol && (!value || !/[/.?]/.test(value) || /\.(?:html?|json|jpe?g|png|webp|ts|m4s)(?:[?#]|$)/i.test(value))) continue;
      add(sources, value, mime || aliases.get(protocol), labels);
    }
    for (const type of ['hls', 'dash', 'mp4']) {
      const src = attr('data-' + type);
      if (src && /[/.?]/.test(src)) add(sources, src, aliases.get(type), labels);
    }
  }
  function playerInfo(video) {
    const sources = [];
    if (scan) declared(sources, video);
    let count = 0;
    for (const source of video.querySelectorAll(video.localName === 'media-player'
      ? ':scope > source, :scope > media-provider > source' : ':scope > source')) {
      if (scan && ++count > 32) break;
      const attr = name => source.getAttribute(name);
      if (scan) declared(sources, source, true);
      else add(sources, attr('src') || attr('data-src') || attr('data-video-src') || attr('data-source'), attr('type'),
        ['size', 'res', 'label', 'height', 'data-quality', 'data-height', 'data-res', 'data-resolution', 'title'].map(attr));
      if (sources.length >= 32) break;
    }
    // Video.js also supports a JSON configuration in data-setup.
    const setup = video.getAttribute('data-setup');
    const config = scan && parseConfig(setup);
    if (scan) {
      if (!config?.drm && !config?.keySystems) configured(sources, config?.sources);
      configured(sources, parseConfig(video.getAttribute('data-sources')));
      configured(sources, parseConfig(video.getAttribute('data-qualities')), true);
    } else if (setup && setup.length <= 64 * 1024) {
      try {
        const list = JSON.parse(setup)?.sources;
        if (Array.isArray(list)) for (const s of list.slice(0, 32)) {
          if (s && !s.drm && !s.keySystems) add(sources, s.src, s.type, [s.height, s.size, s.res, s.label, s.quality]);
        }
      } catch {} // A malformed configuration must not hide normal <source> tags.
    }
    const current = scan ? web(video.currentSrc) || '' : video.currentSrc || video.src || '';
    const src = video.currentSrc || video.src || '';
    const isTweetVideo = current.startsWith('https://video.twimg.com/tweet_video/');
    return {
      current,
      ...(scan ? {
        // A blob identifies an attached MediaSource but is never a download URL.
        // Mirror this order in the separately injected playerSourceLists.
        ...(typeof src === 'string' && src.startsWith('blob:') && src.length < 1024 ? { blob: src } : {}),
        playerId: (video.closest('.video-js[id], .jwplayer[id]')?.id || video.id ||
          (typeof src === 'string' && src.startsWith('blob:') && src) ||
          video.closest('.plyr[id], .dplayer[id], .artplayer-app[id], .flowplayer[id], [data-shaka-player-container][id]')?.id || '').slice(0, 160),
        title: title(video.getAttribute('title') || video.getAttribute('aria-label') || config?.title),
        poster: web(video.getAttribute('poster') || video.getAttribute('data-poster') || config?.poster),
      } : {}),
      ...(isTweetVideo ? {
        poster: scan ? web(video.poster) : video.poster,
        post: video.closest('article')?.querySelector('time')?.closest('a')?.href,
      } : {}),
      width: video.videoWidth || null, height: video.videoHeight || null,
      duration: Number.isFinite(video.duration) ? video.duration : null,
      protected: !!(video.mediaKeys || config?.drm || config?.keySystems || config?.contentProtection ||
        (scan && ['data-drm', 'data-protected', 'data-key-systems', 'drm-token'].some(key => video.hasAttribute(key)))), sources,
    };
  }
  // The explicit scan also runs in frames with no observed requests. Keep real
  // players ahead of synthetic groups and single-URL hints, regardless of DOM order.
  function scanFrame() {
    const frameUrl = document.location.href;
    const actual = [], hosts = [], widgets = [], groups = [], hints = new Map(), links = new Map();
    const roots = [document], configs = [], inline = [], anchors = [], meta = [], items = new Map();
    let nodes = 24000;
    for (const root of roots) {
      // Stop walking large feeds instead of materialising a list of every element.
      const walker = document.createTreeWalker(root, 1); // SHOW_ELEMENT
      let el;
      while (nodes-- > 0 && (el = walker.nextNode())) {
        const tag = el.localName;
        if (el.shadowRoot && roots.length < 32) roots.push(el.shadowRoot);
        if (tag === 'video' || tag === 'video-js') {
          if (actual.length < 48) actual.push(playerInfo(el));
        } else if (mediaHost.test(tag) && el.getAttribute('view-type') !== 'audio') {
          if (hosts.length < 48) hosts.push(el);
        } else if (widgets.length < 48 && tag !== 'source' &&
            (el.hasAttribute('data-hls') || el.hasAttribute('data-dash') || el.hasAttribute('data-mp4') ||
              (el.id && /(?:^|\s)(?:jwplayer|video-js)(?:\s|$)/.test(el.getAttribute('class'))))) {
          widgets.push(el);
        } else if (tag === 'script' && /^application\/(?:ld\+)?json(?:\s*;|$)/i.test(el.type)) {
          if (configs.length < 64) configs.push(el);
        } else if (tag === 'script' && !el.hasAttribute('src') &&
            (!el.type || /^(?:module|(?:text|application)\/javascript)(?:\s*;|$)/i.test(el.type))) {
          if (inline.length < 64) inline.push(el);
        } else if (el.hasAttribute('data-setup') || el.hasAttribute('data-sources')) {
          if (configs.length < 64) configs.push(el);
        }
        if (tag === 'meta' && meta.length < 256) meta.push(el);
        if (anchors.length < 1500 && !['video', 'video-js', 'source'].includes(tag) &&
            (['a', 'link', 'iframe', 'object', 'embed'].includes(tag) ||
             el.hasAttribute('data-video-url') || el.hasAttribute('data-video-src'))) anchors.push(el);
        const prop = el.getAttribute('itemprop')?.toLowerCase();
        if (prop && /^(?:contenturl|embedurl|name|thumbnailurl|encodingformat|height)$/.test(prop)) {
          const scope = el.closest('[itemtype*="VideoObject" i]');
          if (!scope || (!items.has(scope) && items.size >= 48)) continue;
          if (!items.has(scope)) items.set(scope, {});
          const value = el.getAttribute('content') || el.getAttribute('href') || el.getAttribute('src') || el.textContent;
          if (value && value.length <= 8192) items.get(scope)[prop] = value;
        }
      }
    }
    // A custom host can be the only source before its provider mounts. If
    // its URL already belongs to a native player, enrich that card instead.
    for (const el of hosts) {
      if (actual.length >= 48) break;
      const host = playerInfo(el);
      if (host.sources.some(s => actual.some(p => p.current === s.url || p.sources.some(v => v.url === s.url)))) host.metadata = true;
      actual.push(host);
    }
    // Before mounting the <video>, a player may already expose a playlist
    // or an ID matching its public API. Avoid duplicating mounted players.
    for (const el of widgets) {
      if (actual.length >= 48) break;
      if (el.querySelector('video, video-js')) {
        if (configs.length < 64 && (el.hasAttribute('data-setup') || el.hasAttribute('data-sources'))) configs.unshift(el);
        continue;
      }
      const player = playerInfo(el);
      if (player.sources.length || player.playerId) actual.push(player);
    }
    // A watch path can also be the prefix of an account or editing action.
    // Inspect the route and query without rewriting signed URLs or titles.
    const action = /^(?:log[-_]?(?:in|out)|sign[-_]?(?:up|in|out)|register|accounts?|settings|billing|edit|update|delete|destroy|remove|unsubscribe|subscribe|purchase|checkout|report)(?:\.(?:php|html?|aspx?))?$/i;
    const promotion = /\b(?:ads?|adserver|adservice|advert(?:ising|isement)?|sponsor(?:ed)?|banner|analytics|tracking|preroll)\b/i;
    const unrelatedFrame = s => promotion.test(s) || /\b(?:recommendations|related|preview)\b/i.test(s);
    function unsafeRoute(target, embedded) {
      const route = hashRoute.exec(target.hash);
      if (promotion.test(target.hostname) || route?.[1].includes('\\')) return true;
      const routes = route ? [target, new URL(route[1] + (route[2] || ''), target)] : [target];
      for (const { pathname, searchParams } of routes) {
        let path;
        try { path = decodeURIComponent(pathname); } catch { return true; }
        if ((embedded && unrelatedFrame(path.replaceAll('_', ' '))) ||
            path.split(/[\/\\;]/).some(part => action.test(part) || /^(?:ads?|advertisements?|preroll|tracking)$/i.test(part))) return true;
        for (const [key, value] of searchParams) {
          if (action.test(key) || /^redirect(?:_?ur[il])?$/i.test(key) ||
              (/^_?method$/i.test(key) && !/^get$/i.test(value)) ||
              (/^(?:action|do|cmd|operation)$/i.test(key) && !/^(?:watch|play|show|view|stream|embed|video)$/i.test(value))) return true;
        }
      }
      return false;
    }
    function candidate(value, name, type = '', height = null, kind = '') {
      const url = web(value);
      if (!url || url === frameUrl) return;
      const target = new URL(url);
      if ((kind || playerType.test(type)) && unsafeRoute(target, kind === 'embed')) return;
      if (playerType.test(type)) kind = 'embed';
      else if (isMedia(url, type)) {
        if (hints.size >= 96 || hints.has(url)) return;
        const sources = [];
        add(sources, url, type, [height, /\d+p\b/i.test(name) && name]);
        hints.set(url, { current: '', sources, title: title(name), protected: false, hint: true });
        return;
      }
      if (kind && links.size < 64 && !links.has(url) &&
          !/\.(?:avif|gif|jpe?g|png|svg|webp|mp3|wav|pdf|vtt|m4s|ts)$/i.test(target.pathname)) {
        links.set(url, { url, title: title(name), embed: kind === 'embed' });
      }
      return links.get(url);
    }
    const sourceKeys = ['sources', 'streams', 'qualities', 'mediaDefinitions', 'videoSources', 'renditions', 'video_versions'];
    function group(data, videoObject = false) {
      if (!data || data.drm || data.keySystems || groups.length >= 64) return;
      const sources = [];
      for (const key of sourceKeys) configured(sources, data[key], true);
      configured(sources, [
        { src: data.hlsUrl || data.hls_url, type: 'hls' },
        { src: data.dashUrl || data.dash_url, type: 'dash' },
        data.videoUrl || data.video_url,
      ], true);
      const name = title(data.name || data.title);
      if (videoObject) {
        configured(sources, { src: data.contentUrl || data.contentURL, type: data.encodingFormat, height: data.height });
        configured(sources, data.encoding || data.encodings);
        candidate(data.embedUrl, name, '', null, 'embed');
      }
      const image = data.thumbnailUrl || data.poster || data.image;
      if (sources.length) groups.push({
        current: '', sources, protected: false, metadata: true, title: name, poster: web(Array.isArray(image) ? image[0] : image),
        ...(sources.length === 1 ? { hint: true } : {}),
      });
    }
    for (const item of items.values()) {
      group({ contentUrl: item.contenturl, embedUrl: item.embedurl, encodingFormat: item.encodingformat,
        name: item.name, height: item.height, thumbnailUrl: item.thumbnailurl }, true);
    }
    // Parse data, never evaluate scripts. Only trust a contentUrl in a VideoObject
    // or source lists carrying video MIME types or media filenames.
    let fields = 3000;
    const unrelated = /^(?:ads?$|advert|sponsor|preroll|analytics|tracking|recommend|related|suggest|trailer|preview|teaser|upnext|history|watchhistory|watchlater|continuewatching|inbox|notification|messages?|account|personal|profile|favorites?|bookmarks?|comments?|credentials?|auth$|private|session|headers?|cookies?|user$|me$)/i;
    function visit(data, depth = 0) {
      if (!data || typeof data !== 'object' || depth > 10 || data.drm || data.keySystems || data.contentProtection ||
          data.isAd || data.isPreview || data.isTrailer || fields <= 0) return;
      const kind = data['@type'];
      const video = (Array.isArray(kind) ? kind : [kind]).some(t => typeof t === 'string' && /(?:^|\/)VideoObject$/i.test(t));
      if (video || sourceKeys.some(key => data[key]) ||
          data.hlsUrl || data.hls_url || data.dashUrl || data.dash_url || data.videoUrl || data.video_url) group(data, video);
      for (const key of Object.keys(data)) {
        if (--fields <= 0) break;
        if (!sourceKeys.includes(key) && !unrelated.test(key.replace(/[_-]/g, '')) &&
            !(video && /^(?:encoding|encodings)$/.test(key))) visit(data[key], depth + 1);
      }
    }
    for (const el of configs) {
      if (el.localName === 'script') {
        if ((el.firstChild?.length || 0) <= jsonBudget) visit(parseConfig(el.textContent));
      } else {
        visit(parseConfig(el.getAttribute('data-setup')));
        group({ sources: parseConfig(el.getAttribute('data-sources')), title: el.getAttribute('title') });
      }
    }
    // Some players put strict JSON in inline setup calls or page state.
    // Read complete objects, ignoring braces inside strings. Never run JS.
    let inlineBudget = 512 * 1024, calls = 64;
    // A hidden MediaSource can stall at attach() before a player issues
    // its first playlist request. Accept one explicit literal for an engine
    // constructed by the same setup script. Avoid scanning arbitrary URLs.
    const pending = new Set();
    const idle = actual.length === 1 && !actual[0].protected &&
      !actual[0].sources.some(s => isMedia(s.url, s.type));
    function pendingPlaylist(text) {
      if (!idle || text.length > 65536 || !/\.(?:mpd|m3u8)\b/i.test(text) ||
          !/\b(?:shaka|Hls|dashjs)\b/.test(text) ||
          /(?:widevine|fairplay|playready|keySystems?|clearkey|licenseServer|encrypted|drm|\bads?\b|preroll)/i.test(text)) return;
      // Keep quoted strings atomic. Skip comments and decline templates,
      // regular expressions, malformed quotes and long application bundles.
      const token = /\s+|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|[a-zA-Z_$][\w$]*|./g;
      const parts = [];
      for (const [s] of text.matchAll(token)) {
        if (s === '/' || s === '"' || s === "'" || s === '\x60' || parts.length >= 2048) return;
        if (!/^(?:\s|\/)/.test(s)) parts.push(s);
      }
      const engines = new Map(), constants = new Map();
      const literal = s => /^['"]/.test(s || '') && s.length <= 8194 ? s.slice(1, -1).replace(/\\\//g, '/') : '';
      for (let i = 0; i < parts.length; i++) {
        const name = parts[i];
        if (!/^[a-zA-Z_$][\w$]*$/.test(name)) continue;
        if (parts[i + 1] === '=') {
          const ctor = parts.slice(i + 2, i + 11).join(' ');
          const engine = ctor.startsWith('new shaka . Player (') ? 'shaka' :
            ctor.startsWith('new Hls (') ? 'hls' : ctor.startsWith('dashjs . MediaPlayer ( ) . create (') ? 'dash' : '';
          if (engine) engines.set(name, engine);
          if (parts[i - 1] === 'const' && parts[i + 3] === ';') constants.set(name, literal(parts[i + 2]));
          continue;
        }
        const engine = engines.get(name), method = parts[i + 2];
        if (!engine || parts[i + 1] !== '.' || parts[i + 3] !== '(') continue;
        if (engine === 'shaka' ? method !== 'load' : engine === 'hls' ? method !== 'loadSource' :
            method !== 'attachSource' && method !== 'initialize') continue;
        let arg = i + 4;
        if (method === 'initialize') {
          if (parts[arg + 1] !== ',') continue;
          arg += 2;
        }
        if (![')', ','].includes(parts[arg + 1])) continue;
        const value = literal(parts[arg]) || constants.get(parts[arg]);
        if (!value || value.includes('\\')) continue;
        const url = web(value);
        const path = url && new URL(url).pathname;
        if (path && (engine !== 'dash' && /\.m3u8$/i.test(path) || engine !== 'hls' && /\.mpd$/i.test(path))) pending.add(url);
      }
    }
    const setup = /(?:^|[;\n\r])[ \t]*(?:(?:(?:var|let|const)\s+)?(?:window\.)?(?:(?:video|player)_?(?:data|config|options)?|__INITIAL_STATE__|__NEXT_DATA__|__PLAYER_CONFIG__|__VIDEO_DATA__)\s*=|jwplayer\([^()]{0,256}\)\.setup\(|videojs\([^,]{0,256},)\s*(?=\{)/gi;
    for (const el of inline) {
      if (!inlineBudget || !calls || !jsonBudget || fields <= 0 || groups.length >= 64) break;
      const limit = Math.min(inlineBudget, 192 * 1024);
      if (el.firstChild?.length > limit) continue;
      const text = el.textContent;
      if (!text || text.length > limit) continue;
      inlineBudget -= text.length;
      pendingPlaylist(text);
      setup.lastIndex = 0;
      while (calls && setup.exec(text)) {
        calls--;
        const start = setup.lastIndex;
        let depth = 0, quoted = false;
        while (setup.lastIndex < text.length) {
          const ch = text[setup.lastIndex++];
          if (quoted && ch === '\\') setup.lastIndex++;
          else if (ch === '"') quoted = !quoted;
          else if (!quoted && ch === '{') depth++;
          else if (!quoted && ch === '}' && --depth === 0) break;
        }
        const data = parseConfig(text.slice(start, setup.lastIndex));
        if (data?.file && !data.sources) data.sources = [data.file];
        visit(data);
      }
    }
    if (pending.size === 1 && !groups.length) add(actual[0].sources, [...pending][0], '');
    // Plugins can put a watch page in a source tag with a pseudo MIME type.
    for (const player of [...actual, ...groups]) {
      if (player.protected) continue;
      player.sources = player.sources.filter(s => {
        if (!playerType.test(s.type)) return true;
        candidate(s.url, player.title, s.type);
        return false;
      });
    }
    // Open Graph can describe several videos. Sub-properties belong to the
    // preceding video, and the URL may refer to an HTML player instead of a file.
    const streams = [];
    let og, twitter;
    for (const element of meta) {
      const key = (element.getAttribute('property') || element.getAttribute('name') || '').toLowerCase();
      const value = element.getAttribute('content');
      if (!value || value.length > 8192) continue;
      if (/^og:video(?::url|:secure_url)?$/.test(key)) streams.push(og = { value });
      else if (key === 'og:video:type' && og) og.type = value;
      else if (key === 'og:video:height' && og) og.height = value;
      else if (key === 'twitter:player:stream') streams.push(twitter = { value });
      else if (key === 'twitter:player:stream:content_type' && twitter) twitter.type = value;
      else if (key === 'twitter:player') candidate(value, '', '', null, 'embed');
    }
    for (const s of streams) candidate(s.value, '', s.type, s.height, 'embed');

    function excludedCard(el, embedded) {
      // Inspect the card and its ancestors, including a containing shadow host.
      let parent = el;
      for (let depth = 0; parent && depth < 16; depth++, parent = parent.parentElement || parent.getRootNode?.().host) {
        if (['hidden', 'inert', 'disabled', 'data-ad', 'data-ad-slot', 'data-ad-unit', 'data-paywall'].some(k => parent.hasAttribute(k)) ||
            parent.getAttribute('aria-hidden') === 'true' || parent.getAttribute('aria-disabled') === 'true' ||
            (embedded && /^(?:nav|aside)$/.test(parent.localName))) return true;
        const attr = key => parent.getAttribute(key) || '';
        if (/\b(?:ad[-_](?:slot|unit|banner)|advertisement|sponsored)\b/i.test(attr('class').slice(0, 512))) return true;
        if (parent !== el && !/^(?:a|button|form)$/.test(parent.localName)) continue;
        if (/\bsponsored\b/i.test(attr('rel')) ||
            ['data-method', 'data-turbo-method', 'method'].some(k => attr(k) && !/^get$/i.test(attr(k).trim())) ||
            ['data-confirm', 'data-turbo-confirm', 'formaction', 'hx-post', 'hx-delete', 'hx-put', 'hx-patch'].some(k => parent.hasAttribute(k)) ||
            attr('data-action').slice(0, 512).split(/[\s#.:_-]/).some(part => action.test(part))) return true;
      }
      return false;
    }
    for (const el of anchors) {
      const tag = el.localName;
      const attr = key => el.getAttribute(key);
      const embedded = tag === 'iframe' || tag === 'embed' || tag === 'object';
      if (tag !== 'link' && excludedCard(el, embedded)) continue;
      const name = title(attr('title') || attr('aria-label') || (tag === 'a' && el.textContent)) ||
        (tag === 'a' ? title(el.querySelector('img[alt]')?.alt) : '');
      const tokens = [attr('class'), attr('id'), name].join(' ').replaceAll('_', ' ');
      let box;
      if (embedded) {
        if (unrelatedFrame(tokens) || el.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) === false) continue;
        box = el.getBoundingClientRect?.();
        if (box && (box.width < 16 || box.height < 9)) continue;
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility !== 'visible' || style.opacity === '0') continue;
      }
      const type = attr('type') || '';
      const videoSrc = attr('data-video-url') || attr('data-video-src');
      const src = tag === 'a' || tag === 'link' ? attr('href') : attr('data-src') || attr('data-lazy-src') || attr('src') || attr('data');
      const url = web(src);
      if (videoSrc && url && unsafeRoute(new URL(url), embedded)) continue;
      if (videoSrc) candidate(videoSrc, name, type, null, 'embed');
      if (!url || (!embedded && tag !== 'a' && tag !== 'link')) continue;
      if (tag === 'link' && !/\bpreload\b/i.test(attr('rel')) && !mediaType.test(type)) continue;
      if (isMedia(url, type)) {
        candidate(url, name, type, attr('data-quality') || attr('data-height'));
        continue;
      }
      if (tag === 'link') continue;
      const target = new URL(url);
      const route = hashRoute.exec(target.hash);
      const path = route ? route[1] : target.pathname;
      const query = route ? route[2] : target.search;
      // A collection directory can also contain ordinary pages. For plural
      // paths require an ID or slug, or let the card markup below qualify it.
      const slug = /\/(?:clips|videos|reels)\/([^/]+)\/?$/i.exec(path)?.[1] || '';
      const watch = /\/(?:watch|video|embed|player|play|clip|shorts|reel)\/[^/]/i.test(path) ||
        /[\d_-]/.test(slug) ||
        (/\/(?:watch|videos?|view_video|embed|player|play)(?:\.php)?\/?$/i.test(path) && /[?&](?:v|id|video_id|viewkey)=[^&]/i.test(query)) ||
        (/(^|\.)youtu\.be$/i.test(target.hostname) && /^\/[\w-]{11}\/?$/.test(target.pathname)) ||
        (/(^|\.)vimeo\.com$/i.test(target.hostname) && /^\/\d+\/?$/.test(target.pathname));
      const cue = /\b(?:video|player|watch|play)\b/i.test(tokens);
      const player = tag === 'a'
        ? el.querySelector('video, [itemprop="duration"], [class~="duration" i], [class*="video-duration" i], [class*="play-icon" i]') ||
          (el.querySelector('img, picture') && (cue || /\b\d{1,3}:[0-5]\d\b/.test(name) || el.closest('[class*="video-card" i], [class*="video-thumb" i]')))
        : cue || /^(?:player|embed)\./i.test(target.hostname) || el.hasAttribute('allowfullscreen') ||
          /\b(?:autoplay|fullscreen|picture-in-picture)\b/i.test(attr('allow'));
      const link = (watch || player) && candidate(url, name, '', null, tag === 'a' ? 'watch' : 'embed');
      if (tag === 'iframe' && link && box && box.width >= 160 && box.height >= 90 &&
          (watch || cue || /^(?:player|embed)\./i.test(target.hostname) || /\b(?:autoplay|picture-in-picture)\b/i.test(attr('allow')))) {
        link.embed = true;
        if (web(attr('src')) === url) link.mounted = true;
        else if (!attr('src') || attr('src') === 'about:blank') link.lazy = true;
      }
    }
    // Resource timing can retain a cached master missed by webRequest. Fetch
    // and XHR also carry stream fragments, and a video initiator may be a poster.
    for (const entry of (window.performance?.getEntriesByType('resource') || []).slice(-300)) {
      const { initiatorType: kind, responseStatus: status } = entry;
      if ((status && status !== 200 && status !== 206) || window.performance.timeOrigin + entry.startTime < resourcesSince) continue;
      if (!['video', 'fetch', 'xmlhttprequest', 'link'].includes(kind)) continue;
      const url = web(entry.name);
      if (!url) continue;
      const { pathname, search } = new URL(url);
      const type = typeof entry.contentType === 'string' ? entry.contentType.slice(0, 100).split(';')[0].trim().toLowerCase() : '';
      if (/^(?:text\/html|image\/|application\/(?:json|javascript)|video\/(?:mp2t|iso\.segment))/.test(type) ||
          /\.(?:html?|json|js|css|jpe?g|png|svg|webp|ts|m4s|m4f|cmfv|cmfa|aac|vtt|srt)$/i.test(pathname) ||
          /\/(?:ads?|preroll|init|(?:seg(?:ment)?|frag(?:ment)?|chunk)[-_]?\d+)(?:[./_-]|$)/i.test(pathname) ||
          /[?&](?:range|bytestart|byteend)=/i.test(search)) continue;
      // An opaque response can confirm a filename, but only use a MIME
      // override for a successful response from the expected initiator.
      const typed = status === 200 || status === 206;
      if (typed && kind === 'video' && /^video\/(?:mp4|webm|quicktime|x-m4v|x-matroska|x-flv|x-msvideo|x-ms-wmv|3gpp|ogg)$/.test(type)) {
        candidate(url, '', type);
      } else if (typed && (kind === 'fetch' || kind === 'xmlhttprequest') &&
          /^(?:application\/(?:dash\+xml|vnd\.apple\.mpegurl|x-mpegurl|mpegurl)|audio\/(?:x-)?mpegurl)$/.test(type)) {
        candidate(url, '', type);
      } else if (kind === 'video' ? isMedia(url) : /\.(?:m3u8?|mpd)$/i.test(pathname)) candidate(url);
    }
    // Bound the result per frame even on pages full of long signed URLs.
    let budget = 320 * 1024;
    const players = [];
    for (const p of [...actual, ...groups, ...hints.values()]) {
      const cost = JSON.stringify(p).length;
      if (cost > budget) continue;
      players.push(p);
      budget -= cost;
    }
    const list = [];
    for (const link of links.values()) {
      budget -= link.url.length + link.title.length;
      if (budget < 0) break;
      list.push(link);
    }
    return { frameUrl, players, links: list, limited: nodes <= 0 || budget < 0 || players.length < actual.length + groups.length + hints.size };
  }
  const videos = document.querySelectorAll('video');
  const info = scan ? scanFrame() : { players: readPlayers ? Array.from(videos).slice(0, 24).map(playerInfo) : [] };
  if (window !== window.top) return info;
  const meta = sel => document.querySelector(sel)?.getAttribute('content') || null;
  const sel = {};
  for (const s of selectors || []) {
    try {
      sel[s] = document.querySelector(s)?.textContent?.trim().replace(/\s+/g, ' ').slice(0, 300) || null;
    } catch {
      sel[s] = null;
    }
  }
  const resolve = scan ? web : absolute;
  const posters = scan ? Array.prototype.slice.call(videos, 0, 48) : [...videos];
  const ogTitle = meta('meta[property="og:title"]');
  return {
    title: scan ? title(document.title) : document.title,
    og_title: scan ? title(ogTitle) : ogTitle,
    og_image: resolve(meta('meta[property="og:image"]') || meta('meta[name="twitter:image"]') || meta('meta[property="og:image:url"]')),
    posters: posters.map(v => resolve(v.getAttribute('poster'))).filter(Boolean).slice(0, 5),
    icon: resolve(document.querySelector('link[rel~="icon"]')?.getAttribute('href')),
    selectors: sel, videos: videos.length, ...info,
  };
}

// Only for an explicit page or quality scan. Runs in the page world, with no
// extension data or privileges. Read the current item's public APIs only.
export function playerSourceLists() {
  const lists = [];
  let remaining = 320 * 1024;
  // Only read data properties from arbitrary configuration and source objects.
  // A plugin can use a callback or accessor in place of a published URL.
  const own = (obj, key) => obj != null ? Object.getOwnPropertyDescriptor(obj, key)?.value : undefined;
  const restricted = s => s && typeof s === 'object' &&
    (['drm', 'keySystems', 'has_drm', 'encrypted', 'contentProtection', 'isAd', 'isPreview',
      'isTrailer', 'videoOnly', 'audioOnly', 'isAudioOnly'].some(key => own(s, key)) ||
     own(s, 'type') === 'ad' || own(s, 'hasAudio') === false || own(s, 'acodec') === 'none' || own(s, 'vcodec') === 'none');
  const entries = list => Array.isArray(list) ?
    Array.from({ length: Math.min(list.length, 32) }, (_, i) => own(list, i)) : [];
  const address = s => typeof s === 'string' ? s :
    own(s, 'src') || own(s, 'file') || own(s, 'url') || own(s, 'videoUrl') || own(s, 'video_url');
  const formatOf = s => own(s, 'type') || own(s, 'mimeType') || own(s, 'mime') || own(s, 'format');
  function choices(value) {
    if (!value || typeof value !== 'object' || restricted(value)) return [];
    if (Array.isArray(value)) return value;
    const mapped = [];
    let count = 0;
    for (const key in value) {
      if (++count > 32 || mapped.length >= 32) break;
      if (!/^(?:\d{3,4}p?|sd|hd|fhd|uhd|[248]k|original|source)$/i.test(key)) continue;
      const row = own(value, key);
      for (const s of (Array.isArray(row) ? entries(row) : [row])) {
        if (!restricted(s)) mapped.push({ src: address(s), type: formatOf(s), label: key });
        if (mapped.length >= 32) break;
      }
    }
    return mapped;
  }
  const collect = (sources, id, bound = false) => {
    if (!Array.isArray(sources) || lists.length >= 24 || remaining <= 0) return;
    const list = [];
    for (const s of entries(sources)) {
      try {
        const src = address(s);
        if (typeof src !== 'string' || src.length > 8192 || !/[/.?]/.test(src) || /^[#?]/.test(src.trimStart()) || restricted(s)) continue;
        const url = new URL(src, document.baseURI);
        if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.href.length > 8192) continue;
        // Check decoded route names without rewriting the signed URL.
        let path = url.pathname, query = url.search;
        try { path = decodeURIComponent(path); query = decodeURIComponent(query); } catch {}
        if (/(?:^|\.)ads?\./i.test(url.hostname) ||
            /\.(?:jpg|jpeg|png|svg|webp|ts|m4s|aac|vtt|srt|html?|json)$/i.test(path) ||
            /\/(?:ads?|preroll|analytics|telemetry|tracking|log(?:in|out)|sign(?:in|out)|subscribe|unsubscribe|account|settings|delete|init|(?:seg(?:ment)?|frag(?:ment)?|chunk)[-_]?\d+)(?:[./_-]|$)/i.test(path) ||
            /\/(?:watch|player|embed|graphql)\/?$/i.test(path) ||
            /[?&](?:range|bytestart|byteend|redirect(?:_uri)?)=/i.test(query)) continue;
        const format = formatOf(s);
        const type = typeof format === 'string' ? format.slice(0, 80) : '';
        if (/^(?:audio\/(?!(?:x-)?mpegurl)|text\/|image\/|video\/(?:youtube|vimeo|mp2t|iso\.segment))/i.test(type)) continue;
        if (!/\.(?:mp4|m4v|webm|mkv|mov|flv|avi|wmv|3gp|ogv|m3u8?|mpd)$/i.test(url.pathname) &&
            !/^(?:video\/|(?:application|audio)\/(?:vnd\.apple\.|x-)?mpegurl|application\/dash\+xml|(?:hls|dash|m3u8|mpd|mp4|webm)$)/i.test(type)) continue;
        const labels = ['height', 'size', 'res', 'label', 'quality', 'resolution', 'qualityLabel', 'definition', 'name', 'html'].map(k => own(s, k))
          .filter(v => v && ['string', 'number'].includes(typeof v)).map(v => String(v).slice(0, 64));
        const prev = list.find(v => v.url === url.href);
        if (prev) prev.labels = [...new Set([...prev.labels, ...labels])].slice(0, 10);
        else {
          const item = { url: url.href, type, labels, playerId: id?.slice(0, 160) };
          remaining -= JSON.stringify(item).length;
          if (remaining < 0) break;
          list.push(item);
        }
      } catch {}
    }
    if (list.length) {
      if (bound) list[0].bound = true;
      lists.push(list);
    }
    return list.length;
  };
  const seen = new Set(), registered = new Set();
  function readVideoJs(p, id, attached = false) {
    const current = p.currentSources?.();
    if (current?.length > 1 && !attached) return collect(current, id);
    if (restricted(own(current, 0))) return;
    // Video.js 8 can replace a relative source list with the one absolute
    // URL now playing. The original options retain the list.
    const options = p.options?.();
    if (restricted(options) || (attached && entries(current).some(restricted))) return;
    if (current?.length > 1) return collect(current, id);
    const sources = own(options, 'sources');
    if (collect(sources?.length ? sources : current, id) || entries(sources).some(restricted)) return;
    // VHS may assign a synthetic main.uri equal to the page itself for
    // a single media playlist. Child playlists can omit separate audio.
    const main = p.tech?.()?.vhs?.playlists?.main;
    const uri = own(main, 'uri') || own(main, 'resolvedUri');
    if (typeof uri !== 'string' || uri.length > 8192 || restricted(main) || entries(own(main, 'playlists')).some(restricted)) return;
    const url = new URL(uri, document.baseURI);
    if (url.href !== document.location?.href && /\.(?:m3u8|mpd)$/i.test(url.pathname)) collect([uri], id);
  }
  try {
    const registry = window.videojs?.getPlayers?.() || {};
    for (const id of Object.keys(registry).slice(0, 24)) {
      try {
        const p = own(registry, id);
        if (!p) continue;
        registered.add(id);
        if (seen.has(p)) continue;
        seen.add(p);
        readVideoJs(p, id);
      } catch {}
    }
  } catch {}
  if (typeof window.jwplayer === 'function') {
    const ids = Array.prototype.slice.call(document.querySelectorAll('.jwplayer[id]'), 0, 24).map(el => el.id);
    for (const id of ids.length ? ids : [undefined]) {
      try {
        const item = window.jwplayer(id)?.getPlaylistItem?.();
        if (!item || restricted(item)) continue;
        const all = own(item, 'allSources'), current = own(item, 'sources');
        collect(Array.isArray(all) && all.length ? all : Array.isArray(current) && current.length ? current : [item], id);
      } catch {}
    }
  }
  // Only accept an exposed engine when it owns an actual video in this
  // document. Keep the master URL for separate audio and video tracks.
  const videos = new Set(), roots = [document];
  let nodes = 24000;
  // Use the same set of mounted hosts and open roots as the isolated pass.
  for (const root of roots) {
    if (!document.createTreeWalker) {
      for (const el of Array.prototype.slice.call(root.querySelectorAll('video'), 0, 48)) videos.add(el);
      break;
    }
    const walker = document.createTreeWalker(root, 1);
    let el;
    while (nodes-- > 0 && videos.size < 48 && (el = walker.nextNode())) {
      if (el.shadowRoot && roots.length < 32) roots.push(el.shadowRoot);
      if (/^(?:video|media-player|video-player|mux-player|(?:mux|hls|dash|shaka|videojs)-video)$/.test(el.localName)) videos.add(el);
    }
  }
  const protectedElement = el => ['data-drm', 'drm-token', 'data-protected', 'data-key-systems', 'data-ad-slot']
    .some(k => el.hasAttribute?.(k));
  // Module builds may expose no window.videojs. The player stores its own
  // instance on the wrapper. Verify ownership in both directions, ignoring
  // duplicate IDs across shadow roots and wrappers with multiple videos.
  const wrappers = new Map();
  for (const video of videos) {
    try {
      const host = video.localName === 'video' && video.closest?.('.video-js[id]');
      if (!host?.id || host.id.length > 160 || registered.has(host.id)) continue;
      wrappers.set(host.id, wrappers.has(host.id) ? null : { host, video });
    } catch {}
  }
  for (const [id, owner] of wrappers) {
    if (!owner || lists.length >= 24) continue;
    const { host, video } = owner;
    try {
      const p = own(host, 'player');
      if (!p || typeof p !== 'object' || seen.has(p) || !host.isConnected || !video.isConnected ||
          video.mediaKeys || protectedElement(video) || protectedElement(host) || restricted(p)) continue;
      const mounted = host.querySelectorAll('video');
      if (mounted.length !== 1 || mounted[0] !== video || p.isDisposed?.() ||
          p.el?.() !== host || p.id?.() !== id || typeof p.currentSources !== 'function') continue;
      seen.add(p);
      readVideoJs(p, id, true);
    } catch {} // A player may have been disposed while reading its API.
  }
  function inspect(p, owner) {
    if (!p || typeof p !== 'object' || seen.has(p) || lists.length >= 24) return;
    try {
      const shaka = typeof p.getAssetUri === 'function' && typeof p.getMediaElement === 'function';
      const hasSource = typeof p.getSource === 'function' && typeof p.getVideoElement === 'function';
      const video = shaka ? p.getMediaElement() : hasSource ? p.getVideoElement() :
        videos.has(p) ? p : p.media || p.video || (videos.size === 1 && owner);
      if (!videos.has(video) || (owner && video !== owner) || video.mediaKeys || restricted(p) || protectedElement(video)) return;
      seen.add(p);
      const native = video.localName === 'video';
      const src = native ? video.currentSrc || video.src || '' : '';
      const id = video.closest?.('.video-js[id], .jwplayer[id]')?.id || video.id ||
        (src.startsWith('blob:') && src) ||
        video.closest?.('.plyr[id], .dplayer[id], .artplayer-app[id], .flowplayer[id], [data-shaka-player-container][id]')?.id;
      const bound = !id && !src && videos.size === 1 && native &&
        !video.getAttribute?.('src') && !video.querySelector?.('source');
      const publish = sources => collect(sources, id, bound);
      if (shaka) {
        if (p.drmInfo?.() || p.keySystem?.()) return;
        const type = p.getManifestType?.()?.toLowerCase();
        publish([{ src: p.getAssetUri(), type: type === 'dash' || type === 'hls' ? type : '' }]);
      } else if (hasSource) {
        // dash.js returns a URL. Bitmovin exposes a SourceConfig with the
        // available protocols and files for the currently loaded asset.
        const source = p.getSource();
        if (typeof source === 'string') {
          const dash = p === own(window, 'dashPlayer') || p === own(video, 'dashPlayer') || typeof p.getDashMetrics === 'function';
          publish([{ src: source, type: dash ? 'dash' : '' }]);
        } else if (source && !restricted(source)) {
          const progressive = own(source, 'progressive');
          publish([{ src: own(source, 'hls'), type: 'hls' }, { src: own(source, 'dash'), type: 'dash' },
            ...(Array.isArray(progressive) ? entries(progressive) : [progressive])]);
        }
      } else if (p.media === video && (Array.isArray(p.levels) || typeof p.loadSource === 'function')) {
        if (!own(p.config, 'emeEnabled')) publish([{ src: p.url, type: 'hls' }]);
      } else {
        // Flowplayer extends the video itself. Artplayer and DPlayer keep
        // their quality entries on option.quality and options.video.quality.
        const options = own(p, 'options');
        const config = own(p, 'opts') || own(p, 'option') || own(options, 'video') || own(p, 'config') || options;
        if (restricted(config)) return;
        // Numerical menu entries alone do not tell us which file to save.
        for (const data of [p, config, own(p, 'source'), own(p, 'state')]) {
          if (!data || restricted(data)) continue;
          for (const group of [own(data, 'qualities'), own(data, 'quality'), own(own(data, 'quality'), 'options'),
            own(own(data, 'definition'), 'list'), own(data, 'sources'), own(data, 'renditions'), own(data, 'files'),
            own(data, 'streams'), own(data, 'videoSources'), own(data, 'src')]) {
            if (group && publish(choices(group))) return;
          }
        }
        if (p === video) publish([own(config, 'src'), own(p, 'source'), !native && own(p, 'src')]);
        else if (own(video, 'plyr') === p) publish([{ src: p.source, quality: p.quality }, p.download]);
        else if (own(options, 'video') || own(p, 'option')) publish([config]);
      }
    } catch {} // The player may have been detached since the isolated pass.
  }
  for (const key of ['hls', 'dashPlayer', 'shakaPlayer', 'bitmovinPlayer', 'player', 'videoPlayer', 'dp', 'art']) {
    try { inspect(own(window, key)); } catch {}
  }
  for (const key of ['flowplayer', 'Artplayer']) {
    try {
      const instances = window[key]?.instances;
      if (Array.isArray(instances)) for (const p of instances.slice(0, 24)) inspect(p);
    } catch {}
  }
  for (const video of videos) {
    try {
      for (const key of ['plyr', 'player', 'hls', 'dashPlayer', 'shakaPlayer', 'bitmovinPlayer']) inspect(own(video, key), video);
      inspect(video);
      if (video.hasAttribute('data-shaka-player')) inspect(video.ui?.getControls?.()?.getPlayer?.(), video);
    } catch {}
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

// Keep useful player labels without inventing a pixel height for "HD".
export function sourceLabel(labels) {
  if (!Array.isArray(labels)) return null;
  const label = labels.slice(0, 10).find(s => typeof s === 'string' &&
    /^(?:sd|hd|fhd|uhd|full hd|[248]k|original|source|low|medium|high|very high)$/i.test(s.trim()));
  return label?.trim() || null;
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
