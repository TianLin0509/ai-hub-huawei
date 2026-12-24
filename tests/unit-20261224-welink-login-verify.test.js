'use strict';
// 内源 #3089（v5.6.397）：Hub 先前标了「登录失效」，本人扫码成功，但随后那条真实查询没过，面板只写
// 「登录命令已结束，但没查到已登录：<命令最后一行>」，看不出原因。welink-cli 全程是替身，家目录不碰。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { CompanyAssistant } = require('../core/company-assistant/service');
const { connectionState } = require('../renderer/company-assistant-connection');
const { loginFlowView } = require('../main/ipc/welink-blackboard-handlers');

const SIGN = 'Error: Response missing required fields (sign/nonce/timestamp).';
const r = (stdout, code = 0, stderr = '') => ({ code, stdout, stderr });
const OK = () => r('{"code":"0","conversation_info":[]}');
const TIMEOUT = () => { throw Object.assign(new Error('welink-cli 超过 30 秒没返回'), { code: 'WELINK_TIMEOUT' }); };
const VALID = r('UID: x00100001\nUser Token: VALID (expires in 20h)'), EXPIRED = r('User Token: EXPIRED');
const SCANNED = r('Obtaining QR code...\nWaiting for scan... (elapsed 3 seconds)\nScan successful\nraw-last-line uid=x00100001 token=abcdef123456');
const settle = async () => { for (let i = 0; i < 40; i += 1) await new Promise(x => setImmediate(x)); };
const until = async fn => { for (let i = 0; i < 300 && !fn(); i += 1) await new Promise(x => setTimeout(x, 10)); };

