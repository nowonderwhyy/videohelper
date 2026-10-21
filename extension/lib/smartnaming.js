// Smartnaming: rules that decide how downloaded files are named.
// The rules are written in a small subset of TOML (same format as VDH):
//
//   max_length = 64
//   template = '%title'
//
//   [[rule]]
//   url = 'foo.com'
//   template = 'foobar-%title'
//   directory = 'foo/bar'
//
// Pure ES module (no chrome.* calls) so the background worker can import it.

import { baseDomain } from './util.js';

export const DEFAULT_SMARTNAMING_SOURCE = `# Smartnaming rules for VideoHelper (TOML).
# A rule decides how downloaded files are named, based on the page URL,
# its title and CSS selectors.
#
# %title     is replaced with the video title (or the page title)
# %hostname  is replaced with the site name (youtube for www.youtube.com)
# %selector  is replaced with the text of the element matching \`selector\`
#
# Default rule:
max_length = 64
template = '%title'

# You can add as many rules as you want. The first matching rule wins.
#
# [[rule]]
# url = 'foo.com'
# template = 'foobar-%title'
# directory = 'foo/bar'
#
# This saves the file as Downloads/foo/bar/foobar-thetitle.mp4
#
# [[rule]]
# url = 'bar.com'
# max_length = 99
# template = '%title-%hostname-%selector'
# selector = 'h2.title'
# force_doc_title = true
# replace = [ { from = ' - Bar TV', to = '' } ]
`;

const DEFAULT_MAX_LENGTH = 64;
const MAX_FILENAME = 190;

const TOP_KEYS = {
  max_length: 'number',
  template: 'string',
  force_doc_title: 'boolean',
  directory: 'string',
  replace: 'replace',
};
const RULE_KEYS = {
  url: 'string',
  template: 'string',
  max_length: 'number',
  selector: 'string',
  directory: 'string',
  force_doc_title: 'boolean',
  replace: 'replace',
};

// ---------------------------------------------------------------------------
// TOML subset parser
// ---------------------------------------------------------------------------

class ParseError extends Error {
  constructor(message, line) {
    super(message);
    this.line = line;
  }
}

// Reads one value starting at text[pos]. Returns { value, pos }.
function readValue(text, pos, line) {
  pos = skipSpaces(text, pos);
  const ch = text[pos];
  if (ch === undefined) throw new ParseError('Missing value', line);

  if (ch === "'") {
    const end = text.indexOf("'", pos + 1);
    if (end < 0) throw new ParseError('Unterminated string (missing closing \')', line);
    return { value: text.slice(pos + 1, end), pos: end + 1 };
  }

  if (ch === '"') {
    let out = '';
    let i = pos + 1;
    while (i < text.length) {
      const c = text[i];
      if (c === '"') return { value: out, pos: i + 1 };
      if (c === '\\') {
        const n = text[i + 1];
        const map = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', b: '\b', f: '\f' };
        if (n in map) {
          out += map[n];
          i += 2;
          continue;
        }
        if (n === 'u' || n === 'U') {
          const len = n === 'u' ? 4 : 8;
          const hex = text.slice(i + 2, i + 2 + len);
          if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length !== len) throw new ParseError('Invalid unicode escape', line);
          out += String.fromCodePoint(parseInt(hex, 16));
          i += 2 + len;
          continue;
        }
        throw new ParseError(`Invalid escape sequence \\${n ?? ''}`, line);
      }
      if (c === '\n') break;
      out += c;
      i++;
    }
    throw new ParseError('Unterminated string (missing closing ")', line);
  }

  if (ch === '[') {
    const arr = [];
    pos++;
    for (;;) {
      pos = skipSpacesAndNewlines(text, pos);
      if (text[pos] === ']') return { value: arr, pos: pos + 1 };
      const r = readValue(text, pos, line);
      arr.push(r.value);
      pos = skipSpacesAndNewlines(text, r.pos);
      if (text[pos] === ',') {
        pos++;
        continue;
      }
      if (text[pos] === ']') return { value: arr, pos: pos + 1 };
      throw new ParseError('Expected "," or "]" in array', line);
    }
  }

  if (ch === '{') {
    const obj = {};
    pos++;
    pos = skipSpaces(text, pos);
    if (text[pos] === '}') return { value: obj, pos: pos + 1 };
    for (;;) {
      pos = skipSpaces(text, pos);
      const k = readKey(text, pos, line);
      pos = skipSpaces(text, k.pos);
      if (text[pos] !== '=') throw new ParseError(`Expected "=" after "${k.key}"`, line);
      const r = readValue(text, pos + 1, line);
      if (k.key in obj) throw new ParseError(`Duplicate key "${k.key}"`, line);
      obj[k.key] = r.value;
      pos = skipSpaces(text, r.pos);
      if (text[pos] === ',') {
        pos++;
        continue;
      }
      if (text[pos] === '}') return { value: obj, pos: pos + 1 };
      throw new ParseError('Expected "," or "}" in inline table', line);
    }
  }

  const rest = text.slice(pos);
  let m = rest.match(/^(true|false)(?![A-Za-z0-9_])/);
  if (m) return { value: m[1] === 'true', pos: pos + m[0].length };
  m = rest.match(/^[+-]?(\d[\d_]*)(\.\d[\d_]*)?([eE][+-]?\d+)?(?![A-Za-z0-9_.])/);
  if (m) return { value: Number(m[0].replace(/_/g, '')), pos: pos + m[0].length };

  throw new ParseError(`Invalid value "${rest.split(/[\s,\]}]/)[0]}" (strings need quotes)`, line);
}

