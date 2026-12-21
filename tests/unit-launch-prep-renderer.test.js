'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// 仅模拟页面用到的 DOM 接口，执行完整渲染脚本和实际按钮回调，不启动 Electron。
class Element {
  constructor(tag = 'div') {
    this.tagName = tag; this.children = []; this.dataset = {}; this.style = {}; this.className = ''; this.listeners = {};
    this.classList = { add() {}, toggle() {}, contains: name => this.className.split(' ').includes(name) };
  }
  append(...nodes) { nodes.forEach(node => { if (typeof node === 'string') return; node.parent = this; this.children.push(node); }); }
  appendChild(node) { this.append(node); }
  prepend(node) { node.parent = this; this.children.unshift(node); }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(node => node !== this); }
  setAttribute(key, value) { this[key] = value; }
  addEventListener(name, callback) { this.listeners[name] = callback; }
  showModal() { this.open = true; }
  set textContent(value) { this.text = value; this.children = []; }
  get textContent() { return this.text || ''; }
  set innerHTML(html) {
    this.html = html; this.children = [];
    // 静态骨架中的 id/class 足够定位；动态行由真实脚本 append 生成。
    for (const match of html.matchAll(/<([a-z][\w-]*)([^>]*)>/g)) {
      const node = new Element(match[1]), attrs = match[2];
      node.id = /\bid="([^"]+)"/.exec(attrs)?.[1];
      node.className = /\bclass="([^"]+)"/.exec(attrs)?.[1] || '';
      this.append(node);
    }
  }
  get innerHTML() { return this.html || ''; }
  querySelectorAll(selector) {
    const match = node => {
      if (selector.startsWith('#')) return node.id === selector.slice(1);
      if (selector.startsWith('.')) return node.className.split(' ').includes(selector.slice(1));
      const attr = /^\[data-([\w-]+)="([^"]+)"\]$/.exec(selector);
      if (attr) return node.dataset[attr[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase())] === attr[2];
      return node.tagName === selector;
    };
    return this.children.flatMap(node => [...(match(node) ? [node] : []), ...node.querySelectorAll(selector)]);
  }
  querySelector(selector) {
    const split = selector.indexOf(' ');
    if (split > 0) {
      const first = this.querySelector(selector.slice(0, split));
      // 测试骨架的进度条 i 与父节点并列保存。
      return first?.querySelector(selector.slice(split + 1)) || (selector === '.fr-bar i' ? this.querySelector('i') : null);
    }
    return this.querySelectorAll(selector)[0] || null;
  }
}
function page(file, invoke, distribution = {}) {
  const head = new Element(), body = new Element(), events = {}, focus = {};
  const host = new Element(); host.className = 'home-welcome-body'; body.append(host);
  const document = { head, body, readyState: 'complete', createElement: tag => new Element(tag),
    getElementById: id => head.querySelector('#' + id) || body.querySelector('#' + id), querySelector: s => body.querySelector(s) };
  const calls = [], opened = [], timers = [];
  const ipcRenderer = { on: (name, callback) => { events[name] = callback; }, invoke: async (name, args) => { calls.push([name, args]); return invoke(name, args); } };
  const window = { addEventListener: (name, callback) => { focus[name] = callback; } };
  const localRequire = name => {
    if (name === 'electron') return { ipcRenderer, shell: { openExternal: url => (distribution.openExternal ? distribution.openExternal(url) : opened.push(url)) } };
    if (name === '../core/distribution') return { community: true, target: 'company', featureEnabled: () => true, ...distribution };
    if (name === '../core/first-run-prep') return { ...require('../core/first-run-prep'), readState: () => distribution.prepState || null };
    if (name === '../core/data-dir') return { getHubDataDir: () => 'unused' };
    if (name === './codeagent-setup') return { createCodeAgentSetup: () => ({ accept() {}, subscribe() {}, showGuide() { opened.push('bundled-guide'); } }) };
    if (name === './download-source-view') return { ensureCss() {}, slotHtml: () => '', html: () => '', fill: async () => [] };
    if (name === './download-progress-view') return { ensureCss() {}, html: () => '', mount: () => () => {}, subscribe: () => () => {}, lastOf: () => null };
    if (name === './harness-view') return require('../renderer/harness-view');
    if (name === './harness-client') { const missing = async () => ({ missing: true }); return { createHarnessClient: () => ({ peekAll: missing, locateAll: missing, locate: missing, pickPath: missing, clearPath: missing, applyFix: missing, diagnosisText: async () => '', onChange: () => () => {} }) }; }
    if (name === '../core/app-update/downloader') return require('../core/app-update/downloader');
    if (name === '../core/app-update/source-view' || name === '../core/app-update/openx-config') return require(name);
    if (name === './component-uninstall') return require('../renderer/component-uninstall');
    throw new Error('Unexpected require: ' + name);
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../renderer', file), 'utf8'), {
    document, window, require: localRequire, console, localStorage: { getItem: () => '', setItem() {} },
    setTimeout: (callback, ms) => { timers.push({ callback, ms }); return timers.length; }, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
  }, { filename: '../renderer/' + file });
  return { document, body, host, events, focus, window, calls, opened, timers };
}
const settled = () => new Promise(resolve => setImmediate(resolve));

