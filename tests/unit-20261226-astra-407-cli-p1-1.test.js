'use strict';
// Astra 深度审查 407 组件 P1-1 旧码必败联测回归：
// - 用户显式固定 Kimi 路径时保留优先级，不误设 prefer，不谎报「新建会话就用新版」，提示「Hub 副本已更新，当前仍使用指定路径」
// - 自管成功切换、用户自装版本更新、无法读版本待确认四类状态与真实启动定位函数同源，中英文一致

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const registry = require('../core/cli-tools/registry');
const { updateFor, updateResultMessage, restoreResultMessage } = require('../core/cli-tools/updates');
const { activateHubCopy, resolveEffectiveRuntime, verifyEffectiveUpdate } = require('../core/cli-tools/activate');
const { createCliInstaller } = require('../core/cli-tools/installer');
const kimiProfile = require('../core/kimi-acp-profile');
const enCliUpdate = require('../core/i18n/locales/en/cli-update.json');

const MZ = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64)]);

function makeKimiEnv(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-p1-1-kimi-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tools = path.join(root, 'tools');
  const home = path.join(root, 'home');
  const hubDir = path.join(tools, 'kimi', '2.1.0', 'bin');
  const pinnedDir = path.join(root, 'pinned');
  const ownDir = path.join(root, 'own');
  for (const d of [home, hubDir, pinnedDir, ownDir]) fs.mkdirSync(d, { recursive: true });
  const exe = process.platform === 'win32' ? 'kimi.exe' : 'kimi';
  const hubBin = path.join(hubDir, exe);
  const pinnedBin = path.join(pinnedDir, exe);
  const ownBin = path.join(ownDir, exe);
  fs.writeFileSync(hubBin, MZ);
  fs.writeFileSync(pinnedBin, MZ);
  fs.writeFileSync(ownBin, MZ);
  registry.writeInstalled(tools, {
    tools: {
      kimi: { version: '2.1.0', dir: 'kimi/2.1.0', bin: `bin/${exe}`, installedAt: new Date().toISOString() },
    },
  });
  const baseEnv = {
    USERPROFILE: home,
    HOME: home,
    PATH: '',
    AI_HUB_CLI_TOOLS_DIR: tools,
  };
  return { root, tools, home, hubBin, pinnedBin, ownBin, ownDir, baseEnv };
}

