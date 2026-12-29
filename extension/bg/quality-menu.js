// A snapshot in the isolated world. Controls can contain a quality label, a
// media URL, or both. A label by itself never creates a download or a variant.
export function readQualityMenus() {
  const labels = new Set(), menus = new Map(), owners = new WeakMap();
  const parent = el => el.parentElement || el.parentNode?.host;
  const attr = (el, key) => (el.getAttribute(key) || '').slice(0, 160);
  const protectedNode = el => {
    const config = el.getAttribute('data-setup');
    return el.hasAttribute('data-drm') || el.hasAttribute('data-protected') || el.hasAttribute('data-key-systems') ||
      (config && (config.length > 65536 || /"(?:drm|keySystems|contentProtection)"\s*:/i.test(config)));
  };
  const playerSelector = '.video-js, .jwplayer, .plyr, .dplayer, .artplayer-app, .flowplayer, .shaka-video-container, [data-shaka-player-container], .video-player, .media-player, [data-video-player], [data-player], media-player, media-controller';
  const sourceKeys = ['data-url', 'data-src', 'data-file', 'data-source', 'data-video-src', 'data-video-url',
    'data-source-url', 'data-file-url', 'data-quality-url', 'data-stream-url', 'data-video-file', 'data-stream',
    'data-mp4', 'data-hls', 'data-dash', 'data-href', 'href', 'data-value', 'value'];
  const qualityKeys = ['data-quality', 'data-resolution', 'data-res', 'data-quality-label', 'data-resolution-label',
    'data-quality-value', 'data-video-height'];
  const labelKeys = [...qualityKeys, 'data-height', 'data-size', 'data-level', 'data-label', 'label', 'aria-label', 'title'];
  const controls = [], roots = [document];
  let nodes = 24000, protectedVideo = false;
  for (const root of roots) {
    const walker = document.createTreeWalker(root, 1); // SHOW_ELEMENT
    let el;
    while (nodes-- > 0 && (el = walker.nextNode())) {
      const tag = el.localName;
      if (el.shadowRoot && roots.length < 32) roots.push(el.shadowRoot);
      if (tag === 'video') {
        // A menu can precede the media element. Associate only containers
        // holding one video and keep protected players out of the results.
        // Match the DOM collector's identity order. A blob identifies the
        // player only, never a file the extension can download.
        const src = el.currentSrc || el.src || '';
        const id = el.closest('.video-js[id], .jwplayer[id]')?.id || el.id ||
          (src.startsWith('blob:') && src) ||
          el.closest('.plyr[id], .dplayer[id], .artplayer-app[id], .flowplayer[id], [data-shaka-player-container][id]')?.id;
        const video = { id: id?.slice(0, 160), protected: !!(el.mediaKeys || protectedNode(el)) };
        protectedVideo ||= video.protected;
        let ancestor = parent(el);
        const boundary = ancestor?.closest(playerSelector) || ancestor;
        for (let depth = 0; ancestor && depth < 12 && !/^(?:body|main)$/.test(ancestor.localName); depth++, ancestor = parent(ancestor)) {
          owners.set(ancestor, owners.has(ancestor) ? null : video);
          if (ancestor === boundary) break;
        }
      } else if (controls.length < 2400 &&
          (/^(?:a|button|li|option|media-radio|media-(?:quality|rendition)-menu-item)$/.test(tag) ||
           /^(?:menuitem(?:radio|checkbox)?|radio|option|button)$/.test(attr(el, 'role')) ||
           qualityKeys.some(key => el.hasAttribute(key)) || sourceKeys.some(key => el.hasAttribute(key)) ||
           /(?:quality|resolution|rendition)[_-]?(?:item|option|level)/i.test(attr(el, 'class')))) {
        controls.push(el);
      }
    }
  }

  const normalize = value => value.trim().normalize('NFKC').replace(/(\d)\s*р/gi, '$1p');
  function resolution(el) {
    const values = labelKeys.map(key => attr(el, key));
    values.push((el.textContent || '').slice(0, 120), attr(el, 'data-value'), attr(el, 'value'));
    let name = '';
    for (const value of values) {
      const text = normalize(value);
      if (!text || /[/?=]/.test(text)) continue;
      const m = /(?:^|\W)(?:\d{2,5}\s*[x×]\s*(\d{2,4})|(\d{2,4})\s*p(\d{2,3})?(?:[uf]?hd[r]?|sd)?)(?=$|\W)/i.exec(text);
      const bare = /^(?:144|240|270|288|360|480|540|576|720|768|900|960|1080|1200|1440|1600|2160|2880|4320|8640)$/.test(text);
      const h = m ? Number(m[1] || m[2]) : bare ? Number(text) : 0;
      if (h >= 90 && h <= 8640) return h + 'p' + (m?.[3] || '');
      if (!name && /^(?:sd|hd|fhd|uhd|full hd|[248]k|original|source|low|medium|high|very high)$/i.test(text)) {
        name = text.toUpperCase();
      }
    }
    return name;
  }

  function file(el, mounted) {
    const type = (attr(el, 'data-type') || attr(el, 'data-mime') || attr(el, 'data-mime-type') || attr(el, 'type')).split(';')[0].trim().toLowerCase();
    const mime = /^(?:video\/(?:mp4|webm|quicktime|x-m4v|ogg)|application\/(?:dash\+xml|x-mpegurl|vnd\.apple\.mpegurl)|mp4|webm|hls|m3u8|mpd|dash)$/.test(type) ? type : '';
    if (!mime && type.includes('/') && type !== 'application/octet-stream') return null;
    let address = false;
    for (const key of sourceKeys) {
      const raw = el.getAttribute(key);
      // A dropdown value can be a resolution or index, even on a typed item.
      if (!raw) continue;
      if (raw.length > 8192 || /^\s*(?:[#?{\[]|(?:data|blob|javascript|file):)/i.test(raw)) return null;
      if (!/[/.]/.test(raw) || /^\s*\d+(?:\.\d+)?\s*$/.test(raw)) {
        if (key.endsWith('href')) return null;
        continue;
      }
      address = true;
      let url, path;
      try {
        url = new URL(raw, document.baseURI);
        path = decodeURIComponent(url.pathname);
      } catch { continue; }
      if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.href.length > 8192) continue;
      if (document.location.protocol === 'https:' && url.protocol !== 'https:') continue;
      if (/(?:^|\.)(?:ads?|tracker|tracking|analytics|telemetry|metrics)\.|(?:^|\.)(?:doubleclick\.net|googlesyndication\.com)$/i.test(url.hostname) ||
          /\/(?:ads?|preroll|midroll|postroll|tracker|tracking|telemetry|analytics|metrics|previews?|trailers?|teasers?|init|(?:seg(?:ment)?|frag(?:ment)?|chunk)[-_]?\d+)(?:[./_-]|$)/i.test(path) ||
          [...url.searchParams].some(([key, value]) =>
            /^(?:range|bytestart|byteend|(?:redirect|return)(?:_?ur[il])?|action|callback|continue|next)$/i.test(key) ||
            (/^(?:type|mime|format)$/i.test(key) && /^(?:[\w.+-]+\/)?(?:json|html?)$/i.test(value)))) continue;
      // An explicit MIME string alone can't turn a watch page into a file.
      // The worker can verify untyped media routes on a unique player. Never
      // give it anchors or navigation routes to probe for a content type.
      if (!/\.(?:mp4|m4v|webm|mkv|mov|flv|avi|wmv|3gp|ogv|m3u8?|mpd)$/i.test(path)) {
        if (!mounted || key.endsWith('href') || el.matches('a, [role="link"]') || !/\/(?:media|videos?|vod|streams?|files?|playback|renditions?)\/[^/]/i.test(path) ||
            /\.[^/]*$/.test(path) || /(?:^|[./_-])(?:watch|embed|player|pages?|login|logout|accounts?|users?|admin|private|delete|remove|auth|payment|billing|sessions?|drm|keys?|license|graphql|json|php|aspx?|html?|redirect|navigate|settings|subscribe)(?:[./_-]|$)/i.test(path)) continue;
      }
      return { url: url.href, type: mime };
    }
    // Keep UI-only choices for diagnostics, but discard links to non-media.
    if (address) return null;
  }

  // Scope by the actual video when possible. Without a mounted video, only
  // combine sibling controls in one quality menu, never an entire document.
  const labelOnly = /^(?:\d{2,4}(?:\s*p(?:\d{2,3})?)?|\d{2,5}\s*[x×]\s*\d{2,4}|sd|hd|fhd|uhd|full hd|[248]k|original|source|low|medium|high|very high)$/i;
  const qualityMarker = /(?:^|[^\p{L}\p{N}])(?:quality|qualities|resolutions?|renditions?|calidad|qualité|qualität|qualità|qualidade|качество|разрешение|جودة)(?=$|[^\p{L}\p{N}])|画質|画质|清晰度|分辨率|화질|해상도/iu;
  function scope(parts) {
    const el = parts[0];
    let owner, menu, list, player, settings = false;
    let quality = parts.some(part => qualityKeys.some(key => part.hasAttribute(key)));
    let node = parts.at(-1), link = false;
    for (let depth = 0; node && depth < 14; depth++, node = parent(node)) {
      if (/^(?:form|fieldset|audio|track|source|input|textarea|script|style|img|nav)$/.test(node.localName) ||
          protectedNode(node) || node.matches('[data-ad-slot], [form], [disabled], [aria-disabled="true"], [role="navigation"]')) return;
      if (node.matches('a, [role="link"]')) link = true;
      const marker = [node.localName, ...['id', 'class', 'name', 'aria-label', 'title', 'data-menu', 'data-plyr', 'data-role', 'data-control', 'data-submenu', 'data-testid'].map(key => attr(node, key))]
        .join(' ').replace(/([a-z])([A-Z])/g, '$1 $2').replaceAll('_', ' ');
      if (/\b(?:ads?|adverts?|advertis(?:ing|ement)|preroll|sponsored|tracking|drm|protected|audio|tracks?|subtitles?|captions?|speed|account|profile|preferences|login|signup|billing|payment|paywall|subscribe|upgrade)\b/i.test(marker)) return;
      if (/\b(?:play[- ]?lists?|related|recommend(?:ed|ations?)?|previews?|trailers?|suggest(?:ed|ions?)|chapters?|up[- ]?next)\b/i.test(marker) ||
          node.matches('[data-playlist], [data-related], [data-recommendations], [data-preview], [data-subtitle]')) return;
      if (/\bsettings\b/i.test(marker)) settings = true;
      const shell = node.matches(playerSelector);
      if (owner === undefined && (shell || owners.has(node))) {
        // null is a deliberate boundary. An empty widget or one holding
        // multiple videos must never borrow a surrounding player's ID.
        owner = owners.get(node) || null;
        if (owner?.protected) return;
      }
      if (!player && (shell || /\b(?:player|vjs)\b/i.test(marker))) player = node;
      // Some plugins put a quality class on the whole player, including its
      // playlist. Look for evidence on the option or its menu instead.
      if (!shell && qualityMarker.test(marker)) {
        quality = true;
        if (node !== el && !menu) menu = node;
      }
      if (!list && (/^(?:select|ul|ol|menu)$/.test(node.localName) || /^(?:listbox|menu|radiogroup)$/.test(attr(node, 'role')))) list = node;
    }
    if ((settings && !player) || (protectedVideo && !owner)) return;
    if (!quality) {
      const text = [(el.textContent || '').trim(), attr(el, 'title'), attr(el, 'aria-label'), attr(el, 'label')].filter(Boolean);
      if (!list || !player || !text.length || !text.every(value => labelOnly.test(normalize(value)))) return;
    }
    const key = owner || list || menu || player || parent(el);
    if (!key || /^(?:body|html)$/.test(key.localName)) return;
    return { key, mounted: !!owner, playerId: owner?.id, link };
  }

  let remaining = 128 * 1024;
  for (const el of controls) {
    if (el.hasAttribute('disabled') || attr(el, 'aria-disabled') === 'true' || el.hasAttribute('form')) continue;
    // Some players put a label or URL on an inline child. Keep the search to
    // one short chain inside the same choice, never adjacent menu items.
    const parts = [el];
    let child = el;
    while (parts.length < 4 && child.children?.length === 1 &&
        /^(?:span|strong|em|b|small)$/.test(child.children[0].localName)) {
      child = child.children[0];
      parts.push(child);
    }
    const label = parts.map(resolution).find(Boolean);
    if (!label) continue;
    const group = scope(parts);
    if (!group) continue;
    let source;
    for (const part of parts) {
      source = file(part, group.mounted && !group.link);
      if (source !== undefined) break;
    }
    if (source === null) continue;
    if (labels.size < 48) labels.add(label);
    if (!source || source.url.length > remaining) continue;
    if (!menus.has(group.key)) {
      if (menus.size >= 24) continue;
      const identity = group.mounted ? { menu: true } : {};
      if (group.playerId) identity.playerId = group.playerId;
      menus.set(group.key, { current: '', ...identity, metadata: true, sources: [] });
    }
    const { sources } = menus.get(group.key);
    if (sources.length >= 32 || sources.some(s => s.url === source.url)) continue;
    remaining -= source.url.length;
    sources.push({ ...source, labels: [label] });
  }
  return { players: [...menus.values()], labels: [...labels] };
}

// Injected separately, only in a temporary tab the worker still owns. Open
// a named player popup, never an option. A page's ordinary menus are off limits.
export function revealQualityMenu(openExisting = false) {
  const cancelled = () => document[Symbol.for('VideoHelper.scanCancelled')] ||
    !document.hidden || document.visibilityState !== 'hidden' || document.prerendering || document.hasFocus();
  if (cancelled()) return false;
  const selector = '.video-js, .jwplayer, .plyr, .shaka-video-container';
  const forward = 'button.plyr__control--forward[data-plyr="settings"][role="menuitem"]';
  const roots = [document], candidates = [];
  let video, nodes = 24000;
  for (const root of roots) {
    const walker = document.createTreeWalker(root, 1);
    let el;
    while ((el = walker.nextNode())) {
      if (--nodes < 0 || roots.length > 32 || candidates.length > 32) return false;
      if (el.shadowRoot) roots.push(el.shadowRoot);
      if (el.localName === 'video') {
        if (video || el.mediaKeys) return false;
        video = el;
      } else if (/^(?:true|menu)$/.test(el.getAttribute('aria-haspopup')) &&
          (el.getAttribute('aria-expanded') === 'false' || (!el.hasAttribute('aria-expanded') && el.matches(forward)))) {
        candidates.push(el);
      }
    }
  }
  const player = video?.closest(selector);
  const active = document[Symbol.for('VideoHelper.playerInitialization')];
  if (!player || !video.isConnected || video.srcObject || !player.isConnected || active?.encrypted || (active?.watched && active.watched !== video) ||
      (active?.target && !active.target.contains(video))) return false;

  function safe(el) {
    if (!el.isConnected || el.ownerDocument !== document || !el.getClientRects().length ||
        !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    let n = el;
    for (let depth = 0; n && depth < 40; depth++, n = n.parentElement || n.parentNode?.host) {
      if (n.matches('a, form, fieldset, label, nav, dialog, [role="link"], [hidden], [inert], [aria-hidden="true"], [aria-disabled="true"], [data-drm], [data-key-systems], [data-protected], [data-ad], [data-ad-slot], [data-paywall]')) return false;
      const config = n.getAttribute('data-setup');
      if (config && (config.length > 65536 || /"(?:drm|keySystems|contentProtection)"\s*:/i.test(config))) return false;
      const marker = [n.id, n.getAttribute('class'), n.getAttribute('aria-label')].join(' ').replaceAll('_', ' ');
      if (/\b(?:ads?|advertisement|preroll|sponsor(?:ed)?|drm|protected|paywall|premium|subscribe|subscription|payment|billing|account|login|sign-in|upgrade|purchase|checkout|captcha|consent)\b/i.test(marker)) return false;
    }
    return !n;
  }
  if (!safe(video)) return false;
  // An opt-in attempt may close the popup. Allow one new opening cycle for
  // that attempt on this exact video. Re-rendering alone cannot reset it.
  const key = Symbol.for('VideoHelper.qualityMenu');
  const opened = document[key], previous = opened?.get(player);
  if (opened && previous?.video !== video) return false;
  const selection = openExisting === true && document[Symbol.for('VideoHelper.qualityOption')];
  const attempt = selection?.video === video && selection.player === player && selection.tried?.has(selection.last) &&
    /^\d{2,4}p$/.test(selection.last) ? selection.last : '';
  const reopen = previous && attempt && previous.attempt !== attempt;
  const prior = reopen ? 0 : previous?.stage || 0;
  if (prior === 2) return false;

  // Plyr creates one home-menu button per sibling panel, in matching order.
  // Mounted choices are already readable while hidden. Only expose them
  // for the opt-in option path, after checking they're all quality radios.
  const panes = new Map();
  function qualityPane(el) {
    const list = el.parentElement, home = list?.parentElement;
    const inner = home?.parentElement, popup = inner?.parentElement;
    const settings = popup?.parentElement?.children[0];
    if (!popup?.matches('.plyr__menu__container[id^="plyr-settings-"]') || !list.matches('[role="menu"]') ||
        !settings?.matches('button.plyr__control[data-plyr="settings"][aria-expanded="true"]') ||
        settings.getAttribute('aria-controls') !== popup.id || home.id !== popup.id + '-home' ||
        inner.children[0] !== home || list.children.length > 8 || inner.children.length !== list.children.length + 1) return;
    const pane = inner.children[Array.prototype.indexOf.call(list.children, el) + 1];
    const choices = pane?.children[1];
    if (pane?.id !== popup.id + '-quality' || pane.hidden !== true || !choices?.matches('[role="menu"]')) return;
    if (!choices.children.length) return pane;
    if (openExisting === true && choices.children.length >= 2 && choices.children.length <= 24 &&
        [...choices.children].every(item => item.matches('button[type="button"][role="menuitemradio"][data-plyr="quality"][aria-checked]'))) return pane;
  }
  function stage(el) {
    if (el.closest(selector) !== player || el.form ||
        el.matches('[disabled], [aria-disabled="true"], [aria-checked], [aria-selected], [value], [data-quality], [data-resolution], [data-value]') ||
        el.matches('[data-url], [data-src], [data-file], [data-source], [data-href], [data-action], [data-redirect], [data-route], [href], [onclick]') ||
        el.matches('[form], [formaction], [target], [commandfor], [popovertarget]')) return 0;
    const target = el.getAttribute('aria-controls');
    const popup = target && el.getRootNode().getElementById(target);
    if (target && !player.contains(popup)) return 0;
    const button = el.localName === 'button' && el.type === 'button';
    const plyr = button && player.matches('.plyr') && el.closest('.plyr__controls');
    const pressed = el.getAttribute('aria-pressed');
    if (pressed !== null && pressed !== 'false') return 0;
    if (plyr && (prior === 1 || reopen) && el.matches(forward)) {
      const pane = qualityPane(el);
      if (!pane) return 0;
      panes.set(el, pane);
      return 2;
    }
    if (!/^(?:button)?$/.test(el.getAttribute('role') || '')) return 0;
    // Plyr 3.8.5 adds aria-pressed=false to its closed settings button.
    // Match the adjacent player popup before allowing this toggle.
    if (plyr && el.matches('.plyr__control[data-plyr="settings"][aria-controls^="plyr-settings-"]')) {
      if (pressed === null || (el.parentElement?.matches('.plyr__menu') &&
          popup?.matches('.plyr__menu__container') && popup.parentElement === el.parentElement)) return 1;
    }
    if (pressed !== null) return 0;
    if (player.matches('.jwplayer') && (button || el.matches('div[role="button"]'))) {
      if (el.matches('.jw-icon-quality') && el.closest('.jw-settings-topbar')) return 2;
      if (el.matches('.jw-icon-settings') && el.closest('.jw-controlbar')) return 1;
    }
    if (!button) return 0;
    if (player.matches('.shaka-video-container') && el.closest('.shaka-controls-container')) {
      if (el.matches('.shaka-resolution-button')) return 2;
      if (el.matches('.shaka-overflow-menu-button')) return 1;
    }
    if (player.matches('.video-js') && el.closest('.vjs-control-bar') &&
        (el.matches('.vjs-quality-menu-button') || (el.matches('.vjs-menu-button, .vjs-button') &&
          el.closest('.vjs-quality-menu-wrapper, .vjs-quality-selector, .vjs-resolution-button')))) return 2;
    return 0;
  }
  const targets = candidates.map(el => ({ el, stage: stage(el) }))
    .filter(item => item.stage > prior && safe(item.el))
    .sort((a, b) => b.stage - a.stage);
  const next = targets[0];
  if (!next || next.stage === targets[1]?.stage || !document.hidden || !video.isConnected || video.mediaKeys) return false;
  const { left, top, width, height } = next.el.getBoundingClientRect();
  if (width < 12 || height < 12) return false;
  const x = left + width / 2, y = top + height / 2;
  let hit = document.elementFromPoint(x, y);
  for (let depth = 0; hit?.shadowRoot && depth < 12; depth++) hit = hit.shadowRoot.elementFromPoint(x, y);
  if (!hit || !next.el.contains(hit) || !next.el.isConnected || !video.isConnected || video.mediaKeys ||
      video.srcObject || video.closest(selector) !== player || active?.encrypted || cancelled()) return false;
  document[key] = new WeakMap([[player, { video, stage: next.stage, attempt: attempt || previous?.attempt }]]);
  next.el.click();
  return next.el.getAttribute('aria-expanded') === 'true' || panes.get(next.el)?.hidden === false;
}