test('准备页黄色提醒计数且不自动收起；用到时再装不算提醒', async () => {
  for (const status of ['warn', 'off', 'ok']) {
    const f = await prepPage();
    f.events['first-run:event']({}, { type: 'row', row: { id: 'login', status, detail: '检查结果' } });
    f.events['first-run:event']({}, { type: 'done', problems: [], held: [] });
    const text = f.body.querySelector('.fr-sum').textContent;
    if (status === 'warn') {
      assert.equal(text, '准备已完成，还有 1 项提醒；可先进入 Hub，用到时再处理。');
      assert.equal(f.timers.length, 0);
    } else {
      assert.equal(text, '全部就绪');
      assert.equal(f.timers[0].ms, 1500);
    }
  }
});

test('CodeAgent 变化后的同步提示有黄色提醒时也不自动收起', async () => {
  const f = page('first-run-prep.js', () => ({ mode: 'changed' }));
  await settled();
  f.events['first-run:event']({}, { type: 'start', groups: [{ rows: [{ id: 'login', label: '登录' }] }] });
  f.events['first-run:event']({}, { type: 'row', row: { id: 'login', status: 'warn' } });
  f.events['first-run:event']({}, { type: 'done', problems: [], held: [] });
  assert.match(f.body.querySelector('.fr-sl').parent.children.at(-2).textContent, /提醒/);
  assert.equal(f.timers.length, 0);
});

// 2026-11-27 主页工作台：主页只在体检真有没完成的项时出一行；准备完成、没有准备结果都不上主页。
test('主页复用已保存的结果：只有待处理才出一行，且不触发检查', async () => {
  for (const status of ['ok', 'off']) {
    const f = page('env-check.js', () => { throw new Error('不应自动请求检查'); }, {
      editionVersion: '1.0.0', prepState: { at: 1, rows: { tool: { id: 'tool', status } }, problems: [] },
    });
    assert.equal(f.document.getElementById('env-check-hint'), null, status + ' 不在主页出提示');
    assert.equal(f.calls.length, 0);
  }
  for (const status of ['warn', 'bad', 'hold']) {
    const f = page('env-check.js', () => { throw new Error('不应自动请求检查'); }, {
      editionVersion: '1.0.0', prepState: { at: 1, rows: { tool: { id: 'tool', status } }, problems: [] },
    });
    const hint = f.document.getElementById('env-check-hint');
    assert.match(hint.innerHTML, /体检发现 1 项准备未完成/);
    assert.doesNotMatch(hint.innerHTML, /第一次使用|可以先体检一下/);
    assert.equal(f.calls.length, 0);
    let opened = 0;
    f.window.__firstRunPrep = { openSaved: () => { opened++; return true; } };
    hint.listeners.click({ target: { closest: () => ({ dataset: { ecHint: 'go' } }) } });
    assert.equal(opened, 1); assert.equal(f.calls.length, 0);
  }
});

