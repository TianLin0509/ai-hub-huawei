'use strict';
// RSI 第二轮 R1：助理「收集会议」「收集 WeLink 群聊」两个独立开关（默认开，老用户不变）。全部为合成数据，不连真实 WeLink。
// 覆盖：默认值；关会议后后台取数和即时查询都不发会议/日程命令；关群聊后不取任何群消息、私聊照取；读快照与长期档案也按开关去掉群；设置归一化。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const D = require('../core/company-assistant/data');
const { CompanyAssistant, DEFAULT_SETTINGS } = require('../core/company-assistant/service');

const NOW = Date.parse('2026-12-01T10:00:00+08:00');
const reply = (stdout, code = 0) => ({ code, stdout: typeof stdout === 'string' ? stdout : JSON.stringify(stdout), stderr: '' });
const p2p = (account, name) => ({ group_id: '0', group_name: '', native_name: name, recent_conversation_type: 'CHAT_TYPE_P2P_MSG', staff_name: account, target_account: account });
const grp = (id, name) => ({ group_id: id, group_name: name, native_name: '', recent_conversation_type: 'CHAT_TYPE_GROUP_MSG', staff_name: '', target_account: '' });
const CONVS = [p2p('colleague_a', '同事甲'), grp('g-100', '项目群A'), grp('g-200', '部门大群')];
const BASE = { colleague_a: 7100000000000000000n, 'g-100': 7200000000000000000n, 'g-200': 7400000000000000000n };
const history = conv => {
  const at = (n, sender, minutes, content, atList = []) => `{"at":${atList.length > 0},"atAccountList":${JSON.stringify(atList)},"content":${JSON.stringify(content)},"contentType":"TEXT_MSG","msgId":${(BASE[conv] + BigInt(n)).toString()},"sender":${JSON.stringify(sender)},"serverSendTime":${NOW - minutes * 60000}}`;
  const rows = { colleague_a: [at(1, 'colleague_a', 90, '评审材料能先帮我看一下吗？')], 'g-100': [at(1, 'colleague_b', 60, '@用户甲 版本转测定在下周一', ['owner'])],
    'g-200': [at(1, 'colleague_e', 70, '@用户甲 周报今天更新', ['owner'])] }[conv] || [];
  return `{"respData":{"chatInfo":[${rows.join(',')}],"msgTotalCount":${rows.length}},"resultCode":"0","resultContext":"Operate Success"}`;
};
const isMeetingCmd = args => args[0] === 'meeting' || args[0] === 'calendar' || args.includes('meeting') || args.includes('calendar') || args.some(a => /meeting|calendar|schedule/i.test(String(a)));