function setup(t, { blocked = true, query = OK, login = SCANNED, status = VALID, steps = [60000, 60000, 60000], accounts = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'welink-verify-')), s = { query, status, im: 0, logins: 0 }, warned = [];
  let clock = Date.parse('2026-12-24T09:00:00+08:00');
  const warn = console.warn; console.warn = (...a) => warned.push(a.join(' '));
  const a = new CompanyAssistant({ dataDir: root, now: () => clock, sleep: async ms => { clock += ms; }, noTools: true, noTimer: true, bus: { latest: () => [], publish: () => true }, welinkAccounts: uid => accounts?.(uid) || null, spawnRetryMs: 0, loginVerifyRetryMs: steps,
    welinkRun: async (args, o) => {
      if (args[0] === 'auth' && args[1] === 'login') { s.logins += 1; if (login instanceof Error) throw login; o?.onData?.(login.stdout + login.stderr); return login; }
      if (args[0] === 'auth') return s.status;
      if (args[0] === 'im') { s.im += 1; return s.query(); }
      return r(args[0] === '--version' ? '1.0.20' : '{"code":0}');
    } });
  a.cli = () => 'x'; a.refresh = async () => ({}); a.generateBrief = async () => {};
  a.auth.current = { ...a.auth.current, state: 'online', login: { ok: true, uid: 'x00100001' } };
  if (blocked) a.auth.queryBlocked(SIGN);
  t.after(() => { console.warn = warn; clearTimeout(a.verifyTimer); a.closed = true; a.welinkGate.flush(); a.auth.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { a, s, warned, root, scan: async () => { await a.startLogin(); await a.loginDone; await settle(); return a.loginFlow; } };
}
const shown = f => [f.error, f.cause?.title, f.cause?.next].join('\n');

for (const [name, query] of [['超时', TIMEOUT], ['断网', () => r('', 1, 'HTTP request failed: Connection timeout')], ['业务报错', () => r('{"code":"IM.0403","message":"x"}')], ['返回不是 JSON', () => r('no conversation')]]) {
  test(`扫码成功、真实查询${name}：不算登录失败，也不说已连接`, async t => {
    const h = setup(t, { query }), f = await h.scan();
    assert.equal(f.state, 'verifying'); assert.equal(f.error, ''); assert.notEqual(h.a.auth.status().state, 'online');
    const c = connectionState({ cliFound: true, auth: h.a.auth.status(), loginFlow: f });
    assert.equal(c.title, '已扫码，暂时没核对上'); assert.equal(c.action, 'refresh');
    assert.equal(loginFlowView(f).stage, 'verifying');
  });
}

test('扫码成功、真实查询缺签名：说清多半在另一台电脑登着和下一步，不贴命令原文', async t => {
  const h = setup(t, { query: () => r('', 1, SIGN) }), f = await h.scan();
  assert.equal(f.state, 'failed'); assert.match(shown(f), /没拿到登录签名/); assert.match(shown(f), /另一台电脑/); assert.doesNotMatch(shown(f), /raw-last-line|sign\/nonce/);
  assert.equal(h.s.im, 1, '明确没登上就不自动再查');
});

test('扫码成功、令牌被拒：说服务器没认可', async t => {
  const f = await setup(t, { query: () => r('', 1, 'refresh token invalid') }).scan();
  assert.equal(f.state, 'failed'); assert.match(shown(f), /服务器没认可这次登录/);
});

test('没查通时自动再查：中途查通就自动变成已连接，不重新扫码', async t => {
  const h = setup(t, { query: TIMEOUT, steps: [40, 40, 40] }); await h.scan();
  h.s.query = OK; await until(() => h.a.loginFlow.state === 'ok');
  assert.equal(h.a.loginFlow.state, 'ok'); assert.equal(h.a.auth.status().state, 'online'); assert.equal(h.s.logins, 1); assert.equal(h.s.im, 2);
});

test('自动再查最多 3 次，到顶就停，界面不再写下次时间', async t => {
  const h = setup(t, { query: TIMEOUT, steps: [15, 15, 15] }); await h.scan();
  await until(() => h.a.loginFlow.verify?.nextAt === 0); await new Promise(x => setTimeout(x, 120));
  assert.equal(h.s.im, 4, '扫码后 1 次 + 自动 3 次'); assert.equal(h.a.loginFlow.state, 'verifying');
  assert.match(connectionState({ cliFound: true, auth: h.a.auth.status(), loginFlow: h.a.loginFlow }).detail, /自动再查了 3 次/);
  assert.deepEqual([...require('../core/company-assistant/welink-login-verify').VERIFY_RETRY_MS], [60000, 120000, 300000]);
});

test('自动再查发现明确没登上：改成说原因；重新扫码后旧的再查不再改面板', async t => {
  const h = setup(t, { query: TIMEOUT, steps: [20, 20, 20] }); await h.scan();
  h.s.query = () => r('', 1, SIGN); await until(() => h.a.loginFlow.state === 'failed'); assert.match(h.a.loginFlow.error, /没拿到登录签名/);
  const k = setup(t, { query: TIMEOUT, steps: [40, 40, 40] }); await k.scan();
  k.a.loginSeq += 1; k.a.loginFlow = { state: 'waiting' }; const n = k.s.im; await new Promise(x => setTimeout(x, 120));
  assert.equal(k.a.loginFlow.state, 'waiting'); assert.equal(k.s.im, n);
});

test('登录失效放慢期间，自动再查不绕过：不起真实查询', async t => {
  const h = setup(t, { query: TIMEOUT, steps: [20, 20, 20] }); await h.scan(); const n = h.s.im;
  const now = h.a.now(), lost = { count: 3, at: now, since: now, step: 1, until: now + 3600000 };
  h.a.welinkGate.lostState = () => lost;
  await until(() => h.a.loginFlow.verify?.nextAt === 0);
  assert.equal(h.s.im, n); assert.equal(h.a.loginFlow.state, 'verifying');
});

test('别处先查通（登录守护、别的查询）：等核对和核对失败的面板都自动变成已连接', async t => {
  for (const query of [TIMEOUT, () => r('', 1, SIGN)]) {
    const h = setup(t, { query }); await h.scan(); h.a.auth.queryRecovered();
    assert.equal(h.a.loginFlow.state, 'ok');
  }
});

test('原来说不清的三处：退出 0 仍过期、认不出的英文报错、命令起不来', async t => {
  const cases = [[{ status: EXPIRED }, /登录没有生效/], [{ status: EXPIRED, login: r('', 1, 'Error: unexpected internal error') }, /原因没认出来/],
    [{ status: EXPIRED, login: Object.assign(new Error('spawn C:\\Users\\example-user\\welink-cli.exe EPERM'), { code: 'EPERM', syscall: 'spawn' }) }, /welink-cli）打不开/]];
  for (const [o, re] of cases) {
    const h = setup(t, { blocked: false, ...o }), f = await h.scan();
    assert.equal(f.state, 'failed'); assert.match(shown(f), re); assert.ok(f.cause.next); assert.doesNotMatch(shown(f), /raw-last-line|unexpected internal|EPERM|没查到已登录/);
    assert.equal(loginFlowView(f).cause.line, undefined, '黑板页也拿不到原文');
  }
});

test('认得出的原因照旧，原文不上面板', async t => {
  const f = await setup(t, { blocked: false, status: EXPIRED, login: r('', 1, 'Error: Cannot connect to WeLink PC.') }).scan();
  assert.equal(f.cause.id, 'pc'); assert.match(shown(f), /桌面端没开/);
});

test('原文进日志、一键反馈能带上，不含令牌、账号、用户目录', async t => {
  const h = setup(t, { blocked: false, status: EXPIRED, login: r('', 1, 'Error: weird failure uid=x00100001 mail a.b@corp.example token=abcdef123456 C:\\Users\\example-user\\a ab9990001') });
  const f = await h.scan(), line = h.warned.find(x => x.includes('[welink-login] failed'));
  assert.match(line, /unrecognized code=1 .*weird failure/);
  for (const text of [line, f.cause.line]) assert.doesNotMatch(text, /x00100001|9990001|example-user|abcdef123456|corp\.example/);
  const logs = path.join(h.root, 'logs'); fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, 'main.log'), `[${new Date().toISOString()}] [WARN] ${line}\n`);
  const errors = require('../core/hub-feedback-slim').keyErrors({ logsDir: logs, dataDir: h.root });
  assert.match(JSON.stringify(errors), /weird failure/);
});

