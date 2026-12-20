'use strict';
// WeLink P1-7（2026-12-20）：私聊认本人统一与 refreshable / 续期中实时复核。
// 覆盖：
//   1) isOwnAccount 复用 welink-account.same（兼容无前缀/单字母正式工号、大小写、wx/lwx 合作方工号；严禁跨前缀与外包冒充正式工号）
//   2) PhoneChannel.receive() 私聊链路端到端认己与拒冒充
//   3) meStrict() 兼容 refreshable / renewing / 冷启动 unknown 实时复核（带冷却防高频风暴）
//   4) 安全底线不放松：signed-out / account-mismatch / needs-scan / 非 refreshable expired 及复核翻车一律拒收
const test = require('node:test');
const assert = require('node:assert/strict');
const { PhoneChannel, isOwnAccount } = require('../core/company-assistant/phone');

function makeDmFixture({ authStatus, authCheck = null, authPending = null, snapLogin = null, nowRef = { t: 100000 } } = {}) {
  const files = {};
  const asked = [];
  const botState = { routes: { 'direct:u1': { tsid: 'T1', wsid: 'W1', kind: 'direct' } }, owner: '' };
  const bot = {
    gen: 1,
    hasCred: () => true,
    status: () => ({ phase: 'ready' }),
    state: () => botState,
    save: patch => Object.assign(botState, patch),
    reply: () => true,
  };
  let curAuth = authStatus;
  const auth = authStatus === undefined ? null : {
    pending: authPending,
    status: () => curAuth,
    ...(authCheck ? { check: authCheck } : {}),
  };
  const a = {
    now: () => nowRef.t,
    auth,
    bot,
    snapshot: () => ({ login: snapLogin || { ok: false, uid: '' } }),
    settings: () => ({ phone: { enabled: true, transport: 'bot', extraIds: [] } }),
    read: (k, fb) => (k in files ? files[k] : fb),
    write: (k, v) => { files[k] = v; },
    changed() {},
    ask: text => { asked.push(text); return { id: 'q-' + asked.length }; },
  };
  const phone = new PhoneChannel(a, { noTimer: true });
  return {
    phone, a, botState, asked,
    setAuth: next => { curAuth = next; },
  };
}

test('P1-7.1 isOwnAccount 复用 welink-account.same：认出本人同号变体，严拒跨前缀与外包冒充', () => {
  // 同一人合法变体（无需填 extraIds）
  assert.equal(isOwnAccount('00123456', 'z00123456', []), true, '正式工号无前缀 ↔ 单字母');
  assert.equal(isOwnAccount('z00123456', '00123456', []), true, '反向同样成立');
  assert.equal(isOwnAccount('Z00123456', 'z00123456', []), true, '大小写等价');
  assert.equal(isOwnAccount('wx1234567', 'lwx1234567', []), true, '合作方 wx ↔ lwx');
  assert.equal(isOwnAccount('LWX1234567', 'lwx1234567', []), true, '合作方大小写等价');

  // 严禁误认他人或外包冒充正式工号
  for (const [sender, uid, why] of [
    ['m00123456', 'z00123456', '不同单字母正式工号绝不互认'],
    ['wx00123456', '00123456', '外包 wx 不得冒充正式工号'],
    ['lwx00123456', '00123456', '外包 lwx 不得冒充正式工号'],
    ['x00123456', 'wx00123456', '短前缀不得匹配长前缀'],
    ['zwx1234567', 'lwx1234567', '不同三字母合作方工号绝不互认'],
    ['1234567', 'lwx1234567', '纯数字不得匹配三字母合作方'],
    ['NEW001', 'new001', '非工号旧字符串保持精确匹配'],
  ]) {
    assert.equal(isOwnAccount(sender, uid, []), false, why);
  }
});