function readKey(text, pos, line) {
  const ch = text[pos];
  if (ch === '"' || ch === "'") {
    const r = readValue(text, pos, line);
    return { key: r.value, pos: r.pos };
  }
  const m = text.slice(pos).match(/^[A-Za-z0-9_-]+/);
  if (!m) throw new ParseError('Expected a key', line);
  return { key: m[0], pos: pos + m[0].length };
}

function skipSpaces(text, pos) {
  while (pos < text.length && (text[pos] === ' ' || text[pos] === '\t')) pos++;
  return pos;
}

function skipSpacesAndNewlines(text, pos) {
  for (;;) {
    while (pos < text.length && /\s/.test(text[pos])) pos++;
    if (text[pos] === '#') {
      while (pos < text.length && text[pos] !== '\n') pos++;
      continue;
    }
    return pos;
  }
}

// Removes a trailing "# comment" that is not inside a string.
function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (quote === '"' && c === '\\') {
        i++;
        continue;
      }
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

// Counts unclosed [ and { outside strings, to support multi-line arrays.
function openBrackets(text) {
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (quote === '"' && c === '\\') {
        i++;
        continue;
      }
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') depth--;
  }
  return depth;
}

// Returns { top: {key: {value, line}}, rules: [{line, keys: {key: {value, line}}}] }
function parseToml(source) {
  const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n');
  const top = {};
  const rules = [];
  let current = top;

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    let text = stripComment(lines[i]).trim();
    if (!text) continue;

    if (text.startsWith('[[')) {
      const m = text.match(/^\[\[\s*([A-Za-z0-9_-]+)\s*\]\]$/);
      if (!m) throw new ParseError('Invalid table header', lineNo);
      if (m[1] !== 'rule') throw new ParseError(`Unknown table [[${m[1]}]] (only [[rule]] is supported)`, lineNo);
      const rule = { line: lineNo, keys: {} };
      rules.push(rule);
      current = rule.keys;
      continue;
    }
    if (text.startsWith('[')) {
      const name = text.replace(/^\[|\].*$/g, '');
      throw new ParseError(`Unsupported table [${name}] (use [[rule]])`, lineNo);
    }

    // Join continuation lines for multi-line arrays / inline tables.
    let startLine = lineNo;
    while (openBrackets(text) > 0 && i + 1 < lines.length) {
      i++;
      text += '\n' + stripComment(lines[i]);
    }

    const k = readKey(text, 0, startLine);
    let pos = skipSpaces(text, k.pos);
    if (text[pos] !== '=') throw new ParseError(`Expected "=" after "${k.key}"`, startLine);
    const r = readValue(text, pos + 1, startLine);
    pos = skipSpacesAndNewlines(text, r.pos);
    if (pos < text.length) throw new ParseError(`Unexpected text after value: "${text.slice(pos).trim()}"`, startLine);
    if (k.key in current) throw new ParseError(`Duplicate key "${k.key}"`, startLine);
    current[k.key] = { value: r.value, line: startLine };
  }
  return { top, rules };
}

