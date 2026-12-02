'use strict';
// Issue #2：汇总时忽略的群和联系人。全部为合成数据，不连真实 WeLink。
// 覆盖：默认空不改行为；勾选的群不取消息、不进快照；名称关键字；读快照时按新设置立刻生效；定时汇总不再列出被忽略群里的 @我；设置归一化。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const D = require('../core/company-assistant/data');
const G = require('../core/company-assistant/digest');
const { CompanyAssistant, DEFAULT_SETTINGS } = require('../core/company-assistant/service');

const NOW = Date.parse('2026-12-01T10:00:00+08:00');
const reply = (stdout, code = 0) => ({ code, stdout: typeof stdout === 'string' ? stdout : JSON.stringify(stdout), stderr: '' });
const p2p = (account, name) => ({ group_id: '0', group_name: '', native_name: name, recent_conversation_type: 'CHAT_TYPE_P2P_MSG', staff_name: account, target_account: account });
const grp = (id, name) => ({ group_id: id, group_name: name, native_name: '', recent_conversation_type: 'CHAT_TYPE_GROUP_MSG', staff_name: '', target_account: '' });
const CONVS = [p2p('colleague_a', '同事甲'), grp('g-100', '项目群A'), grp('g-200', '部门大群'), grp('g-300', '值班通知群')];
const BASE = { colleague_a: 7100000000000000000n, 'g-100': 7200000000000000000n, 'g-200': 7400000000000000000n, 'g-300': 7500000000000000000n };
const history = conv => {
  const at = (n, sender, minutes, content, atList = []) => `{"at":${atList.length > 0},"atAccountList":${JSON.stringify(atList)},"content":${JSON.stringify(content)},"contentType":"TEXT_MSG","msgId":${(BASE[conv] + BigInt(n)).toString()},"sender":${JSON.stringify(sender)},"serverSendTime":${NOW - minutes * 60000}}`;
  const rows = { colleague_a: [at(1, 'colleague_a', 90, '评审材料能先帮我看一下吗？')], 'g-100': [at(1, 'colleague_b', 60, '@用户甲 版本转测定在下周一，请确认', ['owner'])],
    'g-200': [at(1, 'colleague_e', 70, '@用户甲 周报模板请今天下班前更新', ['owner'])], 'g-300': [at(1, 'bot', 80, '@用户甲 值班提醒', ['owner'])] }[conv] || [];
  return `{"respData":{"chatInfo":[${rows.join(',')}],"msgTotalCount":${rows.length}},"resultCode":"0","resultContext":"Operate Success"}`;
};

