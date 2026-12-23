'use strict';
// 「手动登录」各入口共用的一小段流程（2026-12-17，复审 Codex P0-1 / P1-2 / P1-4）：
// 调主进程 w3-login:manual，挂一次性 w3-login:state 监听，按推送给阶段提示，落到终态（或 6 分钟兜底）时回调一次并摘掉监听。
// 要点：
// - IPC 返回值是「返回那一刻」的状态，可能比已收到的推送旧：只用它判断「启动了没有」，终态以推送 / 事后再查的 w3-login:status 为准。
// - 真正打开之前不说「已在默认浏览器打开」：先说「正在打开登录页…」，等推送 reason 落到浏览器等待 / Edge 窗口再换提示。
// - IPC 抛异常、登录中心没启用、返回就不是 logging-in（已暂停、已出终态）时立即结束，不让界面一直等。

const TEXT = {
  opening: '正在打开登录页…',
  browser: '请在浏览器里完成 w3 登录，登好会自动回到 HUB-H',
  edge: '请在弹出的 Edge 窗口里完成登录',
  ok: 'w3 已登录',
  ipcError: 'w3 登录入口没有响应，请稍后再点「手动登录」',
  pipe: '这台电脑的 Edge 不支持 HUB-H 的登录通道，HUB-H 没法保存 w3 登录。修复或更新 Edge 后再试',
  disabled: 'w3 登录中心已关闭，点右上角 w3 打开后再试',
  timeout: '6 分钟还没登上 w3，可点右上角 w3 查看进度',
  failed: 'w3 这次没有登录上',
  parked: '浏览器里的登录已暂存，修好后点右上角 w3 的「重新确认」生效',
  pipeParked: '浏览器里已登好，但这台电脑的 Edge 暂时存不进 HUB-H；修好 Edge 后 10 分钟内点右上角 w3 的「重新确认」生效',
};
// 这几种是这次登录本身的结果（取消、超时、浏览器没登成），管道不可用时也照实说，不吞成「Edge 不支持」（复审 r5 P1-2）。
const OWN_RESULT = new Set(['timeout', 'cancelled', 'browser-cancelled', 'browser-failed', 'browser-busy']);
const TIMEOUT_MS = 6 * 60 * 1000;
const TERMINAL = new Set(['ok', 'need-login', 'error']);
const isStatus = s => !!s && typeof s === 'object' && typeof s.state === 'string';
const isTerminal = s => isStatus(s) && TERMINAL.has(s.state);

// 运行中的推送 → 阶段提示（空串 = 不换提示，例如正在停旧的那次、正在免密）。
function stageOf(s) {
  if (!isStatus(s) || s.state !== 'logging-in') return '';
  if (s.reason === 'browser-waiting' || s.reason === 'browser-still-waiting') return TEXT.browser;
  if (/^waiting-/.test(s.reason)) return require('../core/w3-login/state').reasonText(s.reason, s);
  if (s.reason === 'opening-edge' || !s.reason) return TEXT.edge;
  return '';
}

// 终态 → 一句白话（成功返回 TEXT.ok）。synthetic：ipc-error / timeout 由本模块造出，不是主进程状态。
function resultText(s, synthetic = '') {
  if (synthetic === 'ipc-error') return TEXT.ipcError;
  if (synthetic === 'timeout') return TEXT.timeout;
  if (!isStatus(s)) return TEXT.failed;
  if (s.state === 'ok') return TEXT.ok;
  if (s.pipeHandoff) return require('../core/w3-login/state').reasonText('pipe-unsupported', s);
  if (s.parked && (s.pipeUnsupported || s.reason === 'pipe-unsupported')) return TEXT.pipeParked;
  if (s.reason === 'pipe-unsupported' || (s.pipeUnsupported && !OWN_RESULT.has(s.reason))) return TEXT.pipe;
  if (s.enabled === false && !s.paused && !s.pipeUnsupported) return TEXT.disabled; // 管道不可用时的本次结果照实说（复审 r6 P2-1）
  let why = '';
  try { why = require('../core/w3-login/state').reasonText(s.reason, s); } catch { why = ''; }
  why = why || TEXT.failed;
  return s.parked ? `${why}。${TEXT.parked}` : why;
}

