'use strict';
// 会议体检小圆点与面板（renderer/company-meeting-health.js）：没数据不显示、三档颜色、物理内存口径、null 不造数、warn/bad 给下一步。
const test = require('node:test');
const assert = require('node:assert/strict');
const health = require('../renderer/company-meeting-health');
const { TABS, RULES } = require('../renderer/config-settings-tabs');

const sample = (over = {}) => ({
  at: Date.UTC(2026, 11, 12, 2, 0), level: 'ok', reason: '内存和 CPU 都宽裕',
  system: { memTotalGb: 16, memUsedPct: 62, memFreeGb: 6.1, cpuPct: 28 },
  meeting: { memMb: 860, cpuCores: 0.55 },
  parts: [{ key: 'asr', label: '本地转写', memMb: 310, cpuCores: 0.2, note: '' }, { key: 'companion', label: '会议伴侣', memMb: 160, cpuCores: 0.05, note: '共享后台进程，含本场 2 个会话' }],
  peak: { at: Date.UTC(2026, 11, 12, 1, 59), memMb: 3174, sysMemUsedPct: 88, topKey: 'companion', topLabel: '会议伴侣' },
  summary: '本场最高多占 3.1 GB，主要来自会议伴侣', ...over,
});

test('没数据或格式不对：圆点不显示、面板为空，不报错', () => {
  for (const v of [null, undefined, {}, { ok: true }, { level: 'great' }, 'x']) {
    assert.equal(health.healthDot(v), null);
    assert.equal(health.healthPanelHtml(v), '');
  }
});

test('圆点颜色跟 level，悬停写 reason', () => {
  for (const level of ['ok', 'warn', 'bad']) {
    const dot = health.healthDot(sample({ level, reason: '原因' + level }));
    assert.equal(dot.level, level); assert.match(dot.title, new RegExp('原因' + level));
  }
});

test('面板：伴侣状态在顶部、整机物理内存、多背了多少、各部分、峰值与结论', () => {
  const html = health.healthPanelHtml(sample(), { companion: { text: 'CodeAgent 整理中', sub: '排队第 1' } });
  assert.ok(html.indexOf('会议伴侣') < html.indexOf('整机内存'), '伴侣状态在顶部');
  for (const t of ['CodeAgent 整理中', '排队第 1', '已用 62%', '剩余 6.1 GB', '共 16 GB', '860 MB', '0.55 核', '本地转写', '310 MB', '本场峰值', '多占 3.1 GB', '整机内存 88%', '主要来自会议伴侣']) assert.ok(html.includes(t), t);
  assert.ok(!html.includes('本场最高多占'), '有峰值时不再重复后台的结论句（合成一行）');
  assert.ok(html.includes('每 10 秒更新'));
  assert.ok(!html.includes('meeting-health-next'), 'ok 时不给下一步');
});

test('剩余内存缺省时按 总内存 ×（1 − 占用率）算；拿不到的项写「—」不造数', () => {
  assert.equal(health.freeGb({ memTotalGb: 16, memUsedPct: 75 }), 4);
  const html = health.healthPanelHtml(sample({ system: { memTotalGb: 16, memUsedPct: 75, memFreeGb: null, cpuPct: null }, meeting: { memMb: null, cpuCores: null }, parts: [{ key: 'gpu', label: '显卡进程', memMb: null, cpuCores: null }] }));
  assert.ok(html.includes('剩余 4.0 GB')); assert.ok(html.includes('<td>—</td>'));
});

test('warn / bad 按占得最多的一项给下一步', () => {
  const parts = key => [{ key, label: key, memMb: 2000 }, { key: 'hub-main', label: '主进程', memMb: 100 }];
  assert.match(health.nextStep(sample({ level: 'warn', parts: parts('companion') })), /设置 › 模型与账号 › 会议功能/);
  assert.match(health.nextStep(sample({ level: 'bad', parts: parts('asr') })), /实时字幕/);
  assert.match(health.nextStep(sample({ level: 'warn', parts: parts('gpu') })), /看实时/);
  assert.match(health.nextStep(sample({ level: 'warn', parts: [] })), /设置 › 模型与账号 › 会议功能/, '没有各部分时用峰值记下的那一项');
  assert.equal(health.nextStep(sample()), '');
  assert.match(health.healthPanelHtml(sample({ level: 'bad', parts: parts('companion') })), /meeting-health-next/);
});

test('面板文字转义，不把后台字符串当 HTML', () => {
  const html = health.healthPanelHtml(sample({ reason: '<img src=x onerror=1>', summary: '<b>x</b>', peak: null }));
  assert.ok(!html.includes('<img src=x')); assert.ok(html.includes('&lt;b&gt;x&lt;/b&gt;'));
});

test('设置页有「会议功能」页签，按 #cfg-meeting-section 归类', () => {
  assert.ok(TABS.some(t => t.id === 'meeting' && t.label === '会议功能' && t.group === 'models'));
  assert.ok(RULES.some(([tab, sel]) => tab === 'meeting' && sel === '#cfg-meeting-section'));
});

test('没有峰值时用后台的结论句', () => {
  const html = health.healthPanelHtml(sample({ peak: null }));
  assert.ok(html.includes('本场最高多占 3.1 GB'));
});

test('会后：只给本场峰值小结，不出现「—」、不写每 10 秒更新；没有峰值就不显示圆点', () => {
  const ended = sample({ level: 'warn', system: { memTotalGb: 16, memUsedPct: null, memFreeGb: null, cpuPct: null }, meeting: { memMb: null, cpuCores: null }, parts: [{ key: 'asr', label: '本地转写', memMb: null, cpuCores: null }] });
  const html = health.healthPanelHtml(ended, { ended: true });
  for (const t of ['本场峰值小结', '会议已结束', '多占 3.1 GB', '主要来自会议伴侣']) assert.ok(html.includes(t), t);
  for (const t of ['—', '每 10 秒', '整机 CPU', 'meeting-health-next', '<table']) assert.ok(!html.includes(t), t);
  assert.match(health.healthDot(ended, { ended: true }).title, /本场最高多占 3\.1 GB/);
  assert.equal(health.healthDot(sample({ peak: null }), { ended: true }), null);
  assert.equal(health.healthPanelHtml(sample({ peak: { memMb: null } }), { ended: true }), '');
});
