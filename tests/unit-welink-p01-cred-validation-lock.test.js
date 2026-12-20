'use strict';
// WeLink P0-1（2026-12-20）：
// 1) syncFromGlobal 同步前必须校验 credentials.json 完整性（JSON 合法 + 实机 schema 必含非空 uid/userToken/sign/nonce/timestamp），
//    坏凭据或仅删 credentials.json 留 autodiscover.json 时绝不覆盖健康副本（含 force:true）。
// 2) 副本内维护健康备份（.hub-welink-backup/credentials.json）：成功查询后刷新备份，副本续期写坏时自动回滚重试且不误关隔离；
//    退出登录 clear() 同步清理备份，用户目录始终一个字节不写。
// 3) welink-home 跨进程同步锁（.hub-welink-sync.lock）：回收死进程残锁，活锁不并发踩踏。
// 4) AuthKeeper + WelinkBlackboard + WelinkGate 跨进程单链续期：refreshable(TOUCH) 与 expired(auth login) 全程持原子 authBusy 租约，
//    持有者自身续期命令带 authBusyId 不自锁，其余进程并发续期/查询自动让路不互顶，续完即复核上线。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const H = require('../core/company-assistant/welink-home');
const W = require('../core/company-assistant/welink');
const { AuthKeeper } = require('../core/company-assistant/auth-keeper');
const { WelinkBlackboard } = require('../core/company-assistant/welink-blackboard');
const { WelinkGate } = require('../core/company-assistant/welink-gate');

const REAL_GOOD = {
  uid: 'u00100001',
  w3Account: '',
  userToken: 'tok-valid-1',
  refreshToken: 'ref-valid-1',
  sign: 'sig-abc123',
  nonce: 'non-456',
  timestamp: '1797710000',
  signature: 'hmac-789',
  expiresIn: 1800,
  refreshExpiresIn: 86400,
};

function makeTmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'welink-p01-'));
  t.after(() => {
    H.resetForTest();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function writeCred(dir, content, mtimeMs = Date.now()) {
  const cd = path.join(dir, '.welink-cli');
  fs.mkdirSync(cd, { recursive: true });
  const file = path.join(cd, 'credentials.json');
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  fs.utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
  return file;
}

test('P0-1.1 syncFromGlobal 拒绝空签名/缺字段/损坏 JSON/缺 credentials.json 覆盖健康副本（含 force:true）', t => {
  const root = makeTmp(t);
  const home = path.join(root, 'user'), iso = path.join(root, 'assistant', 'welink-home');
  const t0 = Date.now() - 60000;
  writeCred(home, REAL_GOOD, t0);
  fs.writeFileSync(path.join(home, '.welink-cli', 'autodiscover.json'), JSON.stringify({ server_domain: 'mail.example.invalid' }));
  assert.equal(H.syncFromGlobal({ iso, home }).synced, true);
  const isoCred = path.join(iso, '.welink-cli', 'credentials.json');
  const goodRaw = fs.readFileSync(isoCred, 'utf8');

  const LEGACY_NO_SIG = {
    uid: REAL_GOOD.uid,
    userToken: REAL_GOOD.userToken,
    refreshToken: REAL_GOOD.refreshToken,
    sign: REAL_GOOD.sign,
    nonce: REAL_GOOD.nonce,
    timestamp: REAL_GOOD.timestamp,
  };
  const badCases = [
    ['legacy-empty-sign-fields', { ...LEGACY_NO_SIG, sign: '', nonce: '', timestamp: '' }],
    ['empty-refreshToken', { ...REAL_GOOD, refreshToken: '' }],
    ['empty-signature-214b', { ...REAL_GOOD, signature: '' }],
    ['legacy-zero-timestamp', { ...LEGACY_NO_SIG, timestamp: 0 }],
    ['uid-only-fragment', { uid: 'u00100001' }],
    ['empty-userToken', { ...REAL_GOOD, userToken: '' }],
    ['empty-uid', { ...REAL_GOOD, uid: '', w3Account: '' }],
    ['truncated-json', '{"uid":"u00100001","userToken":'],
    ['empty-file', ''],
    ['empty-object', {}],
  ];
  let step = 1;
  for (const [label, payload] of badCases) {
    writeCred(home, payload, Date.now() + (step++) * 1000);
    for (const force of [false, true]) {
      const r = H.syncFromGlobal({ iso, home, force });
      assert.equal(r.synced, false, `${label} (force=${force}) 不得同步覆盖健康副本`);
      assert.equal(fs.readFileSync(isoCred, 'utf8'), goodRaw, `${label} (force=${force}) 健康副本必须完好`);
    }
  }

  // 模拟全局 credentials.json 在初检与复制之间被并发写坏（TOCTOU 窗口）：落盘临时副本二次校验必须拦住
  writeCred(home, REAL_GOOD, Date.now() + 99000);
  const origCopy = fs.copyFileSync;
  fs.copyFileSync = (src, dest, ...rest) => {
    if (String(src).endsWith('credentials.json')) {
      fs.writeFileSync(dest, JSON.stringify({ ...REAL_GOOD, sign: '', signature: '' }));
      return;
    }
    return origCopy.call(fs, src, dest, ...rest);
  };
  try {
    const rToctou = H.syncFromGlobal({ iso, home, force: true });
    assert.equal(rToctou.synced, false, '复制窗口内被写坏的凭据不得覆盖健康副本');
    assert.equal(fs.readFileSync(isoCred, 'utf8'), goodRaw);
  } finally { fs.copyFileSync = origCopy; }

  // 用户目录 credentials.json 被误删只剩 autodiscover.json：不得顺带把健康副本里的 credentials.json 删掉
  fs.rmSync(path.join(home, '.welink-cli', 'credentials.json'));
  const rMiss = H.syncFromGlobal({ iso, home, force: false });
  assert.equal(rMiss.synced, false);
  assert.equal(fs.readFileSync(isoCred, 'utf8'), goodRaw, '全局缺 credentials.json 时健康副本不得被删');
});

test('P0-1.2 副本续期写坏时自动从健康备份回滚重试且不关隔离；clear 同步清备份', async t => {
  const root = makeTmp(t);
  const home = path.join(root, 'user'), iso = path.join(root, 'assistant', 'welink-home');
  const env = { ...process.env, USERPROFILE: home, HOME: home };
  writeCred(home, REAL_GOOD, Date.now() - 60000);

  // 第一次成功：建立副本与健康备份
  let calls = 0;
  const r1 = await H.runIsolated(['im', 'query-recent-conversation'], { env, home: iso }, async (_args, opts) => {
    calls++;
    assert.equal(path.resolve(opts.env.USERPROFILE), path.resolve(iso));
    return { code: 0, stdout: '{"code":"0"}', stderr: '' };
  }, W.authFailed);
  assert.equal(r1.code, 0);
  assert.equal(calls, 1);

  // 模拟全局同时变坏（黄区 214B 空 signature 坏凭据）且第二次副本查询中 welink-cli 把副本凭据写坏并返回校验失败
  writeCred(home, { ...REAL_GOOD, signature: '', sign: '', nonce: '', timestamp: '' }, Date.now() + 5000);
  const isoCred = path.join(iso, '.welink-cli', 'credentials.json');
  let phase = 0;
  const r2 = await H.runIsolated(['im', 'query-recent-conversation'], { env, home: iso }, async (_args, opts) => {
    phase++;
    assert.equal(path.resolve(opts.env.USERPROFILE), path.resolve(iso), '全局坏凭据时不得切回用户目录');
    if (phase === 1) {
      fs.writeFileSync(isoCred, JSON.stringify({ ...REAL_GOOD, signature: '', sign: '', nonce: '', timestamp: '' }));
      return { code: 1, stdout: '', stderr: 'Error: Token refresh completed but verification failed: Response missing required fields (sign/nonce/timestamp).. Please run: welink-cli auth login' };
    }
    const restored = JSON.parse(fs.readFileSync(isoCred, 'utf8'));
    assert.equal(restored.signature, REAL_GOOD.signature, '重试前必须已从健康备份恢复完整 signature');
    return { code: 0, stdout: '{"code":"0","recovered":true}', stderr: '' };
  }, W.authFailed);
  assert.equal(r2.code, 0);
  assert.equal(phase, 2, '副本写坏后应自动回滚健康备份并重试一次成功');
  assert.equal(H.state().disabled, null, '绝不能把隔离永久关掉');

  // 显式退出登录 clear() 必须同时清掉健康备份
  H.clear(iso);
  assert.equal(fs.existsSync(path.join(iso, '.welink-cli')), false);
  assert.equal(fs.existsSync(path.join(iso, '.hub-welink-backup')), false);
});

test('P0-1.3 welink-home 跨进程同步锁：自动回收死进程残锁', t => {
  const root = makeTmp(t);
  const home = path.join(root, 'user'), iso = path.join(root, 'assistant', 'welink-home');
  writeCred(home, REAL_GOOD, Date.now() - 10000);
  fs.mkdirSync(iso, { recursive: true });
  const lockFile = path.join(iso, '.hub-welink-sync.lock');
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 99999999, at: Date.now() - 60000, expiresAt: Date.now() - 30000 }));
  const r = H.syncFromGlobal({ iso, home });
  assert.equal(r.synced, true, '死进程过期残锁应自动回收并完成同步');
  assert.equal(fs.existsSync(lockFile), false, '同步结束后必须释放锁文件');
});

