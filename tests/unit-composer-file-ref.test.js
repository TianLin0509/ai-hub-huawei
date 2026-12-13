'use strict';
// #2225 输入框「@ 引用文件」：@ 触发、候选过滤、插入标签块、与「@队友」共存、空目录 / 无权限的人话提示。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const picker = require('../renderer/composer-mate-picker');
const fileRef = require('../core/composer-file-ref');
const { walkFiles } = require('../core/file-manager-service');
const { contenteditableText } = require('../renderer/contenteditable-text');

// ---- 极简 DOM ----
function node(type, props = {}) {
  const n = { nodeType: type, childNodes: [], parentNode: null, dataset: {}, style: {}, listeners: {}, ...props };
  Object.defineProperty(n, 'firstChild', { get: () => n.childNodes[0] || null });
  Object.defineProperty(n, 'nextSibling', { get: () => { const s = n.parentNode?.childNodes; return s ? s[s.indexOf(n) + 1] || null : null; } });
  n.appendChild = child => { child.parentNode = n; n.childNodes.push(child); return child; };
  n.addEventListener = (name, fn) => { n.listeners[name] = fn; };
  n.removeEventListener = () => {};
  return n;
}
const text = value => node(3, { nodeValue: value });
function element(tag, cls = '') {
  const n = node(1, { tagName: tag, className: cls, hidden: false, innerHTML: '' });
  Object.defineProperty(n, 'textContent', {
    get: () => n.childNodes.map(c => c.nodeType === 3 ? c.nodeValue : c.textContent).join(''),
    set: v => { n.childNodes = []; n.appendChild(text(v)); },
  });
  const parts = {};
  n.querySelector = selector => (selector.startsWith('[') ? null : (parts[selector] ||= element('SPAN')));
  n.querySelectorAll = selector => {
    const want = selector.replace(/^\./, ''), out = [];
    const walk = x => { for (const c of x.childNodes) if (c.nodeType === 1) { if (String(c.className).split(/\s+/).includes(want)) out.push(c); walk(c); } };
    walk(n); return out;
  };
  n.contains = () => true;
  n.remove = () => {};
  n.focus = () => {};
  n.dispatchEvent = () => {};
  n.getBoundingClientRect = () => ({ left: 0, top: 600, width: 800 });
  return n;
}
const fakeDocument = { createElement: tag => element(tag.toUpperCase()) };

// 输入框里打了 typed（光标在末尾），返回挂好的选择框与观察点。
// 浏览器 Range.toString()：只拼文字节点，<br> 和块边界不产生换行。
const rangeText = n => n.nodeType === 3 ? n.nodeValue : n.childNodes.map(rangeText).join('');
function mountWith({ session, mates = [], scan, typed, before = [] }) {
  const inserted = [];
  const caret = text(typed);
  const input = element('DIV', 'floating-input-box');
  for (const n of before) input.appendChild(n);
  input.appendChild(caret);
  const calls = [];
  const document = {
    createElement: tag => element(tag.toUpperCase()), body: element('BODY'), addEventListener() {}, removeEventListener() {},
    createTextNode: value => text(value),
    createRange: () => ({ selectNodeContents() {}, setEnd() {}, setStart() {}, collapse() {}, deleteContents() {}, insertNode: n => inserted.push(n), toString: () => rangeText(input) }),
  };
  const window = {
    innerWidth: 1440, innerHeight: 900, Event: class { constructor(t) { this.type = t; } }, addEventListener() {}, removeEventListener() {},
    getSelection: () => ({ isCollapsed: true, rangeCount: 1, getRangeAt: () => ({ startContainer: caret, startOffset: caret.nodeValue.length }), removeAllRanges() {}, addRange() {} }),
  };
  const ipcRenderer = {
    on() {},
    invoke: async (channel, payload) => {
      calls.push({ channel, payload });
      if (channel === 'teammates:snapshot') return { ok: true, mates };
      if (channel === 'file-manager:scan') return scan(payload);
      return {};
    },
  };
  picker.resetMateCache();
  const handle = picker.mountMatePicker({ document, window, input, anchor: input, ipcRenderer, getSession: () => session });
  const pop = document.body.childNodes[0];
  const list = () => pop?.querySelector('.hub-slash-list').innerHTML || '';
  return { handle, input, pop, list, calls, inserted, setTyped: v => { caret.nodeValue = v; } };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 30));
