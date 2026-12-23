'use strict';
// 2026-12-20 绿区真机：welink-cli 1.0.20 的 auth status 一直显示 User Token valid，可每一条真实查询都报
// 「Token refresh completed but verification failed: Response missing required fields (sign/nonce/timestamp).. Please run: welink-cli auth login」
// （取不到本机 WeLink 桌面端的签名，最常见是同一账号正登录在另一台电脑上）。
// 旧代码：查询失败 → 核对 auth status → 仍判「已连接」→ 重放仍失败 → 什么都不说。长期档案每 30 分钟静默失败，停了 22 天界面仍显示已连接。
// 全部用替身，不碰本机真实的 welink-cli 和 WeLink 桌面端。
const test = require('node:test');
const assert = require('node:assert/strict');
const { AuthKeeper } = require('../core/company-assistant/auth-keeper');
const { CompanyAssistant } = require('../core/company-assistant/service');
const { connectionState } = require('../renderer/company-assistant-connection');

const SIGN_FAIL = 'Error: Token refresh completed but verification failed: Response missing required fields (sign/nonce/timestamp).. Please run: welink-cli auth login';
const UID = 'x00100001';

function setup(store = {}) {
  const calls = { im: 0, login: 0 };
  const env = { imOk: false };
  const a = {
    read: (_n, d) => store.auth || d, write: (_n, v) => { store.auth = JSON.parse(JSON.stringify(v)); }, changed() {}, now: () => 1_000_000,
    publish: () => true, loginFlow: null, refresh: async () => ({}), accountMismatch: () => null,
    rawWelink: async args => {
      if (args[0] === 'auth' && args[1] === 'login') { calls.login++; return { code: 1, stdout: '', stderr: SIGN_FAIL }; }
      if (args[0] === 'auth') return { code: 0, stdout: `UID: ${UID}\nUser Token: valid (expires in 20h)`, stderr: '' };
      calls.im++;
      return env.imOk ? { code: 0, stdout: '{"data":[]}', stderr: '' } : { code: 1, stdout: '', stderr: SIGN_FAIL };
    },
  };
  const k = new AuthKeeper(a);
  // 只借用 CompanyAssistant 的查询包装（真实失败后核对登录、读查询重放一次），不起整个助理服务。
  const svc = { auth: k, rawWelink: (args, opts) => a.rawWelink(args, opts) };
  const query = (args, opts = {}) => CompanyAssistant.prototype.welinkUnlocked.call(svc, args, opts);
  return { k, a, calls, env, query, store };
}

test('令牌有效但真实查询取不到桌面端签名：不再显示「已连接」，给出白话原因并让档案停手', async () => {
  const { k, query } = setup();
  assert.equal((await k.check({ force: true })).state, 'online');
  const r = await query(['im', 'query-recent-conversation', '--count', '100']);
  assert.equal(r.code, 1);
  const st = k.status();
  assert.notEqual(st.state, 'online', '查询全失败时不能再算已连接（旧代码在这里失败）');
  assert.ok(st.queryBlocked);
  const card = connectionState({ cliFound: true, auth: st });
  assert.equal(card.kind, 'login');
  assert.equal(card.title, 'WeLink 在别的电脑登录了，要用就在这里重新登录');
  assert.match(card.detail, /另一台电脑[\s\S]*WeLink 桌面端/);
  assert.equal(card.action, 'login'); assert.equal(card.label, '重新登录');
  assert.equal(card.alt, 'refresh');
  k.close();
});

test('桌面端没恢复：定时复核用一次轻查询验证，仍失败就保持提示，不发起扫码', async () => {
  const { k, query, calls } = setup();
  await k.check({ force: true });
  await query(['im', 'query-recent-conversation', '--count', '100']);
  const before = calls.im;
  const st = await k.check({ force: true });
  assert.equal(calls.im, before + 1, '复核只多发一条轻查询');
  assert.notEqual(st.state, 'online');
  assert.ok(st.queryBlocked);
  assert.equal(calls.login, 0, '令牌本身有效，不自动跑 auth login');
  k.close();
});

test('桌面端恢复后：复核轻查询成功即恢复已连接并清掉标记', async () => {
  const { k, query, env } = setup();
  await k.check({ force: true });
  await query(['im', 'query-recent-conversation', '--count', '100']);
  env.imOk = true;
  const st = await k.check({ force: true });
  assert.equal(st.state, 'online');
  assert.ok(!st.queryBlocked);
  assert.equal(connectionState({ cliFound: true, auth: st }).kind, 'online');
  k.close();
});

test('重启 Hub 后标记仍在：先用轻查询验证，不凭 auth status 直接判已连接', async () => {
  const s = setup();
  await s.k.check({ force: true });
  await s.query(['im', 'query-recent-conversation', '--count', '100']);
  s.k.close();
  const again = setup(s.store);
  const st = await again.k.check({ force: true });
  assert.notEqual(st.state, 'online');
  assert.equal(again.calls.im, 1);
  again.k.close();
});