test('首次准备结束后主页提示及时改用结果，保存的结果能直接打开且不重查', async () => {
  const distribution = { editionVersion: '1.0.0' };
  const f = page('env-check.js', () => ({}), distribution);
  assert.equal(f.document.getElementById('env-check-hint'), null, '还没有准备结果时主页不出「先体检一下」');
  distribution.prepState = { at: 1, rows: { login: { id: 'login', status: 'warn', detail: '稍后处理', fixes: [{ label: '重新检查', act: 'recheck' }] } } };
  f.events['first-run:event']({}, { type: 'done' });
  assert.match(f.document.getElementById('env-check-hint').innerHTML, /体检发现 1 项/);
  const saved = page('first-run-prep.js', () => ({ mode: 'none' }), distribution);
  await settled();
  const before = saved.calls.length;
  assert.equal(saved.window.__firstRunPrep.openSaved(), true);
  assert.equal(saved.body.querySelector('h3').textContent, '上次准备结果');
  assert.match(saved.body.querySelector('.fr-sum').textContent, /还有 1 项提醒/);
  assert.equal(saved.body.querySelector('[data-fr="login"]').querySelector('.fr-fix').textContent, '重新检查');
  assert.equal(saved.calls.length, before);
});

test('只有旧版失败清单时也能查看保存结果，不启动检查', async () => {
  for (const problems of [[], ['login']]) {
    const f = page('first-run-prep.js', () => ({ mode: 'none' }), { prepState: { at: 1, problems } });
    await settled();
    assert.equal(f.window.__firstRunPrep.openSaved(), true);
    assert.equal(f.calls.length, 1);
    assert.match(f.body.querySelector('.fr-sum').textContent, problems.length ? /1 项需要处理/ : /全部就绪/);
  }
});

test('旧结果局部同步后，尚未重查的失败项仍可查看', async () => {
  const f = page('first-run-prep.js', () => ({ mode: 'none' }), { prepState: {
    at: 1, rows: { login: { id: 'login', status: 'ok' } }, problems: ['disk'],
  } });
  await settled();
  assert.equal(f.window.__firstRunPrep.openSaved(), true);
  assert.equal(f.body.querySelector('[data-fr="disk"]').querySelector('.fr-dot').className, 'fr-dot bad');
  assert.match(f.body.querySelector('.fr-sum').textContent, /1 项需要处理/);
  assert.equal(f.calls.length, 1);
});
async function prepPage(invoke = () => ({ ok: true })) {
  const f = page('first-run-prep.js', (name, args) => name === 'first-run:state'
    ? { mode: 'full', layout: [{ name: '准备', rows: [{ id: 'login', label: '登录' }] }] }
    : name === 'first-run:start' ? { ok: true } : invoke(name, args));
  await settled();
  f.row = f.body.querySelector('[data-fr="login"]');
  f.button = fix => {
    f.events['first-run:event']({}, { type: 'row', row: { id: 'login', status: 'bad', detail: '未就绪', fixes: [fix] } });
    return f.row.querySelector('.fr-fix');
  };
  return f;
}

test('准备页 Git 安装走组件安装接口，成功后重查，不落到未知操作', async () => {
  const f = await prepPage();
  await f.button({ act: 'git-install', label: '安装 Git' }).onclick();
  assert.deepEqual(JSON.parse(JSON.stringify(f.calls.find(([name]) => name === 'cli-tools:install'))), ['cli-tools:install', { id: 'git' }]);
  assert.equal(f.calls.some(([name]) => name === 'env-check:fix'), false);
  assert.equal(f.calls.filter(([name]) => name === 'first-run:start').length, 2);
});

test('准备页更新按钮打开现有更新页面', async () => {
  const f = await prepPage(); let opens = 0;
  f.window.__appUpdate = { open: () => { opens++; } };
  await f.button({ act: 'open-update', label: '检查更新' }).onclick();
  assert.equal(opens, 1); assert.equal(f.calls.some(([name]) => name === 'env-check:fix'), false);
});

