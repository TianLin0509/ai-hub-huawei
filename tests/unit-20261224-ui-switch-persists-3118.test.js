'use strict';
// 内源 #3118（2026-12-24）：界面上给已有会话换模型后，会话文件里仍是旧模型、重启仍按旧模型拉起，偶尔出现
// codeagentBackendSwitch { from: 新模型, actual: 旧模型 }。根因：换完后的回答仍由旧模型作答时，Hub 当成用户在终端里换了，把所选改回旧模型。
// 走真实链路：main.js 的核对函数 → 会话信息 → 会话文件 → buildCodeAgentPtyLaunch 重启。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
const { createRequire } = require('node:module'), Module = require('node:module');
const load = Module._load; Module._load = function (id, ...a) { return id === 'node-pty' ? {} : load.call(this, id, ...a); };
const { _private } = require('../core/session-manager'); Module._load = load;
const models = require('../core/codeagent-models'), store = require('../core/session-store');
const OLD = 'qwen3.8-flash-next', NEW = 'deepseek-v4-flash', NATIVE = '11111111-1111-4111-8111-111111111111';

function setup(t, list) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-switch-3118-')), cfg = path.join(root, 'cac'), sid = 's3118-' + path.basename(root).slice(-6).toLowerCase();
  const history = path.join(cfg, 'projects', 'project', NATIVE + '.jsonl'); fs.mkdirSync(path.dirname(history), { recursive: true });
  fs.writeFileSync(path.join(cfg, 'settings.json'), JSON.stringify({ model: OLD }));
  require('../core/codeagent-model-probe').writeProbed(require('../core/codeagent-pool').personalModelsFile(root), { source: 'serve', models: list });
  const old = process.env.CLAUDE_HUB_DATA_DIR; process.env.CLAUDE_HUB_DATA_DIR = root; require('../core/hub-config').clearConfigCache();
  t.after(() => { if (old === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = old; require('../core/hub-config').clearConfigCache(); fs.rmSync(root, { recursive: true, force: true }); });
  t.mock.method(require('../core/codeagent-capabilities'), 'readHelp', () => 'Usage: codeagent\n --settings <file>\n --resume <id>\n');
  t.mock.method(require('../core/codeagent-serve'), 'serveEnabled', () => true);
  // 用户在界面上从 OLD 换到 NEW 之后的会话（session-handlers 的 settings-only / 菜单成功两条都写成这样）
  const info = { id: sid, hubId: sid, kind: 'codeagent', status: 'idle', agentRuntime: 'pty', codeagentConfigDir: cfg, ccSessionId: NATIVE, transcriptPath: history, cwd: root,
    fixedModel: NEW, codeagentUserModel: NEW, modelPinSource: 'user', currentModel: { id: NEW, displayName: NEW }, codeagentActualModel: OLD, actualModel: { id: OLD, launchModel: OLD } };
  const launchFile = _private.writeCodeAgentLaunchSettings(root, sid, NEW);
  const answer = model => fs.appendFileSync(history, JSON.stringify({ type: 'assistant', sessionId: NATIVE, timestamp: new Date(Date.now() + 5).toISOString(), message: { role: 'assistant', model, content: [{ type: 'text', text: 'x' }] } }) + '\n');
  const file = path.join(__dirname, '..', 'main.js'), src = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'), at = src.indexOf('async function observeCodeAgentModel(');
  const context = vm.createContext({ console, fs, path, codeAgentModelObservations: new WeakMap(), getHubDataDir: () => root, sessionStore: { markDirty() {} }, sendToRenderer() {},
    sessionManager: { sessions: new Map([[sid, { info, codeagentSettingsActive: true }]]), getSession: () => ({ ...info }), updateSessionMeta: (_s, p) => Object.assign(info, p) }, require: createRequire(file) });
  vm.runInContext(src.slice(at, src.indexOf('\n}\n', at) + 2), context);
  const restart = () => { // 落盘 → 读回 → 重启
    store.saveSessionFile(sid, info); const saved = store.loadSessionFile(sid, { strict: true });
    return { saved, launch: _private.buildCodeAgentPtyLaunch(sid, 'codeagent', { ...saved, model: saved.fixedModel, mcpProfile: 'full', resumeCCSessionId: NATIVE, resumeTranscriptPath: history }, root, { HOME: root, USERPROFILE: root }, { command: 'never-run', configDir: cfg }) };
  };
  return { info, sid, answer, observe: () => context.observeCodeAgentModel(sid, {}), restart, launchModel: () => JSON.parse(fs.readFileSync(launchFile, 'utf8')).model };
}

for (const [label, list] of [['新旧模型都在账号清单里', [OLD, NEW]], ['清单里对不回作答的模型', [NEW, 'GLM-5.3-WX']]]) for (const pending of [true, false]) {
  test(`#3118：界面换模型后仍由旧模型作答，所选、会话文件和重启都是新模型（${label}，${pending ? '第一条回答' : '之后的回答'}）`, async t => {
    const f = setup(t, list);
    if (pending) { models.expectModelSwitch(f.sid, NEW, { verbatim: true }); await new Promise(r => setTimeout(r, 3)); }
    else f.info.codeagentActualModel = NEW; // 换完后新模型答过，再由旧模型作答
    for (let i = 0; i < 2; i++) { f.answer(OLD); await f.observe(); }
    assert.deepEqual([f.info.fixedModel, f.info.codeagentUserModel, f.info.currentModel.id, f.info.modelPinSource], [NEW, NEW, NEW, 'user']);
    assert.equal(f.launchModel(), NEW, '运行中的启动设置不写回旧模型');
    assert.ok(!f.info.codeagentBackendSwitch, '不记成后台换了模型');
    assert.equal(f.info.actualModel.id, OLD, '照实记下实际作答的模型');
    const { saved, launch } = f.restart();
    assert.deepEqual([saved.fixedModel, saved.codeagentUserModel, launch.fixedModel, launch.settingsModel], [NEW, NEW, NEW, NEW]);
  });
}
