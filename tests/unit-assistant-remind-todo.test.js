'use strict';
// 助理提醒与待办（2026-12-10，用户反馈三条）：
// #894 提醒关不掉、显示 4 条只弹出 2 条；#517 助理记的待办过一周问不回来；#920 提醒没过滤自己发的消息。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const D = require('../core/company-assistant/data');
const T = require('../renderer/company-assistant-today');
const { CompanyAssistant } = require('../core/company-assistant/service');

const DAY = '2026-12-10';
const at = hm => D.zonedAt(DAY, hm + ':00');
const H = 3600000;
const clock = ms => { const d = new Date(ms + 8 * H); return String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0'); };

function assistant(t, now = at('15:00')) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asst-remind-'));
  const a = new CompanyAssistant({ dataDir: root, now: () => now, noTools: true, noTimer: true, bus: { latest: () => [], publish: () => true } });
  t.after(() => { try { a.close(); } catch { /* 已关 */ } fs.rmSync(root, { recursive: true, force: true }); });
  return a;
}
const SYS = [
  { id: 'await:c1:k1', kind: 'awaiting-reply', title: '同事甲 等你回复 5 小时', text: '私聊 10:00：周报口径', detail: { source: 'msg:c1:k1' } },
  { id: 'kw:c2:k2', kind: 'keyword', title: '关注词「评审」：同事乙 在 项目群', text: '明天评审', detail: { source: 'msg:c2:k2' } },
  { id: 'commit:x:2026-12-10:day', kind: 'commitment-due', title: '今天到期：给合作方发材料', text: '给合作方发材料' },
  { id: 'overbooked:2026-12-10', kind: 'overbooked', title: '今天的会议/日程记录有重叠或连续安排', text: '「项目周会」和「方案评审」时间重叠' },
];

test('#894 今天栏：4 条提醒全部列出（不再只取最新 2 条），计数与列出的条数一致', t => {
  const a = assistant(t);
  // 等你回复、答应的事在今天栏已有自己的行（不重复列），这里用另外 4 种系统提醒。
  const four = [SYS[1], SYS[3], { id: 'kw:c3:k3', kind: 'keyword', title: '关注词「周报」：同事丙', text: '周报今天交' }, { id: 'summary:2026-12-10', kind: 'day-summary', title: '下班前小结', text: '还有 2 条私聊待回' }];
  a.saveState({ notices: four.map((n, i) => ({ ...n, at: at('14:0' + i) })) });
  const st = a.status();
  assert.equal(st.notices.length, 4);
  const m = T.buildToday({ day: DAY, notices: st.notices }, at('15:00'), { clock, day: DAY });
  assert.equal(m.rows.filter(r => r.src === 'reminder').length, 4);
});

test('#894 系统提醒点「知道了」（记进 done）后不再出现在今天栏，其余照常', t => {
  const a = assistant(t);
  a.saveState({ notices: SYS.map((n, i) => ({ ...n, at: at('14:0' + i) })) });
  a.markDone('kw:c2:k2');
  const ids = a.status().notices.map(n => n.id);
  assert.equal(ids.length, 3);
  assert.ok(!ids.includes('kw:c2:k2'));
  a.markDone('kw:c2:k2', false);   // 撤回后重新出现
  assert.ok(a.status().notices.some(n => n.id === 'kw:c2:k2'));
});

// 从页面源码里取出 d5Acts，配上最小的 esc / busyBtn 跑一遍：每条提醒都有能点掉的按钮。
function d5Acts() {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/company-assistant-page.js'), 'utf8');
  const body = src.slice(src.indexOf('  function d5Acts(r) {'), src.indexOf('  function d5Row(r, inTab) {'));
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  return new Function('esc', 'busyBtn', body + '\nreturn d5Acts;')(esc, new Set());
}