test('P1-7.2 私聊 receive()：网关发来无前缀/大写/wx 账号时正常认出本人并执行，他人仍拒收', async () => {
  const f1 = makeDmFixture({ authStatus: { state: 'online', login: { ok: true, uid: 'z00123456' } } });
  await f1.phone.receive({ kind: 'direct', text: '查一下状态', sender: '00123456', entry: 'direct:u1', messageId: 'm1' });
  await f1.phone.receive({ kind: 'direct', text: '大写再问一句', sender: 'Z00123456', entry: 'direct:u1', messageId: 'm2' });
  await f1.phone.receive({ kind: 'direct', text: '冒充试探', sender: 'm00123456', entry: 'direct:u1', messageId: 'm3' });
  await f1.phone.receive({ kind: 'direct', text: '外包冒充', sender: 'wx00123456', entry: 'direct:u1', messageId: 'm4' });
  assert.deepEqual(f1.asked, ['查一下状态', '大写再问一句']);
  assert.equal(f1.botState.last, 'direct:u1');

  const f2 = makeDmFixture({ authStatus: { state: 'online', login: { ok: true, uid: 'lwx1234567' } } });
  await f2.phone.receive({ kind: 'direct', text: '合作方本人问', sender: 'wx1234567', entry: 'direct:u1', messageId: 'm5' });
  await f2.phone.receive({ kind: 'direct', text: '别人合作方', sender: 'zwx1234567', entry: 'direct:u1', messageId: 'm6' });
  assert.deepEqual(f2.asked, ['合作方本人问']);
});

test('P1-7.3 meStrict() 兼容 refreshable / renewing 实时复核并防高频强制复核风暴', async () => {
  // 1) refreshable 状态触发 auth.check({ force: true, refresh: false }) 复核上线后正常放行私聊
  let checkCalls = [];
  const nowRef = { t: 100000 };
  const f = makeDmFixture({
    nowRef,
    authStatus: { state: 'unknown', lastCheckAt: 99000, login: { ok: false, reason: 'refreshable', refreshable: true, uid: 'z00123456' } },
    authCheck: async opts => {
      checkCalls.push(opts);
      const next = { state: 'online', login: { ok: true, uid: 'z00123456' } };
      f.setAuth(next);
      return next;
    },
  });
  await f.phone.receive({ kind: 'direct', text: '续期窗内发问', sender: '00123456', entry: 'direct:u1', messageId: 'mr1' });
  assert.equal(checkCalls.length, 1);
  assert.deepEqual(checkCalls[0], { force: true, refresh: false });
  assert.deepEqual(f.asked, ['续期窗内发问']);

  // 2) renewing 进行中：复用已有检查（force: false），完成后放行
  let renewCalls = [];
  const f2 = makeDmFixture({
    authStatus: { state: 'renewing', login: { ok: false, uid: 'z00123456' } },
    authCheck: async opts => {
      renewCalls.push(opts);
      return { state: 'online', login: { ok: true, uid: 'z00123456' } };
    },
  });
  assert.equal(await f2.phone.meStrict(), 'z00123456');
  assert.deepEqual(renewCalls, [{ force: false, refresh: false }]);

  // 3) 防高频风暴：连续 refreshable 复核失败时，10 秒冷却内不再重复强查 CLI
  let stormCalls = 0;
  const tStorm = { t: 200000 };
  const f3 = makeDmFixture({
    nowRef: tStorm,
    authStatus: { state: 'unknown', lastCheckAt: 199000, login: { ok: false, reason: 'refreshable', refreshable: true, uid: 'z00123456' } },
    authCheck: async () => { stormCalls++; return { state: 'unknown', login: { ok: false, reason: 'error' } }; },
  });
  await assert.rejects(f3.phone.meStrict(), /私聊暂停/);
  await assert.rejects(f3.phone.meStrict(), /私聊暂停/);
  assert.equal(stormCalls, 1, '10 秒冷却内绝不反复强制起 welink-cli');
  tStorm.t += 11000;
  await assert.rejects(f3.phone.meStrict(), /私聊暂停/);
  assert.equal(stormCalls, 2, '过冷却后允许再次复核');
});

test('P1-7.4 安全守卫不放松：已退出/换号不一致/需扫码/真过期及复核发现异常一律拒收', async () => {
  for (const [label, status] of [
    ['signed-out-with-stale-refreshable', { state: 'signed-out', login: { ok: false, refreshable: true, uid: 'z00123456' } }],
    ['account-mismatch', { state: 'account-mismatch', login: { ok: true, uid: 'z00123456' } }],
    ['needs-scan', { state: 'needs-scan', login: { ok: false, refreshable: true, uid: 'z00123456' } }],
    ['missing', { state: 'missing', login: { ok: false, uid: 'z00123456' } }],
    ['hard-expired', { state: 'expired', login: { ok: false, uid: 'z00123456' } }],
  ]) {
    let called = 0;
    const f = makeDmFixture({ authStatus: status, authCheck: async () => { called++; return status; } });
    await assert.rejects(f.phone.meStrict(), /私聊暂停/, label);
    assert.equal(called, 0, `${label} 必须直接拒收，不得触发 auth.check`);
  }

  // 初始带 refreshable，但实时复核结果发现 account-mismatch 或真过期：绝不放行
  for (const next of [
    { state: 'account-mismatch', login: { ok: true, uid: 'z00123456' } },
    { state: 'expired', login: { ok: false, reason: 'expired', refreshable: false, uid: 'z00123456' } },
    { state: 'signed-out', login: { ok: false, uid: '' } },
  ]) {
    const f = makeDmFixture({
      authStatus: { state: 'unknown', login: { ok: false, reason: 'refreshable', refreshable: true, uid: 'z00123456' } },
      authCheck: async () => next,
    });
    await assert.rejects(f.phone.meStrict(), /私聊暂停/, `复核返回 ${next.state} 时必须拒收`);
  }
});

