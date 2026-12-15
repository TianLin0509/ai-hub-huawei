'use strict';
// #2603：Token 页 CodeAgent「重新获取」后，新建会话、会话内切模型、群聊读的公司模型清单（本机反代的模型目录）要跟上；
// 反代刷新成功后要广播 company-api:changed，已打开的页面自己重读。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function fakeIpcRenderer(handlers = {}) {
  const calls = [];
  return { calls, invoke: async (name, ...args) => { calls.push(name); const h = handlers[name]; if (!h) throw new Error('No handler registered for ' + name); return h(...args); } };
}

test('主进程：刷新公司模型目录成功后广播 company-api:changed（旧代码只让后端缓存失效、不广播）', async t => {
  assert.equal(require('../core/company-api-config').isCompany(), true, '公司版才注册这组 IPC');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubh-2603-'));
  const prev = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dir;
  t.after(() => { if (prev == null) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prev; fs.rmSync(dir, { recursive: true, force: true }); });
  const handlers = new Map(), sent = [];
  let result = { ok: true, changed: true, modelCatalog: { models: ['model-new'] } };
  require('../main/ipc/config-handlers').registerConfigIpc({ handle: (name, fn) => handlers.set(name, fn), on() {} }, {
    companyProxyService: { refreshModels: async () => result, status: () => ({ state: 'running' }) },
    clearSessionManagerConfigCache() {}, sendToRenderer: (ch, p) => sent.push([ch, p]),
  });
  const r = await handlers.get('company-proxy:refresh-models')({});
  assert.equal(r.ok, true);
  assert.equal(sent.filter(([ch]) => ch === 'company-api:changed').length, 1, '刷新成功要广播一次 company-api:changed');
  sent.length = 0; result = { ok: false, error: '没取到模型目录' };
  const f = await handlers.get('company-proxy:refresh-models')({});
  assert.equal(f.ok, false);
  assert.equal(sent.filter(([ch]) => ch === 'company-api:changed').length, 0, '刷新失败不广播');
});

test('界面：CodeAgent 账号重新获取模型权限后，反代在跑就让它重拉公司模型目录；没在跑、没有入口都不报错', async () => {
  const page = require('../renderer/codeagent-accounts-page');
  assert.equal(typeof page.refreshCompanyModels, 'function', '重新获取后要有刷新公司模型清单的一步');
  const running = fakeIpcRenderer({ 'company-proxy:status': () => ({ ok: true, proxy: { state: 'running' } }), 'company-proxy:refresh-models': () => ({ ok: true, changed: true }) });
  assert.equal(await page.refreshCompanyModels(running), true);
  assert.deepEqual(running.calls, ['company-proxy:status', 'company-proxy:refresh-models']);
  // 反代没起：不为这一步拉起它（下次启动本来就会拉一次目录）。
  const stopped = fakeIpcRenderer({ 'company-proxy:status': () => ({ ok: true, proxy: { state: 'stopped' } }), 'company-proxy:refresh-models': () => ({ ok: true }) });
  assert.equal(await page.refreshCompanyModels(stopped), false);
  assert.deepEqual(stopped.calls, ['company-proxy:status']);
  // 个人版没有这组 IPC、共享模型客户端返回 ok:false：都安静地忽略。
  assert.equal(await page.refreshCompanyModels(fakeIpcRenderer({})), false);
  const lan = fakeIpcRenderer({ 'company-proxy:status': () => ({ ok: true, proxy: { state: 'running' } }), 'company-proxy:refresh-models': () => ({ ok: false, error: '共享模型的清单由主机那台电脑管理' }) });
  assert.equal(await page.refreshCompanyModels(lan), false);
  // probe() 循环结束、至少一个号成功后调用它。
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'codeagent-accounts-page.js'), 'utf8');
  const probeBody = src.slice(src.indexOf('async function probe('), src.indexOf('async function act('));
  assert.match(probeBody, /ids\.length > errors\.length\)\s*void refreshCompanyModels\(ipcRenderer\)/);
});
