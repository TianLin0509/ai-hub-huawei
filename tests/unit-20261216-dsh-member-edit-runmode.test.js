'use strict';
// DSH 群成员默认改走卡片后（快审 P1，12-16）：老用户升级前按默认建的 DSH 终端成员，升级后仍走终端；
// 打开该成员「详细配置」时，运行方式要如实显示「终端模式（PTY）」，不能按新建成员的出厂默认显示「跟随设置（当前：卡片模式）」。
// 会话记录字段形态取自 core/session-manager.js（get-sessions 给 DSH 带 cardRunMode: 'card' | 'pty'、cardTerminal、cardFallback）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const detailModal = require('../renderer/member-detail-modal');

test('已有 DSH 成员的实际运行方式：终端 / 卡片 / 卡片已退回终端 / 读不到记录', () => {
  assert.equal(typeof detailModal.liveCardRunMode, 'function', '编辑已有成员要能读出实际运行方式');
  assert.equal(detailModal.liveCardRunMode({ kind: 'deepseek-acp', cardRunMode: 'pty', cardTerminal: false, cardFallback: false }), 'pty', '升级前建的终端成员：显示终端');
  assert.equal(detailModal.liveCardRunMode({ kind: 'deepseek-acp', cardRunMode: 'card', cardTerminal: false, cardFallback: false }), 'card');
  assert.equal(detailModal.liveCardRunMode({ kind: 'deepseek-acp', cardRunMode: 'card', cardTerminal: true, cardFallback: false }), 'pty', '卡片被挡回终端');
  assert.equal(detailModal.liveCardRunMode({ kind: 'deepseek-acp', cardRunMode: 'card', cardTerminal: false, cardFallback: true }), 'pty', '卡片已回落终端');
  assert.equal(detailModal.liveCardRunMode(null), '', '读不到会话不臆断');
  assert.equal(detailModal.liveCardRunMode({ kind: 'deepseek-acp' }), '', '旧记录没有字段不臆断');
});

test('编辑已有 DSH 成员时用实际运行方式填详细配置（不再落到「跟随设置」的出厂默认）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'meeting-create-modal.js'), 'utf8');
  const at = src.indexOf('async function _editMemberDetail(');
  assert.ok(at > 0);
  const body = src.slice(at, src.indexOf('\n}\n', at));
  assert.match(body, /kind === 'deepseek-acp'[^\n]*liveCardRunMode\(live\)/);
  assert.match(body, /if \(actualRun\) detail\.cardRunMode = actualRun;/);
});
