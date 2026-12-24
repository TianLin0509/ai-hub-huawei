'use strict';
// 隔离 Hub 不读这台电脑 WeLink 桌面端的登录文件（2026-12-24）。用假的 APPDATA 扮演真机，不碰真的。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { buildIsolatedHubEnv } = require('./helpers/hub-launcher');
const WA = require('../core/company-assistant/welink-account'), CD = require('../core/company-domain');
const KEY = 'AI_HUB_TEST_WELINK_DESKTOP_DIR';

function desktop(appData, account) {
  const put = (rel, text) => { const f = path.join(appData, 'WeLink_Desktop', rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
  put('appdata/logininfo.txt', `loginAccount=${account}\n`); put(`UserData/${account}/user.db`, 'x');
  put(`appdata/IM/${account}/ReceiveFiles/llm-adapter-1.0.0.tgz`, 'x');
}
function rig(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-wl-desk-')), real = path.join(root, 'machine', 'Roaming'), data = path.join(root, 'run', 'data');
  fs.mkdirSync(data, { recursive: true }); desktop(real, 'x00200002');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, real, data, fake: path.join(root, 'run', 'Roaming') };
}

test('默认就不读：登录账号、历史账号目录、收到的文件都读不到；APPDATA 本身不变', async t => {
  const r = rig(t), { findAdapterPackage } = await import('../core/company-proxy/upstream-profile.mjs');
  const machine = { APPDATA: r.real, USERPROFILE: path.join(r.root, 'machine') };
  assert.equal(WA.clientAccount({ env: machine })?.account, 'x00200002', '生产照旧读得到');
  assert.equal(CD.knownStaffIds(r.data, { env: machine }).current, 'x00200002');
  assert.match(await findAdapterPackage(machine), /llm-adapter/);
  const env = buildIsolatedHubEnv(r.data, {}, machine);
  assert.equal(env.APPDATA, r.real);
  assert.equal(WA.clientAccount({ env }), null);
  assert.deepEqual(CD.knownStaffIds(r.data, { env }), { current: '', fallback: [] });
  assert.equal(await findAdapterPackage(env), '');
});

test('用例在测试根里摆的假登录照样读得到；指到测试根外直接拒绝', t => {
  const r = rig(t); desktop(r.fake, '84000001');
  assert.equal(WA.clientAccount({ env: buildIsolatedHubEnv(r.data, { APPDATA: r.fake }, { APPDATA: r.real }) }).account, '84000001');
  assert.equal(WA.clientAccount({ env: buildIsolatedHubEnv(r.data, { [KEY]: path.join(r.fake, 'WeLink_Desktop') }, { APPDATA: r.real }) }).account, '84000001');
  assert.equal(WA.clientAccount({ env: buildIsolatedHubEnv(r.data, { APPDATA: r.real }, { APPDATA: r.real }) }), null, 'APPDATA 指回真机也不读');
  assert.throws(() => buildIsolatedHubEnv(r.data, { [KEY]: path.join(r.real, 'WeLink_Desktop') }, {}), /inside the test root/);
});

test('生产里设了这个变量也不认', async t => {
  const r = rig(t), { findAdapterPackage } = await import('../core/company-proxy/upstream-profile.mjs');
  const env = { APPDATA: r.real, CLAUDE_HUB_DATA_DIR: r.data, [KEY]: path.join(r.root, 'none') };
  assert.equal(WA.clientAccount({ env }).account, 'x00200002');
  assert.match(await findAdapterPackage(env), /llm-adapter/);
});
