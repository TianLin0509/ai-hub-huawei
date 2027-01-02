'use strict';
// 方向 4 回归测试：跨进程原子文件锁 + 刷新前重读磁盘复用 + 过期/死锁自愈，根治 WeLink 双凭据同秒续期撞车。
// 全程在隔离临时目录运行，零真实凭据、零联网调模型。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const CredLock = require('../core/company-assistant/welink-cred-lock');
const H = require('../core/company-assistant/welink-home');
const W = require('../core/company-assistant/welink');
const { AuthKeeper } = require('../core/company-assistant/auth-keeper');
const { WelinkBlackboard } = require('../core/company-assistant/welink-blackboard');
const { WelinkGate } = require('../core/company-assistant/welink-gate');

function makeTmp(t, prefix = 'welink-cred-lock-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    H.resetForTest();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeCred(tag, { fetchedAtMs, expiresIn = 1800, sign = true, uid = 'u00100001' } = {}) {
  return {
    uid,
    w3Account: '',
    userToken: `${tag}_ut_${'x'.repeat(60)}`,
    refreshToken: `${tag}_rt_${'r'.repeat(60)}`,
    signature: `${tag}_sig_${'s'.repeat(32)}`,
    signTokenBinding: `${tag}_bind_${'b'.repeat(32)}`,
    sign: sign ? `${tag}_g_${'g'.repeat(40)}` : '',
    nonce: sign ? `${tag}_n_${'n'.repeat(32)}` : '',
    timestamp: sign ? String(Math.floor((fetchedAtMs || Date.now()) / 1000)) : '',
    expiresIn,
    refreshExpiresIn: 86400,
    tokenFetchedAt: new Date(fetchedAtMs || Date.now()).toISOString(),
  };
}

function writeCred(baseDir, cred, mtimeMs = Date.now()) {
  const file = path.join(baseDir, '.welink-cli', 'credentials.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(cred), 'utf8');
  fs.utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
  return file;
}

test('真实多进程并发：4 个独立 Node 子进程同秒触发凭据续期，仅实际刷新 1 次，其余 3 进程复用最新磁盘凭据', async t => {
  const root = makeTmp(t, 'welink-mp-lock-');
  const home = path.join(root, 'home');
  const lockDir = path.join(root, 'locks');
  const counterFile = path.join(root, 'refresh-counter.log');
  const expiredAt = Date.now() - 3600 * 1000; // 1 小时前获取，expiresIn=1800s → 已过期
  const credFile = writeCred(home, makeCred('V1_EXPIRED', { fetchedAtMs: expiredAt }), expiredAt);

  // 用独立子进程脚本模拟 4 个并发进程（如公司助理 + 群分身 + welink-ro + 第二个 Hub）同秒撞车
  const workerScript = path.join(root, 'worker.js');
  const lockModulePath = path.resolve(__dirname, '../core/company-assistant/welink-cred-lock.js');
  fs.writeFileSync(workerScript, `
'use strict';
const fs = require('node:fs');
const CredLock = require(${JSON.stringify(lockModulePath)});
const [credFile, lockDir, counterFile, workerId, startAtStr] = process.argv.slice(2);
const startAt = Number(startAtStr);
(async () => {
  // 对齐同一毫秒起跑，制造最严苛的同秒撞车窗口
  const wait = startAt - Date.now();
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  const res = await CredLock.withCredentialRefreshLock({
    primaryCredFile: credFile,
    lockDir,
    home: credFile,
    owner: workerId,
    op: 'im refresh',
    ttlMs: 10000,
    waitMs: 10000,
    pollMs: 20,
    jitterMinMs: 5,
    jitterMaxMs: 35,
  }, async () => {
    // 模拟真实网络刷新耗时 180ms，再把新 token 原子写盘
    await new Promise(r => setTimeout(r, 180));
    const now = Date.now();
    const fresh = {
      uid: 'u00100001',
      w3Account: '',
      userToken: 'V2_FRESH_BY_' + workerId + '_' + 'x'.repeat(50),
      refreshToken: 'V2_RT_' + workerId + '_' + 'r'.repeat(50),
      signature: 'V2_SIG_' + 's'.repeat(32),
      sign: 'V2_SIGN_' + 'g'.repeat(32),
      nonce: 'V2_NONCE_' + 'n'.repeat(24),
      timestamp: String(Math.floor(now / 1000)),
      expiresIn: 1800,
      tokenFetchedAt: new Date(now).toISOString(),
    };
    fs.writeFileSync(credFile, JSON.stringify(fresh), 'utf8');
    fs.appendFileSync(counterFile, workerId + '\\n', 'utf8');
    return { code: 0, by: workerId };
  });
  const latest = JSON.parse(fs.readFileSync(credFile, 'utf8'));
  process.stdout.write(JSON.stringify({
    workerId,
    ran: !!res.ran,
    reused: !!res.reused,
    reason: res.reason || '',
    timedOut: !!res.timedOut,
    tokenPrefix: latest.userToken.slice(0, 12),
  }));
})().catch(e => {
  process.stderr.write(String(e && e.stack || e));
  process.exit(1);
});
`, 'utf8');

  const startAt = Date.now() + 250;
  const runWorker = idx => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [workerScript, credFile, lockDir, counterFile, `proc-${idx}`, String(startAt)], {
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) return reject(new Error(`worker ${idx} exited ${code}: ${err}`));
      resolve(JSON.parse(out.trim()));
    });
  });

  const results = await Promise.all([1, 2, 3, 4].map(runWorker));
  const ranList = results.filter(r => r.ran);
  const reusedList = results.filter(r => r.reused);
  assert.equal(ranList.length, 1, `4 个并发进程只允许实际刷新 1 次（实际 ${ranList.length} 次：${JSON.stringify(results)}）`);
  assert.equal(reusedList.length, 3, `其余 3 个并发进程必须直接复用最新磁盘凭据（实际 ${reusedList.length} 个）`);
  assert.ok(results.every(r => r.tokenPrefix === 'V2_FRESH_BY_'), '所有进程最终看到的都是同一份新凭据');
  const counterLines = fs.readFileSync(counterFile, 'utf8').trim().split(/\r?\n/).filter(Boolean);
  assert.equal(counterLines.length, 1, '实际刷新落盘记录严格为 1 条');

  // 确认锁文件已释放，无残锁
  const lockFiles = fs.readdirSync(lockDir).filter(f => f.endsWith('.lock'));
  assert.deepEqual(lockFiles, [], '所有进程结束后锁文件必须干净释放');
});