test('准备页登录走个人登录接口，回到窗口自动重查且仅重查一次', async () => {
  const f = await prepPage();
  await f.button({ act: 'codeagent-login', label: '一键登录' }).onclick();
  assert.equal(f.calls.some(([name]) => name === 'codeagent-pool:personal-login'), true);
  assert.equal(f.calls.filter(([name]) => name === 'first-run:start').length, 1);
  f.focus.focus(); f.focus.focus();
  assert.equal(f.calls.filter(([name]) => name === 'first-run:start').length, 2);
});

test('安装失败或 IPC 抛错都在原行显示原因，按钮可以重试', async () => {
  for (const invoke of [() => ({ ok: false, error: '下载失败' }), () => { throw new Error('下载失败'); }]) {
    const f = await prepPage(invoke), button = f.button({ act: 'git-install', label: '安装 Git' });
    await button.onclick();
    assert.match(f.row.querySelector('.fr-d').textContent, /下载失败/);
    assert.equal(button.disabled, false);
    assert.equal(f.calls.filter(([name]) => name === 'first-run:start').length, 1);
  }
});

async function welcome({ target = 'company', available = true, fail = false } = {}) {
  let installed = false;
  const f = page('community-welcome.js', name => {
    if (name === 'community:setup') return { providers: ['claude', 'codex', 'dsh', 'gemini', 'codeagent'].map(id => ({ id, name: id, installed, docs: `https://example.invalid/${id}` })) };
    if (name === 'cli-tools:state') return { available };
    if (name === 'cli-tools:install') { if (fail) return { ok: false, error: '网络暂时连不上' }; installed = true; return { ok: true }; }
    throw new Error(name);
  }, { target });
  await settled();
  f.install = id => f.body.querySelector(`[data-provider="${id}"]`).querySelector('button');
  return f;
}
test('公司首页的一键安装 CLI 装完会刷新安装状态', async () => {
  for (const id of ['claude', 'codex', 'dsh']) {
    const f = await welcome(); await f.install(id).onclick();
    assert.equal(f.calls.some(([name, args]) => name === 'cli-tools:install' && args.id === id), true);
    assert.equal(f.opened.length, 0);
    assert.equal(f.body.querySelector(`[data-provider="${id}"]`).dataset.installed, '1');
  }
});
test('无一键安装能力的 CLI 保留文档，公开版和 CodeAgent 原入口可用', async () => {
  for (const [options, id, url] of [[{}, 'gemini', 'https://example.invalid/gemini'], [{ available: false }, 'claude', 'https://example.invalid/claude'],
    [{ target: 'public' }, 'codex', 'https://example.invalid/codex'], [{}, 'codeagent', 'bundled-guide']]) {
    const f = await welcome(options); await f.install(id).onclick();
    assert.deepEqual(f.opened, [url]); assert.equal(f.calls.some(([name]) => name === 'cli-tools:install'), false);
  }
});
test('首页安装失败就地提示，仍可重试', async () => {
  const f = await welcome({ fail: true }), button = f.install('claude'); await button.onclick();
  const note = f.body.querySelector('#community-advisory');
  assert.match(note.textContent, /网络暂时连不上/); assert.equal(note.hidden, false); assert.equal(button.disabled, false);
});