function assistant(t, settings = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-sources-'));
  const queried = [], commands = [];
  let clock = NOW;
  const a = new CompanyAssistant({ dataDir: root, now: () => clock, sleep: async ms => { clock += ms; }, noTools: true, noTimer: true, bus: { latest: () => [], publish: () => true }, spawnRetryMs: 0,
    welinkRun: async args => {
      commands.push(args);
      if (args[0] === 'auth') return reply('UID: owner\nToken: VALID');
      if (args[1] === 'query-recent-conversation') return reply({ app_service_id: 'x', conversation_info: CONVS, error: { error_code: 'IM.0000', error_msg: 'success' } });
      if (args[1] === 'query-history-message') { const conv = args[args.indexOf(args.includes('--group-id') ? '--group-id' : '--user-account') + 1]; queried.push(conv); return reply(history(conv)); }
      return reply('{}');
    } });
  a.cli = () => 'fixture-cli';
  const login = { ok: true, uid: 'owner' };
  a.auth.status = () => ({ state: 'online', login, lastCheckAt: NOW });
  a.auth.check = async () => ({ state: 'online', login });
  a.write('settings.json', { email: 'fixture@example.invalid', myName: '用户甲', ...settings });
  t.after(() => { a.welinkGate?.flush?.(); a.auth.close?.(); a.digest?.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { a, queried, commands };
}
const range = { start: NOW - 6 * 3600000, end: NOW };

test('默认两个开关都开：老用户 settings.json 没有这两项时行为不变', async t => {
  assert.equal(DEFAULT_SETTINGS.collectMeetings, true);
  assert.equal(DEFAULT_SETTINGS.collectGroups, true);
  assert.equal(D.ignoreMatcher(DEFAULT_SETTINGS), null, '默认不额外过滤任何会话');
  const { a, queried, commands } = assistant(t);
  assert.equal(a.settings().collectMeetings, true);
  await a.collect({ priority: 'user' });
  assert.ok(commands.some(isMeetingCmd), '默认照常查会议和日程');
  assert.deepEqual([...new Set(queried)].sort(), ['colleague_a', 'g-100', 'g-200']);
});

test('关「收集会议」：后台取数不发会议/日程命令，覆盖状态写「已关」；消息照取', async t => {
  const { a, queried, commands } = assistant(t, { collectMeetings: false });
  const snap = await a.collect({ priority: 'user' });
  assert.equal(commands.filter(isMeetingCmd).length, 0, '不应再发会议或日程查询：' + JSON.stringify(commands.filter(isMeetingCmd)));
  assert.deepEqual(snap.meetings, []);
  assert.deepEqual(snap.calendar, []);
  assert.equal(snap.meetingCoverage.status, 'off');
  assert.equal(snap.calendarCoverage.status, 'off');
  assert.equal(snap.calendarNeedsSetup, false, '关了会议就不再催配邮箱日历');
  assert.ok(!snap.errors.some(e => /会议|日程/.test(e.label)), '不把「已关」当错误');
  assert.ok(queried.includes('colleague_a') && queried.includes('g-100'), '消息不受影响');
});

test('关「收集会议」：即时查询会议也不发命令，返回「已关」说明', async t => {
  const { a, commands } = assistant(t, { collectMeetings: false });
  const snap = await a.collectQuery('meetings', range);
  assert.equal(commands.filter(isMeetingCmd).length, 0);
  assert.equal(snap.meetingCoverage.status, 'off');
  assert.match(snap.meetingCoverage.reasonLabel, /已关/);
});

test('关「收集 WeLink 群聊」：后台和即时查询都不取任何群，私聊照取', async t => {
  const { a, queried } = assistant(t, { collectGroups: false });
  const snap = await a.collect({ priority: 'user' });
  assert.deepEqual([...new Set(queried)], ['colleague_a']);
  assert.ok(!Object.keys(snap.messages).some(id => id.startsWith('g-')));
  assert.equal(snap.scope.groupsOff, true);
  queried.length = 0;
  const got = await a.collectQuery('messages', range);
  assert.deepEqual([...new Set(queried)], ['colleague_a']);
  assert.ok(got.messages.colleague_a?.length);
  assert.ok(!got.messages['g-100']);
});

test('关群聊后读旧快照立刻生效：群消息去掉；消息只带 group 标记、目录里没有也认得出', () => {
  const s = { ...DEFAULT_SETTINGS, collectGroups: false };
  const snap = { conversations: [{ id: 'p1', name: '同事', group: false }], messages: { p1: [{ group: false }], g9: [{ group: true, convName: '旧群' }] }, scope: {} };
  const out = D.withoutIgnored(snap, s);
  assert.deepEqual(Object.keys(out.messages), ['p1']);
  const brief = { sections: [{ items: [{ source: 'msg:g9:1', group: true, convName: '旧群' }, { source: 'msg:p1:1' }, { source: 'mtg:x' }] }] };
  assert.deepEqual(D.briefWithoutIgnored(brief, s, snap.conversations).sections[0].items.map(i => i.source), ['msg:p1:1', 'mtg:x']);
});

test('关群聊后长期档案也跳过群（不补档、不检索）', t => {
  const { a } = assistant(t, { collectGroups: false });
  const skip = a.archive.ignored();
  assert.equal(skip('g-100', { name: '项目群A', group: true }), true);
  assert.equal(skip('colleague_a', { name: '同事甲', group: false }), false);
});

test('设置归一化：只认显式 false 为关，其他值都按开', t => {
  const { a } = assistant(t);
  a.setSettings({ collectMeetings: false, collectGroups: false });
  assert.equal(a.settings().collectMeetings, false);
  assert.equal(a.settings().collectGroups, false);
  a.setSettings({ collectMeetings: true, collectGroups: 'yes' });
  assert.equal(a.settings().collectMeetings, true);
  assert.equal(a.settings().collectGroups, true);
});

test('关「收集会议」后，当天旧快照里的会不再出会前卡', () => {
  const R = require('../core/company-assistant/reminders');
  const DAY = '2026-12-10', at = hm => D.zonedAt(DAY, hm + ':00');
  const snap = { day: DAY, meetings: [{ sourceId: 'meeting:a', occurrenceId: 'meeting:a:t', subject: '架构评审', start: at('14:00'), end: at('15:00') }], calendar: [], messages: {}, mails: [] };
  const base = { workdays: [0, 1, 2, 3, 4, 5, 6], prepMinutes: 15 };
  assert.equal(R.dueNotices({ snapshot: snap, now: at('13:50'), settings: base }).filter(n => n.kind === 'meeting-prep').length, 1, '默认照常出卡');
  assert.equal(R.dueNotices({ snapshot: snap, now: at('13:50'), settings: { ...base, collectMeetings: false } }).filter(n => n.kind === 'meeting-prep').length, 0);
});

// ---- 复审返工（P1-1、P2-2、P2-3）----
test('P1-1 关「收集会议」立即生效：读快照和读简报都隐去当天旧会议与日程，消息和邮件照留，磁盘原件不改', t => {
  const s = { ...DEFAULT_SETTINGS, collectMeetings: false };
  const snap = { day: '2026-12-01', meetings: [{ sourceId: 'meeting:a:r1' }], calendar: [{ sourceId: 'cal:b:r1' }], mails: [{ sourceId: 'mail:m1' }], conversations: [{ id: 'p1', group: false }], messages: { p1: [{ group: false }] }, scope: {} };
  const view = D.withoutIgnored(snap, s);
  assert.deepEqual(view.meetings, []); assert.deepEqual(view.calendar, []);
  assert.equal(view.mails.length, 1); assert.deepEqual(Object.keys(view.messages), ['p1']);
  assert.equal(snap.meetings.length, 1, '原对象不改');
  const brief = { sections: [{ key: 'now', items: [{ source: 'meeting:a:r1' }, { source: 'msg:p1:1' }] }, { key: 'meetings', items: [{ source: 'cal:b:r1' }, { source: 'x' }] }, { key: 'mail', items: [{ source: 'mail:m1' }] }] };
  const out = D.briefWithoutIgnored(brief, s, snap.conversations);
  assert.deepEqual(out.sections.map(x => x.items.map(i => i.source)), [['msg:p1:1'], [], ['mail:m1']]);
  // 服务层：snapshot() 与 briefView() 都走这条路
  const { a } = assistant(t, { collectMeetings: false });
  const day = D.dayKey(NOW);
  a.write(`raw-${day}.json`, { ...snap, day, at: NOW, login: { ok: true, uid: 'owner' } });
  a.write(`brief-${day}.json`, { day, by: 'rules', sections: brief.sections });
  assert.deepEqual(a.snapshot(day).meetings, []);
  assert.deepEqual(a.briefView(day).sections.find(x => x.key === 'meetings').items, []);
  assert.equal(a.read(`raw-${day}.json`).meetings.length, 1, '磁盘快照不删，重新打开即恢复');
});

test('P2-2 设置页「最近一次取数」把 off 显示为「已关」', () => {
  const QS = require('../renderer/company-assistant-query-status');
  const st = QS.queryStatus({ status: 'off', reasonLabel: '已关闭「收集会议」' }, null, 0);
  assert.equal(st.label, '已关');
  assert.match(st.detail, /已关闭/);
});

test('P2-3 先关会议的新用户：邮件报 Exchange 未配置时照样自动配一次邮箱并重查邮件', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-sources-mail-'));
  let configured = false, clock = NOW; const commands = [];
  const a = new CompanyAssistant({ dataDir: root, now: () => clock, sleep: async ms => { clock += ms; }, noTools: true, noTimer: true, bus: { latest: () => [], publish: () => true }, spawnRetryMs: 0,
    welinkRun: async args => {
      commands.push(args.join(' '));
      if (args[0] === 'auth') return reply('UID: owner\nToken: VALID');
      if (args[0] === 'mail' && args[1] === 'autodiscover') { configured = true; return reply('ok'); }
      if (args[0] === 'mail' && args[1] === 'list') return configured ? reply({ mails: [] }) : { code: 1, stdout: '', stderr: 'Exchange server domain not found' };
      if (args[1] === 'query-recent-conversation') return reply({ app_service_id: 'x', conversation_info: [], error: { error_code: 'IM.0000', error_msg: 'success' } });
      return reply('{}');
    } });
  a.cli = () => 'fixture-cli';
  const login = { ok: true, uid: 'owner' };
  a.auth.status = () => ({ state: 'online', login, lastCheckAt: NOW });
  a.auth.check = async () => ({ state: 'online', login });
  a.write('settings.json', { email: 'fixture@example.invalid', collectMeetings: false });
  t.after(() => { a.welinkGate?.flush?.(); a.auth.close?.(); a.digest?.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const snap = await a.collect({ priority: 'user' });
  assert.ok(commands.some(c => c.startsWith('mail autodiscover')), '应自动配一次邮箱：' + commands.join(' | '));
  assert.equal(snap.calendarNeedsSetup, false, '配好后不再弹「邮件和日历暂不可用」');
});
