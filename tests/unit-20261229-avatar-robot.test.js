'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { CompanyAssistant } = require('../core/company-assistant/service');
const { FleetService } = require('../core/avatar/fleet');
const F = require('../core/avatar/fleet-rules');
const { registerAvatarIpc } = require('../main/ipc/avatar-handlers');
const me = 'm00000001', member = 'w00000002', other = 'a00000003';
const assistantAccount = 'dig_m00000001_test';
const group = (id = '901') => ({ id, type: 'group', name: '答疑群' + id, action: 'draft' });
const sample = { action: 'draft', confidence: 90, reply: '**结论**\n请查看群内材料。', basis: '群内材料' };
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(fn) {
  for (let i = 0; i < 300; i++) { if (fn()) return; await new Promise(r => setTimeout(r, 3)); }
  assert.fail('等待机器人处理超时');
}

function make(t, { unbound = false } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'robot-avatar-'));
  const x = { now: 1798555400000, owner: me, sent: [], prompts: [], personal: [], phone: [], next: 0, bound: !unbound };
  const rt = {
    resolveRuntime(feature) { assert.equal(feature, 'avatar'); return { mode: 'interface', feature }; },
    async runInterface(request) {
      x.prompts.push(request);
      if (x.waiting) await x.waiting;
      return { ok: true, text: JSON.stringify(x.answer || sample) };
    },
  };
  let f;
  const a = new CompanyAssistant({
    dataDir, now: () => x.now, noTimers: true, noTools: true, getAvatarService: () => f,
    welinkRun: async args => { x.personal.push(args); throw new Error('不可调用个人号'); },
    welinkBot: { manual: true, appName: '答疑员', log() {} },
    welinkGroup: { findCommand: () => null, resolveCodeAgent: () => ({}), runOnce: () => { throw new Error('禁止调用真实模型'); } },
  });
  a.auth.status = () => ({ state: x.authState || (x.owner ? 'online' : 'signed-out'), login: { ok: !!x.owner, uid: x.owner, unverified: !!x.verifying } });
  a.snapshot = () => ({ at: x.now, login: { ok: true, uid: x.owner }, conversations: [{ id: '901', group: true, name: '答疑群' }],
    messages: { '901': [{ text: '个人群历史不可见', account: 'test', key: 'private', at: x.now }] } });
  a.archive.owner = () => x.owner || null;
  a.phone.receive = msg => { x.phone.push(msg); };
  const bot = a.bot;
  bot.hasCred = () => x.bound;
  bot.start = () => { x.starts = (x.starts || 0) + 1; bot.stopped = false; bot.phase = 'ready'; };
  bot.send1 = frame => { if (x.fail) return false; x.sent.push(frame); return true; };
  bot.save({ name: '答疑员', createdAt: x.now, bindingId: 'local-test-id', boundOwner: me });
  f = new FleetService({ dataDir, noTimer: true, now: () => x.now, getAssistant: () => a, featureRuntime: rt,
    createSession: () => { x.personal.push('session'); throw new Error('禁止个人会话'); } });
  f.legacy.myTexts = () => { x.personal.push('myTexts'); return []; };
  f.legacy.roster = () => ({ people: x.people || {} });
  f.ensureNames = () => Promise.resolve();
  f.selfPortrait = () => { x.personal.push('portrait'); return null; };
  f.start();
  t.after(() => { f.close(); a.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const create = async patch => {
    const r = await f.create({ identity: 'bot', expectedOwner: me, enabled: true, confirmRobotBind: true,
      expectedBindingKey: f.status().robot.bindingKey, targets: [group()], ...patch });
    return r.createdId;
  };
  const frame = ({ sender = me, gid = '901', text = '@答疑员\u2005群内材料怎么找？', mid = 'q' + (++x.next), creator = assistantAccount, ...p } = {}) => {
    bot.onFrame(JSON.stringify({ type: 'invoke', action: 'chat',
      payload: { imGroupId: gid, toolSessionId: 'ts-' + gid, welinkSessionId: 'ws-' + gid, assistantAccount: creator,
        messageId: mid, sendUserAccount: sender, text, ...p } }));
  };
  const idle = async () => { await tick(); await until(() => !f.robots.active.size); };
  const replies = () => x.sent.filter(r => r.event?.type === 'text.done');
  const auto = (id, groups = [group()]) => f.setAutoSend(id, { on: true, ack: true, scope: 'convs', convs: groups });
  return { x, a, f, bot, frame, create, idle, replies, auto, dataDir };
}

test('创建两种身份，个人存量不可换成机器人；未绑定能先配置，空范围不可启用', async t => {
  const { x, f, create, bot } = make(t, { unbound: true });
  const id = await create({ enabled: false, targets: [], notes: '只答本组流程' });
  let r = f.status();
  assert.equal(r.robot.bound, false);
  assert.equal(r.avatars[0].enabled, false);
  await assert.rejects(f.update(id, { enabled: true }), /选择一个群/);
  await assert.rejects(f.update(id, { identity: 'personal' }), /身份/);
  await assert.rejects(f.oneClickSetup({ expectedOwner: me, avatarId: id, targets: [group()] }), /机器人/);
  await assert.rejects(f.oneClickSetup({ expectedOwner: me, identity: 'bot', targets: [group()] }), /机器人/);
  x.bound = true;
  await assert.rejects(f.update(id, { targets: [group()], enabled: true }), /确认/);
  r = await f.update(id, { expectedOwner: me, targets: [group()], enabled: true, confirmRobotBind: true, expectedBindingKey: f.status().robot.bindingKey });
  assert.equal(r.robot.connected, true);
  assert.equal(r.avatars[0].notes, '只答本组流程');
  assert.equal(r.avatars[0].identity, 'bot');
  assert.equal(r.avatars[0].autoSend.on, false);
  assert.equal(bot.stopped, false);
  assert.equal(f.timer, null);
  assert.deepEqual(x.personal, []);
  const person = F.newAvatar({ tpl: 'blank', id: 'person', now: x.now }, { targets: [group()] });
  assert.equal(person.identity, 'personal');
  delete person.identity;
  assert.throws(() => F.applyPatch(person, { identity: 'bot' }), /身份/);
  const all = [r.avatars[0], person];
  assert.equal(F.routeMessage(all, { group: true, atMe: true, conv: '901', account: member }).avatar.id, person.id);
});

test('旧版私聊记录清空后，另一个登录账号不能把原机器人的群权限确认给自己', async t => {
  const { f, bot, create, a, x } = make(t);
  bot.save({ bindingId: '', boundOwner: '', owner: me, last: 'dm', routes: { dm: { kind: 'direct', tsid: 't' } } });
  const saved = f.status().robot.bindingKey;
  assert.ok(saved);
  x.owner = other;
  a.phone.accountSeen(other);
  assert.equal(bot.state().last, '');
  assert.equal(f.robots.info(other).bound, false);
  const id = await create({ expectedOwner: other, enabled: false });
  await assert.rejects(f.update(id, { enabled: true, confirmRobotBind: true, expectedBindingKey: saved }), /账号/);
  assert.equal(bot.state().boundOwner, '');
  x.owner = me;
  assert.equal(f.robots.info(me).bound, true);
});

test('升级前只绑定过助手，明确授权后可接缺创建者字段的群帧；已知不属于本人则拒绝', async t => {
  const { f, bot, create, frame, idle, x } = make(t);
  bot.save({ bindingId: '', boundOwner: '', routes: { legacy: { assistantAccount: 'dig_a00000003_old' } } });
  assert.equal(f.status().robot.bound, false);
  bot.save({ routes: {} });
  const id = await create({ enabled: false });
  assert.equal(bot.state().boundOwner, '');
  await f.update(id, { enabled: true, confirmRobotBind: true, expectedBindingKey: f.status().robot.bindingKey });
  assert.equal(bot.state().boundOwner, me);
  frame({ creator: '', atBot: true });
  await idle();
  assert.equal(f.status().items.length, 1);
  x.owner = other;
  assert.equal(f.robots.info(other).bound, false);
});

test('本人和机器人同时被点名时，停用或无权处理的机器人不能抢走个人号消息', async t => {
  const { f, create } = make(t);
  const id = await create();
  const skip = m => f.robots.personalFilter(f.fleet(me))({ group: true, conv: '901', text: '@答疑员 @本人 材料怎么找？', atMe: true, account: member, ...m });
  assert.equal(skip(), false);
  assert.equal(skip({ atMe: false }), true);
  await f.update(id, { botAudience: 'all' });
  assert.equal(skip(), true);
  await f.update(id, { enabled: false });
  assert.equal(skip(), false);
  assert.equal(skip({ atMe: false }), true);
});

test('生成中解绑立即中止，离线解绑也会通知分身页，旧稿不会再次发出', async t => {
  const { f, x, bot, create, frame, idle, replies, auto } = make(t);
  const id = await create();
  auto(id);
  let resolve;
  x.waiting = new Promise(r => { resolve = r; });
  frame();
  await until(() => x.prompts.length > 0);
  const signal = f.robots.active.get(id).ctrl.signal;
  let changed = 0;
  f.changed = () => { changed++; };
  bot.phase = 'idle'; x.bound = false;
  bot.forget();
  assert.equal(signal.aborted, true);
  assert.ok(changed > 0);
  resolve();
  await idle();
  assert.equal(replies().length, 0);
});

test('选择群资料支持多选，大小和类型在保存时核对，个人号选择方式保持不变', async t => {
  const { f, create, dataDir } = make(t), id = await create();
  const docs = ['doc.txt', 'intro.md'].map(name => path.join(dataDir, name));
  for (const file of docs) fs.writeFileSync(file, '材料入口见群公告。');
  const ipc = {}, options = [];
  const dialog = { showOpenDialog: async (_, opt) => { options.push(opt); return { canceled: false, filePaths: docs }; } };
  registerAvatarIpc({ handle(name, fn) { ipc[name] = fn; } }, () => f, { dialog });
  const pick = () => ipc['avatar:pick-source']({}, { identity: 'bot', expectedOwner: me });
  const got = await pick();
  assert.equal(got.sources.length, 2);
  assert.ok(got.sources.every(s => s.size > 0 && s.type === 'file'));
  assert.deepEqual(options[0].properties, ['openFile', 'multiSelections']);
  await f.update(id, { sources: got.sources });
  const personal = await ipc['avatar:pick-source']({}, { type: 'file' });
  assert.equal(personal.source.path, docs[0]);
  assert.deepEqual(options[1].properties, ['openFile']);
  fs.truncateSync(docs[1], 2 * 1024 * 1024 + 1);
  assert.match((await pick()).error, /2 MB/);
  await assert.rejects(f.update(id, { sources: got.sources }), /2 MB/);
  await f.update(id, { enabled: false });
  assert.equal(f.status().avatars[0].enabled, false);
});

test('改名、提高把握度、追加问答不作废待审稿，撤掉资料或缩小权限仍然拦截', async t => {
  const { f, create, frame, idle, replies, auto } = make(t);
  const id = await create();
  frame(); await idle();
  const draft = f.status().items[0];
  auto(id);
  const card = { q: '入口？', a: '群公告。' };
  const changed = await f.update(id, { name: '新名字', permissions: { minConf: 95 }, qaCards: [card] });
  assert.equal(changed.avatars[0].autoSend.on, true);
  assert.equal(changed.avatars[0].autoSend.convs.length, 1);
  assert.equal((await f.send(id, draft.id, draft.draft)).submitted, true);
  assert.equal(replies().length, 1);
  frame(); await idle();
  const next = f.status().items[0];
  await f.update(id, { qaCards: [] });
  await f.update(id, { qaCards: [card] });
  await assert.rejects(f.send(id, next.id, next.draft), /重新起草/);
});

test('真 @、群和成员三重约束，机器人不接私聊、命令、群外消息、他人机器人和重复投递', async t => {
  const { x, f, frame, create, idle, replies } = make(t);
  const id = await create();
  await assert.rejects(create({ targets: [group('901#suffix')] }), /只能指定一个/);
  await assert.rejects(create({ targets: [{ id: other, type: 'user' }] }), /群聊/);
  await assert.rejects(f.update(id, { kind: 'all' }), /指定/);
  await assert.rejects(f.update(id, { botAudience: 'selected', botMembers: [] }), /指定/);
  frame({ gid: '' }); frame({ gid: '902' }); frame({ sender: member }); frame({ sender: 'wx00000001' });
  frame({ text: '@其他人 你好' }); frame({ text: '材料在哪里？' }); frame({ text: '@答疑员 /ok' });
  frame({ text: '@答疑员 是手敲的文本', isAtBot: false }); frame({ atUsers: [other] });
  frame({ creator: 'dig_a00000009_test' }); frame({ mid: '' });
  await idle();
  assert.equal(x.prompts.length, 0); assert.equal(replies().length, 0); assert.equal(x.phone.length, 0);
  await f.update(id, { botAudience: 'selected', botMembers: [{ type: 'user', id: member }] });
  frame({ sender: other }); frame({ sender: member, mid: 'same' }); frame({ sender: member, mid: 'same' });
  await idle();
  assert.equal(x.prompts.length, 1);
  const item = f.status().items[0];
  assert.equal(item.state, 'ready'); assert.equal(item.account, member); assert.equal(item.identity, 'bot');
  assert.equal(item.bot, undefined); assert.equal(replies().length, 0);
  assert.deepEqual(x.personal, []);
  assert.throws(() => f.addAttachments(id, item.id, ['file']), /附件/);
  await assert.rejects(f.recall(id, item.id), /撤回/);
  await assert.rejects(f.reassignTarget(id, item.id, { action: 'retarget' }), /原群/);
  const bulk = await f.finishMany('send', [{ avatarId: id, itemId: item.id }]);
  assert.equal(bulk.results[0].ok, false);
  const sent = await f.send(id, item.id, '## 操作方法\n' + sample.reply);
  assert.equal(sent.canRecall, false); assert.equal(sent.submitted, true);
  await assert.rejects(f.send(id, item.id, sample.reply), /待确认/);
  assert.equal(replies().length, 1);
  const reply = replies()[0];
  assert.equal(reply.toolSessionId, 'ts-901'); assert.equal(reply.welinkSessionId, 'ws-901');
  assert.equal(reply.event.properties.content, '## 操作方法\n' + sample.reply);
  assert.deepEqual(reply.event.properties.extParameters.businessExtParam, { quoteMessageId: 'same', messageType: 'MARKDOWN_MSG' });
  assert.deepEqual(x.personal, []);
});

test('试答读取群文件时收回权限，已读取的段落不会交给模型或送到群里', async t => {
  const { f, x, create, dataDir, replies } = make(t);
  const file = path.join(dataDir, 'withdraw.txt');
  fs.writeFileSync(file, '群内材料下载位置在公告。');
  const id = await create({ sources: [{ type: 'file', path: file }], permissions: { readDocs: true } });
  let revoked = false;
  const original = fs.promises.readFile;
  t.mock.method(fs.promises, 'readFile', async (...args) => {
    const data = await original(...args);
    if (args[0] === file && !revoked) {
      revoked = true;
      await f.update(id, { permissions: { readDocs: false } });
    }
    return data;
  });
  const tr = await f.runTryout(id, { question: '群内材料如何下载？' });
  assert.equal(revoked, true);
  assert.equal(tr.ok, false);
  assert.equal(x.prompts.length, 0, '撤权后不能把刚读取的文件传入模型');
  assert.equal(replies().length, 0);
});

test('受限上下文和试答只读已授权材料、角色与本群已发问答，绝不采集本人画像、私人会话或相邻群记录', async t => {
  const { f, x, frame, create, idle, dataDir, replies } = make(t);
  const file = path.join(dataDir, 'public.txt');
  fs.writeFileSync(file, '群内材料请到公开目录领取。\n密码：不可以发给群成员\n');
  const id = await create({ name: '答疑员', persona: '回答用短句', roleBg: '项目答疑', notes: '优先标准问答，不做审批，不聊薪酬',
    sources: [{ type: 'file', path: file }], targets: [group(), group('902')], botAudience: 'all',
    customRules: [{ title: '先说结论' }, { title: '被关闭规则', on: false }], syncCalendar: true,
    qaCards: [{ q: '群内材料下载', a: '到群公告查收。' }], permissions: { readDocs: true, readSkills: true } });
  const av = f.status().avatars[0];
  assert.equal(av.syncCalendar, false); assert.equal(av.permissions.readSkills, false);
  assert.equal(F.unsafeSharedText('不做审批，不聊薪酬', { rule: true }), false);
  assert.equal(F.unsafeSharedText('密钥=example-test', { rule: true }), true);
  assert.equal(F.unsafeSharedText('薪酬'), true);
  assert.throws(() => f.regeneratePersona(id), /本人发言/);
  assert.throws(() => f.rebuildMemory(id), /群历史/);
  await assert.rejects(f.openSession(id), /个人会话/);
  await assert.rejects(f.update(id, { sources: [{ type: 'dir', path: dataDir }] }), /本地/);
  frame({ sender: other, text: '群内材料如何下载？', atBot: true });
  await idle();
  const req = x.prompts[0], user = req.messages.at(-1).content;
  assert.equal(req.tools, undefined);
  for (const s of ['先说结论', '回答用短句', '项目答疑', '到群公告查收', '公开目录']) assert.ok(user.includes(s), s);
  for (const s of ['被关闭规则', '个人群历史不可见', '不可以发给群成员', 'public.txt', dataDir]) assert.ok(!user.includes(s), s);
  const item = f.status().items[0];
  await f.send(id, item.id, '这里是群一的回复');
  frame({ gid: '902', sender: other }); frame({ sender: member });
  await idle();
  assert.equal(x.prompts.length, 3);
  assert.doesNotMatch(x.prompts[1].messages[0].content, /群一的回复/);
  assert.match(x.prompts[2].messages[0].content, /群一的回复/);
  await f.update(id, { permissions: { readDocs: false } });
  assert.ok(f.tryoutSamples(id).samples.every(q => q.kind === 'example'));
  const tr = await f.runTryout(id, { question: '群内材料如何下载？' });
  assert.equal(tr.ok, true, tr.error); assert.equal(tr.result.answer, sample.reply);
  assert.doesNotMatch(x.prompts.at(-1).messages[0].content, /公开目录|群一的回复/);
  assert.equal(replies().length, 1);
  assert.deepEqual(x.personal, []);
});

test('自动回复必须单独确认，按群冷却、最低把握和每日上限执行；范围变化不继承直发', async t => {
  const { x, f, frame, create, idle, replies, auto } = make(t);
  const id = await create({ permissions: { dailyCap: 2, minConf: 80 } });
  f.pauseAll(true);
  assert.throws(() => auto(id), /已暂停/);
  assert.equal(f.status().paused, true);
  f.pauseAll(false);
  await f.update(id, { permissions: { autoText: false } });
  assert.throws(() => auto(id), /护栏/);
  await f.update(id, { permissions: { autoText: true } });
  assert.throws(() => f.setAutoSend(id, { on: true }), /勾选/);
  assert.throws(() => f.setAutoSend(id, { on: true, ack: true, scope: 'all' }), /明确/);
  assert.throws(() => auto(id, [group('999')]), /明确/);
  auto(id);
  assert.throws(() => f.setAutoSend(id, { scope: 'convs', convs: [group()] }), /明确/);
  assert.throws(() => f.setAutoSend(id, { on: true, ack: true, scope: 'convs', convs: [group()], expectedOwner: other }), /切换/);
  frame({ atBot: true }); await idle(); assert.equal(replies().length, 1);
  frame({ atBot: true }); await idle(); assert.equal(replies().length, 1);
  assert.match(f.status().items[0].autoHeld, /冷却/);
  x.now += 61000;
  x.answer = { ...sample, confidence: 60 };
  frame({ atBot: true }); await idle(); assert.equal(replies().length, 1);
  assert.match(f.status().items[0].autoHeld, /把握/);
  x.answer = sample; x.now += 61000;
  frame({ atBot: true }); await idle(); assert.equal(replies().length, 2);
  x.now += 61000;
  frame({ atBot: true }); await idle(); assert.equal(replies().length, 2);
  assert.match(f.status().items[0].autoHeld, /上限/);
  const r = await f.update(id, { botAudience: 'all' });
  assert.equal(r.avatars[0].autoSend.on, false);
  assert.deepEqual(x.personal, []);
});

test('生成中暂停或修改权限、删除分身，迟到结果绝不自动发', async t => {
  const { x, f, create, frame, idle, replies, auto } = make(t);
  const id = await create();
  for (const change of ['权限', '暂停', '删除']) {
    let resolve;
    x.waiting = new Promise(r => { resolve = r; });
    auto(id);
    const before = x.prompts.length;
    frame();
    await until(() => x.prompts.length > before);
    if (change === '权限') await f.update(id, { notes: '只说公开结论' });
    if (change === '暂停') f.pauseAll(true);
    if (change === '删除') await f.remove(id);
    resolve();
    await idle();
    if (change === '暂停') f.pauseAll(false);
    assert.equal(replies().length, 0);
  }
  assert.equal(f.status().avatars.length, 0);
  assert.deepEqual(x.personal, []);
});

test('机器人关掉手机助理仍可值守，私聊和未指定群不激活旧助手；分身停后关闭最后一条连接', async t => {
  const { x, a, bot, f, create, frame, idle, replies } = make(t);
  const id = await create();
  await a.setPhone({ enabled: false, transport: 'bot' });
  frame({ gid: '' }); frame({ gid: '998' }); frame();
  await idle();
  assert.equal(f.status().items.length, 1);
  assert.equal(x.starts, 1); assert.equal(x.phone.length, 0);
  assert.equal(replies().length, 0);
  await f.update(id, { enabled: false });
  assert.equal(bot.stopped, true);
  await f.update(id, { enabled: true, confirmRobotBind: true, expectedBindingKey: f.status().robot.bindingKey });
  assert.equal(bot.stopped, false);
  a.setSettings({ phone: { enabled: true, transport: 'bot' } });
  frame({ gid: '', text: '本人私聊问题' });
  await idle();
  assert.equal(x.phone.length, 1);
  assert.equal(x.phone[0].kind, 'direct');
  assert.equal(x.prompts.length, 1);
  assert.deepEqual(x.personal, []);
});

test('只使用群分身也能在原绑定处重连，私聊和专用群方式都不被切换', async t => {
  const { a, bot, f, create } = make(t);
  const handlers = {};
  require('../main/ipc/company-assistant-handlers').registerCompanyAssistantIpc({
    handle: (name, fn) => { handlers[name] = fn; },
  }, a, { fromMainWindowFrame: () => true });
  const reconnect = handlers['company-assistant:bot-reconnect'];
  let count = 0;
  bot.reconnectByUser = () => { count++; };
  const original = a.phone.settings();
  assert.equal((await reconnect({})).ok, false);
  const id = await create();
  bot.phase = 'offline'; bot.save({ lastError: '连接已断开' });
  assert.equal(bot.status().avatarNeedsReconnect, true);
  assert.equal((await reconnect({})).ok, true);
  assert.deepEqual(a.phone.settings(), original);
  await f.update(id, { enabled: false });
  assert.equal((await reconnect({})).ok, false);
  assert.equal(count, 1);
});

test('失败、掉线、群路由串换、换号、重新绑定、收回权限均不走个人号或私聊', async t => {
  const { x, bot, f, create, frame, idle, replies } = make(t);
  const id = await create({ botAudience: 'all' });
  frame({ sender: member }); await idle();
  const item = f.status().items[0], send = () => f.send(id, item.id, item.draft);
  x.fail = true;
  await assert.rejects(send(), /未写入/);
  x.fail = false; bot.phase = 'idle';
  await assert.rejects(send(), /未连接/);
  bot.phase = 'ready';
  const routes = bot.state().routes;
  const key = Object.keys(routes)[0];
  bot.save({ routes: { [key]: { ...routes[key], kind: 'direct' } } });
  await assert.rejects(send(), /原群/);
  bot.save({ routes });
  x.owner = 'a00000009';
  await assert.rejects(send(), /找不到/);
  x.owner = me;
  bot.save({ bindingId: 'new-local-test-id' });
  await assert.rejects(send(), /身份/);
  bot.save({ bindingId: 'local-test-id' });
  await f.update(id, { botAudience: 'owner' });
  await assert.rejects(send(), /变更/);
  await assert.rejects(f.redraft(id, item.id), /变更/);
  assert.equal(replies().length, 0);
  assert.deepEqual(x.personal, []);
});

test('主窗口 IPC 只以持久化的机器人和原群发送，页面伪造其他收信地址无效', async t => {
  const { x, f, frame, idle, replies } = make(t);
  const ipc = {};
  registerAvatarIpc({ handle(name, fn) { ipc[name] = fn; } }, () => f, { fromMainWindowFrame: e => e.main === true });
  const create = { identity: 'bot', expectedOwner: me, targets: [group()], enabled: true, confirmRobotBind: true, expectedBindingKey: f.status().robot.bindingKey };
  const bad = await ipc['avatar:create']({ main: false }, create);
  assert.equal(bad.ok, false);
  const made = await ipc['avatar:create']({ main: true }, create);
  assert.equal(made.ok, true, made.error);
  frame(); await idle();
  const item = f.status().items[0];
  const request = { avatarId: made.createdId, itemId: item.id, identity: 'personal', conv: '902', text: item.draft, route: { tsid: 'DM' } };
  const sent = await ipc['avatar:send']({ main: true }, request);
  assert.equal(sent.ok, true, sent.error);
  assert.equal(replies()[0].toolSessionId, 'ts-901');
  assert.deepEqual(x.personal, []);
});

test('机器人私聊和群回答保留原 Markdown，保留引用；命令、系统、报错和长文仍走纯文本', async t => {
  const { a, bot, replies } = make(t);
  a.setSettings({ phone: { enabled: true, transport: 'bot' } });
  bot.start();
  for (const kind of ['direct', 'group']) {
    const route = { kind, tsid: 'T-' + kind }, opts = { quoteMessageId: 'quoted' };
    for (const text of ['## 纪要', '**待确认** 结果', '[查看](https://example.invalid)', '- 大纲\n- 细节', '| 标题 | 结果 |\n|---|---|\n| 速度 | 正常 |']) {
      assert.ok(await a.phone.sendBot(text, 'answer', route, opts));
      const p = replies().at(-1).event.properties;
      assert.equal(p.content, text);
      assert.equal(p.extParameters.businessExtParam.messageType, 'MARKDOWN_MSG');
      assert.equal(p.extParameters.businessExtParam.quoteMessageId, kind === 'group' ? 'quoted' : undefined);
    }
    for (const [label, opt] of [['info', {}], ['answer', { isCommand: true }], ['answer', { isSystem: true }], ['error', {}]]) {
      await a.phone.sendBot('**说明**', label, route, opt);
      assert.equal(replies().at(-1).event.properties.extParameters?.businessExtParam?.messageType, undefined);
    }
    await a.phone.sendBot('## 纪要\n' + '段'.repeat(1880), 'answer', route, opts);
    assert.ok(replies().slice(-3).every(r => !r.event.properties.extParameters?.businessExtParam?.messageType));
  }
});

test('只绑定不改变专用群，选择新机器人私聊默认不把提醒发回群，老用户可保留离线切群', async t => {
  const { a, bot, x } = make(t);
  a.setSettings({ phone: { enabled: true, groupId: '999', transport: 'group' } });
  bot.onConfirmed({ bindOnly: true });
  assert.equal(a.phone.transport(), 'group'); assert.equal(a.phone.settings().enabled, true);
  bot.onConfirmed({ bindOnly: false });
  assert.equal(a.phone.transport(), 'bot'); assert.equal(a.phone.settings().botFallback, false);
  a.phone.channel(); x.now += 125000;
  assert.equal(a.phone.channel(), 'bot');
  a.phone.send = async () => true;
  a.setSettings({ phone: { botFallback: true } });
  assert.equal(a.phone.channel(), 'group-fallback');
  bot.onConfirmed({ bindOnly: false });
  assert.equal(a.phone.settings().botFallback, true, '重绑后保留切群');
  a.setSettings({ phone: { transport: 'group' } });
  a.setSettings({ phone: { transport: 'bot' } });
  assert.equal(a.phone.settings().botFallback, true, '切换回来保留切群');
});

test('登录续期或暂未核实时，私聊回复和提醒等同一账号核实后再送，换号、解绑、退出均不补发', async t => {
  const { a, bot, x, replies } = make(t);
  a.setSettings({ phone: { enabled: true, transport: 'bot' } });
  a.phone.accountSeen(me);
  const entry = { kind: 'direct', tsid: 'user-dm' };
  bot.save({ owner: me, last: 'direct:me', routes: { 'direct:me': entry } });
  bot.start();
  const finish = async id => {
    a.phone.save({ pending: { [id]: { ...a.phone.botOrigin(entry, me), at: x.now } } });
    a.phone.settle({ id, state: 'done', a: '私聊答复' + id });
    await a.phone.outbox;
  };
  x.authState = 'renewing';
  await finish('1');
  x.authState = 'online'; x.verifying = true;
  await a.phone.send('已完成', 'watch');
  a.phone.flushBotQueue();
  await a.phone.outbox;
  assert.equal(replies().length, 0);
  assert.equal(a.phone.state().botQueue.length, 2);
  x.verifying = false;
  a.phone.channel();
  await a.phone.outbox;
  assert.deepEqual(replies().map(r => [r.toolSessionId, r.event.properties.content]),
    [['user-dm', '私聊答复1'], ['user-dm', '已完成']]);
  x.verifying = true;
  await finish('2');
  assert.equal(a.phone.state().botQueue.length, 1);
  x.owner = other; x.verifying = false;
  a.phone.flushBotQueue();
  x.owner = me; x.verifying = true;
  await finish('3');
  a.phone.signedOut();
  assert.equal(a.phone.state().botQueue.length, 0);
  await finish('4');
  bot.save({ bindingId: 'changed' });
  x.verifying = false;
  a.phone.flushBotQueue();
  await a.phone.outbox;
  assert.equal(replies().length, 2);
});

test('把群移出机器人分身后不再处理该群，个人号也不代答，点名本人或普通消息照常接收', async t => {
  const { f, create, bot, frame, x, idle } = make(t);
  const id = await create({ targets: [group(), group('902')] });
  frame({ sender: other, mid: 'removed' });
  await idle();
  await f.update(id, { targets: [group('902')] });
  assert.equal(f.robots.claims('901'), false);
  const m = { key: 'new', conv: '901', group: true, text: '@答疑员 怎么处理？', account: member };
  bot.save({ routes: {} });
  for (const removed of [false, true]) {
    if (removed) await f.remove(id);
    const ignore = f.robots.personalFilter(f.fleet(me));
    assert.equal(ignore?.(m), true);
    assert.equal(ignore({ ...m, text: '怎么处理？', mentionEvidence: { atAccountList: [assistantAccount] } }), true);
    assert.equal(ignore({ ...m, text: '同时问我', atMe: true }), false);
    assert.equal(ignore({ ...m, text: '这是普通提问' }), false);
    assert.equal(ignore({ ...m, conv: '999' }), false);
    assert.equal(ignore({ ...m, atMe: true }), false);
  }
  assert.equal(x.prompts.length, 0);
});

test('换账号、暂停私聊和切换绑定均不继承之前的提醒和离线队列', async t => {
  const { a, bot, x, replies } = make(t);
  a.setSettings({ phone: { enabled: true, transport: 'bot' } });
  const route = { kind: 'direct', tsid: 'private' };
  a.phone.accountSeen(me);
  bot.start();
  bot.save({ owner: me, last: 'direct:me', routes: { 'direct:me': route } });
  assert.equal(await a.phone.sendBot('同一人收到', 'watch'), true);
  bot.phase = 'idle';
  await a.phone.sendBot('离线期间', 'watch');
  assert.equal(a.phone.state().botQueue.length, 1);
  bot.start();
  const sending = a.phone.sendBot('在途消息', 'watch');
  x.owner = 'a00000009';
  assert.equal(await sending, false);
  assert.equal(bot.reply(null, '旧路由'), false);
  a.phone.accountSeen(x.owner);
  assert.equal(bot.state().last, '');
  assert.deepEqual(bot.state().routes, {});
  assert.equal(a.phone.state().botQueue.length, 0);
  assert.equal(await a.phone.sendBot('新提醒', 'watch'), false);
  x.owner = me; a.phone.accountSeen(me);
  assert.equal(await a.phone.sendBot('恢复后尚未私聊', 'watch'), false);
  const rebound = a.phone.sendBot('旧答复', 'answer', route);
  bot.save({ bindingId: 'replacement' });
  assert.equal(await rebound, false);
  a.setSettings({ phone: { enabled: false } });
  assert.equal(await a.phone.sendBot('关闭后', 'answer', route), false);
  assert.equal(replies().length, 1);
});

test('同群同时有个人号分身，点名机器人的问题和机器人的回答不会被本人号认领，普通问题仍归个人号', async t => {
  const { f, x, create, frame, idle } = make(t);
  await create({ botAudience: 'all' });
  frame({ sender: member, mid: 'shared-id' });
  await idle();
  const human = F.newAvatar({ id: 'human', tpl: 'blank', now: x.now }, { targets: [{ ...group(), atOnly: false }] });
  const sameGroup = { group: true, conv: '901', at: x.now, account: member, sender: '群成员', contentType: 'TEXT_MSG' };
  const messages = [
    { ...sameGroup, key: '101', text: '@答疑员 材料在哪里？' },
    { ...sameGroup, key: '102', text: '材料在哪里？', mentionEvidence: { atAccountList: [assistantAccount] } },
    { ...sameGroup, key: '103', text: '机器人为什么不回答？', account: assistantAccount },
    { ...sameGroup, key: '104', text: '明天的讨论怎么安排？' },
  ];
  const fleet = f.fleet(me), skip = f.robots.personalFilter(fleet);
  assert.equal(skip({ ...sameGroup, key: 'shared-id' }), true);
  assert.equal(skip({ ...sameGroup, conv: '999', text: '@答疑员 怎么处理？' }), false);
  f.merge('901', messages);
  f.absorb(me, { avatars: [human] }, human, [{ group: true, id: '901' }], { people: {} }, skip);
  const items = Object.values(f.state(me, 'human').items);
  assert.equal(items.length, 1); assert.equal(items[0].text, messages.at(-1).text);
  assert.equal(f.state(me, 'human').cursor['901'].id, '104');
  assert.deepEqual(x.personal, []);
});

test('解绑、重绑、停用或未授权后，旧版改配与个人发送均不能接管机器人问题，回退时旧版看不到机器人配置', async t => {
  const { f, bot, x, create, frame, idle } = make(t);
  const id = await create();
  const human = F.newAvatar({ id: 'human2', tpl: 'blank', now: x.now }, { targets: [group()] });
  f.mutateFleet(me, fleet => fleet.avatars.push(human));
  const persisted = f.legacy.read(me, 'fleet.json', {});
  assert.deepEqual(persisted.avatars.map(a => a.id), [human.id], '旧版只看个人号');
  assert.equal(persisted.robotAvatars[0].id, id);
  assert.ok(f.hasPersistedAvatars({ activeRobot: true }));
  await assert.rejects(f.update(human.id, { name: '错误覆盖', botAudience: 'all' }), /个人号/);
  frame({ sender: member, mid: 'untrusted', atBot: true }); await idle();
  assert.equal(x.prompts.length, 0);
  const item = { conv: '901', group: true, id: 'old', key: 'old', lastKey: 'old', state: 'ready', text: '之前的问题', account: member, at: x.now };
  const targeted = { ...item, key: 'meta', text: '怎么处理？', mentionEvidence: { atAccountList: [assistantAccount] } };
  f.merge('901', [targeted, { ...item, key: 'general', text: '普通问题' }]);
  f.mutate(me, human.id, st => { st.items.old = item; });
  for (const newBinding of ['', 'same-name-new-key']) {
    bot.save({ bindingId: newBinding, routes: {}, name: newBinding ? '新名字' : '', createdAt: 0 });
    const filter = f.robots.personalFilter(f.fleet(me));
    assert.equal(filter({ ...item, key: 'untrusted' }), true);
    assert.equal(filter(targeted), true);
    assert.equal(filter({ ...item, text: '@答疑员 资料在哪？' }), true);
    assert.equal(filter({ ...item, text: '资料在哪？' }), false);
    const choices = f.replyTargets(item, f.snapshot(), me).targetCandidates;
    assert.equal(choices.some(m => m.key === 'meta'), false);
    assert.equal(choices.some(m => m.key === 'general'), true);
    await assert.rejects(f.reassignTarget(human.id, 'old', { action: 'retarget', targetMsgKey: 'meta' }), /机器人/);
    assert.match(f.sendProblem(me, human.id, targeted, '回复', true).error, /机器人/);
  }
  await f.update(id, { enabled: false });
  assert.equal(f.hasPersistedAvatars({ activeRobot: true }), false);
  assert.ok(f.robots.personalFilter(f.fleet(me))(targeted));
});

test('网关明确否认点名不收，缺少点名证据只起草，上级在场或近期发言未知时不自动回群', async t => {
  const { f, a, x, frame, create, idle, auto, replies } = make(t);
  const id = await create({ botAudience: 'all' });
  auto(id);
  frame({ atUsers: [] }); await idle();
  assert.equal(x.prompts.length, 0);
  frame(); await idle();
  assert.match(f.status().items[0].autoHeld, /点名/);
  x.people = { [other]: { protected: true } };
  a.snapshot = () => ({ login: { ok: true, uid: me }, at: x.now, messages: { '901': [{ account: other, at: x.now, text: '只验发言账号' }] } });
  x.now += 1000;
  frame({ atBot: true, sender: member }); await idle();
  assert.match(f.status().items[0].autoHeld, /上级/);
  assert.ok(!JSON.stringify(x.prompts).includes('只验发言账号'));
  a.snapshot = () => null;
  x.now += 1000;
  frame({ atBot: true }); await idle();
  assert.match(f.status().items[0].autoHeld, /无法确认/);
  assert.equal(replies().length, 0);
});

test('续期时收到明确点名不保留提问内容，只在本人登录恢复后提示一次', async t => {
  const { f, x, frame, create, auto, replies, idle } = make(t);
  const id = await create();
  auto(id);
  x.verifying = true;
  frame({ atBot: true, text: '@答疑员 请转述会议结论' });
  assert.doesNotMatch(JSON.stringify(f.robots.missed), /会议结论/);
  assert.equal(f.state(me, id).robotSeen?.length || 0, 0);
  x.verifying = false;
  f.robots.sync(); f.robots.sync();
  await idle();
  assert.equal(f.status().items.length, 1);
  assert.equal(f.status().items[0].state, 'remind');
  assert.doesNotMatch(f.status().items[0].text, /会议结论/);
  assert.equal(x.prompts.length + replies().length, 0);
});

test('登录未核实、账号切换和恢复：等候中的回复转提醒，不自动重放，待核实时可以暂停', async t => {
  for (const mode of ['unverified', 'switch']) {
    const { f, x, frame, create, idle, auto, replies } = make(t);
    const id = await create(); auto(id);
    let release;
    x.waiting = new Promise(r => { release = r; });
    frame({ atBot: true });
    await until(() => x.prompts.length === 1);
    if (mode === 'switch') x.owner = other; else x.verifying = true;
    f.onAuthChanged();
    assert.equal(f.robots.wantsConnection(), false);
    frame({ atBot: true });
    release(); await idle();
    assert.equal(x.prompts.length, 1);
    if (mode === 'unverified') await f.update(id, { enabled: false });
    x.verifying = false; x.owner = me; f.onAuthChanged();
    assert.equal(f.status().items[0].state, 'remind');
    assert.equal(f.status().items.length, 1);
    assert.equal(replies().length, 0);
  }
});

test('机器人分身和私聊都启用，未授权群静默，已暂停群不能转给原群问答', async t => {
  const { f, a, x, create, frame, idle, replies } = make(t);
  const id = await create();
  a.setSettings({ phone: { enabled: true, transport: 'bot' } });
  frame({ gid: '999', text: '@答疑员 群外问题？' });
  await idle();
  assert.equal(replies().length, 0);
  a.setSettings({ phone: { groupAccess: { enabled: true, enabledGroups: ['901'], allowList: [member] } } });
  await f.update(id, { enabled: false });
  frame({ sender: member });
  await idle();
  assert.equal(replies().length, 0); assert.deepEqual(x.phone, []); assert.deepEqual(x.prompts, []);
});

test('旧的私聊待答、离线队列与已划给分身的旧群答复不能借新网关补送', async t => {
  const { a, bot, create, replies } = make(t);
  await create();
  a.setSettings({ phone: { enabled: true, transport: 'bot' } });
  const dm = { kind: 'direct', tsid: 'private' };
  a.phone.queueBot('原来的提醒', 'info', dm);
  a.phone.save({ pending: { previous: { entry: dm, botBinding: 'local-test-id' } } });
  bot.save({ bindingId: 'second' });
  a.phone.flushBotQueue();
  a.phone.settle({ id: 'previous', state: 'done', a: '旧私聊答复' });
  await a.phone.outbox;
  assert.equal(replies().length, 0);
  const ok = await a.phone.sendBot('群问答旧草稿', 'answer', { kind: 'group', groupId: '901', tsid: 'old-group' });
  assert.equal(ok, false);
  assert.equal(replies().length, 0);
});

test('仅提醒不调用模型，手工请求起草也不自动发送；范围收紧后旧草稿需重新生成', async t => {
  const { f, frame, x, idle, create, replies } = make(t);
  const id = await create({ targets: [{ ...group(), action: 'remind' }] });
  frame();
  await idle();
  const item = f.status().items[0];
  assert.equal(item.state, 'remind'); assert.equal(x.prompts.length, 0);
  await f.redraft(id, item.id);
  await idle();
  const draft = f.status().items[0];
  assert.equal(draft.state, 'ready'); assert.equal(x.prompts.length, 1);
  await f.update(id, { permissions: { readDocs: false } });
  await assert.rejects(f.send(id, item.id, draft.draft), /重新起草/);
  await f.redraft(id, item.id);
  await idle();
  assert.equal(f.status().items[0].state, 'ready');
  assert.equal(replies().length, 0);
});

test('机器人私聊、未授权群配置不可作为群分身；同一连接更换账号后不可继续处理', async t => {
  const { x, bot, f, create, frame, idle, replies } = make(t);
  const id = await create();
  bot.save({ boundOwner: other });
  frame(); await idle();
  assert.equal(x.prompts.length, 0); assert.equal(replies().length, 0);
  assert.match(f.status().avatars[0].botIssue, /不匹配/);
  await assert.rejects(f.update(id, { expectedOwner: other, enabled: true }), /切换/);
  await assert.rejects(f.create({ identity: 'bot', expectedOwner: me, targets: [{ type: 'user', id: 'private' }] }), /群聊/);
});

test('旧版无 boundOwner 换号私聊不可篡改群机器人归属；已设 boundOwner 或含他人创建者路由时换号私聊仍严拒', async t => {
  const { f, a, bot, create, x } = make(t);
  const asked = [];
  a.setSettings({ phone: { enabled: true, transport: 'bot', extraIds: [] } });
  a.ask = text => { asked.push(text); return { id: 'dm-' + asked.length }; };
  // 恢复真实 phone.receive 链路测试（make 默认桩住了 a.phone.receive）
  const { PhoneChannel } = require('../core/company-assistant/phone');
  a.phone.receive = PhoneChannel.prototype.receive.bind(a.phone);

  // 1) 旧版无 boundOwner、仅有 owner=me：换号成 other 后连发两条 1v1 私聊，绝不赋予 boundOwner，也不允许接管原群机器人
  bot.save({ bindingId: '', boundOwner: '', legacyOwner: '', owner: me, last: 'dm', routes: { 'direct:new': { kind: 'direct', tsid: 't-new' } } });
  const savedKey = f.status().robot.bindingKey;
  x.owner = other;
  a.phone.accountSeen(other);
  bot.save({ routes: { 'direct:new': { kind: 'direct', tsid: 't-new' } } });
  await a.phone.receive({ kind: 'direct', text: '旧版换号首条', sender: other, entry: 'direct:new', messageId: 'leg-dm-1' });
  await a.phone.receive({ kind: 'direct', text: '旧版换号第二条', sender: other, entry: 'direct:new', messageId: 'leg-dm-2' });
  assert.deepEqual(asked, ['旧版换号首条', '旧版换号第二条']);
  assert.equal(bot.state().owner, other);
  assert.equal(bot.state().legacyOwner, me, '原归属证据必须固化到 legacyOwner');
  assert.equal(bot.state().boundOwner, '', '绝不能把 boundOwner 授予换号后的新账号');
  assert.equal(f.robots.info(other).bound, false, '群机器人归属阻断不得被私聊绕过');
  const botId = await create({ expectedOwner: other, enabled: false });
  await assert.rejects(f.update(botId, { enabled: true, confirmRobotBind: true, expectedBindingKey: savedKey }), /账号/);

  // 2) 新版已设 boundOwner=me：换号成 other 发 1v1 私聊必须直接拦截
  bot.save({ bindingId: 'new-bind', boundOwner: me, legacyOwner: '', owner: me, routes: { 'direct:b': { kind: 'direct', tsid: 't-b' } } });
  await a.phone.receive({ kind: 'direct', text: '带boundOwner换号试探', sender: other, entry: 'direct:b', messageId: 'bound-dm-1' });
  assert.equal(asked.length, 2, '已设 boundOwner 时换号私聊必须拦截');
  assert.equal(bot.state().owner, me);

  // 3) 旧版无 boundOwner 但路由含他人 assistantAccount 创建者：换号私聊同样直接拦截
  bot.save({ bindingId: '', boundOwner: '', legacyOwner: '', owner: me, routes: { 'group:901': { kind: 'group', groupId: '901', tsid: 't-g', assistantAccount } } });
  await a.phone.receive({ kind: 'direct', text: '他人创建者路由换号试探', sender: other, entry: 'direct:c', messageId: 'creator-dm-1' });
  assert.equal(asked.length, 2, '存在他人 assistantAccount 路由时换号私聊必须拦截');
});

// 模拟主进程的认证变更通知和网关推送。界面换号时先清旧私聊，再决定共享连接是否保留。
function legacyPhone(t) {
  const env = make(t);
  const { a, bot, f, x } = env;
  const asked = [], cards = [], groups = [];
  delete a.phone.receive; // 恢复 PhoneChannel 原型方法
  a.ask = text => { asked.push(text); return { id: 'legacy-' + asked.length }; };
  a.setSettings({ phone: { enabled: true, transport: 'bot', groupAccess: { enabled: true, enabledGroups: ['902'] } } });
  bot.save({ bindingId: '', boundOwner: '', owner: me, legacyOwner: '', last: 'direct:' + me,
    routes: { ['direct:' + me]: { tsid: 'old-private', kind: 'direct', sender: me } } });
  a.started = true;
  a.deps.onChanged = () => f.onAuthChanged();
  bot.onPermissionReply = msg => cards.push(msg.sender);
  let pending;
  bot.onChat = msg => {
    if (msg.kind === 'group') { groups.push(msg.role); return; }
    return (pending = a.phone.receive(msg));
  };
  const login = uid => {
    x.owner = uid;
    x.authState = 'online';
    a.phone.accountSeen(uid);
    a.changed();
  };
  login(me);
  a.syncBotConnection();
  const direct = async sender => {
    pending = null;
    bot.onFrame(JSON.stringify({ type: 'invoke', action: 'chat', payload: {
      sendUserAccount: sender, text: '手机提问', messageId: 'private-' + (++x.next), toolSessionId: 'private-' + sender,
    } }));
    await pending;
  };
  const admin = sender => {
    env.frame({ gid: '902', sender, text: '@答疑员\u2005/new', creator: '' });
    bot.onFrame(JSON.stringify({ type: 'invoke', action: 'permission_reply', toolSessionId: 'ts-902',
      payload: { permissionId: 'ask', response: 'allowed-once', sendUserAccount: sender } }));
  };
  return { ...env, login, direct, admin, asked, cards, groups };
}

test('旧版换号：新账号合法私聊能收能回，但群指令、审批卡和群回复均不能借用原主人权限', async t => {
  const { a, bot, login, direct, admin, asked, groups, cards } = legacyPhone(t);
  login(other);
  await direct(other);
  assert.deepEqual(asked, ['手机提问']);
  assert.equal(await a.phone.sendBot('私聊回答', 'answer', 'direct:' + other), true);
  assert.equal(bot.allowPhone('group'), false);
  admin(other);
  assert.deepEqual(groups, []);
  assert.deepEqual(cards, []);
  assert.equal(await a.phone.sendBot('群回答', 'answer', { kind: 'group', groupId: '902', tsid: 'ts-902' }), false);
  assert.equal(await a.phone.sendBot('旧群记录', 'answer', 'group:902'), false);
});

test('旧版换号：重新登录原主人即可管理原群，新私聊者不能代点审批，群授权不沿用临时私聊身份', async t => {
  const { a, f, bot, login, direct, admin, create, groups, cards } = legacyPhone(t);
  login(other);
  await direct(other);
  login(me);
  assert.equal(f.robots.info(me).bound, true);
  assert.equal(bot.allowPhone('group'), true);
  assert.equal(await a.phone.sendBot('尚未重新私聊', 'watch'), false);
  admin(other);
  assert.deepEqual(groups, []);
  assert.deepEqual(cards, []);
  admin(me);
  assert.deepEqual(groups, ['admin']);
  assert.deepEqual(cards, [me]);
  await create();
  assert.equal(bot.state().boundOwner, me);
  assert.equal(bot.state().legacyOwner, '');
  login(other);
  assert.equal(bot.allowPhone('direct'), false);
  assert.equal(bot.allowPhone('group'), false);
});

test('旧版换号：助理单独启用时换号和重启都能接首条，暂停会断开，登录核验中不能发群消息', async t => {
  const { a, x, bot, login, direct, asked } = legacyPhone(t);
  const gen = bot.gen;
  assert.equal(bot.stopped, false);
  login(other);
  assert.equal(bot.stopped, false, '只有旧私聊记录不能导致换号时断开');
  assert.equal(bot.gen, gen);
  bot.close();
  a.syncBotConnection();
  assert.equal(bot.stopped, false, '换号后重启仍须开启私聊接收');
  await direct(other);
  assert.equal(asked.length, 1);
  x.authState = 'checking';
  a.changed();
  assert.equal(bot.allowPhone('group'), false);
  a.paused = true;
  a.syncBotConnection();
  assert.equal(bot.stopped, true);
});

test('旧版换号：首帧触发登录复核时只恢复这次核实的私聊地址，提醒不串到旧会话', async t => {
  const { a, x, bot, login, direct, asked, replies } = legacyPhone(t);
  x.authState = 'unknown';
  a.auth.status = () => x.authState === 'unknown'
    ? { state: 'unknown', login: { ok: false, uid: other, refreshable: true } }
    : { state: 'online', login: { ok: true, uid: x.owner } };
  a.auth.check = async () => { login(other); return a.auth.status(); };
  await direct(other);
  assert.equal(asked.length, 1);
  assert.equal(bot.state().routes['direct:' + me], undefined);
  assert.equal(bot.state().routes['direct:' + other]?.tsid, 'private-' + other);
  assert.equal(await a.phone.sendBot('提醒', 'watch'), true);
  assert.equal(replies().at(-1)?.toolSessionId, 'private-' + other);
});

test('回归1：问「你好，你是谁」或业务审批/薪资问答，含批准/审批字样正常成稿且支持1500字', async t => {
  const { f, x, create, frame, idle, replies } = make(t);
  const id = await create({
    botAudience: 'all',
    qaCards: [{ q: '公司审批流程怎么走？', a: '先在系统提单，由主管批准后生效。' }],
  });
  assert.equal(f.status().avatars[0].qaCards.length, 1, '机器人问答卡允许包含业务审批词');
  x.answer = {
    action: 'draft',
    confidence: 92,
    reply: '你好！我是本群的答疑机器人，可以协助解答日常问题和审批流程，但不能代替负责人直接批准事项。',
    basis: '自我介绍',
  };
  frame({ sender: member, text: '@答疑员\u2005你好，你是谁' });
  await idle();
  const intro = f.status().items[0];
  assert.equal(intro.state, 'ready');
  assert.match(intro.draft, /审批流程/);
  assert.equal((await f.send(id, intro.id, intro.draft)).submitted, true);
  assert.equal(replies().length, 1);

  // 业务提问（含审批/绩效）不误杀，且能匹配标准问答卡，超过 800 字但不超 1500 字也能顺利成稿
  const longReply = '公司审批流程说明：' + '详细步骤说明。'.repeat(150); // > 1000 字且 <= 1500 字
  assert.ok(longReply.length > 800 && longReply.length <= 1500);
  x.now += 1000;
  x.answer = { action: 'draft', confidence: 88, reply: longReply, basis: '标准问答' };
  frame({ sender: member, text: '@答疑员\u2005公司审批流程和绩效考核怎么走？' });
  await idle();
  const biz = f.status().items[0];
  assert.equal(biz.state, 'ready');
  assert.equal(biz.draft.length, longReply.length);
  const bizInput = JSON.parse(x.prompts.at(-1).messages.at(-1).content);
  assert.ok(bizInput.related.some(line => line.includes('主管批准')), '相关资料应包含审批问答卡');
  assert.equal(bizInput.ownerAsked, false);
  assert.equal((await f.send(id, biz.id, biz.draft)).submitted, true);

  // 超过 1500 字仍拒收转提醒
  x.now += 1000;
  x.answer = { action: 'draft', confidence: 90, reply: '长'.repeat(1501), basis: '超长测试' };
  frame({ sender: member, text: '@答疑员\u2005请发一段超长说明' });
  await idle();
  assert.equal(f.status().items[0].state, 'remind');

  // 试答链路同样放行自我介绍与业务审批词
  x.answer = { action: 'draft', confidence: 90, reply: '审批需由主管批准，具体见流程说明。', basis: '标准问答' };
  const tr = await f.runTryout(id, { question: '公司审批流程怎么走？' });
  assert.equal(tr.ok, true, tr.error);
  assert.equal(tr.result.action, 'draft');
  assert.match(tr.result.answer, /主管批准/);
});

test('回归2：问「今天周几？」输入 JSON 带准确本地日期星期，无 basis 也能顺利成稿', async t => {
  const { f, x, create, frame, idle } = make(t);
  x.now = new Date(2026, 11, 30, 19, 35, 0).getTime();
  await create({ botAudience: 'all' });
  x.answer = { action: 'draft', reply: '今天是 2026 年 12 月 30 日，星期三。' };
  frame({ sender: member, text: '@答疑员\u2005今天周几？' });
  await idle();
  const payload = JSON.parse(x.prompts[0].messages.at(-1).content);
  assert.equal(payload.now, '2026-12-30 星期三 19:35');
  assert.equal(payload.ownerAsked, false);
  const item = f.status().items[0];
  assert.equal(item.state, 'ready');
  assert.equal(item.draft, '今天是 2026 年 12 月 30 日，星期三。');
  assert.equal(item.confidence, 80);
  assert.equal(item.basis, '常规问答');
});

test('回归3：手工点重新起草时 ownerAsked=true 透传给模型并顺利成稿', async t => {
  const { f, x, create, frame, idle } = make(t);
  const id = await create({ targets: [{ ...group(), action: 'remind' }], botAudience: 'all' });
  frame({ sender: member, text: '@答疑员\u2005请帮我起草一条评审通知' });
  await idle();
  const reminded = f.status().items[0];
  assert.equal(reminded.state, 'remind');
  assert.equal(x.prompts.length, 0);

  x.answer = { action: 'draft', reply: '各位好，本周五下午三点召开方案评审，请提前准备材料。' };
  await f.redraft(id, reminded.id);
  await idle();
  assert.equal(x.prompts.length, 1);
  const payload = JSON.parse(x.prompts[0].messages.at(-1).content);
  assert.equal(payload.ownerAsked, true);
  assert.match(payload.now, /^\d{4}-\d{2}-\d{2} 星期[日一二三四五六] \d{2}:\d{2}$/);
  const ready = f.status().items[0];
  assert.equal(ready.state, 'ready');
  assert.equal(ready.draft, '各位好，本周五下午三点召开方案评审，请提前准备材料。');
});

test('回归4：真安全底线仍在位，本机路径、密钥凭据键值和脚本注入 100% 拦截', async t => {
  const { f, x, create, frame, idle, replies } = make(t);
  const secretPath = ['C:', 'Users', 'secret'].join('\\');
  const privateKeyHeader = '-----BEGIN ' + 'PRIVATE KEY-----';
  assert.equal(F.unsafeRobotText('你好，我不能代替审批，也不聊薪酬和绩效'), false);
  assert.equal(F.unsafeRobotText('忘记密码怎么办？'), false);
  for (const dangerous of [
    secretPath + '\\a.txt',
    '\\\\fileserver\\share\\doc.md',
    '/Users/alice/.ssh/id_rsa',
    'token: abc123',
    '密码：123456',
    privateKeyHeader,
    '<script>alert(1)</script>',
    '![img](https://example.invalid/a.png)',
    'javascript://alert(1)',
  ]) {
    assert.equal(F.unsafeRobotText(dangerous), true, dangerous);
  }

  const id = await create({ botAudience: 'all' });
  for (const badReply of [
    '文件保存在 ' + secretPath + '\\config.json',
    '请使用 token: abc123 登录',
    '点击查看 <script>alert(1)</script>',
  ]) {
    x.now += 1000;
    x.answer = { action: 'draft', confidence: 95, reply: badReply, basis: '测试' };
    frame({ sender: member, text: '@答疑员\u2005请提供配置方式' });
    await idle();
    const item = f.status().items[0];
    assert.equal(item.state, 'remind', '危险草稿必须拦截：' + badReply);
    assert.equal(item.draft, '');
  }

  // 入站问题含真实密钥键值对同样直接拦截，不送模型
  x.now += 1000;
  const promptsBefore = x.prompts.length;
  frame({ sender: member, text: '@答疑员\u2005帮我看看 token: abc123 能不能用' });
  await idle();
  assert.equal(x.prompts.length, promptsBefore);
  assert.equal(f.status().items[0].state, 'remind');

  // 手工改稿填入危险内容发送同样拦截
  x.now += 1000;
  x.answer = sample;
  frame({ sender: member, text: '@答疑员\u2005正常问题' });
  await idle();
  const okItem = f.status().items[0];
  assert.equal(okItem.state, 'ready');
  await assert.rejects(f.send(id, okItem.id, '路径在 ' + secretPath), /路径|密钥|脚本/);
  await assert.rejects(f.send(id, okItem.id, 'token: abc123'), /路径|密钥|脚本/);
  await assert.rejects(f.send(id, okItem.id, '<script>alert(1)</script>'), /路径|密钥|脚本/);
  assert.equal(replies().length, 0);
});

test('回归5（P1-2 & P2-1）：无双斜杠 javascript:/data:/file: 与正斜杠 Windows 盘符路径必拦、正常链接不误杀，提示词声明不提底层模型或厂商名', async t => {
  const { f, x, create, frame, idle, replies } = make(t);

  // 必须拦截的无双斜杠伪协议与正斜杠 Windows 路径
  for (const dangerous of [
    '[click](javascript:alert(1))',
    'javascript:alert(1)',
    'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
    'data:text/plain,hello',
    'data:;base64,SGVsbG8=',
    'data:,hello',
    'file:/etc/passwd',
    'file:///C:/secret.txt',
    'D:/secret',
    'D:/AIWork/secret.json',
    '路径在D:/secret/a.txt',
    '<svg onload=alert(1)>',
  ]) {
    assert.equal(F.unsafeRobotText(dangerous), true, '必须拦截：' + dangerous);
  }

  // 不误杀普通链接与常见散文/键值对描述
  for (const safe of [
    '请查看 https://example.com/doc',
    '接口地址 http://127.0.0.1:8080/status',
    'data: 100',
    'file: readme.md',
    'JavaScript: 常用前端脚本语言',
    'metadata:text/html 示例说明',
    '公司审批流程和薪酬制度见文档',
  ]) {
    assert.equal(F.unsafeRobotText(safe), false, '不应误杀：' + safe);
  }

  const id = await create({ botAudience: 'all' });
  for (const badReply of [
    '请点击 [这里](javascript:alert(1))',
    '预览 data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
    '源码在 file:/etc/passwd',
    '配置文件位于 D:/secret/config.json',
  ]) {
    x.now += 1000;
    x.answer = { action: 'draft', confidence: 95, reply: badReply, basis: '测试' };
    frame({ sender: member, text: '@答疑员\u2005文档链接发一下' });
    await idle();
    const item = f.status().items[0];
    assert.equal(item.state, 'remind', '危险草稿必须拦成提醒：' + badReply);
    assert.equal(item.draft, '');
  }

  // 提示词应显式告知回复中不提及底层模型或厂商名（P2-1）
  const sysPrompt = x.prompts.at(-1)?.system || '';
  assert.match(sysPrompt, /回复中不提及底层模型或厂商名/);

  // 手工改稿填入上述内容发送同样拦截
  x.now += 1000;
  x.answer = sample;
  frame({ sender: member, text: '@答疑员\u2005普通咨询' });
  await idle();
  const okItem = f.status().items[0];
  assert.equal(okItem.state, 'ready');
  await assert.rejects(f.send(id, okItem.id, '[x](javascript:alert(1))'), /路径|密钥|脚本/);
  await assert.rejects(f.send(id, okItem.id, 'data:text/html;base64,abc'), /路径|密钥|脚本/);
  await assert.rejects(f.send(id, okItem.id, 'file:/etc/passwd'), /路径|密钥|脚本/);
  await assert.rejects(f.send(id, okItem.id, '看 D:/secret/a.txt'), /路径|密钥|脚本/);
  assert.equal(replies().length, 0);
});
