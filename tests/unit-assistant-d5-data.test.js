'use strict';
// 助理栏 D5 数据层（2026-12-10）：会议去重加强、取消保留划线、改期标记、会议太满按合并后计数、
// 今天栏读写桌宠待办的 IPC、status().todos、提醒只给今天的。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const D = require('../core/company-assistant/data');
const R = require('../core/company-assistant/reminders');
const B = require('../core/company-assistant/brief');
const { CompanyAssistant, todayNotices } = require('../core/company-assistant/service');
const { registerCompanyAssistantIpc } = require('../main/ipc/company-assistant-handlers');

const DAY = '2026-12-10';
const at = hm => D.zonedAt(DAY, hm + ':00');
const H = 3600000;
const mtg = (id, subject, s, e, extra = {}) => ({ sourceId: 'meeting:' + id, occurrenceId: 'meeting:' + id + ':t', subject, start: at(s), end: at(e), ...extra });
const cal = (id, subject, s, e, extra = {}) => ({ sourceId: 'cal:' + id, occurrenceId: 'cal:' + id + ':t', subject, start: at(s), end: at(e), ...extra });
const ALL_DAYS = { workdays: [0, 1, 2, 3, 4, 5, 6] };

test('同一路来源的重复记录也合并，标「已合并 N 条」，出处全保留', () => {
  const rows = D.mergeMeetings([mtg('a', '方案 评审', '14:00', '15:00'), mtg('b', '方案评审', '14:00', '15:00'), mtg('c', '方案 评审', '14:00', '15:00')]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].merged, true);
  assert.equal(rows[0].mergedLabel, '已合并 3 条');
  assert.deepEqual(rows[0].sources, ['meeting:a', 'meeting:b', 'meeting:c']);
  assert.equal(rows[0].cancelled, undefined);
});

test('带【会议通知】/Fwd/RE/回复 前缀的合并，主标题取不带前缀的那条；跨来源仍标「WeLink + 日历」', () => {
  const rows = D.mergeMeetings([cal('x', 'Fwd: 【会议通知】项目周会', '10:00', '11:00'), mtg('m', '项目周会', '10:00', '11:00', { location: '', joinUrl: 'https://meeting.example/j/1' }), cal('y', 'RE：项目周会', '10:00', '11:00', { location: '会议室A' })]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].subject, '项目周会');
  assert.equal(rows[0].sourceId, 'meeting:m');
  assert.equal(rows[0].mergedLabel, 'WeLink + 日历 · 已合并 3 条');
  assert.equal(rows[0].location, '会议室A');
  assert.equal(rows[0].joinUrl, 'https://meeting.example/j/1');
  const two = D.mergeMeetings([mtg('m', '项目周会', '10:00', '11:00'), cal('x', '回复: 项目周会', '10:00', '11:00')]);
  assert.equal(two[0].mergedLabel, 'WeLink + 日历');
  // 时间不同、标题不同的不合并
  assert.equal(D.mergeMeetings([mtg('m', '项目周会', '10:00', '11:00'), cal('x', '项目周会', '10:30', '11:00'), cal('z', '月度例会', '10:00', '11:00')]).length, 3);
});