test('P1-7.5 续期失败残留 refreshable 标记（及无 check/快照兜底）：绝不放行 /ok 或附件下载', async () => {
  // 真实 AuthKeeper 续期网络失败后返回：{ state: 'unknown', login: { ok: false, reason: 'error', refreshable: true, uid } }
  let confirmed = 0;
  let fetchCalled = 0;
  const staleFail = { state: 'unknown', lastCheckAt: 100000, login: { ok: false, reason: 'error', refreshable: true, uid: 'z00123456' } };
  const f = makeDmFixture({
    authStatus: { state: 'unknown', lastCheckAt: 99000, login: { ok: false, reason: 'refreshable', refreshable: true, uid: 'z00123456' } },
    authCheck: async () => { f.setAuth(staleFail); return staleFail; },
  });
  f.a.confirmPhoneAction = () => { confirmed++; return true; };
  f.phone.deps.welinkMedia = { fetchImpl: () => { fetchCalled++; throw new Error('must not fetch'); } };
  await f.phone.receive({ kind: 'direct', text: '/ok', sender: 'z00123456', entry: 'direct:u1', messageId: 'm-p11-1' });
  await f.phone.receive({
    kind: 'direct',
    text: '看图',
    sender: 'z00123456',
    entry: 'direct:u1',
    messageId: 'm-p11-2',
    attachments: [{ kind: 'image', link: 'https://img.example.com/a.png', filename: 'a.png' }],
  });
  assert.equal(confirmed, 0, '续期失败残留 refreshable 绝不得执行 /ok');
  assert.equal(fetchCalled, 0, '续期失败残留 refreshable 绝不得拉取附件');
  assert.equal(f.asked.length, 0);

  // 无 auth.check 方法与无 auth 快照兜底：同样绝不凭 refreshable 放行
  const fNoCheck = makeDmFixture({ authStatus: { state: 'unknown', login: { ok: false, reason: 'refreshable', refreshable: true, uid: 'z00123456' } } });
  await assert.rejects(fNoCheck.phone.meStrict(), /私聊暂停/);
  const fSnapOnly = makeDmFixture({ authStatus: undefined, snapLogin: { ok: false, refreshable: true, uid: 'z00123456' } });
  await assert.rejects(fSnapOnly.phone.meStrict(), /没登录/);
});

test('P1-7.6 在途 auth.pending 必须先等核对结束，且 unverified 历史兜底身份绝不放行', async () => {
  // 1) 原账号仍是 online，但后台正在核对换号（auth.pending 未完成）：不得抢跑执行 /ok
  let releasePending;
  const pendingPromise = new Promise(r => { releasePending = r; });
  let confirmed = 0;
  const f = makeDmFixture({
    authStatus: { state: 'online', login: { ok: true, uid: 'z00123456' } },
    authPending: pendingPromise,
  });
  f.a.confirmPhoneAction = () => { confirmed++; return true; };
  const recv = f.phone.receive({ kind: 'direct', text: '/ok', sender: '00123456', entry: 'direct:u1', messageId: 'm-p12-1' });
  await Promise.resolve();
  assert.equal(confirmed, 0, 'pending 未结束前绝不能抢跑确认');
  const mismatch = { state: 'account-mismatch', login: { ok: false, reason: 'account-mismatch', uid: 'z00123456' } };
  f.setAuth(mismatch);
  f.a.auth.pending = null;
  releasePending(mismatch);
  await recv;
  assert.equal(confirmed, 0, 'pending 查出 account-mismatch 后绝不能执行 /ok');

  // 2) 10 分钟 unverified 历史兜底状态：必须拒收 /no
  let noCalled = 0;
  const unv = { state: 'online', lastCheckAt: 99000, login: { ok: true, uid: 'z00123456', unverified: true } };
  const f2 = makeDmFixture({
    authStatus: unv,
    authCheck: async () => unv,
  });
  f2.a.confirmPhoneAction = () => { noCalled++; return true; };
  await f2.phone.receive({ kind: 'direct', text: '/no', sender: '00123456', entry: 'direct:u1', messageId: 'm-p12-2' });
  assert.equal(noCalled, 0, 'unverified 历史在线身份绝不能授权私聊 /no');
});

