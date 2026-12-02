'use strict';
// 以前这批同事点底栏「立即重启」直接替换并退出，正在回答的会话全部断在半路、没有任何提示。
//   mode 'auto'  ：没有会话在回答 → 照旧直接替换（与以前逐字一致，不多弹窗）；有 → 回 needsConfirm，让人选。
//   mode 'wait'  ：等答完再重启。全部空闲才替换，不设截止时间，可以随时取消。
//   mode 'now'   ：仍然立即重启（打断正在回答的会话；重启后侧栏的「续跑」卡负责接上）。
//   mode 'cancel'：取消等待。
// 判忙口径在 core/session-busy.js（公司重启关口同一份）。
const POLL_MS = 3000;

function createLocalRestartGate({ controller, listAnswering, onChange = () => {}, pollMs = POLL_MS, now = Date.now,
  setIntervalFn = setInterval, clearIntervalFn = clearInterval } = {}) {
  if (!controller || typeof listAnswering !== 'function') throw new Error('本机重启关口缺少更新控制器或判忙函数');
  let wait = null, timer = null;
  const answering = () => { try { return listAnswering() || []; } catch { return []; } };
  const text = list => `${list.length} 个会话正在回答`;
  const items = list => list.map(x => ({ kind: 'local', title: x.title || null, sessionId: x.sessionId || null }));
  const viewState = () => (controller.view ? controller.view() : controller.getState());
  const stop = () => { if (timer) { clearIntervalFn(timer); timer = null; } };
  const changed = () => { try { onChange(viewState()); } catch { /* 只影响界面刷新 */ } };

  function view() {
    if (!wait) return null;
    const list = answering();
    const waitedMin = Math.max(0, Math.floor((now() - wait.since) / 60000));
    return { local: true, noDeadline: true, op: 'update', target: wait.target, count: list.length, bridgeCount: 0, queued: 0,
      since: wait.since, deadline: null, items: items(list),
      text: list.length ? `等 ${text(list)}答完再重启，已等 ${waitedMin} 分钟` : '会话都答完了，马上重启' };
  }
  function applyNow() {
    wait = null; stop();
    return controller.apply();
  }
  function tick() {
    if (!wait) return stop();
    // 等待期间更新包没了（固定了当前版本、被丢弃）：不再等，也不重启。
    if (controller.getState().phase !== 'ready') { wait = null; stop(); changed(); return; }
    if (answering().length) return;
    try { applyNow(); } catch { wait = null; stop(); }
    changed();
  }
  function apply({ mode = 'auto' } = {}) {
    if (mode === 'cancel') { wait = null; stop(); changed(); return viewState(); }
    if (mode === 'now') return applyNow();
    const st = controller.getState();
    if (st.phase !== 'ready') return applyNow(); // 控制器自己报「更新还没有下载好」
    const list = answering();
    if (!list.length) return applyNow();
    if (mode === 'wait') {
      if (!wait) wait = { since: now(), target: st.latest?.version || null };
      if (!timer) { timer = setIntervalFn(tick, pollMs); timer?.unref?.(); }
      changed();
      return viewState();
    }
    return { ...viewState(), needsConfirm: true,
      confirm: { local: true, noDeadline: true, count: list.length, bridgeCount: 0, queued: 0, text: text(list), items: items(list) } };
  }
  return { apply, view, waiting: () => !!wait, dispose: stop };
}

module.exports = { createLocalRestartGate, POLL_MS };
