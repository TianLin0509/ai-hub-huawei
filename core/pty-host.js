'use strict';
// 伪终端宿主：Windows 上优先用 node-pty 自带的新版 ConPTY（conpty.dll + OpenConsole.exe），
// 起不来再退回系统自带的 ConPTY。
//
// 2026-11-07 本机实测（Windows 11 26200，系统 ConPTY）：经伪终端送进 CLI 的文字，
// 一大批符号被系统 ConPTY 直接丢掉——1667 个测试字符丢 1197 个：中文引号 “”‘’、破折号、
// 省略号、箭头、①②、× ± °、制表符号、方块三角、表情；汉字、字母、全角标点不受影响。
// 用户打「只回复“完成”」，Codex 收到「只回复完成」，卡片上的乐观气泡也因此对不上原生记录、显示两遍。
// 同样的字符经 node-pty 自带的 ConPTY 一个不丢（探针见 tests/unit-pty-host.test.js 的说明）。
//
// AI_HUB_PTY_HOST=system 可退回系统 ConPTY（排查用）。
const fs = require('fs');
const path = require('path');

let cachedDir;
function bundledConptyDir() {
  if (cachedDir !== undefined) return cachedDir;
  cachedDir = null;
  try {
    const root = path.dirname(require.resolve('node-pty/package.json'))
      // 打包后 .node 从 app.asar.unpacked 加载，conpty.dll 要在它旁边
      .replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
    const dir = path.join(root, 'prebuilds', `${process.platform}-${process.arch}`, 'conpty');
    if (fs.existsSync(path.join(dir, 'conpty.dll')) && fs.existsSync(path.join(dir, 'OpenConsole.exe'))) cachedDir = dir;
  } catch { /* node-pty 不在：调用方自己会报错 */ }
  return cachedDir;
}

function bundledConptyWanted(env = process.env) {
  return process.platform === 'win32' && String(env.AI_HUB_PTY_HOST || '').toLowerCase() !== 'system' && !!bundledConptyDir();
}

let fallbackLogged = false;
// 与 pty.spawn 同参；只在 Windows + useConpty 时加 useConptyDll，失败一次就按系统 ConPTY 重来。
function spawnPty(ptyModule, file, args, options = {}) {
  if (process.platform === 'win32' && options.cwd && !isDirectory(options.cwd)) return spawnMissingDir(ptyModule, options);
  if (options.useConpty === false || !bundledConptyWanted()) return explainedSpawn(ptyModule, file, args, options);
  try {
    // 标出用的是自带 ConPTY：它会把括号粘贴里的换行（LF）当成 Ctrl+Enter 键，开了 kitty 键盘协议的程序（pi）收到的是键码（r39 实测）。
    return armStartupDa1(Object.assign(guardDeferredStart(ptyModule.spawn(file, args, { useConpty: true, ...options, useConptyDll: true }), options), { hubBundledConpty: true }));
  } catch (error) {
    if (!fallbackLogged) { fallbackLogged = true; console.warn('[pty-host] 自带 ConPTY 启动失败，退回系统 ConPTY：', error && error.message); }
    return explainedSpawn(ptyModule, file, args, options);
  }
}

// node-pty 在管道接通后的回调里才真正创建进程（WindowsPtyAgent._completePtyConnection），目录已被删（错误码 267）、
// 程序被删或被拦时，错误抛在回调里，spawn 的调用方接不住，整个 Hub 会退出（#3115 日志）。
// 在这里接住：把原因写进这个终端，再按「进程没起来就退出」通知，只影响这一个终端。
const START_FAILED_EXIT = 1;
function isDirectory(dir) { try { return fs.statSync(dir).isDirectory(); } catch { return false; } }
// 目录失效最常见，不走到创建失败那一步：在用户目录正常起一个马上退出的 cmd，把原因补进输出，改大小、关闭、退出都是普通终端的路径。
function spawnMissingDir(ptyModule, options) {
  console.warn('[pty-host] 工作目录不存在，终端没有打开：', options.cwd);
  const p = spawnPty(ptyModule, 'cmd.exe', ['/d', '/c', 'exit ' + START_FAILED_EXIT], { ...options, cwd: [require('os').homedir(), process.env.SystemRoot].find(d => d && isDirectory(d)) });
  const text = '\r\n' + startFailureText(new Error('error code: 267'), options.cwd) + '\r\n';
  const socket = p && p._agent && p._agent.outSocket;
  socket?.once?.('data', () => setImmediate(() => { try { socket.emit('data', text); } catch (e) { console.warn('[pty-host] 失败原因没显示出来：', e && e.message); } }));
  return p;
}
function startFailureText(error, cwd) {
  const raw = String(error && error.message || error);
  const code = (/error code: (\d+)/.exec(raw) || [])[1];
  if (code === '267') return `终端没有打开：工作目录不存在或已被移走（${cwd || '未指定'}）。请恢复这个目录，或换一个目录新建会话。`;
  return `终端没有打开：系统没能启动程序（${raw}）。请检查程序是否还在、有没有被安全软件拦截，再重新打开。`;
}
function guardDeferredStart(p, { cwd } = {}) {
  const agent = p && p._agent, complete = agent && agent._completePtyConnection, socket = agent && agent.outSocket;
  if (typeof complete !== 'function' || !socket) return p;
  agent._completePtyConnection = function () {
    try { return complete.call(agent); }
    catch (error) {
      console.warn('[pty-host] 终端进程没起来：', error && error.message, cwd || '');
      agent._exitCode = START_FAILED_EXIT;
      // 之后（含已排队的）改大小、清屏、关闭都不再碰原生终端：改大小会因「已退出」抛错；
      // 关闭只能由下面关一次，原生层没登记到进程退出，关两遍会堆损坏、整个进程崩溃。
      agent.resize = agent.clear = agent.kill = () => {};
      agent.inSocket?.on?.('error', () => {}); // 进程没起来，写进去的字没人收
      const finish = () => setImmediate(() => {
        try { socket.emit('data', '\r\n' + startFailureText(error, cwd) + '\r\n'); } catch (e) { console.warn('[pty-host] 失败原因没显示出来：', e && e.message); }
        // 自带 ConPTY 的关闭会顺手结束「进程句柄」，而进程没起来时那个句柄没初始化（conpty.cc PtyKill），结果不可控：不调，
        // 只断开管道。系统 ConPTY 没有这一步，照常关。
        if (!agent._useConptyDll) { try { agent._ptyNative.kill(agent._pty, false); } catch { /* 进程本来就没起来 */ } }
        try { p.hubStopStartupDa1?.(); agent.inSocket?.destroy?.(); } catch { /* 已收掉 */ }
        try { agent._conoutSocketWorker.dispose(); } catch { /* 已收掉 */ }
        socket.destroy(); // node-pty 在 close 时发 exit
      });
      // 退出通知要等 node-pty 在 ready_datapipe 里挂好 close 监听。
      if (socket.connecting || socket.pending) socket.once('ready_datapipe', finish); else finish();
    }
  };
  return p;
}