test('#894 每条提醒都能关：桌宠定时提醒给「完成 / 10 分钟后」，系统提醒给「知道了」', () => {
  const acts = d5Acts();
  const timer = acts({ src: 'reminder', notice: { id: 'pet-reminder:1', kind: 'reminder', detail: { reminderId: 'pet-reminder:1' }, chips: [{ id: 'done', label: '完成' }] } });
  assert.match(timer, /data-ca="rem-done:pet-reminder:1"/);
  assert.match(timer, /data-ca="rem-snooze:pet-reminder:1"/);
  for (const n of SYS) {
    const html = acts({ src: 'reminder', notice: n });
    assert.ok(html.includes(`data-ca="notice-off:${n.id}"`), n.kind + ' 要有「知道了」');
    assert.match(html, />知道了</);
  }
});

test('#517 助理记的待办：pet_remind op=todo 记下，8 天后换会话 op=list 仍能查到；做完的 includeDone 也能查到', t => {
  let now = at('10:00');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asst-remind-'));
  const a = new CompanyAssistant({ dataDir: root, now: () => now, noTools: true, noTimer: true, bus: { latest: () => [], publish: () => true } });
  t.after(() => { try { a.close(); } catch { /* 已关 */ } fs.rmSync(root, { recursive: true, force: true }); });
  // 助理工具 pet_remind 原样转给 petReminders.execute（hub-tools.js）。
  const tool = { call: async (name, args) => a.petReminders.execute(args) };
  return (async () => {
    const r1 = await tool.call('pet_remind', { op: 'todo', title: '整理项目周会纪要' });
    const r2 = await tool.call('pet_remind', { op: 'todo', title: '给合作方回方案评审意见' });
    assert.match(r1.message, /我的待办/);
    // 不弹提醒：不进今天栏的提醒，进「我的待办」
    assert.equal(a.status().notices.length, 0);
    assert.deepEqual(a.status().todos.today.map(x => x.title).sort(), ['整理项目周会纪要', '给合作方回方案评审意见'].sort());
    a.petReminders.acknowledge([r2.todo.id]);   // 在今天栏或桌宠卡片里勾掉
    now += 8 * 24 * H;   // 一周多以后，新会话里再问
    const list = await tool.call('pet_remind', { op: 'list', includeDone: true });
    assert.deepEqual(list.reminders.map(x => x.title), ['整理项目周会纪要']);
    assert.deepEqual(list.done.map(x => x.title), ['给合作方回方案评审意见']);
  })();
});

test('#517 工具循环：todo 不当成「提醒缺时间」拦下（原话带「周五前」也照记）', () => {
  const TL = require('../core/company-assistant/toolloop-job');
  let ran = null;
  const tools = TL.buildTools({ feature: 'desk', hubTools: { invoke: async req => { ran = req; return { ok: true }; } }, callerId: 'x', question: '帮我记一下：周五前交周报', now: at('10:00'), nowText: '12-10 10:00' });
  const remind = tools.find(x => x.name === 'pet_remind');
  assert.ok(remind, '桌面助理有 pet_remind');
  return remind.run({ op: 'todo', title: '周五前交周报' }, {}).then(out => {
    assert.ok(!out?.notExecuted, '不应被时间拦截');
    assert.equal(ran?.arguments?.op, 'todo');
  });
});

test('#517 提问规则写明：待办用 op=todo 记、问起先 list，不写成文件', () => {
  const src = fs.readFileSync(path.join(__dirname, '../core/company-assistant/service.js'), 'utf8');
  assert.match(src, /pet_remind op=todo/);
  assert.match(src, /pet_remind op=list/);
  assert.match(src, /不要把待办写成文件/);
});

