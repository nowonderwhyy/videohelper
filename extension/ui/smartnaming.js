import { getSettings, applyAppearance } from '../lib/settings.js';
import { escapeHtml, debounce, hostnameOf } from '../lib/util.js';
import { DEFAULT_SMARTNAMING_SOURCE, parseSmartnaming, findRule, applySmartnaming } from '../lib/smartnaming.js';

const $ = (id) => document.getElementById(id);
const code = $('code');

let compiled = null; // last valid compiled rules
let errorLine = null;
let lastSaved = null;
let preferredExt = 'mp4';
let folderPrefix = 'Downloads/';
let pathSep = '/';

function toast(message, ms = 2200) {
  const el = $('toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (el.hidden = true), ms);
}

// ---- Syntax highlighting -------------------------------------------------

function highlightString(raw) {
  // raw includes the quotes; mark %placeholders inside
  return `<span class="t-string">${escapeHtml(raw).replace(/%(title|hostname|selector)/g, '<span class="t-ph">%$1</span>')}</span>`;
}

function highlightValue(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '#') {
      out += `<span class="t-comment">${escapeHtml(text.slice(i))}</span>`;
      break;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== c) {
        if (c === '"' && text[j] === '\\') j++;
        j++;
      }
      out += highlightString(text.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    const rest = text.slice(i);
    let m = rest.match(/^(true|false)\b/) || rest.match(/^[+-]?\d[\d_]*(\.\d+)?/);
    if (m && !/[A-Za-z0-9_]/.test(text[i - 1] || '')) {
      out += `<span class="t-number">${escapeHtml(m[0])}</span>`;
      i += m[0].length;
      continue;
    }
    m = rest.match(/^([A-Za-z0-9_-]+)(\s*=)/);
    if (m && /[{,\s]/.test(text[i - 1] || ' ')) {
      out += `<span class="t-key">${escapeHtml(m[1])}</span>${escapeHtml(m[2])}`;
      i += m[0].length;
      continue;
    }
    out += escapeHtml(c);
    i++;
  }
  return out;
}

function highlightLine(line) {
  const trimmed = line.trim();
  if (trimmed.startsWith('#')) return `<span class="t-comment">${escapeHtml(line)}</span>`;
  if (trimmed.startsWith('[')) {
    const idx = line.indexOf('#');
    const head = idx >= 0 ? line.slice(0, idx) : line;
    const tail = idx >= 0 ? line.slice(idx) : '';
    return `<span class="t-table">${escapeHtml(head)}</span>${tail ? `<span class="t-comment">${escapeHtml(tail)}</span>` : ''}`;
  }
  const m = line.match(/^(\s*)([A-Za-z0-9_-]+)(\s*=)(.*)$/);
  if (m) return `${m[1]}<span class="t-key">${escapeHtml(m[2])}</span>${escapeHtml(m[3])}${highlightValue(m[4])}`;
  return highlightValue(line);
}

function renderEditor() {
  const lines = code.value.split('\n');
  $('highlight').innerHTML = lines
    .map((l, i) => `<span class="line${errorLine === i + 1 ? ' error' : ''}">${highlightLine(l) || ' '}</span>`)
    .join('');
  $('gutter_inner').innerHTML = lines.map((_, i) => `<div${errorLine === i + 1 ? ' class="error"' : ''}>${i + 1}</div>`).join('');
  syncScroll();
}

function syncScroll() {
  $('highlight').style.transform = `translate(${-code.scrollLeft}px, ${-code.scrollTop}px)`;
  $('gutter_inner').style.transform = `translateY(${-code.scrollTop}px)`;
}

// ---- Validation + saving -------------------------------------------------

const save = debounce(async (source) => {
  if (source === lastSaved) return;
  await chrome.storage.local.set({ smartnaming_source: source });
  lastSaved = source;
  setStatus(true, 'valid · saved');
}, 500);

function setStatus(ok, text) {
  const s = $('status');
  s.classList.toggle('invalid', !ok);
  s.textContent = text;
  s.title = text;
}

function validate() {
  const source = code.value;
  const r = parseSmartnaming(source);
  if (r.ok) {
    compiled = r.value;
    errorLine = null;
    setStatus(true, source === lastSaved ? 'valid' : 'valid · saving…');
    save(source);
  } else {
    errorLine = r.line;
    setStatus(false, `${r.error} · not saved`);
  }
  renderEditor();
  runTest();
}

// ---- Test box --------------------------------------------------------------

function runTest() {
  const url = $('test_url').value.trim();
  const title = $('test_title').value;
  const docTitle = $('test_doc_title').value;
  const selectorText = $('test_selector').value;
  const result = $('test_result');
  const ruleInfo = $('test_rule');

  if (!compiled) {
    result.innerHTML = '<span class="dim">Fix the error above to try your rules.</span>';
    ruleInfo.textContent = '';
    return;
  }
  const rule = findRule(compiled, url);
  const { basename, subdir } = applySmartnaming(rule, {
    title,
    doc_title: docTitle,
    hostname: hostnameOf(url) || url,
    selector_text: selectorText,
  });
  result.innerHTML = `<span class="dim">${escapeHtml(folderPrefix)}</span>${subdir ? escapeHtml(subdir.split('/').join(pathSep)) + pathSep : ''}${escapeHtml(basename)}<span class="dim">.${preferredExt}</span>`;
  ruleInfo.textContent = rule.url
    ? `Matched rule: url = '${rule.url}'${rule.selector ? ` · selector = '${rule.selector}'` : ''}`
    : 'Using the default rule (no [[rule]] matched this URL).';
}

// ---- Editing helpers -------------------------------------------------------

function insertText(text) {
  // execCommand keeps the native undo stack working.
  if (!document.execCommand('insertText', false, text)) {
    const { selectionStart: s, selectionEnd: e } = code;
    code.setRangeText(text, s, e, 'end');
  }
}

code.addEventListener('keydown', (e) => {
  if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.altKey) {
    e.preventDefault();
    insertText('  ');
  } else if (e.key === 'Enter' && !e.ctrlKey && !e.altKey) {
    // Keep indentation of the current line.
    const before = code.value.slice(0, code.selectionStart);
    const indent = before.slice(before.lastIndexOf('\n') + 1).match(/^\s*/)[0];
    if (indent) {
      e.preventDefault();
      insertText('\n' + indent);
    }
  }
});