function checkType(key, entry, expected, where) {
  const { value, line } = entry;
  if (expected === 'string') {
    if (typeof value !== 'string') throw new ParseError(`"${key}" must be a string${where}`, line);
  } else if (expected === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 1)
      throw new ParseError(`"${key}" must be a positive number${where}`, line);
  } else if (expected === 'boolean') {
    if (typeof value !== 'boolean') throw new ParseError(`"${key}" must be true or false${where}`, line);
  } else if (expected === 'replace') {
    if (!Array.isArray(value)) throw new ParseError(`"replace" must be an array like [ { from = 'a', to = 'b' } ]${where}`, line);
    for (const item of value) {
      if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.from !== 'string' || typeof item.to !== 'string')
        throw new ParseError(`Each "replace" item needs from = '…' and to = '…'${where}`, line);
      if (item.from.length === 0) throw new ParseError(`"replace" from = '' is empty${where}`, line);
    }
  }
}

export function parseSmartnaming(source) {
  try {
    const { top, rules } = parseToml(source);

    for (const key of Object.keys(top)) {
      if (!(key in TOP_KEYS)) throw new ParseError(`Unknown key "${key}"`, top[key].line);
      checkType(key, top[key], TOP_KEYS[key], '');
    }
    if (!top.template || top.template.value.trim().length === 0)
      throw new ParseError('Default "template = …" is missing or empty', top.template ? top.template.line : 1);

    const default_ = {
      template: top.template.value,
      max_length: top.max_length ? Math.floor(top.max_length.value) : DEFAULT_MAX_LENGTH,
      force_doc_title: top.force_doc_title ? top.force_doc_title.value : false,
      directory: top.directory ? top.directory.value : '',
      replace: top.replace ? top.replace.value.map((r) => ({ from: r.from, to: r.to })) : [],
    };

    const out = [];
    rules.forEach((rule, idx) => {
      const where = ` in rule ${idx + 1}`;
      for (const key of Object.keys(rule.keys)) {
        if (!(key in RULE_KEYS)) throw new ParseError(`Unknown key "${key}"${where}`, rule.keys[key].line);
        checkType(key, rule.keys[key], RULE_KEYS[key], where);
      }
      const k = rule.keys;
      if (!k.url || k.url.value.trim().length === 0)
        throw new ParseError(`"url = …" is missing or empty${where}`, k.url ? k.url.line : rule.line);
      if (k.template && k.template.value.trim().length === 0) throw new ParseError(`"template" is empty${where}`, k.template.line);
      if (k.selector && k.selector.value.trim().length === 0) throw new ParseError(`"selector" is empty${where}`, k.selector.line);
      out.push({
        url: k.url.value.trim().toLowerCase(),
        template: k.template ? k.template.value : null,
        max_length: k.max_length ? Math.floor(k.max_length.value) : null,
        selector: k.selector ? k.selector.value.trim() : null,
        directory: k.directory ? k.directory.value : null,
        force_doc_title: k.force_doc_title ? k.force_doc_title.value : null,
        replace: k.replace ? k.replace.value.map((r) => ({ from: r.from, to: r.to })) : [],
      });
    });

    return { ok: true, value: { default_, rules: out } };
  } catch (e) {
    if (e instanceof ParseError) {
      return { ok: false, error: `${e.message} (line ${e.line})`, line: e.line };
    }
    return { ok: false, error: String(e && e.message ? e.message : e), line: null };
  }
}

let defaultCompiled = null;
function getDefaultCompiled() {
  if (!defaultCompiled) defaultCompiled = parseSmartnaming(DEFAULT_SMARTNAMING_SOURCE).value;
  return defaultCompiled;
}

function ruleMatches(ruleUrl, pageUrl) {
  if (!ruleUrl) return false;
  let hostname = '';
  try {
    hostname = new URL(pageUrl).hostname.toLowerCase();
  } catch {
    /* not a URL */
  }
  if (hostname && (hostname === ruleUrl || hostname.endsWith('.' + ruleUrl))) return true;
  return String(pageUrl || '').toLowerCase().includes(ruleUrl);
}

