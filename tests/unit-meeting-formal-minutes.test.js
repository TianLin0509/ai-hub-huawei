'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
{ const hubConfig = require('../core/hub-config'), realConfig = hubConfig.getConfig; hubConfig.getConfig = () => ({ ...realConfig(), codeagentRunMode: 'pty' }); }
const { MeetingCompanion } = require('../core/company-assistant/meeting');
const formal = require('../core/company-assistant/meeting-formal-minutes');
const { createAskAsideService } = require('../main/ask-aside/service');
const { chatCardHtml } = require('../renderer/company-meeting-chat');

function fixture(t, { run, said = [], svc = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'formal-minutes-')), cfg = path.join(root, 'cfg'); fs.mkdirSync(cfg);
  const sessions = new Map(), entries = new Map(), calls = [];
  let service;
  const deps = { dataDir: root, powerSaveBlocker: false, meetingModels: () => [{ id: 'model', label: 'model' }], meetingTerminals: () => ({ codeagent: true, claude: [{ id: 'model', label: 'model' }] }),
    meetingAsr: { status: () => ({ ready: false }), close() {} }, getSession: id => sessions.get(id), getSessionMetadata: id => sessions.get(id), getMeetingAskAside: () => service };
  const m = new MeetingCompanion({ dir: root, workspace: root, deps: { dataDir: root }, changed() {}, sessionBusy: () => false, lastFinal: () => null }, deps); m.tick = async () => {};
  const meeting = m.create({ title: '算力收编技术路径研讨', speed: 'normal' }); clearInterval(m.timer); m.timer = 1;
  Object.assign(meeting, { autoUnderstand: false, primeRequested: false, agent: { state: 'error' }, engine: 'codeagent|model', minutesProtocol: 2,
    summary: '## 决定\n- [D1] 算力路径 90T→45T→10T [事件 1]\n## 行动项\n- [A1] 小王｜拆解算力基线｜下周五 [事件 2]' });
  said.forEach((text, i) => m.event(meeting, 'transcript', { at: i * 1000, end: i * 1000 + 900, text, track: 'system' }));
  m.save(meeting);
  const source = { id: meeting.sessionId, kind: 'codeagent', cwd: root, agentRuntime: 'pty', currentModel: { id: 'model' } }; sessions.set(source.id, source);
  entries.set(source.id, { confirmedExit: { code: 1 }, askAsideEnv: { CLAUDE_CONFIG_DIR: cfg } });
  service = createAskAsideService({ sessionManager: { getSession: id => sessions.get(id), sessions: entries }, getSessionMetadata: id => sessions.get(id), getHubDataDir: () => root,
    resolveConfig: () => ({ command: 'fake-codeagent', configDir: cfg, configDirEnv: 'CODEAGENT3_CONFIG_DIR' }), findCommand: () => 'fake-claude', hasHistory: () => true,
    resolveClaudeProfile: () => ({ home: cfg, networkEnv: {} }), resolveMode: () => ({ input: 'stdin' }), sendToRenderer() {},
    run: async o => { calls.push(o); return run ? run(o) : { answer: '# 会议纪要：算力收编技术路径研讨\n\n## 一、会议结论\n明确 90T→45T→10T [事件 1]。' }; }, ...svc });
  t.after(async () => { m.close(); await service.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
  return { m, id: meeting.id, calls, root };
}

test('材料带会议信息、整份纪要条目和全部原话；过长时只裁原话中段并写明，总长不超上限', () => {
  const m = { title: '周会', startedAt: new Date(2026, 11, 14, 14, 10).getTime(), capturedMs: 50 * 60000, summary: '', events: [
    { seq: 1, kind: 'transcript', at: 0, text: '最早一句：先对齐目标', speaker: 's1' }, { seq: 2, kind: 'mark', at: 1000, text: '重点' }, { seq: 3, kind: 'slide', at: 2000, file: 'page-1.jpg' }] };
  const text = formal.material(m, { names: { s1: '王工' }, summary: '- 决定 A' });
  assert.match(text, /会议标题：周会/); assert.match(text, /会议时间：2026-12-14 14:10 – 15:00（约 50 分钟）/); assert.match(text, /已识别的发言人：王工/);
  assert.match(text, /- 决定 A/); assert.match(text, /最早一句：先对齐目标/); assert.doesNotMatch(text, /page-1\.jpg/, '截图文件名不进纪要材料');
  const long = { ...m, events: Array.from({ length: 4000 }, (_, i) => ({ seq: i + 1, kind: 'transcript', at: i * 1000, text: `第${i}句` + '内容'.repeat(10), track: 'system' })) };
  const cut = formal.material(long, { summary: '- 决定 B', allFile: 'transcript-all.txt' });
  assert.ok(cut.length <= formal.MAX_CONTEXT, `材料 ${cut.length} 字超上限`); assert.match(cut, /- 决定 B/); assert.match(cut, /中间部分已省略；完整原话在当前目录的 transcript-all\.txt/);
  assert.match(cut, /第0句/); assert.match(cut, /第3999句/);
});

test('点「会议纪要」：深入档、新开会话、模板在问题里；早期原话也带上；完成后存成文件并去掉事件编号', async t => {
  const said = ['开场先对齐目标', ...Array.from({ length: 120 }, (_, i) => `讨论第${i}点`), '小王负责拆解，下周五前'];
  const fx = fixture(t, { said });
  fx.m.control(fx.id, 'formal-minutes');
  let q = fx.m.load(fx.id).answers[0];
  assert.equal(q.kind, 'minutes'); assert.equal(q.label, '整理会议纪要'); assert.equal(q.speed, 'deep'); assert.equal(q.mode, 'fresh'); assert.equal(q.q, formal.TEMPLATE);
  await fx.m.runQuestion(fx.m.load(fx.id)); await new Promise(r => setTimeout(r, 50));
  const call = fx.calls[0]; assert.ok(call, '应已派发');
  assert.match(call.question, /## 三、遗留问题及后续动作/); assert.match(call.question, /\| 序号 \| 事项 \| 责任人 \| 计划完成时间 \|/);
  assert.match(call.context, /开场先对齐目标/, '深入档普通问答只带最近 60 条，会议纪要要带到最早的原话');
  assert.match(call.context, /算力路径 90T→45T→10T/); assert.doesNotMatch(call.context, /\[D1\]/, '纪要条目编号不给模型');
  assert.match(call.responseHint, /模板/); assert.ok(call.responseHint.length <= 1000);
  for (let i = 0; i < 20 && fx.m.load(fx.id).answers[0].state !== 'done'; i++) { await fx.m.runQuestion(fx.m.load(fx.id)); await new Promise(r => setTimeout(r, 20)); }
  q = fx.m.load(fx.id).answers[0];
  assert.equal(q.state, 'done'); assert.equal(q.savedFile, '会议纪要-正式版.md');
  const file = fs.readFileSync(path.join(fx.m.dir(fx.id), '会议纪要-正式版.md'), 'utf8');
  assert.match(file, /^# 会议纪要：算力收编技术路径研讨/); assert.doesNotMatch(file, /事件 1/);
});

test('没有内容不让整理；正在整理时不重复派；重新整理仍是新开会话、清掉旧文件提示', async t => {
  const empty = fixture(t); const m0 = empty.m.load(empty.id); m0.summary = ''; empty.m.save(m0);
  assert.throws(() => empty.m.control(empty.id, 'formal-minutes'), /还没有原话和纪要/);
  let finish; const fx = fixture(t, { said: ['一句话'], run: () => new Promise(r => { finish = r; }) });
  fx.m.control(fx.id, 'formal-minutes'); await fx.m.runQuestion(fx.m.load(fx.id));
  assert.throws(() => fx.m.control(fx.id, 'formal-minutes'), /正在整理/);
  finish({ answer: '# 会议纪要：x' });
  for (let i = 0; i < 20 && fx.m.load(fx.id).answers[0].state !== 'done'; i++) { await fx.m.runQuestion(fx.m.load(fx.id)); await new Promise(r => setTimeout(r, 20)); }
  const id = fx.m.load(fx.id).answers[0].id;
  fx.m.control(fx.id, 'reanswer', { id, speed: 'deep' });
  const q = fx.m.load(fx.id).answers[0];
  assert.equal(q.kind, 'minutes'); assert.equal(q.mode, 'fresh'); assert.equal(q.savedFile, undefined); assert.equal(q.history.length, 1);
});

test('对话卡片：显示短标题而不是整段模板；完成后给「复制（可贴进邮件）」「打开文件夹」「重新整理」和保存位置，不给追问', () => {
  const html = chatCardHtml({ id: 'q1', kind: 'minutes', label: '整理会议纪要', q: formal.TEMPLATE, state: 'done', phase: 'done', speed: 'deep', answer: '# 会议纪要', savedFile: '会议纪要-正式版.md' });
  assert.match(html, /<p>整理会议纪要<\/p>/); assert.doesNotMatch(html, /严格按下面的 Markdown 结构/);
  assert.match(html, /复制（可贴进邮件）/); assert.match(html, /data-act="open-folder"/); assert.match(html, /重新整理/); assert.match(html, /已存入会议材料文件夹：会议纪要-正式版\.md/);
  assert.doesNotMatch(html, /data-followup-question/);
  const normal = chatCardHtml({ id: 'q2', q: '谁负责？', state: 'done', phase: 'done', speed: 'fast', answer: '小王' });
  assert.match(normal, /data-followup-question/); assert.doesNotMatch(normal, /可贴进邮件/);
});

// ---- 审查（Codex，2026-12-21）回归：以下 4 条在第一版代码上都会失败 ----
test('审查高危1：全部原话文件写不进去（被占用）也照常派发，不抛异常堵住问答队列', async t => {
  const fx = fixture(t, { said: ['开场', '小王负责'] });
  fx.m.control(fx.id, 'formal-minutes');
  const write = fs.writeFileSync;
  fs.writeFileSync = function (file, ...args) { if (String(file).endsWith('transcript-all.txt')) throw Object.assign(Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }); return write.call(fs, file, ...args); };
  try { await fx.m.runQuestion(fx.m.load(fx.id)); } finally { fs.writeFileSync = write; }
  await new Promise(r => setTimeout(r, 50));
  assert.ok(fx.calls[0], '应已派发'); assert.match(fx.calls[0].context, /小王负责/); assert.doesNotMatch(fx.calls[0].context, /transcript-all\.txt/, '文件没写成就不提示模型去读');
});

test('审查高危2：纪要文件被占用存不进去时，标出 saveError、不给「打开文件夹」，旧文件不被写坏', async t => {
  const fx = fixture(t, { said: ['一句话'] });
  const target = path.join(fx.m.dir(fx.id), '会议纪要-正式版.md');
  fs.mkdirSync(target); // 同名目录占位：rename 覆盖必失败（等价于被独占）
  fx.m.control(fx.id, 'formal-minutes');
  for (let i = 0; i < 20 && fx.m.load(fx.id).answers[0].state !== 'done'; i++) { await fx.m.runQuestion(fx.m.load(fx.id)); await new Promise(r => setTimeout(r, 20)); }
  const q = fx.m.load(fx.id).answers[0];
  assert.equal(q.state, 'done'); assert.equal(q.savedFile, undefined); assert.ok(q.saveError, '要记下没存进去');
  assert.ok(fs.statSync(target).isDirectory(), '原占位未被破坏');
  assert.deepEqual(fs.readdirSync(fx.m.dir(fx.id)).filter(f => f.includes('.tmp-')), [], '临时文件已清掉');
  const html = chatCardHtml({ ...q });
  assert.match(html, /纪要已生成，但没存进文件夹/); assert.doesNotMatch(html, /data-act="open-folder"/); assert.match(html, /复制（可贴进邮件）/);
});

test('审查中危1：已有一份在整理时，旧纪要卡片的「重新整理」「重试」也被拒绝', async t => {
  let finish; const fx = fixture(t, { said: ['一句话'], run: () => new Promise(r => { finish = r; }) });
  const m = fx.m.load(fx.id);
  m.answers.push({ id: '11111111-1111-4111-8111-111111111111', kind: 'minutes', label: '整理会议纪要', q: formal.TEMPLATE, state: 'done', phase: 'done', speed: 'deep', answer: '# 旧纪要' });
  fx.m.save(m);
  fx.m.control(fx.id, 'formal-minutes'); await fx.m.runQuestion(fx.m.load(fx.id));
  assert.throws(() => fx.m.control(fx.id, 'reanswer', { id: '11111111-1111-4111-8111-111111111111', speed: 'deep' }), /另一份会议纪要正在整理/);
  assert.throws(() => fx.m.control(fx.id, 'retry-question', '11111111-1111-4111-8111-111111111111'), /另一份会议纪要正在整理/);
  assert.equal(fx.m.load(fx.id).answers.filter(q => q.kind === 'minutes' && ['queued', 'running'].includes(q.state)).length, 1);
  finish({ answer: '# 新纪要' });
});

test('审查中危2：独立问答按「整理文档」说明发出，不再要求简短回答和引用 [事件 N]；总时限放宽到 5 分钟', async t => {
  const fx = fixture(t, { said: ['一句话'] });
  fx.m.control(fx.id, 'formal-minutes'); await fx.m.runQuestion(fx.m.load(fx.id)); await new Promise(r => setTimeout(r, 50));
  assert.equal(fx.calls[0].document, true); assert.ok(fx.calls[0].lifecycleMaxMs >= 300000, 'lifecycle ' + fx.calls[0].lifecycleMaxMs); assert.ok(fx.calls[0].timeoutMs >= 300000, '内层时限也要放宽：' + fx.calls[0].timeoutMs);
  const { runAsk, PREAMBLE } = require('../main/ask-aside/service');
  const { EventEmitter } = require('node:events'), { PassThrough } = require('node:stream');
  let input = '';
  const spawnFn = () => { const c = new EventEmitter(); c.pid = 1; c.stdout = new PassThrough(); c.stderr = new PassThrough(); c.stdin = new PassThrough(); c.kill = () => c.emit('close', null);
    c.stdin.on('data', d => { input += d; }); c.stdin.on('finish', () => setImmediate(() => { c.stdout.write('# 会议纪要'); setImmediate(() => c.emit('close', 0)); })); return c; };
  await runAsk({ config: { command: 'codeagent', configDirEnv: 'CODEAGENT3_CONFIG_DIR', configDir: fx.root }, cwd: fx.root, fresh: true, question: formal.TEMPLATE, context: '材料', responseHint: formal.HINT, spawnFn, platform: 'win32', document: true });
  assert.ok(!input.startsWith(PREAMBLE), '不用插问说明'); assert.match(input, /^【会后整理】/); assert.doesNotMatch(input, /简短回答/); assert.doesNotMatch(input, /引用材料中的 \[事件 N\]/);
  input = '';
  await runAsk({ config: { command: 'codeagent', configDirEnv: 'CODEAGENT3_CONFIG_DIR', configDir: fx.root }, cwd: fx.root, fresh: true, question: '谁负责？', context: '材料', spawnFn, platform: 'win32' });
  assert.ok(input.startsWith(PREAMBLE), '普通插问照旧'); assert.match(input, /引用材料中的 \[事件 N\]/);
});

test('复核r2高危1：卡片会话路径原话文件被占用也不抛异常（纪要题不再重复写文件）', async t => {
  const fx = fixture(t, { said: ['开场', '小王负责'] });
  fx.m.control(fx.id, 'formal-minutes');
  const sent = []; fx.m.send = async (id, job, prompt) => { sent.push(prompt); };
  const write = fs.writeFileSync;
  fs.writeFileSync = function (file, ...args) { if (String(file).endsWith('transcript-all.txt')) throw Object.assign(Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }); return write.call(fs, file, ...args); };
  try { await fx.m.askCard(fx.m.load(fx.id), fx.m.load(fx.id).answers[0]); } finally { fs.writeFileSync = write; }
  assert.equal(sent.length, 1); assert.match(sent[0], /问题：请把这场会议整理成一份正式会议纪要/); assert.match(sent[0], /小王负责/);
});

test('绿区真机r1：独立问答写长纪要时 90 秒没有新输出不算卡住（CodeAgent 整篇写完才输出），只受 5 分钟总时限约束', async t => {
  const slow = () => new Promise(r => setTimeout(() => r({ answer: '# 会议纪要：算力收编技术路径研讨\n\n## 一、会议结论\n1. 定了。' }), 150));
  const fx = fixture(t, { said: ['一句话'], run: slow, svc: { idleMs: 50 } });
  fx.m.control(fx.id, 'formal-minutes'); await fx.m.runQuestion(fx.m.load(fx.id));
  for (let i = 0; i < 40 && !['done', 'error'].includes(fx.m.load(fx.id).answers[0].state); i++) { await fx.m.runQuestion(fx.m.load(fx.id)); await new Promise(r => setTimeout(r, 20)); }
  const q = fx.m.load(fx.id).answers[0];
  assert.equal(q.state, 'done', '纪要题不能被「无新输出」误停：' + (q.error || ''));
  assert.ok(fx.calls[0].idleMs >= 300000, '内层也不按 90 秒无输出停：' + fx.calls[0].idleMs);
});
