'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { meetingRank, rankSources, initialSource } = require('../renderer/meeting-source-pick');

test('云会议窗口名识别：大小写不敏感，CloudMeeting 最优先', () => {
  assert.strictEqual(meetingRank('CloudMeeting'), 0);
  assert.strictEqual(meetingRank('cloudmeeting - 周例会'), 0);
  assert.strictEqual(meetingRank('Cloud Meeting'), 0);
  assert.strictEqual(meetingRank('云会议'), 1);
  assert.strictEqual(meetingRank('WeLink Meeting'), 1);
  assert.strictEqual(meetingRank('welinkmeeting'), 1);
  assert.strictEqual(meetingRank('WeLink'), 2);
  assert.strictEqual(meetingRank('整个屏幕'), 2);
  assert.strictEqual(meetingRank(undefined), 2);
});

test('排序：云会议窗口提前并标推荐，其余保持原顺序', () => {
  const list = [
    { id: 'screen:0', name: '整个屏幕' }, { id: 'w:1', name: 'Chrome' }, { id: 'w:2', name: 'WeLink Meeting' },
    { id: 'w:3', name: 'Notepad' }, { id: 'w:4', name: 'CloudMeeting' }, { id: 'w:5', name: '云会议' },
  ];
  const ranked = rankSources(list);
  assert.deepStrictEqual(ranked.map(s => s.id), ['w:4', 'w:2', 'w:5', 'screen:0', 'w:1', 'w:3']);
  assert.deepStrictEqual(ranked.map(s => s.recommended), [true, true, true, false, false, false]);
  assert.strictEqual(list[0].recommended, undefined, '不改原数组');
});

test('没有云会议窗口：顺序不变、无推荐，默认仍选第一项', () => {
  const list = [{ id: 'screen:0', name: '整个屏幕' }, { id: 'w:1', name: 'Chrome' }];
  const ranked = rankSources(list);
  assert.deepStrictEqual(ranked.map(s => s.id), ['screen:0', 'w:1']);
  assert.ok(ranked.every(s => !s.recommended));
  assert.strictEqual(initialSource(ranked, ''), 'screen:0');
  assert.deepStrictEqual(rankSources(null), []);
  assert.strictEqual(initialSource([], ''), '');
});

test('默认选中：有云会议窗口选它；用户手动选过且还在则保留，不在了回到推荐项', () => {
  const ranked = rankSources([{ id: 'screen:0', name: '整个屏幕' }, { id: 'w:4', name: 'CloudMeeting' }]);
  assert.strictEqual(initialSource(ranked, ''), 'w:4');
  assert.strictEqual(initialSource(ranked, 'screen:0'), 'screen:0');
  assert.strictEqual(initialSource(ranked, 'w:gone'), 'w:4');
});