test('防误合：同时同名但地点、会议号、入会链接或同路组织者不同 → 两条各自保留', () => {
  // 同一路、地点不同（探针：两场周会分在 A、B 两栋）
  const place = D.mergeMeetings([cal('1', '项目周会', '09:00', '10:00', { location: 'A 栋 101' }), cal('2', '项目周会', '09:00', '10:00', { location: 'B 栋 202' })]);
  assert.deepEqual(place.map(m => m.location), ['A 栋 101', 'B 栋 202']);
  assert.equal(place.some(m => m.merged), false);
  // 会议号不同（规范化：空格、横线不算差别）
  const no = D.mergeMeetings([mtg('a', '技术面试', '14:00', '15:00', { meetingNo: '111 222 333' }), cal('b', '技术面试', '14:00', '15:00', { meetingNo: '999-888-777' })]);
  assert.deepEqual(no.map(m => m.meetingNo), ['111 222 333', '999-888-777']);
  const sameNo = D.mergeMeetings([mtg('a', '技术面试', '14:00', '15:00', { meetingNo: '111 222 333' }), cal('b', '技术面试', '14:00', '15:00', { meetingNo: '111-222-333' })]);
  assert.equal(sameNo.length, 1);
  // 没有会议号时比入会链接
  assert.equal(D.mergeMeetings([mtg('a', '项目周会', '09:00', '10:00', { joinUrl: 'https://meeting.example/j/1' }), mtg('b', '项目周会', '09:00', '10:00', { joinUrl: 'https://meeting.example/j/2' })]).length, 2);
  // 同一路组织者不同不合；跨来源组织者写法不同（账号/姓名）不作为不合的依据
  assert.equal(D.mergeMeetings([cal('a', '方案评审', '09:00', '10:00', { organizer: '同事甲' }), cal('b', '方案评审', '09:00', '10:00', { organizer: '同事乙' })]).length, 2);
  assert.equal(D.mergeMeetings([mtg('a', '方案评审', '09:00', '10:00', { organizer: 'u001' }), cal('b', '方案评审', '09:00', '10:00', { organizer: '同事甲' })]).length, 1);
  // 一方没有地点：不算冲突，照常合并
  assert.equal(D.mergeMeetings([mtg('a', '方案评审', '09:00', '10:00'), cal('b', '方案评审', '09:00', '10:00', { location: '会议室A' })]).length, 1);
  // 三条里第三条和已入组的任一条冲突就不进组
  const three = D.mergeMeetings([mtg('a', '方案评审', '09:00', '10:00'), cal('b', '方案评审', '09:00', '10:00', { location: '会议室A' }), cal('c', '方案评审', '09:00', '10:00', { location: '会议室B' })]);
  assert.deepEqual(three.map(m => m.sources || [m.sourceId]), [['meeting:a', 'cal:b'], ['cal:c']]);
});

test('组织者从原始记录读出（只用于判断同一场，不显示）', () => {
  const raw = { code: '200', data: { data: [{ meetingId: 'x1', subject: '方案评审', meetingStartTime: at('09:00'), meetingEndTime: at('10:00'), organizerName: '同事甲' }] } };
  assert.equal(D.meetings(raw)[0].organizer, '同事甲');
  const ev = D.calendarEvents({ events: [{ id: 'e1', subject: '方案评审', start: '2026-12-10T09:00:00+08:00', end: '2026-12-10T10:00:00+08:00', organizer: { emailAddress: { name: '同事甲', address: 'a@example.com' } } }] });
  assert.equal(ev[0].organizer, 'a@example.com');
  assert.equal(D.calendarEvents({ events: [{ id: 'e2', subject: 'x', start: '2026-12-10T09:00:00+08:00' }] })[0].organizer, undefined);
});

test('取消：整组都是取消才 cancelled、保留不删；组内还有没取消的（取消后同时段重发）按正常会显示', () => {
  const both = D.mergeMeetings([mtg('m', '方案评审', '15:00', '16:00', { isCancelled: true }), cal('c', '已取消：方案评审', '15:00', '16:00')]);
  assert.equal(both.length, 1);
  assert.equal(both[0].cancelled, true);
  assert.deepEqual([...both[0].sources].sort(), ['cal:c', 'meeting:m']);
  // 探针：Canceled: 旧邀请 + 同一时段的新邀请 → 正常会，带 hasCancelledCopy，主行是新邀请
  const resent = D.mergeMeetings([cal('old', 'Canceled: 方案评审', '14:00', '15:00'), cal('new', '方案评审', '14:00', '15:00')]);
  assert.equal(resent.length, 1);
  assert.equal(resent[0].cancelled, undefined);
  assert.equal(resent[0].hasCancelledCopy, true);
  assert.equal(resent[0].sourceId, 'cal:new');
  assert.equal(D.isCancelledMeeting(resent[0]), false);
  // 一路取消字段、另一路没同步：两条都没取消前缀 → 按正常会（宁可不划掉真实存在的会）
  const half = D.mergeMeetings([mtg('m', '方案评审', '15:00', '16:00', { isCancelled: true }), cal('c', '方案评审', '15:00', '16:00')]);
  assert.equal(half[0].cancelled, undefined);
  assert.equal(half[0].hasCancelledCopy, true);
  assert.equal(half[0].sourceId, 'cal:c');
  const byTitle = D.mergeMeetings([cal('t', 'Canceled: weekly sync', '09:00', '09:30'), cal('u', '已取消：对齐会', '11:00', '12:00'), cal('v', '讨论取消旧接口', '13:00', '14:00')]);
  assert.deepEqual(byTitle.map(m => !!m.cancelled), [true, true, false]);
  // 不改原始行
  const raw = cal('t', 'Cancelled: x', '09:00', '09:30');
  D.mergeMeetings([raw]);
  assert.equal(raw.cancelled, undefined);
});

