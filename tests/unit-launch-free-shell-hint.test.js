'use strict';
// 启动中心「免费模型推荐用 DSH」（renderer/launch-free-shell-hint.js；产品负责人 2026-12-10 00:3x 拍板：免费模型推荐下载使用 DSH，
// 用 CodeAgent 肯定报错；Claude Code 也行，但 UI 要提示新人安装）。
const test = require('node:test');
const assert = require('node:assert/strict');
const hint = require('../renderer/launch-free-shell-hint');

test('什么时候出：配好 key、选 DSH 或 Claude Code、两个都没装；装了任一个、没 key、选 CodeAgent 都不出', () => {
  const none = { dsh: false, claude: false };
  assert.equal(hint.shouldShow({ kind: 'deepseek-acp', keySet: true, installed: none }), true);
  assert.equal(hint.shouldShow({ kind: 'claude', keySet: true, installed: none }), true);
  assert.equal(hint.shouldShow({ kind: 'claude', keySet: true, installed: { dsh: true } }), false);
  assert.equal(hint.shouldShow({ kind: 'deepseek-acp', keySet: true, installed: { claude: true } }), false);
  assert.equal(hint.shouldShow({ kind: 'deepseek-acp', keySet: false, installed: none }), false);
  assert.equal(hint.shouldShow({ kind: 'codeagent', keySet: true, installed: none }), false);
});

test('文案：推荐外壳（FREE_LINE_PREFERRED，2026-12-11 起先推荐 Claude Code）是主按钮、另一个是第二选项，写明体积；安装中按钮变「正在安装…」并禁用；不能一键装时说去哪手动装', () => {
  const [first, second] = hint.preferredOrder().map(id => hint.CHOICES[id]);
  assert.equal(hint.FREE_LINE_PREFERRED, 'claude', 'DSH 通过外壳体检后改回 dsh');
  assert.deepEqual(hint.preferredOrder(), ['claude', 'dsh'], '推荐顺序显式写死，不用被测函数自证');
  const idle = hint.hintHtml({ available: true });
  assert.ok(idle.includes(`免费模型推荐用 ${first.name}`));
  assert.ok(idle.includes(`class="lfsh-btn primary" data-lfsh="${first.id}">一键安装 ${first.name}（推荐，${first.size}`));
  assert.ok(idle.includes(`data-lfsh="${second.id}">改装 ${second.name}（${second.size}）`));
  assert.match(idle, /约 255 MB/);
  assert.match(idle, /约 160 MB/);
  const busy = hint.hintHtml({ available: true, busy: first.id });
  assert.ok(busy.includes(`data-lfsh="${first.id}" disabled>正在安装 ${first.name}…`));
  assert.ok(busy.includes(`data-lfsh="${second.id}" disabled>`));
  assert.match(hint.hintHtml({ available: false }), /连接与安装/);
  assert.doesNotMatch(hint.hintHtml({ available: false }), /data-lfsh=/);
  const esc = v => String(v).replace(/</g, '&lt;');
  assert.match(hint.hintHtml({ available: true, error: '<x>' }, esc), /lfsh-error[^>]*>&lt;x>/);
});

test('读状态：key 看 api-gateway:get；DSH 看组件安装记录；Claude Code 看组件记录或本机已装', async () => {
  const ipc = { invoke: async ch => (ch === 'api-gateway:get' ? { gateway: { keySet: true } }
    : ch === 'cli-tools:state' ? { available: true, installed: { dsh: { version: '0.2.1' } } }
    : { providers: [{ id: 'claude', installed: false }] }) };
  assert.deepEqual(await hint.readState(ipc), { keySet: true, available: true, installed: { dsh: true, claude: false } });
});

// 极简假 DOM：一个报错区锚点，提示块插在它前面；按钮点击走 host 上的委托。
function fakeDom() {
  const nodes = [];
  const mk = tag => {
    const el = { tag, hidden: false, innerHTML: '', className: '', dataset: {}, listeners: {}, isConnected: true, parentNode: null, children: [],
      addEventListener(type, fn) { this.listeners[type] = fn; }, appendChild(c) { this.children.push(c); return c; }, querySelector: () => null, setAttribute() {} };
    return el;
  };
  const anchor = mk('div');
  const parent = { insertBefore(el) { el.parentNode = parent; nodes.push(el); } };
  anchor.parentNode = parent;
  const doc = { head: null, getElementById: id => (id === 'new-session-error' ? anchor : null), createElement: mk };
  return { doc, nodes };
}

test('装好后自动选中刚装的那个；失败给原因、按钮恢复可点（重试）；同一时间只装一个', async () => {
  const { doc, nodes } = fakeDom();
  const [firstId, secondId] = hint.preferredOrder();
  const first = hint.CHOICES[firstId];
  let installCalls = 0, failNext = true;
  const ipc = { invoke: async (ch, arg) => {
    if (ch === 'api-gateway:get') return { gateway: { keySet: true } };
    if (ch === 'cli-tools:state') return { available: true, installed: {} };
    if (ch === 'community:setup') return { providers: [] };
    if (ch === 'cli-tools:install') { installCalls += 1; assert.equal(arg.id, firstId); if (failNext) { failNext = false; return { ok: false, error: '下载中断' }; } return { ok: true }; }
    throw new Error(ch);
  } };
  const picked = [];
  const h = hint.createLaunchFreeShellHint({ document: doc, ipcRenderer: ipc, onInstalled: kind => picked.push(kind) });
  await h.render(first.kind);
  const host = nodes[0];
  const text = () => host.children[0].innerHTML;
  assert.ok(host && host.hidden === false, '提示块出现了');
  assert.equal(host.children[1].className, 'lfsh-progress', '进度条在单独的容器里，重画不动它');
  assert.ok(text().includes(`一键安装 ${first.name}`));
  const running = h.install(firstId);
  assert.equal(h.busy, firstId);
  await h.install(secondId); // 装着的时候点另一个不发起第二趟
  await running;
  assert.equal(installCalls, 1);
  assert.ok(text().includes(`${first.name} 没装上：下载中断`));
  assert.ok(text().includes(`data-lfsh="${firstId}">一键安装 ${first.name}`), '按钮恢复可点');
  assert.deepEqual(picked, []);
  await h.install(firstId);
  assert.equal(installCalls, 2);
  assert.deepEqual(picked, [first.kind], '装好自动选中刚装的那个');
  assert.equal(host.hidden, true, '装好后提示块收起');
});

