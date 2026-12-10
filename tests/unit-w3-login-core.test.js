'use strict';
// w3 登录中心纯逻辑：状态机、页面判定、免密三态、胶囊色调、资料目录与跨进程锁（2026-12-06）。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const S = require('../core/w3-login/state');
const P = require('../core/w3-login/profile');
const { acquireProfileLock, readLock } = require('../core/w3-login/profile-lock');

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'w3login-'));

test('状态机：检查 → 成功记确认时间；失效区分「已失效」与「还没登录」', () => {
  let s = S.initialStatus();
  assert.strictEqual(s.state, 'unknown');
  s = S.reduce(s, { type: 'start', kind: 'check', at: 100 });
  assert.strictEqual(s.state, 'checking'); assert.strictEqual(s.busySince, 100);
  assert.strictEqual(S.reduce(s, { type: 'start', kind: 'check', at: 200 }), s, '检查中再检查不重入');
  s = S.reduce(s, { type: 'result', outcome: 'need-login', at: 300 });
  assert.strictEqual(s.reason, 'not-logged-in');
  s = S.reduce(S.reduce(s, { type: 'start', kind: 'login', at: 400 }), { type: 'result', outcome: 'ok', at: 500 });
  assert.deepStrictEqual([s.state, s.lastConfirmedAt, s.busySince], ['ok', 500, 0]);
  s = S.reduce(s, { type: 'result', outcome: 'need-login', at: 600 });
  assert.strictEqual(s.reason, 'expired');
});

test('状态机：退出后暂停自动登录，点登录才恢复；网络错误不判未登录', () => {
  let s = S.reduce(S.initialStatus({ lastConfirmedAt: 5 }), { type: 'logout' });
  assert.deepStrictEqual([s.state, s.paused, s.reason, s.lastConfirmedAt], ['need-login', true, 'signed-out', 0]);
  const checking = S.reduce(s, { type: 'start', kind: 'check' });
  assert.strictEqual(checking.paused, true, '检查不解除暂停');
  s = S.reduce(s, { type: 'start', kind: 'login' });
  assert.strictEqual(s.paused, false);
  s = S.reduce(s, { type: 'result', outcome: 'error', reason: 'network' });
  assert.deepStrictEqual([s.state, s.reason], ['error', 'network']);
  assert.strictEqual(S.initialStatus({ paused: true }).reason, 'signed-out');
  assert.deepStrictEqual(Object.keys(S.persistable(s)).sort(), ['lastConfirmedAt', 'logoutIncomplete', 'paused', 'ssoExpiresAt', 'xgate', 'xgateAt', 'xgateVerified']);
});

test('免密判定：只有完成的 xGate 请求且无用户输入才能判开启', () => {
  const v = S.xgateVerdict;
  assert.strictEqual(v({ outcome: 'ok', xgateOk: true, xgatePort: 'running' }), 'on');
  assert.strictEqual(v({ outcome: 'need-login', xgatePort: 'running' }), 'off');
  assert.strictEqual(v({ outcome: 'need-login', xgatePort: 'absent' }), 'no-xgate');
  assert.strictEqual(v({ outcome: 'ok', xgateOk: true, manualInput: true, xgatePort: 'running' }), 'unknown');
  assert.strictEqual(v({ outcome: 'ok', viaLoginHost: false, xgatePort: 'running' }, 'unknown'), 'unknown', '直接已登录不判 on');
  assert.strictEqual(v({ outcome: 'ok', xgatePort: 'running' }, 'off'), 'unknown');
  assert.strictEqual(v({ outcome: 'ok', xgatePort: 'absent' }), 'unknown');
  assert.strictEqual(v({ outcome: 'error', xgatePort: 'absent' }, 'on'), 'on', '网络错误不改判定');
  assert.strictEqual(S.initialStatus({ xgate: 'on' }).xgate, 'unknown');
  assert.strictEqual(S.initialStatus(S.persistable({ xgate: 'on' })).xgate, 'on');
});

