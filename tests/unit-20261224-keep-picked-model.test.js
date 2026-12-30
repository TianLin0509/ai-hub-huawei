'use strict';
// 2026-12-24 绿区真机：点名 GLM-5.3-CodeAgent-Auto 的终端会话，回答记录里是 deepseek-v4.1-flash-1017（12 轮 12 次），
// Hub 当成用户在终端里换了模型，把会话固定的模型和启动设置一起改成 deepseek。
// 口径（负责人 #4904）：用户选的模型只有用户自己能改；Hub 另外记下实际作答的模型，安静显示，不弹提示。
const test = require('node:test');
const assert = require('node:assert/strict');
const models = require('../core/codeagent-models');
const actual = require('../core/session-actual-model');
const GLM = 'GLM-5.3-CodeAgent-Auto', DS = 'deepseek-v4.1-flash-1017', LIST = [DS, GLM];
let n = 0;
const session = (extra = {}) => ({ id: 'keep-' + ++n, kind: 'codeagent', fixedModel: GLM, codeagentUserModel: GLM, modelPinSource: 'user', currentModel: { id: GLM, displayName: GLM }, ...extra });
const observe = (s, id, terminalChoice = null) => {
  const r = models.observeModel(s, id, { at: Date.now(), followActual: true, terminalChoice,
    resolveSwitch: a => models.resolveObservedSwitch(a, { options: LIST, defaultModel: GLM }) });
  Object.assign(s, r?.fields); return r;
};

test('点名 Auto、由别家模型作答：固定模型不变，只记实际作答的模型，不报切换没生效', () => {
  const s = session();
  for (let i = 0; i < 3; i++) {
    const r = observe(s, DS);
    assert.deepEqual([s.fixedModel, s.codeagentUserModel, s.currentModel.id, s.modelPinSource], [GLM, GLM, GLM, 'user']);
    assert.equal(r?.mismatch ?? null, null);
  }
  assert.equal(s.codeagentActualModel, DS);
  assert.equal(s.actualModel.id, DS);
  assert.equal(actual.actualModelStatus(s), '');
  observe(s, 'Glm-5.3');
  assert.deepEqual([s.fixedModel, s.codeagentActualModel], [GLM, 'Glm-5.3']);
});

test('没有固定模型、当前选的是 Auto 时，也不把所选换成作答的模型', () => {
  const s = session({ fixedModel: undefined, codeagentUserModel: undefined });
  observe(s, DS);
  assert.deepEqual([s.currentModel.id, s.fixedModel], [GLM, undefined]);
});

test('用户在终端里 /model 换过、账号默认也已是新模型：跟着用户的选择改', () => {
  const s = session({ codeagentPickFallback: true });
  observe(s, DS, { at: Date.now() - 1000, model: DS });
  assert.deepEqual([s.fixedModel, s.currentModel.id, s.modelPinSource, !!s.codeagentPickFallback], [DS, DS, 'cli', false]);
});

test('终端里换成的还是原来所选，或回答在换之前：都不改', () => {
  for (const choice of [{ at: Date.now() - 1000, model: GLM }, { at: Date.now() + 60000, model: DS }]) {
    const s = session(); observe(s, DS, choice); assert.equal(s.fixedModel, GLM);
  }
});

test('启动时没切成、已用当前模型发出：第一轮由 Y 作答不把 X 改成 Y；用户重选 X 后清掉回退标记', () => {
  const s = session({ fixedModel: 'GLM-5.3-WX', codeagentUserModel: 'GLM-5.3-WX', currentModel: { id: 'GLM-5.3-WX' }, codeagentPickFallback: true });
  const r = observe(s, DS);
  assert.deepEqual([s.fixedModel, s.currentModel.id, s.codeagentPickFallback, r.mismatch], ['GLM-5.3-WX', 'GLM-5.3-WX', true, null]);
  observe(s, 'GLM-5.3-WX', { at: Date.now() - 1000, model: 'GLM-5.3-WX' });
  assert.deepEqual([s.fixedModel, s.codeagentPickFallback], ['GLM-5.3-WX', false]);
});