// —— 以下 5 组来自首轮审查 ——
test('先前没标失效、或退出后重新扫码：扫完也要真查一次，没过不说已连接', async t => {
  for (const signedOut of [false, true]) {
    const h = setup(t, { blocked: false, query: TIMEOUT, steps: [40, 40, 40] }); if (signedOut) h.a.auth.signedOut();
    const f = await h.scan(); assert.equal(h.s.im, 1); assert.equal(f.state, 'verifying'); assert.equal(h.a.auth.status().state, 'unknown');
    assert.equal(connectionState({ cliFound: true, auth: h.a.auth.status(), loginFlow: f }).title, '已扫码，暂时没核对上');
    h.s.query = OK; await until(() => h.a.loginFlow.state === 'ok'); assert.equal(h.a.auth.status().state, 'online');
  }
  const k = setup(t, { blocked: false }); await k.scan(); assert.equal(k.a.loginFlow.state, 'ok'); assert.equal(k.s.im, 1, '正常登录只多一条轻查询');
});

test('等核对时登录守护核对、本人点检查：仍没查通就不收起面板，查通了才变成已连接', async t => {
  const h = setup(t, { blocked: false, query: TIMEOUT }); await h.scan();
  await h.a.auth.check({ force: true, refresh: false }); assert.equal(h.a.loginFlow.state, 'verifying'); assert.equal(h.a.auth.status().state, 'unknown');
  await h.a.refreshWelinkBlackboard(); assert.equal(h.a.loginFlow.state, 'verifying');
  h.s.query = OK; await h.a.auth.check({ force: true, refresh: false }); assert.equal(h.a.auth.status().state, 'online'); assert.equal(h.a.loginFlow.state, 'ok');
});