test('取消前缀：【取消】、【会议邀请】已取消：、转发的取消都认；正文里的「取消」不认', () => {
  for (const s of ['【取消】项目周会', '【已取消】项目周会', '【会议邀请】已取消：项目周会', '取消：项目周会', 'Fwd: Cancelled: 项目周会', '回复：【会议通知】已取消: 项目周会']) {
    assert.equal(D.cancelledByTitle(s), true, s);
    assert.equal(D.meetingBaseSubject(s), '项目周会', s);
  }
  for (const s of ['讨论取消旧接口', '项目周会（取消旧议程）', '【重要】项目周会']) assert.equal(D.cancelledByTitle(s), false, s);
});

test('改期：能确认是同一场（同记录编号 / 同会议号 / 同路同组织者）才挂 resched，取消组并进 sources', () => {
  const rows = D.mergeMeetings([cal('old', 'Canceled: 版本复盘', '10:00', '11:00', { meetingNo: '123456789' }), mtg('old2', '版本复盘', '10:00', '11:00', { cancelled: true }), mtg('new', '版本复盘', '16:00', '17:00', { meetingNo: '123 456 789' })]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sourceId, 'meeting:new');
  assert.equal(rows[0].resched, '10:00');
  assert.equal(rows[0].reschedFrom, at('10:00'));
  assert.equal(rows[0].cancelled, undefined);
  assert.deepEqual(rows[0].sources, ['meeting:new', 'meeting:old2', 'cal:old']);
  const byBase = D.mergeMeetings([mtg('o', '版本复盘', '10:00', '11:00', { cancelled: true, sourceBaseId: 'meeting:s1' }), mtg('n', '版本复盘', '16:00', '17:00', { sourceBaseId: 'meeting:s1' })]);
  assert.equal(byBase.length, 1);
  assert.equal(byBase[0].resched, '10:00');
  const byOrg = D.mergeMeetings([cal('o', 'Canceled: 版本复盘', '10:00', '11:00', { organizer: '同事甲' }), cal('n', '版本复盘', '16:00', '17:00', { organizer: '同事甲' })]);
  assert.equal(byOrg.length, 1);
  // 匿名日程的编号不算身份
  assert.equal(D.mergeMeetings([cal('o', 'Canceled: 版本复盘', '10:00', '11:00', { sourceBaseId: 'cal:anon:h:1' }), cal('n', '版本复盘', '16:00', '17:00', { sourceBaseId: 'cal:anon:h:1' })]).length, 2);
});

test('同名不同会：一场取消、另一场正常，确认不了同一场 → 两条各自显示，取消的划线', () => {
  // 探针：10:00 一对一已取消，15:00 另一场一对一正常
  const rows = D.mergeMeetings([mtg('a', '一对一沟通', '10:00', '10:30', { isCancelled: true }), mtg('b', '一对一沟通', '15:00', '15:30')]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].cancelled, true);
  assert.equal(rows[1].resched, undefined);
  // 组织者不同也不挂
  assert.equal(D.mergeMeetings([cal('a', 'Canceled: 一对一沟通', '10:00', '10:30', { organizer: '同事甲' }), cal('b', '一对一沟通', '15:00', '15:30', { organizer: '同事乙' })]).length, 2);
  // 没有对应正常会的取消件照样保留、划线
  const alone = D.mergeMeetings([cal('old', 'Canceled: 版本复盘', '10:00', '11:00'), mtg('other', '别的会', '16:00', '17:00')]);
  assert.equal(alone.length, 2);
  assert.equal(alone[0].cancelled, true);
});

