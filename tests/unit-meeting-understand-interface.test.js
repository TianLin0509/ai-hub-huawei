'use strict';
// 会议理解接口化（2026-12-05）：本轮没截图（文字档）→ 公司模型接口一次整理纪要，不预热、不启动 CodeAgent 会话；
// 本轮带截图 → 照旧走会议会话（第一轮顺带读技能）；接口可降级的失败 → 本轮改走会话并在状态行写「已改用…原因…」；
// 登录失效 → 直停、不自动重试。运行时用假实现注入，不打网络。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { MeetingCompanion } = require('../core/company-assistant/meeting');

function harness(t, { iface } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meet-und-iface-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let now = 100000;
  const sessions = new Map(), finals = new Map(), prompts = [], calls = [];
  const featureRuntime = {
    resolveRuntime: feature => ({ feature, mode: 'interface', source: 'company', model: 'GLM-5.2-WX', chain: ['card', 'pty'] }),
    runInterface: async o => { calls.push(o); return typeof iface === 'function' ? iface(o, calls.length) : iface; },
  };
  const deps = { dataDir: root, now: () => now, meetingModels: () => [{ id: 'GLM-5.2-WX' }], featureRuntime,
    getSession: id => sessions.get(id), createSession: async (_, opts) => { sessions.set(opts.id, opts); }, closeSession: async id => { sessions.delete(id); },
    getMeetingAskAside: () => ({ askMeeting: () => ({ id: randomUUID() }), meetingResult: () => null }),
    sendPrompt: async (id, prompt, token) => { prompts.push({ id, prompt, token }); return { ok: true }; }, meetingAsr: { status: () => ({ ready: false }), close() {} } };
  const m = new MeetingCompanion({ dir: root, workspace: root, changed() {}, sessionBusy: () => false, lastFinal: id => finals.get(id) }, deps);
  m.tools = { start: async () => {}, bind() {}, close() {} };
  const meeting = m.create({ speed: 'normal' }); clearInterval(m.timer); m.timer = 1;
  t.after(() => { try { m.close?.(); } catch { /* ignore */ } });
  const say = (text, extra = {}) => { const s = m.load(meeting.id); s.autoUnderstand = false; s.requested = true; m.event(s, 'transcript', { at: 1000, end: 2000, track: 'mic', text, ...extra }); m.save(s); };
  return { m, meeting, sessions, prompts, calls, finals, say, advance: ms => { now += ms; } };
}

test('开会：走接口时不预热会议会话（不起 CodeAgent）', async t => {
  const h = harness(t, { iface: { ok: true, text: '本轮无更新' } });
  await h.m.tick();
  const s = h.m.load(h.meeting.id);
  assert.equal(s.primeRequested, false); assert.equal(s.agent.state, 'ready'); assert.equal(s.agent.via, 'interface');
  assert.equal(h.sessions.size, 0); assert.equal(h.prompts.length, 0); assert.equal(h.calls.length, 0, '没有原话时也不调接口');
});

test('文字档：一次接口请求整理纪要并合并，不起会话；请求带纪要规则与本轮原话、无工具说明', async t => {
  const h = harness(t, { iface: { ok: true, text: '- [D1] 步长定为 0.4 [事件 1]\n本轮小结：定了步长。', model: 'GLM-5.2-WX' } });
  await h.m.tick();
  h.say('那我们步长就定 0.4 吧');
  await h.m.tick();
  const s = h.m.load(h.meeting.id);
  assert.match(s.summary, /\[D1\] 步长定为 0\.4/); assert.equal(s.cursor, 1); assert.equal(s.job, null);
  assert.equal(s.understandingVia.mode, 'interface');
  assert.equal(h.sessions.size, 0); assert.equal(h.prompts.length, 0);
  const call = h.calls[0];
  assert.equal(call.feature, 'meetingUnderstand');
  assert.match(call.system, /D 决定/); assert.doesNotMatch(call.system, /meeting_read/, '不提已不可用的回查工具');
  assert.match(call.messages[0].content, /步长就定 0\.4/); assert.match(call.messages[0].content, /本轮无更新/);
});

test('有图档：本轮带截图 → 走会议会话，第一轮顺带读技能', async t => {
  const h = harness(t, { iface: { ok: true, text: '本轮无更新' } });
  await h.m.tick();
  h.say('看这页图');
  const s = h.m.load(h.meeting.id); h.m.event(s, 'slide', { at: 1500, end: 1500 }); h.m.save(s);
  await h.m.tick();
  assert.equal(h.calls.length, 0, '有截图不走接口');
  assert.equal(h.sessions.size, 1);
  const round = h.prompts.find(p => /input-/.test(p.prompt));
  assert.ok(round && round.prompt.includes('SKILL.md'), '会话第一轮读技能');
});

test('接口失败（可降级）：本轮改走会话，状态行写「已改用…原因…」，10 分钟内不再试接口', async t => {
  const h = harness(t, { iface: { ok: false, failure: { kind: 'proxy', fallback: true, message: '本机模型代理暂时连不上' } } });
  await h.m.tick();
  h.say('先固定信道参数');
  await h.m.tick(); // 接口失败，标记改走会话
  await h.m.tick(); // 会话路径派发
  const s = h.m.load(h.meeting.id);
  assert.equal(h.calls.length, 1); assert.equal(h.sessions.size, 1);
  assert.ok(h.prompts.some(p => /input-/.test(p.prompt)), '这段内容交给会话整理');
  assert.match(h.m.understandingStage(s).text, /已改用会议会话整理，原因：本机模型代理暂时连不上/);
  assert.ok(s.ifaceSkipUntil > 100000);
});

test('登录失效：直停、不自动重试，状态行给原因', async t => {
  const h = harness(t, { iface: { ok: false, failure: { kind: 'auth', fallback: false, message: 'CodeAgent 登录已失效，请重新登录 CodeAgent 后再试' } } });
  await h.m.tick();
  h.say('先固定信道参数');
  await h.m.tick();
  const s = h.m.load(h.meeting.id);
  assert.equal(s.job.state, 'error'); assert.equal(s.job.noAutoRetry, true);
  assert.match(s.error, /会议理解停了：CodeAgent 登录已失效/);
  assert.equal(h.sessions.size, 0, '不降级起会话');
});

test('深入档附上全部原话，超过 2 万字只留最近部分；格式不对按失败降级', async t => {
  let n = 0;
  const h = harness(t, { iface: () => (++n === 1 ? { ok: true, text: '随便聊聊，没有条目' } : { ok: true, text: '本轮无更新' }) });
  await h.m.tick();
  const s = h.m.load(h.meeting.id); s.speed = 'deep'; h.m.save(s);
  h.say('长'.repeat(25000));
  await h.m.tick();
  const content = h.calls[0].messages[0].content;
  assert.match(content, /到目前为止的全部原话/); assert.match(content, /更早的原话略/);
  assert.match(h.m.understandingStage(h.m.load(h.meeting.id)).text, /模型没按纪要格式回答/);
});
