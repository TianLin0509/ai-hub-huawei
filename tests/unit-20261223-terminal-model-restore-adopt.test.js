'use strict';
// 后台终端写回（core/codeagent-terminal-model-restore.js）与「用户在 Hub 里主动设默认模型」的两个入口联动（12-23 总负责人抽查）：
// 后台开着时用户设了默认（含正好等于卡片模型、或设成第三个值），关掉后台不能被当成终端写的改回旧值。
// 入口：远程维护 set-personal-model（core/codeagent-personal-model.js）、手动会话的模型切换（main/ipc/session-handlers.js runCodeAgentPick，留作账号默认）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const originalLoad = Module._load;
Module._load = function (name, ...args) {
  if (name === 'node-pty') return {};
  return originalLoad.call(this, name, ...args);
};
require('../core/session-manager');
Module._load = originalLoad;

const pool = require('../core/codeagent-pool');
const { setPersonalModel } = require('../core/codeagent-personal-model');
const R = new Proxy({}, { get: (_, k) => require('../core/codeagent-terminal-model-restore')[k] });

const CARD = 'deepseek-v4.1-flash-1017';
const GLM53 = 'GLM-5.3-CodeAgent-Auto';
const ORIG = 'MiniMax-M3-Auto';
const writeJson = (file, obj) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', 'utf8'); };
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));

function makeEnv(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trestore-adopt-'));
  const dataDir = path.join(root, 'hub-data');
  const configDir = path.join(root, 'user-home', '.cac');
  fs.mkdirSync(dataDir, { recursive: true });
  writeJson(path.join(configDir, 'settings.json'), { model: ORIG, provider: 'w3', keepField: { ok: true } });
  writeJson(pool.personalModelsFile(dataDir), { models: [ORIG, CARD, GLM53], source: 'serve', authoritative: true, at: new Date().toISOString() });
  const prev = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = dataDir;
  require('../core/hub-config').clearConfigCache();
  t.after(() => {
    if (prev === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = prev;
    require('../core/hub-config').clearConfigCache();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const file = path.join(configDir, 'settings.json');
  const cliWrites = model => writeJson(file, { ...readJson(file), model });
  return { root, dataDir, configDir, file, cliWrites };
}
const quiet = { onWrite: () => {} };

for (const chosen of [CARD, GLM53]) {
  test(`set-personal-model：后台（${CARD}）开着时用户设默认为 ${chosen}，关后台后仍是 ${chosen}`, t => {
    const f = makeEnv(t);
    const tag = R.begin({ dataDir: f.dataDir, configDir: f.configDir, model: CARD, provider: 'w3' });
    f.cliWrites(CARD);
    const r = setPersonalModel({ dataDir: f.dataDir, personalDir: f.configDir, model: chosen });
    assert.equal(r.ok, true);
    f.cliWrites(CARD); // 终端里又发了一条，CLI 再写一次卡片模型
    R.end({ dataDir: f.dataDir, tag, ...quiet });
    assert.equal(readJson(f.file).model, chosen);
    assert.deepEqual(readJson(f.file).keepField, { ok: true });
  });
}

function switchHarness(t, f, sid) {
  const current = { id: sid, kind: 'codeagent', status: 'idle', cwd: path.join(f.root, 'proj'), fixedModel: CARD, currentModel: { id: CARD }, codeagentConfigDir: f.configDir };
  fs.mkdirSync(current.cwd, { recursive: true });
  const manager = {
    getSession: () => current,
    updateSessionMeta: (_id, fields) => Object.assign(current, fields),
    isAgentTurnActive: () => false,
    sessions: new Map([[sid, { info: current }]]),
  };
  const handlers = {};
  require('../main/ipc/session-handlers').registerSessionIpc(
    { handle(name, fn) { handlers[name] = fn; }, on() {} },
    { sessionManager: manager, sendToRenderer() {} },
  );
  return handlers['codeagent:switch-model'];
}

for (const chosen of [CARD, GLM53]) {
  test(`手动会话切模型（留作账号默认）：后台（${CARD}）开着时切到 ${chosen}，关后台后仍是 ${chosen}`, async t => {
    const f = makeEnv(t);
    const tag = R.begin({ dataDir: f.dataDir, configDir: f.configDir, model: CARD, provider: 'w3' });
    f.cliWrites(CARD);
    t.mock.method(require('../core/codeagent-model-picker'), 'pickModel', async opts => {
      f.cliWrites(opts.modelId); // /model 回车后 CLI 把选中的写进账号默认
      return { ok: true, confirmed: true, mode: 'default', keptDefault: !!opts.keepDefault };
    });
    const sw = switchHarness(t, f, 'adopt-' + chosen.slice(0, 6));
    const r = await sw({}, { sessionId: 'adopt-' + chosen.slice(0, 6), modelId: chosen });
    assert.equal(r && r.ok, true, JSON.stringify(r));
    f.cliWrites(CARD); // 后台终端里又发了一条
    R.end({ dataDir: f.dataDir, tag, ...quiet });
    assert.equal(readJson(f.file).model, chosen);
  });
}

test('写回不让设置文件显得「更新」：用户在卡片菜单里选过的模型，开关一次后台后新建会话仍按它（core/codeagent-launch-model.js）', t => {
  const f = makeEnv(t);
  const old = new Date(Date.now() - 3600 * 1000);
  fs.utimesSync(f.file, old, old); // 原设置一小时前写的
  const launch = require('../core/codeagent-launch-model');
  launch.rememberModel(f.dataDir, 'personal', GLM53); // 用户刚在卡片菜单里选了 GLM53（只记 Hub 的「上次」，不写账号设置）
  const before = launch.recheckLaunchChoice({ dataDir: f.dataDir, configDir: f.configDir, first: 'FIRST' });
  assert.equal(before.model, GLM53, '没开后台时新建会话按用户上次选的');
  const tag = R.begin({ dataDir: f.dataDir, configDir: f.configDir, model: CARD, provider: 'w3' });
  f.cliWrites(CARD);
  assert.equal(R.end({ dataDir: f.dataDir, tag, ...quiet }), 'restored');
  assert.equal(readJson(f.file).model, ORIG);
  assert.ok(Math.abs(fs.statSync(f.file).mtimeMs - old.getTime()) < 2000, '修改时间放回记原值那一刻');
  const after = launch.recheckLaunchChoice({ dataDir: f.dataDir, configDir: f.configDir, first: 'FIRST' });
  assert.equal(after.model, GLM53, '开关一次后台后新建会话仍按用户上次选的，不被写回的原值盖掉');
});