test('免密已确认 on：复用会话给不出证据时保持 on，只被反证改掉（2026-12-09）', () => {
  const v = S.xgateVerdict, kept = S.xgateKept;
  // 复用已有会话（没走登录页、没有 xGate 请求）：保持 on，且标记为沿用（不刷新确认时间）
  assert.strictEqual(v({ outcome: 'ok', xgatePort: 'running' }, 'on'), 'on');
  assert.strictEqual(kept({ outcome: 'ok', xgatePort: 'running' }, 'on'), true);
  assert.strictEqual(v({ outcome: 'ok', xgatePort: 'unknown' }, 'on'), 'on', '端口探不出不算反证');
  assert.strictEqual(v({ outcome: 'need-login', xgateBlocked: true, xgatePort: 'running' }, 'on'), 'on', '请求被浏览器拦下说明不了免密关了');
  // 新证据：真看到免密完成 → on，但不是沿用
  assert.strictEqual(kept({ outcome: 'ok', xgateOk: true, xgatePort: 'running' }, 'on'), false);
  // 反证：停在密码页且 18080 可连 → off；18080 不在 → no-xgate（未登录）/ unknown（已登录）；要用户自己输入才登上 → unknown
  assert.strictEqual(v({ outcome: 'need-login', xgatePort: 'running' }, 'on'), 'off');
  assert.strictEqual(v({ outcome: 'need-login', xgatePort: 'absent' }, 'on'), 'no-xgate');
  assert.strictEqual(v({ outcome: 'ok', xgatePort: 'absent' }, 'on'), 'unknown');
  assert.strictEqual(v({ outcome: 'ok', manualInput: true, xgatePort: 'running' }, 'on'), 'unknown');
  assert.strictEqual(kept({ outcome: 'need-login', xgatePort: 'running' }, 'on'), false);
  // 没确认过 on 的不受影响
  assert.strictEqual(v({ outcome: 'ok', xgatePort: 'running' }, 'unknown'), 'unknown');
  assert.strictEqual(kept({ outcome: 'ok', xgatePort: 'running' }, 'unknown'), false);
  // 状态机：沿用 on 不刷新免密确认时间，落盘仍是已确认
  let s = S.reduce(S.initialStatus(), { type: 'result', outcome: 'ok', xgate: 'on', at: 1000 });
  s = S.reduce(s, { type: 'result', outcome: 'ok', xgate: 'on', xgateKept: true, at: 9000 });
  assert.deepStrictEqual([s.xgate, s.xgateAt, s.lastConfirmedAt, S.persistable(s).xgateVerified], ['on', 1000, 9000, true]);
  s = S.reduce(s, { type: 'result', outcome: 'need-login', xgate: 'off', at: 12000 });
  assert.deepStrictEqual([s.xgate, s.xgateAt, S.persistable(s).xgateVerified], ['off', 12000, false]);
});

test('页面判定 v2：可交互密码框持续 15 秒才未登录；xGate 尝试态不计时；账号接口才算登上', () => {
  const j = S.createPageJudge({ portalHost: 'portal.example', startedAt: 0 });
  assert.strictEqual(j.feed({ host: 'login.example', pwd: true }, 1000), null);
  assert.strictEqual(j.feed({ host: 'login.example', pwd: true }, 9000), null, '8 秒不再判');
  const r = j.feed({ host: 'login.example', pwd: true }, 16001);
  assert.strictEqual(r.outcome, 'need-login'); assert.strictEqual(r.viaLoginHost, true);

  const x = S.createPageJudge({ portalHost: 'portal.example', startedAt: 0 });
  assert.strictEqual(x.feed({ host: 'login.example', pwd: true, xgateTrying: true }, 1000), null);
  assert.strictEqual(x.feed({ host: 'login.example', pwd: true, xgateTrying: true }, 30000), null, 'xGate 尝试中不判未登录');

  const k = S.createPageJudge({ portalHost: 'portal.example', startedAt: 0 });
  k.feed({ host: 'sso.example', pwd: true }, 500);
  assert.strictEqual(k.feed({ host: 'portal.example', textLen: 300 }, 2000), null, '同域正文页不算');
  assert.strictEqual(k.feed({ host: 'portal.example', textLen: 300 }, 6000), null);
  const ok = k.feed({ host: 'portal.example', textLen: 300, account: true }, 6500);
  assert.deepStrictEqual([ok.outcome, ok.viaLoginHost], ['ok', true]);

  const f = S.createPageJudge({ portalHost: '127.0.0.1:9', useAccount: false, startedAt: 0 });
  f.feed({ host: '127.0.0.1:9', textLen: 300 }, 100);
  assert.strictEqual(f.feed({ host: '127.0.0.1:9', textLen: 300 }, 3200).outcome, 'ok', '本机假门户退回正文判定');
});

test('页面判定：网络错误和拦截页判 error/network，超预算判 check-timeout', () => {
  const j = S.createPageJudge({ portalHost: 'portal.example', startedAt: 0 });
  assert.strictEqual(j.feed({ netError: true }, 100).reason, 'network');
  const k = S.createPageJudge({ portalHost: 'portal.example', startedAt: 0, strayMs: 5000 });
  k.feed({ host: 'block.other', textLen: 80 }, 1000);
  assert.strictEqual(k.feed({ host: 'block.other', textLen: 80 }, 6500).reason, 'network');
  const m = S.createPageJudge({ portalHost: 'portal.example', startedAt: 0, budgetMs: 2000 });
  assert.strictEqual(m.feed({ host: 'about:blank' }, 2500).reason, 'check-timeout');
});

