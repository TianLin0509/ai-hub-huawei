'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { registerFilelibIpc, indexStateFrom } = require('../main/ipc/filelib-handlers');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function setup(t, serviceOverrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-filelib-ipc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const present = path.join(dir, '在.md');
  fs.writeFileSync(present, 'hello');
  const missing = path.join(dir, '不在.md');
  const handlers = new Map();
  const sent = [];
  const opened = [];
  const calls = [];
  let statusListener = null;
  const service = {
    backgroundHeld: false,
    onStatus: fn => { statusListener = fn; },
    filelib: async (op, request, snapshot) => {
      calls.push({ op, request, snapshot });
      if (op === 'list') return { ok: true, total: 2, items: [{ path: present, name: '在.md' }, { path: missing, name: '不在.md' }], facets: { kinds: {}, sessions: [] }, index: { state: 'idle', done: 0, total: 0, searchable: 0 } };
      if (op === 'open') return { ok: true, openCount: 3 };
      return { ok: true, op };
    },
    ...serviceOverrides,
  };
  const shell = { openPath: async p => { opened.push(['open', p]); return ''; }, showItemInFolder: p => opened.push(['show', p]) };
  registerFilelibIpc({ handle: (name, fn) => handlers.set(name, fn) }, {
    searchService: service, getSearchSnapshot: () => ({ sessions: [] }), shell, sendToRenderer: (channel, data) => sent.push([channel, data]), logger: { warn() {} },
  });
  const invoke = (name, request) => handlers.get(name)({ sender: null }, request);
  return { dir, present, missing, handlers, sent, opened, calls, invoke, emit: status => statusListener(status), service };
}

test('契约 v1 的通道全部注册', t => {
  const { handlers } = setup(t);
  for (const name of ['filelib:list', 'filelib:history', 'filelib:pin', 'filelib:open', 'filelib:reveal', 'filelib:add-pins', 'unisearch:query', 'unisearch:cancel']) {
    assert.ok(handlers.has(name), name);
  }
});

test('filelib:list 只 stat 当页条目，不在的标 exists=false；首次没有索引报 building 并带快照', async t => {
  const { invoke, calls } = setup(t);
  const result = await invoke('filelib:list', { q: '', page: 1, pageSize: 10 });
  assert.deepEqual(result.items.map(i => [i.name, i.exists, i.sizeBytes]), [['在.md', true, 5], ['不在.md', false, null]]);
  assert.equal(result.index.state, 'building');
  assert.equal(typeof calls[0].snapshot, 'function', '传的是取快照的函数，子进程按需组装');
});

test('打开：文件在就打开并记次数；不在就给人话不调系统；所在文件夹退回到原目录', async t => {
  const { invoke, present, missing, opened, dir } = setup(t);
  assert.deepEqual(await invoke('filelib:open', { path: present }), { ok: true, exists: true, openCount: 3 });
  const gone = await invoke('filelib:open', { path: missing });
  assert.equal(gone.ok, false);
  assert.match(gone.error, /不在原位置/);
  assert.equal((await invoke('filelib:reveal', { path: present })).ok, true);
  const fallback = await invoke('filelib:reveal', { path: missing });
  assert.equal(fallback.openedFolder, dir);
  assert.deepEqual(opened, [['open', present], ['show', present], ['open', dir]]);
  assert.match((await invoke('filelib:open', { path: '相对.md' })).error, /完整路径/);
});

test('建索引进度：打开过文件库后才推，内容不变不重复推', async t => {
  const { invoke, emit, sent } = setup(t);
  emit({ ready: false, refreshing: true, filelib: { state: 'building', done: 1, total: 10, searchable: 3 } });
  await sleep(350);
  assert.equal(sent.length, 0, '还没打开过文件库');
  await invoke('filelib:list', {});
  await sleep(350);
  sent.length = 0;
  emit({ ready: true, filelib: { state: 'building', done: 5, total: 10, searchable: 30 } });
  emit({ ready: true, filelib: { state: 'building', done: 5, total: 10, searchable: 30 } });
  await sleep(350);
  assert.deepEqual(sent, [['filelib:index-state', { state: 'building', done: 5, total: 10, searchable: 30 }]]);
});

test('IndexState 映射：等闲置、出错、建好', () => {
  assert.equal(indexStateFrom({ ready: false }, true).state, 'waiting-idle');
  assert.equal(indexStateFrom({ ready: false, phase: 'child_error', lastError: '子进程退出' }).state, 'error');
  assert.equal(indexStateFrom({ ready: true, filelib: { state: 'ready', searchable: 9 } }).searchable, 9);
  // 旧库升级待补抽：会话就绪但文件库 idle，不报 ready
  assert.equal(indexStateFrom({ ready: true, filelib: { state: 'idle', searchable: 0 } }).state, 'building');
  assert.equal(indexStateFrom({ ready: true, refreshing: true, filelib: { state: 'idle' } }, true).state, 'building');
});

