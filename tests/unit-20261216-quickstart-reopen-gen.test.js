'use strict';
// 回归（345）：快速启动套回上次配置，正在等模型清单时用户关掉启动中心、又从负责人右键「创建子会话」重开；
// 旧请求回来后不能把新窗口的权限、工作目录覆盖成上次记录里的值。
// 在桩环境里加载真实的 renderer/workspace-controller.js（写法同 unit-member-detail-config.test.js 的 loadController）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');
process.env.CLAUDE_HUB_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-reopen-data-'));

function loadController() {
  const store = new Map();
  const calls = [];
  let gate = null; // 设了就把下一次模型清单请求挂起，由测试手动放行
  const ipcRenderer = {
    invoke: async (channel, ...args) => {
      calls.push(channel);
      const catalogChannel = channel === 'company-api:get' || channel === 'claude:model-catalog';
      if (catalogChannel && gate) { const g = gate; gate = null; g.entered(); await g.promise; }
      if (channel === 'company-api:get') return { ok: true, providers: { claude: { backend: 'proxy', companyModels: [{ id: 'GLM-5.2-WX', label: 'GLM-5.2-WX' }] } }, proxy: { state: 'running' } };
      if (channel === 'claude:model-catalog') return { ok: true, models: [] };
      if (channel === 'codeagent-pool:list') return { ok: true, usable: 0, accounts: [], personal: {} };
      return {};
    },
    on() {}, removeListener() {}, send() {}, emit() {},
  };
  const element = () => new Proxy({}, { get: (_t, p) => (p === 'addEventListener' ? () => {} : undefined) });
  const menu = {
    style: { display: 'none' },
    classList: { contains: () => false, add() {}, remove() {}, toggle() {} },
    dataset: {},
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    contains: () => false,
  };
  const leadResets = [];
  const saved = { window: global.window, document: global.document, localStorage: global.localStorage, CSS: global.CSS, CustomEvent: global.CustomEvent, LaunchLeadPicker: global.LaunchLeadPicker, dispatchEvent: global.dispatchEvent, addEventListener: global.addEventListener };
  global.localStorage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
  global.document = {
    getElementById: id => (id === 'new-session-menu' ? menu : null),
    querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, createElement: element, body: element(), defaultView: null,
  };
  global.window = global;
  global.CSS = { escape: s => s };
  if (typeof global.CustomEvent !== 'function') global.CustomEvent = class CustomEvent extends Event { constructor(type, init = {}) { super(type); this.detail = init.detail; } };
  global.LaunchLeadPicker = { reset: sid => leadResets.push(sid) };
  global.dispatchEvent = () => true;
  global.addEventListener = () => {};
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) { return request === 'electron' ? { ipcRenderer } : originalLoad.call(this, request, ...rest); };
  const file = path.join(ROOT, 'renderer/workspace-controller.js');
  try {
    delete require.cache[file];
    require(file);
  } finally { Module._load = originalLoad; }
  const hold = () => {
    let release; let entered;
    const enteredP = new Promise(r => { entered = r; });
    const promise = new Promise(r => { release = r; });
    gate = { promise, entered };
    return { release, entered: enteredP };
  };
  return { wc: global.window.WorkspaceController, menu, leadResets, hold, calls, restore: () => Object.assign(global, saved) };
}

const settle = () => new Promise(r => setTimeout(r, 30));

