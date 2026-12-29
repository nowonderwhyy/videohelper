// Inject only in an extension-owned, muted background tab, in the isolated
// world. Keep this function self-contained for chrome.scripting.executeScript.
// -1 inspects, 0 prepares, 1 requests playback, 2 tries a dedicated overlay.
export function initializePlayer(stage = 0) {
  const counts = { attempted: 0, blocked: 0, controls: 0 };
  const empty = { ...counts, score: 0, hasVideo: false, hasControl: false, protected: false };
  if (document[Symbol.for('VideoHelper.scanCancelled')] ||
      document.visibilityState !== 'hidden' || document.prerendering || document.hasFocus() ||
      window.innerWidth < 96 || window.innerHeight < 54) return stage === -1 ? empty : counts;

  // Isolated DOM wrapper state persists between injections. No page-visible
  // attributes, delayed actions or synthetic user activation.
  const key = Symbol.for('VideoHelper.playerInitialization');
  const state = document[key] || {};
  const attr = (el, name) => (el.getAttribute(name) || '').slice(0, 512);
  const tokens = el => (attr(el, 'id') + ' ' + attr(el, 'class')).replace(/([a-z])([A-Z])/g, '$1-$2');
  const parent = el => el.parentElement || el.getRootNode().host;
  const player = /(?:^|\s)(?:player|video-js|jwplayer|plyr|flowplayer|mejs[-_]container|shaka-video-container|(?:video|media|html5|watch|movie)[-_]?player|(?:video|media|player)[-_](?:container|embed|wrapper|shell))(?=$|\s)/i;
  const forbidden = /(?:^|[^a-z0-9])(?:ads?|advert(?:ising|isement)?|sponsor(?:ed)?|pre[-_]?roll|interstitial|vast|ima|teaser|preview|thumbnail|recommended|related|paywall|pay|premium|subscribe|subscription|rent|purchase|buy|checkout|upgrade|log[-_ ]?in|sign[-_ ]?(?:up|in)|consent|captcha|cookie|register|reward|unlock|trial|modal|popup)(?:$|[^a-z0-9])/i;
  const dedicated = /(?:^|\s)(?:vjs-big-play-button|jw-icon-display|jw-display-icon-display|plyr__control--overlaid|ytp-large-play-button|mejs[-_]overlay-play|shaka-play-button|fp-play|video[-_]play(?:[-_]button)?|play[-_](?:video|overlay)|big[-_]play[-_]button)(?=$|\s)/i;
  const toggle = /(?:^|\s)(?:vjs-play-control|jw-icon-playback|ytp-play-button|play[-_]button)(?=$|\s)/i;
  const adSource = /(?:^|[./_-])(?:ads?|advert(?:ising|isement)?|sponsor(?:ed)?|pre[-_]?roll|doubleclick|googlesyndication|adnxs|imasdk|vast)(?:$|[./_-])/i;
  const shell = el => el.localName === 'video-js' || el.hasAttribute('data-video-player') ||
    el.hasAttribute('data-player') || player.test(tokens(el));
  function scope(el) {
    let node = parent(el);
    for (let i = 0; node && i < 12; i++, node = parent(node)) if (shell(node)) return node;
    const direct = parent(el);
    return direct && !['body', 'html'].includes(direct.localName) ? direct : el;
  }

  function eligible(el) {
    if (!el.isConnected) return false;
    let node = el;
    for (let depth = 0; node && depth < 32; depth++, node = parent(node)) {
      if ((node !== el && node.localName === 'button') ||
          /^(?:a|form|input|select|textarea|label|summary|dialog|aside|nav|footer)$/.test(node.localName) ||
          /^(?:link|dialog|alertdialog|menu|menuitem|navigation)$/i.test(attr(node, 'role')) ||
          ['hidden', 'inert', 'disabled', 'data-href', 'data-ad', 'data-ad-slot', 'data-ad-unit', 'data-advertisement'].some(k => node.hasAttribute(k)) ||
          attr(node, 'aria-hidden') === 'true' || attr(node, 'aria-disabled') === 'true' ||
          forbidden.test(tokens(node)) || forbidden.test(attr(node, 'data-action'))) return false;
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility !== 'visible' || Number(style.opacity) < 0.1) return false;
    }
    return !node; // Ignore paths too deep to validate.
  }

  function protectedPlayer(el) {
    for (let depth = 0; el && depth < 32; depth++, el = parent(el)) {
      if (el.mediaKeys || el.hasAttribute('data-drm') || el.hasAttribute('data-key-systems') ||
          /"(?:drm|keySystems|contentProtection)"\s*:/i.test(attr(el, 'data-setup'))) return true;
    }
    return false;
  }

  // Text alone is never sufficient. Require a player-specific command or
  // overlay inside a player. Do not operate links, menus or form controls.
  const playLabel = /^(?:play(?: (?:the )?(?:video|movie))?|start (?:video|playback)|reproducir(?: (?:el )?v[ií]deo)?|reproduzir(?: v[ií]deo)?|lecture|lire la vidéo|(?:video )?abspielen|wiedergabe|riproduci(?: video)?|воспроизвести|再生|播放|재생|تشغيل)(?:\s*\([a-z]\))?$/iu;
  const needsOverlay = new WeakSet();
  let examined = 0;
  function playControl(el) {
    if (!/^(?:button|span|div)$/.test(el.localName)) return false;
    const names = tokens(el), testId = attr(el, 'data-testid');
    const known = dedicated.test(names) || dedicated.test(testId);
    const role = attr(el, 'role'), action = attr(el, 'data-action');
    const aria = attr(el, 'aria-label').trim(), title = attr(el, 'title').trim();
    const explicit = (el.localName === 'button' || role === 'button') &&
      (/^(?:play|start) (?:the )?video$/i.test(aria) || (toggle.test(names) && playLabel.test(aria || title)));
    if (!known && !explicit && attr(el, 'data-plyr') !== 'play' && action !== 'play-video') {
      // A custom control without a recognizable class must cover the
      // center of a real video in this player. A caption alone never wins.
      if ((el.localName !== 'button' && role !== 'button') || !playLabel.test(aria || title)) return false;
      needsOverlay.add(el);
    }
    if (++examined > 80 || forbidden.test(testId) || (role && role !== 'button') || (action && !/^play(?:-video)?$/i.test(action))) return false;
    if (el.form || el.disabled || /^(?:submit|reset)$/i.test(attr(el, 'type')) ||
        ['form', 'formaction', 'href', 'data-href', 'data-url', 'target', 'popovertarget', 'commandfor',
          'aria-haspopup', 'aria-expanded', 'download', 'onclick'].some(k => el.hasAttribute(k))) return false;
    for (const text of [aria, title, el.innerText ?? el.textContent]) {
      if (text.length > 160) return false;
      const label = text.replace(/[▶►⏵\uFE0F\uE000-\uF8FF]/g, '').trim().replace(/\s+/g, ' ');
      if (label && !playLabel.test(label)) return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width >= 18 && rect.height >= 18 && getComputedStyle(el).pointerEvents !== 'none' && eligible(el);
  }

  // Keep siblings and shadow descendants with their own player. A tiny
  // thumbnail, hidden ad frame or button in the site header cannot win.
  const candidates = new Map();
  const roots = [document];
  let budget = 16000, checks = 80;
  for (const root of roots) {
    const walker = document.createTreeWalker(root, 1);
    let el;
    while (budget-- > 0 && checks > 0 && (el = walker.nextNode())) {
      if (el.shadowRoot && roots.length < 24) roots.push(el.shadowRoot);
      const tag = el.localName;
      const video = tag === 'video';
      const lazy = tag === 'iframe' && (el.hasAttribute('allowfullscreen') ||
        /(?:player|video|embed)/i.test(tokens(el) + ' ' + attr(el, 'title') + ' ' + attr(el, 'src'))) ||
        tag === 'video-js' || el.hasAttribute('data-video-player') ||
        ((tag === 'div' || tag === 'section') && shell(el) && /video|jwplayer|flowplayer|plyr|watch|movie/i.test(tokens(el)));
      if (!video && !lazy && !playControl(el)) continue;
      checks--;
      const host = lazy ? el : scope(el);
      const candidate = candidates.get(host) || { host, area: 0 };
      candidates.set(host, candidate);
      if (protectedPlayer(el)) candidate.protected = true;
      if (video && el.srcObject) candidate.stream = true;
      if (video || tag === 'iframe') {
        const url = el.currentSrc || attr(el, 'src') || attr(el, 'data-src');
        if (adSource.test(url.split(/[?#]/, 1)[0])) candidate.ad = true;
      }
      if (video || lazy) {
        const box = el.getBoundingClientRect();
        if (box.width < 96 || box.height < 54 || box.right <= 0 || box.left >= window.innerWidth || !eligible(el)) continue;
        const area = Math.min(window.innerWidth, box.width) * Math.min(window.innerHeight, box.height);
        if (video && (!candidate.video || area > candidate.area)) candidate.video = el;
        candidate.area = Math.max(candidate.area, area);
        if (lazy) candidate.lazy = true;
      } else if (needsOverlay.has(el)) {
        if (candidate.overlay) candidate.ambiguous = true;
        else candidate.overlay = el;
      } else if (!candidate.control || candidate.control.contains(el)) candidate.control = el;
    }
  }

  let best, score = 0;
  for (const item of candidates.values()) {
    if (item.ad || (state.target && state.target !== item.host)) continue;
    if (!item.control && item.video && item.overlay && !item.ambiguous) {
      const v = item.video.getBoundingClientRect(), b = item.overlay.getBoundingClientRect();
      const x = v.left + v.width / 2, y = v.top + v.height / 2;
      if (x >= b.left && x <= b.right && y >= b.top && y <= b.bottom &&
          b.width <= v.width && b.height <= v.height && item.overlay.contains(hit(item.video))) item.control = item.overlay;
    }
    const { host, video, control, lazy } = item;
    if (!video && !lazy && !(control && host !== control && shell(host))) continue;
    const area = video || lazy ? item.area : host.getBoundingClientRect().width * host.getBoundingClientRect().height;
    if (area < 96 * 54) continue;
    const weight = Math.min(25, Math.round(Math.sqrt(area) / 24));
    const rank = (video || control ? 50 : 10) + weight + (video ? 8 : 0) +
      (video && shell(host) ? 5 : 0) + (video && control ? 8 : 0) + (video?.controls ? 4 : 0);
    if (rank > score) { score = rank; best = item; }
  }
  if (!best) return stage === -1 ? empty : counts;
  const { host, video, control } = best;
  const locked = !!(best.protected || state.encrypted);
  if (stage === -1) return { ...counts, score, hasVideo: !!video, hasControl: !!control, protected: locked,
    blocked: state.rejected ? 1 : 0, waiting: !!(video && state.played === video && !video.readyState && !state.playing) };
  document[key] = state;
  if (state.rejected) { counts.blocked++; state.rejected = false; }
  // Hidden Chromium tabs can report paused=false for our request while
  // metadata and playback are still deferred. A currentSrc alone is no proof.
  if (locked || best.stream || state.playing || (video && !video.paused && (video.readyState || state.played !== video))) return counts;

  function hit(target) {
    const { left, top, width, height } = target.getBoundingClientRect();
    const x = left + width / 2, y = top + height / 2;
    if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) return null;
    let node = document.elementFromPoint(x, y);
    for (let i = 0; i < 12 && node?.shadowRoot; i++) {
      const inner = node.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === node) break;
      node = inner;
    }
    return node;
  }
  if (video && state.watched !== video) {
    state.watched = video;
    video.addEventListener('encrypted', () => { state.encrypted = true; }, { once: true });
    video.addEventListener('playing', () => { state.playing = true; }, { once: true });
  }
  if (stage === 0 && !state.prepared) {
    state.prepared = true;
    const target = video || host;
    const rect = target.getBoundingClientRect();
    if (rect.top < 0 || rect.bottom > window.innerHeight) {
      target.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      counts.attempted = 1;
    }
    if (video && video.preload === 'none' && !video.readyState && video.networkState <= 1 &&
        (video.src || video.currentSrc || video.querySelector?.('source[src]'))) {
      video.preload = 'metadata'; // load() would abort an in-flight player request.
      counts.attempted = 1;
    }
  } else if (stage === 1 && video?.paused && !state.played) {
    const top = hit(video);
    if (!top || !(video.contains(top) || control?.contains(top))) return counts;
    state.target = host;
    state.played = video;
    counts.attempted = 1;
    try {
      video.muted = true;
      // A play handler can populate a source-less player. Autoplay policy
      // may reject or delay the promise while the document is hidden.
      video.play()?.catch(error => { if (error?.name !== 'AbortError') state.rejected = true; });
    } catch { counts.blocked++; }
  } else if (stage === 2 && control && !state.clicked) {
    const top = hit(control);
    // An aria-hidden child icon is a normal hit inside an accessible button.
    if (!top || !control.contains(top) || !eligible(control)) return counts;
    state.target = host;
    state.clicked = true;
    counts.attempted = counts.controls = 1;
    try {
      if (video) video.muted = true;
      control.click();
    } catch { counts.blocked++; }
  }
  return counts;
}