// Finds the first rule matching pageUrl and merges it over the default rule.
export function findRule(compiled, pageUrl) {
  const c = compiled && compiled.default_ ? compiled : getDefaultCompiled();
  const d = c.default_;
  const merged = {
    url: null,
    template: d.template,
    max_length: d.max_length || DEFAULT_MAX_LENGTH,
    selector: null,
    directory: d.directory || '',
    force_doc_title: !!d.force_doc_title,
    replace: [...(d.replace || [])],
  };
  const rule = (c.rules || []).find((r) => ruleMatches(r.url, pageUrl));
  if (!rule) return merged;
  return {
    url: rule.url,
    template: rule.template ?? merged.template,
    max_length: rule.max_length ?? merged.max_length,
    selector: rule.selector ?? null,
    directory: rule.directory ?? merged.directory,
    force_doc_title: rule.force_doc_title ?? merged.force_doc_title,
    replace: [...merged.replace, ...(rule.replace || [])],
  };
}

// "www.youtube.com" -> "youtube", "news.bbc.co.uk" -> "bbc"
function siteLabel(hostname) {
  if (!hostname) return '';
  const h = String(hostname).toLowerCase().replace(/^\.+|\.+$/g, '');
  if (!h.includes('.')) return h;
  return baseDomain(h).split('.')[0];
}

function cut(s, max) {
  const chars = Array.from(s);
  return chars.length > max ? chars.slice(0, max).join('') : s;
}

// Builds { basename, subdir } for a download.
export function applySmartnaming(rule, { title, doc_title, hostname, selector_text } = {}) {
  const r = rule || findRule(null, '');
  const clean = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');
  const mediaTitle = clean(title);
  const docTitle = clean(doc_title);
  const titleValue = r.force_doc_title ? docTitle || mediaTitle : mediaTitle || docTitle;
  const values = {
    title: titleValue,
    hostname: siteLabel(hostname),
    selector: clean(selector_text),
  };
  const maxLength = Math.min(r.max_length || DEFAULT_MAX_LENGTH, MAX_FILENAME);

  // A placeholder with no value disappears together with one separator in front of it.
  let name = String(r.template || '%title').replace(/([ \-_]?)%(title|hostname|selector)/g, (_, sep, key) =>
    values[key] ? sep + values[key] : '',
  );
  name = name || values.title || values.hostname || '';
  name = cut(cleanSegment(name, MAX_FILENAME), maxLength);
  for (const { from, to } of r.replace || []) {
    if (from) name = name.split(from).join(to);
  }
  name = cleanSegment(cut(cleanSegment(name, MAX_FILENAME), maxLength), maxLength);

  return { basename: name || 'no-name', subdir: sanitizeSubdir(r.directory || '') };
}

// ---------------------------------------------------------------------------
// Filename safety (Windows rules)
// ---------------------------------------------------------------------------

const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i;

function cleanSegment(s, max = MAX_FILENAME) {
  let out = String(s ?? '').normalize('NFC');
  out = out.replace(/[\r\n\t]+/g, ' ');
  // Control chars, bidi/zero-width marks, and characters Windows forbids.
  out = out.replace(/[\p{Cc}​-‏‪-‮⁠-⁩﻿]/gu, '');
  out = out.replace(/[<>:"/\\|?*]/g, '');
  out = out.replace(/\s+/g, ' ');
  out = out.replace(/-{2,}/g, '-');
  out = out.replace(/^[\s.\-_]+/u, '');
  out = cut(out, max);
  out = out.replace(/[\s.\-_]+$/u, '');
  const stem = out.split('.')[0].trim();
  if (RESERVED.test(stem)) out = '_' + out;
  return out;
}

export function sanitizeFilename(s, maxLength = MAX_FILENAME) {
  return cleanSegment(s, Math.min(maxLength, MAX_FILENAME)) || 'no-name';
}

// Safe relative path like "a/b": no "..", no drive letters, no absolute paths.
export function sanitizeSubdir(s) {
  let p = String(s ?? '').trim();
  p = p.replace(/^[a-zA-Z]:/, '');
  const parts = p
    .split(/[\\/]+/)
    .map((seg) => seg.trim())
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .map((seg) => cleanSegment(seg, 100))
    .filter((seg) => seg && seg !== '.' && seg !== '..');
  return parts.join('/');
}
