'use strict';
// 唤醒即可读、可打字（休眠变多后体验的关键）。
// 原来点开休眠会话后整屏换成转圈占位，历史和输入框都要等进程起来、session-created 到了才出现。
// 现在点开就画历史卡片和输入框；这期间发的话先挂在卡片上「排队中 · 唤醒后自动发送」，唤醒完成后走原来的发送路径
// （发送仍走 session:send-prompt 的提交闭环，由主进程等 CLI 就绪再提交）。输入框上方一条状态行写当前在做哪一步和已用秒数。
//
// 本模块只管：唤醒进行中的登记、等待唤醒完成的 Promise、状态行的绘制。不发 IPC、不碰会话 Map 以外的状态。

const STEP_TEXT = {
  checking: '确认会话没被别处占用',
  starting: '启动 {engine} 进程',
  connecting: '连接 {engine}',
  terminal: '{engine} 终端启动中',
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
    else { w.step = step; w.error = null; }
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
    removeStrip(sessionId);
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

  function removeStrip(sessionId) {
    for (const el of document.querySelectorAll('.wake-status-strip')) {
      if (!sessionId || el.dataset.sessionId === sessionId) el.remove();
    }
  }

  function paint() {
    const active = getActiveSessionId();
    // 结构化 Claude 的「连接中」一连上就收起。
    for (const [sid, w] of waking) {
      // 失败项：会话已关、或已经醒了（别处唤醒成功）就收掉，不留在登记表里。
      if (w.step === 'failed') {
        const s = getSession(sid);
        if (!s || s.status !== 'dormant') { waking.delete(sid); removeStrip(sid); }
        continue;
      }
      if (w.step !== 'connecting') continue;
      const s = getSession(sid);
      if (!s || s.status === 'dormant' || s.nativeRuntime?.connection === 'connected'
        || ['disconnected', 'failed', 'exited', 'closed'].includes(String(s.nativeRuntime?.connection || ''))) {
        waking.delete(sid); removeStrip(sid);
      }
    }
    stopTickIfIdle();
    for (const el of document.querySelectorAll('.wake-status-strip')) if (el.dataset.sessionId !== active) el.remove();
    const w = active ? waking.get(active) : null;
    if (!w) return;
    const bar = [...document.querySelectorAll('.floating-input-bar')].find(b => b.dataset.sessionId === active);
    if (!bar) return;
    // 挂在输入栏里、绝对定位浮在它上方：不改变输入栏高度，卡片区底边（--fi-bar-h）不跟着跳。
    let el = bar.querySelector(':scope > .wake-status-strip');
    if (!el) {
      el = document.createElement('div');
      el.className = 'wake-status-strip';
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
      el.dataset.sessionId = active;
      const dot = document.createElement('span'); dot.className = 'wake-status-dot';
      const text = document.createElement('span'); text.className = 'wake-status-text';
      el.append(dot, text);
      bar.prepend(el);
    }
    el.dataset.step = w.step;
    el.classList.toggle('failed', w.step === 'failed');
    const text = el.querySelector('.wake-status-text');
    const session = getSession(active);
    const elapsed = now() - w.startedAt;
    let line;
    if (w.step === 'failed') {
      line = `唤醒没有成功：${w.error || '原因未知'}。排队的话已放回输入框，可以重试。`;
    } else {
      line = `正在唤醒 · ${stepText(w.step, session)}`;
      if (elapsed >= 1000) line += ` · 已用 ${formatElapsed(elapsed)}`;
      line += ' · 现在发的话会排队，唤醒后自动发送';
    }
    if (text.textContent !== line) text.textContent = line;
    let retry = el.querySelector('.wake-status-retry');
    if (w.step === 'failed' && typeof onRetry === 'function') {
      if (!retry) {
        retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'wake-status-retry';
        retry.textContent = '重试';
        retry.addEventListener('click', () => { retry.disabled = true; retry.textContent = '重试中…'; onRetry(active); });
        el.appendChild(retry);
      }
    } else if (retry) retry.remove();
  }

  return { begin, setStep, settle, fail, clear, isWaking, waitAwake, paint, stateOf: sid => waking.get(sid) || null };
}

module.exports = { createWakeSurface, stepText, formatElapsed, engineName, WAIT_FALLBACK_MS };