test('P1-7.7 桌面端与 CLI 双源约束阻断纯数字/合作方跨前缀串联，且保留旧手动 extraIds 精确契约', async () => {
  // 1) 桌面端 z00123456 + CLI 00123456：放行 z00123456 与 00123456，严拒 m00123456
  assert.equal(isOwnAccount('z00123456', '00123456', [], { desktopAccount: 'z00123456' }), true);
  assert.equal(isOwnAccount('00123456', '00123456', [], { desktopAccount: 'z00123456' }), true);
  assert.equal(isOwnAccount('m00123456', '00123456', [], { desktopAccount: 'z00123456' }), false, '纯数字 CLI 不得在 z 与 m 之间搭桥');

  // 2) 合作方桌面端 lwx1234567 + CLI wx1234567：放行 lwx1234567 与 wx1234567，严拒 zwx1234567
  assert.equal(isOwnAccount('lwx1234567', 'wx1234567', [], { desktopAccount: 'lwx1234567' }), true);
  assert.equal(isOwnAccount('wx1234567', 'wx1234567', [], { desktopAccount: 'lwx1234567' }), true);
  assert.equal(isOwnAccount('zwx1234567', 'wx1234567', [], { desktopAccount: 'lwx1234567' }), false, 'wx 不得在 lwx 与 zwx 之间搭桥');

  // 3) receive() 端到端通过 a.welinkAccounts 约束桌面端前缀
  let confirmed = 0;
  const f = makeDmFixture({ authStatus: { state: 'online', login: { ok: true, uid: '00123456' } } });
  f.a.welinkAccounts = () => ({ client: { account: 'z00123456', via: 'logininfo' }, cli: { account: '00123456' }, mismatch: null });
  f.a.confirmPhoneAction = () => { confirmed++; return true; };
  await f.phone.receive({ kind: 'direct', text: '/ok', sender: 'm00123456', entry: 'direct:u1', messageId: 'm-p13-1' });
  assert.equal(confirmed, 0, '跨前缀 m00123456 在 receive() 端到端被拒');
  await f.phone.receive({ kind: 'direct', text: '/ok', sender: 'z00123456', entry: 'direct:u1', messageId: 'm-p13-2' });
  assert.equal(confirmed, 1, '与桌面端一致的 z00123456 正常执行');

  // 4) 旧版手动 extraIds 兼容性不扩大范围
  assert.equal(isOwnAccount('00123', 'a99999999', ['m00123']), false, '非 8 位手动旧号 m00123 不得自动放行 00123');
  assert.equal(isOwnAccount('wx1234567', 'a99999999', ['lwx1234567']), false, '手动旧号 lwx1234567 不得自动放行 wx1234567');
  assert.equal(isOwnAccount('m00123', 'a99999999', ['m00123']), true, '精确匹配原手动旧号仍保留');
});

