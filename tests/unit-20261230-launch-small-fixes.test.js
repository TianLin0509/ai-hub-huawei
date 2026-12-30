'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { mountWorkspaceController } = require('./helpers/workspace-controller-headless');
const delay = ms => new Promise(r => setTimeout(r, ms));

test('读取还在途时收到「已就绪」推送：旧的读取结果不再盖回去', async t => {
  let answer; const models = [{ id: 'GLM-5.2-WX', label: 'GLM-5.2-WX' }];
  const env = mountWorkspaceController({ ipcHandlers: { 'company-api:get': () => new Promise(r => { answer = r; }) } });
  t.after(env.cleanup);
  env.wc.openNewSessionModal({ kind: 'claude' }); await delay(20);
  env.ipcRenderer.emit('company-proxy:status', {}, { running: true, state: 'running', port: 1 });
  answer({ ok: true, proxy: { state: 'not-ready', code: 'ZONE_UNKNOWN' }, providers: { claude: { backend: 'proxy', companyDefault: true, companyModels: models, models } } });
  await delay(30);
  assert.equal(env.wc.launchSnapshot().modelState, 'ready');
});

test('限制只改工作目录时不显示协作示例，和主进程的带队规则一致', () => {
  const { available } = require('../renderer/coding-launch-examples');
  const snap = { kind: 'claude', companyPick: { source: 'company' }, permission: 'default' };
  assert.equal(available(snap), true);
  assert.equal(available({ ...snap, guard: true }), false);
});

test('建群弹窗预读默认模型：失败有处理', () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/meeting-create-modal.js'), 'utf8').replace(/\r\n/g, '\n');
  const at = src.indexOf('void window.WorkspaceController.loadSessionDefaults().then(');
  assert.match(src.slice(at, src.indexOf('\n  }', at) + 40), /\.catch\(/);
});