const key = (k, extra = {}) => ({ key: k, preventDefault() {}, stopPropagation() {}, ...extra });

const ROOT = path.join(os.tmpdir(), 'hub-file-ref-fixture');
const sampleScan = () => ({ ok: true, root: ROOT, entries: [
  { name: 'README.md', path: path.join(ROOT, 'README.md'), type: 'file', rel: 'README.md', mtimeMs: 2 },
  { name: 'reader.js', path: path.join(ROOT, 'src', 'reader.js'), type: 'file', rel: 'src/reader.js', mtimeMs: 1 },
] });

test('@ 触发：卡片会话（Claude / Codex / CodeAgent / DSH）有工作目录就列文件，纯终端和访客会话不列', () => {
  for (const kind of ['claude', 'codex', 'codeagent', 'deepseek-acp', 'claude-resume']) {
    assert.equal(picker.fileRefsAvailable({ kind, cwd: ROOT }), true, kind);
  }
  assert.equal(picker.fileRefsAvailable({ kind: 'powershell', cwd: ROOT }), false, '终端会话保持现状');
  assert.equal(picker.fileRefsAvailable({ kind: 'claude', cwd: '' }), false, '没有工作目录');
  assert.equal(picker.fileRefsAvailable({ kind: 'codeagent', cwd: ROOT, purpose: 'teammate-visitor' }), false, '访客会话不列本机文件');
  assert.equal(picker.fileRefsAvailable({ kind: 'claude', cwd: ROOT, meetingId: 'g1' }), false);
  assert.equal(picker.fileRefsAvailable(null), false);
});

test('@ 触发：Claude 卡片会话打 @rea 弹出文件候选（修前不挂选择框、不出候选）', async () => {
  const m = mountWith({ session: { kind: 'claude', cwd: ROOT }, scan: sampleScan, typed: '看下 @rea' });
  assert.ok(m.handle, 'Claude 会话也要挂 @ 选择框');
  m.input.listeners.input();
  assert.equal(m.handle.isOpen(), true, '点下即开，不等后台');
  assert.match(m.list(), /正在找/, '结果回来前先显示「正在找…」');
  await settle();
  const scan = m.calls.find(c => c.channel === 'file-manager:scan');
  assert.deepEqual(scan.payload, { purpose: 'composer-ref', root: ROOT, query: 'rea' });
  assert.match(m.list(), /README\.md[\s\S]*reader\.js/);
  assert.equal(m.calls.some(c => c.channel === 'teammates:snapshot'), false, '非 CodeAgent 会话不查队友');
  m.handle.dispose();
});

test('插入标签：回车插入 fi-file-chip，文字是完整绝对路径，标签上显示 @文件名', async () => {
  const m = mountWith({ session: { kind: 'codex', cwd: ROOT }, scan: sampleScan, typed: '@rea' });
  m.input.listeners.input(); await settle();
  assert.equal(m.handle.onKeyDown(key('ArrowDown')), true);
  assert.equal(m.handle.onKeyDown(key('Enter')), true, '回车被选择框吃掉，不当发送');
  const chip = m.inserted.find(n => n.className === picker.FILE_CHIP_CLASS);
  assert.ok(chip, '插入了文件标签块');
  assert.equal(chip.textContent, path.join(ROOT, 'src', 'reader.js'));
  assert.equal(chip.dataset.label, '@reader.js');
  assert.equal(chip.title, path.join(ROOT, 'src', 'reader.js'), '悬停看完整路径');
  assert.equal(chip.contentEditable, 'false');
  assert.equal(m.handle.isOpen(), false);
  m.handle.dispose();
});

test('插入标签：目录带结尾分隔符，含空格的路径加引号；发送前按 data 属性写回', () => {
  const dir = picker.buildFileChip(fakeDocument, { path: 'C:\\work\\docs', name: 'docs', type: 'directory' });
  assert.equal(dir.textContent, 'C:\\work\\docs\\');
  assert.equal(dir.dataset.label, '@docs/');
  const spaced = picker.buildFileChip(fakeDocument, { path: 'C:\\my files\\a.txt', name: 'a.txt', type: 'file' });
  assert.equal(spaced.textContent, '"C:\\my files\\a.txt"');
  const root = element('DIV');
  root.appendChild(text('读一下 '));
  const chip = picker.buildFileChip(fakeDocument, { path: '/home/u/proj/README.md', name: 'README.md', type: 'file' });
  root.appendChild(chip);
  root.appendChild(text(' 总结'));
  chip.textContent = '@README.md';
  assert.equal(picker.expandMateChips(root), 1);
  assert.equal(contenteditableText(root), '读一下 /home/u/proj/README.md 总结');
});

