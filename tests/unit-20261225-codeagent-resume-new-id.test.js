'use strict';
// 5.6.399 退步：恢复终端方式的旧会话时，CLI 换了新对话号（SessionStart 报上来），Hub 误当成「会话已重拉或关闭」马上停手；
// 输入框还没画出来，被判成不可用，首条消息一直发不出去。只换对话号要照常等输入框、照常选模型；真重拉（epoch 变）仍立即停。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
const { createRequire } = require('node:module');
const FILE = path.join(__dirname, '..', 'core', 'codeagent-model-picker.js');
const INPUT = ['❯ ', '  Bypass (Cycle shift+tab) | GLM-5.2-WX-Auto      @  ✲  ↵  ▷'];

async function resume(t, change) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-resume-id-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dataDir, 'settings.json'), '{}');
  const state = { clock: 1000 }, PAINT = 1000 + 5000; // 报到后 5 秒才画出输入框
  const session = { id: 's1', kind: 'codeagent-resume', status: 'idle', ccSessionId: 'old-id' };
  const owner = { info: session, modelSubmissionEpoch: 0, pty: {} };
  const FakeDate = class extends Date { static now() { return state.clock; } };
  const screen = { dispose() {}, lines: async () => { if (state.clock > 1500) change({ session, owner, picker: context.module.exports }); return state.clock >= PAINT ? INPUT : []; } };
  const context = vm.createContext({ module: { exports: {} }, process, Buffer, Date: FakeDate, screen, console,
    setTimeout: (fn, ms) => { state.clock += ms || 0; fn(); return 0; }, clearTimeout: () => {}, require: createRequire(FILE) });
  new vm.Script(fs.readFileSync(FILE, 'utf8') + '\nopenSessionScreen = async () => screen;', { filename: FILE }).runInContext(context);
  const typed = [], sent = [];
  const manager = { sessions: new Map([['s1', owner]]), getSession: () => session, updateSessionMeta: () => session,
    writeToSession: (_id, key) => typed.push(key), getGroupChatReady: () => false, setGroupChatReady() {} };
  const result = await context.module.exports.pickModel({ manager, sid: 's1', kind: session.kind, modelId: 'GLM-5.2-WX-Auto', configDir: dataDir, dataDir,
    readyFirstMs: 45000, sendToPty: async (...a) => { sent.push(a); return { ok: true }; } });
  return { result, typed, sent, waited: state.clock - 1000 };
}

test('恢复时只换了对话号：等输入框画出来，照常打开模型菜单替用户选', async t => {
  const { result, sent, waited } = await resume(t, ({ session }) => { session.ccSessionId = 'new-id'; });
  assert.ok(waited >= 5000, `等到了输入框（${waited} ms）`);
  assert.notEqual(result.tookOver, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0][1], '/model');
});
test('真的重拉了：立即停手，不等、不敲键', async t => {
  const { result, typed, sent, waited } = await resume(t, ({ owner }) => { owner.modelSubmissionEpoch = 1; });
  assert.equal(result.tookOver, true);
  assert.notEqual(result.inputReady, true);
  assert.ok(waited < 5000, `没有干等（${waited} ms）`);
  assert.deepEqual([typed, sent], [[], []]);
});
test('换了对话号、用户又正在终端里打字：输入框出来后照样不敲键、不发 /model', async t => {
  let noted = false;
  const { result, typed, sent } = await resume(t, ({ session, picker }) => {
    session.ccSessionId = 'new-id';
    if (!noted) { noted = true; picker.noteUserInput('s1', 'h'); }
  });
  assert.equal(noted, true);
  assert.equal(result.tookOver, true);
  assert.deepEqual([typed, sent], [[], []]);
});
test('没换号、用户正在打字：同样不敲键', async t => {
  let noted = false;
  const { result, typed, sent } = await resume(t, ({ picker }) => { if (!noted) { noted = true; picker.noteUserInput('s1', 'h'); } });
  assert.equal(result.tookOver, true);
  assert.deepEqual([typed, sent], [[], []]);
});
