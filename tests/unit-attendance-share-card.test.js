'use strict';
// 考勤分享卡（2026-12-08）：隐私开关关着时卡上不出现任何一天的打卡时刻；开着时才出现；本月之最随开关换条目；热力分档。
const test = require('node:test');
const assert = require('node:assert/strict');
const A = require('../core/attendance-calc');
const { buildModel, cardHtml, highlightItems, heatLevel } = require('../renderer/attendance-share-card');

const PUNCH = [['2026-12-01', '08:12', '19:18'], ['2026-12-02', '08:47', '22:36'], ['2026-12-03', '09:05', '23:05'], ['2026-12-04', '08:31', '19:42'],
  ['2026-12-07', '08:55', '18:50'], ['2026-12-08', '07:58', '20:02'], ['2026-11-30', '08:40', '21:11']];
function vmOf() {
  const opts = { holidays: {}, rules: A.calcRules(A.rulesFromWorkTime({})), forms: {} };
  const records = PUNCH.map(([d, a, b]) => ({ attendanceDate: d, clockInDate: d, earlyClockInTime: a, lateClockInTime: b }));
  const all = A.buildDays(records, opts), today = '2026-12-09';
  return { days: A.completedDays(all, today), today, ym: '2026-12', month: A.monthReport(all, '2026-12', today, opts), opts };
}
const text = html => html.replace(/<[^>]+>/g, ' ');

test('隐私关：卡上没有任何一天的到、走时刻，也没有「最早到 / 最晚走」', () => {
  const model = buildModel(vmOf());
  const t = text(cardHtml(model, { showTimes: false }));
  for (const [, a, b] of PUNCH) { assert.ok(!t.includes(a), a); assert.ok(!t.includes(b), b); }
  assert.ok(!/最早到|最晚走/.test(t));
  assert.match(t, /AI HUB-H · 考勤/);
  assert.match(t, /本月净加班/);
});

test('隐私开：格子里出现每日时刻，本月之最换成最早到、最晚走', () => {
  const model = buildModel(vmOf());
  const t = text(cardHtml(model, { showTimes: true }));
  assert.ok(t.includes('08:47') && t.includes('22:36'));
  assert.deepEqual(highlightItems(model, true).map(x => x.k), ['最早到', '最晚走']);
  assert.equal(highlightItems(model, true)[0].v, '07:58');
});

test('节奏条覆盖整月 31 格；今天细描边，以后标为未到', () => {
  const model = buildModel(vmOf());
  assert.equal(model.cells.length, 31);
  assert.ok(model.cells.find(c => c.date === '2026-12-09').today);
  assert.ok(model.cells.find(c => c.date === '2026-12-10').future);
  assert.match(cardHtml(model), /asc-cap lf today" data-date="2026-12-09"/);
  assert.ok(!model.cells.find(c => c.date === '2026-12-08').future);
  assert.equal((cardHtml(model).match(/class="asc-cap l/g) || []).length, 31 + 4); // 31 格 + 图例 4 格
});

test('「较上月」只在同期比（basis:same-period）时显示', () => {
  const v = vmOf();
  const fake = (vsLastMonth) => ({ monthHighlights: () => ({ tag: { title: 't', desc: 'd' }, vsLastMonth }) });
  assert.ok(!/较上月/.test(text(cardHtml(buildModel(v, fake({ net: 900, lastNet: 3000, diff: -2100 }))))), '整月比不显示');
  assert.match(text(cardHtml(buildModel(v, fake({ net: 900, lastNet: 600, diff: 300, basis: 'same-period' })))), /较上月同期 \+5 小时/);
});

test('页脚：隐私关「本机生成 · 仅月度汇总」，开「本机生成」', () => {
  const model = buildModel(vmOf());
  assert.match(text(cardHtml(model)), /本机生成 · 仅月度汇总/);
  const on = text(cardHtml(model, { showTimes: true }));
  assert.match(on, /本机生成/); assert.ok(!/仅月度汇总/.test(on));
});

test('接入 core/attendance-fun（m4）时同样不泄露时刻', () => {
  const model = buildModel(vmOf());
  assert.ok(model.hl.tag && model.hl.tag.title);
  const t = text(cardHtml(model, { showTimes: false }));
  for (const [, a, b] of PUNCH) { assert.ok(!t.includes(a), a); assert.ok(!t.includes(b), b); }
});

test('热力分档', () => {
  assert.equal(heatLevel(null), 0);
  assert.equal(heatLevel({ singlePunch: true, net: 300 }), 1);
  assert.equal(heatLevel({ net: -10 }), 1);
  assert.equal(heatLevel({ net: 30 }), 2);
  assert.equal(heatLevel({ net: 90 }), 3);
  assert.equal(heatLevel({ net: 200 }), 4);
});

test('时长统一写「14 小时」「13.8 小时」，短评里的「14h00」也换成同一格式', () => {
  const fake = { monthHighlights: () => ({ tag: { title: '长跑选手', desc: '最长一天在岗 14h00，体力满格' }, longest: { date: '2026-12-03', span: 13 * 60 + 48 } }) };
  const t = text(cardHtml(buildModel(vmOf(), fake)));
  assert.match(t, /最长一天在岗 14 小时，/);
  assert.match(t, /最长在岗\s+13\.8 小时/);
  assert.ok(!/\d+h\d{2}/.test(t));
});
