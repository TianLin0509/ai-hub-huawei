'use strict';
// 注册表：家族表、开关归一化（显式布尔为准，没存过按默认值）、准入 structuredEligibility（设计 v2 §2.1、§2.2）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const registry = require('../core/channel/registry');
const { EXCLUDED_PURPOSES } = require('../core/codeagent-run-mode');

const ON = { claude: true, codeagent: true, dsh: true, codex: true, kimi: true };
const PROXY = { companyCli: true, claudeBackend: 'proxy', dshBackend: 'proxy', codexBackend: 'proxy' };
const env = (extra = {}) => ({ switches: ON, config: PROXY, cooldown: () => ({ cooling: false }), ...extra });

test('家族表：claude / codeagent / dsh（deepseek-acp）/ codex，不含 Antigravity', () => {
  assert.deepEqual(registry.FAMILIES, ['claude', 'codeagent', 'dsh', 'codex', 'opencode', 'kimi', 'pi', 'qwen', 'glm']);  // 末尾是 ACP 卡片一族（core/acp-cli-families.js；glm 是公司版 ZCode）
  assert.equal(registry.channelFamily('claude-resume'), 'claude');
  assert.equal(registry.channelFamily('codeagent'), 'codeagent');
  assert.equal(registry.channelFamily('deepseek-acp'), 'dsh');
  assert.equal(registry.channelFamily('codex-resume'), 'codex');
  for (const k of ['gemini', 'deepseek-claude', 'powershell', '', null]) assert.equal(registry.channelFamily(k), null, String(k));
  assert.deepEqual(registry.ADAPTER_FILE, { claude: 'claude', codeagent: 'codeagent', dsh: 'dsh', codex: 'codex', opencode: 'acp-cli', kimi: 'acp-cli', pi: 'acp-cli', qwen: 'acp-cli', glm: 'acp-cli' });
});

test('开关：Claude / DSH / Codex 默认开、CodeAgent 默认关；显式布尔为准（手动关掉的 false 生效），非布尔按默认值', () => {
  const DEF = { claude: true, codeagent: false, dsh: true, codex: true, opencode: true, kimi: true, pi: true, qwen: true, glm: true };
  assert.deepEqual(registry.STRUCTURED_DEFAULTS, DEF);
  assert.deepEqual(registry.normalizeStructuredSwitches(undefined), DEF);
  assert.deepEqual(registry.normalizeStructuredSwitches({}), DEF);
  assert.deepEqual(registry.normalizeStructuredSwitches({ claude: 'true', codeagent: 1, dsh: false, codex: false }), { claude: true, codeagent: false, dsh: false, codex: false, opencode: true, kimi: true, pi: true, qwen: true, glm: true });
  assert.deepEqual(registry.normalizeStructuredSwitches({ claude: false, codeagent: true }), { claude: false, codeagent: true, dsh: true, codex: true, opencode: true, kimi: true, pi: true, qwen: true, glm: true });
  assert.deepEqual(registry.normalizeStructuredSwitches(true), DEF, '旧全局布尔不搬，按默认值');
  assert.equal(registry.structuredEnabledFor('claude', true), true, '不搬旧全局布尔：按默认值');
  assert.equal(registry.structuredEnabledFor('claude', { claude: 'yes' }), true, '非布尔按默认值');
  assert.equal(registry.structuredEnabledFor('claude', { claude: false }), false, '用户手动关掉');
  assert.equal(registry.structuredEnabledFor('codeagent', {}), false);
  assert.equal(registry.structuredEnabledFor('deepseek-acp', { dsh: true }), true);
  assert.equal(registry.structuredEnabledFor('codex', {}), true);
  assert.equal(registry.structuredEnabledFor('codex', { codex: false }), false);
});

test('不搬全局 structuredPrimary 开关与 HUB_STRUCTURED_PRIMARY 环境变量', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'channel', 'registry.js'), 'utf8');
  assert.ok(!/HUB_STRUCTURED_PRIMARY/.test(src));
  assert.ok(!/runtime\.structuredPrimary\b(?!ByKind)/.test(src));
  const prev = process.env.HUB_STRUCTURED_PRIMARY;
  process.env.HUB_STRUCTURED_PRIMARY = '1';
  try { assert.equal(registry.structuredEligibility('claude', {}, env({ switches: { claude: false } })).ok, false); }
  finally { if (prev === undefined) delete process.env.HUB_STRUCTURED_PRIMARY; else process.env.HUB_STRUCTURED_PRIMARY = prev; }
});

test('准入：新建、单独、开关开、线路对 → 可以', () => {
  assert.deepEqual(registry.structuredEligibility('claude', {}, env()), { ok: true });
  assert.deepEqual(registry.structuredEligibility('deepseek-acp', {}, env()), { ok: true });
  assert.deepEqual(registry.structuredEligibility('codeagent', {}, env()), { ok: true });
});

