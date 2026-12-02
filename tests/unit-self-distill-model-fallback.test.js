'use strict';
// Issue #48（2026-12-03）：分身「我的画像」报「模型调用没成功，这次先只做统计」。
//   根因——蒸馏默认沿用助理的模型偏好（如 GLM-5.3-CodeAgent-Auto · w3），只调这一条线路；这条线路没开通或调不通时
//   不换模型，整次蒸馏退成只统计，原因又只藏在悬停提示里，界面上没有「重试」。
//   修复——沿用助理偏好的 CodeAgent 线路失败（非超时、非取消）就用 CLI 默认模型再试一次；仍失败才记 model-failed，
//   详情写清两次各自的原因；画像上方就地显示原因和「重试」按钮。
//   复审 P1：本人在「功能模型 › 蒸馏自己」里亲手选的模型不自动换，只多给「改用默认模型重试」，点了才换。
//   复审 P1：GLM 选单「模型命令尚未确认」——菜单打开时焦点在搜索框、没有光标行，回执判据要光标行，等满 12 秒才报失败；
//   带框线的输入框里停着「/model」时认不出，补回车这一步被跳过。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const SD = require('../core/self-distill');
const { createSelfDistillService } = require('../main/self-distill-service');
const sp = require('../renderer/self-portrait.js');

const NOW = Date.UTC(2026, 11, 3, 4, 0);
const MINE = ['行', '好嘞', '我看下', '仿真结果出来了吗', '这个调度方案再对一下', '这周把仿真的结果整理成一页发给大家', '好嘞', '行'];
const GOOD = JSON.stringify({ tone: ['先给判断'], examples: [{ cat: 'chat', text: '周末去哪玩' }] });
const GLM = { kind: 'codeagent', model: 'GLM-5.3-CodeAgent-Auto', codeagentModelProvider: 'w3' };
// 没亲手选模型：功能模型里只选了 CodeAgent，模型沿用助理偏好（codeagent-last-model.json 的 assistantChoice）。
const INHERIT = { kind: 'codeagent', model: '' };

function assistant() {
  const rows = [];
  for (let i = 0; i < 40; i += 1) {
    const t = NOW - (i + 1) * 3 * 3600000;
    rows.push({ id: 'a' + i, at: t, a: 'u1', t: '别人的话' + i });
    rows.push({ id: 'b' + i, at: t + 120000, a: 'me', m: 1, t: MINE[i % MINE.length], ct: 'TEXT' });
  }
  return {
    dir: fs.mkdtempSync(path.join(os.tmpdir(), 'sd-fb-a-')),
    snapshot: () => ({ login: { ok: true, uid: 'me' }, conversations: [], messages: {} }),
    archive: { owner: () => 'me', status: () => ({ available: true, messages: 99 }), loadIndex: () => ({ convs: { u1: { name: '张三' } }, names: { u1: '张三' } }), read: () => rows.slice() },
  };
}
function setup({ backend = INHERIT, feature, assistantPref = true } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-fb-'));
  if (assistantPref) fs.writeFileSync(path.join(dataDir, 'codeagent-last-model.json'), JSON.stringify({ personal: { assistantChoice: { model: GLM.model, codeagentModelProvider: 'w3' } } }));
  const calls = [], events = [];
  const svc = createSelfDistillService({
    dataDir, now: () => NOW, getAssistant: assistant, sendToRenderer: (ch, ev) => { if (ch === 'self-distill:progress') events.push(ev); },
    resolveBackend: () => backend, findCommand: () => '', companyOnly: true,
    runFeature: async (run, prompt, opts) => { calls.push({ run: { ...run }, opts }); return feature(run, calls.length); },
    logger: { warn() {} },
  });
  return { svc, calls, events };
}
function view(portrait, payloads = []) {
  const ipcRenderer = { on() {}, removeListener() {}, invoke: async (name, payload) => {
    if (name === 'self-distill:status') return { ok: true, enabled: true, portrait, archiveReady: true, backendLabel: 'CodeAgent', backendOk: true, running: false };
    if (name === 'self-distill:run') { payloads.push(payload); return { ok: true, started: true }; }
    return { ok: true };
  } };
  return sp.createSelfPortrait({ ipcRenderer });
}
const failedPortrait = extra => ({ v: 1, source: { kind: 'archive', kept: 40 }, backend: { kind: 'stats-only' }, speak: { stats: {}, catchphrases: [], tone: [], examples: [] },
  habits: { hours: [], style: {}, topics: [] }, tags: [], apply: {}, note: SD.noteOf('model-failed'), noteCode: 'model-failed', noteDetail: '所选模型没开通或已下线', ...extra });

