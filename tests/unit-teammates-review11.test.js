'use strict';
// 团队 tab v2 m18 实测（第十一次复测·权限）：来访会话的权限档与分身配置指纹要走真实会话文件落盘再读回；
// 异常重启后同一来问只答 1 次（原会话已落盘的答复直接沿用）；「已撤销」集合也走真实落盘。
// 全部用真实 core/session-store 写文件、读文件，不 mock 元数据结构。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HUB = fs.mkdtempSync(path.join(os.tmpdir(), 'mate-r11-hub-'));
process.env.CLAUDE_HUB_DATA_DIR = HUB;
const sessionStore = require('../core/session-store');
const lanHttp = require('../core/community-crew/lan-http');
const { createTeammatesService } = require('../core/teammates/service');
const { createVisitorRunner } = require('../main/teammates-visitor');

const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 6000) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await wait(30); } return false; }
const tmp = (t, p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

test('会话文件真实落盘再读回：权限档与指纹都在；全开仍是全开、只读仍是只读；非来访会话不带这两项', () => {
  const cwd = tmp({ after: f => process.on('exit', f) }, 'r11-cwd-');
  for (const [id, access] of [['vis-full-1', 'full'], ['vis-ro-1', 'readonly']]) {
    sessionStore.saveSessionFile(id, { hubId: id, kind: 'codeagent', title: 't', cwd, purpose: 'teammate-visitor', visitorAccess: access, visitorFp: 'fp-' + access, ccSessionId: '11111111-2222-4333-8444-555555555555' });
    const back = sessionStore.loadSessionFile(id, { strict: true });
    assert.equal(back.visitorAccess, access, id + ' 权限档读回一致');
    assert.equal(back.visitorFp, 'fp-' + access, id + ' 指纹读回一致');
    assert.equal(require('../main/teammates-visitor').accessOf(back), access, '执行器从读回的元数据认出权限档');
    assert.equal(require('../main/teammates-visitor').fpOf(back), 'fp-' + access);
  }
  sessionStore.saveSessionFile('plain-1', { hubId: 'plain-1', kind: 'codeagent', title: 't', cwd, visitorAccess: 'full', visitorFp: 'x' });
  const plain = sessionStore.loadSessionFile('plain-1', { strict: true });
  assert.equal(plain.visitorAccess ?? null, null, '非来访会话不落权限档');
});

async function node(t, name, root, extra = {}) {
  let svc = null;
  const server = lanHttp.createCrewHttpServer({ host: '127.0.0.1', port: 0, authLookup: () => null, inviteLookup: () => null,
    mateHandler: () => (req => svc.handle(req)), logger: { warn() {} } });
  await server.start();
  const bridge = { ready: async () => server.status(), listening: () => server.status().listening, meId: () => '', myIp: () => '127.0.0.1', myPort: () => server.status().port, crews: () => [] };
  let seq = 0;
  svc = createTeammatesService({
    dataDir: root, appVersion: '9.9.9', logger: { warn() {} }, isEnabled: () => true,
    turnState: () => ({ active: false, lastFinalId: 'f' + (++seq) }), bridge: () => bridge, profile: () => ({ nick: name }),
    runVisitor: async req => { req.onSession('sess-' + name); return { sessionId: 'sess-' + name, text: '答' }; },
    deliverToSession: async req => { req.beforeWrite?.(); return { ok: true, state: 'sent' }; }, sessionTitle: id => 'T-' + id,
    ...extra,
  });
  svc.start();
  const stop = async () => { svc.stop(); await server.stop(); };
  t.after(stop);
  return { svc, stop };
}

test('异常重启：原会话已把答复落盘、来问仍是「已提交、作答中」——重启后沿用落盘答复，同一来问只写入 1 次、只回送 1 份', async t => {
  const rootA = tmp(t, 'r11-A-'), rootB = tmp(t, 'r11-B-');
  const cwdOf = {};
  let created = 0;
  const writes = [];
  const finals = new Map(); // 原生会话里落盘的最终回复（重启后仍在）
  const transcripts = new Map();
  // 真实 Hub 的做法：建会话时把元数据写进会话文件；执行器复用前从会话文件读回核对。
  const deps = (sleep) => ({
    createSession: async (kind, opts) => {
      const id = 'vis-' + (++created);
      cwdOf[id] = opts.cwd;
      sessionStore.saveSessionFile(id, { hubId: id, kind, title: opts.title, cwd: opts.cwd, purpose: opts.purpose, visitorAccess: opts.visitorAccess, visitorFp: opts.visitorFp });
      return { id };
    },
    sendPrompt: async (sid, text) => {
      writes.push(sid); finals.set(sid, { id: 'final-' + writes.length, text: sid + ' 的回答' });
      transcripts.set(sid, [JSON.stringify({ type: 'user', message: { content: text } }), JSON.stringify({ type: 'assistant', uuid: 'a1', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: sid + ' 的回答' }] } })].join('\n'));
      return { ok: true };
    },
    getSession: () => null, // 重启后没有活着的会话
    getSessionMetadata: id => sessionStore.loadSessionFile(id, { strict: true }),
    resumeSession: async () => null,
    isAgentTurnActive: () => false, lastFinal: sid => finals.get(sid) || null, sleep, pollMs: 5,
    // 落盘的会话记录：写入的提问 + 紧跟其后的最终回复（真实格式，交给真实的 answer-after 解析）
    answerAfter: (sid, needle) => require('../core/teammates/answer-after').answerAfterInText(transcripts.get(sid) || '', needle),
  });
  // 第一次运行：答复写进原生会话后、服务层读到之前「崩溃」（sleep 永不返回）
  const crashRunner = createVisitorRunner(deps(() => new Promise(() => {})));
  const A = await node(t, '甲', rootA);
  const B1 = await node(t, '乙', rootB, { runVisitor: req => crashRunner.run(req) });
  const inv = await A.svc.handlers['invite-create']();
  assert.equal((await B1.svc.handlers.join({ text: inv.line })).ok, true);
  const r = await A.svc.send({ fromSessionId: 's1', to: '乙', text: '同一个问题' });
  assert.ok(await until(() => writes.length === 1));
  assert.ok(await until(() => { const x = B1.svc._state().records.find(y => y.dir === 'in' && y.mid === r.mid); return x && x.promptSent; }));
  await B1.stop(); // 异常退出：状态停在「已提交、作答中」
  const stateB = JSON.parse(fs.readFileSync(path.join(rootB, 'teammates', 'state.json'), 'utf8'));
  assert.equal(stateB.records.find(y => y.dir === 'in' && y.mid === r.mid).state, 'answering');
  // 重启：新服务实例读同一数据目录
  const runner2 = createVisitorRunner(deps(ms => wait(Math.min(ms, 5))));
  const B2 = await node(t, '乙', rootB, { runVisitor: req => runner2.run(req) });
  assert.ok(await until(() => A.svc._state().records.find(x => x.mid === r.mid).state === 'replied'), '发问方收到回复');
  await wait(300);
  assert.deepEqual(writes, ['vis-1'], '同一来问只写入 1 次，没有在新会话重答');
  assert.equal(created, 1, '没有新起会话');
  assert.match(A.svc._state().records.find(x => x.mid === r.mid).replyText, /vis-1 的回答/);
  void B2;
});

