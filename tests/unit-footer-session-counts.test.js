'use strict';
// 底栏会话胶囊（2026-11-27 底栏 B 版）：数字与主页概览同一口径，休眠、隐藏、投研席位不进运行中 / 等你；为 0 变淡不隐藏。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { buildHomeSnapshot } = require('../renderer/home-workbench.js');
const { footerSessionCounts, sessionCapsuleHtml, capsuleTitles } = require('../renderer/footer-session-counts.js');

const ROOT = path.join(__dirname, '..');
const NOW = Date.now();
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
const S = (id, extra) => [id, { id, kind: 'claude', title: id, lastMessageTime: NOW - 1000, ...extra }];

function fixture() {
  const sessions = new Map([
    S('run-a', { status: 'running', runStartedAt: NOW - 42 * 60_000 }),
    S('run-b', { status: 'running', runStartedAt: NOW - 5 * 60_000 }),
    S('wait', { status: 'waiting', attentionState: 'needs-input', title: '对齐负责人' }),
    S('unread', { status: 'idle', unreadCount: 2 }),
    S('idle', { status: 'idle' }),
    S('dormant-run', { status: 'dormant' }),
    S('hidden-run', { status: 'running', hiddenFromSidebar: true }),
    S('xr-run', { status: 'running', purpose: 'xresearch-research' }),
    S('m1', { status: 'running', meetingId: 'g1', runStartedAt: NOW - 60_000 }),
  ]);
  const meetings = { g1: { id: 'g1', title: '群聊', status: 'idle', groupChat: true, subSessions: ['m1'], lastMessageTime: NOW - 500 } };
  return { sessions, meetings };
}

test('三个数与主页概览（buildHomeSnapshot）一致', () => {
  const { sessions, meetings } = fixture();
  const snap = buildHomeSnapshot({ sessions, meetings, now: NOW });
  const c = footerSessionCounts({ sessions, meetings, now: NOW });
  // 主页「运行中」含隐藏子任务；底栏「运行」不含（只写进悬停），两者相加一致（Issue #181）
  assert.equal(c.running + c.runningSubTasks, snap.lanes.running.length);
  assert.equal(c.waiting, snap.lanes.waiting.length);
  assert.equal(c.unread, snap.metrics.unread);
  assert.equal(c.total, snap.items.filter(item => !item.dormant).length);
});

test('休眠、隐藏、投研席位不算底栏「运行」（与会话数同一口径）；隐藏子任务只写进悬停（Issue #181）；群聊成员并到群聊那一条', () => {
  const { sessions, meetings } = fixture();
  const c = footerSessionCounts({ sessions, meetings, now: NOW });
  // run-a、run-b，以及成员在跑的群聊 g1；隐藏的 hidden-run 只算子任务
  assert.equal(c.running, 3);
  assert.equal(c.runningSubTasks, 1);
  assert.match(capsuleTitles(c).running, /另有子任务 1/);
  assert.ok(c.running <= c.total, '运行数不超过会话数');
  assert.equal(c.waiting, 1);
  assert.equal(c.unread, 1);
  // 不含休眠：run-a run-b wait unread idle g1
  assert.equal(c.total, 6);
  assert.equal(c.firstWaitingTitle, '对齐负责人');
  assert.equal(c.longestRunMs, 42 * 60_000);
});

test('胶囊：四段按钮带悬停说明；为 0 的段变淡但不隐藏', () => {
  const html = sessionCapsuleHtml({ total: 4, running: 2, waiting: 0, unread: 1, firstWaitingTitle: '', longestRunMs: 0 }, esc);
  for (const key of ['total', 'running', 'waiting', 'unread']) assert.match(html, new RegExp(`data-ses="${key}"`));
  assert.match(html, /class="strip-ses-seg strip-ses-zero" data-ses="waiting"/);
  assert.doesNotMatch(html, /\shidden[\s>=]/);
  const titles = capsuleTitles({ total: 4, running: 2, waiting: 1, unread: 1, firstWaitingTitle: 'A', longestRunMs: 3_600_000 });
  assert.match(titles.running, /最长已跑 1 小时/);
  assert.match(titles.waiting, /Ctrl\+J/);
  assert.match(titles.total, /主页概览同一口径/);
});

test('接线：会话列表渲染时重算，不新增定时器；点击复用待你看跳转与在跑一览', () => {
  const renderer = fs.readFileSync(path.join(ROOT, 'renderer/session-list-renderer.js'), 'utf8');
  assert.match(renderer, /sessionCapsuleHtml\(currentSessionCounts\(sessionMap\), escapeHtml\)/);
  const mod = fs.readFileSync(path.join(ROOT, 'renderer/footer-session-counts.js'), 'utf8');
  assert.doesNotMatch(mod, /setInterval|setTimeout/);
  const main = fs.readFileSync(path.join(ROOT, 'renderer/renderer.js'), 'utf8');
  assert.match(main, /window\.__hubAttentionJump\?\.jumpTo\?\.\(kind\)/);
  assert.match(main, /getElementById\('btn-running-overview'\)\?\.click\(\)/);
  const jump = require('../renderer/attention-jump.js');
  assert.equal(typeof jump.mount, 'function');
  assert.match(fs.readFileSync(path.join(ROOT, 'renderer/attention-jump.js'), 'utf8'), /return \{ refresh, jump, jumpTo[,} ]/);
});

test('为 0 的胶囊只换次要色、不整体半透明（深色底上整体 .45 透明对比度只有 2.5）', () => {
  const css = fs.readFileSync(path.join(ROOT, 'renderer/styles/footer-b.css'), 'utf8');
  assert.doesNotMatch(css, /\.strip-ses-zero\s*>\s*\*\s*\{[^}]*opacity/);
  assert.match(css, /\.strip-ses-zero :is\(b, \.strip-ses-label\) \{ color:var\(--fg-muted\); \}/);
  assert.match(css, /\.strip-ses-zero \.strip-ses-dot \{ opacity:\.45; \}/);
});
