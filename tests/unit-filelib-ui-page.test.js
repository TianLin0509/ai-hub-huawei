'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const { createFileLibraryPage, PAGE_SIZE, rowsFor } = require(path.join(ROOT, 'renderer', 'file-library-page.js'));
const { createFilelibClient } = require(path.join(ROOT, 'renderer', 'filelib-client.js'));
const { createMockIpc } = require(path.join(ROOT, 'tests', 'helpers', 'filelib-mock-ipc.js'));
const { createFakeDocument } = require(path.join(ROOT, 'tests', 'helpers', 'filelib-fake-dom.js'));

const FIXED_NOW = () => new Date(2026, 11, 18, 15, 0, 0).getTime();

function setup(ipc, { now = () => Date.now() } = {}) {
  const { document, window, byId } = createFakeDocument();
  const fl = createFileLibraryPage({ document, window, ipcRenderer: ipc, openNewSession: () => {}, now });
  const page = () => byId('filelib-page');
  return { fl, ipc, byId, page, done: () => { fl.close(); ipc.dispose?.(); } };
}

test('左栏挂上「文件库」按钮，紧跟主页', () => {
  const h = setup(createMockIpc());
  try {
    const btn = h.byId('btn-file-library');
    assert.ok(btn);
    assert.match(btn.innerHTML, /文件库/);
  } finally { h.done(); }
});

test('正常态：每页 10 条、按时间分组、不存在的文件灰显；分面与分页正确', async () => {
  const ipc = createMockIpc({ now: FIXED_NOW });
  const h = setup(ipc, { now: FIXED_NOW });
  try {
    await h.fl.open();
    assert.equal(PAGE_SIZE, 10);
    const req = ipc.calls.find(c => c.channel === 'filelib:list' && !c.payload.pinnedOnly).payload;
    assert.deepEqual(req, { page: 1, pageSize: 10 }, '默认请求只带分页，空值不发');
    const list = h.page().slot('list').innerHTML;
    assert.equal((list.match(/class="fl-row[ "]/g) || []).length, 10);
    assert.match(list, /<b>今天<\/b>/);
    assert.match(list, /<b>昨天<\/b>/);
    assert.match(h.page().slot('pager').innerHTML, /第 1–10 个，共 28 个/);
    assert.match(h.page().slot('kinds').innerHTML, /data-k="sheet"/);
    assert.match(h.page().slot('sessions').innerHTML, /信道仿真 对齐线 3/);
    // 第 2 页里有 1 个已不存在的文件（mock 第 12 个），灰显并标「已不在原位置」
    const btn = h.page().querySelector('[data-test-page2]');
    btn.dataset = { fl: 'page', p: '2' };
    h.page().fire('click', { target: { closest: sel => (sel === '[data-fl]' ? btn : null) } });
    await new Promise(r => setTimeout(r, 30));
    const list2 = h.page().slot('list').innerHTML;
    assert.match(list2, /class="fl-row[^"]*is-gone/);
    assert.match(list2, /已不在原位置/);
    assert.match(h.page().slot('pager').innerHTML, /第 11–20 个/);
    // 右栏有契约要求的全部操作
    const detail = h.page().slot('detail').innerHTML;
    for (const a of ['open', 'reveal', 'tosession', 'pin', 'copy']) assert.match(detail, new RegExp(`data-fl="${a}"`), a);
    assert.match(detail, /版本记录/);
  } finally { h.done(); }
});

// 同事反馈（2026-12-23）：每页写死 10 行，窗口一高下半截全空。
test('列表行数跟着窗口高度走：矮窗口少放、不裁末行，高窗口多放，不超过后端单页上限', async () => {
  assert.deepEqual([0, 200, 514, 646, 1100, 9000].map(rowsFor), [10, 5, 7, 10, 19, 50]);
  const ipc = createMockIpc(), h = setup(ipc);
  try {
    await h.fl.open(); h.fl.close();
    h.page().slot('list').clientHeight = 1100; ipc.calls.length = 0; await h.fl.open();
    assert.equal(ipc.calls.find(c => c.channel === 'filelib:list' && !c.payload.pinnedOnly).payload.pageSize, 19);
    assert.match(h.page().slot('pager').innerHTML, /第 1–19 个，共 28 个/);
  } finally { h.done(); }
});

