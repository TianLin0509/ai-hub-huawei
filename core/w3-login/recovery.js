'use strict';

// 只接受固定类别和数字。反馈重新校验磁盘内容，不传原始日志或调用方提供的字符串。
const fs = require('fs');
const path = require('path');
const reasons = new Set(['准备超时', '超期回收', '进程退出', '进程已换', '让出名额', '操作超时', '重建通道', '关闭恢复', '锁已易主', '管道恢复', '启动进程交接', '其他原因断开']);
const owners = new Set(['帖子', '门户', '考勤', '登录', '检查', '读取', '提交', '关闭', '退出', '后台']);
const file = dir => path.join(dir, 'logs', 'w3-recovery.log');
function category(name) {
  if (['帖子取数', 'edge-page', 'forum'].includes(name)) return '帖子';
  if (['门户待办取数', 'portal'].includes(name)) return '门户';
  if (['考勤取数', '园区门禁取数', 'attendance'].includes(name)) return '考勤';
  if (['w3 登录窗口', 'w3 登录确认'].includes(name)) return '登录';
  return owners.has(name) ? name : '后台';
}
function record(dir, reason, owner, elapsed, operation = '') {
  if (!dir || !reasons.has(reason)) return;
  const row = { at: Date.now(), reason, owner: category(owner), ms: Math.max(0, Math.round(elapsed) || 0) };
  if (owners.has(operation)) row.operation = operation;
  try { require('../log-rotate').appendRotating(file(dir), JSON.stringify(row) + '\n', { maxBytes: 65536 }); } catch { /* 日志失败不影响登录 */ }
}
function feedbackSummary({ dataDir, fsModule = fs }) {
  if (!dataDir) return '';
  const rows = [];
  try {
    const lines = fsModule.readFileSync(file(dataDir), 'utf8').split('\n');
    for (let i = lines.length - 1; i >= 0 && rows.length < 3; i--) {
      try {
        const { at, reason, owner, ms, operation } = JSON.parse(lines[i]);
        if (!Number.isSafeInteger(at) || !reasons.has(reason) || !owners.has(owner) || !Number.isSafeInteger(ms) || ms < 0) continue;
        const op = owners.has(operation) && operation !== owner ? '/' + operation : '';
        rows.push(new Date(at).toISOString() + ' ' + owner + op + ' ' + reason + ' ' + ms + 'ms');
      } catch { /* 跳过不完整的行 */ }
    }
  } catch { /* 尚无记录 */ }
  return rows.join('，');
}
module.exports = { record, feedbackSummary, category };
