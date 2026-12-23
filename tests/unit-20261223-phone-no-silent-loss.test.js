'use strict';
// 手机对话两处无声丢消息（2026-12-23）：① 限流、断网期间发来的话，恢复时过了 2 分钟就被丢，手机上没提示；② 会话做完的通知先解除盯梢再发，没发成就没了。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { CompanyAssistant } = require('../core/company-assistant/service'), { PhoneChannel, POLL_MS } = require('../core/company-assistant/phone');
const MIN = 60000, NOW = Date.parse('2026-11-02T10:00:00+08:00'), ok = v => ({ code: 0, stdout: JSON.stringify(v), stderr: '' });
const BUSY = { code: 1, stdout: '', stderr: 'HTTP 429 Too Many Requests' }, OFFLINE = { code: 1, stdout: '', stderr: 'dial tcp: lookup example.invalid: no such host' }, ODD = { code: 1, stdout: '', stderr: 'request timeout after 30s' };
const settle = async () => { for (let i = 0; i < 40; i += 1) await new Promise(r => setImmediate(r)); };

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-noloss-')); const f = { clock: NOW, group: [], sent: [], asked: [], tried: [], readFail: null, sendFail: null };
  const a = f.a = new CompanyAssistant({ dataDir: root, now: () => f.clock, sleep: async ms => { f.clock += ms; }, noTools: true, noTimer: true, bus: { latest: () => [] }, welinkAccounts: () => null, welinkRun: async args => {
    if (args[0] === 'auth') return { code: 0, stdout: 'UID: x00100001\nUser Token: VALID (expires in 20h)', stderr: '' };
    if (args[0] === '--version') return { code: 0, stdout: '1.0.20', stderr: '' };
    if (args[1] === 'send-to-group') { const text = args[args.indexOf('--text') + 1]; f.tried.push(text); const bad = typeof f.sendFail === 'function' ? f.sendFail(text) : f.sendFail; if (bad) return bad; f.sent.push(text); return ok({ code: '0' }); }
    if (args[1] === 'query-history-message') { if (f.readFail) return f.readFail; const i = args.indexOf('--message-id'), after = i > 0 ? Number(args[i + 1]) : 0; return ok({ code: '0', chatInfo: f.group.filter(m => Number(m.msgId) > after) }); }
    return ok({ code: '0' });
  } });
  a.cli = () => 'x'; a.write('settings.json', { email: 'x@example.invalid', phone: { enabled: true, groupId: '123', since: 0, pushWatched: true } });
  a.ask = text => { f.asked.push(text); return { id: 'q' + f.asked.length }; };
  a.phone = new PhoneChannel(a, { noTimer: true });
  t.after(() => { a.welinkGate.flush(); a.closed = true; fs.rmSync(root, { recursive: true, force: true }); });
  f.say = (text, ago = 0) => f.group.push({ msgId: String(1000 + f.group.length), sender: 'x00100001', content: text, contentType: 'TEXT_MSG', serverSendTime: f.clock - ago });
  f.run = async min => { const end = f.clock + min * MIN; while (f.clock < end) { await a.phone.poll(); await settle(); f.clock += POLL_MS; } };
  return f;
}

for (const [name, fail] of [['限流', BUSY], ['断网', OFFLINE]]) test(`${name}几分钟：期间发的问题恢复后照常答，过期的命令不执行并说一声`, async t => {
  const f = setup(t); await f.run(1); f.readFail = fail; await f.run(1); f.say('限流时问的'); f.say('/ok'); await f.run(6); assert.deepEqual(f.asked, []);
  f.readFail = null; await f.run(4); assert.deepEqual(f.asked, ['限流时问的']); assert.equal(f.sent.filter(x => /WeLink 限流或没连上期间你发的 1 条命令没有执行/.test(x)).length, 1);
  f.asked.length = 0; await f.run(2); assert.deepEqual(f.asked, [], '不重复补答'); assert.equal(f.a.phone.state().lostFrom, 0);
});

