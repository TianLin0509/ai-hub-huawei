'use strict';
// 牛皮癣提示第二轮 · 批 E（2026-12-05）：横条与警告行、发送拦截。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

test('B09 发送失败详情不再显示日志文件名，英文译文同步删除', () => {
  assert.doesNotMatch(read('renderer/renderer.js'), /note\.textContent = '已记入诊断日志/);
  assert.doesNotMatch(read('core/i18n/locales/en/frame.json'), /已记入诊断日志 window-events\.log/);
  assert.match(read('renderer/renderer.js'), /open\.textContent = '去后台看终端';/, '「去后台看终端」按钮保留');
});

test('B32 只有白名单告知类横幅 8 秒自动收起，其余常驻', () => {
  const src = read('renderer/meeting-room.js');
  const fn = src.slice(src.indexOf('function _showGcEscapeNotice'), src.indexOf('function _wakeBannerHtml'));
  assert.ok(fn.includes('if (opts.autoDismiss === true) setTimeout(() => { if (_gcSoftBanner.get(meetingId) === entry) _setGcSoftBanner(meetingId, null); }, 8000);'));
  // 群聊卡片 A 线加了单成员重发的结果告知（点了重发之后告诉用户结果，不需要再操作，同「已重新发送」一类）：
  // 已在排队 ×3（三个重发入口）、已安排重新发送（原「已重新发送」改写）、原消息回答已补回（room-state 推送的唯一 notice）。
  assert.equal((src.match(/\{ autoDismiss: true \}/g) || []).length, 13, '白名单 13 处：已复制、已作为新一轮重发、已安排重新发送、已按当前阶段重发、工作流开关、按序接力/并行讨论切换、单成员局部停止、空输入打断提示、已在排队 ×3、原消息回答已补回、已添加成员（#1363 G / #3470 / #3391）');
  assert.ok(src.includes("'接力状态待核对；请先查看对应 CLI。', view.resume ? 'info' : 'warn')"), '待核对横幅常驻（AG P1-1）');
});