test('与 @队友 共存：CodeAgent 会话里队友在前、文件在后，选队友照旧走分身', async () => {
  const mates = [{ id: 'm-1', name: '阿甲', online: true, supported: true, avatars: [] }];
  const m = mountWith({ session: { kind: 'codeagent', cwd: ROOT }, mates, scan: sampleScan, typed: '@' });
  m.input.listeners.input(); await settle();
  const html = m.list();
  assert.ok(html.indexOf('阿甲') >= 0 && html.indexOf('README.md') > html.indexOf('阿甲'), '队友在前、文件在后');
  assert.match(html, /hub-slash-group">队友[\s\S]*hub-slash-group">文件/);
  assert.equal(m.handle.onKeyDown(key('Enter')), true);
  const chip = m.inserted.find(n => n.nodeType === 1);
  assert.equal(chip.className, picker.CHIP_CLASS, '第一项是队友，插入「@队友」标签块');
  m.handle.dispose();
});

test('与 @队友 共存：CodeAgent 没有工作目录时只列队友，行为与原来一致', async () => {
  const mates = [{ id: 'm-1', name: '阿甲', online: true, supported: true, avatars: [] }];
  const m = mountWith({ session: { kind: 'codeagent', cwd: '' }, mates, scan: () => assert.fail('不应列文件'), typed: '@' });
  m.input.listeners.input(); await settle();
  assert.equal(m.handle.isOpen(), true);
  assert.match(m.list(), /阿甲/);
  assert.doesNotMatch(m.list(), /文件/);
  m.handle.dispose();
});

test('mail@host 这类紧跟在字后的 @ 不触发；终端会话不挂', () => {
  const m = mountWith({ session: { kind: 'claude', cwd: ROOT }, scan: () => assert.fail('不应列文件'), typed: 'mail@host' });
  m.input.listeners.input();
  assert.equal(m.handle.isOpen(), false);
  m.handle.dispose();
  const t = mountWith({ session: { kind: 'powershell', cwd: ROOT }, scan: () => assert.fail('不应列文件'), typed: '@' });
  assert.equal(t.handle, null);
});

test('出错有人话：没有权限 → 说明原因 + 「重新查找」，回车重试', async () => {
  let n = 0;
  const m = mountWith({ session: { kind: 'claude', cwd: ROOT }, scan: () => (++n === 1 ? { ok: false, code: 'EACCES', error: 'EACCES' } : sampleScan()), typed: '@' });
  m.input.listeners.input(); await settle();
  assert.match(m.list(), /没有权限读取工作目录/);
  assert.match(m.list(), /重新查找/);
  assert.equal(m.handle.onKeyDown(key('Enter')), true);
  await settle();
  assert.equal(n, 2, '回车重试了一次');
  assert.match(m.list(), /README\.md/);
  m.handle.dispose();
});

test('列文件超时：落到终态（超时说明 + 重新查找），不永远「正在找」', () => {
  const s = picker.fileSection({ state: { key: 'k', resultKey: picker.fileKey(ROOT, ''), loading: false, result: { ok: false, code: 'timeout' } }, query: '', root: ROOT });
  assert.equal(s.retry, true);
  assert.match(s.note, /超时/);
  const loading = picker.fileSection({ state: { loading: true, result: null }, query: 'x', root: ROOT, elapsedMs: 2300 });
  assert.equal(loading.note, '正在找…（已用 2 秒）');
});

// ---- 主进程列文件（真实临时目录） ----
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-fileref-'));
  const files = ['README.md', 'src/reader.js', 'src/main-entry.js', 'docs/guide.md', 'node_modules/pkg/readme.md'];
  files.forEach((rel, i) => {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, 'x');
    const t = new Date(Date.UTC(2026, 0, 1, 0, 0, i));
    fs.utimesSync(full, t, t);
  });
  return root;
}