test('还在等扫码时点检查：旧令牌有效但真实查询没过，不收起二维码', async t => {
  const h = setup(t, { blocked: false, query: TIMEOUT }); h.a.loginSeq = 1; h.a.loginFlow = { state: 'waiting', startedAt: h.a.now() };
  await h.a.refreshWelinkBlackboard(); assert.equal(h.a.loginFlow.state, 'waiting');
  h.s.query = OK; await h.a.refreshWelinkBlackboard(); assert.equal(h.a.loginFlow.state, 'ok'); assert.equal(h.a.auth.status().state, 'online');
});

test('命令行窗口里登录后点检测：没查通进入待核对，缺签名说原因', async t => {
  for (const [query, state] of [[TIMEOUT, 'verifying'], [() => r('', 1, SIGN), 'failed'], [OK, 'ok']]) {
    const h = setup(t, { blocked: false, query }); h.a.loginSeq = 1; h.a.loginFlow = { state: 'external', startedAt: h.a.now(), text: '' };
    await h.a.refreshWelinkBlackboard(); assert.equal(h.a.loginFlow.state, state);
  }
});

test('缺签名的几种写法算没登上；连接超时算没查通', () => {
  const { queryCause } = require('../core/company-assistant/welink-login-verify'), id = s => queryCause(r('', 1, s))?.id || 'pending';
  for (const s of [SIGN, 'invalid sign data (sign/nonce/timestamp empty)']) assert.equal(id(s), 'verify-sign', s);
  for (const s of ['WebSocket Connect Timeout', 'WeLink PC verification timeout', 'Sign WebSocket Failed', 'HTTP request failed: status=503']) assert.equal(id(s), 'pending', s);
  assert.equal(id('Error: Cannot connect to WeLink PC.'), 'pc');
});

test('脱敏：组合字段名、中文冒号、命令行参数、带空格的值都抹掉', () => {
  const { safeLine } = require('../core/company-assistant/welink-login-verify');
  const out = safeLine('err userAccount=demoUser token：fakeValue --access-token cliSecret {"employeeId": "demo two","x":1} Authorization: Bearer hdr.val C:\\Users\\demo zhao\\a');
  for (const x of ['demoUser', 'fakeValue', 'cliSecret', 'demo two', 'hdr.val', 'demo zhao']) assert.ok(!out.includes(x), x + ' | ' + out);
});

test('扫码的账号和电脑 WeLink 不是同一个：不算成功，留换号说明和清除重扫', async t => {
  const h = setup(t, { blocked: false, accounts: uid => ({ client: 'y00200002', cli: uid, mismatch: { text: '命令行登着旧账号', next: '先清掉再扫码', client: 'y00200002', cli: uid } }) });
  const f = await h.scan(); assert.equal(h.a.auth.status().state, 'account-mismatch');
  assert.equal(f.state, 'failed'); assert.equal(f.cause.action, 'relogin-clean'); assert.equal(f.error, h.a.auth.status().renewCause.title);
});

// —— 以下来自第二家审查 ——
test('自动再查停了之后点检查：查明没登上就说原因，不一直停在待核对', async t => {
  const h = setup(t, { query: TIMEOUT, steps: [10] }); await h.scan(); await until(() => h.a.loginFlow.verify?.nextAt === 0);
  h.s.query = () => r('', 1, 'refresh token invalid'); await h.a.auth.check({ force: true, refresh: false });
  assert.equal(h.a.loginFlow.state, 'failed'); assert.equal(h.a.loginFlow.cause.id, 'verify-rejected');
  h.s.query = OK; await h.a.auth.check({ force: true, refresh: false }); assert.equal(h.a.loginFlow.state, 'ok');
});