// ---- P1-1 安全（2026-12-12 审查修复）：脚本 / 可执行文件、网络共享和设备路径都不交给系统打开 ----
test('打开脚本和可执行文件：一律不调 shell.openPath；文本脚本改成在 Hub 里预览，其余提示去所在文件夹', async t => {
  const { invoke, opened, dir } = setup(t);
  const cases = { 'a.bat': true, 'b.CMD': false, 'c.ps1': true, 'd.js': true, 'e.mjs': true, 'f.vbs': false, 'g.exe': false, 'h.lnk': false, 'i.hta': false, 'j.reg': false, 'k.msi': false, 'l.py': true, 'm.url': false, 'n.wsf': false, 'o.sh': true, 'p.bash': false, 'q.zsh': false };
  for (const [name, preview] of Object.entries(cases)) {
    const p = path.join(dir, name);
    fs.writeFileSync(p, 'echo hi');
    const r = await invoke('filelib:open', { path: p });
    assert.equal(r.ok, false, name);
    assert.equal(r.blocked, true, name);
    assert.equal(r.preview, preview, name);
    assert.match(r.error, preview ? /Hub 里预览/ : /所在文件夹/, name);
  }
  assert.deepEqual(opened, [], 'shell.openPath / showItemInFolder 一次都没被调用');
  // 普通文档照常打开
  const doc = path.join(dir, '方案.docx');
  fs.writeFileSync(doc, 'x');
  assert.equal((await invoke('filelib:open', { path: doc })).ok, true);
  assert.deepEqual(opened, [['open', doc]]);
});

test('网络共享（UNC）和设备路径：open / reveal / history / pin 都拒绝，且不碰 shell', async t => {
  const { invoke, opened, calls } = setup(t);
  const bad = [String.raw`\\evil-host\share\a.md`, '//evil-host/share/a.md', String.raw`\\?\C:\Windows\notepad.exe`, String.raw`\\.\PhysicalDrive0`, String.raw`\\evil-host\share\run.bat`];
  for (const p of bad) {
    for (const name of ['filelib:open', 'filelib:reveal', 'filelib:history', 'filelib:pin']) {
      const r = await invoke(name, { path: p });
      assert.equal(r.ok, false, `${name} ${p}`);
      assert.match(r.error, /网络共享|完整路径/, `${name} ${p}`);
    }
  }
  assert.deepEqual(opened, [], 'shell 一次都没被调用');
  assert.equal(calls.length, 0, '也没有转给子进程');
});

test('打开前确认是文件：文件夹不交给 shell；所在文件夹回退时只打开真实目录', async t => {
  const { invoke, opened, present } = setup(t);
  const dir = path.dirname(present);
  const r = await invoke('filelib:open', { path: dir });
  assert.equal(r.ok, false);
  assert.match(r.error, /文件夹/);
  // 「文件」的上一级其实是个文件（路径被伪造）：不把它当文件夹交给 openPath
  const fake = path.join(present, '子.md');
  const rv = await invoke('filelib:reveal', { path: fake });
  assert.equal(rv.ok, false);
  assert.deepEqual(opened, []);
});

test('add-pins 只收本机真实文件：目录、UNC、不存在、相对路径都跳过', async t => {
  const { invoke, calls, present, missing, dir } = setup(t);
  const r = await invoke('filelib:add-pins', { paths: [present, dir, missing, String.raw`\\evil-host\share\a.md`, '相对.md', present] });
  assert.equal(r.ok, true);
  assert.equal(r.skipped, 5);
  assert.deepEqual(calls.at(-1), { op: 'add-pins', request: { paths: [present] }, snapshot: null });
  const none = await invoke('filelib:add-pins', { paths: [dir, String.raw`\\evil-host\share\a.md`] });
  assert.equal(none.ok, false);
  assert.equal(calls.filter(c => c.op === 'add-pins').length, 1);
});

test('P2-5：列表里的网络共享路径不 stat（不触发 SMB 外连）', async t => {
  const unc = String.raw`\\evil-host\share\a.md`;
  const { invoke } = setup(t, { filelib: async op => (op === 'list' ? { ok: true, total: 1, items: [{ path: unc, name: 'a.md' }], facets: null, index: { state: 'ready' } } : { ok: true }) });
  const realStat = fs.promises.stat;
  const statted = [];
  fs.promises.stat = async p => { statted.push(p); return realStat(p); };
  try {
    const r = await invoke('filelib:list', {});
    assert.deepEqual(r.items.map(i => [i.exists, i.sizeBytes]), [[true, null]]);
    assert.deepEqual(statted, []);
  } finally { fs.promises.stat = realStat; }
});

test('末尾带点或空格的脚本路径（Windows 会当成原文件打开）同样拦下', { skip: process.platform !== 'win32' }, async t => {
  const { invoke, opened, dir } = setup(t);
  fs.writeFileSync(path.join(dir, 'run.bat'), 'echo hi');
  for (const tail of ['.', '. ', '..']) {
    const r = await invoke('filelib:open', { path: path.join(dir, 'run.bat') + tail });
    assert.equal(r.ok, false, JSON.stringify(tail));
    assert.equal(r.blocked === true || /不在原位置/.test(r.error || ''), true, JSON.stringify(tail));
  }
  assert.deepEqual(opened, [], 'shell 一次都没被调用');
});