test('候选过滤：只打 @ 列最近改过的文件；打字按名字模糊匹配（开头 > 包含 > 路径 > 按序含字），跳过 node_modules', async () => {
  const root = fixture();
  try {
    const recent = await fileRef.searchComposerFiles({ root, query: '', walkFiles });
    assert.equal(recent.ok, true);
    assert.deepEqual(recent.entries.map(e => e.rel), ['docs/guide.md', 'src/main-entry.js', 'src/reader.js', 'README.md']);
    const rea = await fileRef.searchComposerFiles({ root, query: 'rea', walkFiles });
    assert.deepEqual(rea.entries.map(e => e.rel), ['README.md', 'src/reader.js'], '同样开头命中时路径短的在前');
    assert.equal(path.isAbsolute(rea.entries[0].path), true);
    const dir = await fileRef.searchComposerFiles({ root, query: 'src', walkFiles });
    assert.equal(dir.entries[0].type, 'directory', '目录也能引用');
    assert.equal(dir.entries[0].rel, 'src');
    const fuzzy = await fileRef.searchComposerFiles({ root, query: 'gde', walkFiles });
    assert.deepEqual(fuzzy.entries.map(e => e.rel), ['docs/guide.md']);
    const byPath = await fileRef.searchComposerFiles({ root, query: 'docs/gu', walkFiles });
    assert.deepEqual(byPath.entries.map(e => e.rel), ['docs/guide.md']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('空目录 / 不存在 / 无权限：各自有人话说明', async () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-fileref-empty-'));
  try {
    const r = await fileRef.searchComposerFiles({ root: empty, query: '', walkFiles });
    assert.equal(r.ok, true);
    assert.deepEqual(r.entries, []);
    const s = picker.fileSection({ state: { resultKey: picker.fileKey(empty, ''), result: r }, query: '', root: empty });
    assert.equal(s.note, '工作目录里还没有文件');
    const none = picker.fileSection({ state: { resultKey: picker.fileKey(empty, 'zz'), result: r }, query: 'zz', root: empty });
    assert.equal(none.note, '工作目录里没有匹配「zz」的文件或目录');
  } finally { fs.rmSync(empty, { recursive: true, force: true }); }
  const missing = await fileRef.searchComposerFiles({ root: path.join(os.tmpdir(), 'hub-fileref-missing-x9'), walkFiles });
  assert.equal(missing.code, 'ENOENT');
  assert.match(fileRef.describeScanFailure(missing, 'D:\\x'), /工作目录不存在/);
  const denied = await fileRef.searchComposerFiles({ root: ROOT, walkFiles: async () => ({ ok: true, entries: [], skipped: [{ path: ROOT, reason: 'EPERM' }] }),
    fs: { promises: { stat: async () => ({ isDirectory: () => true }) } } });
  assert.equal(denied.ok, false);
  assert.match(fileRef.describeScanFailure(denied, ROOT), /没有权限读取工作目录/);
  assert.equal((await fileRef.searchComposerFiles({ root: 'relative/dir', walkFiles })).code, 'no-root');
});

test('大目录不卡：到时限就停，返回已找到的部分并标 timedOut', async () => {
  const root = fixture();
  try {
    let clock = 0;
    const r = await fileRef.searchComposerFiles({ root, query: '', walkFiles, now: () => (clock += 1000), budgetMs: 1500 });
    assert.equal(r.ok, true);
    assert.equal(r.timedOut, true);
    const s = picker.fileSection({ state: { resultKey: picker.fileKey(root, ''), result: r }, query: '', root });
    if (s.rows.length) assert.match(s.note, /只找了一部分/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('主进程 scan 接上 composer-ref；renderer 切到终端视图时关掉 @ 弹框', () => {
  const ipc = fs.readFileSync(path.join(__dirname, '../main/ipc/file-manager-handlers.js'), 'utf8');
  assert.match(ipc, /p\.purpose === 'composer-ref'\) return require\('\.\.\/\.\.\/core\/composer-file-ref'\)\.searchComposerFiles\(\{ root: p\.root, query: p\.query, walkFiles \}\)/);
  const src = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8');
  assert.match(src, /querySelector\('\.floating-input-box'\)\?\._matePicker\?\.close\(\)/);
});

// ---- 复审返工（P1×2、P2×3） ----
test('P1-1 大目录截断：0 命中不谎报「没有匹配」，给「重新查找」；只按条数截断（未超时）也提示只找了一部分', () => {
  const k = picker.fileKey(ROOT, 'zz');
  for (const flags of [{ truncated: true, timedOut: true }, { truncated: true, timedOut: false }]) {
    const none = picker.fileSection({ state: { resultKey: k, result: { ok: true, entries: [], ...flags } }, query: 'zz', root: ROOT });
    assert.equal(none.retry, true, JSON.stringify(flags));
    assert.match(none.note, /目录较大，只找了一部分，暂未找到「zz」/);
    assert.doesNotMatch(none.note, /没有匹配/);
  }
  const k0 = picker.fileKey(ROOT, '');
  const empty = picker.fileSection({ state: { resultKey: k0, result: { ok: true, entries: [], truncated: true } }, query: '', root: ROOT });
  assert.equal(empty.retry, true);
  assert.doesNotMatch(empty.note, /还没有文件/);
  const some = picker.fileSection({ state: { resultKey: k, result: { ok: true, entries: sampleScan().entries, truncated: true, timedOut: false } }, query: 'zz', root: ROOT });
  assert.equal(some.note, '目录较大，只找了一部分，继续打字缩小范围');
  assert.equal(some.retry, false);
});

test('P1-2 多行输入：Shift+Enter 的 <br> 后、粘贴多行的 <div> 里，行首打 @ 也弹框', async () => {
  const br = mountWith({ session: { kind: 'claude', cwd: ROOT }, scan: sampleScan, typed: '@rea', before: [text('请对比下面两个文件：'), element('BR')] });
  br.input.listeners.input(); await settle();
  assert.equal(br.handle.isOpen(), true, '<br> 换行后行首 @');
  assert.match(br.list(), /README\.md/);
  br.handle.dispose();
  // <div>第一行</div><div>@rea</div>：光标在第二个 div 的文字里
  const first = element('DIV'); first.appendChild(text('第一行'));
  const second = element('DIV');
  const m = mountWith({ session: { kind: 'claude', cwd: ROOT }, scan: sampleScan, typed: '@rea', before: [first, second] });
  const caretNode = m.input.childNodes.pop(); caretNode.parentNode = second; second.appendChild(caretNode);
  m.input.listeners.input(); await settle();
  assert.equal(m.handle.isOpen(), true, '多行 <div> 第二行行首 @');
  m.handle.dispose();
});

test('P2-1 非 CodeAgent 会话聚焦输入框不查队友', async () => {
  const m = mountWith({ session: { kind: 'claude', cwd: ROOT }, scan: sampleScan, typed: '' });
  m.input.listeners.focus(); await settle();
  assert.equal(m.calls.some(c => c.channel === 'teammates:snapshot'), false);
  m.handle.dispose();
});

test('P2-2 切视图、切会话、发送时都关掉 @ 弹框', () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8');
  assert.match(src, /function applyViewMode[^\n]*\r?\n\s*if \(mode !== 'card'\) for \(const bar of document\.querySelectorAll\('\.floating-input-bar'\)\) \{[^}]*_matePicker\?\.close\(\)/);
  assert.match(src, /async function selectSession[\s\S]{0,1000}?_matePicker\?\.close\(\)/);
  assert.match(src, /function sendInput\(overrideText, opts = \{\}\) \{\r?\n\s*inputBox\._matePicker\?\.close\(\);/);
});

test('P2-3 访客接入、远程 CodeAgent 不列本机文件；工作目录路径先规范化', async () => {
  assert.equal(picker.fileRefsAvailable({ kind: 'claude', cwd: ROOT, visitorAccess: true }), false);
  assert.equal(picker.fileRefsAvailable({ kind: 'codeagent', cwd: ROOT, codeagentRemote: true }), false);
  const root = fixture();
  try {
    const r = await fileRef.searchComposerFiles({ root: path.join(root, 'src') + path.sep + '..' + path.sep, query: 'rea', walkFiles });
    assert.equal(r.root, path.resolve(root));
    assert.equal(r.entries[0].path, path.join(root, 'README.md'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
