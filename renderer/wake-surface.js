'use strict';
// 唤醒即可读、可打字（休眠变多后体验的关键）。
// 原来点开休眠会话后整屏换成转圈占位，历史和输入框都要等进程起来、session-created 到了才出现。
// 现在点开就画历史卡片和输入框；这期间发的话先挂在卡片上「排队中 · 唤醒后自动发送」，唤醒完成后走原来的发送路径
// （发送仍走 session:send-prompt 的提交闭环，由主进程等 CLI 就绪再提交）。输入框下方的状态行写当前在做哪一步和已用秒数。
// 2026-12-07：原来在输入框上方另浮一条唤醒条，和状态行说同一件事；现在只写进状态行（lineFor），
// 失败的「重试」也是状态行的按钮，不再另画浮条。
//
// 本模块只管：唤醒进行中的登记、等待唤醒完成的 Promise、状态行的绘制。不发 IPC、不碰会话 Map 以外的状态。

const STEP_TEXT = {
  checking: '确认会话没被别处占用',
  starting: '启动 {engine} 进程',
  connecting: '连接 {engine}',
  terminal: '{engine} 终端启动中',
  fallback: '卡片模式暂不可用，改用终端方式',
};
const WAIT_FALLBACK_MS = 120000;

function engineName(session) {
  const kind = String(session?.kind || '').replace(/-resume$/, '');
  if (/^claude/.test(kind)) return 'Claude';
  if (/^codex/.test(kind)) return 'Codex';
  if (/^gemini/.test(kind)) return 'Antigravity';
  if (/^codeagent/.test(kind)) return 'CodeAgent';
  return 'CLI';
}

function stepText(step, session) {
  return String(STEP_TEXT[step] || '唤醒会话').replace('{engine}', engineName(session));
}

function formatElapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? `${s} 秒` : `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
}

function createWakeSurface({
  document,
  getSession,
  getActiveSessionId,
  onRetry = null,
  onChange = null,
  now = () => Date.now(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  setTick = setInterval,
  clearTick = clearInterval,
  fallbackMs = WAIT_FALLBACK_MS,
} = {}) {
  const waking = new Map(); // sessionId -> { startedAt, step, error, waiters:Set }
  let tick = null;

  // 只有进行中的唤醒要每 250 ms 走秒；全是失败项（静态文字）时不走，窗口看不见时这一拍跳过（审查 r1 P1-4）。
  const anyActive = () => [...waking.values()].some(w => w.step !== 'failed');
  function ensureTick() {
    if (tick || !anyActive()) return;
    tick = setTick(() => { if (!document.hidden) paint(); }, 250);
  }
  function stopTickIfIdle() {
    if (tick && !anyActive()) { clearTick(tick); tick = null; }
  }

  function begin(sessionId, step = 'checking') {
    let w = waking.get(sessionId);
    if (!w) { w = { startedAt: now(), step, error: null, waiters: new Set() }; waking.set(sessionId, w); }
    else { w.step = step; w.error = null; w.retrying = false; }
    ensureTick();
    paint();
    return w;
  }

  function setStep(sessionId, step) {
    const w = waking.get(sessionId);
    if (!w) return;
    w.step = step;
    paint();
  }

  // 唤醒完成：session-created 到了（结构化 Claude 之后的「连接中」由状态行继续跟，直到连上）。
  function settle(sessionId, outcome = 'ok') {
    const w = waking.get(sessionId);
    if (!w) return;
    for (const done of [...w.waiters]) done(outcome);
    w.waiters.clear();
    if (outcome !== 'ok') { w.error = String(outcome); w.step = 'failed'; stopTickIfIdle(); paint(); return; }
    const s = getSession(sessionId);
    // 结构化（Claude stream-json、Antigravity / Codex 等原生连接）进程起来后还要连一会儿：状态行继续写「连接 …」直到连上。
    const conn = String(s?.nativeRuntime?.connection || '');
    if (s && s.runtimeBackend && (['connecting', 'starting'].includes(conn) || (s.runtimeBackend === 'claude-stream-json' && !conn))) {
      w.step = 'connecting';
      paint();
      return;
    }
    clear(sessionId);
  }

  function fail(sessionId, error) {
    const w = waking.get(sessionId) || begin(sessionId);
    const message = String(error && error.message || error || '唤醒没有成功');
    for (const done of [...w.waiters]) done('failed');
    w.waiters.clear();
    w.step = 'failed';
    w.error = message;
    stopTickIfIdle();
    paint();
  }

  // 放弃这次唤醒（切走、没起成）：还在等的发送按「没唤醒」结算（原文放回输入框），不当成功（审查 #2）。
  function clear(sessionId) {
    const w = waking.get(sessionId);
    if (!w) return;
    for (const done of [...w.waiters]) done('failed');
    waking.delete(sessionId);
    stopTickIfIdle();
    // 去重记录跟着清掉：1 秒内「开始 → 清除 → 再开始」时文字和上次一样，不清就会晚一拍才出「正在唤醒」。
    lastShown = null;
    notify();
  }

  function isWaking(sessionId) {
    const w = waking.get(sessionId);
    return !!w && w.step !== 'failed' && w.step !== 'connecting';
  }

  /**
   * 等唤醒完成（session-created 到达）。结果：'ok' 可以发了；'failed' 唤醒失败；'timeout' 兜底超时。
   * 兜底计时从最后一次进展（换步骤）算起，不会因为机器忙被误判。
   */
  function waitAwake(sessionId) {
    const w = waking.get(sessionId);
    if (!w || !isWaking(sessionId)) return Promise.resolve('ok');
    return new Promise(resolve => {
      let timer = null;
      let lastStep = w.step;
      const done = (outcome) => { if (timer) clearTimer(timer); w.waiters.delete(done); resolve(outcome); };
      const arm = () => {
        timer = setTimer(() => {
          if (waking.get(sessionId) === w && w.step !== lastStep && isWaking(sessionId)) { lastStep = w.step; arm(); return; }
          done('timeout');
        }, fallbackMs);
      };
      w.waiters.add(done);
      arm();
    });
  }

  // 状态变了：请输入框重画状态行（renderer 的 scheduleFloatingBarState，按帧合并）。
  function notify() { if (typeof onChange === 'function') { try { onChange(); } catch {} } }
  // 每 250 ms 走一拍，但状态行只在整秒文字变了才需要重画（2026-12-07 复审）：文字没变就不通知。
  let lastShown = null;
  function notifyIfChanged() {
    const shown = JSON.stringify([...waking.keys()].map(sid => [sid, lineFor(sid)]));
    if (shown === lastShown) return;
    lastShown = shown;
    notify();
  }

  function paint() {
    // 结构化 Claude 的「连接中」一连上就收起。
    for (const [sid, w] of waking) {
      // 失败项：会话已关、或已经醒了（别处唤醒成功）就收掉，不留在登记表里。
      if (w.step === 'failed') {
        const s = getSession(sid);
        if (!s || s.status !== 'dormant') waking.delete(sid);
        continue;
      }
      if (w.step !== 'connecting') continue;
      const s = getSession(sid);
      if (!s || s.status === 'dormant' || s.nativeRuntime?.connection === 'connected'
        || ['disconnected', 'failed', 'exited', 'closed'].includes(String(s.nativeRuntime?.connection || ''))) {
        waking.delete(sid);
      }
    }
    stopTickIfIdle();
    notifyIfChanged();
  }

  /**
   * 状态行这一句：{ text, failed, retrying, canRetry }；不在唤醒中返回 null（状态行照常显示原内容）。
   */
  function lineFor(sessionId) {
    const w = sessionId ? waking.get(sessionId) : null;
    if (!w) return null;
    if (w.step === 'failed') {
      return { text: `唤醒没有成功：${w.error || '原因未知'}。排队的话已放回输入框`, failed: true,
        retrying: !!w.retrying, canRetry: typeof onRetry === 'function' };
    }
    const elapsed = now() - w.startedAt;
    let text = `正在唤醒 · ${stepText(w.step, getSession(sessionId))}`;
    if (elapsed >= 1000) text += ` · 已用 ${formatElapsed(elapsed)}`;
    text += ' · 现在发的话会排队，唤醒后自动发送';
    return { text, failed: false, retrying: false, canRetry: false };
  }

  // 状态行「重试」：点下去立刻变「重试中…」；重试回调提前返回（没真正发起）时恢复可点。
  function retry(sessionId) {
    const w = waking.get(sessionId);
    if (!w || w.step !== 'failed' || w.retrying || typeof onRetry !== 'function') return;
    w.retrying = true;
    notify();
    let res;
    try { res = onRetry(sessionId); } catch {}
    Promise.resolve(res).catch(() => {}).finally(() => {
      const cur = waking.get(sessionId);
      if (cur === w && w.step === 'failed') { w.retrying = false; notify(); }
    });
  }

  return { begin, setStep, settle, fail, clear, isWaking, waitAwake, paint, lineFor, retry, stateOf: sid => waking.get(sid) || null };
}

module.exports = { createWakeSurface, stepText, formatElapsed, engineName, WAIT_FALLBACK_MS };
