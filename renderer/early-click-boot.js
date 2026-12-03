'use strict';
// 启动早期的点击接住（2026-12-04「绝不没有响应」）：首页「新建会话 / 新建群聊」、侧栏「新建会话」这几个按钮写在页面骨架里，
// 一打开就显示；但它们的点击处理要等主界面脚本加载到后面才挂上（renderer.js 的 createLaunchCenterController / createHomeWorkbench）。
// 慢机器上（CPU 限速 6 倍实测按钮出现后约数秒）这段时间点下去完全没反应。
// 这里在页面最开头接住这几个按钮的点击：按钮立刻显示「准备中…」并记下。主界面启动收尾时（renderer.js 启动「回到主页」之后）：
// - 用户仍在主页、启动中心没开：drain() 原样补点一次；
// - 用户已切去会话、群聊、别的页面，或启动中心已经开着：cancel()，只恢复按钮、不补点。
// 迟迟等不到启动收尾（启动失败或特别慢）时超时 cancel() 并提示「请再点一次」，不去点半初始化的处理。
// 收尾之后本模块撤掉监听，不再介入任何点击。
(function installEarlyClicks() {
  try {
    const SELECTOR = '[data-home-create], #btn-new, #btn-new-more';
    const TIMEOUT_MS = 15000;
    const HINT_MS = 4000;
    const pending = [];
    let ready = false;
    let outcome = '';   // 收尾方式：drain / cancel / timeout（测试与排障看）
    const state = { ready: () => ready, pending: () => pending.length, outcome: () => outcome };

    function tag(el, cls, text) {
      const span = document.createElement('span');
      span.className = cls;
      span.textContent = text;
      el.appendChild(span);
      return span;
    }

    function mark(el, on) {
      try {
        if (on) {
          el.setAttribute('aria-busy', 'true');
          el.dataset.earlyClick = 'pending';
          if (!el.querySelector('.hub-early-busy')) tag(el, 'hub-early-busy', '准备中…');
        } else {
          el.removeAttribute('aria-busy');
          delete el.dataset.earlyClick;
          el.querySelectorAll('.hub-early-busy').forEach(n => n.remove());
        }
      } catch { /* 按钮已不在 */ }
    }

    function onClick(event) {
      try {
        if (ready) return;
        const el = event.target && event.target.closest ? event.target.closest(SELECTOR) : null;
        if (!el) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        // 同一个按钮连点只记一次；不同按钮按最后一次为准（用户改主意了）。
        for (const p of pending.splice(0)) if (p !== el) mark(p, false);
        pending.push(el);
        mark(el, true);
      } catch (error) { console.warn('[early-click] click capture failed:', error && error.message); }
    }
    document.addEventListener('click', onClick, true);

    if (!document.getElementById('hub-early-click-style')) {
      const style = document.createElement('style');
      style.id = 'hub-early-click-style';
      style.textContent = '[data-early-click="pending"]{cursor:progress}'
        + '.hub-early-busy,.hub-early-hint{margin-left:8px;font-size:12px;font-weight:400;opacity:.8;white-space:nowrap}';
      (document.head || document.documentElement).appendChild(style);
    }

    // 收尾：撤掉接住、恢复按钮，交出记下的按钮（只收尾一次）。
    function finish(how) {
      if (ready) return null;
      ready = true;
      outcome = how;
      document.removeEventListener('click', onClick, true);
      const list = pending.splice(0);
      for (const el of list) mark(el, false);
      return list;
    }
    // 主界面挂上后可能重画过这些按钮：记下的旧节点不在页面上了，就按 id / 按钮类型找当前那一个。
    function current(el) {
      if (el.isConnected) return el;
      if (el.id) return document.getElementById(el.id);
      const intent = el.dataset && el.dataset.homeCreate;
      return intent ? document.querySelector(`[data-home-create="${intent}"]`) : null;
    }

    // 用户仍在主页时调用：把记下的那一下原样补点（走按钮自己的处理）。返回补点了几个。
    state.drain = function drain() {
      const list = finish('drain');
      if (!list) return 0;
      for (const el of list) {
        const now = current(el);
        try { if (now && !now.disabled) now.click(); } catch (error) { console.warn('[early-click] replay failed:', error && error.message); }
      }
      return list.length;
    };

    // 不补点的收尾：恢复按钮；给了 hint 就在按钮上短暂显示一句（例如「请再点一次」）。返回放弃了几个。
    state.cancel = function cancel(hint, how = 'cancel') {
      const list = finish(how);
      if (!list) return 0;
      if (hint) {
        for (const el of list) {
          const now = current(el);
          if (!now) continue;
          try {
            const span = tag(now, 'hub-early-hint', hint);
            setTimeout(() => { try { span.remove(); } catch { /* 已不在 */ } }, HINT_MS);
          } catch { /* 按钮已不在 */ }
        }
      }
      return list.length;
    };

    window.__hubEarlyClicks = state;
    // 兜底：主界面启动出错或特别慢、迟迟走不到收尾时，页面加载完 15 秒后放弃这一下（不去点可能还没初始化完的处理），
    // 恢复按钮并提示再点一次，不让「准备中…」挂一辈子。
    window.addEventListener('load', () => { setTimeout(() => { if (!ready) state.cancel('请再点一次', 'timeout'); }, TIMEOUT_MS); }, { once: true });
  } catch (error) {
    console.warn('[early-click] install failed:', error && error.message);
  }
})();
