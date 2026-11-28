'use strict';
// 一键续跑界面（2-2）：候选进在跑一览的「续跑」组、不再算卡住嫌疑；休眠会话也列；概览条多一个「续跑 N」；侧栏「疑似停住」小标。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { createRunningOverview } = require('../core/running-overview');
const { stripHtml } = require('../renderer/overview-strip');

const MIN = 60 * 1000, NOW = Date.parse('2026-11-29T01:00:00Z');
const card = (sessionId, source, extra = {}) => ({ key: `${sessionId}|${source === 'hub' ? 'hub-123' : 'stall-1'}`, sessionId, source,
  label: '工具跑完后没接着说', reason: source === 'hub' ? 'Hub 退出时没做完（更新、重启或异常退出）' : '疑似停住：工具跑完后没接着说，停了 6 分钟', since: NOW - 6 * MIN, ...extra });

test('续跑组：休眠的断了会话也列；进了续跑就不算卡住嫌疑；群聊成员不列', () => {
  const sessions = [
    { id: 'd1', title: '夜里长任务', kind: 'codeagent', status: 'dormant', lastOutputAt: NOW - 30 * MIN },
    { id: 'e1', title: '出错也停住', kind: 'claude', status: 'error', lastOutputAt: NOW - 6 * MIN },
    { id: 'm1', title: '群成员', kind: 'claude', meetingId: 'mt', status: 'idle', lastOutputAt: NOW },
    { id: 'x1', title: '普通异常', kind: 'claude', status: 'error', lastOutputAt: NOW - MIN },
  ];
  const resume = [card('d1', 'hub'), card('e1', 'stall'), card('m1', 'stall'), card('r1', 'hub', { title: '重开后只在界面里的休眠会话', kind: 'codeagent' })];
  const v = createRunningOverview({ getSessions: () => sessions, now: () => NOW, getResume: () => resume }).get();
  const groups = Object.fromEntries(v.rows.map(r => [r.id, r.group]));
  assert.deepEqual(groups, { d1: 'resume', e1: 'resume', x1: 'suspect', r1: 'resume' });
  assert.equal(v.counts.resume, 3);
  const r1 = v.rows.find(r => r.id === 'r1');
  assert.equal(r1.title, '重开后只在界面里的休眠会话', '主进程会话表里没有的（Hub 重开后恢复的休眠会话）按卡里的标题成行');
  assert.equal(r1.kind, 'CodeAgent');
  assert.equal(v.counts.suspect, 1, '续跑组里的不重复算卡住嫌疑');
  const d1 = v.rows.find(r => r.id === 'd1');
  assert.equal(d1.state, 'Hub 退出时没做完');
  assert.equal(d1.line, '停在：工具跑完后没接着说');
  assert.equal(d1.resume.key, 'd1|hub-123');
  assert.equal(v.rows.find(r => r.id === 'e1').state, '疑似停住');
  assert.match(v.text, /续跑 3/);
  const none = createRunningOverview({ getSessions: () => sessions, now: () => NOW }).get();
  assert.equal(none.counts.resume, 0);
  assert.doesNotMatch(none.text, /续跑/, '没有候选时文字版不多一段');
  assert.ok(!none.rows.some(r => r.id === 'd1'), '没有候选的休眠会话照旧不列');
});

test('候选清单读不到时在跑一览照常出', () => {
  const v = createRunningOverview({ getSessions: () => [{ id: 'a', kind: 'claude', status: 'error' }], now: () => NOW,
    getResume: () => { throw new Error('还没建好'); } }).get();
  assert.equal(v.rows[0].group, 'suspect');
});

test('概览条：续跑数非 0 才画，收起后合计里含续跑', () => {
  const h = stripHtml({ counts: { waiting: 0, resume: 3, suspect: 1 } }, false);
  assert.match(h, /ov-strip-resume[^>]*>续跑<b>3<\/b>/);
  assert.doesNotMatch(stripHtml({ counts: { waiting: 1, resume: 0 } }, false), /续跑/);
  assert.match(stripHtml({ counts: { resume: 2 } }, true), /ov-strip-dot[^>]*>2</);
});

test('界面接线：弹窗续跑列有「续跑 / 忽略」并交给 __hubResume；侧栏只给活着的停住会话标「疑似停住」；续跑不带 resumeLease', () => {
  const ro = fs.readFileSync(path.join(__dirname, '../renderer/running-overview.js'), 'utf8');
  assert.match(ro, /data-resume-key/);
  assert.match(ro, /data-dismiss-key/);
  assert.match(ro, /window\.__hubResume/);
  assert.match(ro, /k !== 'resume' \|\| \(data\.counts && data\.counts\.resume\)/, '没有候选时不多出一列');
  const sl = fs.readFileSync(path.join(__dirname, '../renderer/session-list-renderer.js'), 'utf8');
  assert.match(sl, /resumeCandidate\.source === 'stall' && !isDormant/);
  const r = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8');
  const flow = r.slice(r.indexOf('async function runResumeCandidate'), r.indexOf('async function dismissResumeCandidate'));
  assert.match(flow, /resume:prepare/);
  assert.match(flow, /resumeDormantSession/);
  assert.match(flow, /session:send-prompt[^\n]*clientSubmissionId: prep\.clientSubmissionId/);
  assert.match(flow, /resume:settle/);
  assert.doesNotMatch(flow, /resumeLease/, '续跑按钮的租约在 prepare 里已取，发送时不再取一次（否则自己挡自己）');
  assert.match(flow, /acknowledgeUnfinishedFor/);
});