// 总负责人 #4750：改高度时不能把正在看的预览换走，拖动时不来回跳页。
test('改窗口高度：停在正在预览的那条所在的页，预览不换、不重读；拖来拖去回到原高度还在原处', async () => {
  const { document, window, byId } = createFakeDocument(), ros = [], ipc = createMockIpc();
  window.ResizeObserver = class { constructor(fn) { ros.push(fn); } observe() {} };
  const fl = createFileLibraryPage({ document, window, ipcRenderer: ipc, openNewSession: () => {} }), page = () => byId('filelib-page');
  const until = async fn => { for (let i = 0; i < 200 && !fn(); i += 1) await new Promise(r => setTimeout(r, 10)); assert.ok(fn()); };
  const resize = async (h, size) => { page().slot('list').clientHeight = h; for (const fn of ros) fn(); await until(() => fl.state().data?.items.length === size); await new Promise(r => setTimeout(r, 30)); };
  const click = (fl_, extra) => { const b = page().querySelector('[data-test-' + fl_ + ']'); b.dataset = { fl: fl_, ...extra }; page().fire('click', { target: { closest: sel => (sel === '[data-fl]' ? b : null) } }); };
  try {
    await fl.open(); await until(() => fl.state().data);
    click('page', { p: '2' }); await until(() => fl.state().page === 2 && !fl.state().loading);
    const picked = fl.state().data.items[7].path; click('select', { path: picked }); await until(() => fl.state().selected === picked); await new Promise(r => setTimeout(r, 30)); // 全部里的第 18 条
    const reads = () => ipc.calls.filter(c => /history/.test(c.channel)).length, n = reads();
    for (const [h, size, at] of [[1100, 19, 1], [514, 7, 3], [646, 10, 2], [1100, 19, 1], [646, 10, 2]]) {
      await resize(h, size);
      assert.equal(fl.state().page, at, `每页 ${size} 条时第 18 条在第 ${at} 页`); assert.equal(fl.state().selected, picked);
      assert.ok(fl.state().data.items.some(x => x.path === picked));
    }
    assert.equal(reads(), n, '同一个文件，预览和版本记录不重读');
  } finally { fl.close(); ipc.dispose?.(); }
});

test('全新用户：一个文件都没有时给引导，不是空白', async () => {
  const h = setup(createMockIpc({ scenario: 'fresh' }));
  try {
    await h.fl.open();
    const list = h.page().slot('list').innerHTML;
    assert.match(list, /这里会自动收好你的文件/);
    assert.match(list, /data-fl="new-session"/);
    assert.match(list, /data-fl="add"/);
  } finally { h.done(); }
});

test('索引建立中：横幅显示百分比和「已可搜 N 个」，边建边可搜', async () => {
  const ipc = createMockIpc({ scenario: 'building' });
  const h = setup(ipc);
  try {
    await h.fl.open();
    assert.match(h.page().slot('banner').innerHTML, /索引建立中 63% · 已可搜 9,412 个/);
    assert.match(h.page().slot('list').innerHTML, /fl-row/, '已建好的部分照常列出');
    assert.match(h.page().slot('foot').innerHTML, /fl-bar/);
    ipc.pushIndex({ state: 'building', done: 80, total: 100, searchable: 12000 });
    assert.match(h.page().slot('banner').innerHTML, /80%/, '推送 filelib:index-state 后即时刷新');
  } finally { h.done(); }
});