function assistant(t, settings = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-ignore-'));
  const queried = [];
  // WeLink 请求队列按时钟排间隔：sleep 推进合成时钟，不真等。
  let clock = NOW;
  const a = new CompanyAssistant({ dataDir: root, now: () => clock, sleep: async ms => { clock += ms; }, noTools: true, noTimer: true, bus: { latest: () => [], publish: () => true }, spawnRetryMs: 0,
    welinkRun: async args => {
      if (args[0] === 'auth') return reply('UID: owner\nToken: VALID');
      if (args[1] === 'query-recent-conversation') return reply({ app_service_id: 'x', conversation_info: CONVS, error: { error_code: 'IM.0000', error_msg: 'success' } });
      if (args[1] === 'query-history-message') { const conv = args[args.indexOf(args.includes('--group-id') ? '--group-id' : '--user-account') + 1]; queried.push(conv); return reply(history(conv)); }
      if (args[0] === 'contact' || args[0] === 'user') return reply('{}');
      return reply('{}');
    } });
  a.cli = () => 'fixture-cli';
  const login = { ok: true, uid: 'owner' };
  a.auth.status = () => ({ state: 'online', login, lastCheckAt: NOW });
  a.auth.check = async () => ({ state: 'online', login });
  a.write('settings.json', { email: 'fixture@example.invalid', myName: '用户甲', ...settings });
  t.after(() => { a.welinkGate?.flush?.(); a.auth.close?.(); a.digest?.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { a, queried };
}
const range = { start: NOW - 6 * 3600000, end: NOW };

test('默认：忽略名单为空，所有会话照常取，快照原样返回', async t => {
  assert.deepEqual(DEFAULT_SETTINGS.ignoreConversations, []);
  assert.deepEqual(DEFAULT_SETTINGS.ignoreKeywords, []);
  assert.equal(D.ignoreMatcher(DEFAULT_SETTINGS), null);
  const snap = { messages: { x: [1] }, conversations: [{ id: 'x', name: '群' }] };
  assert.equal(D.withoutIgnored(snap, DEFAULT_SETTINGS), snap, '没有忽略设置时不复制、不改快照');
  const { a, queried } = assistant(t);
  const got = await a.collectQuery('messages', range);
  assert.deepEqual(queried.sort(), ['colleague_a', 'g-100', 'g-200', 'g-300']);
  assert.ok(got.messages['g-200']?.length);
  assert.equal(got.scope.ignored, 0);
});

test('勾选的群和关键字命中的群不取消息、不进快照；范围说明写明忽略了几个', async t => {
  const { a, queried } = assistant(t, { ignoreConversations: [{ id: 'g-200', name: '部门大群', group: true }], ignoreKeywords: ['值班'] });
  const got = await a.collectQuery('messages', range);
  assert.deepEqual(queried.sort(), ['colleague_a', 'g-100'], '被忽略的会话一条 WeLink 查询都不发');
  assert.equal(got.messages['g-200'], undefined);
  assert.equal(got.messages['g-300'], undefined);
  assert.ok(got.messages['g-100']?.length && got.messages.colleague_a?.length, '其他会话照常');
  assert.equal(got.scope.ignored, 2);
  assert.ok(got.scope.conversations.every(c => !['g-200', 'g-300'].includes(c.id)));
  assert.ok(got.conversations.some(c => c.id === 'g-200'), '会话目录保留，设置页还能勾选或取消');
  // 查询工具的范围说明（助理回答里的“查询范围”）会提到忽略。
  const source = fs.readFileSync(path.join(__dirname, '../core/company-assistant/query-tool.js'), 'utf8');
  assert.match(source, /按用户设置忽略了 \$\{sc\.ignored\} 个群或联系人/);
});

test('改设置后不等下一轮取数：读快照立刻去掉被忽略的会话，定时汇总不再列出其中的 @我', t => {
  const { a } = assistant(t, { digestHours: 2 });
  const conv = (id, name, group) => ({ id, name, group });
  const msg = (conv, name, group, extra = {}) => ({ sourceId: `msg:${conv}:1`, key: '1', conv, convName: name, group, text: '请处理', sender: '同事', account: 'c', at: NOW - 60 * 60000, mine: false, atMe: group, ...extra });
  a.write(`raw-${D.dayKey(NOW)}.json`, { day: D.dayKey(NOW), at: NOW, login: { ok: true, uid: 'owner' }, meetings: [], calendar: [], mails: [],
    conversations: [conv('g-100', '项目群A', true), conv('g-200', '部门大群', true), conv('p', '同事甲', false)],
    messages: { 'g-100': [msg('g-100', '项目群A', true)], 'g-200': [msg('g-200', '部门大群', true)], p: [msg('p', '同事甲', false)] },
    scope: { conversations: [{ id: 'g-100' }, { id: 'g-200' }, { id: 'p' }] } });
  const before = G.digestPlan({ snapshot: a.snapshot(), settings: a.judgeSettings(), now: NOW });
  assert.ok(before.items.some(i => i.source === 'msg:g-200:1'), '设置前：部门大群的 @我 在汇总里');
  a.setSettings({ ignoreConversations: [{ id: 'g-200', name: '部门大群', group: true }] });
  const snap = a.snapshot();
  assert.equal(snap.messages['g-200'], undefined);
  assert.deepEqual(snap.scope.conversations.map(c => c.id), ['g-100', 'p']);
  assert.equal(snap.scope.ignored, 1);
  const after = G.digestPlan({ snapshot: snap, settings: a.judgeSettings(), now: NOW });
  assert.ok(!after.items.some(i => i.source === 'msg:g-200:1'), '设置后：部门大群不进定时汇总');
  assert.ok(after.items.some(i => i.source === 'msg:g-100:1') && after.items.some(i => i.source === 'msg:p:1'), '其他会话照常汇总');
  // 磁盘上的原始快照不改：取消忽略后马上恢复。
  a.setSettings({ ignoreConversations: [] });
  assert.ok(a.snapshot().messages['g-200']?.length);
});

test('设置归一化：去重、截断、关键字支持中英文逗号和换行；格式不对报人话', t => {
  const { a } = assistant(t);
  const next = a.setSettings({ ignoreConversations: [{ id: ' g-1 ', name: '群一', group: 1 }, { id: 'g-1', name: '重复' }, { id: '' }, null, { id: 'p-2', name: 'x'.repeat(80) }],
    ignoreKeywords: ' 通知，值班, 通知\n闲聊 ;  ' });
  assert.deepEqual(next.ignoreConversations, [{ id: 'g-1', name: '群一', group: true }, { id: 'p-2', name: 'x'.repeat(60), group: false }]);
  assert.deepEqual(next.ignoreKeywords, ['通知', '值班', '闲聊']);
  assert.throws(() => a.setSettings({ ignoreConversations: 'g-1' }), /重新勾选/);
  assert.equal(D.ignoreMatcher({ ignoreKeywords: ['TONGZHI'] })({ id: 'z', name: 'tongzhi群' }), true, '关键字不分大小写');
});

test('返工 r1：已生成的简报在提问取材、周报和页面里也去掉被忽略会话的条目，会议和磁盘原文不动', t => {
  const { a } = assistant(t);
  const day = D.dayKey(NOW);
  a.write(`raw-${day}.json`, { day, at: NOW, login: { ok: true, uid: 'owner' }, meetings: [], calendar: [], mails: [],
    conversations: [{ id: 'g-200', name: '部门大群', group: true }, { id: 'g-100', name: '项目群A', group: true }, { id: 'g-300', name: '值班通知群', group: true }], messages: {} });
  const brief = { day, by: 'agent', sections: [
    { key: 'awaiting', title: '等你回复', items: [{ source: 'msg:g-200:1', text: '部门大群里 @我 的事' }, { source: 'msg:g-100:2', text: '项目群A 的事' }, { source: 'msg:g-300:3', text: '值班提醒' }] },
    { key: 'meetings', title: '今天的会', items: [{ source: 'meeting:m1', when: '10:00', subject: '周会' }] }] };
  a.write(`brief-${day}.json`, brief);
  assert.deepEqual(a.briefView(day), brief, '没有忽略设置时简报原样');
  assert.match(a.todayDigest().text, /部门大群里 @我 的事/, '设置前照常');
  a.setSettings({ ignoreConversations: [{ id: 'g-200', name: '部门大群', group: true }], ignoreKeywords: ['值班'] });
  const digest = a.todayDigest().text;
  assert.doesNotMatch(digest, /部门大群里 @我 的事|值班提醒/, '提问用的今天摘要不带被忽略会话');
  assert.match(digest, /项目群A 的事/); assert.match(digest, /周会/);
  const view = a.briefView(day);
  assert.deepEqual(view.sections[0].items.map(i => i.source), ['msg:g-100:2']);
  assert.equal(view.sections[1].items.length, 1, '会议条目照留');
  assert.equal(a.status().brief.sections[0].items.length, 1, '页面「今天」同样不显示');
  assert.equal(a.brief(day).sections[0].items.length, 3, '磁盘上的简报不改，取消忽略即恢复');
  // 周报取材（answer 的 weekly 分支）读的是 briefView
  assert.match(fs.readFileSync(path.join(__dirname, '../core/company-assistant/service.js'), 'utf8'), /brief: this\.briefView\(d\)/);
  assert.equal(D.convOfSource('msg:g-1:abc'), 'g-1');
  assert.equal(D.convOfSource('meeting:m1'), null);
});

test('返工 r1：关键字按不分大小写去重；手机专用群不算进「忽略了几个」', async t => {
  const { a } = assistant(t, { phone: { groupId: 'g-300', groupName: '值班通知群' }, ignoreKeywords: ['值班'] });
  assert.deepEqual(a.setSettings({ ignoreKeywords: 'Test, test，TEST，通知' }).ignoreKeywords, ['Test', '通知']);
  a.setSettings({ ignoreKeywords: ['值班'] });
  const got = await a.collectQuery('messages', range);
  assert.equal(got.scope.ignored, 0, '关键字只命中手机专用群时不计数（它本来就不取）');
});