function mountEnvCheck({ items, cli, invoke }) {
  const stub = () => ({ textContent: '', innerHTML: '', hidden: false, disabled: false, dataset: {}, classList: { toggle() {} }, setAttribute() {}, querySelector: () => null, scrollIntoView() {} });
  const parts = new Map();
  const dialog = {
    open: false, listeners: {}, setAttribute() {}, showModal() { this.open = true; }, close() { this.open = false; },
    addEventListener(n, f) { this.listeners[n] = f; }, set innerHTML(_v) {},
    querySelector(s) { if (!parts.has(s)) parts.set(s, stub()); return parts.get(s); }, querySelectorAll: () => [],
  };
  const document = { readyState: 'complete', head: { append() {} }, body: { appendChild() {} }, createElement: t => (t === 'dialog' ? dialog : stub()), getElementById: () => null, querySelector: () => null, addEventListener() {} };
  const st = { items, cli };
  const ipcRenderer = {
    on() {},
    invoke: async (name, args) => {
      if (name === 'env-check:run') return { items: st.items, counts: {}, report: 'ok' };
      if (name === 'cli-tools:state') return st.cli;
      if (name === 'components:state') return { doctor: null };
      if (name === 'components:uninstall-inventory') return { ok: true, components: [] };
      return invoke(name, args, st);
    },
  };
  const harness = { missing: false, onChange: () => () => {}, setPath: async () => ({ value: null }) };
  const load = n => n === 'electron' ? { ipcRenderer }
    : n === './harness-client' ? { createHarnessClient: () => harness, copyText: async () => {} }
    : n === './download-source-view' ? { slotHtml: () => '', fill: async () => [] }
    : n === './download-progress-view' ? { html: () => '', subscribe: () => () => {} }
    : n.startsWith('../core/') || n.startsWith('./') ? require(path.join(__dirname, '../renderer', n)) : require(n);
  const window = { addEventListener() {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../renderer/env-check.js'), 'utf8'), {
    document, window, require: load, console, localStorage: { getItem: () => '', setItem() {} }, navigator: {}, setInterval, clearInterval, setTimeout,
  });
  const click = async attrs => {
    const node = { dataset: {}, getAttribute: k => attrs[k] };
    for (const [k, v] of Object.entries(attrs)) node.dataset[k.replace(/^data-/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = v;
    dialog.listeners.click({ target: { closest: s => { const m = /^\[([\w-]+)\]$/.exec(s); return m && m[1] in attrs ? node : null; } }, preventDefault() {}, stopPropagation() {} });
  };
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
  return { st, click, settle, open: () => window.__envCheck.open({ tab: 'components' }), msg: () => dialog.querySelector('[data-ec="msg"]').textContent };
}

test('P1-1（旧码必败）：Kimi 固定路径 2.0.0 时保留优先级、不写 prefer、updateFor 返回 null、verify 返回 pinned', async t => {
  const f = makeKimiEnv(t);
  const env = { ...f.baseEnv, AI_HUB_KIMI_PATH: f.pinnedBin };
  const run = async file => (path.resolve(file) === path.resolve(f.pinnedBin) ? 'kimi 2.0.0' : 'kimi 2.1.0');

  // 1) 真实启动定位明确标记 explicit:true，且始终优先用户固定路径
  const resolved = kimiProfile.resolveKimiRuntime(env);
  assert.equal(resolved.bin, f.pinnedBin);
  assert.equal(resolved.explicit, true);

  // 2) activateHubCopy 面对显式固定路径绝不写 prefer:true
  const activated = await activateHubCopy('kimi', { env, run });
  assert.equal(activated, null, '显式固定路径不应被 activateHubCopy 改写 prefer');
  assert.equal(registry.managed('kimi', env).prefer, undefined);
  assert.equal(kimiProfile.resolveKimiRuntime(env).bin, f.pinnedBin, '下次启动仍使用用户固定路径');

  // 3) updateFor 识别固定路径，不再只比 managed 误提示更新
  const rt = resolveEffectiveRuntime('kimi', env);
  assert.equal(rt.source, 'env-override');
  assert.equal(updateFor('kimi', { managed: { version: '2.0.0', runtime: rt }, component: { version: '2.1.0', bytes: 100 } }), null);

  // 4) 更新核验回读实际启动路径与版本 -> status='pinned'
  const eff = await verifyEffectiveUpdate('kimi', { env, run, expectedVersion: '2.1.0' });
  assert.equal(eff.status, 'pinned');
  assert.equal(eff.path, f.pinnedBin);
  assert.equal(eff.source, 'env-override');
  assert.equal(eff.version, '2.0.0');
  assert.equal(updateResultMessage({ id: 'kimi', effective: eff }).text, 'Hub 副本已更新，当前仍使用指定路径');
});

test('P1-1 联测：自管成功切换、用户自装新版优先、无法读版本待确认三类状态均准确判定', async t => {
  const f = makeKimiEnv(t);

  // A. 仅自管（或自装旧版且切换成功）-> status='active'
  const envHubOnly = { ...f.baseEnv };
  const effActive = await verifyEffectiveUpdate('kimi', { env: envHubOnly, run: async () => 'kimi 2.1.0', expectedVersion: '2.1.0' });
  assert.equal(effActive.status, 'active');
  assert.equal(effActive.source, 'hub');
  assert.equal(effActive.version, '2.1.0');

  // B. 用户 PATH 自装旧版 2.0.0，非固定路径 -> activateHubCopy 设为 prefer 并生效
  const envUserOld = { ...f.baseEnv, PATH: f.ownDir };
  const runOld = async file => (path.resolve(file) === path.resolve(f.ownBin) ? 'kimi 2.0.0' : 'kimi 2.1.0');
  const act = await activateHubCopy('kimi', { env: envUserOld, run: runOld });
  assert.ok(act, '非固定路径的用户旧版应切换到 Hub 新版');
  assert.equal(registry.managed('kimi', envUserOld).prefer, true);

  // C. 用户 PATH 自装更新版本 2.5.0 -> 不抢占，verify 返回 user-newer
  registry.setPrefer('kimi', false, f.baseEnv);
  const envUserNewer = { ...f.baseEnv, PATH: f.ownDir };
  const runNewer = async file => (path.resolve(file) === path.resolve(f.ownBin) ? 'kimi 2.5.0' : 'kimi 2.1.0');
  assert.equal(await activateHubCopy('kimi', { env: envUserNewer, run: runNewer }), null);
  const effNewer = await verifyEffectiveUpdate('kimi', { env: envUserNewer, run: runNewer, expectedVersion: '2.1.0' });
  assert.equal(effNewer.status, 'user-newer');
  assert.equal(effNewer.version, '2.5.0');
  assert.equal(updateResultMessage({ id: 'kimi', effective: effNewer }).text, 'Hub 副本已更新，当前仍使用你本机更新的版本');

  // D. 用户 PATH 自装且无法读取版本 -> verify 返回 unconfirmed
  const runBroken = async () => '';
  const effUnconfirmed = await verifyEffectiveUpdate('kimi', { env: envUserNewer, run: runBroken, expectedVersion: '2.1.0' });
  assert.equal(effUnconfirmed.status, 'unconfirmed');
  assert.equal(effUnconfirmed.version, '');
  assert.match(updateResultMessage({ id: 'kimi', effective: effUnconfirmed }).text, /待确认/);
});

test('P1-1 界面与英文词典联测：固定路径与待确认状态绝不显示「新建会话就用新版」，中英文采用同一状态', async () => {
  const latest = { kimi: { version: '2.1.0', bytes: 10 * 1048576 } };

  // 1) 固定路径：安装返回 effective.status='pinned'
  const pPinned = mountEnvCheck({
    items: [],
    cli: { available: true, tools: {}, installed: { kimi: { version: '2.0.0' } }, latest },
    invoke: async (name, _args, st) => {
      if (name === 'cli-tools:install') {
        st.cli = {
          ...st.cli,
          installed: { kimi: { version: '2.1.0', runtime: { path: 'D:\\pinned\\kimi.exe', source: 'env-override', explicit: true, version: '2.0.0' } } },
          tools: { kimi: { phase: 'done', effective: { status: 'pinned', path: 'D:\\pinned\\kimi.exe', source: 'env-override', version: '2.0.0' } } },
        };
        return { ok: true, state: st.cli };
      }
      return {};
    },
  });
  await pPinned.open();
  await pPinned.settle();
  await pPinned.click({ 'data-ec-update': 'kimi' });
  await pPinned.settle();
  assert.equal(pPinned.msg(), 'Hub 副本已更新，当前仍使用指定路径');
  assert.equal(enCliUpdate[pPinned.msg()], 'Hub copy updated; still using the specified path');

  // 2) 无法读版本：安装返回 effective.status='unconfirmed'
  const pUnconfirmed = mountEnvCheck({
    items: [],
    cli: { available: true, tools: {}, installed: { kimi: { version: '2.0.0' } }, latest },
    invoke: async (name, _args, st) => {
      if (name === 'cli-tools:install') {
        st.cli = {
          ...st.cli,
          installed: { kimi: { version: '2.1.0' } },
          tools: { kimi: { phase: 'done', effective: { status: 'unconfirmed', path: 'D:\\own\\kimi.exe', source: 'user', version: '' } } },
        };
        return { ok: true, state: st.cli };
      }
      return {};
    },
  });
  await pUnconfirmed.open();
  await pUnconfirmed.settle();
  await pUnconfirmed.click({ 'data-ec-update': 'kimi' });
  await pUnconfirmed.settle();
  assert.equal(pUnconfirmed.msg(), 'Hub 副本已更新，当前生效版本待确认，请重新检测或新建会话核对');
  assert.ok(enCliUpdate[pUnconfirmed.msg()], '待确认中文提示在英文词典中有对应译文');

  // 3) 所有状态在英文词典均有映射
  for (const status of ['pinned', 'unconfirmed', 'user-newer', 'not-switched', 'active']) {
    const out = updateResultMessage({ id: 'kimi', effective: { status } });
    assert.ok(enCliUpdate[out.text], `状态 ${status} 的文案「${out.text}」必须有英文译文`);
  }
});

test('复审中危 1 回归：固定路径读不到版本时保留 pinned 元数据但优先报待确认（中英文同步）', async t => {
  const f = makeKimiEnv(t);
  const env = { ...f.baseEnv, AI_HUB_KIMI_PATH: f.pinnedBin };
  const eff = await verifyEffectiveUpdate('kimi', { env, run: async () => '', expectedVersion: '2.1.0' });
  assert.equal(eff.status, 'unconfirmed', '固定路径读不到版本不得按 pinned 已确认处理');
  assert.equal(eff.pinned, true, '同时保留固定路径标记');
  assert.equal(eff.path, f.pinnedBin);
  assert.equal(eff.source, 'env-override');
  assert.equal(eff.version, '');

  const msg = updateResultMessage({
    id: 'kimi',
    managed: { version: '2.1.0', runtime: { path: f.pinnedBin, source: 'env-override', explicit: true, version: '' } },
    effective: eff,
  });
  assert.equal(msg.status, 'unconfirmed');
  assert.equal(msg.bad, true);
  assert.equal(msg.text, 'Hub 副本已更新，当前生效版本待确认，请重新检测或新建会话核对');
  assert.ok(enCliUpdate[msg.text], '英文词典有对应译文');

  // 即使外部误传 effective.status='pinned' 但 version='' 或无效不可比较版本（如 'custom-dev'），updateResultMessage 依然降级为待确认
  const msgGuard = updateResultMessage({ id: 'kimi', effective: { status: 'pinned', path: f.pinnedBin, source: 'env-override', version: '' } });
  assert.equal(msgGuard.status, 'unconfirmed');
  const msgInvalidPin = updateResultMessage({ id: 'kimi', effective: { status: 'pinned', path: f.pinnedBin, source: 'env-override', version: 'custom-dev' } });
  assert.equal(msgInvalidPin.status, 'unconfirmed');
  assert.equal(msgInvalidPin.pinned, true);
  // LOCATED 固定路径版本为 custom-dev 时，verifyEffectiveUpdate 与 updateResultMessage 均报待确认并保留 pinned:true
  const effLocatedInvalid = await verifyEffectiveUpdate('claude', {
    locator: { peek: () => ({ verdict: 'ok', chosen: { path: 'D:\\pinned\\claude.exe', source: 'setting', version: 'custom-dev' } }) },
    expectedVersion: '2.1.0',
  });
  assert.equal(effLocatedInvalid.status, 'unconfirmed');
  assert.equal(effLocatedInvalid.pinned, true);
  const msgLocatedInvalid = updateResultMessage({
    id: 'claude',
    locate: { verdict: 'ok', chosen: { path: 'D:\\pinned\\claude.exe', source: 'setting', version: 'custom-dev' } },
    expectedVersion: '2.1.0',
  });
  assert.equal(msgLocatedInvalid.status, 'unconfirmed');
  assert.equal(msgLocatedInvalid.pinned, true);
});

test('复审中危 2 回归：重新体检失败/组件异常/缺失/版本不可比较一律报待确认，不误报新版生效', async () => {
  const mkClaude = (status, version, verdict = 'ok') => ({
    id: 'claude', name: 'Claude Code', status, detail: '', fixes: [],
    extra: {
      locate: {
        id: 'claude', label: 'Claude Code', verdict, reason: status === 'ok' ? 'ok' : '异常',
        chosen: version === null ? null : { path: 'D:\\hub\\claude\\bin.exe', source: 'hub-managed', version, verdict },
        candidates: [], checked: [], fixes: [],
      },
    },
  });
  const latest = { claude: { version: '2.1.0', bytes: 10 * 1048576 } };

  // 场景 A：Claude 原 2.0.0 装 2.1.0，安装成功但重新体检返回 bad -> 必须报待确认，且调用了 fresh:true
  const runCalls = [];
  const pBad = mountEnvCheck({
    items: [mkClaude('ok', '2.0.0')],
    cli: { available: true, tools: {}, installed: { claude: { version: '2.0.0' } }, latest },
    invoke: async (name, args, st) => {
      if (name === 'cli-tools:install') {
        st.items = [mkClaude('bad', '2.1.0', 'broken')];
        st.cli = { ...st.cli, tools: { claude: { phase: 'done' } }, installed: { claude: { version: '2.1.0' } } };
        return { ok: true, state: st.cli };
      }
      return {};
    },
  });
  // 额外用带 runCalls 记录的页面桩验证 fresh:true 与 env-check:run 失败
  const pCheckFail = (() => {
    const stub = () => ({ textContent: '', innerHTML: '', hidden: false, disabled: false, dataset: {}, classList: { toggle() {} }, setAttribute() {}, querySelector: () => null, scrollIntoView() {} });
    const parts = new Map();
    const dialog = {
      open: false, listeners: {}, setAttribute() {}, showModal() { this.open = true; }, close() { this.open = false; },
      addEventListener(n, f) { this.listeners[n] = f; }, set innerHTML(_v) {},
      querySelector(s) { if (!parts.has(s)) parts.set(s, stub()); return parts.get(s); }, querySelectorAll: () => [],
    };
    const document = { readyState: 'complete', head: { append() {} }, body: { appendChild() {} }, createElement: t => (t === 'dialog' ? dialog : stub()), getElementById: () => null, querySelector: () => null, addEventListener() {} };
    let failCheck = false;
    const st = { items: [mkClaude('ok', '2.0.0')], cli: { available: true, tools: {}, installed: { claude: { version: '2.0.0' } }, latest } };
    const ipcRenderer = {
      on() {},
      invoke: async (name, args) => {
        if (name === 'env-check:run') {
          runCalls.push(args);
          if (failCheck) return { ok: false, error: '体检超时' };
          return { ok: true, items: st.items, counts: {}, report: 'ok' };
        }
        if (name === 'cli-tools:state') return st.cli;
        if (name === 'components:state') return { doctor: null };
        if (name === 'components:uninstall-inventory') return { ok: true, components: [] };
        if (name === 'cli-tools:install') {
          failCheck = true;
          st.cli = { ...st.cli, tools: { claude: { phase: 'done' } }, installed: { claude: { version: '2.1.0' } } };
          return { ok: true, state: st.cli };
        }
        return {};
      },
    };
    const harness = { missing: false, onChange: () => () => {}, setPath: async () => ({ value: null }) };
    const load = n => n === 'electron' ? { ipcRenderer }
      : n === './harness-client' ? { createHarnessClient: () => harness, copyText: async () => {} }
      : n === './download-source-view' ? { slotHtml: () => '', fill: async () => [] }
      : n === './download-progress-view' ? { html: () => '', subscribe: () => () => {} }
      : n.startsWith('../core/') || n.startsWith('./') ? require(path.join(__dirname, '../renderer', n)) : require(n);
    const window = { addEventListener() {} };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../renderer/env-check.js'), 'utf8'), {
      document, window, require: load, console, localStorage: { getItem: () => '', setItem() {} }, navigator: {}, setInterval, clearInterval, setTimeout,
    });
    const click = async attrs => {
      const node = { dataset: {}, getAttribute: k => attrs[k] };
      for (const [k, v] of Object.entries(attrs)) node.dataset[k.replace(/^data-/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = v;
      dialog.listeners.click({ target: { closest: s => { const m = /^\[([\w-]+)\]$/.exec(s); return m && m[1] in attrs ? node : null; } }, preventDefault() {}, stopPropagation() {} });
    };
    const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
    return { click, settle, open: () => window.__envCheck.open({ tab: 'components' }), msg: () => dialog.querySelector('[data-ec="msg"]').textContent };
  })();

  await pBad.open();
  await pBad.settle();
  await pBad.click({ 'data-ec-update': 'claude' });
  await pBad.settle();
  assert.equal(pBad.msg(), 'Hub 副本已更新，当前生效版本待确认，请重新检测或新建会话核对');

  await pCheckFail.open();
  await pCheckFail.settle();
  await pCheckFail.click({ 'data-ec-update': 'claude' });
  await pCheckFail.settle();
  assert.equal(runCalls.at(-1)?.fresh, true, '更新后必须强制 fresh:true 重新体检');
  assert.equal(pCheckFail.msg(), 'Hub 副本已更新，当前生效版本待确认，请重新检测或新建会话核对');

  // 场景 B：纯函数边界（组件缺失 / 版本不可比较 / 仍为旧版 / 完整达标 / 单项体检失败或缺失优先于显式 active）
  assert.equal(updateResultMessage({ id: 'claude', locate: null, expectedVersion: '2.1.0' }).status, 'unconfirmed');
  assert.equal(updateResultMessage({ id: 'claude', locate: { verdict: 'ok', chosen: { source: 'hub-managed', version: 'custom-dev' } }, itemStatus: 'ok', expectedVersion: '2.1.0' }).status, 'unconfirmed');
  assert.equal(updateResultMessage({ id: 'claude', locate: { verdict: 'ok', chosen: { source: 'hub-managed', version: '2.0.0' } }, itemStatus: 'ok', expectedVersion: '2.1.0' }).status, 'not-switched');
  assert.equal(updateResultMessage({ id: 'claude', locate: { verdict: 'ok', chosen: { source: 'hub-managed', version: '2.1.0' } }, itemStatus: 'ok', expectedVersion: '2.1.0' }).status, 'active');
  assert.equal(updateResultMessage({ id: 'kimi', effective: { status: 'active', version: '2.1.0' }, itemStatus: 'bad', expectedVersion: '2.1.0' }).status, 'unconfirmed', '单项体检 bad 优先于显式 active');
  assert.equal(updateResultMessage({ id: 'claude', effective: { status: 'active', version: '2.1.0' }, itemPresent: false, expectedVersion: '2.1.0' }).status, 'unconfirmed', '单项体检缺失优先于显式 active');

  // 场景 C：UI 端更新后重新体检缺少 claude 条目（即使 state 误带 effective: active）仍报待确认
  const pMissing = mountEnvCheck({
    items: [mkClaude('ok', '2.0.0')],
    cli: { available: true, tools: {}, installed: { claude: { version: '2.0.0' } }, latest },
    invoke: async (name, _args, st) => {
      if (name === 'cli-tools:install') {
        st.items = [];
        st.cli = { ...st.cli, tools: { claude: { phase: 'done', effective: { status: 'active', version: '2.1.0' } } }, installed: { claude: { version: '2.1.0' } } };
        return { ok: true, state: st.cli };
      }
      return {};
    },
  });
  await pMissing.open();
  await pMissing.settle();
  await pMissing.click({ 'data-ec-update': 'claude' });
  await pMissing.settle();
  assert.equal(pMissing.msg(), 'Hub 副本已更新，当前生效版本待确认，请重新检测或新建会话核对');
});

test('复审中危 3 回归：固定路径下「切回上一版」复用生效核验，明确告知只切换了 Hub 副本', async t => {
  const f = makeKimiEnv(t);
  const exe = process.platform === 'win32' ? 'kimi.exe' : 'kimi';
  const prevDir = path.join(f.tools, 'kimi', '2.0.5', 'bin');
  fs.mkdirSync(prevDir, { recursive: true });
  fs.writeFileSync(path.join(prevDir, exe), MZ);
  registry.writeInstalled(f.tools, {
    tools: {
      kimi: {
        version: '2.2.0', dir: 'kimi/2.1.0', bin: `bin/${exe}`, installedAt: new Date().toISOString(),
        previous: '2.1.0', previousDir: 'kimi/2.0.5', previousBin: `bin/${exe}`,
      },
    },
  });
  const envPinned = { ...f.baseEnv, AI_HUB_KIMI_PATH: f.pinnedBin };
  const run = async file => (path.resolve(file) === path.resolve(f.pinnedBin) ? 'kimi 2.0.0' : 'kimi 2.1.0');
  const installer = createCliInstaller({ env: envPinned, run, logger: { warn() {} } });
  const snap = await installer.restorePrevious('kimi');
  assert.equal(snap.installed.kimi.version, '2.1.0');
  assert.equal(snap.tools.kimi.effective.status, 'pinned', '固定路径下回退后 effective 必须为 pinned');
  assert.equal(snap.tools.kimi.effective.path, f.pinnedBin);
  assert.equal(snap.tools.kimi.effective.version, '2.0.0');

  // 界面回退联测：Kimi 固定旧路径 2.0.0，Hub 副本从 2.2.0 回退到 2.1.0 -> 严禁报「已切换到 v2.1.0，新建会话生效」
  const pRestore = mountEnvCheck({
    items: [],
    cli: { available: true, tools: {}, installed: { kimi: { version: '2.2.0', previous: '2.1.0', runtime: { path: f.pinnedBin, source: 'env-override', explicit: true, version: '2.0.0' } } }, latest: {} },
    invoke: async (name, _args, st) => {
      if (name === 'cli-tools:restore-previous') {
        st.cli = {
          ...st.cli,
          installed: { kimi: { version: '2.1.0', previous: '2.2.0', runtime: { path: f.pinnedBin, source: 'env-override', explicit: true, version: '2.0.0' } } },
          tools: { kimi: { phase: 'idle', effective: { status: 'pinned', pinned: true, path: f.pinnedBin, source: 'env-override', version: '2.0.0' } } },
        };
        return { ok: true, state: st.cli };
      }
      return {};
    },
  });
  await pRestore.open();
  await pRestore.settle();
  await pRestore.click({ 'data-ec-restore': 'kimi' });
  await pRestore.settle();
  assert.equal(pRestore.msg(), 'Hub 副本已切换，当前仍使用指定路径');
  assert.equal(enCliUpdate[pRestore.msg()], 'Hub copy switched; still using the specified path');

  // restoreResultMessage 全部状态均具备英文译文
  for (const status of ['pinned', 'unconfirmed', 'user-newer', 'not-switched']) {
    const out = restoreResultMessage({ id: 'kimi', version: '2.1.0', effective: { status } });
    assert.ok(enCliUpdate[out.text], `回退状态 ${status} 的文案「${out.text}」必须有英文译文`);
  }
});
