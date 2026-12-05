'use strict';
// 黄区 API 用户验收（2026-12-06）：只有部门 API 网关、没有 CodeAgent 登录的用户，会议里存的引擎是 CodeAgent 时，
// 会议理解不得绕过功能运行时去拉 CodeAgent 会话：旧会议、带截图的轮次、运行时记过降级到卡片，都走接口；接口失败只记失败等重试，不起会话。
// 有 CodeAgent（来源是公司模型）的用户行为不变。运行时用假实现，不打网络。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { MeetingCompanion } = require('../core/company-assistant/meeting');

function harness(t, { source = 'gateway', mode = 'interface', manual = false, reply = { ok: true, text: '- [T1] 讨论信道参数 [事件 1]' } } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meet-api-user-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sessions = new Map(), prompts = [], calls = [], noted = [];
  const featureRuntime = {
    resolveRuntime: feature => ({ feature, mode, source, model: 'qwen3.8-27b', chain: ['card', 'pty'], manual }),
    runInterface: async o => { calls.push(o); return typeof reply === 'function' ? reply(o) : reply; },
    noteDowngrade: (...a) => noted.push(a), noteFallback: n => noted.push(n),
  };
  const deps = { dataDir: root, now: () => 100000, meetingModels: () => [{ id: 'GLM-5.2-WX' }], featureRuntime,
    getSession: id => sessions.get(id), createSession: async (_, o) => { sessions.set(o.id, o); }, closeSession: async id => { sessions.delete(id); },
    getMeetingAskAside: () => ({ askMeeting: () => ({ id: randomUUID() }), meetingResult: () => null }),
    sendPrompt: async (id, p) => { prompts.push(p); return { ok: true }; }, meetingAsr: { status: () => ({ ready: false }), close() {} } };
  const m = new MeetingCompanion({ dir: root, workspace: root, changed() {}, sessionBusy: () => false, lastFinal: () => null }, deps);
  m.tools = { start: async () => {}, bind() {}, close() {} };
  const mt = m.create({ speed: 'normal' }); clearInterval(m.timer); m.timer = 1;
  // 旧会议：会议记录里存着 CodeAgent 自动引擎
  const s = m.load(mt.id); s.autoEngine = { key: 'codeagent|GLM-5.2-WX', harness: 'codeagent', model: 'GLM-5.2-WX', label: 'CodeAgent' }; m.save(s);
  const say = (text, { slide = false } = {}) => { const x = m.load(mt.id); x.autoUnderstand = false; x.requested = true; m.event(x, 'transcript', { at: 1000, end: 2000, track: 'mic', text }); if (slide) m.event(x, 'slide', { at: 1500, end: 1500 }); m.save(x); };
  return { m, mt, sessions, prompts, calls, noted, say, load: () => m.load(mt.id) };
}

test('API 用户：带截图的轮次也走接口（提示看不到图），不起 CodeAgent 会话', async t => {
  const h = harness(t);
  await h.m.tick(); h.say('看这页曲线', { slide: true }); await h.m.tick();
  assert.equal(h.sessions.size, 0, '不起会话'); assert.equal(h.prompts.length, 0);
  assert.equal(h.calls.length, 1); assert.match(h.calls[0].messages[0].content, /看不到图片/);
  assert.match(h.load().summary, /\[T1\]/);
});

test('API 用户：旧版整份重写的会议也走接口（整份更新写回理解）', async t => {
  const h = harness(t, { reply: { ok: true, text: '议题：信道参数。决定：未明确。' } });
  const x = h.load(); x.minutesProtocol = 1; h.m.save(x);
  await h.m.tick(); h.say('先固定信道参数'); await h.m.tick();
  assert.equal(h.sessions.size, 0);
  assert.match(h.calls[0].messages[0].content, /输出可以独立阅读的完整更新/); assert.doesNotMatch(h.calls[0].system, /D 决定/);
  assert.match(h.load().summary, /议题：信道参数/);
});

test('API 用户：运行时记过降级到卡片（非手动）也照走接口；接口失败只记失败等重试，不起会话、不再记降级', async t => {
  const h = harness(t, { mode: 'card', reply: { ok: false, failure: { kind: 'proxy', fallback: true, message: '本机模型代理暂时连不上' } } });
  await h.m.tick(); h.say('先固定信道参数'); await h.m.tick(); await h.m.tick();
  const s = h.load();
  assert.equal(h.calls.length >= 1, true); assert.equal(h.sessions.size, 0, '不去拉 CodeAgent');
  assert.equal(s.job.state, 'error'); assert.match(s.error, /没有可用的 CodeAgent，不能改用会议会话/);
  assert.equal(h.noted.length, 0, '不记降级、不发改用提示');
});

test('有 CodeAgent 的用户（来源是公司模型）不变：带截图的轮次仍走会议会话', async t => {
  const h = harness(t, { source: 'company' });
  await h.m.tick(); h.say('看这页曲线', { slide: true }); await h.m.tick();
  assert.equal(h.calls.length, 0); assert.equal(h.sessions.size, 1);
});

test('会议 AI 选的是走网关的 Claude Code（会话可用）：API 用户带截图的轮次仍交会话', async t => {
  const h = harness(t);
  const x = h.load(); delete x.autoEngine; h.m.save(x);
  h.m.engineFor = () => ({ harness: 'claude', model: 'qwen3.8-27b', key: 'k', label: 'Claude Code', via: 'gateway', source: 'meeting' });
  await h.m.tick(); h.say('看这页曲线', { slide: true }); await h.m.tick();
  assert.equal(h.calls.length, 0);
});