test('今天栏简报：取消件带 cancelled 显示、改期带 resched；带取消字段的会也能查到出处、AI 简报不误算 dropped', () => {
  const snap = { day: DAY, login: { ok: true, uid: 'fixture' }, meetings: [mtg('keep', '正常会', '10:00', '11:00'), mtg('cx', '撤掉的会', '13:00', '14:00', { cancelled: true }), mtg('new', '版本复盘', '16:00', '17:00', { meetingNo: '555' })],
    calendar: [cal('t', 'Canceled: 版本复盘', '15:00', '15:30', { meetingNo: '555' })], messages: {}, mails: [] };
  const items = B.fallbackBrief(snap, { day: DAY, now: at('09:00') }).sections.find(s => s.key === 'meetings').items;
  const by = Object.fromEntries(items.map(i => [i.source, i]));
  assert.equal(by['meeting:cx'].cancelled, true);
  assert.match(by['meeting:cx'].sourceLabel, /撤掉的会/);
  assert.equal(by['meeting:new'].resched, '15:00');
  assert.deepEqual(by['meeting:new'].sources, ['meeting:new', 'cal:t']);
  assert.equal(by['cal:t'], undefined);
  // withCancelled 出处：默认入口照旧不含取消件
  assert.equal(D.sourceIndex(snap).has('meeting:cx'), false);
  assert.equal(D.sourceIndex(snap, { withCancelled: true }).has('meeting:cx'), true);
  const parsed = B.parseAgentBrief('```json\n{"meetings":[{"source":"meeting:cx","preparation":"不用准备"}],"awaiting":[],"commitments":[],"groups":[],"mail":[]}\n```', snap, { day: DAY, now: at('09:00') });
  assert.equal(parsed.dropped, 0);
  const notices = R.dueNotices({ snapshot: snap, now: at('12:50'), settings: { ...ALL_DAYS, prepMinutes: 15 } });
  assert.deepEqual(notices.filter(n => n.kind === 'meeting-prep').map(n => n.detail.source), [], '13:00 的会已取消，不出会前卡');
  const summary = R.dueNotices({ snapshot: snap, now: at('18:30'), settings: ALL_DAYS }).find(n => n.kind === 'day-summary');
  assert.match(summary.text, /今天 2 条会议\/日程记录/);
});

test('会议太满：重复件不再误触发；真重叠照样提醒', () => {
  const dup = { day: DAY, meetings: [mtg('a', '架构评审', '14:00', '15:00'), mtg('b', '【会议通知】架构评审', '14:00', '15:00')], calendar: [cal('c', '架构评审', '14:00', '15:00')], messages: {}, mails: [] };
  const n1 = R.dueNotices({ snapshot: dup, now: at('13:00'), settings: ALL_DAYS });
  assert.equal(n1.some(n => n.kind === 'overbooked'), false);
  assert.equal(n1.filter(n => n.kind === 'meeting-prep').length, 0);
  const prep = R.dueNotices({ snapshot: dup, now: at('13:50'), settings: ALL_DAYS }).filter(n => n.kind === 'meeting-prep');
  assert.equal(prep.length, 1, '三条重复只出一张会前卡');
  assert.equal(prep[0].detail.start, at('14:00'));
  assert.equal(prep[0].detail.end, at('15:00'));
  const clash = { ...dup, calendar: [cal('d', '另一场会', '14:30', '15:30')] };
  assert.equal(R.dueNotices({ snapshot: clash, now: at('13:00'), settings: ALL_DAYS }).some(n => n.kind === 'overbooked'), true);
});

test('提醒只给今天的；会开完的会前准备卡不再出现', () => {
  const now = at('15:10');
  const list = [
    { id: 'y', kind: 'reminder', at: at('10:00') - 24 * H },
    { id: 'r', kind: 'reminder', at: at('09:00') },
    { id: 'p-over', kind: 'meeting-prep', at: at('13:50'), detail: { start: at('14:00'), end: at('15:00') } },
    { id: 'p-on', kind: 'meeting-prep', at: at('14:50'), detail: { start: at('15:00'), end: at('16:00') } },
    { id: 'p-noend', kind: 'meeting-prep', at: at('14:40'), detail: { start: at('14:55') } },
    { id: 'p-old', kind: 'meeting-prep', at: at('14:00'), detail: {} },
    { id: 'd', kind: 'digest', at: at('15:00') },
  ];
  assert.deepEqual(todayNotices(list, now).map(n => n.id), ['d', 'p-on', 'p-old', 'r']);
});

function fakeIpc(service) {
  const handlers = new Map();
  registerCompanyAssistantIpc({ handle: (name, fn) => handlers.set(name, fn) }, service);
  return name => (request) => handlers.get('company-assistant:' + name)({}, request);
}

