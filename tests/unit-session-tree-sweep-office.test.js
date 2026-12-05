'use strict';
// 关闭／休眠补杀（core/session-tree-sweep.js residualTargets）不碰 Office／WPS 及其后代（2026-12-05）。
// AI 用 Start-Process／os.startfile 打开文稿时 POWERPNT 是 AI 的子进程、在会话进程树里；PowerPoint 单实例，用户的稿也开在里面。
const test = require('node:test');
const assert = require('node:assert/strict');
const { residualTargets } = require('../core/session-tree-sweep');

const T = 1_000_000;
test('补杀残余：Office（POWERPNT）和它的后代（splwow64）留下，其余残余照常补杀', () => {
  const before = [{ pid: 10, startedAt: T }, { pid: 11, startedAt: T + 10 }, { pid: 12, startedAt: T + 20 }];
  const after = { processes: [
    { pid: 11, ppid: 10, startedAt: T + 10, name: 'node.exe' },
    { pid: 12, ppid: 10, startedAt: T + 20, name: 'POWERPNT.EXE' },
    { pid: 13, ppid: 12, startedAt: T + 5000, name: 'splwow64.exe' },
    { pid: 14, ppid: 11, startedAt: T + 6000, name: 'python.exe' },
    { pid: 15, ppid: 13, startedAt: T + 7000, name: 'conhost.exe' },
  ] };
  assert.deepEqual(residualTargets(before, after).map(x => x.pid).sort((a, b) => a - b), [11, 14]);
});

test('补杀残余：WPS（wpp.exe）同样留下；名字只是包含 Office 字样的不算', () => {
  const before = [{ pid: 20, startedAt: T }, { pid: 21, startedAt: T }, { pid: 22, startedAt: T }];
  const after = { processes: [
    { pid: 21, ppid: 20, startedAt: T, name: 'wpp.exe' },
    { pid: 22, ppid: 20, startedAt: T, name: 'my-excel-tool.exe' },
  ] };
  assert.deepEqual(residualTargets(before, after).map(x => x.pid), [22]);
});
