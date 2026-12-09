'use strict';

// 重启走「关掉再新建」（session-handlers createFresh）时，会话点名的 API 源等线路字段要原样带回，
// 取舍对照休眠恢复（resume-session-handlers）；默认源会话不多带任何线路字段。
const test = require('node:test');
const assert = require('node:assert/strict');
const { carryFields } = require('../core/api-source-route');

function fakeManager(session) {
  const created = [];
  const sessions = new Map([[session.id, session]]);
  const manager = {
    sessions,
    getSession: id => sessions.get(id) || null,
    closeSession: id => { sessions.delete(id); },
    createSession: (kind, opts) => { created.push({ kind, opts }); const fresh = { ...opts, kind }; sessions.set(opts.id, fresh); return fresh; },
    on() {}, emit() {},
  };
  return { manager, created };
}

// 线路字段透传的用例只看带了什么：启动前的配置核对换成放行（源被删除的情况由最后一条用例用真实核对覆盖）。
function restart(session, options = { relaunch: true }) {
  const config = require('../core/company-api-config');
  const real = config.assertLaunchConfigured;
  config.assertLaunchConfigured = () => {};
  const { manager, created } = fakeManager(session);
  const api = require('../main/ipc/session-handlers').registerSessionIpc({ handle() {}, on() {} }, {
    sessionManager: manager, sendToRenderer() {},
  });
  return Promise.resolve(api.restartSession(session.id, null, options)).then(result => ({ result, created }))
    .finally(() => { config.assertLaunchConfigured = real; });
}

// DSH 结构化会话、宿主没报「可加载会话」能力：没有原生历史可恢复，重启走关掉再新建。
const dsh = extra => ({ id: 'dsh-1', kind: 'deepseek-acp', runtimeBackend: 'acp', acpCapabilities: {}, cwd: 'D:/w', title: 'DSH', ...extra });

test('点名非默认 API 源的会话：关掉再新建后仍是同一个源', async () => {
  const { result, created } = await restart(dsh({ companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: 'src_b', companyProxyAccount: 'acct-2' }));
  assert.equal(created.length, 1, '走了关掉再新建');
  assert.equal(result.id, 'dsh-1');
  const { opts } = created[0];
  assert.equal(opts.companyRoute, 'proxy');
  assert.equal(opts.companyUpstream, 'gateway');
  assert.equal(opts.companyGatewayId, 'src_b');
  assert.equal(opts.companyProxyAccount, 'acct-2');
  assert.deepEqual(require('../core/api-source-route').sessionSource(created[0].kind, opts, true), { gatewayId: 'src_b' }, '新会话按该源启动');
});

test('默认源会话：关掉再新建不多带线路字段，仍按全局接入方式', async () => {
  const { created } = await restart(dsh({}));
  assert.equal(created.length, 1);
  for (const key of ['companyRoute', 'companyUpstream', 'companyGatewayId', 'companyProxyAccount', 'cliApiProfileId', 'deepseekRoute', 'autonomous']) {
    assert.equal(key in created[0].opts, false, key);
  }
});

test('没有源 id 的老网关会话按默认源固定在网关上；本机配置线路、命名 API 账号、自动档也带回', async () => {
  const legacy = (await restart(dsh({ companyRoute: 'proxy', companyUpstream: 'gateway' }))).created[0].opts;
  assert.equal(legacy.companyGatewayId, 'default');
  const local = (await restart({ id: 'ps-1', kind: 'powershell', cwd: 'D:/w', companyRoute: 'local', cliApiProfileId: 'p1', cliApiProfileLabel: 'P1', cliApiRevision: 'a'.repeat(64), autonomous: true })).created[0].opts;
  assert.equal(local.companyRoute, 'local');
  assert.equal(local.cliApiProfileId, 'p1');
  assert.equal(local.cliApiRevision, 'a'.repeat(64));
  assert.equal(local.autonomous, true);
});

test('carryFields 的取舍：非 Claude/Codex/DSH 不带网关字段、非法源 id 退回默认源（休眠恢复不校验源 id 格式，这里更严）', () => {
  assert.deepEqual(carryFields({ kind: 'powershell', companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: 'x' }), {});
  assert.equal(carryFields({ kind: 'claude-resume', companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: 'Bad Id!' }).companyGatewayId, 'default');
  assert.deepEqual(carryFields(null), {});
  // 2026-12-09 改口径：公司模型（非网关反代）会话也固定线路，不再跟全局漂到网关（反馈雷达 #2，见 unit-company-route-pin）。
  assert.deepEqual(carryFields({ kind: 'codex', companyRoute: 'proxy' }), { companyRoute: 'proxy' }, '公司模型会话固定在公司模型线路');
});

test('点名的源已被删除：不关旧会话、不新建，返回人话原因', async t => {
  const dir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'createfresh-route-'));
  const prev = process.env.CLAUDE_HUB_DATA_DIR; process.env.CLAUDE_HUB_DATA_DIR = dir;
  t.after(() => { if (prev === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prev; });
  const session = dsh({ companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: 'gone_src' });
  const { manager, created } = fakeManager(session);
  let closed = 0; const close = manager.closeSession; manager.closeSession = id => { closed++; close(id); };
  const api = require('../main/ipc/session-handlers').registerSessionIpc({ handle() {}, on() {} }, { sessionManager: manager, sendToRenderer() {} });
  const result = await api.restartSession(session.id, null, { relaunch: true });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'API_SOURCE_KEY_MISSING');
  assert.match(result.message, /原会话保留.*API 源已被删除/);
  assert.equal(closed, 0, '旧会话没关');
  assert.equal(created.length, 0, '没新建');
  assert.ok(manager.getSession('dsh-1'), '旧卡片还在');
});
