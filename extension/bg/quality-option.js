// Injected only after opt-in, in the isolated world of a worker-owned muted
// tab. Make at most one change. The worker waits for the player's response.
export function tryQualityOption(skip = []) {
  const stopped = () => document[Symbol.for('VideoHelper.scanCancelled')] ||
    !document.hidden || document.visibilityState !== 'hidden' || document.prerendering || document.hasFocus();
  if (stopped() || !Array.isArray(skip)) return null;

  // Scan the entire bounded document before acting. A second video, even in
  // an open shadow root, makes it unsafe to associate subsequent requests.
  const roots = [document], menus = new Set();
  let video, budget = 24000;
  for (const root of roots) {
    const walker = document.createTreeWalker(root, 1);
    let el;
    while ((el = walker.nextNode())) {
      if (--budget < 0 || roots.length > 32 || menus.size > 256) return null;
      if (el.shadowRoot) roots.push(el.shadowRoot);
      if (el.localName === 'video') {
        if (video) return null;
        video = el;
      } else if (el.localName === 'select') menus.add(el);
      else if (el.parentElement && (el.hasAttribute('aria-checked') || el.hasAttribute('aria-pressed'))) menus.add(el.parentElement);
    }
  }
  const shells = '.video-js, .jwplayer, .plyr, .shaka-video-container, [data-shaka-player-container], .dplayer, .artplayer-app, .flowplayer, .video-player, [data-video-player]';
  const player = video?.closest(shells);
  const key = Symbol.for('VideoHelper.qualityOption');
  const state = document[key] || { video, player, tried: new Set() };
  function owned() {
    const active = document[Symbol.for('VideoHelper.playerInitialization')];
    return !stopped() && player?.isConnected && video.isConnected && !video.mediaKeys && !video.srcObject &&
      state.video === video && state.player === player && video.closest(shells) === player &&
      !active?.encrypted && (!active?.watched || active.watched === video) &&
      (!active?.target || active.target.contains(video));
  }
  if (!owned()) return null;
  const attr = (el, name) => (el.getAttribute(name) || '').trim();
  const forbidden = /\b(?:ads?|adverts?|advertising|advertisement|sponsor(?:ed)?|pre[- ]?roll|ima|vast|doubleclick|googlesyndication|tracking|drm|protected|paywall|premium|subscribe|subscription|payment|billing|pay|accounts?|profile|preferences|log[- ]?in|sign[- ]?(?:in|up)|register|upgrade|unlock|lock(?:ed)?|members?[- ]?only|trial|rent|buy|purchase|checkout|delete|captcha|consent|cookie|playlist|related|recommended|preview|thumbnail|audio|tracks?|captions?|subtitles?|speed|language)\b/i;
  const risky = /^(?:on\w+|form\w*|href|target|download|command(?:for)?|popovertarget\w*|data-(?:action|href|url|route|redirect|target|link|ad(?:-.+)?|paywall|drm|key-systems|protected|playlist|related|preview))$/i;
  const hasFile = /^data-(?:(?:video|quality|resolution|stream|file|source)-)?(?:url|src|file|source|stream|path|mp4|hls|dash)$/i;
  const videoJsPopup = el => player.matches('.video-js') && el?.matches('div.vjs-menu') &&
    el.parentElement?.matches('.vjs-quality-selector') && el.parentElement.matches('.vjs-menu-button') &&
    el.closest('.vjs-control-bar')?.closest(shells) === player;
  function unsafeMarker(el) {
    // Video.js locks the open menu's visibility during keyboard navigation.
    // Ignore that one class on the quality popup, never a lock on a choice.
    const classes = videoJsPopup(el) ? attr(el, 'class').split(/\s+/).filter(c => c !== 'vjs-lock-showing').join(' ') : attr(el, 'class');
    const names = [classes, ...['id', 'name', 'aria-label', 'title', 'data-testid', 'data-menu'].map(k => attr(el, k))].join(' ');
    return names.length > 2048 || forbidden.test(names.replace(/([a-z])([A-Z])/g, '$1 $2').replaceAll('_', ' ')) ||
      el.getAttributeNames().some(name => risky.test(name));
  }
  function safe(el) {
    if (!el.isConnected || el.ownerDocument !== document || el.form) return false;
    let n = el;
    for (let depth = 0; n && depth < 40; depth++, n = n.parentElement || n.parentNode?.host) {
      if (n.matches('a, form, fieldset, label, input, textarea, nav, aside, dialog, summary, [role="link"], [role="dialog"], [role="alertdialog"], [hidden], [disabled], [inert], [aria-hidden="true"], [aria-disabled="true"]') ||
          (n !== el && n.localName === 'button') || unsafeMarker(n)) return false;
      const config = n.getAttribute('data-setup');
      if (config && (config.length > 65536 || /"(?:drm|keySystems|contentProtection)"\s*:/i.test(config))) return false;
    }
    return !n;
  }
  function visible(el, minWidth = 12, minHeight = 12, canScroll = false) {
    if (!el.getClientRects().length || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const { left, top, width, height } = el.getBoundingClientRect();
    return width >= minWidth && height >= minHeight && left + width > 0 && left < window.innerWidth &&
      (canScroll || (top + height > 0 && top < window.innerHeight));
  }
  const disallowed = url => url && (url.length > 8192 || !/^(?:https?:|blob:)/i.test(url) ||
    forbidden.test(url.split(/[?#]/, 1)[0].replaceAll('_', ' ')));
  const src = video.src || '', before = video.currentSrc || src;
  if (!safe(video) || !visible(video, 96, 54) || disallowed(src) || disallowed(before)) return null;

  function qualityMenu(el) {
    if (el.closest(shells) !== player || !visible(el)) return false;
    if (el.localName !== 'select' && !/^(?:menu|group|radiogroup)$/.test(attr(el, 'role'))) return false;
    const label = attr(el, 'aria-label');
    if (/^(?:(?:video )?(?:quality|resolution)|calidad(?: del v[ií]deo)?|qualité(?: vidéo)?|(?:video)?qualität|qualità|qualidade(?: do vídeo)?|качество|разрешение|جودة|画質|画质|清晰度|分辨率|화질|해상도)$/iu.test(label)) return true;
    if (player.matches('.plyr') && el.children.length > 1 && el.children.length <= 24 &&
        [...el.children].every(item => attr(item, 'data-plyr') === 'quality')) return true;
    const marker = ['id', 'class', 'name', 'data-menu'].map(k => attr(el, k)).join(' ').replaceAll('_', ' ');
    return /\b(?:quality|resolution)s?\b/i.test(marker) ||
      !!el.closest('.vjs-quality-menu-wrapper, .vjs-quality-selector, .vjs-resolution-button');
  }
  const candidates = [...menus].filter(qualityMenu);
  if (candidates.length !== 1) return null;
  const menu = candidates[0], select = menu.localName === 'select';
  const blocked = el => el.disabled || el.hidden || el.matches('[aria-expanded], [aria-haspopup], [aria-controls]') ||
    el.getAttributeNames().some(name => hasFile.test(name)) || !safe(el);
  if (blocked(menu) || menu.multiple || menu.size > 1 || menu.children.length < 2 || menu.children.length > 24) return null;

  function quality(text) {
    const label = text.trim().normalize('NFKC').replace(/р$/iu, 'p'); // Cyrillic р in resolution labels.
    if (/^(?:auto|autom[aá]tic[oa]?|automatique|automatisch|авто|自動|自动|자동|تلقائي)$/iu.test(label)) return 'auto';
    const match = /^([1-9]\d{1,3})\s*p(?:\s*(?:24|25|30|48|50|60|90|100|120|144|240)(?:\s*fps)?)?$/i.exec(label) ||
      /^[1-9]\d{1,4}\s*[x×]\s*([1-9]\d{1,3})$/i.exec(label) ||
      /^(144|240|270|288|360|480|540|576|720|768|900|960|1080|1200|1440|1600|2160|2880|4320|8640)$/.exec(label);
    return match && +match[1] >= 90 && +match[1] <= 8640 ? match[1] + 'p' : '';
  }
  const plyrRadio = el => player.matches('.plyr') &&
    el.matches('button.plyr__control[type="button"][role="menuitemradio"][data-plyr="quality"]');
  const pane = menu.parentElement, clip = pane?.parentElement, popup = clip?.parentElement;
  const scrollable = popup?.matches('.plyr__menu__container') && /^plyr-settings-\d+$/.test(popup.id) &&
    pane.id === popup.id + '-quality' && popup.closest('.plyr__controls') && clip.scrollHeight > clip.clientHeight &&
    [...menu.children].every(plyrRadio);
  function optionLabel(el) {
    // Video.js appends a separate screen-reader announcement to the
    // selected row. Require the visible and full labels to agree.
    if (videoJsPopup(menu.parentElement) && menu.matches('ul.vjs-menu-content[role="menu"]') &&
        el.matches('li.vjs-menu-item[role="menuitemradio"][aria-checked="true"]') &&
        el.matches('.vjs-selected') && el.children.length === 2) {
      const [text, live] = el.children;
      if (text.matches('span.vjs-menu-item-text') && live.matches('span.vjs-control-text[aria-live="polite"]') &&
          live.textContent.trim() === ', selected') {
        const label = quality(text.textContent);
        const matches = raw => quality(raw.trim().replace(/\s*, selected$/i, '')) === label;
        return matches(el.textContent) && (!el.innerText || matches(el.innerText)) ? label : '';
      }
    }
    // Plyr appends a separate SD/HD/4K badge to the resolution. Accept
    // only the known structure and a matching numeric button value.
    let badge = '';
    if (plyrRadio(el)) {
      const text = el.children[0], value = text?.children[0], icon = value?.children[0];
      if (text?.localName === 'span' && value?.matches('span.plyr__menu__value') && icon?.matches('span.plyr__badge')) {
        const height = attr(el, 'value');
        badge = icon.textContent.trim();
        if (badge !== ({ 480: 'SD', 576: 'SD', 720: 'HD', 1080: 'HD', 1440: 'HD', 2160: '4K' })[height]) return '';
      }
    }
    const parse = raw => quality(badge && raw.trim().endsWith(badge) ? raw.trim().slice(0, -badge.length) : raw);
    const label = parse(el.textContent || '');
    if (badge && label !== attr(el, 'value') + 'p') return '';
    if (el.innerText && parse(el.innerText) !== label) return '';
    return label;
  }
  const choices = new Map(), values = new Set();
  let selected;
  for (const [index, el] of [...menu.children].entries()) {
    if (blocked(el) || (el.hasAttribute('data-plyr') && attr(el, 'data-plyr') !== 'quality')) return null;
    // A resolution can contain a lock icon or a nested link without any
    // visible warning in the text. Such a group is unsafe in its entirety.
    const icons = document.createTreeWalker(el, 1);
    let child, remaining = 24;
    while ((child = icons.nextNode())) {
      if (--remaining < 0 || child.shadowRoot || child.matches('a, button, input, select, [role="button"], [role="link"]') ||
          unsafeMarker(child) || child.getAttributeNames().some(name => hasFile.test(name))) return null;
    }
    const label = optionLabel(el);
    if (!label || choices.has(label)) return null;
    for (const value of [attr(el, 'title'), attr(el, 'aria-label'), attr(el, 'label')]) {
      if (value && quality(value) !== label) return null;
    }
    for (const value of [attr(el, 'value'), attr(el, 'data-value')]) {
      if (value && (!/^[\w-]{1,64}$/.test(value) || forbidden.test(value.replaceAll('_', ' ')))) return null;
    }
    let active;
    if (select) {
      // Native options don't have hit-testable boxes in a closed dropdown.
      const value = el.getAttribute('value') ?? label;
      if (el.localName !== 'option' || el.style?.display === 'none' || values.has(value)) return null;
      values.add(value);
      active = menu.selectedIndex === index;
    } else {
      const role = attr(el, 'role');
      const button = el.localName === 'button' && el.type === 'button';
      const radio = role === 'menuitemradio' || (button && role === 'radio');
      const known = (player.matches('.video-js') && el.matches('li.vjs-menu-item')) ||
        (player.matches('.jwplayer') && el.matches('div.jw-settings-content-item'));
      if (!visible(el, 12, 12, scrollable) || (!button && !known) || (!radio && !(button && (!role || role === 'button')))) return null;
      const checked = attr(el, radio ? 'aria-checked' : 'aria-pressed');
      if (!/^(?:true|false)$/.test(checked)) return null;
      active = checked === 'true';
    }
    if (active && selected) return null;
    if (active) selected = label;
    choices.set(label, { el, index });
  }
  choices.delete('auto');
  if (!selected || choices.size < 2) return null;
  const available = [...choices.keys()].sort((a, b) => parseInt(b) - parseInt(a));
  if (state.labels && state.labels !== available.join()) return null;
  const previousLabel = before && selected !== 'auto' &&
    (!state.last || (state.last === selected && state.before !== before)) ? selected : '';
  if (before) state.tried.add(selected);
  const label = available.find(option => !state.tried.has(option) && !skip.includes(option));
  if (!label) return { available };

  const { el, index } = choices.get(label);
  const target = select ? menu : el;
  if (scrollable && owned()) {
    // A hidden tab may leave Plyr's overflow panel at the home menu's
    // height. Scroll that panel alone and still require a real hit below.
    const box = clip.getBoundingClientRect(), row = el.getBoundingClientRect();
    if (row.bottom > box.bottom) clip.scrollTop += Math.ceil(row.bottom - box.bottom);
    else if (row.top < box.top) clip.scrollTop -= Math.ceil(box.top - row.top);
  }
  const { left, top, width, height } = target.getBoundingClientRect();
  const x = left + width / 2, y = top + height / 2;
  if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) return null;
  let hit = document.elementFromPoint(x, y);
  for (let depth = 0; hit?.shadowRoot && depth < 12; depth++) hit = hit.shadowRoot.elementFromPoint(x, y);
  if (!hit || !target.contains(hit) || !owned() || !el.isConnected || menu.children[index] !== el) return null;

  // Match readQualityMenus' identity order before a synchronous source swap.
  const playerId = (video.closest('.video-js[id], .jwplayer[id]')?.id || video.id ||
    (before.startsWith('blob:') && before) ||
    video.closest('.plyr[id], .dplayer[id], .artplayer-app[id], .flowplayer[id], [data-shaka-player-container][id]')?.id || '').slice(0, 160);
  state.tried.add(label);
  document[key] = Object.assign(state, { last: label, before, labels: available.join() });
  if (select) {
    menu.selectedIndex = index;
    menu.dispatchEvent(new Event('change', { bubbles: true }));
  } else el.click();
  if (!owned()) return null;
  // currentSrc can lag a synchronous src assignment until the next task.
  const current = (video.src !== src && video.src) || video.currentSrc || video.src || '';
  return { label, playerId, available, before, current: disallowed(current) ? '' : current,
    ...(previousLabel && { previousLabel }) };
}
