// Classic MAIN-world script, installed before the selected page's scripts.
// The timing marker is a routing hint, never an authorization mechanism.
// No extension APIs or messages. Only the worker can request a snapshot for
// an owned tab/document. As with all page APIs, it must validate the result.
(() => {
  const slot = Symbol.for('VideoHelper.mediaScan');
  const late = Symbol.for('VideoHelper.lateScan');
  const timing = performance.getEntriesByType('navigation')[0]?.serverTiming;
  const early = timing?.find(m => m.name === 'vh-media-scan')?.description;
  const tag = globalThis[late] || early;
  if (!tag || !/^[0-9a-f-]{36}$/i.test(tag) || !document.hidden || document.prerendering || globalThis[slot]) return;
  delete globalThis[late];
  let parse, parseInline, stopped = false, protectedPlayer = false, inspected = 0, limited = false;
  const players = [], seen = new Set(), restore = [];
  const scripts = new WeakSet(), literals = [];
  let scriptBudget = 384 * 1024, literalBudget = 48 * 1024;
  const files = new WeakMap(), blobs = [];
  let budget = 128 * 1024;
  const maxBytes = 1024 * 1024;
  const sensitive = /(?:^|[./_-])(?:auth|oauth2?|users?|profile|account|contacts?|login|password|session|tokens?|payments?|billing|comments?|messages?|ads?|analytics|tracking|metrics|drm|licenses?|keys?)(?:[./_-]|$)/i;
  const eligible = (url, type, length, file = false) => {
    if (stopped || protectedPlayer || !document.hidden || !parse || !url || url.length > 8192) return false;
    if ((!file && length > maxBytes) || inspected >= 48 || !budget) { limited = true; return false; }
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol) || u.username || u.password || sensitive.test(u.hostname + u.pathname)) return false;
    if (file) return /^video\/(?:mp4|webm|ogg|quicktime|x-m4v|x-matroska)(?:;|$)/i.test(type);
    if (/(?:^|[+/])(?:json|mpegurl|dash\+xml|vnd\.apple\.mpegurl|x-mpegurl)(?:;|$)/i.test(type)) return true;
    if (type && !/^(?:text\/(?:plain|xml|javascript)|application\/(?:xml|javascript|octet-stream))(?:;|$)/i.test(type)) return false;
    // Some streams have neither a file extension nor a useful MIME type.
    // Outside known playback routes, recognize only playlist magic.
    return /(?:^|[./_-])(?:api|graphql|vod|player|playback|streams?|videos?|media|sources?|config|manifest|playlist|json|mpd|m3u8)(?:[./_-]|$)/i.test(u.pathname)
      ? true : 'manifest';
  };

  function record(value, url, manifestOnly) {
    if (stopped || !document.hidden || protectedPlayer || inspected >= 48) return;
    let groups;
    if (typeof value === 'string') {
      if (value.length > maxBytes) { limited = true; return; }
      // Some HTTP clients receive JSON as text with an anti-XSSI prefix.
      // Strip only that exact line. Never evaluate JSONP or page code.
      const text = value.trimStart().replace(/^\)\]\}',?\r?\n\s*/, '');
      const type = /^#EXTM3U[ \t]*[\r\n]/.test(text) && /^#EXT(?:INF|-X-)/m.test(text) ? 'hls' :
        /^(?:<\?xml[^>]*>\s*)?<MPD[\s>]/i.test(text) ? 'dash' : '';
      if (type) groups = [{ metadata: true, master: type === 'hls' && /^#EXT-X-STREAM-INF:/m.test(text),
        sources: [{ url, type, labels: [] }] }];
      else if (manifestOnly) return;
      else if (/^[{[]/.test(text)) value = JSON.parse(text);
      else return;
    }
    if (!groups && (manifestOnly || !value || typeof value !== 'object')) return;
    inspected++;
    // Raw JSON stays local to this call. Never copy an API object, account
    // data, headers or a playlist body into the snapshot.
    for (const player of groups || parse(value, url)) {
      const key = JSON.stringify(player.sources);
      if (seen.has(key)) continue;
      if (players.length >= 24 || key.length > budget) { limited = true; break; }
      budget -= key.length;
      seen.add(key);
      players.push(player);
    }
  }

  function capture(value, url, kind, type, mode) {
    if (stopped || !document.hidden || protectedPlayer || inspected >= 48) return;
    if (kind === 'blob') {
      // Only join an existing blob to its network URL. Never read its bytes.
      if (value?.size) { files.set(value, { url, type }); inspected++; }
      return;
    }
    if (kind === 'arraybuffer' || kind === 'bytes') {
      if (value?.byteLength > maxBytes) { limited = true; return; }
      if (mode === 'manifest') {
        const start = new Uint8Array(value.buffer || value, value.byteOffset || 0, Math.min(48, value.byteLength));
        if (!/^\s*(?:#EXTM3U|<\?xml|<MPD)/i.test(new TextDecoder().decode(start))) return;
      }
      value = new TextDecoder('utf-8', { fatal: true }).decode(value);
    }
    record(value, url, mode === 'manifest');
  }

  function wrap(proto, name, wrapper) {
    try {
      if (!proto || typeof proto[name] !== 'function') return;
      const original = proto[name];
      const replacement = wrapper(original);
      proto[name] = replacement;
      restore.push(() => { if (proto[name] === replacement) proto[name] = original; });
    } catch {} // Frozen prototypes still allow ordinary DOM and network detection.
  }
  // Observe the result the site itself reads. No Response.clone(), stream
  // tee, request replay or body consumption ahead of the site's player.
  for (const name of ['json', 'text', 'arrayBuffer', 'bytes', 'blob']) {
    wrap(globalThis.Response?.prototype, name, original => function (...args) {
      const result = Reflect.apply(original, this, args);
      try {
        const url = this.url;
        const type = this.headers.get('content-type') || '';
        const file = name === 'blob';
        const mode = this.ok && (!file || this.status === 200) && eligible(url, type, Number(this.headers.get('content-length')), file);
        if (mode) {
          result.then(value => { try { capture(value, url, name.toLowerCase(), type, mode); } catch {} }, () => {});
        }
      } catch {}
      return result;
    });
  }
  function completed() {
    try {
      if (!['', 'text', 'json', 'arraybuffer', 'blob'].includes(this.responseType) || this.status < 200 || this.status >= 300) return;
      const url = this.responseURL;
      const type = this.getResponseHeader('content-type') || '';
      const file = this.responseType === 'blob';
      const mode = (!file || this.status === 200) && eligible(url, type, Number(this.getResponseHeader('content-length')), file);
      if (!mode) return;
      capture(!this.responseType || this.responseType === 'text' ? this.responseText : this.response, url, this.responseType, type, mode);
    } catch {}
  }
  wrap(globalThis.XMLHttpRequest?.prototype, 'send', original => function (...args) {
    try { this.addEventListener('load', completed, { once: true, capture: true }); } catch {}
    return Reflect.apply(original, this, args);
  });
  wrap(globalThis.URL, 'createObjectURL', original => function (...args) {
    const id = Reflect.apply(original, this, args);
    try {
      const file = files.get(args[0]);
      if (!stopped && !protectedPlayer && document.hidden && file && blobs.length < 16 &&
          file.url.length + id.length <= budget) {
        budget -= file.url.length + id.length;
        blobs.push({ ...file, id });
      }
    } catch {}
    return id;
  });
  function protectedMedia() {
    protectedPlayer = true;
    literals.length = 0;
    blobs.length = 0;
    players.length = 0;
    seen.clear();
  }
  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    for (const reset of restore) { try { reset(); } catch {} }
    document.removeEventListener('visibilitychange', visibility);
    document.removeEventListener('encrypted', protectedMedia, true);
    literals.length = 0;
    blobs.length = 0;
    players.length = 0;
    seen.clear();
    if (globalThis[slot] === observer) delete globalThis[slot];
  }
  function visibility() { if (!document.hidden) stop(); }
  // Inspect small inline setup calls once. Discard the script text and
  // every field that the source filter doesn't recognize as player data.
  function readLiterals() {
    if (!parseInline || !document.scripts || !scriptBudget) return;
    for (let i = 0; i < Math.min(document.scripts.length, 64); i++) {
      const el = document.scripts[i];
      if (!el || el.src || scripts.has(el) || !el.firstChild ||
          (el.type && !/^(?:module|(?:text|application)\/javascript)$/i.test(el.type))) continue;
      scripts.add(el);
      const max = Math.min(scriptBudget, 65536);
      if (el.firstChild.length > max || el.childNodes?.length > 1) continue;
      const text = el.textContent;
      if (!text || text.length > max) continue;
      scriptBudget -= text.length;
      if (!/player|quality|qualities|sources|video|mediadefinitions/i.test(text)) continue;
      for (const data of parseInline(text)) for (const group of parse(data, document.baseURI)) {
        literalBudget -= JSON.stringify(group).length;
        if (literalBudget < 0 || literals.length >= 8) { limited = true; scriptBudget = 0; return; }
        literals.push(group);
      }
    }
  }
  // Some sites assemble a player config at runtime, with no literal JSON
  // block or player library. Never walk window or invoke property getters.
  function configs() {
    const output = [];
    if (!parse || protectedPlayer || !document.baseURI) return output;
    let remaining = 96 * 1024, reads = 4;
    for (const key of ['playerConfig', 'videoConfig', '__PLAYER_CONFIG__', '__VIDEO_DATA__',
      'playerOptions', 'videoOptions', 'playerData', 'videoData', 'videoSources']) {
      try {
        const value = Object.getOwnPropertyDescriptor(globalThis, key)?.value;
        const encoded = typeof value === 'string' && value.length <= 65536 && /^\s*[{[]/.test(value);
        if (!encoded && (!value || typeof value !== 'object' ||
            (!Array.isArray(value) && ![null, Object.prototype].includes(Object.getPrototypeOf(value))))) continue;
        if (!reads--) break;
        const config = key === 'videoSources' ? { sources: value } : value;
        for (const group of parse(config, document.baseURI)) {
          remaining -= JSON.stringify(group).length;
          if (remaining < 0 || output.length >= 12) { limited = true; return output; }
          output.push(group);
        }
      } catch {}
    }
    try { readLiterals(); } catch {}
    const known = new Set(output.map(g => JSON.stringify(g.sources)));
    for (const group of literals) {
      const key = JSON.stringify(group.sources);
      if (known.has(key)) continue;
      remaining -= JSON.stringify(group).length;
      if (remaining < 0 || output.length >= 12) { limited = true; break; }
      known.add(key);
      output.push(group);
    }
    return output;
  }
  const observer = {
    setParser(fn) { if (!parse && typeof fn === 'function') parse = fn; },
    setInlineParser(fn) { if (!parseInline && typeof fn === 'function') parseInline = fn; },
    read(id) {
      if (id !== tag || stopped || !document.hidden) return null;
      return { players, blobs, configs: configs(), inspected, limited, early: tag === early, protected: protectedPlayer };
    },
    stop(id) { if (id === tag) stop(); },
  };
  const timer = setTimeout(stop, 20_000);
  document.addEventListener('visibilitychange', visibility);
  document.addEventListener('encrypted', protectedMedia, true);
  globalThis[slot] = observer;
})();
