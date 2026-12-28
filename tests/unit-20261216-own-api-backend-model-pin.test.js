'use strict';
// 2026-12-16 绿区 G1 真机：Claude 群成员配「自有接口」（companyRoute 'api'，模型 deepseek-v4.1-flash），
// 网关在回答里回报内部模型名 dsv41。Hub 回合结束读会话记录（main.js observeCodeAgentModel 非 CodeAgent 分支
// → session-actual-model.actualModelFields(session, modelId)）把 dsv41 当成「终端里换了模型」写进 fixedModel，
// 重启 Hub 后以 --model dsv41 启动，网关 503「No available channel for model dsv41」。
// 对不回本线路模型表的上游名只能记为实际在用（显示），不能改固定模型；对得回的照旧跟随（R-04 / #678 口径）。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-own-api-pin-'));
const prevDataDir = process.env.CLAUDE_HUB_DATA_DIR;
process.env.CLAUDE_HUB_DATA_DIR = tmp;
test.after(() => {
  if (prevDataDir === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prevDataDir;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const actual = require('../core/session-actual-model');

// company-api:save backend='api' 落盘的形态（providers.claude）。
function writeOwnApiConfig(modelList) {
  const claude = { backend: 'api', base_url: 'https://gateway.example.invalid/v1', model: 'deepseek-v4.1-flash',
    ...(modelList ? { model_list: modelList } : {}) };
  fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({ providers: { claude } }, null, 2));
}

// Claude 会话记录 jsonl：网关回报的 assistant.message.model。
function writeTranscript(name, model) {
  const file = path.join(tmp, name);
  const lines = [
    { type: 'user', uuid: 'u1', timestamp: '2026-12-16T00:24:26.000Z', message: { role: 'user', content: '第 3 轮：请回复 OK' } },
    { type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-12-16T00:24:30.000Z',
      message: { id: 'msg_1', type: 'message', role: 'assistant', model,
        content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn',
        usage: { input_tokens: 1200, output_tokens: 3 } } },
  ];
  fs.writeFileSync(file, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  return file;
}

// 绿区重启前的会话记录形态。
function ownApiSession(transcriptPath, extra = {}) {
  return { id: '33bebaeb-1111-2222-3333-444444444444', kind: 'claude', runtimeBackend: 'claude-stream-json',
    companyRoute: 'api', fixedModel: 'deepseek-v4.1-flash', modelPinSource: 'created',
    currentModel: { id: 'deepseek-v4.1-flash', displayName: 'deepseek-v4.1-flash' }, transcriptPath, status: 'idle', ...extra };
}

// main.js observeCodeAgentModel 对非 CodeAgent 会话的同一条调用链。
async function observe(session) {
  const last = await actual.readActualModel(session, { file: session.transcriptPath });
  assert.ok(last, '应能从会话记录读到最后一条回答');
  return actual.actualModelFields(session, last.model.trim());
}

test('自有接口：网关回报的内部名 dsv41 不写进固定模型，只记为上次作答', async () => {
  writeOwnApiConfig();
  const session = ownApiSession(writeTranscript('own-api-dsv41.jsonl', 'dsv41'));
  const fields = await observe(session);
  const after = { ...session, ...fields };
  assert.equal(after.fixedModel, 'deepseek-v4.1-flash');
  assert.equal(after.currentModel.id, 'deepseek-v4.1-flash');
  assert.notEqual(after.modelPinSource, 'cli');
  assert.equal(after.actualModel?.id, 'dsv41');
  assert.ok(!after.actualModel?.terminalSwitch);
  assert.equal(actual.actualModelStatus(after), '上次回答：dsv41');
  // 下一轮再读到同一个名字：不再反复写会话信息。
  const again = await observe(after);
  assert.equal(again.fixedModel, undefined);
  assert.equal(again.actualModel, undefined);
});

test('换模型后，上一次回答不能当作新选择的实时结果；新记录到达后仍按真实记录显示', () => {
  const i18n = require('../core/i18n'), original = i18n.getLanguage();
  try {
    i18n.setLanguage('en');
    for (const kind of ['claude', 'claude-resume', 'codex', 'codex-resume']) {
      const old = 'deepseek-v4.1-flash-1017', next = 'GLM-5.2-WX';
      const s = { kind, modelPinSource: 'user', fixedModel: next, currentModel: { id: next },
        actualModel: { id: old, launchModel: old } };
      const prev = JSON.stringify(s);
      assert.equal(actual.actualModelStatus(s), '上次回答：' + old);
      assert.equal(i18n.translate(actual.actualModelStatus(s)), 'Last reply used ' + old);
      assert.equal(JSON.stringify(s), prev);
      assert.equal(actual.actualModelStatus({ ...s, ...actual.actualModelFields(s, next, next) }), '');
      const mismatch = { ...s, ...actual.actualModelFields(s, 'other-model', '') };
      assert.equal(actual.actualModelStatus(mismatch), '上次回答：other-model');
      const terminal = { ...s, modelPinSource: 'cli', actualModel: { ...s.actualModel, terminalSwitch: true } };
      assert.equal(i18n.translate(actual.actualModelStatus(terminal)), 'Last reply used ' + old + ' · Terminal selection ' + next);
      assert.equal(actual.actualModelStatus({ ...terminal, modelPinSource: 'user' }), '上次回答：' + old);
    }
  } finally { i18n.setLanguage(original); }
});

test('自有接口：回报的是模型表里的另一项（终端里 /model 换了）照旧跟随固定模型', async () => {
  writeOwnApiConfig(['deepseek-v4.1-flash', 'deepseek-v4.1-pro']);
  const session = ownApiSession(writeTranscript('own-api-pro.jsonl', 'deepseek-v4.1-pro'));
  const fields = await observe(session);
  assert.equal(fields.fixedModel, 'deepseek-v4.1-pro');
  assert.equal(fields.modelPinSource, 'cli');
  assert.equal(fields.currentModel.id, 'deepseek-v4.1-pro');
});

test('订阅 Claude（非公司线路）终端里换模型的跟随不受影响', async () => {
  const session = { id: 's2', kind: 'claude', fixedModel: 'claude-opus-4-1', currentModel: { id: 'claude-opus-4-1' },
    transcriptPath: writeTranscript('sub.jsonl', 'claude-sonnet-4-5') };
  const fields = await observe(session);
  assert.equal(fields.fixedModel, 'claude-sonnet-4-5');
  assert.equal(fields.modelPinSource, 'cli');
});