test('后端通道不存在：不崩，显示「服务还没就绪」+ 重试 + 去会话搜索', async () => {
  const h = setup(createMockIpc({ scenario: 'missing' }));
  try {
    await h.fl.open();
    const list = h.page().slot('list').innerHTML;
    assert.match(list, /文件库服务还没就绪/);
    assert.match(list, /data-fl="retry"/);
    assert.match(list, /data-src="sessions"/);
    assert.equal(h.fl.state().missing, true);
  } finally { h.done(); }
});

test('IPC 契约：通道名与字段照 v1；没有 handler 时返回 { ok:false, missing:true }，超时也落终态', async () => {
  const seen = [];
  const ipc = { invoke: async (ch, p) => { seen.push([ch, p]); return { ok: true }; } };
  const c = createFilelibClient({ ipcRenderer: ipc });
  await c.list({ q: 'srs', kind: 'sheet', sessionKey: 'hub:a', pinnedOnly: true, page: 2, pageSize: 10 });
  await c.history('D:\\a.md'); await c.pin('D:\\a.md', 1); await c.open('D:\\a.md'); await c.reveal('D:\\a.md');
  await c.addPins(['D:\\a.md', 'D:\\a.md', '', null]);
  await c.query({ q: 'srs', scope: 'full', requestId: 'r1' }); await c.cancel('r1');
  assert.deepEqual(seen, [
    ['filelib:list', { q: 'srs', kind: 'sheet', sessionKey: 'hub:a', pinnedOnly: true, page: 2, pageSize: 10 }],
    ['filelib:history', { path: 'D:\\a.md' }],
    ['filelib:pin', { path: 'D:\\a.md', pinned: true }],
    ['filelib:open', { path: 'D:\\a.md' }],
    ['filelib:reveal', { path: 'D:\\a.md' }],
    ['filelib:add-pins', { paths: ['D:\\a.md'] }],
    ['unisearch:query', { q: 'srs', scope: 'full', requestId: 'r1' }],
    ['unisearch:cancel', { requestId: 'r1' }],
  ]);
  const missing = createFilelibClient({ ipcRenderer: { invoke: async ch => { throw new Error(`Error invoking remote method '${ch}': Error: No handler registered for '${ch}'`); } } });
  const r = await missing.list({});
  assert.equal(r.ok, false); assert.equal(r.missing, true); assert.equal(r.error, '这个版本的搜索服务还没就绪');
  assert.equal(typeof missing.onGroup(() => {}), 'function', '没有 on 时订阅是空操作');
  const slow = createFilelibClient({ ipcRenderer: { invoke: () => new Promise(() => {}) }, timeoutMs: 20 });
  const t = await slow.list({});
  assert.deepEqual([t.ok, t.error], [false, '等太久没有返回']);
});

test('打开被主进程拦下的脚本：能预览的转到 Hub 预览，不能的只给提示；渲染侧不再自己调系统打开', async () => {
  const ipc = createMockIpc();
  const origInvoke = ipc.invoke;
  let reply = { ok: false, exists: true, blocked: true, preview: true, error: '.bat 是脚本，直接打开会被系统执行，已改为在 Hub 里预览' };
  ipc.invoke = (channel, payload) => (channel === 'filelib:open' ? Promise.resolve(reply) : origInvoke(channel, payload));
  const { document, window, byId } = createFakeDocument();
  const previewed = [], messages = [];
  const fl = createFileLibraryPage({ document, window, ipcRenderer: ipc, openNewSession: () => {}, openInHubPreview: p => previewed.push(p), showMessage: m => messages.push(m) });
  try {
    await fl.open();
    const page = byId('filelib-page');
    const click = name => { const btn = page.querySelector(`[data-test-${name}]`); btn.dataset = { fl: name }; page.fire('click', { target: { closest: sel => (sel === '[data-fl]' ? btn : null) } }); };
    click('open');
    await new Promise(r => setTimeout(r, 30));
    assert.equal(previewed.length, 1, '转到 Hub 预览');
    assert.match(messages.at(-1), /Hub 里预览/);
    reply = { ok: false, exists: true, blocked: true, preview: false, error: '.exe 文件直接打开会被系统执行，文件库不替你运行；需要时点「所在文件夹」自己处理' };
    await fl.open();
    click('open');
    await new Promise(r => setTimeout(r, 30));
    assert.equal(previewed.length, 1, '不能预览的不转');
    assert.match(messages.at(-1), /所在文件夹/);
  } finally { fl.close(); ipc.dispose?.(); }
  const src = require('node:fs').readFileSync(path.join(ROOT, 'renderer', 'renderer.js'), 'utf8');
  assert.doesNotMatch(src, /openPathFallback/, 'renderer.js 不再给文件库 / 统一搜索注入直调 shell.openPath 的回退');
});

