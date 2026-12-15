'use strict';
// session-store 落盘白名单与 RESUME_META_FIELDS 共用名单；结构化会话落盘不写旧试点标记；旧会话落盘与改动前一致。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-channel-persist-'));
process.env.CLAUDE_HUB_DATA_DIR = dataDir;
const hubConfig = require('../core/hub-config');
const store = require('../core/session-store');
const { CHANNEL_FIELDS } = require('../core/channel/persist-fields');

function writeConfig(obj) { fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify(obj)); hubConfig.clearConfigCache(); }

test('开关：Claude / DSH / Codex 默认开、CodeAgent 默认关；显式布尔为准；不读旧全局布尔与环境变量', () => {
  writeConfig({});
  assert.deepEqual(hubConfig.getConfig().structuredPrimaryByKind, { claude: true, codeagent: false, dsh: true, codex: true, opencode: true, kimi: true, pi: true, qwen: true, glm: true });
  writeConfig({ runtime: { structuredPrimary: true, structuredPrimaryByKind: { claude: false, codeagent: 1, dsh: true } } });
  const prev = process.env.HUB_STRUCTURED_PRIMARY; process.env.HUB_STRUCTURED_PRIMARY = '1';
  try {
    hubConfig.clearConfigCache();
    assert.deepEqual(hubConfig.getConfig().structuredPrimaryByKind, { claude: false, codeagent: false, dsh: true, codex: true, opencode: true, kimi: true, pi: true, qwen: true, glm: true });
    assert.equal(hubConfig.structuredPrimaryFor(hubConfig.getConfig(), 'claude'), false);
    assert.equal(hubConfig.structuredPrimaryFor(hubConfig.getConfig(), 'deepseek-acp'), true);
  } finally { if (prev === undefined) delete process.env.HUB_STRUCTURED_PRIMARY; else process.env.HUB_STRUCTURED_PRIMARY = prev; }
});

test('withStructuredPrimaryInJson 只改一家、保留其他 runtime 字段（没存过的家不冻结默认值）；未知家族报错', () => {
  const next = hubConfig.withStructuredPrimaryInJson({ runtime: { codeagentRunMode: 'serve', structuredPrimaryByKind: { dsh: true } } }, 'claude', false);
  assert.deepEqual(next.runtime, { codeagentRunMode: 'serve', structuredPrimaryByKind: { dsh: true, claude: false, defaultsRev: 2 } });
  assert.deepEqual(hubConfig.withStructuredPrimaryInJson({}, 'codex', false).runtime.structuredPrimaryByKind, { codex: false, defaultsRev: 2 });
  assert.throws(() => hubConfig.withStructuredPrimaryInJson({}, 'gemini', true), /未知/);
});

test('claudeQuotaAutoResume：缺省、乱值都是开；只有显式 false 才关（合并锁定）', () => {
  writeConfig({});
  assert.equal(hubConfig.getConfig().claudeQuotaAutoResume, true);
  writeConfig({ providers: { claude: { quota_auto_resume: 'nonsense' } } });
  assert.equal(hubConfig.getConfig().claudeQuotaAutoResume, true);
  writeConfig({ providers: { claude: { quota_auto_resume: false } } });
  assert.equal(hubConfig.getConfig().claudeQuotaAutoResume, false);
});

test('设置 IPC session:set-structured-primary：写盘并回读归一化后的开关', async () => {
  writeConfig({ runtime: { cardRunModes: { claude: 'card' } } });
  const handlers = new Map();
  const ipcMain = { handle: (k, fn) => handlers.set(k, fn), on: (k, fn) => handlers.set(k, fn), removeHandler() {} };
  const { registerConfigIpc } = require('../main/ipc/config-handlers');
  try { registerConfigIpc(ipcMain, { sessionManager: { clearConfigCache() {} }, sendToRenderer() {}, clearSessionManagerConfigCache() { hubConfig.clearConfigCache(); } }); } catch { /* 其他处理器依赖可缺 */ }
  const fn = handlers.get('session:set-structured-primary');
  assert.equal(typeof fn, 'function');
  const r = await fn({}, { family: 'claude', enabled: false });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.structuredPrimaryByKind, { claude: false, codeagent: false, dsh: true, codex: true, opencode: true, kimi: true, pi: true, qwen: true, glm: true }, '手动关掉的 false 持久化生效');
  const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
  assert.equal(raw.runtime.cardRunModes.claude, 'card', '其他 runtime 字段保留');
  const bad = await fn({}, { family: 'gemini', enabled: true });
  assert.equal(bad.ok, false);
});

test('RESUME_META_FIELDS 与落盘白名单共用同一份结构化字段名单', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'persistence-handlers.js'), 'utf8');
  assert.match(src, /persist-fields'\)\.CHANNEL_FIELDS/);
  assert.deepEqual([...CHANNEL_FIELDS], ['channelPrimary', 'channel', 'channelFence', 'channelManual', 'channelEpoch', 'channelHandoff']);
});

test('结构化会话落盘：保留通道字段与 nativeConfig；不写 codeagentRunMode serve / cardRunMode card；DSH 会话目录照留', () => {
  store.saveSessionFile('s-structured', { kind: 'deepseek-acp', channelPrimary: 'structured', channel: 'pty', channelFence: 7, channelManual: true,
    channelHandoff: { phase: 'handing-off', from: 'structured', to: 'pty', epoch: 3, fence: 7, pids: [11, 'x', 12], sharedHostPid: 9001 },
    nativeConfig: { model: 'm' }, runtimeBackend: null, cardRunMode: 'card', cardScope: 'a'.repeat(24), codeagentRunMode: 'serve' });
  const saved = store.loadSessionFile('s-structured');
  assert.equal(saved.channelPrimary, 'structured'); assert.equal(saved.channel, 'pty'); assert.equal(saved.channelFence, 7);
  assert.equal(saved.channelManual, true);
  assert.deepEqual(saved.channelHandoff.pids, [11, 12]); assert.equal(saved.channelHandoff.sharedHostPid, 9001);
  assert.deepEqual(saved.nativeConfig, { model: 'm' }, '终端接管中也留着 nativeConfig');
  assert.equal(saved.cardRunMode, undefined, '不写卡片试点标记');
  assert.equal(saved.codeagentRunMode, undefined, '不写 Lite 标记');
  assert.equal(saved.cardScope, 'a'.repeat(24), 'DSH 会话目录照留');
});

test('旧会话落盘不受影响：不出现任何结构化字段；旧试点标记照写', () => {
  store.saveSessionFile('s-old-card', { kind: 'claude', cardRunMode: 'card', cardScope: 'b'.repeat(24) });
  store.saveSessionFile('s-old-lite', { kind: 'codeagent', codeagentRunMode: 'serve', codeagentLiteFeature: true });
  store.saveSessionFile('s-plain', { kind: 'claude' });
  const card = store.loadSessionFile('s-old-card'), lite = store.loadSessionFile('s-old-lite'), plain = store.loadSessionFile('s-plain');
  assert.equal(card.cardRunMode, 'card'); assert.equal(card.cardScope, 'b'.repeat(24));
  assert.equal(lite.codeagentRunMode, 'serve'); assert.equal(lite.codeagentLiteFeature, true);
  for (const s of [card, lite, plain]) for (const k of CHANNEL_FIELDS) assert.equal(k in s, false, `${s.hubId} 不应有 ${k}`);
});