// #920 提醒里出现我自己发的消息。夹具：本人工号 + 手机设置里后加的额外工号（取数时还没加，缓存行没认成「我」）。
function selfFixture() {
  const R = require('../core/company-assistant/reminders');
  const B = require('../core/company-assistant/brief');
  const now = Date.parse('2026-12-10T15:00:00+08:00'), ME = '00200002', ALT = 'y300001';
  const grp = { id: 'g1', name: '项目周会', group: true }, grp2 = { id: 'g2', name: '技术交流群', group: true };
  const raw = (conv, list) => D.messages({ chatInfo: list }, conv, ME, { names: new Map([['00300003', '同事甲']]) });
  const g1 = raw(grp, [{ msgId: '101', sender: '00300003', content: '下午评审材料放哪了', serverSendTime: now - 5 * H },
    { msgId: '102', sender: ME, content: '我上传到共享盘了，评审方案在第三页', serverSendTime: now - 4 * H }]);
  const g2 = raw(grp2, [{ msgId: '201', sender: ALT, content: '@所有人 明天评审方案截止，请大家今晚提交', serverSendTime: now - 2 * H, at: true, atAccountList: [] }]);
  const snapshot = { at: now, login: { ok: true, uid: ME }, conversations: [grp, grp2], messages: { g1, g2 }, meetings: [], calendar: [], mails: [] };
  const settings = { workdays: [1, 2, 3, 4, 5], keywords: ['评审方案'], keywordSince: 0, lookbackHours: 36, phone: { extraIds: [ALT], extraIdsOwner: ME } };
  return { R, B, now, snapshot, settings, day: D.dayKey(now) };
}

test('#920 今天栏「群聊」：摘要不引用我自己发的话；我用额外工号发的 @所有人 不进群聊', () => {
  const { B, now, snapshot, settings, day } = selfFixture();
  const groups = B.fallbackBrief(snapshot, { day, now, settings }).sections.find(s => s.key === 'groups')?.items || [];
  assert.ok(!groups.some(i => i.source === 'msg:g1:102'), '不引用我发的 msg:g1:102');
  assert.ok(!groups.some(i => i.source === 'msg:g2:201'), '我自己的 @所有人 不进群聊');
  assert.ok(groups.some(i => i.source === 'msg:g1:101'), '同一群里别人的话照常列');
});

test('#920 关注词提醒：我用额外工号发的含关注词消息不弹提醒', () => {
  const { R, now, snapshot, settings } = selfFixture();
  assert.equal(R.dueNotices({ snapshot, settings, now }).filter(n => n.kind === 'keyword').length, 0);
});

test('#920 AI 简报：把我自己发的消息写成「等你回复」「群聊」的条目丢掉', () => {
  const { B, now, snapshot, settings, day } = selfFixture();
  const ai = '```json\n' + JSON.stringify({ awaiting: [{ source: 'msg:g1:102', text: '评审材料位置 → 回复同事' }], groups: [{ source: 'msg:g2:201', text: '明天评审方案截止 → 今晚提交' }] }) + '\n```';
  const pb = B.parseAgentBrief(ai, snapshot, { day, now, settings });
  const all = pb.sections.filter(s => s.key !== 'meetings').flatMap(s => s.items.map(i => i.source));
  assert.ok(!all.includes('msg:g1:102'));
  assert.ok(!all.includes('msg:g2:201'));
});

// ---- 复审返工（Antigravity 4 个 P1 + 3 个 P2）----
function deskTools(question, calls) {
  const TL = require('../core/company-assistant/toolloop-job');
  const tools = TL.buildTools({ feature: 'desk', hubTools: { invoke: async req => { calls.push(req.arguments); return { ok: true }; } }, callerId: 'x', question, now: at('10:00'), nowText: '12-10 10:00' });
  return tools.find(x => x.name === 'pet_remind');
}

test('复审 P1-1 同一轮先设定时提醒、再记待办：待办照记，不被去重吞掉；同标题待办只记一次', async () => {
  const calls = [], remind = deskTools('明天 9 点提醒我开会，顺便记个待办：整理周报', calls);
  await remind.run({ op: 'add', title: '开会', at: '2026-12-11T09:00:00' }, {});
  const out = await remind.run({ op: 'todo', title: '整理周报' }, {});
  assert.ok(!out?.duplicate, '待办不该被当成重复');
  assert.deepEqual(calls.map(a => a.op), ['add', 'todo']);
  const again = await remind.run({ op: 'todo', title: '整理 周报' }, {});
  assert.equal(again.duplicate, true);
  assert.equal(calls.length, 2);
});

