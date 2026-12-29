// Classic script installed next to the observer. Only structured source
// declarations leave the page. The worker validates their URLs again.
(() => {
  function apiSources(data, baseUrl) {
    let base;
    if (typeof baseUrl !== 'string' || baseUrl.length > 8192) return [];
    try { base = new URL(baseUrl); } catch { return []; }
    if (!/^https?:$/.test(base.protocol) || base.username || base.password) return [];

    const players = [];
    let fields = 4096, nestedJSON = 64 * 1024, remaining = 128 * 1024 - 2;
    const mediaFile = /\.(?:mp4|m4v|webm|mov|mkv|flv|avi|wmv|3gp|ogv|m3u8?|mpd)$/i;
    const sourceList = /^(?:(?:all|video|media|playback)?sources?|(?:video)?streams?|streamingplaylists|mediadefinitions|renditions|progressive|variants|videoversions|formats|videoformats|files|transcodes|encodings?|playbackurls|videourls|videofiles|streamurls|videosrcs)$/;
    const qualityList = /^(?:video|stream|playback|available)?(?:qualities|quality(?:levels|list|map|options|sources|urls)?|resolutions|definitions?)$/;
    const collection = /^(?:playlist|playlistitems|videos|episodes|entries|clips|items|assets)$/;
    const mediaObject = /^(?:(?:video|playback|player)(?:config|options|data)?|clip|media|movie|streamingdata|asset|videoinfo)$/;
    const playerEnvelope = /^(?:(?:get|fetch|load|query|current|selected|main)?(?:watch|video|vod|stream|playback|media|movie|clip|episode|asset|player)(?:byid|byslug|byurl|player|data|info|config|configuration|details?|playback|response|result|page|item|payload|options|query|settings)?|config|configuration|embed|options|settings|content)$/;
    const direct = /^(?:(?:video|media|stream|source|play|playback|manifest|playlist|content|file|masterplaylist|download|progressive)(?:url|uri|src)|videofile|manifest)$/;
    const qualityKey = /^(?:video|videourl|source|file|url|src|quality)?(mp4|webm)?(\d{2,4}(?:p(?:\d{2,3})?)?|p\d{3,4}|\d{2,5}x\d{2,4}|sd|hd|fhd|fullhd|uhd|[248]k|original|low|medium|high)(mp4|webm)?(?:url|uri|src|file)?$/;
    const formatKey = /^(?:video|stream|playback)?(hls|dash|m3u8|mpd|mp4|webm)(?:manifest|master|playlist|stream)?(?:url|uri|src|file)?$/;
    const typeKeys = ['type', 'mimetype', 'mime', 'contenttype', 'encodingformat', 'format', 'ext', 'container',
      'protocol', 'streamtype', 'mediatype', 'filetype', 'sourcetype', 'videotype', 'fileextension'];
    const unrelated = /^(?:ad(?:$|s|vert|break|config|placement|tag|video)|sponsor|preroll|midroll|postroll|vast|analytics|tracking|telemetry|metrics|related|recommend|suggest|upnext|trailer|preview|teaser)/;
    const privateField = /^(?:comment|user|profile|viewerprofile|account|personal|auth|session|preferences|request|header|cookie|credential|token|private|password|secret|message|error)/;
    const personalList = /^(?:me$|viewer|myvideos|mylist|inbox|dms?$|conversation|chat|contacts?|history|watchlater|watchlist|recently(?:watched|viewed|played)|continuewatching|bookmark|saved|favou?rites?|liked|following|foryou)/;
    const ancillaryTopic = /notification|message|watchhistory|recommendation|suggestion|teaser|preview|trailer/;
    const unrelatedContent = value => {
      if (typeof value !== 'string' || value.length > 128) return false;
      const key = value.toLowerCase().replace(/[-_ ]/g, '').replace(/^(?:get|fetch|query|load|current)/, '');
      return privateField.test(key) || unrelated.test(key) || personalList.test(key) || ancillaryTopic.test(key);
    };
    // A personal list can also be the entire response, with no enclosing
    // key to distinguish it from a playlist of videos on the selected page.
    let endpoint = base.pathname;
    try { endpoint = decodeURIComponent(endpoint); } catch {}
    if (endpoint.split('/').some(part => unrelatedContent(part.replace(/\.json$/i, ''))) ||
        unrelatedContent(base.searchParams.get('operationName'))) return [];
    const jsonType = /^(?:(?:application|text)\/)?(?:[\w.-]+\+)?(?:json[5p]?|graphql)(?:;|$)/i;
    const nonVideo = /^(?:metadata|meta|images?|posters?|thumbnails?|thumbs?|subtitles?|captions?|tracks?|chapters?|audio(?!only).*|adaptiveformats|segments?|fragments?|chunks?|extensions)$/;
    const protectedKey = /^(?:(?:is|has)?(?:drm|protected|encrypted|drmprotected)|drm(?:info|data|type|schemes?|systems?|config|licenseurl)|contentprotection|keysystems?|license(?:server)?url|widevine|fairplay|playready)$/;
    const enabled = value => !!value && !(Array.isArray(value) && !value.length) &&
      !(typeof value === 'string' && /^(?:0|false|none|no|clear|off|null)$/i.test(value));
    const own = (obj, key) => obj && typeof obj === 'object' ? Object.getOwnPropertyDescriptor(obj, key)?.value : undefined;
    const structured = v => typeof v === 'object' || (typeof v === 'string' && v.length <= nestedJSON && /^\s*[{[]/.test(v));
    const mime = value => {
      if (typeof value !== 'string' || value.length > 256) return '';
      const type = value.split(';')[0].trim().toLowerCase().replace(/^\./, '');
      if (/^(?:hls|m3u8?|(?:application|audio|video)\/(?:vnd\.apple\.|x-)?mpegurl)$/.test(type)) return 'application/vnd.apple.mpegurl';
      if (/^(?:dash|mpd|mpeg-dash|application\/dash\+xml)$/.test(type)) return 'application/dash+xml';
      if (/^(?:mp4|webm)$/.test(type)) return 'video/' + type;
      if (/^video\/(?:mp4|webm|x-m4v|quicktime|x-matroska|x-flv|x-msvideo|x-ms-wmv|3gpp|ogg)$/.test(type)) return type;
      return '';
    };
    // Normalize snake_case, kebab-case and camelCase without copying
    // headers, request payloads or unrelated branches into the result.
    function record(value) {
      const obj = Object.create(null);
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        if (--fields < 0) return;
        if (key.length > 80) continue;
        const name = (key.includes('/') && mime(key)) || key.toLowerCase().replace(/[-_ ]/g, '');
        const item = own(value, key);
        if (protectedKey.test(name) && enabled(item)) return;
        if (name === 'request' && own(item, 'files')) obj.request = item;
        else if (!privateField.test(name) && !unrelated.test(name) && !nonVideo.test(name)) obj[name] = item;
      }
      if ([obj.isad, obj.isadvertisement, obj.issponsored, obj.ispreview, obj.isteaser, obj.istrailer, obj.isrecommended,
        obj.isaudioonly, obj.audioonly, obj.isvideoonly, obj.videoonly,
        obj.separateaudio, obj.initrange, obj.indexrange, obj.byterange, obj.segmentbase].some(enabled)) return;
      if ([obj.typename, obj.type, obj.kind, obj.role, obj.purpose, obj.placement, obj.section, obj.operationname].some(unrelatedContent)) return;
      if ([obj.hasaudio, obj.hasvideo, obj.muxed, obj.ismuxed].some(v => v != null && !enabled(v))) return;
      if (obj.acodec === 'none' || obj.vcodec === 'none') return;
      for (const key of [...typeKeys, 'kind', 'responsetype']) {
        const type = obj[key];
        if (typeof type !== 'string' || mime(type)) continue;
        if (unrelatedContent(type) || jsonType.test(type.trim()) ||
            /^(?:audio|audio[-_ ]?only|video[-_ ]?only|drm|widevine|fairplay|playready)$|^(?:audio|text|image|video)\/|^application\/xml/i.test(type)) return;
      }
      return obj;
    }

    // Only return quality tokens. Free-form names can include user data.
    function quality(value) {
      if (typeof value !== 'string' && typeof value !== 'number') return '';
      if (value.length > 64) return '';
      const label = String(value).normalize('NFKC').trim().replace(/\s+/g, ' ')
        .replace(/[×хХ]/g, 'x').replace(/(\d)[рР]/g, '$1p');
      if (/^(?:\d{2,4}|sd|hd|fhd|uhd|full hd|[248]k|original|source|low|medium|high|very high)$/i.test(label)) return label;
      return label.match(/\b(\d{2,5}\s*x\s*\d{2,4}|\d{2,4}p(?:\d{2,3})?)(?:[fu]?hd)?\b/i)?.[1] || '';
    }
    function player(obj) {
      const result = { current: '', sources: [], metadata: true };
      const title = obj?.title || obj?.videotitle || obj?.name;
      if (typeof title === 'string' && title.length <= 300 && !/https?:\/\/|[?&]\w+=|bearer /i.test(title) && !quality(title)) {
        result.title = title.trim().replace(/\s+/g, ' ');
      }
      return result;
    }
    function add(group, raw, type, labels) {
      if (group.sources.length >= 32 || (!group.sources.length && players.length >= 16)) return;
      if (raw.length > 8192 || /[\x00-\x1f<>"{}]/.test(raw)) return;
      raw = raw.trim();
      if (!raw || /^(?:[?#\[]|bearer\s)/i.test(raw)) return;
      if (!/[/?]/.test(raw) && !mediaFile.test(raw.split('#')[0]) &&
          !/^(?:manifest|playlist|master|stream|playback|hls|dash|\w+\.php)$/i.test(raw)) return;
      let u;
      try { u = new URL(raw, base); } catch { return; }
      if (!/^https?:$/.test(u.protocol) || u.username || u.password || (base.protocol === 'https:' && u.protocol !== 'https:')) return;
      u.hash = '';
      const url = u.href;
      if (url.length > 8192 || (u.origin === base.origin && u.pathname === base.pathname)) return;
      let path = u.pathname;
      try { path = decodeURIComponent(path); } catch {}
      // A labelled media endpoint may have neither a file extension nor a
      // MIME type. It remains unusable unless a subsequent HEAD confirms it.
      const labelledEndpoint = !type && labels.length && /\/(?:media|videos?|vod|streams?|files?|playback|renditions?)\//i.test(path);
      if (!mediaFile.test(path) && ((!type && !labelledEndpoint) ||
          /\/(?:watch|embed|player|page|about|auth|login|logout|register|accounts?|sessions?|private|admin|delete|remove|payment|billing)(?:[-_./]|$)/i.test(path))) return;
      if (/(?:^|\.)(?:ads?|analytics|tracker|tracking|telemetry|metrics)\.|(?:^|\.)(?:doubleclick\.net|googlesyndication\.com)$/i.test(u.hostname)) return;
      if (/\.(?:html?|json[5p]?|graphql|js|css|avif|gif|jpe?g|png|svg|webp|ts|m4s|m4f|cmfv|cmfa|aac|mp3|m4a|ogg|wav|opus|vtt|srt|key|pdf)$/i.test(path)) return;
      if (/\/(?:ads?|preroll|midroll|postroll|tracking|tracker|analytics|metrics|telemetry|teasers?|previews?|trailers?|graphql|json|init|(?:seg(?:ment)?|frag(?:ment)?|chunk)[-_]?\d+)(?:[-_./]|$)/i.test(path) ||
          /[?&](?:bytestart|byteend|range)=/i.test(u.search)) return;
      for (const [key, value] of u.searchParams) {
        if (/^(?:redirect|return)(?:_?url|_?uri)?$/i.test(key)) return;
        if (/^(?:format|output|type|mime|response(?:_?type|_?format)?|content_?type)$/i.test(key) && jsonType.test(value)) return;
      }
      if (type.startsWith('application/') && mediaFile.test(path) && !/\.(?:m3u8?|mpd)$/i.test(path)) return;
      const previous = group.sources.find(s => s.url === url);
      if (previous) {
        if (!previous.labels.length) previous.labels = labels;
        previous.type ||= type;
        return;
      }
      // Reserve space for a later duplicate with better labels and type.
      const source = { url, type, labels };
      const cost = JSON.stringify(source).length + 160 + (group.sources.length ? 0 : JSON.stringify(group).length + 1);
      if (cost > remaining) return;
      remaining -= cost;
      if (!group.sources.length) players.push(group);
      group.sources.push(source);
    }

    // Some APIs return a flat list of formats for multiple videos. Only
    // group siblings sharing a video identity, never a whole playlist.
    function list(items, depth, mode, group, type, labels) {
      const byVideo = new Map();
      for (let i = 0; i < Math.min(128, items.length) && --fields > 0; i++) {
        const item = own(items, i);
        const rendition = mode === 'root' && ['height', 'quality', 'label', 'resolution', 'qualityLabel'].some(k => quality(own(item, k)));
        if (mode !== 'source' && !rendition) {
          visit(item, depth + 1, mode === 'search' ? 'search' : 'item');
          continue;
        }
        // A feed can include each clip's own dimensions. Explicit sources
        // can also use id for a format, so only trust generic IDs at root.
        const ids = ['videoId', 'video_id', 'mediaId', 'media_id', 'clipId', 'contentId'];
        if (mode === 'root') ids.push('slug', 'id');
        const id = ids.map(k => own(item, k))
          .find(v => typeof v === 'number' || (typeof v === 'string' && v.length <= 128));
        const title = own(item, 'title');
        const key = id != null ? 'id:' + id : typeof title === 'string' && !quality(title) ? title : '';
        if (!byVideo.has(key)) byVideo.set(key, !key && group ? group : player({ title }));
        visit(item, depth + 1, 'source', byVideo.get(key), type, labels);
      }
    }

    function visit(value, depth, mode, group, type = '', labels = []) {
      if (!value || depth > 12 || fields <= 0 || remaining < 160) return;
      if (typeof value === 'string') {
        // Some APIs encode a configuration or response envelope as a
        // second JSON layer. Only source fields may hold plain URL strings.
        if (structured(value)) {
          nestedJSON -= value.length;
          try { visit(JSON.parse(value), depth + 1, mode, group, type, labels); } catch {}
        } else if (mode === 'source' || mode === 'item') add(group || player(), value, type, labels);
        return;
      }
      if (typeof value !== 'object') return;
      if (Array.isArray(value)) return list(value, depth, mode, group, type, labels);
      const obj = record(value);
      if (!obj) return;
      if (!group) group = player(obj);
      else if (mode === 'item' && !group.title && !group.sources.length) group.title = player(obj).title;
      const hints = [own(obj.height, 'value') ?? obj.height, obj.videoheight, own(obj.dimensions, 'height'),
        own(obj.resolution, 'height') ?? own(obj.resolution, 'label') ?? own(obj.resolution, 'value') ?? obj.resolution,
        obj.qualitylabel, own(obj.quality, 'label') ?? own(obj.quality, 'value') ?? own(obj.quality, 'name') ?? obj.quality,
        obj.label, obj.rendition, obj.definition, obj.res, obj.size, obj.displayname, obj.formatnote];
      if (mode === 'source') hints.push(obj.name, obj.title, obj.html, obj.text);
      labels = [...new Set([...hints.map(quality).filter(Boolean), ...labels])].slice(0, 4);
      type = typeKeys.map(k => mime(obj[k])).find(Boolean) || type;
      for (const key of Object.keys(obj)) {
        const item = obj[key];
        if (!item) continue;
        const qualityMatch = qualityKey.exec(key);
        const format = key.includes('/') ? mime(key) : mime(formatKey.exec(key)?.[1] || qualityMatch?.[1] || qualityMatch?.[3]);
        const level = qualityMatch?.[2]?.replace(/^p(\d+)$/, '$1p').replace(/^fullhd$/, 'Full HD')
          .replace(/^(?:sd|hd|fhd|uhd|[248]k)$/, s => s.toUpperCase());
        if (sourceList.test(key) || direct.test(key) || format || level || (qualityList.test(key) && structured(item)) ||
            (mode === 'source' && key === 'list' && structured(item)) ||
            (mode !== 'search' && /^(?:urls|downloads)$/.test(key))) {
          visit(item, depth + 1, 'source', group, format || type, level ? [level, ...labels].slice(0, 4) : labels);
        } else if (/^(?:file|src|url|link|uri)$/.test(key) || (mode === 'source' && /^(?:href|path)$/.test(key))) {
          if (mode !== 'search' || type || labels.length) visit(item, depth + 1, 'source', group, type, labels);
        } else if (key === 'value' && mode === 'source' && labels.length && typeof item === 'string' &&
                   item.length <= 8192 && mediaFile.test(item.split(/[?#]/, 1)[0])) {
          // Menu values are often indices or tokens. Require a real filename.
          add(group, item, type, labels);
        } else if (collection.test(key)) {
          visit(item, depth + 1, 'item');
        } else if (key === 'request') {
          // Some player configurations put playback formats under request.files.
          // Check both parents for protection and ignore all other request fields.
          const files = record(item)?.files;
          if (files && typeof files === 'object' && !Array.isArray(files)) {
            const formats = record(files);
            for (const k of ['progressive', 'hls', 'dash', 'mp4', 'webm']) {
              if (formats?.[k]) visit(formats[k], depth + 3, 'source', group, mime(k), labels);
            }
          }
        } else if (key === 'cdns' && type && typeof item === 'object') {
          // A mirrored playlist is still one stream. Keep its default CDN.
          const name = typeof obj.defaultcdn === 'string' ? obj.defaultcdn : Object.keys(item)[0];
          visit(own(item, name), depth + 1, 'source', group, type, labels);
        } else if (mediaObject.test(key)) {
          if (key !== 'video' || !type.startsWith('application/')) visit(item, depth + 1, 'item', group);
        } else if (/^(?:data|payload|result|response|edges|nodes|node)$/.test(key)) {
          visit(item, depth + 1, mode, group, type, labels);
        } else if (playerEnvelope.test(key) && structured(item)) {
          // Never descend into arbitrary GraphQL siblings. Even an inbox
          // item or watch-history entry can contain a perfectly valid player.
          visit(item, depth + 1, 'search');
        }
      }
    }
    visit(data, 0, 'root');
    return players;
  }

  globalThis[Symbol.for('VideoHelper.mediaScan')]?.setParser?.(apiSources);
})();