test('P1-7.8 瞬态复核异常/超时不丢消息、重投可恢复、并发去重、/ok 绑定原动作且陌生人不刷强查', async () => {
  const nowRef = { t: 300000 };
  let mode = 'throw';
  let checkCount = 0;
  const f = makeDmFixture({
    nowRef,
    authStatus: { state: 'unknown', lastCheckAt: 299000, login: { ok: false, reason: 'refreshable', refreshable: true, uid: 'z00123456' } },
    authCheck: async () => {
      checkCount++;
      if (mode === 'throw') throw new Error('network blip');
      if (mode === 'hang') return new Promise(() => {});
      const online = { state: 'online', login: { ok: true, uid: 'z00123456' } };
      f.setAuth(online);
      return online;
    },
  });
  f.phone.deps.strictCheckTimeoutMs = 30;

  // 1) 陌生人发私聊不消耗强查（Claude P2）
  await f.phone.receive({ kind: 'direct', text: '陌生人试探', sender: 'x88888888', entry: 'direct:u1', messageId: 'm-stranger' });
  assert.equal(checkCount, 0, '陌生人私聊不得触发强制 auth.check');

  // 2) 本人消息遇复核抛异常：不落盘 botSeen；恢复在线后网关重投同 messageId 成功执行
  await f.phone.receive({ kind: 'direct', text: '网络闪断提问', sender: '00123456', entry: 'direct:u1', messageId: 'm-rec-1' });
  assert.equal(f.asked.length, 0);
  assert.equal((f.phone.state().botSeen || []).includes('m-rec-1'), false, '瞬态失败不得提前写死 botSeen');

  // 3) 复核超时同样不写死 botSeen，恢复后重投可恢复
  nowRef.t += 15000;
  mode = 'hang';
  await f.phone.receive({ kind: 'direct', text: '超时提问', sender: '00123456', entry: 'direct:u1', messageId: 'm-rec-2' });
  assert.equal((f.phone.state().botSeen || []).includes('m-rec-2'), false);

  // 4) 恢复在线后重投两条原消息 + 并发重复投递去重
  nowRef.t += 15000;
  mode = 'ok';
  await Promise.all([
    f.phone.receive({ kind: 'direct', text: '网络闪断提问', sender: '00123456', entry: 'direct:u1', messageId: 'm-rec-1' }),
    f.phone.receive({ kind: 'direct', text: '网络闪断提问', sender: '00123456', entry: 'direct:u1', messageId: 'm-rec-1' }),
  ]);
  await f.phone.receive({ kind: 'direct', text: '超时提问', sender: '00123456', entry: 'direct:u1', messageId: 'm-rec-2' });
  assert.deepEqual(f.asked, ['网络闪断提问', '超时提问']);

  // 5) /ok 绑定原待确认动作：若瞬态失败期间待确认动作换成了新动作 act-2，恢复在线后重投不得误确认 act-2（且推进时钟越过 10s 冷却）
  const pendingMap = new Map([['act-1', { chatId: 'c1' }]]);
  let confirmedIds = [];
  const tConfirm = { t: 500000 };
  const fConfirm = makeDmFixture({
    nowRef: tConfirm,
    authStatus: { state: 'unknown', lastCheckAt: 499000, login: { ok: false, reason: 'refreshable', refreshable: true, uid: 'z00123456' } },
    authCheck: async () => {
      if (pendingMap.has('act-1')) throw new Error('temp down');
      const online = { state: 'online', login: { ok: true, uid: 'z00123456' } };
      fConfirm.setAuth(online);
      return online;
    },
  });
  fConfirm.a.chat = () => [{ id: 'c1', via: 'phone' }];
  fConfirm.a.pendingActions = pendingMap;
  fConfirm.a.confirmPhoneAction = () => { confirmedIds.push([...pendingMap.keys()]); return true; };
  await fConfirm.phone.receive({ kind: 'direct', text: '/ok', sender: 'z00123456', entry: 'direct:u1', messageId: 'm-ok-bind' });
  assert.equal(confirmedIds.length, 0);
  // 切换为新待确认动作 act-2 后越过 10s 冷却恢复在线，重投原 /ok 绝不得误确认 act-2
  tConfirm.t += 15000;
  pendingMap.delete('act-1');
  pendingMap.set('act-2', { chatId: 'c1' });
  await fConfirm.phone.receive({ kind: 'direct', text: '/ok', sender: 'z00123456', entry: 'direct:u1', messageId: 'm-ok-bind' });
  assert.equal(confirmedIds.length, 0, '越过冷却恢复在线后，原动作已变为 act-2，延迟重投的 /ok 绝不得误确认新动作');
  assert.equal(fConfirm.a.auth.status().state, 'online', '确认此次重投确实进入了恢复在线后的动作绑定校验');
});