test('胶囊色调与网址脱敏', () => {
  const now = 10 * 3600000;
  assert.strictEqual(S.pillTone({ state: 'ok', xgate: 'on', lastConfirmedAt: 0 }, now), 'ok');
  assert.strictEqual(S.pillTone({ state: 'ok', xgate: 'off', lastConfirmedAt: now - 5 * 3600000 }, now), 'pending');
  assert.strictEqual(S.pillTone({ state: 'ok', xgate: 'on', lastConfirmedAt: now - 5 * 3600000 }, now), 'ok');
  assert.strictEqual(S.pillTone({ state: 'checking' }, now), 'busy');
  assert.strictEqual(S.pillTone({ state: 'ok', paused: true }, now), 'off');
  assert.strictEqual(S.pillTone({ state: 'error' }, now), 'pending');
  assert.strictEqual(S.safeUrl('https://login.example/sso/cb?ticket=SECRET#x'), 'login.example/sso/cb');
  assert.ok(Object.keys(S.REASONS).every(k => S.reasonText(k)));
});

test('资料目录：首建写继续上次浏览，再次准备把退出状态改回正常', () => {
  const dir = tmpDir();
  const first = P.prepareProfile(dir);
  assert.strictEqual(first.created, true);
  const pref = path.join(first.dir, 'Default', 'Preferences');
  fs.writeFileSync(pref, JSON.stringify({ session: { restore_on_startup: 5 }, profile: { exit_type: 'Crashed' }, keep: 1 }));
  assert.strictEqual(P.prepareProfile(dir).created, false);
  const p = JSON.parse(fs.readFileSync(pref, 'utf8'));
  assert.deepStrictEqual([p.session.restore_on_startup, p.profile.exit_type, p.keep], [1, 'Normal', 1]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('资料目录：删除与重建只认 w3-login/edge-profile', () => {
  const dir = tmpDir();
  P.prepareProfile(dir);
  assert.throws(() => P.assertOwned(dir, path.join(dir, 'other')), /拒绝/);
  assert.throws(() => P.assertOwned(dir, path.join(dir, 'w3-login', 'edge-profile', '..', '..')), /拒绝/);
  fs.writeFileSync(path.join(P.paths(dir).profile, 'lockfile'), '');
  assert.deepStrictEqual(P.clearStaleEdgeLock(dir), { busy: false });
  assert.ok(fs.existsSync(path.join(P.paths(dir).profile, 'lockfile')));
  const reset = P.resetProfile(dir, 42);
  assert.strictEqual(reset.created, true);
  assert.ok(!fs.readdirSync(P.paths(dir).root).some(n => n.includes('broken')), '备份已清');
  assert.strictEqual(P.removeProfile(dir), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Cookie 搬运只允许门户和单点域，保留精确域、会话、分区和安全属性', () => {
  const { prepareCookies } = require('../core/w3-login/cookies');
  const expires = 2100000000, partitionKey = { topLevelSite: 'https://w3.example.com', hasCrossSiteAncestor: true };
  const cookie = (name, domain, attrs = {}) => ({ name, domain, value: 'fake', path: '/', secure: true, ...attrs });
  const { params, skipped } = prepareCookies([
    cookie('__Host-login', 'login.example.com', { session: true, expires, httpOnly: true, sourceScheme: 'Secure', sourcePort: 443 }),
    cookie('sso', '.example.com', { expires, partitionKey, sameSite: 'None', priority: 'High' }),
    cookie('portal', 'w3.example.com', { path: '/next' }),
    cookie('unrelated', '.docs.example.com'),
    cookie('lookalike', 'login.example.com.test'),
    cookie('opaque', 'sso.example.com', { partitionKeyOpaque: true }),
    cookie('__Host-invalid', '.login.example.com'),
  ], { portalUrl: 'https://w3.example.com/' });
  assert.equal(skipped, 4);
  assert.deepEqual(params, [
    { name: '__Host-login', value: 'fake', url: 'https://login.example.com:443/', path: '/', secure: true, httpOnly: true, sourceScheme: 'Secure', sourcePort: 443 },
    { name: 'sso', value: 'fake', domain: '.example.com', path: '/', secure: true, httpOnly: false, expires, partitionKey, sameSite: 'None', priority: 'High' },
    { name: 'portal', value: 'fake', url: 'https://w3.example.com/', path: '/next', secure: true, httpOnly: false },
  ]);
});

test('坏 Cookie 抛异常后仍会逐条尝试剩余 Cookie', async () => {
  const { setCookies } = require('../core/w3-login/cookies');
  const sent = [];
  const failed = await setCookies(async (_method, { cookies, browserContextId }) => {
    assert.equal(browserContextId, 'isolated');
    sent.push(cookies.length);
    if (cookies.some(c => c.name === 'bad')) throw Error('unwritable');
    return { result: {} };
  }, [{ name: 'bad' }, { name: 'good' }], 'isolated');
  assert.deepEqual([failed, sent], [1, [2, 1, 1]]);
});

test('跨进程锁 v2：互斥、等待超时、token 校验释放、过期且浏览器没占用才接管、浏览器占着不接管', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'w3-login', 'profile.lock');
  const a = await acquireProfileLock(file, { owner: 'hub' });
  await assert.rejects(acquireProfileLock(file, { owner: 'room', waitMs: 300, pollMs: 50 }), e => e.code === 'W3_PROFILE_BUSY' && e.holder === 'hub');
  a.release();
  const b = await acquireProfileLock(file, { owner: 'room', waitMs: 300, pollMs: 50 });
  assert.strictEqual(readLock(file).owner, 'room');
  assert.ok(b.held());
  // 别人改写了锁（token 不同）：释放时不删别人的锁
  fs.writeFileSync(file, JSON.stringify({ owner: 'other', token: 'zzz' }));
  b.release();
  assert.ok(fs.existsSync(file), '不删别人的锁');
  // 过期：修改时间改到 2 分钟前
  const old = new Date(Date.now() - 120000);
  fs.utimesSync(file, old, old);
  await assert.rejects(acquireProfileLock(file, { owner: 'hub', waitMs: 300, pollMs: 50, browserHolds: () => true }), e => e.code === 'W3_PROFILE_BUSY', '浏览器还占着资料：不接管');
  const c = await acquireProfileLock(file, { owner: 'hub', waitMs: 300, pollMs: 50, browserHolds: () => false });
  assert.strictEqual(readLock(file).owner, 'hub');
  assert.ok(!fs.readdirSync(path.dirname(file)).some(n => n.includes('.stale.')), '接管留下的 stale 已清');
  c.release();
  assert.ok(!fs.existsSync(file));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('跨进程锁 v2：两方同时接管同一把过期锁，只有一方成功', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'w3-login', 'profile.lock');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ owner: 'dead', token: 'x' }));
  const old = new Date(Date.now() - 120000);
  fs.utimesSync(file, old, old);
  const res = await Promise.allSettled([1, 2, 3, 4].map(i => acquireProfileLock(file, { owner: 'p' + i, waitMs: 200, pollMs: 20, browserHolds: () => false })));
  const won = res.filter(r => r.status === 'fulfilled');
  assert.strictEqual(won.length, 1);
  won[0].value.release();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('old owner does not delete the profile lock while a takeover holds its guard', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-guarded-release-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'profile.lock');
  const lock = await acquireProfileLock(file);
  fs.writeFileSync(file + '.guard', 'holder');
  lock.release();
  assert.equal(readLock(file)?.token, lock.token);
  fs.writeFileSync(file, JSON.stringify({ token: 'successor' }));
  fs.rmSync(file + '.guard');
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(readLock(file)?.token, 'successor');
});