test('准入：开关关 / 不支持的种类 / 恢复已有会话', () => {
  assert.equal(registry.structuredEligibility('claude', {}, env({ switches: { claude: false } })).reason, 'switch-off');
  assert.equal(registry.structuredEligibility('deepseek-acp', {}, env({ switches: { dsh: false } })).reason, 'switch-off');
  assert.equal(registry.structuredEligibility('codex', {}, env({ switches: { codex: false } })).reason, 'switch-off');
  assert.equal(registry.structuredEligibility('codeagent', {}, {}).reason, 'switch-off', '没给开关 = 按默认值（CodeAgent 默认关）');
  assert.equal(registry.structuredEligibility('claude', {}, {}).reason, 'route', '没给开关 = 按默认值（Claude 默认开），没有公司线路配置 → 线路不准入');
  assert.equal(registry.structuredEligibility('gemini', {}, env()).reason, 'not-supported');
  assert.equal(registry.structuredEligibility('claude-resume', {}, env()).reason, 'not-new');
  assert.equal(registry.structuredEligibility('claude', { resumeCCSessionId: 'x' }, env()).reason, 'not-new');
  assert.equal(registry.structuredEligibility('deepseek-acp', { acpSid: 'x' }, env()).reason, 'not-new');
});

test('准入：组队、成员、恢复选择器、继续上次一律排除', () => {
  for (const k of ['teamId', 'teamRole', 'hubTeamMember', 'resumePicker', 'useContinue']) {
    for (const kind of ['claude', 'codeagent', 'deepseek-acp']) {
      assert.equal(registry.structuredEligibility(kind, { [k]: 'x' }, env()).reason, 'collab', `${kind} ${k}`);
      assert.equal(registry.structuredEligibility(kind, { meetingId: 'm', groupChatMember: true, [k]: 'x' }, env()).reason, 'collab', `群聊 + ${kind} ${k}`);
    }
  }
});

// 2026-12-06 放开群聊：Claude 结构化进程按会话各一个、群聊成员不带组队身份，群聊派发按原生 Claude 等本轮最终回答；
test('准入：群聊只对 Claude 放行（发版开关开时），CodeAgent / DSH 仍排除', () => {
  const gc = { config: { ...PROXY, groupChatCardMembers: { claude: true } } };
  assert.deepEqual(registry.structuredEligibility('claude', { meetingId: 'm', groupChatMember: true }, env(gc)), { ok: true });
  // 发版开关关（显式写 false）：群聊 Claude 成员与改动前一样不走结构化
  assert.equal(registry.structuredEligibility('claude', { meetingId: 'm', groupChatMember: true }, env({ config: { ...PROXY, groupChatCardMembers: { dsh: false, claude: false } } })).reason, 'collab');
  assert.equal(registry.structuredEligibility('codeagent', { meetingId: 'm', groupChatMember: true }, env()).reason, 'collab');
  assert.equal(registry.structuredEligibility('deepseek-acp', { meetingId: 'm', groupChatMember: true }, env()).reason, 'collab');
  assert.deepEqual([...registry.GROUP_CHAT_FAMILIES], ['claude']);
  // 群聊放行不越过其他闸门：开关关、线路不对、恢复已有会话照旧
  assert.equal(registry.structuredEligibility('claude', { meetingId: 'm', groupChatMember: true }, env({ switches: { claude: false } })).reason, 'switch-off');
  assert.equal(registry.structuredEligibility('claude', { meetingId: 'm', groupChatMember: true }, env({ config: { groupChatCardMembers: { claude: true } } })).reason, 'route');
  assert.equal(registry.structuredEligibility('claude', { meetingId: 'm', groupChatMember: true, resumeCCSessionId: 'x' }, env(gc)).reason, 'not-new');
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

test('准入：Claude / DSH / Codex 线路规则 structuredRouteAllowed（公司版下反代、网关、自有接口、命名 API 账号、本机配置都放行）', () => {
  assert.equal(registry.structuredEligibility('claude', {}, env({ config: { ...PROXY, companyCli: false } })).reason, 'route', '非公司版不走结构化');
  assert.equal(registry.structuredEligibility('codex', {}, env({ config: { ...PROXY, companyCli: false } })).reason, 'route');
  assert.equal(registry.structuredEligibility('claude', {}, env({ config: { ...PROXY, claudeBackend: 'direct' } })).reason, 'route', '未知线路不放行');
  for (const backend of ['proxy', 'api', 'local']) {
    assert.ok(registry.structuredEligibility('claude', {}, env({ config: { ...PROXY, claudeBackend: backend } })).ok, 'claude ' + backend);
    if (backend !== 'local') assert.ok(registry.structuredEligibility('deepseek-acp', {}, env({ config: { ...PROXY, dshBackend: backend } })).ok, 'dsh ' + backend);
    assert.ok(registry.structuredEligibility('codex', {}, env({ config: { ...PROXY, codexBackend: backend } })).ok, 'codex ' + backend);
  }
  assert.equal(registry.structuredEligibility('deepseek-acp', {}, env({ config: { ...PROXY, dshBackend: 'local' } })).reason, 'route', 'DSH 没配接口不放行');
  assert.ok(registry.structuredEligibility('claude', { cliApiProfileId: 'p1' }, env()).ok, '命名 API 账号放行');
  assert.ok(registry.structuredEligibility('codex', { cliApiProfileId: 'p1', companyGatewayId: 'g2' }, env({ config: { ...PROXY, codexBackend: 'direct' } })).ok);
  assert.equal(registry.structuredEligibility('codex', { webRoute: true }, env()).reason, 'route', '网页容器线路不放行');
  assert.equal(registry.structuredRouteAllowed('codeagent', PROXY, {}), false, 'CodeAgent 不走这套线路规则');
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