test('待核对时别处退出了登录或换了账号：收起面板，不再自动查，也不把「已退出」改回来', async t => {
  let mismatch = null; const h = setup(t, { query: TIMEOUT, steps: [40, 40], accounts: () => ({ mismatch }) }); await h.scan(); const n = h.s.im;
  h.a.blackboard ? h.a.blackboard.setAuth({ state: 'signed_out' }) : h.a.auth.signedOut();
  if (!h.a.blackboard) h.a.auth.dropVerifying();
  await new Promise(x => setTimeout(x, 150)); assert.equal(h.a.loginFlow, null); assert.equal(h.s.im, n); assert.equal(h.a.auth.status().state, 'signed-out');
  const k = setup(t, { query: TIMEOUT, accounts: () => ({ mismatch }) }); await k.scan(); mismatch = { text: '旧账号', next: '清掉再扫', client: 'b', cli: 'a' };
  await k.a.auth.check({ force: true, refresh: false }); assert.equal(k.a.auth.status().state, 'account-mismatch'); assert.equal(k.a.loginFlow, null);
});

test('命令行登录后守护核对：标了失效且真查没过，不提前收起面板', async t => {
  const h = setup(t, { query: TIMEOUT }); h.a.loginFlow = { state: 'external', text: '' };
  await h.a.auth.check({ force: true, refresh: false }); assert.equal(h.a.loginFlow.state, 'external');
  h.s.query = OK; await h.a.auth.check({ force: true, refresh: false }); assert.equal(h.a.loginFlow.state, 'ok');
});

test('状态点写「待核对」；登录信息损坏给清除重扫；Cookie、裸 JWT、双反斜杠路径也脱敏', () => {
  const { welinkStatusView } = require('../core/company-assistant/auth-keeper'), { queryCause, safeLine } = require('../core/company-assistant/welink-login-verify');
  assert.equal(welinkStatusView({ auth: { state: 'unknown' }, loginFlow: { state: 'verifying' } }).label, '待核对');
  assert.equal(queryCause(r('', 1, 'Failed to parse credentials JSON')).action, 'relogin-clean');
  const out = safeLine('path C:\\\\Users\\\\zhang\\\\x jwt eyJhbGci.eyJzdWIi.sigpart Cookie: a=one; sid=two');
  for (const x of ['zhang', 'eyJ', 'sigpart', 'one', 'two']) assert.ok(!out.includes(x), x + ' | ' + out);
});

// —— 以下来自修复核对 ——
test('待核对时点检查（两个入口）：登录已过期或登录信息损坏，都写出原因', async t => {
  const BAD = r('', 1, 'Error: Credential decryption failed');
  for (const go of [a => a.refreshWelinkBlackboard(), a => a.auth.check({ force: true, refresh: false })]) for (const [status, id] of [[EXPIRED, 'not-effective'], [BAD, 'credentials']]) {
    const h = setup(t, { query: TIMEOUT }); await h.scan(); h.s.status = status;
    await go(h.a); assert.equal(h.a.loginFlow.state, 'failed'); assert.equal(h.a.loginFlow.cause.id, id);
  }
  const k = setup(t, { status: BAD }); await k.scan(); assert.equal(k.a.loginFlow.cause.id, 'credentials'); assert.equal(k.a.loginFlow.cause.action, 'relogin-clean');
});

test('脱敏：字段名里带空格的也抹掉', () => {
  const { safeLine } = require('../core/company-assistant/welink-login-verify');
  const out = safeLine('User ID: demoUser, Employee ID: staffAbc, user name=demoTwo login account: demoThree');
  for (const x of ['demoUser', 'staffAbc', 'demoTwo', 'demoThree']) assert.ok(!out.includes(x), x + ' | ' + out);
});