test('根因复现：沿用助理的 GLM 线路没开通时改用 CodeAgent 默认模型，画像照常出口吻和例句', async () => {
  const { svc, calls, events } = setup({ feature: run => { if (run.model) throw new Error('所选模型未能回答：model GLM-5.3-CodeAgent-Auto not available'); return GOOD; } });
  svc.run({}); await svc.lastJob;
  const p = svc.status().portrait;
  assert.equal(calls.length, 2, '先试助理的模型，再试默认模型');
  assert.equal(calls[0].run.model, 'GLM-5.3-CodeAgent-Auto');
  assert.equal(calls[0].run.codeagentModelProvider, 'w3');
  assert.deepEqual({ kind: calls[1].run.kind, model: calls[1].run.model, provider: calls[1].run.codeagentModelProvider }, { kind: 'codeagent', model: '', provider: undefined });
  assert.equal(calls[1].opts.crew, true, '默认模型同样只读、关工具');
  assert.equal(p.noteCode, 'model-fallback');
  assert.equal(p.noteDetail, '所选模型没开通或已下线');
  assert.equal(p.retryDefault, false);
  assert.equal(p.backend.model, '', '画像记的是实际用上的默认模型');
  assert.ok(p.speak.tone.some(t => t.text === '先给判断'));
  assert.ok(events.some(e => e.step === 'model' && /改用 CodeAgent 默认模型再试一次/.test(e.text)), '过程里告诉用户在换模型');
});

test('两次都不通：记 model-failed，详情写清所选模型和默认模型各自的原因', async () => {
  const { svc, calls } = setup({ feature: () => { throw new Error('所选模型未能回答：exit 1'); } });
  svc.run({}); await svc.lastJob;
  const p = svc.status().portrait;
  assert.equal(calls.length, 2);
  assert.equal(p.noteCode, 'model-failed');
  assert.equal(p.noteDetail, '模型进程报错或没有回答；改用 CodeAgent 默认模型也没成功（模型进程报错或没有回答）');
  assert.equal(p.retryDefault, false, '已经试过默认模型，不再给「改用默认模型重试」');
});

test('超时不换模型重跑（避免再等 5 分钟）；本来就用默认模型的也不重复调', async () => {
  const t = setup({ feature: () => { throw Object.assign(new Error('所选模型回答超时'), { timedOut: true }); } });
  t.svc.run({}); await t.svc.lastJob;
  assert.equal(t.calls.length, 1);
  assert.equal(t.svc.status().portrait.noteCode, 'model-timeout');
  const d = setup({ assistantPref: false, feature: () => { throw new Error('所选模型未能回答：x'); } });
  d.svc.run({}); await d.svc.lastJob;
  assert.equal(d.calls.length, 1);
  assert.equal(d.calls[0].run.model, '', '本来就是 CLI 默认模型');
  assert.equal(d.svc.status().portrait.noteCode, 'model-failed');
});

test('复审 P1：亲手选的模型调不通不自动换，画像给「改用默认模型重试」，点了才用默认模型', async () => {
  const { svc, calls } = setup({ backend: GLM, feature: run => { if (run.model) throw new Error('所选模型未能回答：您没有权限使用该模型'); return GOOD; } });
  svc.run({}); await svc.lastJob;
  let p = svc.status().portrait;
  assert.equal(calls.length, 1, '亲手选的模型只调它自己');
  assert.equal(p.noteCode, 'model-failed');
  assert.equal(p.noteDetail, '所选模型没开通或已下线');
  assert.equal(p.retryDefault, true);
  svc.run({ useDefault: true }); await svc.lastJob;
  p = svc.status().portrait;
  assert.equal(calls.length, 2);
  assert.deepEqual({ kind: calls[1].run.kind, model: calls[1].run.model }, { kind: 'codeagent', model: '' });
  assert.equal(p.noteCode, '');
  assert.equal(p.retryDefault, false);
  assert.ok(p.speak.tone.some(t => t.text === '先给判断'));
});

