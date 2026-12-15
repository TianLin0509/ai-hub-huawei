'use strict';
// 头版第 2 期六轮复核 P2：旧档情绪精确校验、replies 缺 posts 不崩、派名先检后截、旧档派名去首尾空白。
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../core/company-forum/replies');
const F = require('../core/company-forum/frontpage');
const DAY = '2026-12-11';
const lead = { rank: 1, title: '班车方案怎么定', url: 'u1', replies: 500 };
const snapWith = frontAi => ({ day: DAY, sites: [{ id: 'jx', ok: true, short: '稼先', lists: [{ key: 'hot', label: '热点', posts: [lead] }] }], frontAi });
const replies = { day: DAY, posts: { u1: { site: 'jx', title: lead.title, list: [{ f: 1, l: 9, t: 1, x: '支持' }, { f: 2, l: 5, t: 2, x: '反对' }, { f: 3, l: 1, t: 3, x: '也反对' }] } } };
const build = (frontAi, rp = replies) => F.buildFrontPage({ day: DAY, snapshots: { [DAY]: snapWith(frontAi) }, issueDays: [DAY], replies: rp });

test('情绪：sky 只认固定模板（含「，局部某类」）；rows 名字为空或不在四类里都不出', () => {
  const rows = [{ name: '晒', share: 70 }, { name: '吐槽', share: 30 }];
  assert.ok(build({ mood: { sky: '晴，晒得多，局部吐槽', total: 20, rows } }).mood);
  assert.equal(build({ mood: { sky: '晴，晒得多，局部@张三 回复 王芳', total: 20, rows } }).mood, null);
  assert.equal(build({ mood: { sky: '晴，晒得多', total: 20, rows: [{ name: '晒', share: 70 }, { name: null, share: 30 }] } }).mood, null);
  const text = F.copyText(build({ mood: { sky: '晴，晒得多，局部@张三', total: 20, rows } }));
  assert.ok(!text.includes('张三'));
});

test('replies 存档缺 posts 键：头版照常排出，不抛错', () => {
  const page = build({ leadKey: 'u1', factions: { names: ['支持派', '反对派'], pick: [1, 2, 2] } }, { day: DAY });
  assert.equal(page.fight, null);
  assert.equal(page.lead.title, '班车方案怎么定');
});

test('模型派名先检原文再截断；旧档派名去掉首尾空白和不可见字符', () => {
  const f = R.frontInput({ lead: { title: '班车', facts: [] }, leadList: Array.from({ length: 12 }, () => ({ x: '跟帖' })), moodList: [], docs: [] });
  assert.equal(R.parseFront({ front: { factions: ['这个方案很OK', '反对派'], pick: Array(12).fill(1) } }, f), null);
  assert.equal(R.parseFront({ front: { factions: ['回(1)复 同意这个方案', '反对派'], pick: Array(12).fill(1) } }, f), null);
  assert.deepEqual(R.parseFront({ front: { factions: ['支持派', '反对派'], pick: Array(12).fill(1) } }, f).factions.names, ['支持派', '反对派']);
  const page = build({ leadKey: 'u1', factions: { names: ['支持派\n', '  反对派'], pick: [1, 2, 2] } });
  assert.deepEqual(page.fight.groups.filter(g => g.id).map(g => g.name).sort(), ['反对派', '支持派']);
});
