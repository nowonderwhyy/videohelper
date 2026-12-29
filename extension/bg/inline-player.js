// Classic script for the temporary tab. Parse complete data literals only.
// The observer passes each result through apiSources before taking a snapshot.
(() => {
  const identifier = /^[a-zA-Z_$][\w$]*$/;
  const config = /^(?:video|player|videoplayer|playback|quality)(?:config|configuration|options|settings|data)$/i;
  const sources = /^(?:(?:video|player|media|playback)?(?:sources|qualities|quality(?:map|list|levels|options|urls)?)|mediadefinitions)$/i;
  const unrelated = /^(?:ads?$|ad(?:s|vert|player|slot|tag|config|break)|sponsor|preroll|midroll|postroll|vast|analytics|tracking|recommend|related|preview|teaser|trailer|user|profile|account|session|auth|header|cookie|credential|token|password|private|secret)/i;
  const invalid = () => { throw new SyntaxError('Expected a literal player configuration'); };
  const escapes = { __proto__: null, n: '\n', t: '\t', r: '\r', f: '\f', b: '\b', v: '\v', '"': '"', "'": "'", '\\': '\\', '/': '/' };
  function string(token) {
    if (!/^['"]/.test(token)) invalid();
    return token.slice(1, -1).replace(/\\(u[\da-f]{4}|x[\da-f]{2}|.)/gi, (_, code) => {
      if (code.length > 1 && /^[ux]/.test(code)) return String.fromCharCode(parseInt(code.slice(1), 16));
      return escapes[code] ?? invalid();
    });
  }

  function parseInline(text) {
    if (typeof text !== 'string' || text.length > 65536 || /<!--|-->|^#!/.test(text)) return [];
    // Keep comments and quoted strings atomic. Decline ambiguous regular
    // expressions, templates and malformed strings instead of searching inside.
    const lexer = /\s+|\/\/[^\r\n\u2028\u2029]*|\/\*[\s\S]*?\*\/|"(?:[^"\\\r\n\u2028\u2029]|\\.)*"|'(?:[^'\\\r\n\u2028\u2029]|\\.)*'|[a-zA-Z_$][\w$]*|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|./g;
    const tokens = [];
    for (const [token] of text.matchAll(lexer)) {
      if (/^\s|^\/[/*]/.test(token)) continue;
      if (/^['"/\\\x60]$/.test(token) || token.length > 8194 || tokens.length >= 4096) return [];
      tokens.push(token);
    }
    let i = 0;
    function take(token) {
      if (tokens[i] !== token) return false;
      i++;
      return true;
    }
    const expect = token => take(token) || invalid();

    function value(depth = 0) {
      if (depth > 12) invalid();
      const t = tokens[i++];
      if (/^['"]/.test(t)) return string(t);
      if (t === 'true' || t === 'false') return t === 'true';
      if (t === 'null') return null;
      if (/^-?\d/.test(t) && Number.isFinite(Number(t))) return Number(t);
      if (t !== '[' && t !== '{') invalid();
      const array = t === '[', end = array ? ']' : '}';
      const result = array ? [] : Object.create(null);
      while (!take(end)) {
        if (array) result.push(value(depth + 1));
        else {
          const raw = tokens[i++];
          const key = identifier.test(raw) || /^\d+$/.test(raw) ? raw : string(raw);
          if (!key || key.length > 96 || /^(?:__proto__|constructor|prototype)$/.test(key) || Object.hasOwn(result, key)) invalid();
          expect(':');
          // Validate even omitted fields. A callback anywhere invalidates this object.
          const item = value(depth + 1);
          if (!unrelated.test(key.replace(/[-_ ]/g, ''))) result[key] = item;
        }
        if (!take(',')) { expect(end); break; }
      }
      return result;
    }

    function playerId() {
      const id = string(tokens[i++]);
      if (id.length > 256 || id.split(/[^a-z0-9]+/i).some(part => unrelated.test(part))) invalid();
    }
    function setup() {
      const declaration = take('const') || take('let') || take('var');
      if (!declaration && (take('window') || take('globalThis'))) expect('.');
      let name = '';
      if (declaration || tokens[i + 1] === '=') {
        if (!identifier.test(tokens[i])) return;
        name = tokens[i++].replace(/_/g, '');
        if (unrelated.test(name)) return;
        expect('=');
      }
      if (take('jwplayer')) {
        expect('(');
        if (!take(')')) { playerId(); expect(')'); }
        expect('.'); expect('setup'); expect('(');
      } else if (take('videojs')) {
        expect('('); playerId(); expect(',');
      } else if (take('new')) {
        if (!take('Artplayer') && !take('DPlayer')) return;
        expect('(');
      } else if (sources.test(name) && ['[', '{'].includes(tokens[i])) {
        return { sources: value() };
      } else if (config.test(name) && tokens[i] === '{') {
        return value();
      } else return;
      if (tokens[i] !== '{') return;
      const data = value();
      take(',');
      expect(')');
      return data;
    }

    // Only top-level statements. Never recover by matching a second setup
    // inside an unsupported expression, function body or object.
    const found = [], stack = [];
    for (let end = 0; end <= tokens.length; end++) {
      const t = tokens[end];
      if (t === '{' || t === '[' || t === '(') stack.push(t === '{' ? '}' : t === '[' ? ']' : ')');
      if ((t === '}' || t === ']' || t === ')') && stack.pop() !== t) return [];
      if (stack.length || (t !== ';' && t !== undefined)) continue;
      try {
        const data = setup();
        if (data && i === end && Object.keys(data).length) found.push(data);
      } catch {} // One invalid statement must not suppress independent players.
      if (found.length >= 8) break;
      i = end + 1;
    }
    return found;
  }
  globalThis[Symbol.for('VideoHelper.mediaScan')]?.setInlineParser?.(parseInline);
})();