test('卡片：按原生记录写实际作答的模型，不改所选；读到上一轮就等一次，仍旧就不写；换模型后不拿旧回答说事', async t => {
  const fs = require('node:fs'), path = require('node:path'), dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'keep-card-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'a.jsonl'), t0 = Date.now();
  const add = (model, ts) => fs.appendFileSync(file, JSON.stringify({ type: 'assistant', timestamp: new Date(ts).toISOString(), message: { role: 'assistant', model, content: [{ type: 'text', text: 'x' }] } }) + '\n');
  const client = { locateTranscript: () => file }, s = { kind: 'codeagent', codeagentRunMode: 'serve', currentModel: { id: GLM }, fixedModel: GLM };
  add('Glm-5.3', t0 - 5000);
  assert.equal(await actual.cardAnswerFields(s, client, { startedAt: t0, wait: async () => {} }), null);
  const patch = await actual.cardAnswerFields(s, client, { startedAt: t0, wait: async () => add(DS, t0 + 10) });
  assert.deepEqual(Object.keys(patch), ['actualModel']);
  Object.assign(s, patch);
  assert.equal(s.actualModel.id, DS);
  assert.equal(actual.actualModelStatus(s), '');
  assert.equal(await actual.cardAnswerFields(s, client), null, '没变化不重复写');
  assert.equal(actual.actualModelStatus({ ...s, currentModel: { id: 'deepseek-other' } }), '');
  assert.equal(await actual.cardAnswerFields(s, null, { wait: async () => {} }), null);
});

test('审查 P1-6：认不出是哪家的模型作答也不改所选；用户从一个 Auto 换到另一个 Auto、或换到同家的具体模型都跟着改', () => {
  const other = 'DeepSeek-V4.1-Auto', concrete = 'GLM-5.3-WX', list = [DS, GLM, other, concrete];
  const look = (s, id, model) => { const r = models.observeModel(s, id, { at: Date.now(), followActual: true, terminalChoice: model ? { at: Date.now() - 1000, model } : null,
    resolveSwitch: a => models.resolveObservedSwitch(a, { options: list, defaultModel: model || GLM }) }); Object.assign(s, r?.fields); return r; };
  for (const id of ['kimi-k2.5', 'dsv41']) { const s = session(); assert.equal(look(s, id).mismatch, null); assert.equal(s.fixedModel, GLM); }
  for (const [model, id] of [[other, DS], [concrete, 'maas-glm-5-3-260814']]) { const s = session(); look(s, id, model); assert.deepEqual([s.fixedModel, s.currentModel.id, s.codeagentRequestedModel], [model, model, undefined]); }
});

test('审查 P1-1/2/5：落盘、推界面、休眠显示都保住所选、卡片标记和回退标记', () => {
  const pin = require('../core/session-model-pin').modelPinFields;
  const s = session({ actualModel: { id: DS, launchModel: GLM, card: true }, codeagentPickFallback: true });
  const kept = pin(JSON.parse(JSON.stringify(pin(s))));
  assert.deepEqual([kept.actualModel.card, kept.codeagentPickFallback, kept.fixedModel], [true, true, GLM]);
  assert.equal(models.dormantDisplayModel({ currentModel: { id: GLM }, codeagentActualModel: DS }).id, GLM);
  assert.equal(models.dormantDisplayModel({ currentModel: { id: 'GLM-5.3-WX' }, codeagentActualModel: DS, codeagentPickFallback: true }).id, 'GLM-5.3-WX');
  assert.equal(models.dormantDisplayModel({ currentModel: { id: 'GLM-5.3-WX' }, codeagentActualModel: DS }).id, DS, '其余照旧');
});

