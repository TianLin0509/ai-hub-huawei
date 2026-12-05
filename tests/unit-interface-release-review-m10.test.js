'use strict';
// 发布前审查（2026-12-05）m10 负责的两项回归：
// ① 分身「打开资料」按真实路径核对：资料目录里的链接（目录联接）指到外面一律拒绝；
// ⑥ 手动指定「接口」时不自动换路：分身、会议理解、会中插问失败只报原因；纯文字超限 + 手动接口 → 报错，不偷偷走旧路。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const IF = require('../core/interface-first');
const { FleetService } = require('../core/avatar/fleet');
const { createAskAsideService } = require('../main/ask-aside/service');
const { MeetingCompanion } = require('../core/company-assistant/meeting');

const tmp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-m10-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const failProxy = { ok: false, failure: { kind: 'proxy', fallback: true, message: '本机模型代理暂时连不上' } };

// ---------- ① 分身资料边界 ----------
function avatarFake(t, { rt, sources }) {
  const root = tmp(t), work = path.join(root, 'work'); fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, 'rules.md'), '# 规则\n- memory.md：历史问答，共 1 条。', 'utf8');
  const f = Object.create(FleetService.prototype);
  Object.assign(f, { d: { dataDir: root, featureRuntime: rt }, now: () => 1, jobs: new Map(), work: () => work, material: () => ({ items: [{ id: 'i1' }] }), stage() {} });
  return { f, work, av: { id: 'av1', name: 'x', sources } };
}

test('① 资料目录里的目录联接指到外面：打开被拒；目录内真实文件照常能读', async t => {
  const src = tmp(t), outside = tmp(t);
  fs.writeFileSync(path.join(src, '手册.md'), '升级：设置菜单 → 检查更新', 'utf8');
  fs.writeFileSync(path.join(outside, 'secret.md'), '不该读到', 'utf8');
  fs.symlinkSync(outside, path.join(src, 'link'), 'junction');
  const { f, av } = avatarFake(t, { rt: null, sources: [{ path: src, type: 'dir', name: '手册' }] });
  const [, open] = f.sourceTools('me', av);
  assert.match((await open.run({ path: path.join(src, '手册.md') })).text, /检查更新/);
  await assert.rejects(open.run({ path: path.join(src, 'link', 'secret.md') }), /只能打开本分身挂的文本资料/);
  await assert.rejects(open.run({ path: path.join(src, 'nope.md') }), /只能打开/, '不存在的文件也拒绝');
});

test('① 挂的是资料目录的联接本身：按真实目录核对，目录内文件能读', async t => {
  const real = tmp(t), holder = tmp(t), link = path.join(holder, 'docs');
  fs.writeFileSync(path.join(real, 'a.md'), '正文', 'utf8');
  fs.symlinkSync(real, link, 'junction');
  const { f, av } = avatarFake(t, { rt: null, sources: [{ path: link, type: 'dir', name: 'docs' }] });
  const [, open] = f.sourceTools('me', av);
  assert.equal((await open.run({ path: path.join(link, 'a.md') })).text, '正文');
});

// ---------- ⑥ 手动指定接口 ----------
const manualRt = (reply, extra = {}) => {
  const seen = [];
  return { seen, resolveRuntime: feature => ({ feature, mode: 'interface', source: 'company', model: 'GLM-5.2-WX', chain: [], manual: true, ...extra }),
    runInterface: async o => { seen.push(o); return typeof reply === 'function' ? reply(o) : reply; }, runToolLoop: async () => reply, noteFallback() { throw new Error('手动不该发改用提示'); }, noteDowngrade() { throw new Error('手动不该记降级'); } };
};

test('⑥ 分身：手动接口失败 → 报错（写明手动指定），不返回 null 交会话', async t => {
  const { f, work, av } = avatarFake(t, { rt: manualRt(failProxy), sources: [] });
  await assert.rejects(f.draftByRuntime('me', av, [{ id: 'i1' }], work), /指定了「接口」，没有自动改用分身会话/);
  const bad = avatarFake(t, { rt: manualRt({ ok: true, text: '不是 JSON' }), sources: [] });
  await assert.rejects(bad.f.draftByRuntime('me', bad.av, [{ id: 'i1' }], bad.work), /没按 JSON 格式/);
});

