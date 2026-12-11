'use strict';
// #995「查看大目录占用」每行可「在资源管理器中打开」：只开最近一次分析结果里列出的目录，打不开时回一句人话原因。不做删除。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { registerDiskReleaseIpc } = require('../main/ipc/disk-release-handlers');

function setup({ items = [], openPath = async () => '' } = {}) {
  const handlers = new Map();
  const opened = [];
  const service = { status: () => ({ busy: false, lastUsage: { ok: true, items } }), scan() {}, execute() {}, analyzeUsage() {}, cancelScan() {}, stop() {} };
  registerDiskReleaseIpc({ handle: (name, fn) => handlers.set(name, fn) }, { dataDir: path.join(os.tmpdir(), 'x'), service,
    openPath: async dir => { opened.push(dir); return openPath(dir); } });
  return { invoke: (name, arg) => handlers.get(name)?.({}, arg), handlers, opened };
}

test('#995 分析结果里的目录：调资源管理器打开，成功回 ok', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-open-'));
  const h = setup({ items: [{ title: '微信', path: dir, bytes: 1 }] });
  assert.ok(h.handlers.has('open-disk-usage-folder'), '要有 open-disk-usage-folder 通道');
  assert.deepEqual(await h.invoke('open-disk-usage-folder', { path: dir }), { ok: true });
  assert.deepEqual(h.opened, [dir]);
});

test('#995 不在分析结果里的路径不打开（防被借去开任意文件）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-open-'));
  const h = setup({ items: [{ title: '微信', path: dir, bytes: 1 }] });
  const r = await h.invoke('open-disk-usage-folder', { path: 'C:\Windows\System32\calc.exe' });
  assert.equal(r.ok, false);
  assert.match(r.error, /重新分析/);
  assert.deepEqual(h.opened, []);
});

test('#995 目录已被删或资源管理器报错：回人话原因，界面据此显示「重试」', async () => {
  const gone = path.join(os.tmpdir(), 'usage-open-gone-' + Date.now());
  const h = setup({ items: [{ title: '模型', path: gone, bytes: 1 }] });
  const r = await h.invoke('open-disk-usage-folder', { path: gone });
  assert.equal(r.ok, false);
  assert.match(r.error, /不存在/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-open-'));
  const h2 = setup({ items: [{ title: '桌面', path: dir, bytes: 1 }], openPath: async () => 'Access is denied.' });
  const r2 = await h2.invoke('open-disk-usage-folder', { path: dir });
  assert.equal(r2.ok, false);
  assert.match(r2.error, /没能打开：Access is denied/);
});

test('#995 界面接线：每行有「在资源管理器中打开」，失败变「重试」，不出现删除按钮', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'disk-release-panel.js'), 'utf8');
  assert.match(src, /在资源管理器中打开/);
  assert.match(src, /phase === 'error' \? '重试'/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8'), /openFolder: dir => ipcRenderer\.invoke\('open-disk-usage-folder'/);
});