test('发消息失败不重放也不改登录状态；与签名无关的失败照旧', async () => {
  const { k, query } = setup();
  await k.check({ force: true });
  await query(['im', 'send-message'], { sendUser: 'x' });
  assert.equal(k.status().state, 'online');
  assert.ok(!k.status().queryBlocked);
  k.close();
});

// ---- 第 1 轮审查（Codex）补测 ----
function blockedSetup(over = {}) {
  const s = setup();
  const raw = s.a.rawWelink;
  s.a.rawWelink = async (args, opts) => (over[args.slice(0, 2).join(' ')] ? over[args.slice(0, 2).join(' ')](args, opts, s) : raw(args, opts));
  return s;
}
test('审查#1：阻断后本人退出会清标记，再手动登录即恢复已连接（不会卡在退出或待处理）', async () => {
  const { k, query, env } = setup();
  await k.check({ force: true });
  await query(['im', 'query-recent-conversation', '--count', '100']);
  k.signedOut();
  assert.equal(k.status().state, 'signed-out');
  assert.ok(!k.status().queryBlocked);
  env.imOk = true;
  k.manualSucceeded({ ok: true, uid: UID });
  assert.equal(k.status().state, 'online');
  assert.equal(connectionState({ cliFound: true, auth: k.status() }).kind, 'online');
  k.close();
});
test('审查#2：真实登录状态（退出、需要扫码、令牌过期）的卡片优先于阻断提示', async () => {
  const { k, query } = setup();
  await k.check({ force: true });
  await query(['im', 'query-recent-conversation', '--count', '100']);
  const base = k.status();
  assert.equal(connectionState({ cliFound: true, auth: { ...base, state: 'signed-out' } }).title, '已退出 WeLink 登录');
  assert.match(connectionState({ cliFound: true, auth: { ...base, state: 'needs-scan' } }).title, /扫码登录/);
  assert.equal(connectionState({ cliFound: true, auth: { ...base, state: 'unknown', login: { ok: false, reason: 'expired' } } }).action, 'login');
  k.close();
});
test('审查#3：阻断期间令牌临近过期：账号多半在别的电脑登着，不自动登录去抢（12-22 负责人定），状态也不写回已连接', async () => {
  let status = 'valid (expires in 20h)';
  const s = blockedSetup({ 'auth status': async () => ({ code: 0, stdout: `UID: ${UID}\nUser Token: ${status}`, stderr: '' }) });
  await s.k.check({ force: true });
  await s.query(['im', 'query-recent-conversation', '--count', '100']);
  status = 'valid (expires in 4m0s)';
  const st = await s.k.check({ force: true });
  assert.equal(s.calls.login || 0, 0, '不自动抢登录');
  assert.notEqual(st.state, 'online');
  assert.ok(st.queryBlocked);
  s.k.close();
});
test('审查#4：可自动续期且本轮已跑过轻查询时复用结果，不再多发一条', async () => {
  let status = 'valid (expires in 20h)';
  const s = blockedSetup({ 'auth status': async () => ({ code: 0, stdout: `UID: ${UID}\nUser Token: ${status}`, stderr: '' }) });
  await s.k.check({ force: true });
  await s.query(['im', 'query-recent-conversation', '--count', '100']);
  s.env.imOk = true;
  status = 'EXPIRED\nHint: Token will auto-refresh on next command.';
  const before = s.calls.im;
  s.a.rawWelink = (orig => async (args, opts) => { const r = await orig(args, opts); if (args[0] === 'im') status = 'valid (expires in 20h)'; return r; })(s.a.rawWelink);
  const st = await s.k.check({ force: true });
  assert.equal(s.calls.im, before + 1);
  assert.equal(st.state, 'online');
  s.k.close();
});
test('审查#5：阻断期间宽限逻辑（状态输出认不出）不能把状态写回已连接', async () => {
  let text = `UID: ${UID}\nUser Token: valid (expires in 20h)`;
  const s = blockedSetup({ 'auth status': async () => ({ code: 0, stdout: text, stderr: '' }) });
  await s.k.check({ force: true });
  await s.query(['im', 'query-recent-conversation', '--count', '100']);
  text = 'something unrecognised';
  const st = await s.k.check({ force: true });
  assert.notEqual(st.state, 'online');
  s.k.close();
});
test('审查#6：发消息、群发、初始化命令各只调用一次，不重放', async () => {
  for (const opts of [{ sendUser: 'x' }, { sendGroup: 'g' }, { allowSetup: true }]) {
    const { k, query, calls } = setup();
    await k.check({ force: true });
    const before = calls.im;
    await query(['im', 'send-message'], opts);
    assert.equal(calls.im, before + 1);
    k.close();
  }
});