test('双凭据撞车根治（welink-home + ~/.welink-cli）：外部进程刚刷出新凭据时，助理同步复用而不再发重复 refresh', async t => {
  const root = makeTmp(t, 'welink-dual-cred-');
  const home = path.join(root, 'user');
  const iso = path.join(root, 'assistant', 'welink-home');
  const lockDir = path.join(root, 'locks');
  const env = { ...process.env, USERPROFILE: home, HOME: home, CLAUDE_HUB_WELINK_LOCK_DIR: lockDir };

  const expiredAt = Date.now() - 40 * 60000;
  writeCred(home, makeCred('V1_OLD', { fetchedAtMs: expiredAt }), expiredAt);
  assert.equal(H.syncFromGlobal({ iso, home }).synced, true);

  // 模拟外部进程（如群分身）在用户目录 ~/.welink-cli 抢先续期写出 V2_FRESH
  const freshAt = Date.now() - 2000;
  writeCred(home, makeCred('V2_FRESH', { fetchedAtMs: freshAt }), freshAt);

  // 公司助理在 welink-home 副本过期状态下发起查询：
  const seenTokens = [];
  const res = await H.runIsolated(
    ['im', 'query-recent-conversation', '--count', '1'],
    { env, home: iso, credLock: { jitterMinMs: 0, jitterMaxMs: 0 } },
    async (_args, opts) => {
      const activeCred = JSON.parse(fs.readFileSync(path.join(opts.env.USERPROFILE, '.welink-cli', 'credentials.json'), 'utf8'));
      seenTokens.push(activeCred.userToken);
      return { code: 0, stdout: '{"code":"0","data":[]}', stderr: '' };
    },
    W.authFailed,
  );
  assert.equal(res.code, 0);
  assert.equal(seenTokens.length, 1);
  assert.ok(seenTokens[0].startsWith('V2_FRESH_ut_'), `应直接使用同步过来的 V2_FRESH，绝不再拿旧 V1 发起重复刷新（实际：${seenTokens[0].slice(0, 20)}）`);

  // 安全护栏：若用户目录被写坏成缺签名三项（1542B 坏样本），且副本原有完整签名三项，则绝不盲目采纳坏凭据
  const primarySnap = CredLock.readCredentialSnapshot(path.join(iso, '.welink-cli', 'credentials.json'));
  const badHomeFile = writeCred(home, makeCred('V3_STRIPPED', { fetchedAtMs: Date.now(), sign: false }), Date.now() + 5000);
  const badPeerSnap = CredLock.readCredentialSnapshot(badHomeFile);
  const checkAdopt = CredLock.isPeerCredentialAdoptable({ primary: { ...primarySnap, expired: true }, peer: badPeerSnap, now: Date.now() });
  assert.equal(checkAdopt.adoptable, false, '缺签名三项的坏凭据不得覆盖原有完整签名凭据');
  assert.equal(checkAdopt.reason, 'peer-stripped-sign');
});