test('P0-1.4 跨进程单链续期：refreshable(TOUCH) 与 expired(login) 持原子 authBusy 租约不自锁、并发进程让路不双发', async t => {
  const root = makeTmp(t);
  let now = Date.parse('2026-12-20T09:00:00+08:00');
  const tick = ms => new Promise(r => setTimeout(r, ms));

  // 进程 A 与进程 B 共享同一个数据目录的 WelinkBlackboard（不同 PID）
  const boardA = new WelinkBlackboard({ dataDir: root, now: () => now, isAlive: () => true, sleep: () => tick(2) });
  const boardB = new WelinkBlackboard({ dataDir: root, now: () => now, isAlive: () => true, sleep: () => tick(2) });
  const advSleep = ms => { now += Math.min(Number(ms) || 1, 3500); return tick(2); };
  const gateA = new WelinkGate({ blackboard: boardA, now: () => now, sleep: advSleep });
  const gateB = new WelinkGate({ blackboard: boardB, now: () => now, sleep: advSleep });
  t.after(() => { gateA.flush(); gateB.flush(); });

  let tokenState = 'refreshable';
  let touchCount = 0;
  let releaseTouch;
  const touchEntered = new Promise(res => { releaseTouch = res; });
  let finishTouch;
  const touchGate = new Promise(res => { finishTouch = res; });
  t.after(() => finishTouch());

  const makeMockAssistant = (board, gate, label) => {
    const a = {
      blackboard: board,
      now: () => now,
      authLockWaitMs: 4000,
      authLockPollMs: 10,
      read: () => ({}),
      write: () => {},
      changed: () => {},
      publish: () => true,
      refresh: async () => {},
      rawWelink: (args, opts = {}) => gate.run(args, async () => {
        if (args[0] === 'auth' && args[1] === 'status') {
          if (tokenState === 'refreshable') return { code: 0, stdout: 'UID: u00100001\nUser Token: EXPIRED\nHint: Token will auto-refresh on next command.\n', stderr: '' };
          return { code: 0, stdout: 'UID: u00100001\nUser Token: valid (expires in 28m)\n', stderr: '' };
        }
        if (args[0] === 'im' && args[1] === 'query-recent-conversation') {
          touchCount++;
          releaseTouch(label);
          await touchGate;
          tokenState = 'online';
          return { code: 0, stdout: '{"code":"0"}', stderr: '' };
        }
        return { code: 0, stdout: '{"code":"0"}', stderr: '' };
      }, { ...opts, caller: 'assistant' }),
    };
    return a;
  };

  const aA = makeMockAssistant(boardA, gateA, 'A');
  const aB = makeMockAssistant(boardB, gateB, 'B');
  const keeperA = new AuthKeeper(aA);
  const keeperB = new AuthKeeper(aB);
  t.after(() => { keeperA.close(); keeperB.close(); });

  // A 先进入 refreshable TOUCH（持 authBusyId 租约，自身不死锁）
  const pA = keeperA.check({ force: true, refresh: false });
  await touchEntered;
  assert.ok(boardA.read().authBusy, 'TOUCH 续期期间黑板必须持有 authBusy 租约');

  // 此时 B 同时触发续期 + 另有普通查询经过 gateB：B 绝不能再发第二次 TOUCH，且普通查询让路等待
  let queryRanWhileBusy = false;
  const pB = keeperB.check({ force: true, refresh: false });
  const pQueryB = gateB.run(['im', 'query-history-message'], async () => {
    if (boardB.read().authBusy) queryRanWhileBusy = true;
    return { code: 0, stdout: '{"code":"0"}', stderr: '' };
  }, { caller: 'welink-ro' });

  await tick(40);
  assert.equal(touchCount, 1, 'A 正在续期时 B 绝不能并发触发第二次 TOUCH 续期');

  // 放行 A 的 TOUCH 完成
  finishTouch();
  const [stA, stB, qB] = await Promise.all([pA, pB, pQueryB]);
  assert.equal(stA.state, 'online');
  assert.equal(stB.state, 'online', 'B 等待 A 续期完成后复核一次即上线');
  assert.equal(touchCount, 1, '整个双进程续期只跑了 1 次 TOUCH（单链续期）');
  assert.equal(queryRanWhileBusy, false, '普通查询在 authBusy 期间必须让路');
  assert.equal(qB.code, 0);
  assert.equal(boardA.read().authBusy, null, '续期完成后必须释放 authBusy');
});