test('今天栏待办 IPC：todos / todo-add（识别时间）/ todo-act / reminder-snooze / reminder-done', async () => {
  const NOW = at('10:00'), calls = [];
  const pet = {
    todos: () => ({ today: [{ id: 't1', title: '交周报' }], later: [], done: [], max: 50 }),
    addTodo: input => { calls.push(['add', input]); return { id: 't2' }; },
    todoAction: input => { calls.push(['act', input]); return input.id === 't1'; },
    snooze: (id, ms) => { calls.push(['snooze', id, ms]); return id === 't1'; },
    acknowledge: ids => { calls.push(['ack', ids]); return ids.filter(x => x === 't1'); },
  };
  const ipc = fakeIpc({ petReminders: pet, now: () => NOW });
  assert.deepEqual(await ipc('todos')(), { ok: true, today: [{ id: 't1', title: '交周报' }], later: [], done: [], max: 50 });
  const added = await ipc('todo-add')({ text: '明天 9 点 交周报' });
  assert.equal(added.ok, true);
  assert.equal(added.state.today.length, 1);
  const [, input] = calls.find(c => c[0] === 'add');
  assert.equal(input.title, '交周报');
  assert.equal(input.at, new Date(new Date(NOW).getFullYear(), new Date(NOW).getMonth(), new Date(NOW).getDate() + 1, 9, 0).getTime());
  assert.equal((await ipc('todo-add')({ text: '  ' })).ok, false);
  assert.deepEqual((await ipc('todo-act')({ type: 'done', id: 't1' })).ok, true);
  assert.equal((await ipc('todo-act')({ type: 'remove', id: 'nope' })).ok, false);
  assert.equal((await ipc('todo-act')({ type: 'reorder', id: 't1' })).ok, false);
  assert.deepEqual(calls.filter(c => c[0] === 'act').map(c => c[1].op), ['done', 'remove']);
  assert.equal((await ipc('reminder-snooze')({ id: 't1' })).ok, true);
  assert.equal((await ipc('reminder-snooze')({ id: 't1', minutes: 30 })).ok, true);
  assert.deepEqual(calls.filter(c => c[0] === 'snooze').map(c => c[2]), [600000, 1800000]);
  assert.equal((await ipc('reminder-done')({ id: 't1' })).ok, true);
  assert.equal((await ipc('reminder-done')({ id: 'gone' })).ok, false);
  // addTodo 抛错（如 50 条上限）时整条返回 ok:false + 原因，不抛到页面
  pet.addTodo = () => { throw new Error('未完成的待办已有 50 条，先勾掉几条再记'); };
  assert.deepEqual(await ipc('todo-add')({ text: '再记一条' }), { ok: false, error: '未完成的待办已有 50 条，先勾掉几条再记' });
});

test('status().todos：带上桌宠待办，读失败给 null；改待办会推一次 changed', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asst-d5-'));
  let changed = 0;
  const a = new CompanyAssistant({ dataDir: root, now: () => at('10:00'), noTools: true, noTimer: true, bus: { latest: () => [], publish: () => true }, onChanged: () => { changed += 1; } });
  t.after(() => { try { a.close(); } catch { /* 已关 */ } fs.rmSync(root, { recursive: true, force: true }); });
  a.petReminders.addTodo({ title: '订会议室' });
  assert.ok(changed >= 1, '记一条待办就推 changed，助理页会重新 load');
  const st = a.status();
  assert.deepEqual(st.todos.today.map(x => x.title), ['订会议室']);
  a.petReminders.todos = () => { throw new Error('文件坏了'); };
  assert.equal(a.status().todos, null);
});

test('会前卡：一路取消字段、另一路标题已取消 → 整组取消不出卡；另一路没同步 → 照常出卡；detail 带 subject', () => {
  const settings = { ...ALL_DAYS, prepMinutes: 15 };
  const synced = { day: DAY, meetings: [mtg('w', '方案评审', '14:00', '15:00', { isCancelled: true })], calendar: [cal('c', '已取消：方案评审', '14:00', '15:00')], messages: {}, mails: [] };
  assert.equal(R.dueNotices({ snapshot: synced, now: at('13:50'), settings }).filter(n => n.kind === 'meeting-prep').length, 0);
  const lagging = { ...synced, calendar: [cal('c', '方案评审', '14:00', '15:00')] };
  const prep = R.dueNotices({ snapshot: lagging, now: at('13:50'), settings }).filter(n => n.kind === 'meeting-prep');
  assert.equal(prep.length, 1);
  assert.equal(prep[0].detail.subject, '方案评审');
  assert.equal(prep[0].detail.source, 'cal:c');
});

test('改期挂接：同一组织者但会议号不同，不挂改期，两条各自显示', () => {
  const D = require('../core/company-assistant/data');
  const day = Date.UTC(2026, 11, 9, 0, 0);
  const rows = [
    { sourceId: 'mtg:a', subject: '技术面试', start: day + 2 * 3600000, end: day + 3 * 3600000, meetingNo: '111222333', organizer: '同事甲', isCancelled: true },
    { sourceId: 'mtg:b', subject: '技术面试', start: day + 7 * 3600000, end: day + 8 * 3600000, meetingNo: '999888777', organizer: '同事甲' },
  ];
  const out = D.mergeMeetings(rows, { withCancelled: true });
  assert.equal(out.length, 2);
  assert.ok(!out.some(m => m.resched));
});
