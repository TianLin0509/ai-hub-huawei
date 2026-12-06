'use strict';
// 界面进程所有 ipcRenderer.invoke 失败时去掉 Electron 的英文前缀（2026-12-06 压测：几十处「…失败：」后面原样带着
// 「Error invoking remote method 'xxx': Error:」，同事看了以为程序崩了）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { installIpcErrorCleaner } = require('../renderer/ipc-error-text');

test('invoke 失败：只去前缀，错误对象和堆栈不变；成功照常返回；只装一次', async () => {
  const thrown = new Error("Error invoking remote method 'create-session': Error: 未找到 Codex CLI。");
  const ipc = { calls: 0, invoke(channel) { this.calls++; return channel === 'ok' ? Promise.resolve(42) : Promise.reject(thrown); } };
  assert.equal(installIpcErrorCleaner(ipc), true);
  assert.equal(installIpcErrorCleaner(ipc), false, '重复装不叠加');
  assert.equal(await ipc.invoke('ok'), 42);
  await assert.rejects(ipc.invoke('create-session'), error => error === thrown && error.message === '未找到 Codex CLI。' && !!error.stack);
  assert.equal(ipc.calls, 2, 'this 仍指向原对象');
});

test('没有前缀的错误原样抛出；没有 invoke 时不装', async () => {
  const plain = new Error('No handler registered for x');
  const ipc = { invoke: () => Promise.reject(plain) };
  installIpcErrorCleaner(ipc);
  await assert.rejects(ipc.invoke('x'), error => error === plain && error.message === 'No handler registered for x');
  assert.equal(installIpcErrorCleaner({}), false);
  assert.equal(installIpcErrorCleaner(null), false);
});

test('主窗口在其余脚本之前装好', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const boot = html.indexOf('<script src="ipc-error-boot.js"></script>');
  assert.ok(boot > 0 && boot < html.indexOf('<script src="i18n-boot.js"></script>'));
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'renderer', 'ipc-error-boot.js'), 'utf8'), /installIpcErrorCleaner\(require\('electron'\)\.ipcRenderer\)/);
});