// onStage(text)：阶段提示，变了才调；onDone(status, { ok, text, synthetic })：只调一次。
// 返回 { dispose() }：入口再点一次或页面关掉时调用，摘掉监听、清掉兜底计时，不再回调。
function manualLogin({ ipcRenderer, onStage = () => {}, onDone = () => {}, timeoutMs = TIMEOUT_MS,
  setTimer = (fn, ms) => { const t = setTimeout(fn, ms); t?.unref?.(); return t; }, clearTimer = id => clearTimeout(id) } = {}) {
  let done = false, replied = false, sawBusy = false, stage = '', timer = null;
  const say = text => { if (text && text !== stage && !done) { stage = text; try { onStage(text); } catch { /* 入口自己的提示出错不影响流程 */ } } };
  const onState = (_e, s) => {
    if (done || !isStatus(s)) return;
    if (s.state === 'logging-in') { sawBusy = true; say(stageOf(s)); return; }
    // 还没看到这次登录起来、也没收到回复前的终态推送，可能是点之前别的检查落的：先不算，等回复裁决。
    if (isTerminal(s) && (sawBusy || replied)) finish(s);
  };
  function dispose() {
    done = true;
    if (timer != null) { clearTimer(timer); timer = null; }
    if (typeof ipcRenderer?.removeListener === 'function') ipcRenderer.removeListener('w3-login:state', onState);
  }
  function finish(s, synthetic = '') {
    if (done) return;
    dispose();
    try { onDone(s, { ok: !synthetic && isStatus(s) && s.state === 'ok', text: resultText(s, synthetic), synthetic }); } catch { /* 入口回调出错不影响收尾 */ }
  }
  say(TEXT.opening);
  ipcRenderer.on('w3-login:state', onState);
  // 兜底到点先查一次最新状态：主进程还在正常登录（浏览器登好后等后台 Edge 名额等）就接着等，最多再等 3 轮（复审 r2 P1-4）。
  let rounds = 0;
  const onTimer = async () => {
    timer = null;
    if (done) return;
    let s = null;
    try { s = await ipcRenderer.invoke('w3-login:status'); } catch { s = null; }
    if (done) return;
    if (isStatus(s) && s.state === 'logging-in' && rounds < 3) { rounds += 1; timer = setTimer(onTimer, timeoutMs); return; }
    if (isTerminal(s) && sawBusy) { finish(s); return; }
    finish(null, 'timeout');
  };
  timer = setTimer(onTimer, timeoutMs);
  const latest = async fallback => {
    let s = null;
    try { s = await ipcRenderer.invoke('w3-login:status'); } catch { s = null; }
    return isStatus(s) ? s : fallback;
  };
  void (async () => {
    await null; // 回调一律异步：入口拿到返回的句柄之后才可能收到 onDone
    if (done) return;
    let r;
    try { r = await ipcRenderer.invoke('w3-login:manual'); } catch { r = undefined; replied = true; finish(null, 'ipc-error'); return; }
    replied = true;
    if (done) return;
    if (!isStatus(r)) { finish(null, 'ipc-error'); return; }
    // 管道不可用时手动登录照样走默认浏览器：enabled=false 且 logging-in 是正常的「起来了」（复审 r5 P1-2）。
    if (r.state !== 'logging-in') {
      // 没起来（未启用、已暂停、已出终态）：立即结束，以最新状态为准（回复本身不覆盖期间的推送）。
      const s = await latest(r);
      if (done) return;
      if (s.state === 'logging-in' && (s.enabled !== false || s.pipeUnsupported)) { sawBusy = true; say(stageOf(s)); return; } // 期间别处拉起了登录：跟着它
      finish(r.enabled === false ? { ...s, enabled: false, pipeUnsupported: s.pipeUnsupported || r.pipeUnsupported } : s);
      return;
    }
    // 起来了：回复可能比推送旧，只在还没收到推送时用它定阶段；再查一次最新，补上可能漏掉的终态推送。
    if (!sawBusy) say(stageOf(r));
    sawBusy = true;
    const s = await latest(null);
    if (!done && isTerminal(s)) finish(s);
  })();
  return { dispose };
}

module.exports = { manualLogin, resultText, stageOf, TEXT, TIMEOUT_MS };