// ---- 只认会话自己记录里的「Set model to …」（两家审查，2026-12-24）：走 main.js 的核对函数、启动设置文件和恢复参数 ----
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
const Module = require('node:module'), load = Module._load; Module._load = function (id, ...a) { return id === 'node-pty' ? {} : load.call(this, id, ...a); };
const manager = require('../core/session-manager'); Module._load = load;
const choices = require('../core/codeagent-terminal-model-choice'), { resumeModelFields } = require('../core/codeagent-resume-model');
const MINI = 'MiniMax-M2.7', T0 = Date.now() - 3600e3;
function real(t, { fixed = DS, dflt = GLM, list = [DS, GLM, MINI], ...extra } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keep-real-')), cfg = path.join(root, 'cac'), sid = 'real-' + ++n, file = path.join(root, 'a.jsonl'); let clock = T0, broken = 0;
  fs.mkdirSync(cfg); const setDefault = model => fs.writeFileSync(path.join(cfg, 'settings.json'), JSON.stringify({ model })); setDefault(dflt); fs.writeFileSync(file, '');
  require('../core/codeagent-model-probe').writeProbed(require('../core/codeagent-pool').personalModelsFile(root), { source: 'serve', models: list });
  const old = process.env.CLAUDE_HUB_DATA_DIR; process.env.CLAUDE_HUB_DATA_DIR = root;
  t.after(() => { if (old === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = old; fs.rmSync(root, { recursive: true, force: true }); });
  const info = { id: sid, kind: 'codeagent', status: 'idle', codeagentConfigDir: cfg, transcriptPath: file, fixedModel: fixed, codeagentUserModel: fixed, currentModel: { id: fixed, displayName: fixed }, codeagentActualModel: fixed, ...extra };
  const launch = manager._private.writeCodeAgentLaunchSettings(root, sid, fixed), src = path.join(__dirname, '../main.js'), text = fs.readFileSync(src, 'utf8').replace(/\r\n/g, '\n'), at = text.indexOf('async function observeCodeAgentModel(');
  const writer = { info, codeagentSettingsActive: true, ...(info.codeagentRunMode === 'serve' ? { cardDriver: true, pty: { client: { locateTranscript: () => file } } } : {}) };
  const plain = Module.createRequire(src), ctx = vm.createContext({ console: { warn() {} }, fs, path, codeAgentModelObservations: new WeakMap(), getHubDataDir: () => root, sessionStore: { markDirty() {} }, sendToRenderer() {},
    sessionManager: { sessions: new Map([[sid, writer]]), getSession: () => ({ ...info }), updateSessionMeta: (_s, p) => Object.assign(info, p) },
    require: name => (name === './core/session-manager' ? { _private: { writeCodeAgentLaunchSettings: (...a) => { if (broken-- > 0) throw Error('EPERM'); return manager._private.writeCodeAgentLaunchSettings(...a); } } } : plain(name)) });
  vm.runInContext(text.slice(at, text.indexOf('\n}\n', at) + 2), ctx);
  const row = (type, message, extra = {}) => { clock += 1000; fs.appendFileSync(file, JSON.stringify({ type, timestamp: new Date(clock).toISOString(), message, ...extra }) + '\n'); return clock; };
  return { info, sid, writer, setDefault, failWrites: k => { broken = k; }, row,
    pick: (label, tail = '') => row('user', { role: 'user', content: `<local-command-stdout>Set model to \u001b[1m${label}\u001b[22m${tail}</local-command-stdout>` }),
    say: content => row('user', { role: 'user', content }),
    answer: async model => { row('assistant', { role: 'assistant', model, content: [{ type: 'text', text: 'x' }] }); await ctx.observeCodeAgentModel(sid, {}); }, observe: ev => ctx.observeCodeAgentModel(sid, ev), now: () => clock,
    launch: () => JSON.parse(fs.readFileSync(launch, 'utf8')).model, resume: () => resumeModelFields({ ...info }, file, { dataDir: root, configDir: cfg }) };
}
const kept = f => [f.info.fixedModel, f.info.codeagentUserModel, f.info.currentModel.id, f.launch()];

test('开了 /model 又取消（账号默认是另一个 Auto，或别的会话正好改了默认）：所选和启动设置都不动', async t => {
  const f = real(t); f.say('<command-name>/model</command-name>'); f.say('<local-command-stdout>Kept model as ' + DS + '</local-command-stdout>'); f.setDefault(GLM); await f.answer(DS);
  assert.deepEqual(kept(f), [DS, DS, DS, DS]);
  const g = real(t, { fixed: GLM, dflt: DS }); g.say('<command-name>/model</command-name>'); await g.answer(DS);
  assert.deepEqual(kept(g), [GLM, GLM, GLM, GLM]); assert.equal(actual.actualModelStatus(g.info), '');
});
test('真换了：不管账号默认被谁改过、过了多久、由谁作答，都跟着改；之后几轮保持', async t => {
  for (const [dflt, by] of [[DS, GLM], [DS, DS], [GLM, 'kimi-k2.5']]) {
    const f = real(t, { dflt }); await f.answer(DS); f.pick(GLM, ' (session only)'); await f.answer(by);
    assert.deepEqual(kept(f), [GLM, GLM, GLM, GLM]);
    if (by === DS) assert.equal(actual.actualModelStatus(f.info), '');
    await f.answer(DS); await f.answer(DS); assert.deepEqual(kept(f), [GLM, GLM, GLM, GLM]);
  }
});
test('启动没切成的会话里明确选了账号当前默认的那个：算换', async t => {
  const f = real(t, { fixed: MINI, dflt: DS, codeagentPickFallback: true }); f.pick(DS); await f.answer(DS);
  assert.deepEqual([...kept(f), f.info.codeagentPickFallback], [DS, DS, DS, DS, false]);
});
test('启动设置写失败一次：下一轮补写成功', async t => {
  const f = real(t); f.pick(GLM); f.failWrites(1); await f.answer(GLM); assert.equal(f.launch(), DS);
  await f.answer(GLM); assert.deepEqual(kept(f), [GLM, GLM, GLM, GLM]);
});
test('在界面里选过的，不被更早的终端记录撤掉；本次启动之前的终端记录不算', async t => {
  const f = real(t); await f.answer(DS); const at = f.pick(GLM);
  Object.assign(f.info, { fixedModel: MINI, codeagentUserModel: MINI, currentModel: { id: MINI }, modelSwitchConfirmedAt: at + 1 });
  await f.answer(DS); assert.equal(f.info.fixedModel, MINI);
  const g = real(t, { fixed: MINI }); g.pick(GLM); g.writer.startedAt = g.now() + 1; await g.answer(MINI); assert.equal(g.info.fixedModel, MINI);
  g.pick(DS); await g.answer(DS); assert.equal(g.info.fixedModel, DS, '启动之后换的照旧跟');
});
test('界面刚换模型、还没回答，又去终端换成别的：以终端里后换的为准，不报没生效', async t => {
  const f = real(t); models.expectModelSwitch(f.sid, MINI, { verbatim: true }); Object.assign(f.info, { fixedModel: MINI, currentModel: { id: MINI } });
  const at = Date.now() + 1000, r = models.observeModel(f.info, GLM, { at: at + 1000, followActual: true, terminalChoice: { at, label: GLM, model: GLM }, resolveSwitch: a => a });
  assert.deepEqual([r.fields.fixedModel, r.mismatch], [GLM, null]);
});
test('#678：终端里换成清单外的模型（含只改本会话的尾注、从 Auto 换、认不出家族），所选不动，保留底层 actualModel 记录且不展示「实际在用」，不报没生效', async t => {
  for (const [fixed, label, by] of [[DS, 'GLM-5.3', 'maas-glm-5-3-260814'], [GLM, 'DeepSeek-V4.1', 'maas-deepseek-v4-1'], [MINI, 'Kimi-K2.5 (session only)', 'kimi-k2.5']]) {
    const f = real(t, { fixed, list: [fixed, 'GLM-4.9-X'] }); await f.answer(fixed); f.pick(label);
    for (let i = 0; i < 3; i++) { await f.answer(by); assert.deepEqual([...kept(f), !!f.info.modelSwitchMismatch], [fixed, fixed, fixed, fixed, false]); assert.deepEqual([f.info.actualModel.id, actual.actualModelStatus(f.info)], [by, '']); }
    f.pick(fixed); await f.answer(fixed); assert.deepEqual([...kept(f), actual.actualModelStatus(f.info), f.info.actualModel.offList], [fixed, fixed, fixed, fixed, '', undefined]);
  }
});
test('换成清单外的模型后重启：回到原来所选，旁边写明本次用的是哪个；答过一轮就撤', async t => {
  const f = real(t, { fixed: MINI, list: [MINI, DS], ccSessionId: '11111111-1111-4111-8111-111111111111' }); f.pick('Kimi-K2.5'); await f.answer('kimi-k2.5');
  t.mock.method(require('../core/codeagent-capabilities'), 'readHelp', () => 'Usage: codeagent\n --settings <file>\n --resume <id>\n');
  const saved = JSON.parse(JSON.stringify(require('../core/session-model-pin').modelPinFields(f.info)));
  const launch = manager._private.buildCodeAgentPtyLaunch(f.sid, 'codeagent', { ...saved, model: MINI, mcpProfile: 'full', resumeCCSessionId: f.info.ccSessionId }, path.dirname(f.info.transcriptPath), {}, { command: 'never-run', configDir: f.info.codeagentConfigDir });
  assert.equal(launch.fixedModel, MINI);
  Object.assign(f.info, require('../core/session-model-pin').modelPinFields(launch)); f.writer.startedAt = f.now() + 1;
  assert.equal(actual.actualModelStatus(f.info), `本次用的是 ${MINI}，上次终端里切到的 kimi-k2.5 没有沿用`);
  await f.answer(MINI); assert.equal(actual.actualModelStatus(f.info), '');
});
test('重启后：休眠显示仍是所选；重拉不说成「终端里已切」；清单里没有的所选不悄悄换成相近的', async t => {
  const f = real(t, { fixed: MINI }); await f.answer(DS);
  assert.equal(models.dormantDisplayModel(f.info).id, MINI);
  const back = f.resume(); assert.equal(back.actualModel?.terminalSwitch, undefined); assert.notEqual(back.modelPinSource, 'cli');
  const g = real(t, { fixed: 'GLM-5.3-WX', list: [DS, GLM] }); await g.answer(DS); assert.equal(g.resume().fixedModel, undefined);
});
test('只认 CLI 写的那一行：回答里的教程、用户问话、工具输出、子任务都不算', async t => {
  const f = real(t), line = `<local-command-stdout>Set model to ${GLM}</local-command-stdout>`;
  f.say('讲讲 ' + line); f.say([{ type: 'tool_result', content: line }]); f.row('user', { role: 'user', content: line }, { isSidechain: true });
  f.row('assistant', { role: 'assistant', model: DS, content: [{ type: 'text', text: line }] }); await f.answer(DS);
  assert.deepEqual(kept(f), [DS, DS, DS, DS]);
  assert.equal(choices.matchList('ascend/' + GLM, [DS, GLM]), GLM); assert.equal(choices.matchList('GLM-5.3', [DS, GLM]), '');
});
test('卡片切到终端后仍由别家作答：输入框旁不展示「实际在用」', () => {
  const s = { currentModel: { id: MINI }, actualModel: { id: DS, launchModel: GLM, card: true } };
  assert.equal(actual.actualModelStatus({ ...s, codeagentRunMode: 'serve' }), ''); assert.equal(actual.actualModelStatus({ ...s, codeagentRunMode: 'pty' }), '');
});

test('核对高危 1：恢复来的卡片只记实际作答的模型——不固定模型、不报没生效；记录晚落盘不拿上一轮的说事', async t => {
  const empty = real(t, { fixed: DS, codeagentRunMode: 'serve' }); Object.assign(empty.info, { fixedModel: '', codeagentUserModel: '', currentModel: { id: '' } });
  await empty.answer(DS); assert.deepEqual([empty.info.fixedModel, empty.info.currentModel.id, empty.info.modelPinSource], ['', '', undefined]);
  const f = real(t, { fixed: MINI, codeagentRunMode: 'serve' }); f.pick(GLM); await f.answer('kimi-k2.5');
  assert.deepEqual([...kept(f), f.info.actualModel.card, f.info.actualModel.id, f.info.codeagentActualModel, !!f.info.modelSwitchMismatch], [MINI, MINI, MINI, MINI, true, 'kimi-k2.5', 'kimi-k2.5', false]);
  const before = JSON.stringify(f.info); await f.observe({ completedAt: f.now() + 9000, durationMs: 3000 }); assert.equal(JSON.stringify(f.info), before);
});
test('核对高危 3：启动时 Hub 用菜单选的 A 后来自动换成 B，恢复和下一轮都不被旧记录撤回；没换过的不改来源', async t => {
  const f = real(t, { fixed: GLM, modelPinSource: 'created' }); f.pick(GLM); await f.answer(GLM);
  assert.equal(f.resume().modelPinSource, undefined);
  const holder = { sessions: new Map([['s', { info: { ...f.info, modelSwitchConfirmedAt: undefined } }]]), _refreshOpenIdentity() {} };
  try { manager.SessionManager.prototype.updateSessionMeta.call(holder, 's', { fixedModel: MINI, modelPinSource: 'auto-switch', currentModel: { id: MINI } }); } catch { /* 只看时刻 */ }
  const at = holder.sessions.get('s').info.modelSwitchConfirmedAt; assert.ok(at > T0);
  Object.assign(f.info, { fixedModel: MINI, codeagentUserModel: MINI, currentModel: { id: MINI }, modelPinSource: 'auto-switch', modelSwitchConfirmedAt: at });
  assert.notEqual(f.resume().fixedModel, GLM);
});
test('旁注（负责人 #4951）：重启后又在终端换回同一个清单外模型，撤掉未沿用提示且不展示「实际在用」；接连换两个清单外模型，标记不丢', async t => {
  const f = real(t, { fixed: MINI, list: [MINI, DS], actualModel: { id: 'kimi-k2.5', launchModel: MINI, offList: true, restarted: true } });
  assert.match(actual.actualModelStatus(f.info), /没有沿用$/);
  f.pick('Kimi-K2.5'); for (let i = 0; i < 2; i++) { await f.answer('kimi-k2.5'); assert.deepEqual([actual.actualModelStatus(f.info), f.info.actualModel.id], ['', 'kimi-k2.5']); }
  f.pick('Qwen4-X'); for (let i = 0; i < 2; i++) { await f.answer('qwen4-x'); assert.deepEqual([actual.actualModelStatus(f.info), f.info.actualModel.id, f.info.actualModel.offList, f.info.actualModel.restarted], ['', 'qwen4-x', true, undefined]); }
  assert.deepEqual(kept(f), [MINI, MINI, MINI, MINI]);
});
