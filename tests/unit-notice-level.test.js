'use strict';
// 提醒定级（少打扰第三步）：纯函数的分级表，以及「原来算要紧的」哪些保持、哪些降了级。
const test = require('node:test');
const assert = require('node:assert/strict');
const { noticeLevel, isUrgentNotice, isQuietNotice } = require('../core/notice-level');
const settings = require('../core/hub-pet/settings');
const { KINDS } = require('../core/company-assistant/notice-bus');

test('一级：现在要你动手的，和原来的要紧名单一致', () => {
  for (const kind of ['reminder', 'hub-reminder', 'welink-login', 'disk', 'meeting-prep']) assert.equal(noticeLevel({ kind }), 1, kind);
  assert.equal(noticeLevel({ kind: 'commitment-due', id: 'commit:msg:1:2026-12-11:day' }), 1, '答应的事今天到期');
  assert.equal(noticeLevel({ kind: 'attendance', id: 'attendance-missing:2026-12-10' }), 1, '昨天缺卡要补');
  assert.equal(noticeLevel({ kind: 'attendance', id: 'attendance-redline:2026-12-11', tone: 'bad' }), 1, '加班红线按坏消息发，仍算要紧');
  assert.equal(noticeLevel({ kind: 'session', tone: 'bad' }), 1, '会话出错');
  assert.equal(noticeLevel({ kind: 'answer', tone: 'bad' }), 1, '回答失败');
  // 认不出编号的按原来的要紧算，不因为少带一个字段就漏掉
  assert.equal(noticeLevel({ kind: 'commitment-due' }), 1);
  assert.equal(noticeLevel({ kind: 'attendance' }), 1);
  assert.equal(noticeLevel({ kind: 'assistant', noticeKind: 'meeting-prep' }), 1, '右下角小卡转述时看原类别');
});

test('二级：今天要知道的，照常提醒但不算要紧', () => {
  for (const kind of ['awaiting-reply', 'keyword', 'overbooked', 'digest', 'w3', 'crew', 'session', 'answer', 'room']) assert.equal(noticeLevel({ kind }), 2, kind);
  assert.equal(noticeLevel({ kind: 'commitment-due', id: 'commit:msg:1:2026-12-12:eve' }), 2, '明天到期只是提前打招呼');
  assert.equal(noticeLevel({ kind: 'attendance', id: 'attendance-full:2026-12-11', tone: 'good' }), 2, '今天已满工时');
  assert.equal(noticeLevel({ kind: 'attendance', id: 'attendance-workweekend:2026-12-12' }), 2, '明天补班');
  // 没登记的类别照常提醒
  assert.equal(noticeLevel({ kind: 'something-new' }), 2);
  assert.equal(noticeLevel(null), 2);
  assert.equal(noticeLevel({ kind: 'chatter' }), 2, '桌宠自己的闲聊不归这里管');
  assert.equal(noticeLevel({ kind: 'growth' }), 2);
});

test('三级：想看再看的，默认只留在助理页', () => {
  for (const kind of ['brief', 'day-summary', 'docs']) assert.equal(noticeLevel({ kind }), 3, kind);
  assert.equal(noticeLevel({ kind: 'attendance', id: 'attendance-holiday:2026-12-31:3' }), 3, '节假日倒计时');
  assert.equal(noticeLevel({ kind: 'attendance', id: 'attendance-care:2026-12-11' }), 3, '晚走关怀');
  assert.equal(noticeLevel({ kind: 'assistant', noticeKind: 'brief' }), 3);
  assert.equal(noticeLevel({ kind: 'docs', tone: 'bad' }), 1, '发出方标了坏消息的不压');
});

test('转述时带上的级别直接用；乱填的不认', () => {
  assert.equal(noticeLevel({ kind: 'assistant', noticeKind: 'attendance', noticeLevel: 3 }), 3);
  assert.equal(noticeLevel({ kind: 'assistant', noticeKind: 'attendance', noticeLevel: 2 }), 2);
  assert.equal(noticeLevel({ kind: 'brief', noticeLevel: 9 }), 3);
  assert.equal(noticeLevel({ kind: 'brief', noticeLevel: '1' }), 3);
});

test('总线上登记的每个类别都有明确的级别', () => {
  const seen = { 1: [], 2: [], 3: [] };
  for (const kind of KINDS) seen[noticeLevel({ kind })].push(kind);
  assert.deepEqual(seen[3].sort(), ['brief', 'day-summary', 'docs']);
  assert.deepEqual(seen[1].sort(), ['attendance', 'commitment-due', 'meeting-prep', 'reminder', 'welink-login']);
  assert.equal(seen[1].length + seen[2].length + seen[3].length, KINDS.length);
});

test('要紧＝一级：桌宠设置里的旧入口是同一个函数', () => {
  assert.equal(settings.isUrgentNotice, isUrgentNotice);
  assert.equal(isUrgentNotice({ kind: 'reminder' }), true);
  assert.equal(isUrgentNotice({ kind: 'brief' }), false);
  assert.equal(isUrgentNotice({ kind: 'attendance', id: 'attendance-full:2026-12-11' }), false, '已满工时不再穿透「只留要紧的」');
  assert.equal(isUrgentNotice(null), false);
});

test('三级默认安静；设置里选了「这类也弹出来」就不压', () => {
  assert.equal(isQuietNotice({ kind: 'brief' }, { notifyMinor: false }), true);
  assert.equal(isQuietNotice({ kind: 'brief' }, {}), true);
  // 设置读不到（还没就绪、已清理）：不安静，照常提醒——宁可多弹一条，不丢
  assert.equal(isQuietNotice({ kind: 'brief' }, null), false);
  assert.equal(isQuietNotice({ kind: 'brief' }, undefined), false);
  assert.equal(isQuietNotice({ kind: 'brief' }, 'x'), false);
  // 定级时出错：按要紧算、不按安静算
  const broken = { get kind() { throw new Error('坏数据'); } };
  assert.equal(isUrgentNotice(broken), true);
  assert.equal(isQuietNotice(broken, {}), false);
  assert.equal(isQuietNotice({ kind: 'brief' }, { notifyMinor: true }), false);
  assert.equal(isQuietNotice({ kind: 'awaiting-reply' }, { notifyMinor: false }), false);
  assert.equal(isQuietNotice({ kind: 'reminder' }, { notifyMinor: false }), false);
});

test('设置：notifyMinor 默认关，只认布尔值', () => {
  assert.equal(settings.defaults().notifyMinor, false);
  assert.equal(settings.normalize({ notifyMinor: true }, settings.defaults()).notifyMinor, true);
  assert.equal(settings.normalize({ notifyMinor: 'yes' }, settings.defaults()).notifyMinor, false);
  assert.equal(settings.normalize({}, { ...settings.defaults(), notifyMinor: true }).notifyMinor, true);
});
