'use strict';
// 老用户 config 里没有这个键，升级后即为开：已有的终端成员沿用终端（历史不丢），新建的群成员走结构化；
// 显式写了 false 的保持关。DSH 的出厂默认另见 unit-groupchat-default-on-dsh.test.js（两家可以分开合入或撤下）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-default-claude-'));
process.env.CLAUDE_HUB_DATA_DIR = TEMP;
delete process.env.HUB_STRUCTURED_PRIMARY;
const hubConfig = require('../core/hub-config');
const cardRunMode = require('../core/card-run-mode');
const registry = require('../core/channel/registry');
const tierWake = require('../main/groupchat/tier-member-wake');

const PROXY = { companyCli: true, claudeBackend: 'proxy', dshBackend: 'proxy' };
const MEMBER = { meetingId: 'm1', groupChatMember: true };
const env = config => ({ switches: { claude: true }, config, cooldown: () => ({ cooling: false }) });
function withConfig(runtime, fn) {
  fs.writeFileSync(path.join(TEMP, 'config.json'), JSON.stringify({ runtime }));
  hubConfig.clearConfigCache();
  try { return fn(hubConfig.getConfig()); } finally { hubConfig.clearConfigCache(); }
}
test.after(() => { try { fs.rmSync(TEMP, { recursive: true, force: true }); } catch { /* 稍后清 */ } });

test('#665 Claude 默认开：没写开关 = 开（含老配置升级、写了非布尔值）；显式 false = 关', () => {
  assert.equal(cardRunMode.normalizeGroupChatSwitches(undefined).claude, true, '没写 = 开');
  assert.equal(cardRunMode.normalizeGroupChatSwitches({}).claude, true);
  assert.equal(cardRunMode.normalizeGroupChatSwitches({ claude: 'yes' }).claude, true, '非布尔值按出厂默认');
  assert.equal(cardRunMode.normalizeGroupChatSwitches({ claude: false }).claude, false, '显式 false = 关');
  // 老用户升级：config.json 的 runtime 里根本没有 groupChatCardMembers
  withConfig({ memberRunMode: 'card' }, cfg => {
    assert.equal(cfg.groupChatCardMembers.claude, true, '老配置升级后为开');
    assert.equal(cardRunMode.groupChatMembersEnabled('claude', cfg), true);
    assert.deepEqual(registry.structuredEligibility('claude', MEMBER, env({ ...PROXY, groupChatCardMembers: cfg.groupChatCardMembers })), { ok: true }, '新建群成员走结构化');
  });
  withConfig({ groupChatCardMembers: { claude: false } }, cfg => {
    assert.equal(cfg.groupChatCardMembers.claude, false, '显式 false 保持关');
    assert.equal(registry.structuredEligibility('claude', MEMBER, env({ ...PROXY, groupChatCardMembers: cfg.groupChatCardMembers })).reason, 'collab', '与改动前一样走终端');
  });
});

test('#665 Claude 升级路径：以前按终端建的群成员重启后沿用终端、原会话续上；升级后新建的结构化成员重启回结构化，Hub 重启后点名会先唤醒', () => {
  const { SessionManager } = require('../core/session-manager');
  const sm = new SessionManager();
  withConfig({ structuredPrimaryByKind: { claude: true } }, cfg => {
    const legacy = sm._channelPlan('claude-resume', { ...MEMBER, resumeCCSessionId: 'cc-old' }, false);
    assert.equal(legacy.primary, null, '老终端成员沿用终端');
    assert.notEqual(legacy.runtime, 'structured');
    // 老终端成员不算原生成员：Hub 重启后的唤醒仍按原来的路径（终端），不被新逻辑接管
    assert.equal(tierWake.nativeGroupMember({ kind: 'claude', runtimeBackend: null, agentRuntime: 'pty', ...MEMBER }, cfg), false);
    // 升级后新建的结构化成员：重启回结构化；Hub 重启休眠后点名先唤醒（624a4711b）
    const fresh = sm._channelPlan('claude-resume', { ...MEMBER, channelPrimary: 'structured', resumeCCSessionId: 'cc-new' }, false);
    assert.equal(fresh.runtime, 'structured');
    assert.equal(tierWake.nativeGroupMember({ kind: 'claude', runtimeBackend: 'claude-stream-json', channelPrimary: 'structured', ...MEMBER }, cfg), true);
  });
  withConfig({ structuredPrimaryByKind: { claude: true }, groupChatCardMembers: { claude: false } }, () => {
    const plan = sm._channelPlan('claude-resume', { ...MEMBER, channelPrimary: 'structured', resumeCCSessionId: 'cc-new' }, false);
    assert.deepEqual([plan.runtime, plan.reason], ['pty', 'switch-off'], '显式关：已有结构化成员这次按终端恢复（主通道记录不改）');
  });
});
