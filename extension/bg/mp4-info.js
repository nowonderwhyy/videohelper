// Classic isolated-world script. Read only the named boxes of a fast-start
// MP4. Never search the media payload for strings that resemble box names.
(() => {
  const protectedBox = /^(?:enc[afmstv]|drmi|drms|pssh|sinf|schi|schm|senc|tenc|ipro|odkm)$/;
  const videoCodec = /^(?:avc[1-4]|hvc1|hev1|av01|vp0[89]|mp4v|dvh1|dvhe|dva1|dvav)$/;

  function mp4Info(bytes) {
    if (!ArrayBuffer.isView(bytes) || Object.prototype.toString.call(bytes) !== '[object Uint8Array]' ||
        bytes.byteLength < 24 || bytes.byteLength > 32768) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const code = pos => String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
    const check = valid => { if (!valid) throw new RangeError(); };
    let protectedMedia = false, unsupported = false;

    // Only a top-level mdat can run past the end of this prefix. Every
    // nested size must fit in its own parent, including extended headers.
    function boxes({ start, end }, skip = 0, top = false) {
      const result = [];
      for (let pos = start + skip; pos < end;) {
        check(end - pos >= 8);
        const type = code(pos + 4);
        let size = view.getUint32(pos);
        let data = pos + 8;
        if (size === 1) {
          check(end - pos >= 16);
          size = Number(view.getBigUint64(data));
          data += 8;
        } else if (!size && top && type === 'mdat') {
          size = end - pos;
        }
        check(Number.isSafeInteger(size) && size >= data - pos);
        check(size <= end - pos || (top && type === 'mdat'));
        const next = Math.min(pos + size, end);
        // W3C ISO Common Encryption signaling includes encrypted sample
        // entries, protection boxes and the 'seig' sample group.
        if (protectedBox.test(type)) protectedMedia = true;
        if (type === 'sgpd' || type === 'sbgp') {
          check(next - data >= 8);
          if (code(data + 4) === 'seig') protectedMedia = true;
        }
        if (/^(?:moof|mvex|mfra|styp|sidx|traf|trex|uuid|saiz|saio)$/.test(type)) unsupported = true;
        result.push({ type, start: data, end: next });
        pos = next;
      }
      return result;
    }
    function one(list, type, minimum = 0) {
      const found = list.filter(box => box.type === type);
      check(found.length === 1 && found[0].end - found[0].start >= minimum);
      return found[0];
    }

    let height;
    try {
      const file = boxes({ start: 0, end: bytes.length }, 0, true);
      const ftyp = one(file, 'ftyp', 8);
      check(file[0] === ftyp && (ftyp.end - ftyp.start) % 4 === 0);
      for (let pos = ftyp.start; pos < ftyp.end; pos += 4) {
        if (pos === ftyp.start + 4) continue; // minor version
        const brand = code(pos);
        // A brand can permit encryption without declaring that this track
        // uses it. Require an actual protection box for the protected flag.
        if (/^(?:isc2|M4P |M4V |piff|dash|msdh|msix|cmf.)$/.test(brand)) unsupported = true;
        if (pos === ftyp.start && !/^(?:iso[m2-9abc]|mp4[12]|avc1|hvc1|hev1|av01)$/.test(brand)) unsupported = true;
      }
      const movie = boxes(one(file, 'moov'));
      for (const track of movie.filter(box => box.type === 'trak')) {
        const children = boxes(track);
        const media = boxes(one(children, 'mdia'));
        const handler = one(media, 'hdlr', 24);
        const kind = code(handler.start + 8);
        const table = one(boxes(one(media, 'minf')), 'stbl');
        const stsd = one(boxes(table), 'stsd', 8);
        const entries = boxes(stsd, 8);
        check(!view.getUint32(stsd.start) && entries.length > 0 && entries.length === view.getUint32(stsd.start + 4));
        if (kind === 'soun') {
          for (const entry of entries) {
            check(entry.end - entry.start >= 28 && !view.getUint16(entry.start + 8));
            boxes(entry, 28); // AudioSampleEntry v0 can also contain sinf.
          }
          continue;
        }
        check(kind === 'vide' && !view.getUint32(handler.start) && !height && entries.length === 1);
        const entry = entries[0];
        check(videoCodec.test(entry.type) && entry.end - entry.start >= 78);
        boxes(entry, 78); // VisualSampleEntry extensions
        check(view.getUint16(entry.start + 6)); // nonzero data reference
        const width = view.getUint16(entry.start + 24);
        height = view.getUint16(entry.start + 26);
        check(width > 0 && width <= 16384 && height >= 90 && height <= 8640);
        // The tkhd display dimensions are 16.16 fixed point. Decline
        // ambiguous scaling rather than assigning an incorrect resolution.
        const header = one(children, 'tkhd', 84);
        const version = bytes[header.start];
        check(version <= 1 && header.end - header.start === (version ? 96 : 84));
        check(view.getUint32(header.start + (version ? 20 : 12))); // nonzero track ID
        check(view.getUint32(header.end - 8) && view.getUint32(header.end - 4) === height * 65536);
      }
    } catch {
      unsupported = true;
    }
    if (protectedMedia) return { protected: true };
    return height && !unsupported ? { height } : null;
  }

  globalThis[Symbol.for('VideoHelper.mp4Info')] = mp4Info;
})();
