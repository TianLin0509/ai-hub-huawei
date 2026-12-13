'use strict';
// 会议理解接口（2026-12-05 接口化；2026-12-12 起不作首选）：有 CodeAgent 时理解默认走会议卡片会话，不调接口；
// 用户手动指定「接口」时才走接口：一次整理纪要，不预热、不启动会话，带截图也走接口（提示里写明看不到图），失败不自动改用会话，只提示；
// 登录失效 → 直停、不自动重试。运行时用假实现注入，不打网络。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { MeetingCompanion } = require('../core/company-assistant/meeting');

function harness(t, { iface, manual = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meet-und-iface-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let now = 100000;
  const sessions = new Map(), finals = new Map(), prompts = [], calls = [];
  const featureRuntime = {
    resolveRuntime: feature => ({ feature, mode: 'interface', source: 'company', model: 'GLM-5.2-WX', chain: ['card', 'pty'], manual }),
    runInterface: async o => { calls.push(o); return typeof iface === 'function' ? iface(o, calls.length) : iface; },
  };
  const deps = { dataDir: root, now: () => now, meetingModels: () => [{ id: 'GLM-5.2-WX' }], featureRuntime,
    getSession: id => sessions.get(id), createSession: async (_, opts) => { sessions.set(opts.id, opts); }, closeSession: async id => { sessions.delete(id); },
    getMeetingAskAside: () => ({ askMeeting: () => ({ id: randomUUID() }), meetingResult: () => null }),
    sendPrompt: async (id, prompt, token) => { prompts.push({ id, prompt, token }); return { ok: true }; }, meetingAsr: { status: () => ({ ready: false }), close() {} } };
  const m = new MeetingCompanion({ dir: root, workspace: root, changed() {}, sessionBusy: () => false, lastFinal: id => finals.get(id) }, deps);
  const meeting = m.create({ speed: 'normal' }); clearInterval(m.timer); m.timer = 1;
  t.after(() => { try { m.close?.(); } catch { /* ignore */ } });
  const say = (text, extra = {}) => { const s = m.load(meeting.id); s.autoUnderstand = false; s.requested = true; m.event(s, 'transcript', { at: 1000, end: 2000, track: 'mic', text, ...extra }); m.save(s); };
  return { m, meeting, sessions, prompts, calls, finals, say, advance: ms => { now += ms; } };
}

test('没手动指定：有 CodeAgent 时理解走会议会话，不调接口', async t => {
  const h = harness(t, { iface: { ok: true, text: '本轮无更新' }, manual: false });
  await h.m.tick();
  h.say('先固定信道参数');
  await h.m.tick();
  assert.equal(h.calls.length, 0, '接口不作首选');
  assert.equal(h.sessions.size, 1, '起了会议会话');
  assert.ok(h.prompts.some(p => /SKILL\.md/.test(p.prompt)), '会话预热读技能');
});

test('手动指定接口：开会不预热会议会话（不起 CodeAgent）', async t => {
  const h = harness(t, { iface: { ok: true, text: '本轮无更新' } });
  await h.m.tick();
  const s = h.m.load(h.meeting.id);
  assert.equal(s.primeRequested, false); assert.equal(s.agent.state, 'ready'); assert.equal(s.agent.via, 'interface');
  assert.equal(h.sessions.size, 0); assert.equal(h.prompts.length, 0); assert.equal(h.calls.length, 0, '没有原话时也不调接口');
});

test('手动指定接口：一次接口请求整理纪要并合并，不起会话；请求带纪要规则与本轮原话、无工具说明', async t => {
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

test('手动指定接口、本轮带截图：照走接口，提示里写明这次看不到图片', async t => {
  const h = harness(t, { iface: { ok: true, text: '本轮无更新' } });
  await h.m.tick();
  h.say('看这页图');
  const s = h.m.load(h.meeting.id); h.m.event(s, 'slide', { at: 1500, end: 1500, file: 'page-1.jpg' }); h.m.save(s);
  await h.m.tick();
  assert.equal(h.calls.length, 1); assert.equal(h.sessions.size, 0);
  assert.match(h.calls[0].messages[0].content, /这次看不到图片/);
});

test('手动指定接口、接口失败（可降级的那类）：不自动改用会话，直停并说明是手动指定', async t => {
  const h = harness(t, { iface: { ok: false, failure: { kind: 'proxy', fallback: true, message: '本机模型代理暂时连不上' } } });
  await h.m.tick();
  h.say('先固定信道参数');
  await h.m.tick();
  await h.m.tick();
  const s = h.m.load(h.meeting.id);
  assert.equal(h.calls.length, 1); assert.equal(h.sessions.size, 0, '不改用会话');
  assert.equal(s.job.state, 'error'); assert.match(s.error, /本机模型代理暂时连不上.*你在设置里指定了「接口」/);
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
