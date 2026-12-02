'use strict';
// 注册表：家族表、开关归一化（非 true 一律 false）、准入 structuredEligibility（设计 v2 §2.1、§2.2）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const registry = require('../core/channel/registry');
const { EXCLUDED_PURPOSES } = require('../core/codeagent-run-mode');

const ON = { claude: true, codeagent: true, dsh: true };
const PROXY = { companyCli: true, claudeBackend: 'proxy', dshBackend: 'proxy' };
const env = (extra = {}) => ({ switches: ON, config: PROXY, cooldown: () => ({ cooling: false }), ...extra });

test('家族表：claude / codeagent / dsh（deepseek-acp），不含 Codex 与 Antigravity', () => {
  assert.deepEqual(registry.FAMILIES, ['claude', 'codeagent', 'dsh']);
  assert.equal(registry.channelFamily('claude-resume'), 'claude');
  assert.equal(registry.channelFamily('codeagent'), 'codeagent');
  assert.equal(registry.channelFamily('deepseek-acp'), 'dsh');
  for (const k of ['codex', 'gemini', 'deepseek-claude', 'powershell', '', null]) assert.equal(registry.channelFamily(k), null, String(k));
  assert.deepEqual(registry.ADAPTER_FILE, { claude: 'claude', codeagent: 'codeagent', dsh: 'dsh' });
});

test('开关：默认全关；只有严格 true 才算开（字符串、1、旧全局布尔一律 false）', () => {
  assert.deepEqual(registry.STRUCTURED_DEFAULTS, { claude: false, codeagent: false, dsh: false });
  assert.deepEqual(registry.normalizeStructuredSwitches(undefined), { claude: false, codeagent: false, dsh: false });
  assert.deepEqual(registry.normalizeStructuredSwitches({ claude: 'true', codeagent: 1, dsh: true, codex: true }), { claude: false, codeagent: false, dsh: true });
  assert.deepEqual(registry.normalizeStructuredSwitches(true), { claude: false, codeagent: false, dsh: false });
  assert.equal(registry.structuredEnabledFor('claude', true), false, '不搬旧全局布尔');
  assert.equal(registry.structuredEnabledFor('claude', { claude: 'yes' }), false);
  assert.equal(registry.structuredEnabledFor('claude', { claude: true }), true);
  assert.equal(registry.structuredEnabledFor('deepseek-acp', { dsh: true }), true);
  assert.equal(registry.structuredEnabledFor('codex', { codex: true }), false);
});

test('不搬全局 structuredPrimary 开关与 HUB_STRUCTURED_PRIMARY 环境变量', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'channel', 'registry.js'), 'utf8');
  assert.ok(!/HUB_STRUCTURED_PRIMARY/.test(src));
  assert.ok(!/runtime\.structuredPrimary\b(?!ByKind)/.test(src));
  const prev = process.env.HUB_STRUCTURED_PRIMARY;
  process.env.HUB_STRUCTURED_PRIMARY = '1';
  try { assert.equal(registry.structuredEligibility('claude', {}, env({ switches: {} })).ok, false); }
  finally { if (prev === undefined) delete process.env.HUB_STRUCTURED_PRIMARY; else process.env.HUB_STRUCTURED_PRIMARY = prev; }
});

test('准入：新建、单独、开关开、线路对 → 可以', () => {
  assert.deepEqual(registry.structuredEligibility('claude', {}, env()), { ok: true });
  assert.deepEqual(registry.structuredEligibility('deepseek-acp', {}, env()), { ok: true });
  assert.deepEqual(registry.structuredEligibility('codeagent', {}, env()), { ok: true });
});

test('准入：开关关 / 不支持的种类 / 恢复已有会话', () => {
  assert.equal(registry.structuredEligibility('claude', {}, env({ switches: { claude: false } })).reason, 'switch-off');
  assert.equal(registry.structuredEligibility('claude', {}, {}).reason, 'switch-off', '没给开关 = 全关');
  assert.equal(registry.structuredEligibility('codex', {}, env()).reason, 'not-supported');
  assert.equal(registry.structuredEligibility('claude-resume', {}, env()).reason, 'not-new');
  assert.equal(registry.structuredEligibility('claude', { resumeCCSessionId: 'x' }, env()).reason, 'not-new');
  assert.equal(registry.structuredEligibility('deepseek-acp', { acpSid: 'x' }, env()).reason, 'not-new');
});

test('准入：组队、群聊、成员、恢复选择器、继续上次一律排除', () => {
  for (const k of ['teamId', 'teamRole', 'meetingId', 'hubTeamMember', 'resumePicker', 'useContinue']) {
    for (const kind of ['claude', 'codeagent', 'deepseek-acp']) {
      assert.equal(registry.structuredEligibility(kind, { [k]: 'x' }, env()).reason, 'collab', `${kind} ${k}`);
    }
  }
});