// R35：完整安装包只从公司内源取，不再拼外网源直链、不再打开发布页。
async function updatePage(over = {}, openResult = { ok: false, reason: '内源上没有' }, dist = {}) {
  const state = { phase: 'error', current: '1.0.0', latest: { version: '1.0.1', installer: { file: 'Hub-Setup-1.0.1.exe', bytes: 50000, sha256: 'a'.repeat(64) } },
    plan: { kind: 'full', file: 'Hub-Setup-1.0.1.exe' }, error: '更新包下载没有完成：连不上公司内源', ...over };
  const f = page('app-update.js', name => name === 'app-update:get-state' ? state : name === 'download-source:open' ? openResult : null, { updateConfig: { sources: [] }, ...dist });
  await settled(); f.window.__appUpdate.open();
  f.dialog = f.body.querySelector('dialog');
  f.clickManual = () => f.dialog.listeners.click({ target: { closest: () => ({ dataset: { au: 'manual' } }) } });
  return f;
}
test('完整安装包按钮：先在内源上找这一版的安装包，找到就在浏览器里打开（主进程打开）', async () => {
  const f = await updatePage({}, { ok: true, via: 'openx' });
  assert.match(f.dialog.innerHTML, /下载完整安装包（公司内源）/);
  assert.doesNotMatch(f.dialog.innerHTML, /发布页|内源优先|备用/);
  await f.clickManual();
  assert.ok(f.calls.some(([name, args]) => name === 'download-source:open' && args.point === 'app-installer'));
  assert.deepEqual(f.opened, []);
});
test('内源上没有这一版的安装包：改开内源上最近的完整安装包（r27）', async () => {
  const f = await updatePage({ fullPackage: { url: 'https://openx.example.invalid/files/Hub-Setup-1.0.0.exe', file: 'Hub-Setup-1.0.0.exe', version: '1.0.0' } });
  await f.clickManual();
  assert.deepEqual(f.opened, ['https://openx.example.invalid/files/Hub-Setup-1.0.0.exe']);
  // 2026-12-17：备用完整包打开后要按实际打开的包记一次下载（本体完整包按跨版各 +1）；此前这条漏记。
  await settled();
  const rec = f.calls.filter(([name]) => name === 'app-update:record-manual');
  assert.equal(rec.length, 1, '打开备用完整包后记一次');
  assert.equal(rec[0][1].version, '1.0.0');
});
test('免安装版要完整包：提示按实际原因写，不再写死「换运行库」', async () => {
  const f = await updatePage({ phase: 'available', error: null, plan: { kind: 'full', file: 'Hub-Setup-1.0.1.exe', portable: true, fullReason: '终端组件等原生依赖有变化，需要完整安装包', reason: '免安装版不能用安装程序原地升级' } });
  assert.match(f.dialog.innerHTML, /免安装版，这一版需要完整安装包（终端组件等原生依赖有变化）/);
  assert.doesNotMatch(f.dialog.innerHTML, /换运行库/);
});
test('备用完整包浏览器打不开：不记下载', async () => {
  const f = await updatePage({ fullPackage: { url: 'https://openx.example.invalid/files/Hub-Setup-1.0.0.exe', file: 'Hub-Setup-1.0.0.exe', version: '1.0.0' } },
    undefined, { openExternal: async () => { throw new Error('no browser'); } });
  await f.clickManual(); await settled();
  assert.equal(f.calls.filter(([name]) => name === 'app-update:record-manual').length, 0);
});
test('内源命中由主进程打开并记账：界面不再另发 record-manual（不重复记）', async () => {
  const f = await updatePage({}, { ok: true, via: 'openx' });
  await f.clickManual(); await settled();
  assert.equal(f.calls.filter(([name]) => name === 'app-update:record-manual').length, 0);
});
test('内源上都找不到：就地说明原因和下一步，不打开任何外网地址', async () => {
  const f = await updatePage();
  await f.clickManual();
  assert.deepEqual(f.opened, []);
  assert.match(f.body.querySelector('dialog').innerHTML, /公司内源上暂时找不到完整安装包.*公司网络/);
});
test('缺清单又没有内源完整包、或只有增量包：不显示无效的下载按钮', async () => {
  for (const state of [{ latest: null, plan: null }, { latest: { version: '1.0.1' }, plan: { kind: 'incremental', file: 'Hub-update.gz' } }]) {
    const f = await updatePage(state);
    assert.doesNotMatch(f.dialog.innerHTML, /data-au="manual"|发布页/);
    assert.match(f.dialog.innerHTML, /重试/);
  }
});
