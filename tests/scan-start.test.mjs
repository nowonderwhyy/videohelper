import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareScanStart, finishScanStart, resetScanStarts } from '../extension/bg/scan-start.js';

// Model the browser's persistent session controls and duplicate-ID checks.
function browser() {
  const scripts = new Map();
  const rules = new Map();
  globalThis.chrome = {
    scripting: {
      async registerContentScripts(list) {
        for (const script of list) {
          if (scripts.has(script.id)) throw new Error('Duplicate script');
          scripts.set(script.id, script);
        }
      },
      async unregisterContentScripts({ ids }) {
        for (const id of ids) scripts.delete(id);
      },
    },
    declarativeNetRequest: {
      async getSessionRules() { return [...rules.values()]; },
      async updateSessionRules({ addRules = [], removeRuleIds = [] }) {
        for (const id of removeRuleIds) rules.delete(id);
        for (const rule of addRules) {
          if (rules.has(rule.id)) throw new Error('Duplicate rule');
          rules.set(rule.id, rule);
        }
      },
    },
  };
  return { scripts, rules };
}

test('arms only navigation responses in the selected tab, then releases the early observer', async () => {
  const { scripts, rules } = browser();
  const tag = await prepareScanStart(101);
  assert.match(tag, /^[a-f0-9-]{24,36}$/);
  const [script] = scripts.values();
  assert.deepEqual(script.js, ['bg/scan-observer.js', 'bg/api-sources.js', 'bg/inline-player.js']);
  assert.deepEqual(script.matches, ['http://*/*', 'https://*/*']);
  assert.equal(script.allFrames, true);
  assert.equal(script.world, 'MAIN');
  assert.equal(script.runAt, 'document_start');
  assert.equal(script.persistAcrossSessions, false);
  const [rule] = rules.values();
  assert.ok(rule.id >= 12000000 && rule.id < 13000000);
  assert.deepEqual(rule.condition, { tabIds: [101], resourceTypes: ['main_frame', 'sub_frame'] });
  assert.deepEqual(rule.action, {
    type: 'modifyHeaders',
    responseHeaders: [{ header: 'Server-Timing', operation: 'append', value: 'vh-media-scan;desc="' + tag + '"' }],
  });
  await finishScanStart(101);
  assert.equal(scripts.size, 0);
  assert.equal(rules.size, 0);
});

test('parallel checks own separate markers and share a single registration until both finish', async () => {
  const { scripts, rules } = browser();
  const [a, b] = await Promise.all([prepareScanStart(12), prepareScanStart(1000012)]);
  assert.notEqual(a, b);
  assert.equal(scripts.size, 1);
  assert.equal(rules.size, 2);
  await finishScanStart(12);
  assert.equal(scripts.size, 1);
  assert.equal(rules.size, 1);
  const [other] = rules.values();
  assert.deepEqual(other.condition.tabIds, [1000012]);
  assert.ok(other.action.responseHeaders[0].value.includes(b));
  const c = await prepareScanStart(1000012);
  assert.notEqual(c, b);
  assert.equal(rules.size, 1);
  assert.ok([...rules.values()][0].action.responseHeaders[0].value.includes(c));
  await Promise.all([finishScanStart(12), finishScanStart(1000012)]);
  assert.equal(rules.size + scripts.size, 0);
});

test('missing browser APIs and rejected rules degrade to a unique tag without leaving a global observer', async () => {
  const { scripts, rules } = browser();
  const { scripting, declarativeNetRequest: dnr } = chrome;
  delete chrome.scripting;
  const a = await prepareScanStart(31);
  chrome.scripting = scripting;
  delete chrome.declarativeNetRequest;
  const b = await prepareScanStart(32);
  chrome.declarativeNetRequest = dnr;
  const update = dnr.updateSessionRules;
  dnr.updateSessionRules = async () => { throw new Error('Rule rejected'); };
  const c = await prepareScanStart(33);
  assert.equal(scripts.size + rules.size, 0);
  dnr.updateSessionRules = update;
  const d = await prepareScanStart(34);
  assert.equal(rules.size, 1);
  assert.equal(new Set([a, b, c, d]).size, 4);
  for (const tag of [a, b, c, d]) assert.match(tag, /^[a-f0-9-]{24,36}$/);
  await finishScanStart(34);
  assert.equal(scripts.size + rules.size, 0);
});

test('worker restart removes stale markers without affecting unrelated controls or a pending check', async () => {
  const { scripts, rules } = browser();
  await prepareScanStart(91);
  const [oldScript] = scripts.values();
  const [oldRule] = rules.values();
  await finishScanStart(91);
  scripts.set('elsewhere', { id: 'elsewhere' });
  scripts.set(oldScript.id, oldScript);
  rules.set(1000, { id: 1000 });
  rules.set(12000340, { id: 12000340, action: { type: 'block' } });
  rules.set(oldRule.id, oldRule);
  await Promise.all([resetScanStarts(), prepareScanStart(92)]);
  assert.equal(scripts.size, 2);
  assert.equal(rules.size, 3);
  assert.equal(rules.has(oldRule.id), false);
  await finishScanStart(92);
  assert.deepEqual([...scripts.keys()], ['elsewhere']);
  assert.deepEqual([...rules.keys()], [1000, 12000340]);
});

test('invalid tab IDs and a failing second check cannot arm other traffic or stop a running check', async () => {
  const { scripts, rules } = browser();
  await prepareScanStart(-1); // TAB_ID_NONE is traffic outside any tab.
  assert.equal(scripts.size + rules.size, 0);
  await prepareScanStart(17);
  const dnr = chrome.declarativeNetRequest;
  const update = dnr.updateSessionRules;
  dnr.updateSessionRules = async () => { throw new Error('Unavailable'); };
  await prepareScanStart(18);
  await finishScanStart(18);
  assert.equal(scripts.size, 1);
  assert.equal(rules.size, 1);
  assert.deepEqual([...rules.values()][0].condition.tabIds, [17]);
  dnr.updateSessionRules = update;
  await finishScanStart(17);
  assert.equal(scripts.size + rules.size, 0);
});
