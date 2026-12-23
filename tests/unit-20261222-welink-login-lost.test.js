'use strict';
// 2026-12-22 黄区：WeLink 掉登录后 auth status 仍说有效，真实查询全报缺 sign/nonce/timestamp。
// 旧代码当普通出错处理：助理一轮逐个会话查完，每条再带出核对和重放，约 3 秒一次、近 50 分钟没停；手机群里掉线期间的消息恢复后也不答。
// 真实的助理、登录守护、请求队列、手机轮询 + 假时钟，只有 welink-cli 是替身。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { CompanyAssistant } = require('../core/company-assistant/service');
const { WelinkGate, withWelinkPriority } = require('../core/company-assistant/welink-gate');
const { WelinkBlackboard } = require('../core/company-assistant/welink-blackboard');
const { PhoneChannel, POLL_MS } = require('../core/company-assistant/phone');
const { FleetService } = require('../core/avatar/fleet');
const { connectionState } = require('../renderer/company-assistant-connection');
const MIN = 60000, NOW = Date.parse('2026-11-02T10:00:00+08:00');
const ok = v => ({ code: 0, stdout: JSON.stringify(v), stderr: '' });
const LOST = { code: 1, stdout: '', stderr: 'Error: Response missing required fields (sign/nonce/timestamp).' };
const settle = async () => { for (let i = 0; i < 30; i += 1) await new Promise(r => setImmediate(r)); };

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'welink-lost-')); let login = () => LOST, token = 'VALID (expires in 20h)', clock = NOW, down = false, group = [], sendDown = false;
  const calls = [], sent = [], ids = Array.from({ length: 40 }, (_, i) => 'c' + i);
  const a = new CompanyAssistant({ dataDir: root, now: () => clock, sleep: async ms => { clock += ms; }, noTools: true, noTimer: true, bus: { latest: () => [] }, welinkAccounts: () => null, welinkRun: async args => {
    calls.push({ at: clock, cmd: args.slice(0, 2).join(' ') });
    if (args[1] === 'login' && args[0] === 'auth') return login(args);
    if (args[0] === 'auth') return { code: 0, stdout: 'UID: x00100001\nUser Token: ' + token, stderr: '' };
    if (args[0] === '--version') return { code: 0, stdout: '1.0.20', stderr: '' };
    if (args[0] === 'im' && down) return down === true ? LOST : down;
    if (args[1] === 'send-to-group') { sent.push(args[args.indexOf('--text') + 1]); return ok({ code: '0' }); }
    if (args[1] === 'query-recent-conversation') return ok({ conversation_info: ids.map(id => ({ group_id: '0', native_name: id, recent_conversation_type: 'CHAT_TYPE_P2P_MSG', target_account: id, staff_name: id })) });
    if (args[1] === 'query-history-message') { const i = args.indexOf('--message-id'), after = i > 0 ? Number(args[i + 1]) : 0; return ok({ chatInfo: args.includes('--group-id') ? group.filter(m => Number(m.msgId) > after) : [] }); }
    if (args[0] === 'meeting') return ok({ code: 200, data: { total: 0, page: 1, size: 30 } });
    return ok(args[0] === 'mail' ? { code: 0, mails: [] } : []);
  } });
  a.cli = () => 'x'; a.write('settings.json', { email: 'x@example.invalid', phone: { enabled: true, groupId: '123', since: 0 } });
  const asked = []; a.ask = text => { asked.push(text); return { id: 'q' + asked.length }; };
  a.phone = new PhoneChannel(a, { noTimer: true });
  t.after(() => { a.welinkGate.flush(); a.closed = true; fs.rmSync(root, { recursive: true, force: true }); });
  // 手机每 6 秒一拍，助理 10 分钟一轮，登录守护 5 分钟一次
  const run = async minutes => { const end = clock + minutes * MIN; let r = Math.ceil(clock / (10 * MIN)) * 10 * MIN, c = Math.ceil(clock / (5 * MIN)) * 5 * MIN;
    while (clock < end) { await a.phone.poll(); if (clock >= c) { c += 5 * MIN; await a.auth.check().catch(() => {}); } if (clock >= r) { r += 10 * MIN; await a.refresh({ force: true }).catch(() => {}); } await settle(); clock += POLL_MS; } };
  return { a, calls, sent, asked, run, untime: () => { delete group.at(-1).serverSendTime; }, set token(v) { token = v; }, user: path.join(root, 'user'), set login(v) { login = v; }, at: ms => { clock += ms; }, clock: () => clock, set down(v) { down = v; }, say: (text, type = 'TEXT_MSG') => group.push({ msgId: String(1000 + group.length), sender: 'x00100001', content: text, contentType: type, serverSendTime: clock }) };
}