test('「已撤销」集合走真实落盘：保存分身后重启，撤销仍在，旧会话不再被复用', async t => {
  const rootB = tmp(t, 'r11-rev-');
  const B1 = await node(t, '乙', rootB, { closeSession: async () => {} });
  const s = B1.svc._state();
  const av = s.avatars[0];
  // 默认分身是全开（2026-12-11 起）：改成只读，指纹随之变化
  s.threads['mate-x:' + av.id] = 'vis-old'; s.threadAccess['mate-x:' + av.id] = 'full';
  B1.svc.handlers['avatar-save']({ id: av.id, name: av.name, kind: 'codeagent', access: 'readonly' });
  await B1.stop();
  const B2 = await node(t, '乙', rootB);
  assert.ok(B2.svc._state().revoked['vis-old'], '重启后撤销记录仍在');
  assert.equal(B2.svc._state().threads['mate-x:' + av.id], undefined, '旧绑定已清');
});

test('别的写盘路径（重启恢复、界面列表）不带权限档与指纹时，沿用会话文件里已有的值，不被空值覆盖', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'r11-keep-'));
  sessionStore.saveSessionFile('vis-keep-1', { hubId: 'vis-keep-1', kind: 'codeagent', title: 't', cwd, purpose: 'teammate-visitor', visitorAccess: 'full', visitorFp: 'fp-k' });
  sessionStore.saveSessionFile('vis-keep-1', { hubId: 'vis-keep-1', kind: 'codeagent', title: 't2', cwd, purpose: 'teammate-visitor' });
  const back = sessionStore.loadSessionFile('vis-keep-1', { strict: true });
  assert.equal(back.title, 't2');
  assert.equal(back.visitorAccess, 'full', '全开恢复后仍是全开');
  assert.equal(back.visitorFp, 'fp-k');
});