test('复审 P1-2 includeDone 只列 30 天内真正做完的：取消、删掉、自动收起的不算；详情截到 200 字', t => {
  let now = at('10:00');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asst-remind-'));
  const a = new CompanyAssistant({ dataDir: root, now: () => now, noTools: true, noTimer: true, bus: { latest: () => [], publish: () => true } });
  t.after(() => { try { a.close(); } catch { /* 已关 */ } fs.rmSync(root, { recursive: true, force: true }); });
  const pr = a.petReminders;
  const old = pr.execute({ op: 'todo', title: '很久以前做完的' }).todo, done = pr.execute({ op: 'todo', title: '刚做完的', detail: '甲'.repeat(500) }).todo;
  const gone = pr.execute({ op: 'todo', title: '删掉的' }).todo, cancelled = pr.execute({ op: 'todo', title: '取消的' }).todo;
  pr.acknowledge([old.id]);
  now += 40 * 24 * H;
  pr.acknowledge([done.id]);
  pr.todoAction({ type: 'remove', id: gone.id });
  pr.execute({ op: 'cancel', id: cancelled.id });
  // 直接读文件看：40 天前完成的那条还在文件里（没写到触发清理），读路径要自己按窗口筛
  const list = pr.execute({ op: 'list', includeDone: true });
  assert.deepEqual(list.done.map(x => x.title), ['刚做完的']);
  assert.equal(list.done[0].detail.length, 200);
});

test('复审 P1-3 op=todo 带时间直接报错（改用 add）；原话明确要到点提醒时，模型改调 todo 也按提醒设时间', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asst-remind-'));
  const a = new CompanyAssistant({ dataDir: root, now: () => at('10:00'), noTools: true, noTimer: true, bus: { latest: () => [], publish: () => true } });
  t.after(() => { try { a.close(); } catch { /* 已关 */ } fs.rmSync(root, { recursive: true, force: true }); });
  assert.throws(() => a.petReminders.execute({ op: 'todo', title: '开评审会', at: '2026-12-11T09:00:00' }), /op=add/);
  const calls = [], remind = deskTools('明早 9 点提醒我开评审会', calls);
  await remind.run({ op: 'todo', title: '开评审会' }, {});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].op, 'add');
  assert.match(String(calls[0].at), /^2026-12-11T09:00/);
});

test('复审 P1-4 简报输入里我用额外工号发的话标成「我」；滤掉本人消息不算「找不到出处」', () => {
  const { B, now, snapshot, settings, day } = selfFixture();
  const lines = B.inlineMessages(snapshot, { now, settings }).lines.join('\n');
  assert.match(lines, /\[msg:g2:201\][^\n]*我/);
  assert.doesNotMatch(lines, /\[msg:g2:201\][^\n]*（@所有人）/);
  const file = B.briefInputFile(snapshot, { day, now, settings });
  assert.match(String(file.text || file), /\[msg:g2:201\][^\n]*我/);
  const ai = '```json\n' + JSON.stringify({ awaiting: [{ source: 'msg:g1:102', text: '评审材料位置 → 回复同事' }] }) + '\n```';
  assert.equal(B.parseAgentBrief(ai, snapshot, { day, now, settings }).dropped || 0, 0);
});

test('复审 P2-5/6/7 { todo: "…" } 认作记待办；待办带详情；纯「记个待办」不内联 WeLink 材料', async t => {
  const calls = [], remind = deskTools('帮我记一下整理方案', calls);
  await remind.run({ todo: '整理方案' }, {});
  assert.deepEqual(calls[0], { op: 'todo', title: '整理方案' });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asst-remind-'));
  const a = new CompanyAssistant({ dataDir: root, now: () => at('10:00'), noTools: true, noTimer: true, bus: { latest: () => [], publish: () => true } });
  t.after(() => { try { a.close(); } catch { /* 已关 */ } fs.rmSync(root, { recursive: true, force: true }); });
  const r = a.petReminders.execute({ op: 'todo', title: '交周报', detail: '按项目周会口径' });
  assert.equal(a.petReminders.execute({ op: 'list' }).reminders.find(x => x.id === r.todo.id).detail, '按项目周会口径');
  const TL = require('../core/company-assistant/toolloop-job');
  assert.deepEqual(TL.inlineIntents('帮我记个待办：周五前交周报', () => ['commitments', 'weekly']), []);
  assert.notDeepEqual(TL.inlineIntents('查一下我有什么待办', () => ['commitments']), []);
});