test('P1-7.10 R2 复审回归：旧属主额外工号桌面约束、仅 businessMessageId/无编号 /ok 绑定、合法额外工号首条不丢、冷启动与跨前缀零强查', async () => {
  // 1) Codex P1-A：桌面端 z00123456 + CLI 00123456，旧属主 m00123456 保存的 extraIds 00999999 绝不能放行 m00999999
  let confirmedA = 0;
  const fA = makeDmFixture({ authStatus: { state: 'online', login: { ok: true, uid: '00123456' } } });
  fA.a.settings = () => ({ phone: { enabled: true, transport: 'bot', extraIds: ['00999999'], extraIdsOwner: 'm00123456' } });
  fA.a.welinkAccounts = () => ({ client: { account: 'z00123456', via: 'logininfo' }, cli: { account: '00123456' }, mismatch: null });
  fA.a.confirmPhoneAction = () => { confirmedA++; return true; };
  await fA.phone.receive({ kind: 'direct', text: '/ok', sender: 'm00999999', entry: 'direct:u1', messageId: 'm-r3-a1' });
  assert.equal(confirmedA, 0, '旧属主 m00123456 的额外工号不得在桌面端为 z00123456 时放行');

  // 2) Codex P1-B：仅携带 businessMessageId 或两编号全无时，在途身份核对期间动作从 act-A 变更为 act-B，/ok 与 /no 均不得误确认 act-B
  for (const [label, extraMsg] of [
    ['businessMessageId-only', { businessMessageId: 'biz-ok-1' }],
    ['no-id-at-all', {}],
  ]) {
    let release;
    const pendingAuth = new Promise(r => { release = r; });
    const pMap = new Map([['act-A', { chatId: 'c1' }]]);
    let hits = 0;
    const fB = makeDmFixture({
      authStatus: { state: 'online', login: { ok: true, uid: 'z00123456' } },
      authPending: pendingAuth,
    });
    fB.a.chat = () => [{ id: 'c1', via: 'phone' }];
    fB.a.pendingActions = pMap;
    fB.a.confirmPhoneAction = () => { hits++; return true; };
    const run = fB.phone.receive({ kind: 'direct', text: '/ok', sender: 'z00123456', entry: 'direct:u1', ...extraMsg });
    await Promise.resolve();
    pMap.delete('act-A');
    pMap.set('act-B', { chatId: 'c1' });
    const online = { state: 'online', login: { ok: true, uid: 'z00123456' } };
    fB.setAuth(online);
    fB.a.auth.pending = null;
    release(online);
    await run;
    assert.equal(hits, 0, `${label} 期间动作换为 act-B 时绝不得误确认`);
  }

  // 2b) 仅携带 businessMessageId 时，首次复核瞬态失败后必须清理 inFlightBotSeen，恢复在线重投可正常恢复执行
  const tBiz = { t: 700000 };
  let bizFail = true;
  const fBiz = makeDmFixture({
    nowRef: tBiz,
    authStatus: { state: 'unknown', lastCheckAt: 699000, login: { ok: false, reason: 'refreshable', refreshable: true, uid: 'z00123456' } },
    authCheck: async () => {
      if (bizFail) throw new Error('temp net fail');
      const online = { state: 'online', login: { ok: true, uid: 'z00123456' } };
      fBiz.setAuth(online);
      return online;
    },
  });
  await fBiz.phone.receive({ kind: 'direct', text: '仅业务编号提问', sender: 'z00123456', entry: 'direct:u1', businessMessageId: 'biz-rec-1' });
  assert.equal(fBiz.asked.length, 0);
  bizFail = false;
  tBiz.t += 15000;
  await fBiz.phone.receive({ kind: 'direct', text: '仅业务编号提问', sender: 'z00123456', entry: 'direct:u1', businessMessageId: 'biz-rec-1' });
  assert.deepEqual(fBiz.asked, ['仅业务编号提问'], '仅 businessMessageId 瞬态失败后 finally 必须清掉 inFlightBotSeen 以便重投恢复');

  // 3) Codex P1-C：当前账号 z00123456 已配置额外工号 00999999，bot.owner 为空或仍是旧号且登录 refreshable 时，合法额外工号首条触发复核成功不丢
  for (const staleOwner of ['', 'a00000001']) {
    let checks = 0;
    const fC = makeDmFixture({
      authStatus: { state: 'unknown', lastCheckAt: 99000, login: { ok: false, reason: 'refreshable', refreshable: true, uid: 'z00123456' } },
      authCheck: async () => {
        checks++;
        const online = { state: 'online', login: { ok: true, uid: 'z00123456' } };
        fC.setAuth(online);
        return online;
      },
    });
    fC.botState.owner = staleOwner;
    fC.a.settings = () => ({ phone: { enabled: true, transport: 'bot', extraIds: ['00999999'], extraIdsOwner: 'z00123456' } });
    await fC.phone.receive({ kind: 'direct', text: '额外工号首条问询', sender: 'm00999999', entry: 'direct:u1', messageId: 'm-r3-c1' });
    assert.equal(checks, 1, `owner=${staleOwner || '(empty)'} 时合法额外工号应触发 1 次复核`);
    assert.deepEqual(fC.asked, ['额外工号首条问询']);
  }

  // 4) Claude P2 完整收敛：冷启动已有桌面账号/属主线索时的陌生人、以及桌面端 z00123456+CLI 00123456 下的跨前缀 m00123456，均触发 0 次强查
  let coldStrangerChecks = 0;
  const fCold = makeDmFixture({
    authStatus: { state: 'unknown', lastCheckAt: 0, login: { ok: false, uid: '' } },
    authCheck: async () => { coldStrangerChecks++; return { state: 'online', login: { ok: true, uid: 'z00123456' } }; },
  });
  fCold.botState.owner = 'z00123456';
  fCold.a.welinkAccounts = () => ({ client: { account: 'z00123456' }, cli: null, mismatch: null });
  await fCold.phone.receive({ kind: 'direct', text: '冷启动陌生人', sender: 'x77777777', entry: 'direct:u1', messageId: 'm-r3-p2-1' });
  assert.equal(coldStrangerChecks, 0, '冷启动已有桌面/属主线索时，陌生人绝不触发强查');

  let crossPrefixChecks = 0;
  const fCross = makeDmFixture({
    authStatus: { state: 'unknown', lastCheckAt: 99000, login: { ok: false, reason: 'refreshable', refreshable: true, uid: '00123456' } },
    authCheck: async () => { crossPrefixChecks++; return { state: 'online', login: { ok: true, uid: '00123456' } }; },
  });
  fCross.a.welinkAccounts = () => ({ client: { account: 'z00123456' }, cli: { account: '00123456' }, mismatch: null });
  await fCross.phone.receive({ kind: 'direct', text: '跨前缀试探', sender: 'm00123456', entry: 'direct:u1', messageId: 'm-r3-p2-2' });
  assert.equal(crossPrefixChecks, 0, '桌面端 z00123456 + CLI 00123456 时，跨前缀 m00123456 绝不触发强查');
});