test('打开文件库：所有挂在 window.__*Hide 上的全屏页都收起（含审查列出的 11 个），不收自己；同一函数挂多个名字只调一次', async () => {
  const ipc = createMockIpc();
  const { document, window } = createFakeDocument();
  const names = ['__profileHide', '__communityHide', '__teamHide', '__avatarHide', '__teammatesHide', '__weclawHide', '__skillPlazaHide', '__cloudHide',
    '__welinkBlackboardHide', '__webSessionHide', '__webRoundtableHide', '__unisearchPageHide'];
  const hidden = [];
  for (const n of names) window[n] = () => hidden.push(n);
  let progress = 0;
  window.__progressHide = () => { progress += 1; };
  window.__ranHide = window.__progressHide; window.__devBoardHide = window.__progressHide;
  const fl = createFileLibraryPage({ document, window, ipcRenderer: ipc, openNewSession: () => {} });
  let selfHidden = 0;
  window.__fileLibraryHide = () => { selfHidden += 1; };
  try {
    await fl.open();
    assert.deepEqual(hidden.sort(), [...names].sort());
    assert.equal(progress, 1);
    assert.equal(selfHidden, 0, '不收自己');
  } finally { fl.close(); ipc.dispose?.(); }
});

test('分面只在筛选条件变化时要：翻页带 includeFacets:false 并沿用上一次分面；常用条也不要分面；换类型后重新要', async () => {
  const ipc = createMockIpc();
  const h = setup(ipc);
  try {
    await h.fl.open();
    const lists = () => ipc.calls.filter(c => c.channel === 'filelib:list');
    const pinsReq = lists().find(c => c.payload.pinnedOnly).payload;
    assert.equal(pinsReq.includeFacets, false, '常用条不要分面');
    const firstMain = lists().find(c => !c.payload.pinnedOnly).payload;
    assert.equal('includeFacets' in firstMain, false, '首次加载要分面');
    const before = h.page().slot('sessions').innerHTML;
    const btn = h.page().querySelector('[data-test-page2]');
    btn.dataset = { fl: 'page', p: '2' };
    h.page().fire('click', { target: { closest: sel => (sel === '[data-fl]' ? btn : null) } });
    await new Promise(r => setTimeout(r, 30));
    assert.equal(lists().at(-1).payload.includeFacets, false, '翻页不要分面');
    assert.equal(lists().at(-1).payload.page, 2);
    assert.equal(h.page().slot('sessions').innerHTML, before, '会话分面沿用上一次的');
    assert.match(h.page().slot('kinds').innerHTML, /data-k="sheet"/);
    const kindBtn = h.page().querySelector('[data-test-kind]');
    kindBtn.dataset = { fl: 'kind', k: 'sheet' };
    h.page().fire('click', { target: { closest: sel => (sel === '[data-fl]' ? kindBtn : null) } });
    await new Promise(r => setTimeout(r, 30));
    assert.equal('includeFacets' in lists().at(-1).payload, false, '换了筛选重新要分面');
  } finally { h.done(); }
});
