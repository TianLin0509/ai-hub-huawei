'use strict';
// 2026-12-17 负责人定（#2332/#2333）：HUB-H 本体「下载完整安装包」手动入口与普通下载同口径——跨过的已发布版本各 +1；
// PPT Doctor 等组件下载点照旧不按跨版记（组件由 openx-component-backfill 各记 1）。
// 旧代码：本体入口走内源（download-source:open app-installer）时只 recorder.record 这一版（记 1），本测试第 1 条失败。
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const opened = [];
const realLoad = Module._load;
Module._load = function (req, ...rest) {
  if (req === 'electron') return { shell: { openExternal: async url => { opened.push(url); } }, app: { getVersion: () => '5.6.351' }, net: { fetch: async () => { throw new Error('no net'); } } };
  return realLoad.call(this, req, ...rest);
};
test.after(() => { Module._load = realLoad; });

const points = require('../core/app-update/download-points');
const openx = require('../core/app-update/openx-source');
const { registerDownloadSourceIpc } = require('../main/download-source-ipc');

function setup({ withSpan = true } = {}) {
  points._reset?.();
  points.register('app-installer', async () => ({ items: [{ file: 'AIHubHuawei-Setup-5.6.352.exe', version: '5.6.352' }] }));
  points.register('ppt-doctor', async () => ({ items: [{ file: 'PPT-Doctor-2.1.18.zip', version: '2.1.18' }] }));
  openx.clearDown = () => {};
  openx.find = async ({ file, version }) => ({ url: 'https://example.invalid/' + file, releaseId: 1, releaseVersion: 'v' + version, packageId: 2, packageTag: '', projectName: 'p' });
  const single = [], span = [];
  const recorder = { isEnabled: () => true, record: async t => { single.push(t); return { status: 'recorded' }; } };
  const api = registerDownloadSourceIpc({ handle() {} }, { openxRecorder: recorder,
    recordAppInstaller: withSpan ? meta => { span.push(meta); return Promise.resolve({ status: 'recorded', count: 3 }); } : null });
  return { api, single, span };
}

test('本体「下载完整安装包」走内源时按跨版记（交给本体记账），不再只记这一版', async () => {
  const { api, single, span } = setup();
  const r = await api.openInternal('app-installer');
  assert.equal(r.ok, true);
  assert.equal(span.length, 1, '应交给本体跨版记账一次');
  assert.equal(span[0].version, '5.6.352');
  assert.equal(span[0].kind, 'manual-installer');
  assert.equal(single.length, 0, '不应再单独只记这一版（否则目标版会多记 1）');
});

test('PPT Doctor 等组件下载点：打开时不走本体跨版记账，也不在这里另记', async () => {
  const { api, single, span } = setup();
  const r = await api.openInternal('ppt-doctor');
  assert.equal(r.ok, true);
  assert.equal(span.length, 0);
  assert.equal(single.length, 0);
});

test('没接上本体记账时（旧装配）退回只记这一版，不丢计数', async () => {
  const { api, single, span } = setup({ withSpan: false });
  await api.openInternal('app-installer');
  assert.equal(span.length, 0);
  assert.equal(single.length, 1);
});