test('启动中心每次重画都调 render：同一类型 30 秒内不重复读状态（不轮询）；换类型才读；装好默认点选 DSH 卡（data-kind="deepseek"）', async () => {
  let reads = 0, clicked = '';
  const anchor = { parentNode: { insertBefore() {} } };
  const doc = { head: null, getElementById: id => (id === 'new-session-error' ? anchor : null),
    createElement: () => ({ hidden: false, innerHTML: '', dataset: {}, addEventListener() {}, appendChild() {}, querySelector: () => null, setAttribute() {}, isConnected: true }),
    querySelector: sel => { const m = /data-kind="([^"]+)"/.exec(sel); return m ? { dataset: { installed: '1' }, click() { clicked = m[1]; } } : null; } };
  const ipc = { invoke: async ch => { if (ch === 'api-gateway:get') reads += 1; if (ch === 'cli-tools:install') return { ok: true };
    return ch === 'api-gateway:get' ? { gateway: { keySet: true } } : ch === 'cli-tools:state' ? { available: true, installed: {} } : { providers: [] }; } };
  const h = hint.createLaunchFreeShellHint({ document: doc, ipcRenderer: ipc });
  await h.render('deepseek-acp', { now: 1000 });
  await h.render('deepseek-acp', { now: 20000 });
  assert.equal(reads, 1, '30 秒内同类型不重复读');
  await h.render('claude', { now: 21000 });
  assert.equal(reads, 2, '换类型读一次');
  await h.render('codeagent', { now: 22000 });
  assert.equal(reads, 2, 'CodeAgent 不读');
  await h.install('dsh');
  assert.equal(clicked, 'deepseek');
});

test('审查 P0-1：装好后先让定位中心重新确认，等启动中心卡片标成「已装」才点；一直没标就不点（不弹安装说明）', async () => {
  const card = { dataset: { installed: '0' }, clicks: 0, click() { this.clicks += 1; } };
  const doc = { querySelector: sel => (/data-kind="deepseek"/.test(sel) ? card : null) };
  const calls = [];
  const ipc = { invoke: async (ch, arg) => { calls.push([ch, arg]); setTimeout(() => { card.dataset.installed = '1'; }, 30); return {}; } };
  assert.equal(await hint.selectWhenReady(doc, ipc, 'deepseek-acp', { waitMs: 2000, step: 10 }), true);
  assert.deepEqual(calls[0], ['harness:locate-all', { fresh: true }]);
  assert.equal(card.clicks, 1, '标成已装后才点');
  const stuck = { dataset: { installed: '0' }, clicks: 0, click() { this.clicks += 1; } };
  const doc2 = { querySelector: () => stuck };
  assert.equal(await hint.selectWhenReady(doc2, { invoke: async () => ({}) }, 'deepseek-acp', { waitMs: 60, step: 10 }), false);
  assert.equal(stuck.clicks, 0, '没标成已装就不点');
});

test('审查 P1-1：本机全局装的 DSH / Claude Code（定位中心结论能用）也算装了；一个都读不到返回 null（不缓存）', async () => {
  const ipc = { invoke: async ch => (ch === 'api-gateway:get' ? { gateway: { keySet: true } }
    : ch === 'cli-tools:state' ? { available: true, installed: {} }
    : ch === 'harness:peek-all' ? { dsh: { verdict: 'ok' }, claude: { verdict: 'missing' } }
    : { providers: [] }) };
  assert.deepEqual((await hint.readState(ipc)).installed, { dsh: true, claude: false });
  assert.equal(await hint.readState({ invoke: async () => { throw new Error('x'); } }), null);
});

test('审查 P1-3：点下安装立刻有一条「正在连接」进度（不等主进程第一条推送）', async () => {
  const emitted = [];
  const anchor = { parentNode: { insertBefore() {} } };
  const mk = () => ({ hidden: false, innerHTML: '', dataset: {}, addEventListener() {}, appendChild() {}, querySelector: () => null, setAttribute() {}, isConnected: true });
  const doc = { head: null, getElementById: id => (id === 'new-session-error' ? anchor : null), createElement: mk, querySelector: () => null };
  const ipc = { emit: (ch, _e, p) => emitted.push([ch, p]), invoke: async ch => (ch === 'cli-tools:install' ? { ok: false, error: 'x' } : ch === 'api-gateway:get' ? { gateway: { keySet: true } } : { available: true, installed: {}, providers: [] }) };
  const h = hint.createLaunchFreeShellHint({ document: doc, ipcRenderer: ipc, progressView: { mount: () => () => {} } });
  await h.render('deepseek-acp');
  await h.install('dsh');
  assert.deepEqual(emitted[0], ['download-progress:update', { point: 'cli:dsh', phase: 'connecting', message: '正在连接公司内源…' }]);
});
