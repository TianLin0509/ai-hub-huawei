'use strict';
// 进程出生时间查询的退路（审查 r1 P1-1 / P1-2）：
// - 后台 PowerShell 起不来（被策略拦、不存在）：不算热，同步查询回「不可用」，owned-process 退回旧的一次性 powershell，照样核对出来；
// - 后台 shell 卡住不回答：异步预热到时结束后台线程，不让接下来的同步核对在同一个卡死的线程上再等满。
// 每个用例在独立的 node 子进程里跑（模块内有全局状态），用 AI_HUB_BIRTH_HELPER_SHELL 换掉后台 shell。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const win = { skip: process.platform !== 'win32' && '只有 Windows 走常驻 PowerShell' };
const ROOT = path.join(__dirname, '..');

function runChild(code, env) {
  // 子进程里按仓库目录载入 core 模块（不写成相对 require 字样，免得公开版封装扫描当成真依赖）。
  code = "const core = name => require(require('node:path').join(process.cwd(), 'core', name));\n" + code;
  const r = spawnSync(process.execPath, ['-e', code], { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', windowsHide: true, timeout: 90000 });
  const line = String(r.stdout).trim().split(/\r?\n/).pop();
  try { return JSON.parse(line); } catch { throw new Error('child output: ' + r.stdout + r.stderr); }
}

test('后台 PowerShell 起不来：同步查询回不可用、不算热；owned-process 后台退回一次性 powershell 照样核对出启动时间', win, () => {
  const out = runChild(`
    const helper = core('process-birth-helper');
    const r = helper.birthSync(process.ppid, { waitMs: 10000 });
    const state = helper._state();
    const owned = core('owned-process');
    owned.prefetch([process.ppid]).then(() => {
      const birth = owned.startedAt(process.ppid);
      console.log(JSON.stringify({ r, warm: state.warm, birthOk: Number.isFinite(birth) && birth > 0 }));
      process.exit(0);
    });
  `, { AI_HUB_BIRTH_HELPER_SHELL: path.join(ROOT, 'no-such-shell-' + Date.now() + '.exe') });
  assert.deepEqual(out.r, { ok: false, reason: 'unavailable' });
  assert.equal(out.warm, false, '没查成不能算热');
  assert.equal(out.birthOk, true, '后台退回一次性 powershell 照样拿到启动时间');
});

test('后台 PowerShell 起不来：异步预热回 false、不算热', win, () => {
  const out = runChild(`
    const helper = core('process-birth-helper');
    helper.warmAsync({ timeoutMs: 10000 }).then(ok => { console.log(JSON.stringify({ ok, warm: helper.isWarm() })); process.exit(0); });
  `, { AI_HUB_BIRTH_HELPER_SHELL: path.join(ROOT, 'no-such-shell-' + Date.now() + '.exe') });
  assert.deepEqual(out, { ok: false, warm: false });
});

test('后台 shell 卡住不回答：异步预热到时结束后台线程、不算热，并立即退回旧办法', win, () => {
  const out = runChild(`
    const helper = core('process-birth-helper');
    (async () => {
      const t0 = Date.now();
      const first = await helper.warmAsync({ timeoutMs: 1500 });
      const afterFirst = helper._state();
      const second = await helper.warmAsync({ timeoutMs: 1500 });
      const afterSecond = helper._state();
      const sync = helper.birthSync(process.ppid, { waitMs: 3000 });
      console.log(JSON.stringify({ first, afterFirst, second, afterSecond, sync, ms: Date.now() - t0 }));
      process.exit(0);
    })();
  `, { AI_HUB_BIRTH_HELPER_SHELL: process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe' });
  assert.equal(out.first, false);
  assert.deepEqual(out.afterFirst, { hasWorker: false, broken: true, warm: false }, '卡住的后台线程已结束，一次就 5 分钟内退回旧办法（复审 r2）');
  assert.equal(out.second, false, '退回期间不再拉起后台线程');
  assert.equal(out.afterSecond.broken, true);
  assert.deepEqual(out.sync, { ok: false, reason: 'unavailable' }, '退回期间同步查询立即回不可用，不再等');
  assert.ok(out.ms < 8000, '没有在卡住的线程上再等满：' + out.ms);
});

test('打开会话的占用检查：有活着的占用行时先在后台查好进程启动时间，再同步核对', () => {
  const src = require('node:fs').readFileSync(path.join(ROOT, 'main', 'ipc', 'session-handlers.js'), 'utf8').replace(/\r\n/g, '\n');
  const at = src.indexOf("ipcMain.handle('session:open-status', async");
  assert.ok(at > 0);
  const body = src.slice(at, src.indexOf('});', at));
  assert.match(body, /if \(owners\?\.needsBirthCheck\?\.\(sessionId\)\) \{ try \{ await owners\.prefetchBirths\(\);/);
  assert.ok(body.indexOf('prefetchBirths()') < body.indexOf('owners?.owner(sessionId, true)'), '查好在占用核对之前');
});

// 复审 r2 P1-2：任意路径主线程同步阻塞 ≤5 秒。用 node 脚本充当「答完第一次就卡住」的后台 PowerShell：
// 预热成功（算热）→ 下一次同步查询卡住，最多等 4.5 秒就回超时 → 再下一次不在新线程上等冷启动，立即回不可用，
// owned-process 走旧的一次性 powershell（自带 5 秒上限）。
test('常驻 PowerShell 热了之后卡住：同步查询最多等 4.5 秒；之后立即走旧路径，不再等冷启动', win, () => {
  const fake = path.join(require('node:os').tmpdir(), 'birth-hang-once-' + process.pid + '.js');
  require('node:fs').writeFileSync(fake, "let n=0;process.stdin.setEncoding('utf8');process.stdin.on('data',d=>{for(const l of d.split('\\n')){const pid=l.trim();if(!pid)continue;if(++n===1)process.stdout.write(pid+' '+(Date.now()-60000)+'\\n');}});setInterval(()=>{},1e6);");
  try {
    const out = runChild(`
      const helper = core('process-birth-helper');
      (async () => {
        const warmed = await helper.warmAsync({ timeoutMs: 15000 });
        let t = Date.now(); const hung = helper.birthSync(process.ppid, { waitMs: 60000 }); const hungMs = Date.now() - t;
        const after = helper._state();
        t = Date.now(); const next = helper.birthSync(process.ppid); const nextMs = Date.now() - t;
        t = Date.now(); let legacyOk = false; const owned = core('owned-process'); await owned.prefetch([process.ppid]); try { legacyOk = Number.isFinite(owned.startedAt(process.ppid)); } catch {} const legacyMs = Date.now() - t;
        console.log(JSON.stringify({ warmed, hung, hungMs, after, next, nextMs, legacyOk, legacyMs }));
        process.exit(0);
      })();
    `, { AI_HUB_BIRTH_HELPER_SHELL: process.execPath, AI_HUB_BIRTH_HELPER_ARGS: JSON.stringify([fake]) });
    assert.equal(out.warmed, true, '第一次答了：算热');
    assert.deepEqual(out.hung, { ok: false, reason: 'timeout' });
    assert.ok(out.hungMs <= 5000, '卡住的那次同步等待 ≤5 秒：' + out.hungMs);
    assert.deepEqual(out.after, { hasWorker: false, broken: true, warm: false });
    assert.deepEqual(out.next, { ok: false, reason: 'unavailable' });
    assert.ok(out.nextMs < 500, '下一次不再等：' + out.nextMs);
    assert.equal(out.legacyOk, true, '后台退回一次性 powershell 照样核对出启动时间（常驻的 5 分钟内不再拉起）');
    assert.ok(out.legacyMs <= 10000, '后台查询有上限：' + out.legacyMs);
  } finally { try { require('node:fs').unlinkSync(fake); } catch {} }
});

test('冷的时候同步查询不等冷启动：立即回不可用（真实 PowerShell 冷启动）', win, () => {
  const out = runChild(`
    const helper = core('process-birth-helper');
    const t = Date.now(); const r = helper.birthSync(process.ppid, { waitMs: 60000 }); const ms = Date.now() - t;
    console.log(JSON.stringify({ r, ms })); process.exit(0);
  `, {});
  assert.deepEqual(out.r, { ok: false, reason: 'unavailable' });
  assert.ok(out.ms < 500, '冷时同步查询耗时 ' + out.ms + 'ms');
});