// 原生模块加载失败（conpty.node 被删、在压缩包临时目录里运行）时，界面上只看到一串英文路径。
// 换成能照着做的话，原始报错留在 cause 和日志里（core/archive-temp-run.js）。
function explainedSpawn(ptyModule, file, args, options) {
  try { return guardDeferredStart(ptyModule.spawn(file, args, options), options); }
  catch (error) {
    const message = require('./archive-temp-run').nativeLoadMessage(error);
    if (!message) throw error;
    console.warn('[pty-host] 终端原生模块加载失败：', error && error.message);
    throw Object.assign(new Error(message, { cause: error }), { code: 'PTY_NATIVE_MISSING' });
  }
}

// 启动 DA1 代答（2026-12-17）：自带 ConPTY（OpenConsole）一起来就发 DA1 查询 ESC[c，收到回答前整个终端卡住，约 3 秒超时才往下走。
// 主进程缓存的早期输出由 renderer 回灌时，历史查询的回答被滤掉（renderer.js _replayingSnapshot），所以没人答：
// Windows 上每个终端会话（Claude、DSH、PowerShell、Codex……）都白等这 3 秒。绿区 352/356 实测会话出现 0.7 s、claude.exe 3.7 s 才创建；
// 本机探针（probe/20261217-conpty-cursor-probe.js PROBE_DLL=1）不答 3.4–3.7 s、立刻答 0.54–0.63 s。
// 做法：起来后 10 秒内只代答 DA1（renderer 50 ms 内先答了就不代答）；写入口包一层，10 秒内剔掉 renderer 迟到的同一回答，
// 过了就原样放行（不留永久的「已代答」计数，之后程序自己发的查询照常由 renderer 回答，12-17 审查 P1）。
// 在这里统一做，DSH / Qwen / Pi 等驱动内部起的 PTY 也覆盖（12-17 审查 P1）。AI_HUB_PTY_DA1_FALLBACK=0 回到旧做法。
// 过滤窗口与代答窗口同长：窗口内新查询都会登记（filterReply 先认待答），窗口外不留计数（12-17 第二轮已知限制：原 12 s 时 10–12 s 间的新查询回答会被吞）
const STARTUP_DA1_MS = 10000, STARTUP_DA1_FILTER_MS = STARTUP_DA1_MS;
function armStartupDa1(p, { env = process.env, now = Date.now, setTimer } = {}) {
  if (!p || env.AI_HUB_PTY_DA1_FALLBACK === '0' || typeof p.write !== 'function' || typeof p.onData !== 'function') return p;
  const da = require('./channel/da-fallback');
  const rawWrite = p.write.bind(p);
  const state = { write: rawWrite };
  const t0 = now();
  let answering = true, filtering = true;
  const sub = p.onData(data => {
    if (!answering) return;
    if (now() - t0 > STARTUP_DA1_MS) { answering = false; return; }
    try { da.onPtyOutput(state, data, { waitMs: 50, da1Only: true, ...(setTimer ? { setTimer } : {}) }); } catch (error) { console.warn('[pty-host] startup DA1 fallback failed:', error && error.message); }
  });
  p.write = data => {
    if (filtering && state.hubDa && typeof data === 'string') {
      if (now() - t0 > STARTUP_DA1_FILTER_MS) filtering = false;
      else { data = da.filterReply(state, data).data; if (!data) return; }
    }
    return rawWrite(data);
  };
  p.hubStopStartupDa1 = () => { answering = false; filtering = false; if (state.hubDa) state.hubDa.pending = 0; try { sub && sub.dispose && sub.dispose(); } catch {} };
  return p;
}

module.exports = { spawnPty, guardDeferredStart, startFailureText, armStartupDa1, bundledConptyDir, bundledConptyWanted, _resetForTest() { cachedDir = undefined; fallbackLogged = false; } };
