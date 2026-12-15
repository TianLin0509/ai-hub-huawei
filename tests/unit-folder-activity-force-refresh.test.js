'use strict';
// Issue #2255（子点 3）：手动刷新（force）时如果还有普通查询在途，那些文件夹被跳过，后续按缓存返回，最多显示约 2 分钟前的旧值。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createFolderActivityTracker } = require('../renderer/file-manager-activity');

function tracker() {
  const calls = [];
  const ipcRenderer = { invoke: async (_channel, payload) => {
    calls.push({ dirs: payload.directories.slice(), force: payload.force });
    await new Promise(resolve => setImmediate(resolve));
    return { ok: true, results: payload.directories.map(directory => ({ ok: true, directory, latestMs: 1 })) };
  } };
  return { calls, t: createFolderActivityTracker({ ipcRenderer, getRoot: () => 'D:\root', batchSize: 1 }) };
}

test('#2255 普通查询在途时点了手动刷新：在途的文件夹查完后补发一次强制刷新', async () => {
  const { calls, t } = tracker();
  const first = t.request(['D:\root\a', 'D:\root\b']);
  await t.request(['D:\root\b'], { force: true }); // b 还在途：以前直接跳过
  await first;
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  assert.ok(calls.some(c => c.force === true && c.dirs.length === 1 && c.dirs[0] === 'D:\root\b'), JSON.stringify(calls));
});

test('#2255 没有在途查询时手动刷新照常只发一次', async () => {
  const { calls, t } = tracker();
  await t.request(['D:\root\a']);
  await t.request(['D:\root\a'], { force: true });
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.filter(c => c.force === true).length, 1);
});