test('只断了一下就恢复：2 分钟内的命令照常执行，不因为这次出错被拦', async t => {
  const f = setup(t); await f.run(1); f.readFail = OFFLINE; await f.a.phone.poll(); await settle(); f.readFail = null; f.clock += 50000; f.say('/help'); f.clock += 15000;
  await f.run(0.2); assert.ok(f.sent.some(x => x.includes('/session'))); assert.ok(!f.sent.some(x => /没有执行/.test(x)));
});

test('没出过错却收晚了（例如 Hub 刚打开）：仍不代为处理，但说清有几条', async t => {
  const f = setup(t); await f.run(1); f.say('很久以前的', 10 * MIN); f.say('也很久', 9 * MIN); await f.run(0.3); assert.deepEqual(f.asked, []); assert.equal(f.sent.filter(x => /有 2 条消息我收到时已经过了 2 分钟/.test(x)).length, 1);
  await f.run(1); assert.equal(f.sent.length, 1, '只说一次');
});

test('会话做完的通知碰上限流：恢复后补发一次，不丢也不重复', async t => {
  const f = setup(t); await f.run(1); f.a.tools = { rows: () => [{ id: 's1', title: '回归测试', state: 'idle', open: true }], lastFinal: () => ({ id: 'f1', text: '全部通过' }), screen: async () => [] };
  f.a.phone.watch('s1', { baseline: 'f0' }); f.sendFail = BUSY; await f.a.phone.watchTick(); await settle(); assert.equal(f.sent.length, 0); assert.deepEqual(f.a.phone.state().watches, {});
  f.sendFail = null; await f.run(4); assert.equal(f.sent.filter(x => /回归测试.*答完了[\s\S]*全部通过/.test(x)).length, 1);
});

test('说不准有没有发到的：不重发原文，恢复后提醒一句；后面没发的几段照补', async t => {
  const f = setup(t); await f.run(1); let first = true; f.sendFail = () => { if (!first) return null; first = false; return ODD; };
  await f.a.phone.send('甲'.repeat(1400) + '\n' + '乙'.repeat(1400), 'done'); assert.equal(f.sent.length, 0); await f.run(2);
  assert.equal(f.tried.filter(x => x.includes('甲'.repeat(100))).length, 1, '原文只试过一次'); assert.equal(f.sent.filter(x => /没确认发到你手机，开头是「甲/.test(x)).length, 1); assert.equal(f.sent.filter(x => x.includes('乙'.repeat(100))).length, 1);
});

test('一直发不出去：最多补 5 次就停，不无限重试', async t => {
  const f = setup(t); await f.run(1); f.sendFail = OFFLINE; await f.a.phone.send('通知', 'done'); await f.run(20); const n = f.tried.length; assert.ok(n >= 5 && n <= 6, `试了 ${n} 次`); await f.run(5); assert.equal(f.tried.length, n); assert.deepEqual(f.a.phone.state().lostOut, []);
});

test('本人退出登录期间发的：重新登录后不补答；登录过期期间的 /ok 不执行', async t => {
  const f = setup(t); await f.run(1); await f.a.logoutUnlocked(); await f.run(2); f.say('退出后问的'); await f.run(4); assert.equal(f.a.phone.state().lostFrom, 0);
  f.a.auth.manualSucceeded({ ok: true, uid: 'x00100001' }); await f.run(3); assert.deepEqual(f.asked, []);
  const g = setup(t); await g.run(1); g.a.phone.me = async () => { throw Object.assign(new Error('WeLink 没登录或登录过期'), { loginGap: true }); }; await g.run(1); g.say('/ok'); g.clock += 20000; delete g.a.phone.me; g.a.phone.backoffUntil = 0;
  const cmds = []; g.a.phone.command = x => { cmds.push(x); return true; }; await g.run(0.3); assert.deepEqual(cmds, []); assert.ok(g.sent.some(x => /WeLink 登录失效期间你发的 1 条命令没有执行/.test(x)));
});

test('查询正常、发送一直缺签名：补发同样最多 5 次', async t => {
  const f = setup(t); await f.run(1); f.sendFail = { code: 1, stdout: '', stderr: 'Error: Response missing required fields (sign/nonce/timestamp).' }; await f.a.phone.send('通知', 'done'); await f.run(40); assert.ok(f.tried.length <= 6, `试了 ${f.tried.length} 次`); assert.deepEqual(f.a.phone.state().lostOut, []);
});