test('关窗后从负责人「创建子会话」重开：等模型清单期间的快速启动套回作废，不覆盖新窗口的权限和工作目录', async t => {
  const { wc, menu, leadResets, hold, restore } = loadController();
  t.after(restore);
  const lastDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-reopen-ws-'));
  t.after(() => fs.rmSync(lastDir, { recursive: true, force: true }));

  // 第一次打开启动中心（普通打开），等后台初始化跑完
  wc.openNewSessionModal({ kind: 'claude' });
  await settle();
  assert.equal(menu.style.display, 'flex');
  const fresh = wc.launchSnapshot();
  assert.equal(fresh.kind, 'claude');
  assert.notEqual(fresh.permission, 'acceptEdits', '前提：新窗口默认权限不是 acceptEdits');
  assert.notEqual(fresh.workspaceMode, 'existing', '前提：新窗口默认不指向已有目录');

  // 快速启动：套回上次记录，卡在模型清单
  const record = {
    kind: 'claude', kindLabel: 'Claude Code', model: 'claude-opus-4-1', modelLabel: 'Opus', modelTouched: false,
    effort: 'medium', permission: 'acceptEdits', workspaceMode: 'existing', workspace: { path: lastDir, name: path.basename(lastDir) },
  };
  const gate = hold();
  const pending = wc.applyLaunchRecord(record, {});
  await gate.entered;

  // 等待期间：关掉启动中心，又从负责人右键「创建子会话」重开
  wc.closeNewSessionModal();
  wc.openNewSessionModal({ leadSid: 'lead-1' });
  assert.deepEqual(leadResets.slice(-1), ['lead-1'], '重开时负责人预选 lead-1');
  const reopened = wc.launchSnapshot();

  // 旧请求的模型清单回来
  gate.release();
  const result = await pending;
  await settle();

  assert.equal(result.ok, false, '作废的套回不能报成功：' + JSON.stringify(result));
  assert.equal(result.stale, true, '应标记为作废（stale）：' + JSON.stringify(result));
  const after = wc.launchSnapshot();
  assert.notEqual(after.permission, 'acceptEdits', '新窗口权限被旧记录覆盖成 acceptEdits');
  assert.equal(after.permission, reopened.permission, '新窗口权限应保持重开时的值');
  assert.notEqual(after.workspaceMode, 'existing', '新窗口工作目录模式被旧记录覆盖成 existing');
  assert.notEqual(after.workspacePath, lastDir, '新窗口工作目录被旧记录覆盖成上次的目录');
  assert.equal(after.workspace, null);
});

// 345 复核 P1：恢复默认 / 撤销也要认作废结果；重开窗口清掉上个窗口的撤销（launch-f1 没有可单独加载的行为入口，按接线断言）。
test('恢复默认、撤销遇到作废的套回不在新窗口生效；重开清掉上个窗口的撤销', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'renderer', 'launch-f1.js'), 'utf8');
  const reset = src.slice(src.indexOf('async function resetDefaults()'), src.indexOf('async function undoReset()'));
  assert.match(reset, /if \(result\.stale\) \{ state\.undo = null; return; \}/);
  const undo = src.slice(src.indexOf('async function undoReset()'), src.indexOf('async function saveDefault()'));
  assert.match(undo, /if \(result\?\.stale\) return;/);
  const opened = src.slice(src.indexOf("addEventListener('launch-center:session-opened', event =>"));
  assert.match(opened.slice(0, 600), /if \(!event\?\.detail\?\.preserveDraft\) state\.undo = null;/);
});

// 2026-12-22 会话栏快捷图标：各 Agent 用各自上次的号；调用方等太久放弃后，迟到的清单不再改窗口。
test('套回记录里的号，只管这一次窗口，不改几个 Agent 共用的上次选号', async t => {
  const { wc, restore } = loadController(); t.after(restore);
  localStorage.setItem('hub.companyProxy.account', 'abc123');
  wc.openNewSessionModal({ kind: 'claude' }); await settle();
  assert.equal(wc.launchSnapshot().companyAccount, 'abc123');
  const got = await wc.applyLaunchRecord({ kind: 'claude', companyPick: { source: 'company', model: 'GLM-5.2-WX' }, companyAccount: 'personal' });
  assert.notEqual(got.stale, true);
  assert.equal(wc.launchSnapshot().companyAccount, 'personal');
  assert.equal(localStorage.getItem('hub.companyProxy.account'), 'abc123');
  wc.closeNewSessionModal(); wc.openNewSessionModal({ kind: 'claude' }); await settle();
  assert.equal(wc.launchSnapshot().companyAccount, 'abc123', '重开窗口回到共用的上次选号');
});

test('放弃等待后清单才到：不再套权限和目录', async t => {
  const { wc, hold, restore } = loadController(); t.after(restore);
  wc.openNewSessionModal({ kind: 'claude' }); await settle();
  const gate = hold(); let gone = false;
  const pending = wc.applyLaunchRecord({ kind: 'claude', permission: 'acceptEdits', workspaceMode: 'scratch' }, { cancelled: () => gone });
  await gate.entered; gone = true; gate.release();
  assert.equal((await pending).stale, true); await settle();
  assert.notEqual(wc.launchSnapshot().permission, 'acceptEdits');
});