test('掉登录 50 分钟：真实查询只按 1、2、5 分钟低频试，界面给出重新登录；恢复后自动接上，掉线期间的提问不丢', async t => {
  const f = setup(t);
  await f.run(11); assert.equal(f.a.auth.status().state, 'online');
  f.down = true; f.calls.length = 0;
  await f.run(3); f.say('掉线时问的第一句'); await f.run(20); f.say('/ok'); f.say('掉线时问的第二句');
  await f.run(27);
  const im = f.calls.filter(c => c.cmd.startsWith('im ')); console.log(`# 掉线 50 分钟：im 查询 ${im.length} 次，全部命令 ${f.calls.length} 次`);
  assert.ok(im.length <= 16, `im 查询 ${im.length} 次`); assert.ok(f.calls.length <= 45, `全部命令 ${f.calls.length} 次`);
  assert.ok(im.filter(c => c.at > NOW + 30 * MIN).length >= 3, '没有彻底停死，仍在低频试');
  const st = f.a.auth.status(), card = connectionState({ cliFound: true, auth: st });
  assert.equal(card.title, 'WeLink 在别的电脑登录了，要用就在这里重新登录'); assert.equal(card.action, 'login'); assert.equal(f.asked.length, 0);
  f.down = false; const back = f.clock(); await f.run(7);
  assert.equal(f.a.auth.status().state, 'online', '一次真实查询成功就恢复'); assert.equal(f.a.welinkGate.loginLost(), null);
  assert.deepEqual(f.asked, ['掉线时问的第一句', '掉线时问的第二句'], '按顺序补答，命令不替本人执行');
  assert.ok(f.sent.some(x => /1 条命令没有执行/.test(x)));
  assert.ok(f.calls.some(c => c.at >= back && c.cmd === 'im query-recent-conversation'), '助理自动补取');
  f.asked.length = 0; await f.run(2); assert.equal(f.asked.length, 0, '不重复补答');
});

test('平时的旧消息规则不变：没掉线时超过 2 分钟的消息不补答', async t => {
  const f = setup(t); await f.run(1); f.say('旧消息'); const poll = f.a.phone.poll.bind(f.a.phone); f.a.phone.poll = async () => {}; await f.run(4); f.a.phone.poll = poll; await f.run(1);
  assert.deepEqual(f.asked, []);
});

test('掉线时没发出去的回答：恢复后补发一次', async t => {
  const f = setup(t); await f.run(1); f.down = true;
  await f.a.phone.send('这是答案', 'answer'); await f.run(2); assert.equal(f.sent.length, 0);
  f.down = false; await f.run(6); await settle();
  assert.equal(f.sent.filter(x => x.includes('这是答案')).length, 1);
});

test('本人点刷新：不等低频间隔，马上试；仍失败又停下', async t => {
  const f = setup(t); await f.run(11); f.down = true; await f.run(20);
  f.calls.length = 0; await f.a.manualRefresh(); await settle();
  const n = f.calls.filter(c => c.cmd.startsWith('im ')).length; assert.ok(n >= 1 && n <= 2, `试了 ${n} 次`);
  f.down = false; await f.a.manualRefresh(); await settle(); assert.equal(f.a.auth.status().state, 'online');
});

for (const shared of [true, false]) test(`请求队列：偶发一次不停；连续两次才停，1→2→5 分钟；本人点发送照常放行；成功即清（${shared ? '共享黑板' : '本进程'}）`, async t => {
  let clock = 1e6; const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'welink-lostgate-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = () => clock, sleep = async ms => { clock += ms; }, blackboard = shared ? new WelinkBlackboard({ dataDir: dir, now, sleep }) : null;
  const gate = new WelinkGate({ now, sleep, blackboard }); t.after(() => gate.flush());
  let n = 0, res = LOST; const call = (p, o) => withWelinkPriority(p, () => gate.run(['im', 'query-history-message'], async () => { n += 1; return res; }, o));
  await call('background'); res = ok({}); await call('background'); res = LOST; await call('background'); assert.equal(gate.lostPaused(), false, '中间成功过，不累计');
  await call('phone'); assert.equal(gate.lostPaused(), true);
  for (const wait of [1, 2, 5, 5]) {
    const before = n; for (const p of ['background', 'phone', 'user']) await assert.rejects(call(p), e => e.loginLost === true && /重新登录/.test(e.message)); assert.equal(n, before);
    clock = gate.loginLost().at + wait * MIN - 1000; assert.equal(gate.lostPaused(), true); clock += 1001; assert.equal(gate.lostPaused(), false); await call('background');
  }
  const other = shared ? new WelinkGate({ now, sleep, blackboard: new WelinkBlackboard({ dataDir: dir, now, sleep }) }) : gate;
  assert.equal(other.lostPaused(), true, '别的进程也一起停');
  await call('user', { sendUser: 'u' }); await gate.run(['auth', 'status'], async () => ok({}));
  res = ok({}); await call('user', { sendUser: 'u' }); assert.equal(gate.loginLost(), null);
});

