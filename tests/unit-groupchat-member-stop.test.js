'use strict';
// 负责人 #684 ③：成员运行方式关停开关（runtime.memberRunMode 写 pty / terminal / off / false / 0 / no，core/codeagent-run-mode.js
// memberRunModeOff）优先级最高——DSH、Claude 群成员也走终端，显式写了 groupChatCardMembers=true 也不放行。
// 已有的 DSH 卡片成员、Claude 结构化成员在关停时恢复：与「群聊开关显式 false」同一条路（按终端恢复、记录不改），撤掉关停后回原路。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-member-stop-'));
process.env.CLAUDE_HUB_DATA_DIR = TEMP;
delete process.env.HUB_STRUCTURED_PRIMARY;
const hubConfig = require('../core/hub-config');
const cardRunMode = require('../core/card-run-mode');
const registry = require('../core/channel/registry');

const MEMBER = { meetingId: 'm1', groupChatMember: true };
const SWITCH_ON = { dsh: true, claude: true };
function withConfig(runtime, fn) {
  fs.writeFileSync(path.join(TEMP, 'config.json'), JSON.stringify({ runtime }));
  hubConfig.clearConfigCache();
  try { return fn({ ...hubConfig.getConfig(), companyCli: true, claudeBackend: 'proxy', dshBackend: 'proxy' }); } finally { hubConfig.clearConfigCache(); }
}
const env = config => ({ switches: { claude: true }, config, cooldown: () => ({ cooling: false }) });
test.after(() => { try { fs.rmSync(TEMP, { recursive: true, force: true }); } catch { /* 稍后清 */ } });

test('#684 ③ 新建：关停开关开着时，DSH、Claude 新群成员走终端（群聊开关显式开也不放行）；各种「关」的写法都认；CodeAgent 不归这条管', () => {
  for (const off of ['pty', 'terminal', 'OFF', 'false', '0', 'no', false]) {
    withConfig({ memberRunMode: off, groupChatCardMembers: SWITCH_ON }, cfg => {
      assert.equal(cardRunMode.groupChatMembersEnabled('deepseek-acp', cfg), false, `${off}：DSH 关`);
      assert.equal(cardRunMode.groupChatMembersEnabled('claude', cfg), false, `${off}：Claude 关`);
      assert.equal(cardRunMode.groupChatCardDefault('deepseek-acp', MEMBER, cfg), null, '不注入卡片');
      assert.equal(cardRunMode.usesCardDriver('deepseek-acp', { ...MEMBER, cardRunMode: 'card' }, cfg), false, 'DSH 新成员走终端');
      assert.equal(registry.structuredEligibility('claude', MEMBER, env(cfg)).reason, 'collab', 'Claude 新成员不走结构化');
      // CodeAgent 的关停由它自己的成员卡片逻辑处理（codeagent-run-mode memberCardOpts），群聊开关这层不替它判断
      assert.equal(cardRunMode.groupChatMembersEnabled('codeagent', cfg), true);
    });
  }
  withConfig({ memberRunMode: 'card', groupChatCardMembers: SWITCH_ON }, cfg => {
    assert.equal(cardRunMode.usesCardDriver('deepseek-acp', { ...MEMBER, cardRunMode: 'card' }, cfg), true, '没关停：照常卡片');
    assert.deepEqual(registry.structuredEligibility('claude', MEMBER, env(cfg)), { ok: true });
  });
});

test('#684 ③ 恢复：已建好的 DSH 卡片成员、Claude 结构化成员在关停时按终端恢复、记录不改；撤掉关停后回到卡片 / 结构化', () => {
  const { SessionManager } = require('../core/session-manager');
  const sm = new SessionManager();
  const dsh = { ...MEMBER, cardRunMode: 'card', acpSid: 'acp-1', cardScope: 'c'.repeat(24), resumeCCSessionId: 'acp-1' };
  const claude = { ...MEMBER, channelPrimary: 'structured', resumeCCSessionId: 'cc-1' };
  withConfig({ memberRunMode: 'pty', groupChatCardMembers: SWITCH_ON, structuredPrimaryByKind: { claude: true } }, cfg => {
    assert.equal(cardRunMode.isCardSession('deepseek-acp-resume', dsh, cfg), true, 'DSH 卡片记录保留（终端沿用原卡片目录与原会话）');
    assert.equal(cardRunMode.usesCardDriver('deepseek-acp-resume', dsh, cfg), false, 'DSH 按终端跑');
    assert.equal(cardRunMode.groupChatCardGated('deepseek-acp-resume', dsh, cfg), true, '同「显式 false」的路');
    const plan = sm._channelPlan('claude-resume', claude, false);
    assert.deepEqual([plan.primary, plan.runtime, plan.reason], ['structured', 'pty', 'switch-off'], 'Claude 主通道记录不改，这次按终端');
  });
  withConfig({ memberRunMode: 'card', groupChatCardMembers: SWITCH_ON, structuredPrimaryByKind: { claude: true } }, cfg => {
    assert.equal(cardRunMode.usesCardDriver('deepseek-acp-resume', dsh, cfg), true, '撤掉关停：DSH 回卡片');
    assert.equal(sm._channelPlan('claude-resume', claude, false).runtime, 'structured', '撤掉关停：Claude 回结构化');
  });
});