test('跨进程崩溃与过期锁自愈：真实杀死持锁子进程后毫秒级回收残锁；过期活锁与截断损坏锁自动回收', async t => {
  const root = makeTmp(t, 'welink-stale-lock-');
  const lockDir = path.join(root, 'locks');
  const home = path.join(root, 'home');
  const credFile = writeCred(home, makeCred('OLD', { fetchedAtMs: Date.now() - 3600000 }));
  const paths = CredLock.resolveLockPaths({ home, lockDir });

  // 场景 A：真实拉起子进程持锁后 SIGKILL 强杀（模拟异常崩溃重启）
  const holderScript = path.join(root, 'holder.js');
  const lockModulePath = path.resolve(__dirname, '../core/company-assistant/welink-cred-lock.js');
  fs.writeFileSync(holderScript, `
'use strict';
const CredLock = require(${JSON.stringify(lockModulePath)});
const paths = CredLock.resolveLockPaths({ home: process.argv[2], lockDir: process.argv[3] });
const h = CredLock.tryAcquireLock(paths, { owner: 'crash-victim', op: 'refresh', ttlMs: 60000 });
if (!h.acquired) process.exit(2);
process.stdout.write('LOCKED:' + process.pid + '\\n');
setInterval(() => {}, 60000);
`, 'utf8');

  const victim = spawn(process.execPath, [holderScript, home, lockDir], {
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  await new Promise((resolve, reject) => {
    let buf = '';
    victim.stdout.on('data', d => { buf += d; if (buf.includes('LOCKED:')) resolve(); });
    victim.on('error', reject);
    victim.on('exit', code => reject(new Error('victim exited early: ' + code)));
  });
  assert.equal(fs.existsSync(paths.lockFile), true, '崩溃前锁文件存在');
  victim.kill('SIGKILL');
  await new Promise(resolve => victim.once('close', resolve));
  assert.equal(fs.existsSync(paths.lockFile), true, '强制崩溃后磁盘残留死进程锁');

  // 下一进程立刻回收死锁并完成刷新
  let ranAfterCrash = 0;
  const rCrash = await CredLock.withCredentialRefreshLock({
    primaryCredFile: credFile, lockDir, home, jitterMinMs: 0, jitterMaxMs: 0, waitMs: 3000,
  }, async () => { ranAfterCrash += 1; return { code: 0 }; });
  assert.equal(rCrash.ran, true, '死进程残锁必须自动自愈回收');
  assert.equal(ranAfterCrash, 1);
  assert.equal(fs.existsSync(paths.lockFile), false, '执行完毕后锁必须释放');

  // 场景 B：活 PID 但 expiresAt 已过期的僵锁 → 自动回收
  fs.writeFileSync(paths.lockFile, JSON.stringify({
    id: 'expired-live-pid', pid: process.pid, owner: 'hung', op: 'refresh',
    acquiredAt: Date.now() - 120000, updatedAt: Date.now() - 120000, expiresAt: Date.now() - 5000,
  }));
  const rExpired = await CredLock.withCredentialRefreshLock({
    primaryCredFile: credFile, lockDir, home, jitterMinMs: 0, jitterMaxMs: 0, waitMs: 2000,
  }, async () => ({ code: 0 }));
  assert.equal(rExpired.ran, true, '已过期僵锁必须自动回收');

  // 场景 C：损坏/截断的 0 字节残锁（旧 mtime）→ 自动回收；刚创建 10ms 的空锁不被误删
  fs.writeFileSync(paths.lockFile, '');
  const oldTime = new Date(Date.now() - 10000);
  fs.utimesSync(paths.lockFile, oldTime, oldTime);
  const rCorrupt = await CredLock.withCredentialRefreshLock({
    primaryCredFile: credFile, lockDir, home, jitterMinMs: 0, jitterMaxMs: 0, waitMs: 2000,
  }, async () => ({ code: 0 }));
  assert.equal(rCorrupt.ran, true, '超时空残锁必须自动回收');

  fs.writeFileSync(paths.lockFile, '');
  const freshTry = CredLock.tryAcquireLock(paths, { owner: 'probe', ttlMs: 30000 });
  assert.equal(freshTry.acquired, false, '刚创建尚未写完的空锁在宽限期内不得被误抢');
  fs.rmSync(paths.lockFile, { force: true });
});

test('双独立 AuthKeeper 实例（无共享黑板）并发续期 + 同调用链重入不死锁', async t => {
  const root = makeTmp(t, 'welink-two-keepers-');
  const home = path.join(root, 'home');
  const lockDir = path.join(root, 'locks');
  const expiredAt = Date.now() - 3600000;
  const credFile = writeCred(home, makeCred('K1_OLD', { fetchedAtMs: expiredAt }), expiredAt);

  // 两个完全独立的 dataDir（模拟不同 Hub 实例，各自独立黑板）共享同一份 credentials.json
  const boardA = new WelinkBlackboard({ dataDir: path.join(root, 'hubA'), isAlive: () => true });
  const boardB = new WelinkBlackboard({ dataDir: path.join(root, 'hubB'), isAlive: () => true });

  let touchCalls = 0;
  let tokenFresh = false;
  let releaseTouch;
  const touchEntered = new Promise(r => { releaseTouch = r; });
  let finishTouch;
  const touchGate = new Promise(r => { finishTouch = r; });
  t.after(() => finishTouch());

  const makeKeeper = (board, label) => new AuthKeeper({
    blackboard: board,
    now: Date.now,
    authLockWaitMs: 5000,
    authLockPollMs: 15,
    credLock: { primaryCredFile: credFile, lockDir, home, owner: label, jitterMinMs: 0, jitterMaxMs: 5, pollMs: 15, waitMs: 5000 },
    read: () => ({}),
    write: () => {},
    changed: () => {},
    publish: () => true,
    refresh: async () => {},
    rawWelink: async args => {
      if (args[0] === 'auth' && args[1] === 'status') {
        return tokenFresh
          ? { code: 0, stdout: 'UID: u00100001\nUser Token: valid (expires in 29m)\n', stderr: '' }
          : { code: 0, stdout: 'UID: u00100001\nUser Token: EXPIRED\nHint: Token will auto-refresh on next command.\n', stderr: '' };
      }
      if (args[0] === 'im' && args[1] === 'query-recent-conversation') {
        touchCalls += 1;
        releaseTouch(label);
        await touchGate;
        // 续期写入最新凭据并测试同调用链重入不会死锁
        await CredLock.withCredentialRefreshLock({ primaryCredFile: credFile, lockDir, home, jitterMinMs: 0, jitterMaxMs: 0 }, async ({ reentrant }) => {
          assert.equal(reentrant, true, '同调用链内嵌套进入同一锁必须走重入通道而不自锁');
        });
        writeCred(home, makeCred('K2_FRESH', { fetchedAtMs: Date.now() }), Date.now());
        tokenFresh = true;
        return { code: 0, stdout: '{"code":"0"}', stderr: '' };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    },
  });

  const kA = makeKeeper(boardA, 'hubA');
  const kB = makeKeeper(boardB, 'hubB');
  t.after(() => { kA.close(); kB.close(); });

  const pA = kA.check({ force: true, refresh: false });
  await touchEntered;
  const pB = kB.check({ force: true, refresh: false });
  await new Promise(r => setTimeout(r, 80));
  assert.equal(touchCalls, 1, '独立黑板的第二个 AuthKeeper 在 A 持原子文件锁期间绝不能发第二次 TOUCH');

  finishTouch();
  const [stA, stB] = await Promise.all([pA, pB]);
  assert.equal(stA.state, 'online');
  assert.equal(stB.state, 'online', 'B 拿锁后重读磁盘发现新凭据，复用并复核上线');
  assert.equal(touchCalls, 1, '无共享黑板的双进程并发续期也严格只发 1 次刷新');
});

test('并发自动 auth login 仅执行 1 次，另一方复用磁盘新凭据；长刷新期间心跳续租不丢锁；隔离 Hub 锁不碰真实用户目录', async t => {
  const root = makeTmp(t, 'welink-autologin-lock-');
  const home = path.join(root, 'user');
  const iso = path.join(root, 'assistant', 'welink-home');
  const lockDir = path.join(root, 'locks');
  const env = { ...process.env, USERPROFILE: home, HOME: home, CLAUDE_HUB_WELINK_LOCK_DIR: lockDir };
  const expiredAt = Date.now() - 3600000;
  writeCred(home, makeCred('AUTO_OLD', { fetchedAtMs: expiredAt }), expiredAt);

  let loginCalls = 0;
  const runAutoLogin = () => H.runIsolated(
    ['auth', 'login'],
    { env, home: iso, allowSetup: true, authAutomatic: true, credLock: { jitterMinMs: 0, jitterMaxMs: 10, pollMs: 15, waitMs: 5000 } },
    async (args, opts) => {
      if (args[0] === 'auth' && args[1] === 'login') {
        loginCalls += 1;
        await new Promise(r => setTimeout(r, 120));
        writeCred(opts.env.USERPROFILE, makeCred('AUTO_NEW', { fetchedAtMs: Date.now() }), Date.now());
        return { code: 0, stdout: 'Login success\n', stderr: '' };
      }
      return { code: 0, stdout: '{"code":"0","data":[]}', stderr: '' };
    },
    W.authFailed,
  );

  const [r1, r2] = await Promise.all([runAutoLogin(), runAutoLogin()]);
  assert.equal(loginCalls, 1, '并发自动 auth login 只允许实际执行 1 次');
  assert.equal(r1.code, 0);
  assert.equal(r2.code, 0);
  assert.equal([r1, r2].filter(r => r.credReused).length, 1, '另一方必须直接复用磁盘新凭据');

  // 长刷新心跳续租：ttlMs=1500ms、任务耗时 1800ms，心跳续租保证第二方无法在中途误抢锁
  const hbHome = path.join(root, 'hb-home');
  const hbCred = writeCred(hbHome, makeCred('HB_OLD', { fetchedAtMs: expiredAt }), expiredAt);
  let activeHolders = 0, maxConcurrent = 0;
  const pSlow = CredLock.withCredentialRefreshLock({
    primaryCredFile: hbCred, lockDir, home: hbHome, ttlMs: 1500, waitMs: 5000, pollMs: 30, jitterMinMs: 0, jitterMaxMs: 0,
  }, async () => {
    activeHolders += 1;
    maxConcurrent = Math.max(maxConcurrent, activeHolders);
    await new Promise(r => setTimeout(r, 1750));
    writeCred(hbHome, makeCred('HB_NEW', { fetchedAtMs: Date.now() }), Date.now());
    activeHolders -= 1;
    return { code: 0 };
  });
  await new Promise(r => setTimeout(r, 80));
  const pContender = CredLock.withCredentialRefreshLock({
    primaryCredFile: hbCred, lockDir, home: hbHome, ttlMs: 1500, waitMs: 5000, pollMs: 30, jitterMinMs: 0, jitterMaxMs: 0,
  }, async () => {
    activeHolders += 1;
    maxConcurrent = Math.max(maxConcurrent, activeHolders);
    activeHolders -= 1;
    return { code: 0 };
  });
  const [slowRes, contRes] = await Promise.all([pSlow, pContender]);
  assert.equal(maxConcurrent, 1, '心跳续租期间严禁并发持锁');
  assert.equal(slowRes.ran, true);
  assert.equal(contRes.reused, true, '长刷新结束后等待方直接复用磁盘新凭据');

  // 隔离 Hub：锁路径严格落在 isolated/welink-home 内，不碰真实用户目录
  const realHome = H.realUserHome();
  const isoData = path.join(root, 'iso-data');
  const isoEnv = { ...process.env, USERPROFILE: realHome, HOME: realHome, CLAUDE_HUB_HOME_DIR: path.join(root, 'hub-home'), CLAUDE_HUB_DATA_DIR: isoData };
  const target = H.credLockTarget({ iso, home: realHome, env: isoEnv });
  assert.equal(target.isolatedOnly, true);
  const lockPaths = CredLock.resolveLockPaths(target);
  assert.ok(lockPaths.lockFile.startsWith(path.resolve(isoData)), `隔离 Hub 锁必须在隔离目录内（实际：${lockPaths.lockFile}）`);
});

test('P1-1 回归：已验证旧副本（copyVerified=true）在并发自动 auth login 复用后强制同步到最新凭据', async t => {
  const root = makeTmp(t, 'welink-p1-1-');
  const home = path.join(root, 'user');
  const iso = path.join(root, 'assistant', 'welink-home');
  const lockDir = path.join(root, 'locks');
  const env = { ...process.env, USERPROFILE: home, HOME: home, CLAUDE_HUB_WELINK_LOCK_DIR: lockDir };
  const expiredAt = Date.now() - 3600000;
  writeCred(home, makeCred('VERIFIED_OLD', { fetchedAtMs: expiredAt }), expiredAt);
  // 副本先同步旧凭据并打上已验证标记（copyVerified=true），复现 verified-copy-kept 短路场景
  assert.equal(H.syncFromGlobal({ iso, home, env }).synced, true);
  assert.equal(H.saveGoodBackup(iso), true);
  assert.equal(H.copyVerified(iso), true, '前置条件：副本必须处于 copyVerified=true');

  // prepare(allowSetup=true) 必须显式带回 iso 与 home
  const prep = H.prepare(['auth', 'login'], { env, allowSetup: true, automatic: true, iso });
  assert.equal(prep.iso, iso, 'prepare(allowSetup=true) 必须返回 iso');
  assert.equal(prep.home, home, 'prepare(allowSetup=true) 必须返回 home');

  let loginCalls = 0;
  const runAutoLogin = () => H.runIsolated(
    ['auth', 'login'],
    { env, home: iso, allowSetup: true, authAutomatic: true, credLock: { jitterMinMs: 0, jitterMaxMs: 5, pollMs: 15, waitMs: 5000 } },
    async (args, opts) => {
      if (args[0] === 'auth' && args[1] === 'login') {
        loginCalls += 1;
        await new Promise(r => setTimeout(r, 120));
        writeCred(opts.env.USERPROFILE, makeCred('FRESH_NEW', { fetchedAtMs: Date.now() }), Date.now());
        return { code: 0, stdout: 'Login success\n', stderr: '' };
      }
      return { code: 0, stdout: '{"code":"0","data":[]}', stderr: '' };
    },
    W.authFailed,
  );

  const [r1, r2] = await Promise.all([runAutoLogin(), runAutoLogin()]);
  assert.equal(loginCalls, 1);
  assert.equal([r1, r2].filter(r => r.credReused).length, 1);
  const isoCred = JSON.parse(fs.readFileSync(path.join(iso, '.welink-cli', 'credentials.json'), 'utf8'));
  assert.match(isoCred.userToken, /^FRESH_NEW_/, '复用分支必须无视旧 verified-copy-kept 将隔离副本强同步到最新令牌');
});

test('P1-2 回归：Windows EPERM/EBUSY 瞬态重试、写锁失败清 0 字节残锁、默认只读目录回退与显式 lockDir 严守', async t => {
  const root = makeTmp(t, 'welink-p1-2-');
  const lockDir = path.join(root, 'locks');
  const credHome = path.join(root, 'home');
  const expiredAt = Date.now() - 3600000;
  const credFile = writeCred(credHome, makeCred('P12_OLD', { fetchedAtMs: expiredAt }), expiredAt);

  // 1) openSync('wx') 瞬态 EPERM 2 次 + stale 残锁回收时 mkdirSync(guard) 瞬态 EBUSY 2 次，均应重试恢复
  const paths1 = CredLock.resolveLockPaths({ lockDir, home: credHome });
  fs.mkdirSync(path.dirname(paths1.lockFile), { recursive: true });
  fs.writeFileSync(paths1.lockFile, JSON.stringify({ id: 'dead-p12', pid: 9999999, owner: 'dead', expiresAt: Date.now() - 5000 }), 'utf8');
  let openFails = 0, guardFails = 0;
  const flakyFs = {
    ...fs,
    mkdirSync(p, opts) {
      if (String(p) === paths1.guardDir && guardFails < 2) {
        guardFails += 1;
        throw Object.assign(new Error('EBUSY transient'), { code: 'EBUSY' });
      }
      return fs.mkdirSync(p, opts);
    },
    openSync(p, flags, mode) {
      if (String(p) === paths1.lockFile && flags === 'wx' && openFails < 2) {
        openFails += 1;
        throw Object.assign(new Error('EPERM transient'), { code: 'EPERM' });
      }
      return fs.openSync(p, flags, mode);
    },
  };
  const rTransient = await CredLock.withCredentialRefreshLock({
    primaryCredFile: credFile, lockDir, home: credHome, fsModule: flakyFs,
    isPidAlive: pid => pid === process.pid, initialJitter: false, jitterMinMs: 0, jitterMaxMs: 0, waitMs: 3000, pollMs: 15,
  }, async () => ({ code: 0 }));
  assert.equal(rTransient.ran, true, '瞬态 EPERM/EBUSY 重试后应成功拿到锁');
  assert.equal(openFails, 2);
  assert.equal(guardFails, 2);

  // 2) openSync 建出 0 字节文件后 writeFileSync 抛 EBUSY：必须立即关闭句柄并清理 0 字节残锁，且重试成功
  const paths2 = CredLock.resolveLockPaths({ lockDir: path.join(root, 'locks2'), home: credHome });
  let writeFailedOnce = false;
  const writeFailFs = {
    ...fs,
    writeFileSync(target, data, opts) {
      if (typeof target === 'number' && !writeFailedOnce) {
        writeFailedOnce = true;
        throw Object.assign(new Error('EBUSY write'), { code: 'EBUSY' });
      }
      return fs.writeFileSync(target, data, opts);
    },
  };
  const directTry = CredLock.tryAcquireLock(paths2, { fsModule: writeFailFs });
  assert.equal(directTry.acquired, false);
  assert.equal(directTry.transient, true);
  assert.equal(fs.existsSync(paths2.lockFile), false, 'writeFileSync 失败后必须立即删除 0 字节残锁');

  // 3) 默认 LOCALAPPDATA 锁目录只读（EACCES）时自动回退到可写 iso 目录；显式 lockDir 只读时保持 unavailable 不回退
  const realHome = H.realUserHome();
  const isoFallback = path.join(root, 'iso-fallback', 'welink-home');
  fs.mkdirSync(isoFallback, { recursive: true });
  const readonlyAppData = path.join(root, 'readonly-localappdata');
  const roEnv = { ...process.env, LOCALAPPDATA: readonlyAppData };
  const roPrefix = path.resolve(readonlyAppData).toLowerCase();
  const roFs = {
    ...fs,
    mkdirSync(p, opts) {
      if (path.resolve(String(p)).toLowerCase().startsWith(roPrefix)) {
        throw Object.assign(new Error('EACCES readonly'), { code: 'EACCES' });
      }
      return fs.mkdirSync(p, opts);
    },
  };
  const rFallback = await CredLock.withCredentialRefreshLock({
    primaryCredFile: credFile, home: realHome, realHome, iso: isoFallback, env: roEnv,
    fsModule: roFs, initialJitter: false, jitterMinMs: 0, jitterMaxMs: 0, waitMs: 1000,
  }, async () => ({ code: 0 }));
  assert.equal(rFallback.ran, true, '默认锁目录只读时应自动回退到可写目录并执行');
  assert.ok(path.resolve(rFallback.lockFile).toLowerCase().startsWith(path.resolve(isoFallback).toLowerCase()), `应回退到 iso 目录（实际：${rFallback.lockFile}）`);

  const explicitRoDir = path.join(readonlyAppData, 'explicit-lock');
  const rExplicitRo = await CredLock.withCredentialRefreshLock({
    primaryCredFile: credFile, lockDir: explicitRoDir, home: credHome,
    fsModule: roFs, initialJitter: false, jitterMinMs: 0, jitterMaxMs: 0, waitMs: 100,
  }, async () => ({ code: 0 }));
  assert.equal(rExplicitRo.ran, false);
  assert.equal(rExplicitRo.unavailable, true, '显式传入的只读 lockDir 不得静默回退，必须回报 unavailable');
});

test('P1-3 回归：手动扫码不阻塞 runDuringLogin(credLock:false) 探针，且 AuthKeeper 经 WelinkGate 排队重入不自死锁', async t => {
  const root = makeTmp(t, 'welink-p1-3-');
  const home = path.join(root, 'user');
  const iso = path.join(root, 'assistant', 'welink-home');
  const lockDir = path.join(root, 'locks');
  const env = { ...process.env, USERPROFILE: home, HOME: home, CLAUDE_HUB_WELINK_LOCK_DIR: lockDir };
  const expiredAt = Date.now() - 3600000;
  writeCred(home, makeCred('P13_OLD', { fetchedAtMs: expiredAt }), expiredAt);
  H.syncFromGlobal({ iso, home, env });

  // 1) 手动扫码挂起期间，runDuringLogin 传入 credLock:false 的探针必须立刻返回，不被 CredLock 阻挡
  let manualStarted, finishManual;
  const manualRunning = new Promise(r => { manualStarted = r; });
  const manualDoneGate = new Promise(r => { finishManual = r; });
  const manualPromise = H.runIsolated(
    ['auth', 'login'],
    { env, home: iso, allowSetup: true, authAutomatic: false },
    async (args, opts) => {
      if (args[0] === 'auth' && args[1] === 'login') {
        manualStarted();
        await manualDoneGate;
        writeCred(opts.env.USERPROFILE, makeCred('P13_MANUAL_NEW', { fetchedAtMs: Date.now() }), Date.now());
        return { code: 0, stdout: 'Login success\n', stderr: '' };
      }
      return { code: 0, stdout: '{"code":"0"}', stderr: '' };
    },
    W.authFailed,
  );
  await manualRunning;
  const t0 = Date.now();
  const probeRes = await H.runIsolated(
    ['im', 'query-recent-conversation', '--count', '1'],
    { env, home: iso, credLock: false },
    async () => ({ code: 0, stdout: '{"code":"0","data":[]}', stderr: '' }),
    W.authFailed,
  );
  const probeElapsed = Date.now() - t0;
  assert.equal(probeRes.code, 0);
  assert.ok(probeElapsed < 1000, `手动扫码期间 credLock:false 探针不得卡锁（实际耗时 ${probeElapsed}ms）`);
  finishManual();
  const manualRes = await manualPromise;
  assert.equal(manualRes.code, 0);
  const lockPaths = CredLock.resolveLockPaths({ home, iso, env, realHome: H.realUserHome() });
  assert.equal(fs.existsSync(lockPaths.stateFile), true, '手动扫码成功后应补记共享刷新状态文件供同行复用');

  // 2) 无共享黑板 + WelinkGate 正在排其他任务：AuthKeeper 透传 credLockId/lockFile 既绕过队头 AB-BA 死锁，又在脱离 ALS 时防自死锁
  const home2 = path.join(root, 'user2');
  const iso2 = path.join(root, 'assistant2', 'welink-home');
  const lockDir2 = path.join(root, 'locks2');
  const env2 = { ...process.env, USERPROFILE: home2, HOME: home2, CLAUDE_HUB_WELINK_LOCK_DIR: lockDir2 };
  writeCred(home2, makeCred('P13_GATE_OLD', { fetchedAtMs: expiredAt }), expiredAt);
  H.syncFromGlobal({ iso: iso2, home: home2, env: env2 });
  let gateClock = Date.now();
  const gate = new WelinkGate({
    now: () => gateClock,
    sleep: async ms => { gateClock += ms; },
  });
  t.after(() => gate.flush());

  // 2a) 先在 gate 里占住一个前置请求（模拟队头阻塞），验证无黑板时 AuthKeeper 携带 credLockId 能立即续期上线且不自死锁
  let holderEntered, releaseHolder;
  const holderReady = new Promise(r => { holderEntered = r; });
  const holderDone = new Promise(r => { releaseHolder = r; });
  const gateBlocker = gate.run(['im', 'query-recent-conversation'], async () => {
    holderEntered();
    await holderDone;
    return { code: 0, stdout: '{"code":"0"}', stderr: '' };
  });
  await holderReady;
  assert.equal(gate.running, true, '前置任务应处于运行中');

  let refreshed2 = false;
  let seenCredLockId = '';
  let seenCredLockFile = '';
  const keeper = new AuthKeeper({
    dir: path.join(root, 'keeper2'),
    blackboard: null, // 刻意无黑板，复现无 authBusyId 场景
    welinkGate: gate,
    now: () => Date.now(),
    read: () => ({}),
    write() {},
    changed() {},
    publish: () => false,
    credLockOptions: () => ({
      home: home2, iso: iso2, lockDir: lockDir2, env: env2,
      primaryCredFile: path.join(iso2, '.welink-cli', 'credentials.json'),
      peerCredFiles: [path.join(home2, '.welink-cli', 'credentials.json')],
      initialJitter: false, jitterMinMs: 0, jitterMaxMs: 0, waitMs: 5000, pollMs: 15,
    }),
    rawWelink: (args, opts = {}) => {
      if (args[0] === 'im') {
        seenCredLockId = opts.credLock?.credLockId || '';
        seenCredLockFile = opts.credLock?.lockFile || '';
      }
      return gate.run(args, () => H.runIsolated(
        args,
        { env: env2, home: iso2, ...opts },
        async (a, o) => {
          if (a[0] === 'auth' && a[1] === 'status') {
            return refreshed2
              ? { code: 0, stdout: 'UID: u00100001\nUser Token: VALID (expires in 29m0s)\n', stderr: '' }
              : { code: 0, stdout: 'UID: u00100001\nUser Token: EXPIRED\nHint: Token will auto-refresh on next command.\n', stderr: '' };
          }
          refreshed2 = true;
          writeCred(o.env.USERPROFILE, makeCred('P13_GATE_NEW', { fetchedAtMs: Date.now() }), Date.now());
          return { code: 0, stdout: '{"code":"0","data":[]}', stderr: '' };
        },
        W.authFailed,
      ), opts);
    },
  }, { noTimer: true });
  t.after(() => keeper.close());

  const t1 = Date.now();
  const st = await keeper.check({
    force: true,
    refresh: false,
    known: { code: 0, stdout: 'UID: u00100001\nUser Token: EXPIRED\nHint: Token will auto-refresh on next command.\n', stderr: '' },
  });
  releaseHolder();
  await gateBlocker;
  const elapsed2 = Date.now() - t1;
  assert.ok(seenCredLockId, 'AuthKeeper 必须将外层 credLockId 透传给 rawWelink');
  assert.ok(seenCredLockFile, 'AuthKeeper 必须将外层 lockFile 透传给 rawWelink');
  assert.equal(st.state, 'online', 'AuthKeeper 在无黑板且 WelinkGate 队头忙碌时应正常续期上线');
  assert.ok(elapsed2 < 1000, `重入必须识别透传的 credLockId，严禁卡死等待 5000ms（实际 ${elapsed2}ms）`);

  // 2b) 显式脱离 AsyncLocalStorage 上下文（经外部事件循环队列回调）：透传 credLockId 仍须秒级重入不自死锁
  const home3 = path.join(root, 'user3');
  const iso3 = path.join(root, 'assistant3', 'welink-home');
  const lockDir3 = path.join(root, 'locks3');
  const env3 = { ...process.env, USERPROFILE: home3, HOME: home3, CLAUDE_HUB_WELINK_LOCK_DIR: lockDir3 };
  writeCred(home3, makeCred('P13_ALS_OLD', { fetchedAtMs: expiredAt }), expiredAt);
  H.syncFromGlobal({ iso: iso3, home: home3, env: env3 });
  // 独立工作队列在外层启动，确保队列中执行的回调完全不继承持锁调用链的 AsyncLocalStorage
  const detachedTasks = [];
  const detachedTimer = setInterval(() => {
    const task = detachedTasks.shift();
    if (task) task();
  }, 5);
  t.after(() => clearInterval(detachedTimer));
  const runDetached = fn => new Promise((resolve, reject) => detachedTasks.push(() => Promise.resolve().then(fn).then(resolve, reject)));

  const t2 = Date.now();
  const outerRes = await CredLock.withCredentialRefreshLock({
    home: home3, iso: iso3, lockDir: lockDir3, env: env3,
    primaryCredFile: path.join(iso3, '.welink-cli', 'credentials.json'),
    initialJitter: false, jitterMinMs: 0, jitterMaxMs: 0, waitMs: 5000, pollMs: 15,
  }, async ({ lockId, lockFile }) => runDetached(() => H.runIsolated(
    ['im', 'query-recent-conversation', '--count', '1'],
    { env: env3, home: iso3, credLock: { credLockId: lockId, lockFile, waitMs: 5000, pollMs: 15, initialJitter: false } },
    async () => ({ code: 0, stdout: '{"code":"0","data":[]}', stderr: '' }),
    W.authFailed,
  )));
  const elapsed3 = Date.now() - t2;
  assert.equal(outerRes.ran, true);
  assert.equal(outerRes.value.code, 0);
  assert.ok(elapsed3 < 1000, `脱离 AsyncLocalStorage 上下文时透传 credLockId 必须立即重入（实际 ${elapsed3}ms）`);

  // 3) 源码契约回归：service.js 中 refreshWelinkBlackboard 的 runDuringLogin 必须透传 credLock: false
  const svcSrc = fs.readFileSync(path.join(__dirname, '../core/company-assistant/service.js'), 'utf8');
  assert.match(svcSrc, /runDuringLogin\(query,\s*\(\)\s*=>\s*exec\(query,\s*\{[^}]*credLock:\s*false[^}]*\}\)\)/);
});

test('P1-4 回归：同进程 60s 内再续期不被自身 stateFile 自锁，且 credPending/credRestored 不写共享刷新态', async t => {
  const root = makeTmp(t, 'welink-p1-4-');
  const home = path.join(root, 'user');
  const iso = path.join(root, 'assistant', 'welink-home');
  const lockDir = path.join(root, 'locks');
  const env = { ...process.env, USERPROFILE: home, HOME: home, CLAUDE_HUB_WELINK_LOCK_DIR: lockDir };

  // 1) 无 expiresAt/expiresIn/tokenFetchedAt 的旧格式凭据：同进程先刷一次写盘 stateFile，5s 后再次续期不得被自己拦下
  const noExpCred = {
    uid: 'u00100001',
    userToken: 'NOEXP_TOK_1_' + 'x'.repeat(50),
    refreshToken: 'NOEXP_RT_1_' + 'r'.repeat(50),
    signature: 'NOEXP_SIG_' + 's'.repeat(32),
  };
  const credFile = writeCred(home, noExpCred, Date.now() - 1000);
  let clock = Date.now();
  const firstRun = await CredLock.withCredentialRefreshLock({
    primaryCredFile: credFile, lockDir, home, now: () => clock,
    initialJitter: false, jitterMinMs: 0, jitterMaxMs: 0,
  }, async () => {
    const next = { ...noExpCred, userToken: 'NOEXP_TOK_2_' + 'x'.repeat(50) };
    writeCred(home, next, clock + 10);
    return { code: 0 };
  });
  assert.equal(firstRun.ran, true);
  // 5 秒后同进程因服务端提前吊销再次请求续期
  clock += 5000;
  let secondExecs = 0;
  const secondRun = await CredLock.withCredentialRefreshLock({
    primaryCredFile: credFile, lockDir, home, now: () => clock,
    initialJitter: false, jitterMinMs: 0, jitterMaxMs: 0,
  }, async () => {
    secondExecs += 1;
    const next = { ...noExpCred, userToken: 'NOEXP_TOK_3_' + 'x'.repeat(50) };
    writeCred(home, next, clock + 10);
    return { code: 0 };
  });
  assert.equal(secondRun.ran, true, '同进程 60s 内再次续期绝不能被自身刚刚写入的 stateFile 误拦');
  assert.equal(secondRun.reused, false);
  assert.equal(secondExecs, 1);

  // 对比校验：异进程（pid 不同）在 60s 窗口内仍应识别为 peer 刚刷过并复用
  const snapAfter = CredLock.readCredentialSnapshot(credFile, { now: () => clock });
  const peerFresh = CredLock.isDiskCredentialFresh({
    before: snapAfter, after: snapAfter,
    state: { refreshedAt: clock - 3000, credHash: snapAfter.hash, pid: process.pid + 12345, owner: 'other-proc' },
    now: clock, currentPid: process.pid, waited: false,
  });
  assert.equal(peerFresh.fresh, true, '异进程在新鲜窗口内刷出的凭据仍必须正常复用');

  // 2) credPending（探针遇限流未验出）和 credRestored（写坏回滚旧凭据）均不得落盘 stateFile
  for (const kind of ['credPending', 'credRestored']) {
    const subRoot = path.join(root, kind);
    const subHome = path.join(subRoot, 'user');
    const subIso = path.join(subRoot, 'assistant', 'welink-home');
    const subLockDir = path.join(subRoot, 'locks');
    const subEnv = { ...process.env, USERPROFILE: subHome, HOME: subHome, CLAUDE_HUB_WELINK_LOCK_DIR: subLockDir };
    const expiredAt = Date.now() - 3600000;
    writeCred(subHome, makeCred(`${kind}_OLD`, { fetchedAtMs: expiredAt }), expiredAt);
    let probeIndex = 0;
    const res = await H.runIsolated(
      ['auth', 'login'],
      { env: subEnv, home: subIso, allowSetup: true, authAutomatic: true, credLock: { initialJitter: false, jitterMinMs: 0, jitterMaxMs: 0 } },
      async (args, opts) => {
        if (args[0] === 'auth' && args[1] === 'login') {
          writeCred(opts.env.USERPROFILE, makeCred(`${kind}_NEW`, { fetchedAtMs: Date.now() }), Date.now());
          return { code: 0, stdout: 'Login ok\n', stderr: '' };
        }
        probeIndex += 1;
        if (kind === 'credPending') {
          // 探针遇 429 → verdict='unknown' → credPending
          return { code: 1, stdout: '', stderr: 'HTTP 429 Too Many Requests' };
        }
        // credRestored：第 1 次探针（新凭据）缺签名判 bad，换回旧凭据后第 2 次探针成功 → credRestored
        if (probeIndex === 1) return { code: 1, stdout: '', stderr: 'Error: Response missing required fields (sign/nonce/timestamp).' };
        return { code: 0, stdout: '{"code":"0","data":[]}', stderr: '' };
      },
      W.authFailed,
    );
    assert.equal(res[kind], true, `应触发 ${kind} 标记`);
    const subPaths = CredLock.resolveLockPaths({ home: subHome, iso: subIso, env: subEnv, realHome: H.realUserHome() });
    assert.equal(fs.existsSync(subPaths.stateFile), false, `${kind} 绝不能写入共享刷新态 stateFile`);
  }
});
