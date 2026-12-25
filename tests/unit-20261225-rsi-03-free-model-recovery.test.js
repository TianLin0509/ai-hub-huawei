'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ROOT = process.env.HUB_TEST_ROOT ? path.resolve(process.env.HUB_TEST_ROOT) : path.join(__dirname, '..');

test('R1-3 免费模型与运行组件报错恢复：跳转精准落到「Token › 部门 API」、就地安装带实时进度、PPT 页内就地切换不弹新建会话窗', async () => {
  const useFree = require(path.join(ROOT, 'renderer', 'use-free-model.js'));
  const shellHint = require(path.join(ROOT, 'renderer', 'launch-free-shell-hint.js'));
  const errorCard = require(path.join(ROOT, 'renderer', 'hub-error-card.js'));

  // 1) 手动安装指引文案与当前真实导航「Token › 部门 API › 连接与安装」对齐
  const hintUnavailable = shellHint.hintHtml({ available: false });
  assert.match(hintUnavailable, /Token › 部门 API › 连接与安装/);
  assert.doesNotMatch(hintUnavailable, /账号 › 连接与安装/);

  const noInstallIpc = {
    on() {},
    removeListener() {},
    invoke: async ch => {
      if (ch === 'api-gateway:get') return { ok: true, gateway: { keySet: true, enabled: true, model: 'm1' } };
      if (ch === 'company-api:save') return { ok: true };
      if (ch === 'community:setup') return { providers: [] };
      if (ch === 'cli-tools:state') return { available: false, installed: {} };
      if (ch === 'harness:peek-all') return {};
      return { ok: true };
    },
  };
  const rUnavail = await useFree.useFreeModel({ ipcRenderer: noInstallIpc, where: 'session', claimAvailable: true });
  assert.equal(rUnavail.code, 'install-unavailable');
  assert.match(rUnavail.error, /Token › 部门 API › 连接与安装/);

  // 2) 点「去安装运行组件」打开 Token › 部门 API（dept），而账号额度报错仍打开 CodeAgent 号池（codeagent）
  const tokenTabs = [];
  const fakeWin = { __hubTokenOpen: tab => tokenTabs.push(tab) };
  const fakeDoc = { defaultView: fakeWin, getElementById: () => null };
  const compBtn = {
    textContent: '去安装运行组件',
    disabled: false,
    isConnected: true,
    dataset: {},
    closest: sel => (sel === '.hub-free-model-fail' ? {} : null),
  };
  await errorCard.runKnownAction('known:open-accounts', compBtn, {
    doc: fakeDoc, win: fakeWin, ipcRenderer: { invoke: async () => ({ ok: true }) }, closeOverlays: () => {},
  });
  const quotaBtn = {
    textContent: '去账号页查看',
    disabled: false,
    isConnected: true,
    dataset: {},
    closest: () => null,
  };
  await errorCard.runKnownAction('known:open-accounts', quotaBtn, {
    doc: fakeDoc, win: fakeWin, ipcRenderer: { invoke: async () => ({ ok: true }) }, closeOverlays: () => {},
  });
  assert.deepEqual(tokenTabs, ['dept', 'codeagent']);

  // 3) 就地「重试安装 Claude Code」实时回显下载进度并在结束时移除监听
  const listeners = new Map();
  const seenTexts = [];
  const installBtn = {
    _t: '重试安装 Claude Code',
    get textContent() { return this._t; },
    set textContent(v) { this._t = v; seenTexts.push(v); },
    disabled: false,
    isConnected: true,
    dataset: {},
    closest: () => null,
  };
  const progressIpc = {
    on: (ch, fn) => listeners.set(ch, fn),
    removeListener: (ch, fn) => { if (listeners.get(ch) === fn) listeners.delete(ch); },
    invoke: async ch => {
      if (ch === 'cli-tools:install') {
        listeners.get('cli-tools:state')?.({}, { tools: { claude: { phase: 'downloading', received: 40 * 1048576, total: 160 * 1048576, etaSec: 9 } } });
        return { ok: true };
      }
      return { ok: true };
    },
  };
  await errorCard.runKnownAction('known:install-claude', installBtn, {
    doc: fakeDoc, win: fakeWin, ipcRenderer: progressIpc, closeOverlays: () => {},
  });
  assert.ok(seenTexts.some(x => /40\/160 MB/.test(x)), '安装按钮实时显示下载 MB 进度：' + seenTexts.join(' | '));
  assert.equal(listeners.has('cli-tools:state'), false, '安装结束后清理监听器');

  // 4) 在 PPT 页内点「改用免费模型继续」走助理线路就地切换，绝不弹出新建会话弹窗
  let openedModal = 0;
  const featureCalls = [];
  const pptBtn = {
    textContent: '改用免费模型继续',
    disabled: false,
    isConnected: true,
    dataset: {},
    parentElement: { querySelector: () => null },
    closest: sel => (sel.includes('#company-ppt-page') ? {} : null),
  };
  const pptIpc = {
    on() {},
    removeListener() {},
    invoke: async (ch, arg) => {
      if (ch === 'api-gateway:get') return { ok: true, gateway: { keySet: true, enabled: true, model: 'free-v3' } };
      if (ch === 'company-api:save') return { ok: true };
      if (ch === 'community:setup') return { providers: [{ id: 'claude', installed: true }] };
      if (ch === 'cli-tools:state') return { available: true, installed: { claude: true } };
      if (ch === 'feature-agents:set') { featureCalls.push(arg); return { ok: true }; }
      return { ok: true };
    },
  };
  await errorCard.runKnownAction('known:use-free-model', pptBtn, {
    doc: { querySelector: () => null },
    win: { WorkspaceController: { openNewSessionModal: () => { openedModal += 1; } } },
    ipcRenderer: pptIpc,
    closeOverlays: () => {},
  });
  assert.equal(openedModal, 0, 'PPT 页内就地切换免费模型，不误开新建会话弹窗');
  assert.equal(featureCalls.length, 1);
  assert.equal(featureCalls[0].feature, 'assistant');
});

test('R1-3b PPT 做页失败卡片接入已知问题一键自愈动作（如改用免费模型继续）', () => {
  const pptMakeSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'company-ppt-make.js'), 'utf8');
  assert.match(pptMakeSrc, /errCard\.knownHtml/);
});