test('P1-7.9 换号首条私聊与旧版手动变体附带结构化附件不丢失，且非本人仍零下载', async t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { WelinkBot } = require('../core/company-assistant/welink-bot');
  const PNG_BYTES = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p17-bot-att-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const files = {};
  const asked = [];
  const fetchCalls = [];
  const curAuth = { state: 'online', login: { ok: true, uid: 'b00222222' } };
  const a = {
    dir,
    deps: { dataDir: dir },
    now: () => 600000,
    auth: { status: () => curAuth },
    snapshot: () => ({ login: curAuth.login }),
    settings: () => ({ phone: { enabled: true, transport: 'bot', extraIds: [] } }),
    read: (k, fb) => (k in files ? files[k] : fb),
    write: (k, v) => { files[k] = v; },
    changed() {},
    ask: (text, opts) => { asked.push({ text, attachments: opts?.attachments || [] }); return { id: 'q-' + asked.length }; },
  };
  let received = Promise.resolve();
  const bot = new WelinkBot(a, {
    dataDir: dir,
    safeStorage: { isEncryptionAvailable: () => true, encryptString: s => Buffer.from(s, 'utf8'), decryptString: b => Buffer.from(b).toString('utf8') },
  });
  bot.onChat = msg => { received = phone.receive(msg); return received; };
  a.bot = bot;
  const phone = new PhoneChannel(a, {
    noTimer: true,
    welinkMedia: {
      fetchImpl: async url => { fetchCalls.push(url); return { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => PNG_BYTES }; },
    },
  });
  a.phone = phone;
  // 模拟换号前：st.owner 仍是旧账号 a00111111，但 auth 已登成新账号 b00222222
  bot.saveCred({ ak: 'AK', sk: 'SK' });
  bot.save({ owner: 'a00111111' });

  // 1) 新账号首条私聊带结构化附件（dataBase64）→ 不应被旧 st.owner 提前丢弃
  bot.onFrame(JSON.stringify({
    type: 'invoke',
    action: 'chat',
    welinkSessionId: 'WS-NEW',
    payload: {
      text: '帮我看看这张图',
      attachments: [{ type: 'image', name: 'first.png', dataBase64: PNG_BYTES.toString('base64') }],
      toolSessionId: 'TS-NEW',
      sendUserAccount: '00222222',
      messageId: 'm-switch-att-1',
    },
  }));
  await received;
  assert.equal(asked.length, 1, '换号后首条私聊必须成功提交');
  assert.equal(asked[0].attachments.length, 1, '换号后首条结构化附件绝不能被旧 st.owner 丢弃');
  assert.equal(bot.state().owner, 'b00222222', 'st.owner 同步更新为新账号');

  // 2) 陌生人发结构化附件 + 外链图片 → phone.receive() 严拒，100% 零下载
  bot.onFrame(JSON.stringify({
    type: 'invoke',
    action: 'chat',
    welinkSessionId: 'WS-EVIL',
    payload: {
      text: '冒充看图',
      imageUrl: 'https://img.example.com/evil.png',
      attachments: [{ type: 'image', name: 'evil.png', dataBase64: PNG_BYTES.toString('base64') }],
      toolSessionId: 'TS-EVIL',
      sendUserAccount: 'x99999999',
      messageId: 'm-switch-evil-1',
    },
  }));
  await received;
  assert.equal(asked.length, 1, '陌生人仍不得提交');
  assert.equal(fetchCalls.length, 0, '陌生人仍 100% 零下载');
});