test('准入：排除清单引用 codeagent-run-mode.EXCLUDED_PURPOSES（不复制）', () => {
  assert.ok(EXCLUDED_PURPOSES.size > 0);
  for (const purpose of EXCLUDED_PURPOSES) {
    assert.equal(registry.structuredEligibility('claude', { purpose }, env()).reason, 'excluded-purpose', purpose);
  }
  assert.ok(registry.structuredEligibility('claude', { purpose: 'normal' }, env()).ok);
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'channel', 'registry.js'), 'utf8');
  assert.match(src, /require\('\.\.\/codeagent-run-mode'\)/);
  assert.ok(!/company-assistant|hub-assistant|avatar-agent/.test(src), '清单不复制进注册表');
});

test('准入：功能会话选了 CodeAgent-Lite（codeagentLiteFeature）留给原有 Lite 放行路径', () => {
  assert.equal(registry.structuredEligibility('codeagent', { codeagentLiteFeature: true }, env()).reason, 'lite-feature');
  const runMode = require('../core/codeagent-run-mode');
  assert.equal(runMode.usesServeRuntime('codeagent', { codeagentRunMode: 'serve', codeagentLiteFeature: true, purpose: 'company-ai' }), true, 'Lite 放行不受影响');
});

test('准入：Claude / DSH 线路规则引用 card-run-mode（要 companyCli、反代线路，带 API 配置排除）', () => {
  assert.equal(registry.structuredEligibility('claude', {}, env({ config: { ...PROXY, companyCli: false } })).reason, 'route');
  assert.equal(registry.structuredEligibility('claude', {}, env({ config: { ...PROXY, claudeBackend: 'direct' } })).reason, 'route');
  assert.equal(registry.structuredEligibility('deepseek-acp', {}, env({ config: { ...PROXY, dshBackend: 'api' } })).reason, 'route');
  assert.equal(registry.structuredEligibility('claude', { cliApiProfileId: 'p1' }, env()).reason, 'route');
  assert.ok(registry.structuredEligibility('codeagent', {}, env({ config: {} })).ok, 'CodeAgent 不走卡片线路规则');
});

test('准入：CodeAgent 账号在冷却期 → 新会话直接 PTY（只读冷却，不记账）', () => {
  let asked = null;
  const r = registry.structuredEligibility('codeagent', {}, env({ codeagentConfigDir: 'D:/x', cooldown: dir => { asked = dir; return { cooling: true }; } }));
  assert.equal(r.reason, 'cooldown'); assert.equal(asked, 'D:/x');
  const fallback = require('../core/codeagent-serve-fallback');
  fallback.resetForTest();
  assert.ok(registry.structuredEligibility('codeagent', {}, { switches: ON, config: {}, codeagentConfigDir: 'D:/y' }).ok, '真实冷却账本为空 → 可以');
  fallback.recordFailure('D:/y', '测试');
  assert.equal(registry.structuredEligibility('codeagent', {}, { switches: ON, config: {}, codeagentConfigDir: 'D:/y' }).reason, 'cooldown');
  fallback.resetForTest();
});

test('准入：适配器自己的补充判定（拒绝或抛错都按不走结构化，保守）', () => {
  registry.registerAdapter('claude', { ...registry.noopAdapter('claude'), structuredEligibility: () => ({ ok: false, reason: '版本太旧' }) });
  try {
    const r = registry.structuredEligibility('claude', {}, env());
    assert.equal(r.reason, 'adapter'); assert.equal(r.detail, '版本太旧');
    registry.registerAdapter('claude', { ...registry.noopAdapter('claude'), structuredEligibility: () => { throw new Error('boom'); } });
    assert.equal(registry.structuredEligibility('claude', {}, env()).ok, false);
  } finally { registry.resetRegistry(); }
});

test('noop 适配器：三家原生 id 字段与 forceStop 缺省委托控制器', async () => {
  assert.equal(registry.noopAdapter('claude').nativeId({ ccSessionId: 'c1' }), 'c1');
  assert.equal(registry.noopAdapter('codeagent').nativeId({ acpSid: 'a1', ccSessionId: 'c1' }), 'a1');
  assert.equal(registry.noopAdapter('dsh').nativeId({ acpSid: 'd1' }), 'd1');
  const a = registry.noopAdapter('dsh');
  assert.equal(a.sharedHost, false, 'noop 本身不声明共享（由真实适配器声明）');
  let called = null;
  const r = await a.forceStop({ defaultForceStop: o => { called = o; return { sourceConfirmedStopped: true }; } }, { from: 'structured' });
  assert.deepEqual(called, { from: 'structured' }); assert.equal(r.sourceConfirmedStopped, true);
});