test('数字分身：掉线期间群里的新消息，恢复后按游标接着读到', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'welink-lostav-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let now = NOW, down = false; const reads = [], msgs = [{ msgId: '100', sender: 'peer', content: '早', contentType: 'TEXT_MSG', serverSendTime: NOW }];
  const a = { auth: { status: () => ({ state: 'online', login: { ok: true, uid: 'owner' } }) }, settings: () => ({}), snapshot: () => null, welink: async args => {
    if (down) throw Object.assign(new Error('WeLink 登录失效，请重新登录'), { code: 'WELINK_RATE_LIMITED', loginLost: true });
    const i = args.indexOf('--message-id'); reads.push(i > 0 ? args[i + 1] : ''); return ok({ chatInfo: msgs.filter(m => Number(m.msgId) > Number(i > 0 ? args[i + 1] : 0)) }); } };
  const fleet = new FleetService({ dataDir: root, getAssistant: () => a, now: () => now, noTimer: true }); fleet.owner = () => 'owner'; fleet.current = () => true;
  const hot = { avatars: [{ enabled: true, kind: 'pick', targets: [{ id: 'g' }] }] }, convs = [{ id: 'g', name: 'g', group: true }];
  await fleet.readHot('owner', hot, convs); down = true; now += MIN; await fleet.readHot('owner', hot, convs); assert.match(fleet.readError, /重新登录/); assert.doesNotMatch(fleet.readError, /限流/);
  msgs.push({ msgId: '101', sender: 'peer', content: '掉线时发的', contentType: 'TEXT_MSG', serverSendTime: now }); now += 40 * MIN; down = false;
  await fleet.readHot('owner', hot, convs); assert.equal(reads.at(-1), '100'); assert.ok(fleet.messages('g').some(m => m.text === '掉线时发的'));
});

// ---- 二审（Codex、Gemini）补测 ----
test('恢复前 30 秒发的 /ok 也不代为执行；积压超过每分钟上限的提问一条不丢', async t => {
  const f = setup(t); await f.run(1); const confirmed = []; f.a.confirmPhoneAction = v => { confirmed.push(v); return true; };
  f.down = true; await f.run(6); for (let i = 1; i <= 23; i += 1) f.say('第' + i + '问'); f.say('/ok');
  f.down = false; await f.run(8);
  assert.deepEqual(confirmed, []); assert.deepEqual(f.asked, Array.from({ length: 23 }, (_, i) => `第${i + 1}问`));
});
test('排队的回答：换了群就不再发；欢迎语不排队', async t => {
  const f = setup(t); await f.run(1); f.down = true; await f.a.phone.send('旧群的答案', 'answer'); await f.a.phone.send('欢迎', 'welcome');
  assert.equal(f.a.phone.state().lostOut.length, 1);
  f.a.write('settings.json', { email: 'x@example.invalid', phone: { enabled: true, groupId: '456', since: 0 } }); f.down = false; await f.run(6);
  assert.equal(f.sent.filter(x => /旧群的答案|欢迎/.test(x)).length, 0);
});
test('掉线时本人点刷新状态、点重新登录：旧令牌显示有效也不算恢复，不掐掉扫码；扫成功才恢复', async t => {
  const f = setup(t); await f.run(11); f.down = true; await f.run(3); assert.ok(f.a.auth.status().queryBlocked);
  await f.a.refreshWelinkBlackboard(); assert.ok(f.a.auth.status().queryBlocked, '令牌有效不等于恢复'); assert.ok(f.a.welinkGate.loginLost());
  let finish; f.login = () => new Promise(r => { finish = r; }); const flow = f.a.login({ restart: true }); while (!finish) await settle();
  await f.a.refreshWelinkBlackboard(); assert.equal(f.a.loginFlow.state, 'waiting', '还在等扫码，不能提前收场');
  const imBefore = f.calls.filter(c => c.cmd.startsWith('im ')).length; await f.a.refreshWelinkBlackboard(); assert.equal(f.calls.filter(c => c.cmd.startsWith('im ')).length, imBefore, '等扫码时不反复查');
  finish(LOST); await flow; await f.a.loginDone; assert.equal(f.a.loginFlow.state, 'failed'); assert.ok(f.a.auth.status().queryBlocked);
  f.login = async () => { f.down = false; return { code: 0, stdout: 'Login successful', stderr: '' }; };
  await f.a.login({ restart: true }); await f.a.loginDone; await settle(); assert.equal(f.a.loginFlow.state, 'ok'); assert.equal(f.a.auth.status().state, 'online'); assert.equal(f.a.welinkGate.loginLost(), null);
});
test('退出码 0 但业务报错：不算恢复', async t => {
  const f = setup(t); await f.run(11); f.down = true; await f.run(3);
  for (const body of [{ code: 500 }, { data: { code: 429 } }, { result: { code: 500 } }]) { f.down = ok(body); await f.a.manualRefresh().catch(() => {}); await settle(); assert.ok(f.a.welinkGate.loginLost(), JSON.stringify(body)); assert.notEqual(f.a.auth.status().state, 'online'); }
});
test('分身页点重新检查：冷却途中也马上真查一次', async t => {
  const f = setup(t); await f.run(11); f.down = true; await f.run(3); f.down = false; f.calls.length = 0;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'welink-recheck-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fleet = new FleetService({ dataDir: root, getAssistant: () => f.a, now: f.clock, noTimer: true });
  await fleet.recheckLogin({ retryTick: true }); await settle();
  assert.ok(f.calls.some(c => c.cmd.startsWith('im '))); assert.equal(f.a.auth.status().state, 'online');
});