test('失败原因分类：模型没开通 / 无权限归成固定说法', () => {
  assert.equal(SD.failDetail(new Error('所选模型未能回答：您没有权限使用该模型')), '所选模型没开通或已下线');
  assert.equal(SD.failDetail(new Error('所选模型未能回答：model not found')), '所选模型没开通或已下线');
  assert.equal(SD.failDetail(new Error('所选模型来源不可用，请恢复默认')), '当前 CodeAgent 版本不支持所需参数', '来源不可用仍按原分类');
});

test('界面：模型没调通时画像上方写原因并给「重试」，点下立刻进入步骤进度', async () => {
  const portrait = failedPortrait();
  const payloads = [];
  const v = view(portrait, payloads);
  await v.load();
  const html = v.html();
  assert.match(html, /sd-fail[^>]*>模型调用没成功[^<]*<span class="avx-m">原因：所选模型没开通或已下线<\/span><button class="avx-btn s p" data-av="sd-run" >重试<\/button><\/div>/);
  assert.doesNotMatch(html, /改用默认模型重试/, '沿用默认的不给这个按钮');
  assert.doesNotMatch(html, /class="avx-ch w sd-note"/, '失败时不再只放一个悬停标签');
  const pending = v.act('sd-run', {});
  assert.equal(v.st.running, true, '点下立刻变成蒸馏中');
  assert.match(v.html(), /class="sd-prog"/, '进行中显示步骤进度，失败条暂时收起');
  await pending;
  assert.deepEqual(payloads, [{}]);
  // 成功换用默认模型只是提示，不显示「重试」。
  portrait.noteCode = 'model-fallback'; portrait.note = SD.noteOf('model-fallback');
  await v.load();
  assert.doesNotMatch(v.html(), />重试</);
  assert.match(v.html(), /sd-note[^>]*>所选模型没调通，这次改用了 CodeAgent 默认模型/);
});

test('界面：亲手选的模型失败时多一个「改用默认模型重试」，点它传 useDefault', async () => {
  const payloads = [];
  const v = view(failedPortrait({ retryDefault: true }), payloads);
  await v.load();
  assert.match(v.html(), />重试<\/button><button class="avx-btn s" data-av="sd-run" data-default="1" >改用默认模型重试<\/button>/);
  await v.act('sd-run', { default: '1' });
  await v.act('sd-run', {});
  assert.deepEqual(payloads, [{ useDefault: true }, {}]);
});

test('GLM 选单回执：菜单打开时焦点在搜索框、没有光标行（公司真机实录）也算已打开，不再白等 12 秒报「模型命令尚未确认」', () => {
  const { modelCommandAcknowledged } = require('../core/cli-model-command');
  const picker = require('../core/codeagent-model-picker');
  const cleared = fs.readFileSync(path.join(__dirname, 'fixtures', 'codeagent-model-picker-search-cleared.txt'), 'utf8');
  assert.equal(picker.parsePicker(cleared.split(/\r?\n/)), null, '前提：这张实录没有光标行，旧判据认不出');
  assert.equal(modelCommandAcknowledged('codeagent-picker', cleared, ''), true);
  assert.equal(modelCommandAcknowledged('codeagent-picker', ' > Anything I can assist you with?\n', ''), false, '菜单没开不算回执');
  const grouped = fs.readFileSync(path.join(__dirname, 'fixtures', 'codeagent-model-picker-grouped-real.txt'), 'utf8');
  assert.equal(modelCommandAcknowledged('codeagent-picker', grouped, ''), true);
  const parsed = picker.parsePicker(grouped.split(/\r?\n/), { allowNoCursor: true });
  assert.ok(parsed.rows.some(r => r.label === 'GLM-5.3-CodeAgent-Auto'), 'GLM-5.3 新名字本身能认出');
});

test('GLM 选单补回车：带框线的输入框里停着「/model」也认得出，照常补一次回车', () => {
  const { modelCommandLeftInInput } = require('../core/codeagent-model-picker');
  for (const line of ['│ > /model                          │', ' > /model', '─❯ /model', '┃ ❯ /model ┃']) assert.equal(modelCommandLeftInInput(['head', line, 'foot']), true, line);
  for (const line of [' > /model foo', '│ > hello │', '│ > /models │']) assert.equal(modelCommandLeftInInput(['head', line, 'foot']), false, line);
});