test('⑥ 会中插问：手动接口失败 → 报错，不起独立问答进程', async t => {
  const dataDir = tmp(t), cwd = tmp(t); fs.mkdirSync(path.join(dataDir, 'personal'));
  let runs = 0;
  const svc = createAskAsideService({ sessionManager: { getSession: id => (id === 's1' ? { kind: 'codeagent', cwd, ccSessionId: '0f1d0937-bf2e-4347-9348-56b3a37ff7bc', currentModel: { id: 'm' } } : null) },
    getHubDataDir: () => dataDir, featureRuntime: manualRt(failProxy), hasHistory: () => true,
    resolveConfig: () => ({ command: 'x', configDir: path.join(dataDir, 'personal') }), resolveMode: () => ({ input: 'stdin' }), run: async () => { runs++; return { answer: 'x' }; } });
  const M = '11111111-1111-4111-8111-111111111111', Q = '22222222-2222-4222-8222-222222222222';
  const r = svc.askMeeting({ sessionId: 's1', meetingId: M, questionId: Q, question: '结论？', context: '材料', preferInterface: true });
  await svc.drain();
  const item = svc.meetingResult({ sessionId: 's1', meetingId: M, id: r.id });
  assert.equal(item.status, 'error'); assert.match(item.error, /指定了「接口」/); assert.equal(runs, 0);
});

function meeting(t, rt) {
  const root = tmp(t); let now = 100000;
  const sessions = new Map(), prompts = [];
  const deps = { dataDir: root, now: () => now, meetingModels: () => [{ id: 'GLM-5.2-WX' }], featureRuntime: rt,
    getSession: id => sessions.get(id), createSession: async (_, o) => { sessions.set(o.id, o); }, closeSession: async id => { sessions.delete(id); },
    getMeetingAskAside: () => ({ askMeeting: () => ({ id: randomUUID() }), meetingResult: () => null }),
    sendPrompt: async (id, prompt) => { prompts.push(prompt); return { ok: true }; }, meetingAsr: { status: () => ({ ready: false }), close() {} } };
  const m = new MeetingCompanion({ dir: root, workspace: root, changed() {}, sessionBusy: () => false, lastFinal: () => null }, deps);
  m.tools = { start: async () => {}, bind() {}, close() {} };
  const mt = m.create({ speed: 'normal' }); clearInterval(m.timer); m.timer = 1;
  const say = (text, slide) => { const s = m.load(mt.id); s.autoUnderstand = false; s.requested = true; m.event(s, 'transcript', { at: 1000, end: 2000, track: 'mic', text }); if (slide) m.event(s, 'slide', { at: 1500, end: 1500 }); m.save(s); };
  return { m, mt, sessions, prompts, say };
}

test('⑥ 会议理解：手动接口失败 → 停下报原因，不起会话；带截图的轮次也照走接口（提示看不到图）', async t => {
  const h = meeting(t, manualRt(failProxy));
  await h.m.tick(); h.say('先固定信道参数'); await h.m.tick(); await h.m.tick();
  const s = h.m.load(h.mt.id);
  assert.equal(s.job.state, 'error'); assert.match(s.error, /指定了「接口」，没有自动改用会议会话/); assert.equal(h.sessions.size, 0);

  const rt = manualRt({ ok: true, text: '- [T1] 讨论截图里的曲线 [事件 1]' });
  const g = meeting(t, rt);
  await g.m.tick(); g.say('看这页图', true); await g.m.tick();
  assert.equal(rt.seen.length, 1); assert.match(rt.seen[0].messages[0].content, /看不到图片/); assert.equal(g.sessions.size, 0);
  assert.match(g.m.load(g.mt.id).summary, /\[T1\]/);
});

test('⑥ 纯文字超限：手动接口 → 报错不走旧路；非手动 → 照旧降到原路径', async () => {
  const big = 'x'.repeat(IF.DEFAULT_MAX_CHARS + 1);
  let legacy = 0;
  const rt = { resolveRuntime: f => ({ feature: f, mode: 'interface', chain: ['print'], manual: true }), runInterface: async () => ({ ok: true, text: 'x' }) };
  await assert.rejects(IF.interfaceFirst({ feature: 'text', prompt: big, runtime: rt, legacy: () => { legacy++; return 'old'; } }), /指定了「接口」/);
  assert.equal(legacy, 0);
  const auto = { ...rt, resolveRuntime: f => ({ feature: f, mode: 'interface', chain: ['print'], manual: false }) };
  assert.equal(await IF.interfaceFirst({ feature: 'text', prompt: big, runtime: auto, legacy: () => 'old' }), 'old');
});