function applyFolderPrefix(settings) {
  preferredExt = settings.preferred_av_muxer || 'mp4';
  const sep = settings.download_dir && settings.download_dir.includes('\\') ? '\\' : '/';
  const base = (settings.download_dir || 'Downloads').replace(/[\\/]+$/, '');
  const sub = (settings.download_subdir || '').replace(/^[\\/]+|[\\/]+$/g, '');
  pathSep = sep;
  folderPrefix = `${base}${sep}${sub ? sub + sep : ''}`;
}

async function init() {
  const settings = await getSettings();
  applyAppearance(settings);
  applyFolderPrefix(settings);

  const { smartnaming_source } = await chrome.storage.local.get('smartnaming_source');
  const source = typeof smartnaming_source === 'string' && smartnaming_source.trim() ? smartnaming_source : DEFAULT_SMARTNAMING_SOURCE;
  lastSaved = typeof smartnaming_source === 'string' ? smartnaming_source : null;
  code.value = source;
  validate();

  code.addEventListener('input', validate);
  code.addEventListener('scroll', syncScroll);
  for (const id of ['test_url', 'test_title', 'test_doc_title', 'test_selector']) $(id).addEventListener('input', runTest);

  $('button_doc').addEventListener('click', () => {
    $('docs').hidden = !$('docs').hidden;
    $('button_doc').classList.toggle('primary', !$('docs').hidden);
  });

  $('button_reset').addEventListener('click', async () => {
    if (!confirm('Replace your smartnaming rules with the default rules?')) return;
    code.value = DEFAULT_SMARTNAMING_SOURCE;
    validate();
    toast('Rules reset to default.');
  });

  // Another tab saved different rules: take them if we have no pending edits.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.smartnaming_source) {
      const v = changes.smartnaming_source.newValue;
      if (typeof v === 'string' && v !== code.value && code.value === lastSaved && document.activeElement !== code) {
        lastSaved = v;
        code.value = v;
        validate();
      }
    }
    if (changes.settings) {
      getSettings().then((s) => {
        applyAppearance(s);
        applyFolderPrefix(s);
        runTest();
      });
    }
  });

  window.addEventListener('beforeunload', () => {
    // Flush a pending save if the user closes the tab right after typing.
    if (compiled && code.value !== lastSaved && parseSmartnaming(code.value).ok) {
      chrome.storage.local.set({ smartnaming_source: code.value });
    }
  });
}

init();
