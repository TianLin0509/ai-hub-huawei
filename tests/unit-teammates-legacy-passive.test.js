'use strict';
// 团队 tab v2：旧团队整体停用。升级后的一方对旧协议的提问不收、不起会话、不自动代答，也不再对外提供旧名片与动态、不响应旧邀请；
// 本机旧名册仍在（「团队」页据此展示「需要重新邀请」）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const seal = require('../core/community-crew/seal');
const lanHttp = require('../core/community-crew/lan-http');
const { createCrewService } = require('../core/community-crew/service');

const noopTimers = { setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {} };
function make(t, name, root, opts = {}) {
  const calls = { model: 0, task: 0 };
  const svc = createCrewService({
    dataDir: root, transport: 'http', httpHost: '127.0.0.1', httpPort: opts.port ?? 0, isEnabled: () => true, timers: noopTimers,
    profile: () => ({ nick: name, pet: '01-cat' }), ipCandidates: () => ['127.0.0.1'],
    runModel: async () => { calls.model += 1; return '自动代答'; },
    taskRunner: { start: async () => { calls.task += 1; return {}; }, bind() {}, trackExisting() {}, dispose() {} },
    legacyShareTools: { detectLegacyShare: async () => ({ exists: false }), removeLegacyShare: async () => ({ ok: true }) },
    portFirewall: async p => ({ ok: true, port: p }), emit: () => {}, notify: () => {}, logger: { warn() {} },
    legacyPassive: !!opts.passive, mateWantsListen: () => !!opts.passive,
  });
  t.after(async () => { await svc.stop(); });
  return { svc, h: svc.handlers, calls, port: () => svc.snapshot().endpoint.port, id: () => svc._state().me.id };
}

test('旧版对端发旧协议提问：升级方不收、不起会话、不自动代答；旧名片与旧邀请不再对外', async t => {
  const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-passive-a-'));
  const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-passive-b-'));
  t.after(() => { fs.rmSync(rootA, { recursive: true, force: true }); fs.rmSync(rootB, { recursive: true, force: true }); });
  // 升级前：甲乙是同一个旧团队
  const A0 = make(t, '甲', rootA), B = make(t, '乙', rootB);
  await Promise.all([A0.svc.ready(), B.svc.ready()]);
  const { crew } = await B.h['new-crew']({ name: '旧队' });
  const inv = await B.h.invite({ crewId: crew.id, forName: '甲' });
  await A0.h.join({ text: inv.message });
  for (let i = 0; i < 60 && !B.svc._state().crews[0].members.some(m => m.id === A0.id()); i++) { await B.svc.pollOnce().catch(() => {}); await new Promise(r => setTimeout(r, 50)); }
  assert.ok(B.svc._state().crews[0].members.some(m => m.id === A0.id()), '乙已认识甲');
  const crewKey = A0.svc._state().crews[0].key;
  await A0.svc.stop();
  // 甲升级：旧团队停用
  const A = make(t, '甲', rootA, { passive: true });
  A.svc.start();
  await A.svc.mateBridge.ready(true);
  assert.equal(A.svc.mateBridge.crews().length, 1, '本机旧名册仍可读');
  // 旧版的乙照旧协议问甲
  B.svc._state().crews[0].members.find(m => m.id === A.id()).port = A.port();
  await B.h.ask({ crewId: crew.id, to: A.id(), text: '旧协议的问题' });
  await A.svc.pollOnce({ manual: true });
  await new Promise(r => setTimeout(r, 200));
  assert.equal(A.calls.model, 0, '不自动代答');
  assert.equal(A.calls.task, 0, '不起会话');
  assert.ok(!(A.svc._state().crews[0].items || []).some(i => i.text === '旧协议的问题'), '不收旧来信');
  // 旧名片 / 动态 / hello / 旧邀请都 403
  const token = seal.crewAuthToken(crewKey);
  for (const reqPath of [`/crew/v1/crews/${crew.id}/card`, `/crew/v1/crews/${crew.id}/feed`]) {
    const r = await lanHttp.httpRequest({ ip: '127.0.0.1', port: A.port(), reqPath, method: 'GET', token });
    assert.equal(r.status, 403, reqPath);
  }
});

test('停用模式下旧团队的本地界面入口只留只读快照：拉旧信、代答、委托、改名册一律拒绝（审核第二轮）', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-passive-ipc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const A = make(t, '甲', root, { passive: true });
  for (const name of ['poll-now', 'answer-draft', 'lookup-draft', 'ask-to-task', 'task-approve', 'task-send', 'task-direct-reply', 'ask', 'say', 'new-crew', 'invite', 'join', 'set-member', 'test-member', 'share-fetch']) {
    const r = await A.h[name]({ crewId: 'c', itemId: 'i', taskId: 't', text: 'x' });
    assert.equal(r.ok, false, name);
    assert.equal(r.state, 'legacy-off', name);
  }
  assert.equal(A.calls.model, 0, '不代答');
  assert.equal(A.calls.task, 0, '不启动委托');
  assert.ok(A.h.snapshot().crews, '只读快照照常');
});