test('跨进程锁 v2（复审 Codex ①）：B 判定旧锁过期后、A 先一步接管建了新锁，B 不会再把 A 的新锁当旧锁接管', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'w3-login', 'profile.lock');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ owner: 'dead', token: 'old' }));
  const old = new Date(Date.now() - 120000);
  fs.utimesSync(file, old, old);
  let calls = 0;
  // B 第一次判定「浏览器没占用」之后，A 插进来完成接管（删旧锁、建新锁）；B 随后在守卫里重读，看到的已是 A 的新锁。
  const holds = () => {
    calls += 1;
    if (calls === 1) { fs.rmSync(file); fs.writeFileSync(file, JSON.stringify({ owner: 'A', token: 'new' })); }
    return false;
  };
  await assert.rejects(acquireProfileLock(file, { owner: 'B', waitMs: 200, pollMs: 50, browserHolds: holds }), e => e.code === 'W3_PROFILE_BUSY' && e.holder === 'A');
  assert.strictEqual(readLock(file).token, 'new', 'A 的新锁还在');
  assert.ok(!fs.existsSync(file + '.guard'), '守卫已释放');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('跨进程锁 v2：崩溃残留的守卫超过 15 秒会被清掉，不会永久卡住接管', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'w3-login', 'profile.lock');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ owner: 'dead', token: 'old' }));
  fs.writeFileSync(file + '.guard', '1');
  const old = new Date(Date.now() - 120000);
  fs.utimesSync(file, old, old); fs.utimesSync(file + '.guard', old, old);
  const c = await acquireProfileLock(file, { owner: 'hub', waitMs: 1500, pollMs: 50, browserHolds: () => false });
  assert.strictEqual(readLock(file).owner, 'hub');
  c.release();
  fs.rmSync(dir, { recursive: true, force: true });
});