// ---- 第 1 轮审查（Antigravity）补测 ----
test('审查G#2：查询成功但正文里有人贴了这段报错原文，不判阻断；轻查询成功即恢复', async () => {
  const s = setup();
  const raw = s.a.rawWelink;
  s.a.rawWelink = async (args, opts) => args[0] === 'im' ? { code: 0, stdout: JSON.stringify({ data: [{ content: SIGN_FAIL }] }), stderr: '' } : raw(args, opts);
  await s.k.check({ force: true });
  const before = s.calls.im;
  const r = await s.query(['im', 'query-recent-conversation', '--count', '100']);
  assert.equal(r.code, 0, '原样返回首查的成功结果');
  assert.match(r.stdout, /sign\/nonce/);
  assert.equal(s.k.status().state, 'online');
  assert.ok(!s.k.status().queryBlocked);
  s.k.close();
});
test('复核#6：首查成功、重放时恰好遇到签名故障，也不丢弃成功结果、不标记阻断', async () => {
  const s = setup();
  const raw = s.a.rawWelink;
  let n = 0;
  s.a.rawWelink = async (args, opts) => args[0] === 'im' ? (++n === 1 ? { code: 0, stdout: JSON.stringify({ data: [{ content: SIGN_FAIL }] }), stderr: '' } : { code: 1, stdout: '', stderr: SIGN_FAIL }) : raw(args, opts);
  await s.k.check({ force: true });
  const r = await s.query(['im', 'query-recent-conversation', '--count', '100']);
  assert.equal(r.code, 0);
  assert.equal(n, 1, '首查成功不重放');
  assert.ok(!s.k.status().queryBlocked);
  s.k.close();
});
test('审查G#3：已阻断时失败的查询不再重放；重复标记不重复写盘；存下的原因不含原始输出行', async () => {
  const { k, query, calls, a } = setup();
  await k.check({ force: true });
  await query(['im', 'query-recent-conversation', '--count', '100']);
  assert.equal(k.status().queryBlockedCause.line, undefined);
  let writes = 0; const w = a.write; a.write = (...x) => { writes++; return w(...x); };
  const before = calls.im;
  await query(['im', 'query-recent-conversation', '--count', '100']);
  assert.equal(calls.im - before, 2, '原查询 1 次 + 核对里的轻查询 1 次，不再重放');
  assert.ok(writes <= 1);
  k.close();
});

test('黄区真机：失败输出只有一行 sign/nonce/timestamp（不带 auth login）也判阻断', async () => {
  const BARE = 'Error: Response missing required fields (sign/nonce/timestamp).';
  const { k, a, calls, query } = setup();
  const raw = a.rawWelink;
  a.rawWelink = async (args, opts) => (args[0] === 'im' ? (calls.im++, { code: 1, stdout: '', stderr: BARE }) : raw(args, opts));
  assert.equal((await k.check({ force: true })).state, 'online');
  const r = await query(['im', 'query-recent-conversation', '--count', '1']);
  assert.equal(r.code, 1);
  assert.equal(calls.im, 2, '核对登录后重放一次');
  const st = k.status();
  assert.notEqual(st.state, 'online', '旧代码在这里失败：bare 报错认不出，界面仍显示已连接');
  assert.ok(st.queryBlocked);
  assert.match(connectionState({ cliFound: true, auth: st }).detail, /另一台电脑/);
  // 成功的查询正文里出现这段文字：不判
  const s2 = setup();
  const raw2 = s2.a.rawWelink;
  s2.a.rawWelink = async (args, opts) => (args[0] === 'im' ? { code: 0, stdout: JSON.stringify({ data: [{ text: BARE }] }), stderr: '' } : raw2(args, opts));
  await s2.k.check({ force: true });
  await s2.query(['im', 'query-recent-conversation']);
  assert.equal(s2.k.status().state, 'online');
  k.close(); s2.k.close();
});

test('复核 r4：签名失败时撤回、拉人入群、写类子命令都只调用一次，不重放', async () => {
  const BARE = 'Error: Response missing required fields (sign/nonce/timestamp).';
  for (const [args, opts] of [
    [['im', 'recall-message', '--msg-id', '1'], { recall: true }],
    [['im', 'add-group-member', '--group-id', 'g', '--user-account', 'u'], { addMember: { groups: ['g'], account: 'u' } }],
    [['im', 'recall-message', '--msg-id', '1'], {}],
    [['im', 'add-group-member', '--group-id', 'g'], {}],
  ]) {
    const { k, a, query } = setup();
    let n = 0; const raw = a.rawWelink;
    a.rawWelink = async (x, o) => (x[0] === 'im' ? (n++, { code: 1, stdout: '', stderr: BARE }) : raw(x, o));
    await k.check({ force: true });
    await query(args, opts);
    assert.equal(n, 1, args[1] + ' 不能重放');
    k.close();
  }
});
