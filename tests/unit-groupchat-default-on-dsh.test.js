'use strict';
// 发版翻默认（负责人 #665 ②）：DSH 群聊成员走卡片的开关出厂默认开——没写 = 开，显式写 false = 关。
// 老用户 config 里没有这个键，升级后即为开：已有的终端成员沿用终端（历史不丢），新建的群成员按卡片默认（跟随结构化开关）走卡片；
// 显式写了 false 的保持关。Claude 的出厂默认另见 unit-groupchat-default-on-claude.test.js（两家可以分开合入或撤下）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-default-dsh-'));
process.env.CLAUDE_HUB_DATA_DIR = TEMP;
delete process.env.HUB_STRUCTURED_PRIMARY;
const hubConfig = require('../core/hub-config');
const cardRunMode = require('../core/card-run-mode');
const tierWake = require('../main/groupchat/tier-member-wake');

const MEMBER = { meetingId: 'm1', groupChatMember: true };
function withConfig(runtime, fn) {
  fs.writeFileSync(path.join(TEMP, 'config.json'), JSON.stringify({ runtime }));
  hubConfig.clearConfigCache();
  try { return fn({ ...hubConfig.getConfig(), companyCli: true, dshBackend: 'proxy' }); } finally { hubConfig.clearConfigCache(); }
}
test.after(() => { try { fs.rmSync(TEMP, { recursive: true, force: true }); } catch { /* 稍后清 */ } });

test('#665 DSH 默认开：没写开关 = 开（含老配置升级、写了非布尔值），新建群成员默认卡片；显式 false = 关', () => {
  assert.equal(cardRunMode.normalizeGroupChatSwitches(undefined).dsh, true, '没写 = 开');
  assert.equal(cardRunMode.normalizeGroupChatSwitches({ dsh: 1 }).dsh, true, '非布尔值按出厂默认');
  assert.equal(cardRunMode.normalizeGroupChatSwitches({ dsh: false }).dsh, false, '显式 false = 关');
  // 老用户升级：runtime 里没有 groupChatCardMembers，也没写过 cardRunModes
  withConfig({ memberRunMode: 'card' }, cfg => {
    assert.equal(cfg.groupChatCardMembers.dsh, true, '老配置升级后为开');
    assert.equal(cardRunMode.groupChatCardDefault('deepseek-acp', MEMBER, cfg), 'card', '新建群成员默认卡片（跟随结构化出厂开）');
    assert.equal(cardRunMode.usesCardDriver('deepseek-acp', { ...MEMBER, cardRunMode: 'card' }, cfg), true);
  });
  withConfig({ groupChatCardMembers: { dsh: false } }, cfg => {
    assert.equal(cfg.groupChatCardMembers.dsh, false, '显式 false 保持关');
    assert.equal(cardRunMode.groupChatCardDefault('deepseek-acp', MEMBER, cfg), null, '不注入卡片');
    assert.equal(cardRunMode.usesCardDriver('deepseek-acp', { ...MEMBER, cardRunMode: 'card' }, cfg), false, '与改动前一样走终端');
  });
});

test('#665 DSH 升级路径：以前按终端建的群成员重启后沿用终端（不注入卡片、不换目录）；升级后新建的卡片成员 Hub 重启后点名会先唤醒', () => {
  withConfig({}, cfg => {
    // 升级前建的终端成员：恢复 / 重启带着原会话 id，记录里没有 cardRunMode
    const legacy = { ...MEMBER, id: 'hub-old', resumeCCSessionId: 'dsh-old' };
    assert.equal(cardRunMode.groupChatCardDefault('deepseek-acp-resume', legacy, cfg), null, '恢复不注入卡片偏好');
    assert.equal(cardRunMode.isCardSession('deepseek-acp-resume', legacy, cfg), false, '仍是终端会话，家目录与历史不变');
    assert.equal(cardRunMode.usesCardDriver('deepseek-acp-resume', legacy, cfg), false);
    assert.equal(tierWake.nativeGroupMember({ kind: 'deepseek-acp', runtimeBackend: null, agentRuntime: 'pty', ...MEMBER }, cfg), false, '终端成员不被新唤醒逻辑接管');
    // 升级后新建的卡片成员：Hub 重启休眠后点名先唤醒（624a4711b）
    assert.equal(tierWake.nativeGroupMember({ kind: 'deepseek-acp', runtimeBackend: 'acp', cardRunMode: 'card', ...MEMBER }, cfg), true);
  });
});
