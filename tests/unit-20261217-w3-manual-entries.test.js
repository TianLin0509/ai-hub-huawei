'use strict';
// 「手动登录」各入口（复审 Codex P0-1 / P1-3 / P1-4 / 已知限制）：
// - 考勤、门户、技能广场、社区、启动中心、报错卡都走共用的 w3-manual-login：不直接拿 IPC 回复覆盖状态，真正打开前不说「已在默认浏览器打开」；
// - 新手领取失败、首页卡片、会议室预订失败（w3 未登录）都有「手动登录」；会议室的手动登录只登录、不新开预订重试授权。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const src = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8').replace(/\r\n/g, '\n');
const ENTRIES = ['renderer/company-assistant-page.js', 'renderer/company-attendance-page.js', 'renderer/community-square.js',
  'renderer/skill-plaza-page.js', 'renderer/hub-error-card.js', 'renderer/launch-f1-conn.js'];

test('各入口不再直接 invoke w3-login:manual（不用旧回复覆盖推送状态），也不在打开前说已打开', () => {
  for (const rel of ENTRIES) {
    const s = src(rel);
    assert.doesNotMatch(s, /invoke\('w3-login:manual'\)/, rel + ' 应改走 w3-manual-login');
    assert.match(s, /require\('\.\/w3-manual-login'\)/, rel + ' 复用共用流程');
    assert.doesNotMatch(s, /'已在默认浏览器打开[^']*'/, rel + ' 不提前说已打开');
  }
});

test('门户、考勤：手动登录的终态以推送 / 最新 status 为准', () => {
  const ca = src('renderer/company-assistant-page.js');
  const branch = ca.slice(ca.indexOf("if (what === 'w3manual')"), ca.indexOf('if (w3ui.busy) return;'));
  assert.doesNotMatch(branch, /w3ui\.w3 = r\b/);
  assert.match(branch, /if \(!info\.synthetic && s\) w3ui\.w3 = s;/);
  const att = src('renderer/company-attendance-page.js');
  const ab = att.slice(att.indexOf("if (name === 'w3manual')"), att.indexOf("if (name === 'login')"));
  assert.doesNotMatch(ab, /w3 = r\b/);
  assert.match(ab, /if \(!info\.synthetic && s\) w3 = s;/);
});

test('新手领取失败（没登录 / 已暂停）给「手动登录」', () => {
  const ui = require('../renderer/onboarding');
  for (const code of ['needs_login', 'w3_paused']) {
    const fix = ui.claimFixes(code).find(f => f.act === 'w3-manual');
    assert.ok(fix, code + ' 有手动登录');
    assert.equal(fix.label, '手动登录');
    assert.equal(fix.alt, true, '次要样式');
  }
  assert.ok(!ui.claimFixes('key_failed').some(f => f.act === 'w3-manual'), '不是 w3 登录失败不给');
  const ob = src('renderer/onboarding.js');
  assert.match(ob, /if \(act === 'w3-manual'\) \{/, '有处理');
});

test('首页卡片：w3 登录失败时有「手动登录」，其他失败没有', () => {
  const hint = require('../renderer/home-connect-hint');
  const failed = hint.hintHtml({ mode: 'api-key' }, { collapsed: true, claim: { available: true, error: 'x', code: 'needs_login' } });
  assert.match(failed, /data-home-connect="w3-manual">手动登录</);
  const other = hint.hintHtml({ mode: 'api-key' }, { collapsed: true, claim: { available: true, error: 'x', code: 'key_failed' } });
  assert.doesNotMatch(other, /w3-manual/);
  const note = hint.hintHtml({ mode: 'api-key' }, { collapsed: true, claim: { available: true, error: 'x', manualNote: '正在打开登录页…', code: 'needs_login' } });
  assert.match(note, /正在打开登录页…/, '手动登录进度写在这一行');
  assert.match(src('renderer/home-connect-hint.js'), /if \(action === 'w3-manual'\) \{/);
});

test('会议室：w3 未登录、预订没成功时「登录 w3 并重试」旁有「手动登录」；手动登录只登录，不新开预订重试', () => {
  const s = src('renderer/company-rooms-page.js');
  assert.match(s, /button\('login-w3', w3\.retryable \? '登录 w3 并重试' : '登录 w3', 'pri', 'cr-btn-sm'\) \+ button\('w3-manual', '手动登录', 'sec', 'cr-btn-sm'\)/);
  const start = s.indexOf("if (op === 'w3-manual') {");
  assert.ok(start > 0);
  const branch = s.slice(start, s.indexOf("if (op === 'plan')", start));
  assert.doesNotMatch(branch, /room-w3-login|room-command|retry: true/, '不经会议室预订重试');
  assert.match(branch, /w3-manual-login/);
  assert.ok(start < s.indexOf('if (busy &&'), '不受 busy 限制');
});
