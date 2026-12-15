'use strict';
// Issue #2265：启动中心恢复页（和旧的恢复弹窗）搜索也按会话 ID 匹配，输前几位即可。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { filterItems } = require('../renderer/launch-f4-resume');

const item = (sessionId, title = '修一下登录页') => ({ key: `codeagent:${sessionId}`, kind: 'codeagent', title, cwd: 'D:\work', model: 'glm', mtime: Date.now(), raw: { sessionId } });

test('#2265 恢复页搜索按会话 ID 前几位能搜到，大小写不敏感', () => {
  const items = [item('abc123-def'), item('zzz999')];
  assert.deepEqual(filterItems(items, { query: 'abc1' }).map(i => i.raw.sessionId), ['abc123-def']);
  assert.deepEqual(filterItems(items, { query: 'ABC123' }).map(i => i.raw.sessionId), ['abc123-def']);
  assert.deepEqual(filterItems(items, { query: '登录页' }).length, 2, '原来按提问搜照常');
});

test('#2265 搜索框提示写明能按会话 ID 搜，旧恢复弹窗也匹配会话 ID', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'launch-f4-resume.js'), 'utf8');
  assert.ok(src.includes('placeholder="按提问、文件夹、模型或会话 ID 搜索…"'));
  const en = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'core', 'i18n', 'locales', 'en', 'launch-f34.json'), 'utf8'));
  assert.ok(en['按提问、文件夹、模型或会话 ID 搜索…']);
  const modal = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'past-session-modals.js'), 'utf8');
  assert.ok(modal.includes("(it.sessionId || '')"), '旧恢复弹窗的搜索也带会话 ID');
});