test('命令行窗口登录后点首页「检查」：先真查一次，没过不说已连接，按待核对或原因处理', async t => {
  for (const [query, state, auth] of [[TIMEOUT, 'verifying', 'unknown'], [() => r('', 1, SIGN), 'failed', 'unknown'], [OK, 'ok', 'online']]) {
    const h = setup(t, { blocked: false, query }); h.a.loginSeq = 1; h.a.loginFlow = { state: 'external', startedAt: h.a.now(), text: '' };
    await h.a.auth.check({ force: true, refresh: false });
    assert.deepEqual([h.s.im, h.a.loginFlow.state, h.a.auth.status().state], [1, state, auth]);
  }
});

test('还在等扫码时点检查：那条真实查询也隔 3 秒、限流冷却中不发、撞到限流照记', async t => {
  const waiting = h => { h.a.loginSeq = 1; h.a.loginFlow = { state: 'waiting', startedAt: h.a.now() }; };
  const LIMITED = () => r('{"code":"429"}'), h = setup(t, { blocked: false, query: TIMEOUT }); waiting(h);
  await h.a.refreshWelinkBlackboard(); const first = h.a.welinkGate.lastStart;
  h.s.query = LIMITED; await h.a.refreshWelinkBlackboard();
  assert.ok(h.a.welinkGate.lastStart - first >= 3000, '两条之间至少隔 3 秒'); assert.equal(h.s.im, 2);
  h.s.query = OK; await h.a.refreshWelinkBlackboard();
  assert.equal(h.s.im, 2, '冷却中不发'); assert.equal(h.a.loginFlow.state, 'waiting');
});

test('命令行窗口登录后状态一时认不出：不沿用上次的在线', async t => {
  const h = setup(t, { blocked: false, status: r('Token refresh complete') }); h.a.unknownRetryMs = 1;
  h.a.auth.current = { ...h.a.auth.current, state: 'unknown', lastOkUid: 'x00100001', lastOkAt: h.a.now() };
  h.a.loginFlow = { state: 'external', text: '' }; await h.a.auth.check({ force: true, refresh: false });
  assert.notEqual(h.a.auth.status().state, 'online'); assert.equal(h.a.loginFlow.state, 'external');
  h.a.loginFlow = null; await h.a.auth.check({ force: true, refresh: false }); assert.equal(h.a.auth.status().state, 'online', '平时照旧');
});

test('普通查询等锁期间扫码那边刚查过一条：拿到锁后也隔够 3 秒', async () => {
  const { WelinkGate } = require('../core/company-assistant/welink-gate');
  let clock = 1000000, open; const locked = new Promise(x => { open = x; }), at = [];
  const blackboard = { read: () => null, record() {}, withLock: async (_o, _a, fn) => { await locked; return fn(); } };
  const gate = new WelinkGate({ now: () => clock, sleep: async ms => { clock += ms; }, blackboard }), q = ['im', 'query-recent-conversation'];
  const normal = gate.run(q, async () => { at.push(clock); return OK(); }, { priority: 'user' }); await settle();
  await gate.runDuringLogin(q, async () => { at.push(clock); return OK(); }); open(); await normal; gate.flush();
  assert.equal(at.length, 2); assert.ok(at[1] - at[0] >= 3000, String(at[1] - at[0]));
});

test('待核对时查明令牌已过期：登录守护和助理页不再留「自动再查」的旧提示', async t => {
  for (const click of ['refreshWelinkBlackboard', 'check']) {
    const h = setup(t, { blocked: false, query: TIMEOUT }); await h.scan(); assert.equal(h.a.auth.status().renewCause.id, 'verify-pending');
    h.s.status = EXPIRED; if (click === 'check') { h.a.auth.manualActive = () => true; await h.a.auth.check({ force: true, refresh: false }); } else await h.a.refreshWelinkBlackboard();
    const s = h.a.auth.status(), c = connectionState({ cliFound: true, auth: s, loginFlow: h.a.loginFlow });
    assert.equal(h.a.loginFlow.state, 'failed'); assert.doesNotMatch(JSON.stringify([s.renewCause, s.queryBlockedCause, s.error, c]), /自动再查|暂时没核对上/, click);
  }
});
