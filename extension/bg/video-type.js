// Injected in the isolated world of the muted copy. Keep any file bytes
// inside that document and return only the verified type and dimensions.
export async function videoType(url, api = false, measure = false) {
  const valid = () => !document[Symbol.for('VideoHelper.scanCancelled')] &&
    !document[Symbol.for('VideoHelper.playerInitialization')]?.encrypted &&
    document.hidden && !document.hasFocus() && !document.prerendering;
  if (!valid() || new URL(url).origin !== location.origin) return;
  const local = url.startsWith('blob:');
  if (local && (api || !measure)) return;
  const matches = v => !v.mediaKeys && !v.srcObject && (api || v.currentSrc === url || v.src === url ||
    Array.from(v.querySelectorAll(':scope > source[src]')).slice(0, 16).some(s => s.src === url));
  // Match the main scanner's open-shadow-root traversal. A second video
  // after the snapshot invalidates the association with this one player.
  const roots = [document];
  let video, remaining = 24000;
  for (const root of roots) {
    const walker = document.createTreeWalker(root, 1);
    let el;
    while ((el = walker.nextNode())) {
      if (--remaining < 0 || roots.length > 32) return;
      if (el.shadowRoot) roots.push(el.shadowRoot);
      if (el.localName !== 'video') continue;
      if (video) return;
      video = el;
    }
  }
  if (!video || !video.isConnected || !matches(video)) return;
  const request = { mode: 'same-origin', credentials: api ? 'omit' : 'same-origin', cache: 'no-store',
    redirect: 'error', signal: AbortSignal.timeout(1800) };
  const mime = response => response.headers.get('content-type')?.split(';')[0].trim().toLowerCase().slice(0, 100) || '';
  const unknown = type => !type || /^(?:application|binary)\/octet-stream$/.test(type);
  const mp4 = type => /^video\/(?:mp4|x-m4v)$/.test(type);
  let confirmed;
  try {
    // For a complete Blob that the player already fetched, sample its
    // exact local object URL. Never issue another request for the backing file.
    const head = local ? null : await fetch(url, { ...request, method: 'HEAD' });
    if (head?.status === 429) return { rateLimited: true };
    if (head && !head.ok && ![405, 501].includes(head.status)) return;
    const type = head?.ok ? mime(head) : '';
    if (!unknown(type)) confirmed = type;
    const parse = globalThis[Symbol.for('VideoHelper.mp4Info')];
    const inspect = typeof parse === 'function' && (unknown(type) || (measure && mp4(type)));
    if ((local || confirmed) && !inspect) return confirmed;
    // A server that rejects HEAD can still provide a media type on GET.
    // Otherwise require advertised byte ranges before making another request.
    if (head?.ok && head.headers.get('accept-ranges')?.toLowerCase() !== 'bytes') return confirmed;
    if (!valid() || !video.isConnected || !matches(video)) return;
    const size = Number(head?.headers.get('content-length'));
    const end = inspect && (!size || size > 32768) ? 32767 : 0;
    const response = await fetch(url, { ...request, headers: { Range: 'bytes=0-' + end } });
    try {
      if (response.status === 429) return { rateLimited: true };
      if (!valid() || !matches(video) || !response.ok) return;
      const actual = mime(response);
      if (!unknown(actual)) confirmed = actual;
      // Do not consume a full response if the server ignored Range, or a
      // fragment, compressed response, malformed range or unrelated format.
      if (end && response.status === 206 && (unknown(actual) || mp4(actual)) &&
          !response.headers.get('content-encoding') && Number(response.headers.get('content-length')) === end + 1) {
        const span = /^bytes 0-32767\/(\d+)$/i.exec(response.headers.get('content-range') || '');
        if (span && Number(span[1]) > end + 1) {
          const reader = response.body.getReader();
          const bytes = new Uint8Array(end + 1);
          let offset = 0;
          try {
            while (offset < bytes.length && valid()) {
              const { done, value } = await reader.read();
              if (done || !value.length || offset + value.length > bytes.length) return confirmed;
              bytes.set(value, offset);
              offset += value.length;
            }
          } finally {
            reader.releaseLock();
          }
          if (!valid() || !video.isConnected || !matches(video)) return;
          const info = parse(bytes);
          if (info?.protected) return { protected: true };
          if (info?.height) return { type: 'video/mp4', height: info.height };
        }
      }
    } finally {
      response.body?.cancel().catch(() => {});
    }
  } catch {} // A failed range read cannot erase a valid HEAD response.
  return confirmed;
}