// ---- 三审（Codex）补测 ----
test('掉线后先返回退出码 0 的业务错误：手机不当成空页，之后恢复仍补答、不执行 /ok', async t => {
  for (const body of [{ code: 500, chatInfo: [] }, { data: { code: 429 } }]) {
    const f = setup(t); await f.run(1); const confirmed = []; f.a.confirmPhoneAction = v => { confirmed.push(v); return true; };
    f.down = true; await f.run(4); f.say('掉线时问的'); f.down = ok(body); await f.run(8); assert.ok(f.a.phone.state().lostFrom, '还没恢复'); f.say('/ok');
    f.down = false; await f.run(8); assert.deepEqual(f.asked, ['掉线时问的']); assert.deepEqual(confirmed, []);
  }
});
test('回答生成期间换了群：不把旧群的回答发到新群；没换群照常发', async t => {
  for (const swap of [true, false]) {
    const f = setup(t); await f.run(1); f.say('问一句'); await f.run(1); assert.equal(f.asked.length, 1);
    if (swap) f.a.write('settings.json', { email: 'x@example.invalid', phone: { enabled: true, groupId: '456', since: 0 } });
    f.a.phone.settle({ id: 'q1', state: 'done', a: '旧群问题的回答' }); await f.a.phone.outbox;
    assert.equal(f.sent.some(x => x.includes('旧群问题的回答')), !swap);
  }
});

// ---- 二审（Gemini）补测 ----
test('掉线期间本人退出登录：手机停查，攒下的提问和回答不留到下次登录', async t => {
  const f = setup(t); await f.run(1); f.down = true; await f.run(3); f.say('掉线时问的'); await f.a.phone.send('没发出的回答', 'answer'); assert.ok(f.a.phone.state().lostFrom);
  await f.a.logoutUnlocked(); f.calls.length = 0; f.down = false; await f.a.phone.poll(); f.at(2 * MIN); await f.a.phone.poll();
  assert.equal(f.calls.filter(c => c.cmd.startsWith('im ')).length, 0); assert.equal(f.a.phone.state().lostFrom, 0); assert.deepEqual(f.a.phone.state().lostOut, []);
  f.at(5 * MIN); f.a.auth.manualSucceeded({ ok: true, uid: 'x00100001' }); await f.run(3); assert.deepEqual(f.asked, []); assert.equal(f.sent.length, 0);
});
test('掉线期间：会话和会议都写「登录失效」，不写「限流」', async t => {
  const f = setup(t); await f.run(11); f.down = true; await f.run(15);
  const snap = f.a.snapshot(); assert.equal(snap.scope.loginLost, true); assert.match(f.a.limitName(), /重新登录/);
  const { messageCoverage } = require('../renderer/company-assistant-query-status'); const label = messageCoverage(snap.scope).reasonLabel; assert.match(label, /重新登录/); assert.doesNotMatch(label, /限流/);
  assert.match(snap.meetingCoverage.reasonLabel, /重新登录/); assert.doesNotMatch(JSON.stringify([snap.scope, snap.meetingCoverage, snap.errors]), /限流/, '快照里任何一处都不写限流');
});
test('助理关着、没有长期档案：掉线后分身仍低频去试，恢复后自己接上；不替助理全量取数', async t => {
  const f = setup(t); await f.run(1); f.a.paused = true;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'welink-lostown-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fleet = new FleetService({ dataDir: root, getAssistant: () => f.a, now: f.clock, noTimer: true }); assert.equal(fleet.owner(), 'x00100001');
  const hot = { avatars: [{ enabled: true, kind: 'pick', targets: [{ id: 'g' }] }] }, convs = [{ id: 'g', name: 'g', group: true }];
  f.down = true; for (let i = 0; i < 40; i += 1) { await fleet.readHot(fleet.owner(), hot, convs); f.at(30000); }
  assert.ok(f.a.auth.status().queryBlocked); assert.equal(fleet.owner(), 'x00100001', '账号没变');
  f.down = false; f.calls.length = 0; for (let i = 0; i < 14; i += 1) { await fleet.readHot(fleet.owner(), hot, convs); await settle(); f.at(30000); }
  assert.equal(f.a.auth.status().state, 'online'); assert.equal(f.calls.filter(c => c.cmd === 'im query-recent-conversation' || c.cmd.startsWith('meeting')).length, 0);
});

