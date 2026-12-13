'use strict';
// 提醒总线 → 轻提示 / 助理页留存 / 右下角小卡 的分流（main/assistant-notice-router.js），以及小卡那头拿到的级别对不对。
// 方向只有一个：拿不准、出错、没地方留的时候照常提醒，不丢。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAssistantNoticeRouter, cardPayload } = require('../main/assistant-notice-router');
const { normalizeDesktopNotificationPayload } = require('../main/desktop-notification-controller');
const { isUrgentNotice, noticeLevel } = require('../core/hub-pet/settings');
const { NoticeBus } = require('../core/company-assistant/notice-bus');
const { CompanyAssistant } = require('../core/company-assistant/service');

const NOON = new Date(2026, 11, 11, 12).getTime();
const DOCS = { id: 'docs:1', kind: 'docs', notify: true, page: 'forum', title: '公司发文上新 2 条', text: '【通知】甲' };
const AWAIT = { id: 'await:c1:k1', kind: 'awaiting-reply', title: '有人等你回复 5 小时', text: '在吗' };

function rig(over = {}) {
  const log = { kept: [], sent: [], cards: [], warns: [] };
  const route = createAssistantNoticeRouter({
    petSettings: () => ({ notifyMinor: false }), assistantOn: () => true,
    keep: n => { log.kept.push(n.id); }, toRenderer: p => { log.sent.push(p); },
    skipCardInForeground: () => false, showCard: p => { log.cards.push(p); },
    logger: { warn: (...a) => log.warns.push(a.join(' ')) }, ...over,
  });
  return { route, log };
}

test('想看再看的：留进助理页，带安静标记发给窗口，不弹小卡', () => {
  const { route, log } = rig();
  assert.equal(route(DOCS), 'kept');
  assert.deepEqual(log.kept, ['docs:1']);
  assert.equal(log.sent[0].quiet, true);
  assert.equal(log.cards.length, 0);
});

test('该回的、要紧的：不往助理页另记，照常出轻提示、弹小卡', () => {
  const { route, log } = rig();
  assert.equal(route(AWAIT), 'card');
  assert.equal(route({ id: 'room:1', kind: 'room', tone: 'bad', title: '会议室没订上' }), 'card');
  assert.deepEqual(log.kept, []);
  assert.equal(log.sent.some(p => p.quiet), false);
  assert.equal(log.cards.length, 2);
});

test('助理这项功能关着：助理页打不开，想看再看的也照常提醒，不往里记', () => {
  const { route, log } = rig({ assistantOn: () => false });
  assert.equal(route(DOCS), 'card');
  assert.deepEqual(log.kept, []);
  assert.equal('quiet' in log.sent[0], false);
  assert.equal(log.cards.length, 1);
});

test('设置还读不到、读设置出错、助理开关读出错：都照常提醒', () => {
  for (const over of [
    { petSettings: () => undefined },
    { petSettings: () => { throw new Error('设置坏了'); } },
    { assistantOn: () => { throw new Error('开关读不到'); } },
  ]) {
    const { route, log } = rig(over);
    assert.equal(route(DOCS), 'card');
    assert.deepEqual(log.kept, []);
    assert.equal('quiet' in log.sent[0], false);
    assert.equal(log.cards.length, 1);
  }
});

test('助理页没留住（服务没起来、写盘失败）：改成照常提醒，不能两头都落空', () => {
  const { route, log } = rig({ keep: () => { throw new Error('磁盘满了'); } });
  assert.equal(route(DOCS), 'card');
  assert.equal('quiet' in log.sent[0], false, '窗口里照常出轻提示');
  assert.equal(log.cards.length, 1, '小卡照常弹');
  assert.equal(log.warns.length, 1);
});

test('发给窗口出错、前台判断出错：不影响弹小卡；Hub 在前台且不要紧的不弹', () => {
  let r = rig({ toRenderer: () => { throw new Error('窗口没了'); } });
  assert.equal(r.route(AWAIT), 'card');
  assert.equal(r.log.cards.length, 1);
  r = rig({ skipCardInForeground: () => { throw new Error('读不到前台状态'); } });
  assert.equal(r.route(AWAIT), 'card');
  r = rig({ skipCardInForeground: () => true });
  assert.equal(r.route(AWAIT), 'foreground');
  assert.equal(r.log.cards.length, 0);
  assert.equal(r.log.sent.length, 1, '窗口里的轻提示照发');
});