test('P0-1.5 跨进程单链续期（expired → auth login）：并发进程等待并复核上线，不双发 auth login、不涨 scanAttempts', async t => {
  const root = makeTmp(t);
  let now = Date.parse('2026-12-20T09:10:00+08:00');
  const tick = ms => new Promise(r => setTimeout(r, ms));
  const boardA = new WelinkBlackboard({ dataDir: root, now: () => now, isAlive: () => true, sleep: () => tick(2) });
  const boardB = new WelinkBlackboard({ dataDir: root, now: () => now, isAlive: () => true, sleep: () => tick(2) });
  const advSleep = ms => { now += Math.min(Number(ms) || 1, 3500); return tick(2); };
  const gateA = new WelinkGate({ blackboard: boardA, now: () => now, sleep: advSleep });
  const gateB = new WelinkGate({ blackboard: boardB, now: () => now, sleep: advSleep });
  t.after(() => { gateA.flush(); gateB.flush(); });

  let loggedIn = false, loginCount = 0;
  let onLoginEnter; const loginEntered = new Promise(r => { onLoginEnter = r; });
  let finishLogin; const loginGate = new Promise(r => { finishLogin = r; });
  t.after(() => finishLogin());

  const makeA = (board, gate) => ({
    blackboard: board, now: () => now, authLockWaitMs: 4000, authLockPollMs: 10,
    read: () => ({}), write: () => {}, changed: () => {}, publish: () => true, refresh: async () => {},
    rawWelink: (args, opts = {}) => gate.run(args, async () => {
      if (args[0] === 'auth' && args[1] === 'status') {
        return loggedIn
          ? { code: 0, stdout: 'UID: u00100001\nUser Token: valid (expires in 28m)\n', stderr: '' }
          : { code: 0, stdout: 'Credentials:\n  Status:       not authenticated\n', stderr: '' };
      }
      if (args[0] === 'auth' && args[1] === 'login') {
        loginCount++; onLoginEnter();
        await loginGate;
        loggedIn = true;
        return { code: 0, stdout: 'Login success\n', stderr: '' };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    }, { ...opts, caller: 'assistant' }),
  });

  const kA = new AuthKeeper(makeA(boardA, gateA));
  const kB = new AuthKeeper(makeA(boardB, gateB));
  t.after(() => { kA.close(); kB.close(); });

  // 模拟真实双进程竞态：A 和 B 几乎同时先拿到 not authenticated，随后都要进 auth login
  const knownExpired = { code: 0, stdout: 'Credentials:\n  Status:       not authenticated\n', stderr: '' };
  const pA = kA.check({ force: true, known: knownExpired, refresh: false });
  await loginEntered;
  assert.ok(boardA.read().authBusy, 'auth login 期间必须持 authBusy');
  const pB = kB.check({ force: true, known: knownExpired, refresh: false });
  await tick(40);
  assert.equal(loginCount, 1, '并发进程 B 不得重复发起 auth login');
  finishLogin();
  const [sA, sB] = await Promise.all([pA, pB]);
  assert.equal(sA.state, 'online');
  assert.equal(sB.state, 'online');
  assert.equal(sB.scanAttempts, 0);
  assert.equal(loginCount, 1, '双进程同见过期，也只能发起 1 次 auth login（旧代码会发起 2 次互顶）');
  assert.equal(boardA.read().authBusy, null);
});

test('P0-1.6 同进程同 gate 队头无死锁：普通查询排在续期租约前等待 authBusy，不卡住持有 authBusyId 的 TOUCH', async t => {
  const root = makeTmp(t);
  let now = Date.parse('2026-12-20T09:20:00+08:00');
  const tick = ms => new Promise(r => setTimeout(r, ms));
  const board = new WelinkBlackboard({ dataDir: root, now: () => now, isAlive: () => true, sleep: () => tick(2) });
  // 模拟 gate 每次 deferred 等待按真实时间推演 now；若发生队头死锁，会空转到 150s 租约过期才解锁
  const gate = new WelinkGate({ blackboard: board, now: () => now, sleep: ms => { now += Number(ms) || 1; return tick(2); } });
  t.after(() => gate.flush());

  let tokenState = 'refreshable';
  let touchAt = 0;
  let phoneStartedAt = 0;
  let phoneFinishedAt = 0;
  const t0 = now;

  // 制造场景：AuthKeeper 刚拿到 refreshable 并认领 authBusy，此时同一 gate 上抢先排入一条普通查询（无 authBusyId）
  // 正常应：普通查询让路等待 authBusy，持有 authBusyId 的 TOUCH 绕过本进程 FIFO 队列立刻完成并释放租约，耗时远小于 150s。
  let frontQueued = false;
  let phonePromise = null;
  const origClaim = board.claimAuthBusyAsync.bind(board);
  board.claimAuthBusyAsync = async (...args) => {
    const res = await origClaim(...args);
    if (res.ok && !frontQueued) {
      frontQueued = true;
      phoneStartedAt = now;
      phonePromise = gate.run(['im', 'query-history-message'], async () => {
        phoneFinishedAt = now;
        return { code: 0, stdout: '{"code":"0"}', stderr: '' };
      }, { caller: 'phone', priority: 'phone' });
      // 让 drain() 立刻拿到这条普通查询并进入 authBlocked 等待态
      await tick(10);
    }
    return res;
  };

  const keeper = new AuthKeeper({
    blackboard: board, now: () => now, authLockWaitMs: 3000, authLockPollMs: 10,
    read: () => ({}), write: () => {}, changed: () => {}, publish: () => true, refresh: async () => {},
    rawWelink: (args, opts = {}) => gate.run(args, async () => {
      if (args[0] === 'auth' && args[1] === 'status') {
        return tokenState === 'refreshable'
          ? { code: 0, stdout: 'UID: u00100001\nUser Token: EXPIRED\nHint: Token will auto-refresh on next command.\n', stderr: '' }
          : { code: 0, stdout: 'UID: u00100001\nUser Token: valid (expires in 28m)\n', stderr: '' };
      }
      if (args[0] === 'im' && args[1] === 'query-recent-conversation') {
        touchAt = now;
        tokenState = 'online';
        return { code: 0, stdout: '{"code":"0"}', stderr: '' };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    }, { ...opts, caller: 'assistant' }),
  });
  t.after(() => keeper.close());

  const st = await keeper.check({ force: true, refresh: false });
  assert.ok(phonePromise, '普通查询必须已排入同 gate 队列');
  const phoneRes = await phonePromise;
  assert.equal(st.state, 'online');
  assert.equal(phoneRes.code, 0);
  assert.ok(touchAt - t0 < 30000, `持有 authBusyId 的 TOUCH 不得卡到 150s 租约过期（实际耗时 ${touchAt - t0}ms）`);
  assert.ok(phoneFinishedAt >= touchAt && phoneFinishedAt >= phoneStartedAt, '普通查询在续期释放后完成');
  assert.equal(board.read().authBusy, null);
});

test('P0-1.7 releaseAuthBusy 写失败时重试，全部失败返回 false 绝不假报成功', t => {
  const root = makeTmp(t);
  const board = new WelinkBlackboard({ dataDir: root, isAlive: () => true, retrySleepSync: () => {} });

  // 第 1 次写失败、第 2 次成功：必须重试并真正清掉 authBusy
  const c1 = board.claimAuthBusy('assistant', ['auth', 'login'], { ttlMs: 150000 });
  assert.equal(c1.ok, true);
  const realWrite = board.atomicWrite.bind(board);
  let writes = 0;
  board.atomicWrite = state => {
    writes += 1;
    if (writes === 1) { board.lastIoFailure = { operation: 'rename', code: 'EBUSY' }; return false; }
    return realWrite(state);
  };
  assert.equal(board.releaseAuthBusy(c1.id), true);
  assert.equal(writes, 2, '第 1 次写失败后必须重试第 2 次');
  assert.equal(board.read().authBusy, null, '重试成功后黑板 authBusy 必须为 null');

  // 全部 4 次写失败：必须返回 false（旧代码返回 true 并留 150s 僵锁）
  board.atomicWrite = realWrite;
  const c2 = board.claimAuthBusy('assistant', ['auth', 'login'], { ttlMs: 150000 });
  assert.equal(c2.ok, true);
  let failWrites = 0;
  board.atomicWrite = () => { failWrites += 1; board.lastIoFailure = { operation: 'rename', code: 'EPERM' }; return false; };
  assert.equal(board.releaseAuthBusy(c2.id), false, '4 次写全部失败必须返回 false');
  assert.equal(failWrites, 4);
  assert.equal(board.read().authBusy?.id, c2.id, '写失败时租约仍在磁盘，调用方不应被误导为已释放');
});

test('P0-1.8 退出登录：disable() 之后且同步锁被占时仍强清隔离副本与健康备份', t => {
  const root = makeTmp(t);
  const home = path.join(root, 'user'), iso = path.join(root, 'assistant', 'welink-home');
  writeCred(home, REAL_GOOD, Date.now() - 10000);
  assert.equal(H.syncFromGlobal({ iso, home }).synced, true);
  H.saveGoodBackup(iso);
  assert.equal(fs.existsSync(path.join(iso, '.welink-cli', 'credentials.json')), true);
  assert.equal(fs.existsSync(path.join(iso, '.hub-welink-backup', 'credentials.json')), true);

  // 模拟隔离已关闭 + 活跃同步锁被占着（configure 接收助理目录，内部拼 welink-home）
  H.configure({ dir: path.join(root, 'assistant') });
  H.disable('simulated bind');
  const lockFile = path.join(iso, '.hub-welink-sync.lock');
  fs.writeFileSync(lockFile, JSON.stringify({ id: 'other', pid: process.pid, at: Date.now(), expiresAt: Date.now() + 60000 }));

  // 通过 prepare(['auth', 'logout']) 走生产退出链路（先以短等待测 clear 强清，再测 prepare 命中 configuredDir）
  const rClear = H.clear(iso, { waitMs: 80 });
  assert.equal(rClear.cleared, true);
  assert.equal(rClear.forced, true, '锁超时后必须走强清');
  assert.equal(fs.existsSync(path.join(iso, '.welink-cli')), false);
  assert.equal(fs.existsSync(path.join(iso, '.hub-welink-backup')), false);

  // 重建后再经 prepare(['auth', 'logout']) 验证 disable() 下不会跳过清除
  fs.rmSync(lockFile, { force: true });
  assert.equal(H.syncFromGlobal({ iso, home, force: true }).synced, true);
  H.saveGoodBackup(iso);
  const plan = H.prepare(['auth', 'logout'], { env: { ...process.env, USERPROFILE: home, HOME: home }, allowSetup: true });
  plan.after({ code: 0, stdout: 'Logged out', stderr: '' });
  assert.equal(fs.existsSync(path.join(iso, '.welink-cli')), false, 'disable() 后 logout 仍必须清除隔离凭据');
  assert.equal(fs.existsSync(path.join(iso, '.hub-welink-backup')), false, 'disable() 后 logout 仍必须清除健康备份');
});

test('P0-1.9 withSyncLock 遇过期残锁且 unlinkSync 持续 EPERM 时按时限退出，绝不死循环', t => {
  const root = makeTmp(t);
  const home = path.join(root, 'user'), iso = path.join(root, 'assistant', 'welink-home');
  writeCred(home, REAL_GOOD, Date.now() - 10000);
  fs.mkdirSync(iso, { recursive: true });
  const lockFile = path.join(iso, '.hub-welink-sync.lock');
  fs.writeFileSync(lockFile, JSON.stringify({ id: 'dead', pid: 99999999, at: Date.now() - 60000, expiresAt: Date.now() - 30000 }));

  const origUnlink = fs.unlinkSync;
  fs.unlinkSync = (p, ...rest) => {
    if (path.resolve(String(p)) === path.resolve(lockFile)) {
      throw Object.assign(new Error('EPERM simulated'), { code: 'EPERM' });
    }
    return origUnlink.call(fs, p, ...rest);
  };
  t.after(() => { fs.unlinkSync = origUnlink; });

  const start = Date.now();
  const r = H.syncFromGlobal({ iso, home, waitMs: 120 });
  const elapsed = Date.now() - start;
  assert.equal(r.synced, false);
  assert.equal(r.reason, 'sync-busy', '无法删除过期锁时应按 sync-busy 退出');
  assert.ok(elapsed < 1500, `必须在时限附近退出而非死循环（实际 ${elapsed}ms）`);
});

test('P0-1.10 黑板不可写绝不双发 auth login；锁短暂争用不误报同行续期；needs-scan 让路不被覆写', async t => {
  const root = makeTmp(t);
  const now = Date.parse('2026-12-20T09:30:00+08:00');
  const tick = ms => new Promise(r => setTimeout(r, ms));

  // A) 黑板只读/写失败（EACCES）：claimAuthBusyAsync 返回 unavailable，绝不放行并发 auth login
  const roBoard = new WelinkBlackboard({ dataDir: path.join(root, 'ro'), now: () => now, isAlive: () => true, sleep: () => tick(2) });
  roBoard.atomicWrite = () => { roBoard.lastIoFailure = { operation: 'write', code: 'EACCES' }; return false; };
  const roClaim = await roBoard.claimAuthBusyAsync('assistant', ['auth', 'login'], { waitMs: 200 });
  assert.equal(roClaim.ok, false, '黑板不可写不得返回 ok:true');
  assert.equal(roClaim.unavailable, true);

  let roLoginCalls = 0;
  const makeRoKeeper = () => new AuthKeeper({
    blackboard: roBoard, now: () => now, authLockAcquireWaitMs: 200,
    read: () => ({}), write: () => {}, changed: () => {}, publish: () => true, refresh: async () => {},
    rawWelink: async args => {
      if (args[0] === 'auth' && args[1] === 'login') roLoginCalls += 1;
      return { code: 0, stdout: 'Credentials:\n  Status:       not authenticated\n', stderr: '' };
    },
  });
  const rk1 = makeRoKeeper(), rk2 = makeRoKeeper();
  t.after(() => { rk1.close(); rk2.close(); });
  const knownExpired = { code: 0, stdout: 'Credentials:\n  Status:       not authenticated\n', stderr: '' };
  await Promise.all([
    rk1.check({ force: true, known: knownExpired, refresh: false }),
    rk2.check({ force: true, known: knownExpired, refresh: false }),
  ]);
  assert.equal(roLoginCalls, 0, '黑板不可写时两进程均不得并发启动 auth login');

  // B) 另一条普通查询短暂持 welink-blackboard.lock（200ms）：claimAuthBusyAsync 异步等待后成功认领
  const liveBoard = new WelinkBlackboard({ dataDir: path.join(root, 'live'), isAlive: () => true });
  const held = liveBoard.tryAcquire('welink-ro', ['im', 'query-history-message']);
  assert.ok(held && !held.unavailable);
  setTimeout(() => liveBoard.release(held), 180);
  const waitedClaim = await liveBoard.claimAuthBusyAsync('assistant', ['auth', 'login'], { waitMs: 2000 });
  assert.equal(waitedClaim.ok, true, '短暂锁争用后应成功认领，不应误判同行续期');
  assert.ok(waitedClaim.id);
  liveBoard.releaseAuthBusy(waitedClaim.id);

  // C) 界面已在 needs-scan 时遇同行续期让路且仍未上线：不得把 needs-scan 覆写回 unknown
  const peerClaim = liveBoard.claimAuthBusy('assistant', ['auth', 'login'], { ttlMs: 150000 });
  assert.equal(peerClaim.ok, true);
  t.after(() => liveBoard.releaseAuthBusy(peerClaim.id));
  const scanKeeper = new AuthKeeper({
    blackboard: liveBoard, now: () => now, authLockWaitMs: 60, authLockPollMs: 10,
    read: () => ({ state: 'needs-scan', scanAttempts: 2, lastAttemptAt: now - 31 * 60000 }),
    write: () => {}, changed: () => {}, publish: () => true, refresh: async () => {},
    rawWelink: async () => ({ code: 0, stdout: 'Credentials:\n  Status:       not authenticated\n', stderr: '' }),
  });
  t.after(() => scanKeeper.close());
  const stScan = await scanKeeper.check({ force: true, known: knownExpired, refresh: false });
  assert.equal(stScan.state, 'needs-scan', '同行续期让路后仍未登录时必须保留 needs-scan 提示');
});

test('P0-1.11 退出登录删除凭据或备份遇 EBUSY：各自独立尝试、明确报错、且后续绝不从残留备份恢复旧凭据', async t => {
  for (const lockTarget of ['.welink-cli', '.hub-welink-backup']) {
    H.resetForTest();
    const root = makeTmp(t);
    const home = path.join(root, 'user'), iso = path.join(root, 'assistant', 'welink-home');
    const env = { ...process.env, USERPROFILE: home, HOME: home };
    writeCred(home, REAL_GOOD, Date.now() - 10000);
    assert.equal(H.syncFromGlobal({ iso, home }).synced, true);
    H.saveGoodBackup(iso);

    const lockedDir = path.resolve(path.join(iso, lockTarget));
    const siblingDir = path.resolve(path.join(iso, lockTarget === '.welink-cli' ? '.hub-welink-backup' : '.welink-cli'));
    const origRm = fs.rmSync;
    let keepLocked = true;
    fs.rmSync = (p, ...rest) => {
      if (keepLocked && path.resolve(String(p)) === lockedDir) {
        throw Object.assign(new Error('EBUSY simulated'), { code: 'EBUSY' });
      }
      return origRm.call(fs, p, ...rest);
    };
    try {
      // 模拟 welink-cli auth logout 已删用户目录全局凭据并退出 0，但隔离目录清理遇 EBUSY
      await assert.rejects(
        () => H.runIsolated(['auth', 'logout'], { env, home: iso, allowSetup: true }, async () => {
          origRm.call(fs, path.join(home, '.welink-cli'), { recursive: true, force: true });
          return { code: 0, stdout: 'Logged out', stderr: '' };
        }, W.authFailed),
        err => err?.code === 'WELINK_LOGOUT_CLEANUP_FAILED',
        `${lockTarget} EBUSY 时 logout 必须明确失败，不得假报成功`
      );
      assert.equal(fs.existsSync(siblingDir), false, `${lockTarget} 被占时另一目录仍须独立清除`);

      // 下一次准备查询（锁仍在）：绝不可从残留副本或备份恢复旧凭据
      const pLocked = H.prepare(['im', 'query-recent-conversation'], { env, iso });
      assert.equal(pLocked.isolated, false, `${lockTarget} 仍被占时不得复用旧隔离凭据`);

      // 锁解除后下一次准备查询：自动补清残留目录，且同样不恢复旧凭据
      keepLocked = false;
      const pAfter = H.prepare(['im', 'query-recent-conversation'], { env, iso });
      assert.equal(pAfter.isolated, false, `${lockTarget} 解锁后仍不得恢复旧凭据`);
      assert.equal(fs.existsSync(lockedDir), false, `${lockTarget} 解锁后须被补清`);
    } finally {
      fs.rmSync = origRm;
    }
  }
});

test('P0-1.12 黑板读取故障不假释、不覆盖存活租约（EBUSY 重试释放 + EACCES 拒认领）', async t => {
  const root = makeTmp(t);
  let now = Date.parse('2026-12-20T09:40:00+08:00');
  const tick = ms => new Promise(r => setTimeout(r, ms));

  // A) releaseAuthBusy 首次读取黑板报 EBUSY：不得误判 alreadyGone 返回 true，须重试并真正清掉租约
  const boardA = new WelinkBlackboard({ dataDir: root, now: () => now, isAlive: () => true, retrySleepSync: () => {} });
  const c1 = boardA.claimAuthBusy('assistant', ['auth', 'login'], { ttlMs: 150000 });
  assert.equal(c1.ok, true);
  let readCalls = 0;
  const fakeFsA = {
    ...fs,
    readFileSync(p, ...rest) {
      if (path.resolve(String(p)) === path.resolve(boardA.file)) {
        readCalls += 1;
        if (readCalls === 1) throw Object.assign(new Error('EBUSY read'), { code: 'EBUSY' });
      }
      return fs.readFileSync(p, ...rest);
    },
  };
  boardA.fs = fakeFsA;
  assert.equal(boardA.releaseAuthBusy(c1.id), true, '第 1 次读 EBUSY 后第 2 次重试应成功释放');
  assert.ok(readCalls >= 2, `至少读取 2 次才允许释放（实际 ${readCalls} 次）`);
  boardA.fs = fs;
  assert.equal(boardA.read().authBusy, null, '重试释放后黑板租约必须为 null');

  // 持续读取 EBUSY：releaseAuthBusy 必须返回 false
  const c2 = boardA.claimAuthBusy('assistant', ['auth', 'login'], { ttlMs: 150000 });
  assert.equal(c2.ok, true);
  boardA.fs = {
    ...fs,
    readFileSync(p, ...rest) {
      if (path.resolve(String(p)) === path.resolve(boardA.file)) throw Object.assign(new Error('EBUSY read'), { code: 'EBUSY' });
      return fs.readFileSync(p, ...rest);
    },
  };
  assert.equal(boardA.releaseAuthBusy(c2.id), false, '持续读取 EBUSY 时不得假报释放成功');
  boardA.fs = fs;
  assert.equal(boardA.read().authBusy?.id, c2.id, '读取失败期间原租约必须仍在磁盘');

  // B) 第二个实例读状态文件持续 EACCES（但目录可写）：claimAuthBusyAsync 必须返回 unavailable，绝不覆盖 c2 存活租约
  const fakeFsB = {
    ...fs,
    readFileSync(p, ...rest) {
      if (path.resolve(String(p)) === path.resolve(boardA.file)) throw Object.assign(new Error('EACCES read'), { code: 'EACCES' });
      return fs.readFileSync(p, ...rest);
    },
  };
  const boardB = new WelinkBlackboard({ dataDir: root, fsModule: fakeFsB, now: () => now, isAlive: () => true, sleep: () => tick(2), retrySleepSync: () => {} });
  const claimB = await boardB.claimAuthBusyAsync('assistant', ['auth', 'login'], { waitMs: 300 });
  assert.equal(claimB.ok, false, '状态文件不可读时绝不可返回 ok:true');
  assert.equal(claimB.unavailable, true);
  assert.equal(boardA.read().authBusy?.id, c2.id, '不可读实例绝不得覆盖原有存活租约');
  boardA.releaseAuthBusy(c2.id);
});

test('P0-1.13 已有 needs-scan 时同行续期后复核超时或返回过渡输出，绝不覆写为 unknown', async t => {
  const root = makeTmp(t);
  const now = Date.parse('2026-12-20T09:50:00+08:00');
  const board = new WelinkBlackboard({ dataDir: root, now: () => now, isAlive: () => true });
  const peerClaim = board.claimAuthBusy('assistant', ['auth', 'login'], { ttlMs: 150000 });
  assert.equal(peerClaim.ok, true);
  t.after(() => board.releaseAuthBusy(peerClaim.id));

  const cases = [
    ['expired + 复核超时抛错',
      { code: 0, stdout: 'Credentials:\n  Status:       not authenticated\n', stderr: '' },
      async () => { throw Object.assign(new Error('timed out'), { code: 'WELINK_TIMEOUT' }); }],
    ['refreshable + 复核超时抛错',
      { code: 0, stdout: 'UID: u00100001\nUser Token: EXPIRED\nHint: Token will auto-refresh on next command.\n', stderr: '' },
      async () => { throw Object.assign(new Error('timed out'), { code: 'WELINK_TIMEOUT' }); }],
    ['refreshable + 复核仅返回过渡进度输出',
      { code: 0, stdout: 'UID: u00100001\nUser Token: EXPIRED\nHint: Token will auto-refresh on next command.\n', stderr: '' },
      async () => ({ code: 0, stdout: 'Token refresh complete\n', stderr: '' })],
    ['refreshable + 复核非零退出码',
      { code: 0, stdout: 'UID: u00100001\nUser Token: EXPIRED\nHint: Token will auto-refresh on next command.\n', stderr: '' },
      async () => ({ code: 1, stdout: '', stderr: 'network timeout' })],
  ];

  for (const [label, known, rawWelink] of cases) {
    const keeper = new AuthKeeper({
      blackboard: board, now: () => now, authLockWaitMs: 30, authLockPollMs: 10,
      read: () => ({ state: 'needs-scan', scanAttempts: 2, lastAttemptAt: now - 31 * 60000 }),
      write: () => {}, changed: () => {}, publish: () => true, refresh: async () => {},
      rawWelink,
    });
    t.after(() => keeper.close());
    const st = await keeper.check({ force: true, known, refresh: false });
    assert.equal(st.state, 'needs-scan', `${label} 必须保留 needs-scan 状态`);
  }
});

test('P0-1.14 仅同步邮箱配置不解除退出墓碑；普通黑板更新读失败不覆盖存活租约', async t => {
  // A) R3 P1-1：全局留 autodiscover.json、退出时备份 EBUSY → 之后邮箱初始化/失败登录触发 force 同步 → 不得清除退出墓碑或恢复旧凭据
  const root = makeTmp(t);
  const home = path.join(root, 'user'), iso = path.join(root, 'assistant', 'welink-home');
  const env = { ...process.env, USERPROFILE: home, HOME: home };
  writeCred(home, REAL_GOOD, Date.now() - 10000);
  fs.writeFileSync(path.join(home, '.welink-cli', 'autodiscover.json'), JSON.stringify({ server_domain: 'mail.example.invalid' }));
  assert.equal(H.syncFromGlobal({ iso, home }).synced, true);
  H.saveGoodBackup(iso);

  const bakDir = path.resolve(path.join(iso, '.hub-welink-backup'));
  const origRm = fs.rmSync;
  let lockBak = true;
  fs.rmSync = (p, ...rest) => {
    if (lockBak && path.resolve(String(p)) === bakDir) throw Object.assign(new Error('EBUSY bak'), { code: 'EBUSY' });
    return origRm.call(fs, p, ...rest);
  };
  try {
    await assert.rejects(
      () => H.runIsolated(['auth', 'logout'], { env, home: iso, allowSetup: true }, async () => {
        // 只删 credentials.json，保留 autodiscover.json（真实场景）
        origRm.call(fs, path.join(home, '.welink-cli', 'credentials.json'), { force: true });
        return { code: 0, stdout: 'Logged out', stderr: '' };
      }, W.authFailed),
      err => err?.code === 'WELINK_LOGOUT_CLEANUP_FAILED'
    );
    lockBak = false;
    // 邮箱初始化 / 失败登录触发 force 同步（全局仅剩 autodiscover.json，无有效凭据）
    H.syncFromGlobal({ iso, home, force: true });
    assert.equal(fs.existsSync(path.join(iso, '.hub-welink-logged-out')), true, '无有效凭据同步绝不得清除退出墓碑');
    // 下一次准备查询：绝不能从残留备份恢复旧凭据
    const plan = H.prepare(['im', 'query-recent-conversation'], { env, iso });
    assert.equal(plan.isolated, false, '同步邮箱配置后绝不得恢复退出前的旧凭据');
    assert.equal(fs.existsSync(path.join(iso, '.welink-cli', 'credentials.json')), false);
  } finally { fs.rmSync = origRm; }

  // B) R3 P1-2：普通黑板更新（setAuth / announceCli / record）遇 1 次读取 EBUSY 时拒绝写入，绝不抹掉现有存活租约
  const now = Date.parse('2026-12-20T10:00:00+08:00');
  const board = new WelinkBlackboard({ dataDir: path.join(root, 'bb'), now: () => now, isAlive: () => true });
  const held = board.claimAuthBusy('assistant', ['auth', 'login'], { ttlMs: 150000 });
  assert.equal(held.ok, true);

  for (const [label, fn] of [
    ['setAuth', () => board.setAuth({ state: 'unknown' })],
    ['announceCli', () => board.announceCli({ path: 'welink-cli', source: 'path', version: '1.0.20' })],
    ['record', () => board.record({ caller: 'assistant', args: ['auth', 'status'], durationMs: 10, status: 'ok' })],
  ]) {
    let injected = false;
    board.fs = {
      ...fs,
      readFileSync(p, ...rest) {
        if (!injected && path.resolve(String(p)) === path.resolve(board.file)) {
          injected = true;
          throw Object.assign(new Error('EBUSY read'), { code: 'EBUSY' });
        }
        return fs.readFileSync(p, ...rest);
      },
    };
    assert.equal(fn(), false, `${label} 遇读取 EBUSY 必须拒写`);
    board.fs = fs;
    assert.equal(board.read().authBusy?.id, held.id, `${label} 读取故障不得抹掉已有存活租约`);
  }
  const second = board.claimAuthBusy('assistant', ['auth', 'login'], { ttlMs: 150000 });
  assert.equal(second.ok, false, '原租约完整保留，第二次认领必须被拒');
  board.releaseAuthBusy(held.id);
});

test('P0-1.15 #3319 跨版本兼容（含绿区 1.0.20 真实空 sign/nonce/timestamp 形态）、拒令牌元数据伪装与严格日志去重', t => {
  const root = makeTmp(t);
  const home = path.join(root, 'user'), iso = path.join(root, 'assistant', 'welink-home');
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...args) => { warns.push(args.join(' ')); };
  t.after(() => { console.warn = origWarn; });

  // 1) 绿区真机 welink-cli 1.0.20 健康登录真实形态：signature + signTokenBinding 非空，sign/nonce/timestamp/w3Account 均为空串 ""
  const live1020 = {
    uid: 'u00100001',
    w3Account: '',
    userToken: 'SECRET_UT_1020',
    refreshToken: 'SECRET_RT_1020',
    expiresIn: 7200,
    refreshExpiresIn: 86400,
    tokenFetchedAt: '2026-12-20T06:00:00Z',
    refreshTokenFetchedAt: '2026-12-20T06:00:00Z',
    sign: '',
    nonce: '',
    timestamp: '',
    signature: 'SECRET_SIG_1020',
    signTokenBinding: 'SECRET_BIND_1020',
  };
  const p1020 = writeCred(home, live1020, Date.now() + 1000);
  assert.equal(H.inspectCredentials(p1020).ok, true, '绿区 1.0.20 真实健康形态（空 sign/nonce/timestamp + 非空 signature）必须判 ok');
  assert.equal(H.syncFromGlobal({ iso, home, force: true }).synced, true, '绿区 1.0.20 真实健康形态必须正常同步');

  // 2) 各历史/未来版本次要字段缺失与改名变体（含单独缺 refreshToken）
  const variants = [
    ['missing-nonce', { uid: 'u00100001', userToken: 'SECRET_TOK_1', refreshToken: 'SECRET_REF_1', sign: 'SECRET_SIGN_1', timestamp: 1797600000000, signature: 'SECRET_SIG_1' }],
    ['missing-refreshToken', { uid: 'u00100001', userToken: 'SECRET_TOK_R', signature: 'SECRET_SIG_R', sign: '', nonce: '', timestamp: '' }],
    ['missing-signature-key', { uid: 'u00100001', userToken: 'SECRET_TOK_2', refreshToken: 'SECRET_REF_2', sign: 'SECRET_SIGN_2', nonce: 'SECRET_N_2', timestamp: 1797600000000 }],
    ['missing-sign-triplet', { uid: 'u00100001', userToken: 'SECRET_TOK_3', refreshToken: 'SECRET_REF_3' }],
    ['renamed-accessToken', { uid: 'u00100001', accessToken: 'SECRET_ACCESS_4', extraV2: 'hello' }],
  ];
  let step = 2;
  for (const [label, payload] of variants) {
    const p = writeCred(home, payload, Date.now() + (step++) * 1000);
    assert.equal(H.inspectCredentials(p).ok, true, `${label} 必须判 ok，不得误杀有效登录`);
    assert.equal(H.syncFromGlobal({ iso, home, force: true }).synced, true, `${label} 必须正常同步进隔离副本`);
  }

  // 3) 严格日志去重与保密：连续 3 次同步同一份缺 nonce 的凭据，最多只打印 1 次警告且绝不泄露任何值/uid/时间戳
  warns.length = 0;
  H.resetForTest();
  const pDedup = writeCred(home, { uid: 'u00100001', userToken: 'SECRET_DEDUP_U', refreshToken: 'SECRET_DEDUP_R', sign: 'SECRET_DEDUP_S', timestamp: 1797600000000, signature: 'SECRET_DEDUP_G' }, Date.now() + 30000);
  assert.equal(H.inspectCredentials(pDedup).ok, true);
  H.syncFromGlobal({ iso, home, force: true });
  H.syncFromGlobal({ iso, home, force: false });
  H.syncFromGlobal({ iso, home, force: true });
  assert.equal(warns.length, 1, '同一缺失键集合连续同步三次只允许输出 1 条去重警告');
  assert.match(warns[0], /nonce/);
  for (const leak of ['SECRET_', 'u00100001', '1797600000000']) {
    assert.equal(warns[0].includes(leak), false, `诊断日志绝不得泄露 ${leak}`);
  }

  // 4) 拒绝仅含令牌元数据（tokenType / tokenExpiresAt / signTokenBinding）或空别名令牌（access_token:""）覆盖健康副本及备份
  const isoCred = path.join(iso, '.welink-cli', 'credentials.json');
  const bakCred = path.join(iso, '.hub-welink-backup', 'credentials.json');
  const goodIsoRaw = fs.readFileSync(isoCred, 'utf8');
  const goodBakRaw = fs.existsSync(bakCred) ? fs.readFileSync(bakCred, 'utf8') : null;
  for (const [label, badObj] of [
    ['token-meta-type-only', { uid: 'u00100001', tokenType: 'Bearer' }],
    ['token-meta-expires-only', { uid: 'u00100001', tokenExpiresAt: '1797600000000' }],
    ['token-meta-binding-only', { uid: 'u00100001', signTokenBinding: 'BIND_ONLY', signature: 'SIG_ONLY' }],
    ['empty-access_token-alias', { uid: 'u00100001', access_token: '', refreshToken: 'SECRET_RT_BAD' }],
  ]) {
    const pBad = writeCred(home, badObj, Date.now() + (step++) * 10000);
    assert.equal(H.inspectCredentials(pBad).ok, false, `${label} 必须拦截，不得误判为有效令牌`);
    for (const force of [false, true]) {
      assert.equal(H.syncFromGlobal({ iso, home, force }).synced, false, `${label} (force=${force}) 严禁覆盖健康副本`);
      assert.equal(fs.readFileSync(isoCred, 'utf8'), goodIsoRaw, `${label} 副本必须保持原健康内容`);
      if (goodBakRaw !== null) assert.equal(fs.readFileSync(bakCred, 'utf8'), goodBakRaw, `${label} 健康备份必须保持不变`);
    }
  }
});

test('P0-1.16 绿区双进程实测回归：同行抢到 authBusy 并持有 welink.lock 跑 TOUCH 时，等待锁的第二进程立即让路不重复续期', async t => {
  const root = makeTmp(t);
  let now = Date.parse('2026-12-20T07:30:00+08:00');
  const tick = ms => new Promise(r => setTimeout(() => { now += ms; r(); }, ms));
  const boardA = new WelinkBlackboard({ dataDir: root, now: () => now, isAlive: () => true, sleep: tick });
  const boardB = new WelinkBlackboard({ dataDir: root, now: () => now, isAlive: () => true, sleep: tick });

  // 模拟进程 A 先拿到 authBusy，随后马上持有 welink.lock 跑 TOUCH（真实 welink-cli 耗时 150ms），最后释放两者
  // 进程 B 在进程 A 刚抢锁瞬间进入 claimAuthBusyAsync（模拟同毫秒起跑，B 在 pre 读之后才看到 A 写入的 authBusy）
  let lockHeldByA = false;
  const origReadStrictB = boardB.readStateStrict.bind(boardB);
  let bReadCount = 0;
  boardB.readStateStrict = () => {
    bReadCount++;
    // 第 1 次 pre 检查模拟与 A 同毫秒起跑，尚未看到 A 写入 authBusy；从轮询第 1 拍起读真实磁盘
    if (bReadCount === 1) return { ok: true, state: { authBusy: null } };
    return origReadStrictB();
  };

  const cA = boardA.claimAuthBusy('assistant', ['im', 'query-recent-conversation'], { ttlMs: 150000 });
  assert.equal(cA.ok, true);

  let claimBPromise;
  await boardA.withLock('assistant', ['im', 'query-recent-conversation'], async () => {
    lockHeldByA = true;
    claimBPromise = boardB.claimAuthBusyAsync('assistant', ['im', 'query-recent-conversation'], { ttlMs: 150000, waitMs: 5000 });
    // 持锁期间保持 120ms，足以让 B 在轮询中检测到 authBusy
    await tick(120);
    lockHeldByA = false;
    boardA.releaseAuthBusy(cA.id);
  });

  const cB = await claimBPromise;
  assert.equal(lockHeldByA, false);
  assert.equal(cB.ok, false, '进程 B 绝不得在进程 A 释放后重复认领第二条续期租约');
  assert.equal(cB.holder?.id, cA.id, '进程 B 必须在等锁轮询中识别出进程 A 的存活 authBusy 并返回 holder 让路');
  assert.equal(boardA.read().authBusy, null, '结束后不得残留 authBusy');
});