// ---- 与「回传图片文件」合并后的交叉处 ----
test('掉线恢复后补看：Hub 自己回传的图不提示也不算命令；他发的图只提示看不懂，不说成「命令没执行」', async t => {
  const IMG = '/:um_begin{https://example.invalid/a.png|Img|0|a.png}/:um_end', f = setup(t); await f.run(1);
  f.down = true; await f.run(4); f.say(IMG, 'IMAGE_MSG'); f.a.phone.update(() => ({ sentMedia: ['1000'] }));
  f.say(IMG, 'IMAGE_MSG'); f.say('掉线时问的'); await f.run(1); assert.ok(f.a.phone.state().lostFrom);
  f.down = false; await f.run(8);
  assert.deepEqual(f.asked, ['掉线时问的']); assert.equal(f.sent.filter(x => /看得懂文字/.test(x)).length, 1); assert.equal(f.sent.filter(x => /命令没有执行/.test(x)).length, 0);
});

// ---- 合并复核（Codex）补测 ----
test('掉线期间回了 /ok，本人退出后两分钟内重新登录：不执行，等确认的动作也取消', async t => {
  const f = setup(t); await f.run(1); f.down = true; await f.run(3); const confirmed = [];
  f.a.confirmPhoneAction = v => { confirmed.push(v); return true; };
  f.a.write('chat.json', [{ id: 'q9', q: '建个会话', via: 'phone', state: 'running', at: f.clock() }]);
  const act = f.a.confirmToolAction({ chatId: 'q9', via: 'desk' }, { name: 'reminders', args: {} });
  f.say('/ok'); f.say('掉线时问的'); f.at(20000);
  await f.a.logoutUnlocked(); const left = f.a.pendingActions.size; f.a.settleToolActions('q9', true); assert.equal(left, 0); assert.equal(await act, false);
  f.at(30000); f.down = false; f.a.auth.manualSucceeded({ ok: true, uid: 'x00100001' }); f.say('登录后问的'); await f.run(2);
  assert.deepEqual(confirmed, []); assert.deepEqual(f.asked, ['登录后问的']);
});
test('登录账号变成另一个人再换回来：小微助手要重新确认；掉线后同一账号恢复不用', async t => {
  const f = setup(t); await f.run(1); const pin = { owner: 'x00100001', groupId: '123', account: 'xiaowei_bot', at: 1 }; f.a.setPhoneAssistantPin(pin);
  f.down = true; await f.run(4); f.down = false; await f.run(8); assert.ok(f.a.phone.assistantPinned('123', 'xiaowei_bot', 'x00100001'));
  await f.a.logoutUnlocked(); f.a.auth.manualSucceeded({ ok: true, uid: 'x00200002' });
  await f.a.logoutUnlocked(); f.a.auth.manualSucceeded({ ok: true, uid: 'x00100001' });
  assert.equal(f.a.phone.assistantPinned('123', 'xiaowei_bot', 'x00100001'), false);
});
test('回答生成期间换了登录账号、群没变：上一个人的回答不用新账号发；没换照常发', async t => {
  for (const swap of [true, false]) {
    const f = setup(t); await f.run(1); f.a.auth.manualSucceeded({ ok: true, uid: 'x00100001' }); f.say('问一句'); await f.run(1); assert.deepEqual(f.asked, ['问一句']);
    if (swap) { await f.a.logoutUnlocked(); f.a.auth.manualSucceeded({ ok: true, uid: 'x00200002' }); }
    f.sent.length = 0; f.a.phone.settle({ id: 'q1', state: 'done', a: '这是答案' }); await f.a.phone.outbox;
    assert.equal(f.sent.filter(x => /这是答案/.test(x)).length, swap ? 0 : 1);
  }
});
test('退出命令报错、旧消息没写时间：退出前的 /ok 仍不执行，之后的正常消息照常', async t => {
  const f = setup(t); await f.run(1); const confirmed = []; f.a.confirmPhoneAction = v => { confirmed.push(v); return true; };
  f.say('先问一句'); await f.run(1); f.asked.length = 0; assert.ok(f.a.phone.state().cursor);
  f.say('/ok'); f.untime(); const raw = f.a.rawWelink; f.a.rawWelink = async () => { throw new Error('超时'); };
  await assert.rejects(f.a.logoutUnlocked(), /超时/); f.a.rawWelink = raw;
  f.a.auth.manualSucceeded({ ok: true, uid: 'x00100001' }); await f.run(1); f.say('之后问的'); await f.run(1);
  assert.deepEqual(confirmed, []); assert.deepEqual(f.asked, ['之后问的']);
});
test('手机发送一路带着提问账号：排队时换了人也不改成新账号；本机缓存记着别的账号不误拦', async t => {
  const f = setup(t); f.a.phone.save({ me: 'x00900009', meAt: f.clock() }); await f.run(1);
  const seen = [], raw = f.a.rawWelink.bind(f.a); let free, hold = new Promise(r => { free = r; });
  f.a.rawWelink = async (args, opts) => { if (args[1] !== 'send-to-group') return raw(args, opts); seen.push([args.at(-1), opts.expectUid]); if (seen.length === 1) await hold; return { code: 0, stdout: '{"code":"0"}', stderr: '' }; };
  f.a.auth.manualSucceeded({ ok: true, uid: 'x00100001' }); f.a.phone.save({ me: 'x00900009', meAt: f.clock() });
  f.say('问一句'); await f.run(1); assert.deepEqual(f.asked, ['问一句']);
  f.a.tools = { rows: () => [{ id: 's1', title: '会话一', state: 'idle', open: true }] }; f.a.phone.save({ sessionList: ['s1'], sessionListAt: f.clock() });
  f.say('/session 1 接着做'); await f.run(1); assert.equal(f.a.phone.state().pending.q2?.me, 'x00100001', '/session 也记下提问账号');
  void f.a.phone.send('前一条还在发', 'info'); f.a.phone.settle({ id: 'q1', state: 'done', a: '这是答案' }); await settle();
  await f.a.logoutUnlocked(); f.a.auth.manualSucceeded({ ok: true, uid: 'x00200002' }); free(); await f.a.phone.outbox;
  const answer = seen.find(([x]) => /这是答案/.test(x)); assert.ok(answer, '同账号的回答没被误拦'); assert.equal(answer[1], 'x00100001');
});
// ---- 统一把关 ----
const Guard = require('../core/company-assistant/welink-owner-guard');
test('统一把关：所有写命令进队列前都带上产生时的账号；掉线时也带；读命令不带', async t => {
  const f = setup(t); await f.run(1); f.a.auth.manualSucceeded({ ok: true, uid: 'x00100001' }); f.down = true; await f.run(3);
  assert.equal(f.a.currentUid(), '', '掉线时不算在线'); assert.equal(f.a.senderUid(), 'x00100001');
  const seen = []; f.a.rawWelink = async (args, opts) => { seen.push(opts.expectUid); return ok({ code: '0' }); };
  for (const o of [{ sendUser: 'u' }, { sendGroup: 'g' }, { sendUser: 'u', sendMedia: {} }, { recall: {} }, { addMember: {} }]) await f.a.welink(['im', 'x'], o);
  await f.a.welink(['im', 'x'], { sendUser: 'u', expectUid: 'x00300003' }); await f.a.welink(['im', 'query-recent-conversation'], {});
  assert.deepEqual(seen, [...Array(5).fill('x00100001'), 'x00300003', undefined]);
});
test('统一把关：等登录维护期间换了人，仍按发起时的账号；被拦的不重试、不进补发队列，只留不含账号和内容的记录', async t => {
  const f = setup(t); await f.run(1); f.a.auth.manualSucceeded({ ok: true, uid: 'x00100001' });
  let n = 0; f.a.rawWelink = async (args, opts) => { n += 1; await Guard.assertOwner(opts, { credUid: 'x00200002', readStatus: async () => ({ code: 0, stdout: 'UID: x00200002\nUser Token: VALID (expires in 20h)' }) }); return ok({ code: '0' }); };
  let free; f.a.auth.pending = new Promise(r => { free = r; }); void f.a.phone.send('保密内容', 'answer'); await settle();
  f.a.auth.pending = null; f.a.auth.manualSucceeded({ ok: true, uid: 'x00200002' }); free(); await f.a.phone.outbox;
  assert.equal(n, 1); assert.deepEqual(f.a.phone.state().lostOut || [], []); assert.match(f.a.phone.state().lastError, /账号已改变/);
  const log = fs.readFileSync(path.join(f.a.deps.dataDir, 'logs', 'welink-owner-dropped.jsonl'), 'utf8').trim().split('\n'); assert.equal(log.length, 1);
  assert.deepEqual(Object.keys(JSON.parse(log[0])), ['at', 'caller', 'command', 'reason']); assert.doesNotMatch(log[0], /00100001|00200002|保密内容/);
});
test('手机提问后换了账号：任务生成的文件不回传；补发队列里没记账号的丢弃', async t => {
  const f = setup(t); await f.run(1); f.a.auth.manualSucceeded({ ok: true, uid: 'x00200002' });
  await assert.rejects(f.a.phone.sendMedia([{ path: 'x.png' }], '', { owner: 'x00100001' }), /换了 WeLink 登录账号/);
  f.a.phone.save({ lostOut: [{ at: f.clock(), bind: f.a.phone.bindKey(), group: '123', kind: 'answer', text: '没记账号的' }] }); f.sent.length = 0; f.a.phone.flushLost(); await f.a.phone.outbox;
  assert.equal(f.sent.length, 0); assert.deepEqual(f.a.phone.state().lostOut, []);
});
test('换了登录账号：上一个人的待答、盯会话、会议室通知、往来记录一次清掉，手机任务停掉；同账号掉线恢复都不动', async t => {
  const f = setup(t); await f.run(1); const on = uid => f.a.auth.manualSucceeded({ ok: true, uid }), ph = f.a.phone; on('x00100001');
  const fill = () => { ph.update(() => ({ pending: { q7: { at: f.clock(), me: 'x00100001' } } })); ph.watch('s1', { title: '会话一' }); ph.note('out', '上一个人的内容', 'answer');
    f.a.saveState({ roomEvents: [{ id: 'r1', at: 1, record: {}, phoneSent: false }] }); };
  fill(); f.a.lanes.chat.queue.push({ id: 'j1', chatId: 'q7', via: 'phone', type: 'chat', lane: 'chat' }, { id: 'j2', chatId: 'q8', via: '', type: 'chat', lane: 'chat' });
  f.down = true; await f.run(4); f.down = false; f.a.auth.queryRecovered?.(); on('x00100001');
  assert.ok(ph.state().pending.q7); assert.ok(ph.state().watches.s1); assert.equal(f.a.state().roomEvents[0].phoneSent, false); assert.ok(f.a.lanes.chat.queue.some(j => j.id === 'j1'));
  await f.a.logoutUnlocked(); assert.equal(f.a.senderUid(), 'x00100001', '新账号确认之前仍算上一个人的'); on('x00200002');
  const st = ph.state(); assert.deepEqual([st.pending, st.watches, st.lostOut], [{}, {}, []]); assert.equal(f.a.state().roomEvents[0].phoneSent, true);
  assert.doesNotMatch(JSON.stringify(st.log), /上一个人的内容/); assert.deepEqual(f.a.lanes.chat.queue.map(j => j.id), ['j2'], '只停手机发起的');
  await assert.rejects(ph.sendMedia([{ path: 'x.png' }], '', { sessionStartedAt: f.clock() - 1000 }), /换了 WeLink 登录账号/);
});
test('换人清理的三个边角：已卡住的会话不再提醒新账号；旧版没记归属也清；清理时写盘失败先不认新账号，之后补清', async t => {
  const f = setup(t); await f.run(1); const ph = f.a.phone, on = uid => f.a.auth.manualSucceeded({ ok: true, uid }); on('x00100001');
  const row = { id: 's9', title: '旧会话', state: 'stuck', open: true, waitingText: '上一个人的内容' }; f.a.tools = { rows: () => [row], screen: async () => [], lastFinal: () => null };
  const room = () => f.a.saveState({ roomEvents: [{ id: 'r1', at: 1, record: {}, phoneSent: false }] }); room();
  ph.save({ owner: undefined, groupCheck: null, me: 'x00100001' });
  const save = f.a.saveState; f.a.saveState = () => { throw new Error('EPERM'); };
  on('x00200002'); assert.notEqual(ph.state().owner, 'x00200002'); f.a.saveState = save;
  on('x00200002'); assert.equal(ph.state().owner, 'x00200002'); assert.equal(f.a.state().roomEvents[0].phoneSent, true);
  f.sent.length = 0; for (let i = 0; i < 3; i += 1) { f.at(MIN); await ph.watchTick(); await f.run(1); } await ph.outbox; assert.equal(f.sent.filter(x => /上一个人的内容/.test(x)).length, 0);
  assert.ok(ph.state().stuck.s9);
});
test('清理没成功之前：手机发送仍按上一个账号，会被发送前的把关拦下', async t => {
  const f = setup(t); await f.run(1); f.a.phone.save({ owner: 'x00100001' }); const seen = []; f.a.dropPhoneBacklog = () => { throw new Error('EPERM'); };
  f.a.rawWelink = async (args, opts) => { seen.push(opts.expectUid); return ok({ code: '0' }); };
  f.a.auth.manualSucceeded({ ok: true, uid: 'x00200002' }); await f.a.phone.send('会议室通知', 'room'); assert.deepEqual(seen, ['x00100001']);
});
test('在别的电脑登录、这台被挤下线：停止连环重试，提示在别的电脑登录了；令牌快到期、已到期都不自动登录；那边退出后自己恢复，或本人重新登录', async t => {
  const f = setup(t); await f.run(11); const logins = () => f.calls.filter(c => c.cmd === 'auth login').length;
  const card = () => connectionState({ cliFound: true, auth: f.a.auth.status() });
  f.down = true; f.calls.length = 0; await f.run(20);
  assert.equal(card().title, 'WeLink 在别的电脑登录了，要用就在这里重新登录'); assert.match(card().detail, /不会自动抢登录/); assert.equal(card().action, 'login');
  for (const token of ['VALID (expires in 3m)', 'EXPIRED\nHint: Token will auto-refresh on next command.', 'EXPIRED']) { f.token = token; await f.run(40); assert.match(card().title, /在别的电脑登录了/, token); }
  assert.equal(logins(), 0, '不自动抢登录'); assert.equal(f.calls.filter(c => c.cmd === 'mail autodiscover').length, 0, '不在用户目录跑别的命令');
  assert.ok(f.calls.filter(c => c.cmd.startsWith('im ')).length <= 60, '140 分钟只低频看是否恢复');
  f.token = 'VALID (expires in 20h)'; f.down = false; await f.run(6); assert.equal(card().kind, 'online');
});
const near = 'VALID (expires in 3m)', loginsOf = f => f.calls.filter(c => c.cmd === 'auth login').length;
test('令牌快到期时第一次缺签名：这一轮就不自动登录；下一条查询成功即解除，照常续期', async t => {
  const f = setup(t); await f.run(11); f.token = near; f.a.auth.current.lastCheckAt = f.clock(); f.down = true; f.calls.length = 0;
  await f.a.welink(['im', 'query-recent-conversation', '--count', '1'], {}); assert.equal(loginsOf(f), 0); assert.ok(f.a.auth.kicked());
  f.down = false; f.at(61000); await f.a.welink(['im', 'query-recent-conversation', '--count', '1'], {}); assert.equal(f.a.auth.kicked(), false);
  await f.a.auth.check({ force: true }); assert.equal(loginsOf(f), 1, '恢复后续期照常');
});
test('续期时偶发一次缺签名：不当成被挤下线，隔 10 分钟照常再续；连续两次才停', async t => {
  const f = setup(t); await f.run(11); f.a.phone.poll = async () => {}; f.a.refresh = async () => {}; f.token = 'EXPIRED'; f.login = () => LOST; f.calls.length = 0;
  await f.a.auth.check({ force: true }); assert.equal(loginsOf(f), 1); assert.equal(f.a.auth.kicked(), false);
  f.at(11 * MIN); await f.a.auth.check({ force: true }); assert.equal(loginsOf(f), 2); assert.equal(f.a.auth.kicked(), true);
  for (let i = 0; i < 6; i += 1) { f.down = true; f.at(31 * MIN); await f.a.auth.check({ force: true }); } assert.equal(loginsOf(f), 2, '之后不再自动登录');
  f.down = false; f.token = 'EXPIRED'; f.at(6 * MIN); await f.a.auth.check({ force: true }); assert.equal(f.a.auth.kicked(), false, '真实查询能用就解除，不用等令牌显示有效');
});
test('真实查询被拒但不是缺签名：只说登录失效，不说在别的电脑登录，自动续期照常', async t => {
  const f = setup(t); await f.run(11); f.down = { code: 1, stdout: '', stderr: 'Error: not logged in, please run auth login' }; await f.run(4);
  const st = f.a.auth.status(); assert.equal(f.a.auth.kicked(), false); if (st.queryBlocked) assert.equal(connectionState({ cliFound: true, auth: st }).title, 'WeLink 登录失效，请重新登录');
  f.token = near; f.calls.length = 0; await f.a.auth.check({ force: true }); f.at(11 * MIN); await f.a.auth.check({ force: true }); assert.ok(loginsOf(f) >= 1);
});
test('登录守护自己的查询缺签名也算：令牌可续期、连查三轮都不抢登录；桌面端一时没响应不算，照常续期；中间换成别的失败重新数', async t => {
  const quiet = async f => { await f.run(11); f.a.phone.poll = async () => {}; f.a.refresh = async () => {}; f.calls.length = 0; };
  const f = setup(t); await quiet(f); f.token = 'EXPIRED\nHint: Token will auto-refresh on next command.'; f.down = true;
  for (let i = 0; i < 5; i += 1) { await f.a.auth.check({ force: true }); f.at(11 * MIN); } assert.equal(loginsOf(f), 0);
  const g = setup(t); await quiet(g); g.down = { code: 1, stdout: '', stderr: 'WeLink PC verification timeout' }; await g.a.welink(['im', 'query-recent-conversation', '--count', '1'], {}); assert.equal(g.a.auth.kicked(), false);
  const h = setup(t); await quiet(h); h.token = 'EXPIRED'; const seq = [LOST, { code: 1, stdout: '', stderr: 'login failed: server busy' }, LOST]; h.login = () => seq.shift();
  for (let i = 0; i < 3; i += 1) { await h.a.auth.check({ force: true }); h.at(31 * MIN); } assert.equal(loginsOf(h), 3); assert.equal(h.a.auth.kicked(), false);
});
test('取签名的连接一时断了：不说在别的电脑登录，快到期照常续期；查状态时带出的缺签名标记能拦住自动登录', async t => {
  const f = setup(t); await f.run(11); f.a.phone.poll = async () => {}; f.a.refresh = async () => {}; f.token = near; f.down = { code: 1, stdout: '', stderr: 'Sign WebSocket Failed: unknown_ws_error' }; f.calls.length = 0;
  await f.a.welink(['im', 'query-recent-conversation', '--count', '1'], {}); f.at(11 * MIN); await f.a.auth.check({ force: true }); assert.equal(f.a.auth.kicked(), false); assert.ok(loginsOf(f) >= 1);
  const g = setup(t); await g.run(11); g.a.auth.querySucceeded(); g.a.auth.noteQuery(['auth', 'status'], { code: 0, stdout: 'Status: not authenticated', stderr: '', signMissing: true }); assert.equal(g.a.auth.kicked(), true);
});