test('小卡拿到的级别就是发出时定的级别：整理参数后不丢、不变', () => {
  // 桌面回执选「关闭（只留要紧的）」、桌宠没开时，小卡弹不弹只看整理后的这份参数要不要紧
  const urgentAfter = notice => isUrgentNotice(normalizeDesktopNotificationPayload(cardPayload(notice)));
  // 出错类靠 tone 定成要紧的；整理后 tone 不在了，级别要在
  assert.equal(urgentAfter({ id: 'room:1', kind: 'room', tone: 'bad', title: '会议室没订上' }), true);
  assert.equal(urgentAfter({ id: 'answer:1', kind: 'answer', tone: 'bad', title: '这一问没答完' }), true);
  // 缺卡、今天到期、到点、会前：要紧
  assert.equal(urgentAfter({ id: 'attendance-missing:2026-12-10', kind: 'attendance', page: 'attendance', title: '昨天少一次打卡' }), true);
  assert.equal(urgentAfter({ id: 'commit:msg:1:2026-12-11', kind: 'commitment-due', title: '今天到期：交材料' }), true);
  assert.equal(urgentAfter({ id: 'prep:m1', kind: 'meeting-prep', title: '5 分钟后开会' }), true);
  // 这次降下来的三种：整理后只剩类别、没有编号，不能又被当成要紧的
  assert.equal(urgentAfter({ id: 'attendance-full:2026-12-11', kind: 'attendance', page: 'attendance', title: '今天已满 8 小时' }), false);
  assert.equal(urgentAfter({ id: 'attendance-workweekend:2026-12-12', kind: 'attendance', page: 'attendance', title: '明天要补班' }), false);
  assert.equal(urgentAfter({ id: 'commit:msg:1:2026-12-12:eve', kind: 'commitment-due', title: '明天到期：交材料' }), false);
  // 想看再看的（用户选了「这类也弹出来」才会走到小卡）：级别原样是 3
  assert.equal(noticeLevel(normalizeDesktopNotificationPayload(cardPayload({ id: 'attendance-holiday:2026-12-31:3', kind: 'attendance', page: 'attendance', title: '离元旦还有 3 天' }))), 3);
  // 不认的值不带
  assert.equal('noticeLevel' in normalizeDesktopNotificationPayload({ sessionId: 's1', title: 'x', noticeLevel: 9 }), false);
  assert.equal('noticeLevel' in normalizeDesktopNotificationPayload({ sessionId: 's1', title: 'x' }), false);
});

test('点小卡去哪：考勤去考勤页，团队来信去团队，汇总带上编号，其余去助理页', () => {
  assert.equal(cardPayload({ id: 'a', kind: 'attendance', page: 'attendance', title: 't' }).sessionId, 'page:attendance');
  assert.equal(cardPayload({ id: 'c', kind: 'crew', title: 't' }).sessionId, 'community-crew');
  assert.equal(cardPayload({ id: 'c', kind: 'crew', sessionId: 'community-crew:x', title: 't' }).sessionId, 'community-crew:x');
  assert.equal(cardPayload({ id: 'digest:1', kind: 'digest', title: 't' }).noticeId, 'digest:1');
  assert.equal(cardPayload(AWAIT).sessionId, 'company-assistant');
  assert.equal('noticeId' in cardPayload(AWAIT), false);
});

function assistant(t, deps = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notice-router-'));
  const a = new CompanyAssistant({ dataDir: root, now: () => NOON, bus: new NoticeBus({ now: () => NOON }), ...deps });
  t.after(() => { try { a.close?.(); } catch { /* 测试收尾 */ } fs.rmSync(root, { recursive: true, force: true }); });
  return a;
}

test('助理发提醒时定级出错：按照常提醒算，这一条和后面的都照发', t => {
  const a = assistant(t, { isQuietNotice: () => { throw new Error('定级坏了'); } });
  assert.equal(a.publish({ id: 'brief:2026-12-11', kind: 'brief', title: '今日简报好了' }), true);
  assert.equal(a.publish({ id: 'await:c1:k', kind: 'awaiting-reply', title: '有人等你回复' }), true);
  assert.equal(a.state().sentTimes.length, 2, '按照常提醒算，占弹出名额');
});

test('助理自己发的想看再看提醒：只写一次盘，总线那头不抢着先记一遍', t => {
  const a = assistant(t, { isQuietNotice: () => true });
  const seen = [];
  a.bus.on('notice', notice => seen.push(a.keepNotice(notice)));   // 主进程里总线上每条想看再看的都会交给 keepNotice
  let writes = 0;
  const write = a.write.bind(a);
  a.write = (name, value) => { if (name === 'state.json') writes += 1; return write(name, value); };
  assert.equal(a.publish({ id: 'brief:2026-12-11', kind: 'brief', title: '今日简报好了', text: '3 件事' }), true);
  assert.deepEqual(seen, [false], '发布当中 keepNotice 不重复记');
  assert.equal(writes, 1);
  assert.equal(a.state().notices.filter(n => n.id === 'brief:2026-12-11').length, 1);
  // 发完以后别处再来同一类（比如公司发文上新）照常能记
  assert.equal(a.keepNotice(DOCS), true);
});

test('今天栏：留在助理页的那几类排在 10 条之后也带上，不被当天后来的提醒挤掉', t => {
  const a = assistant(t);
  a.keepNotice(DOCS);
  a.keepNotice({ id: 'attendance-holiday:2026-12-31:3', kind: 'attendance', page: 'attendance', title: '离元旦还有 3 天' });
  const later = Array.from({ length: 12 }, (_, i) => ({ id: `await:c${i}:k`, kind: 'awaiting-reply', title: '有人等你回复 ' + i, at: NOON }));
  a.saveState({ notices: [...later, ...a.state().notices] });
  const ids = a.status().notices.map(n => n.id);
  assert.equal(ids.includes('docs:1'), true);
  assert.equal(ids.includes('attendance-holiday:2026-12-31:3'), true);
  assert.equal(ids.filter(id => id.startsWith('await:')).length, 10, '其他提醒照旧只带前 10 条');
});