test('P1-7.11 本人工号本身为 wx/lwx 外包前缀或其他单字母前缀时私聊照常放行，并拦截冒充', async () => {
  // 1) 本人即 wx1234567（桌面端 lwx1234567）：wx/WX/lwx/LWX 均照常放行；正式工号/裸数字/跨前缀均拦截
  const fWx = makeDmFixture({
    authStatus: { state: 'online', login: { ok: true, uid: 'wx1234567' } },
  });
  fWx.a.welinkAccounts = () => ({ client: { account: 'lwx1234567' }, cli: { account: 'wx1234567' }, mismatch: null });
  for (const [i, sender] of ['wx1234567', 'WX1234567', 'lwx1234567', 'LWX1234567'].entries()) {
    await fWx.phone.receive({ kind: 'direct', text: `wx本人-${i}`, sender, entry: 'direct:wx', messageId: `m-wx-ok-${i}` });
  }
  assert.deepEqual(fWx.asked, ['wx本人-0', 'wx本人-1', 'wx本人-2', 'wx本人-3'], '本人 wx/lwx 大小写与双写均必须照常放行');
  for (const [i, bad] of ['1234567', 'z1234567', 'm1234567', 'zwx1234567', 'wx7654321'].entries()) {
    await fWx.phone.receive({ kind: 'direct', text: `wx冒充-${i}`, sender: bad, entry: 'direct:wx', messageId: `m-wx-bad-${i}` });
  }
  assert.equal(fWx.asked.length, 4, '非本人裸数字、正式工号、其他三字母前缀均必须拦截');

  // 2) 本人即 lwx1234567（无桌面端线索）：lwx/LWX/wx/WX 均照常放行
  const fLwx = makeDmFixture({
    authStatus: { state: 'online', login: { ok: true, uid: 'lwx1234567' } },
  });
  for (const [i, sender] of ['lwx1234567', 'LWX1234567', 'wx1234567', 'WX1234567'].entries()) {
    await fLwx.phone.receive({ kind: 'direct', text: `lwx本人-${i}`, sender, entry: 'direct:lwx', messageId: `m-lwx-ok-${i}` });
  }
  assert.equal(fLwx.asked.length, 4, '本人 lwx 工号（含 wx 变体与大小写）必须照常放行');

  // 3) 其他单字母前缀（如 k00555666）：同字母大小写与裸 8 位放行，异前缀与 wx 外包拦截
  const fSingle = makeDmFixture({
    authStatus: { state: 'online', login: { ok: true, uid: 'k00555666' } },
  });
  fSingle.a.welinkAccounts = () => ({ client: { account: 'k00555666' }, cli: { account: 'k00555666' }, mismatch: null });
  for (const [i, sender] of ['k00555666', 'K00555666', '00555666'].entries()) {
    await fSingle.phone.receive({ kind: 'direct', text: `单字母本人-${i}`, sender, entry: 'direct:k', messageId: `m-k-ok-${i}` });
  }
  assert.equal(fSingle.asked.length, 3);
  for (const [i, bad] of ['z00555666', 'wx00555666', 'lwx00555666'].entries()) {
    await fSingle.phone.receive({ kind: 'direct', text: `单字母冒充-${i}`, sender: bad, entry: 'direct:k', messageId: `m-k-bad-${i}` });
  }
  assert.equal(fSingle.asked.length, 3);
});
