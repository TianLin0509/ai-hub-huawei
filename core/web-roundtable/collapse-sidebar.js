'use strict';

// Runs only in the isolated world of a visible roundtable member. Prefer the
// site's own close control so its normal expand button remains available.
function foldHistory(site) {
  if (window.__hubRoundtableHistory || !document.documentElement) return;
  const sites = {
    chatgpt: '#stage-slideover-sidebar, [data-testid="sidebar"], #sidebar',
    gemini: 'mat-sidenav, bard-sidenav, side-navigation',
    deepseek: '[class*="sidebar" i], [data-testid="sidebar"]',
    qwen: '.sidebar, .chat-sidebar, [class*="sidebar" i]',
    kimi: '.sidebar, .chat-sidebar, [class*="sidebar" i]',
    doubao: '[data-testid="sidebar"], [class*="sidebar" i]'
  };
  if (!Object.hasOwn(sites,site)) return;
  window.__hubRoundtableHistory = true;
  const visible = n => n?.isConnected && n.getClientRects().length &&
    getComputedStyle(n).visibility !== 'hidden' && !n.closest('[inert],[hidden],[aria-hidden="true"],[role="dialog"],dialog');
  const scope = sites[site] + ',aside,nav,[role="navigation"]';
  const close = /^(?:close|collapse|hide) (?:the )?(?:chat )?sidebar$|^(?:关闭|收起|折叠|隐藏)(?:左侧|历史|会话|对话)?(?:边栏|侧边栏|侧栏|会话列表|历史记录)$/i;
  const toggle = /^(?:toggle (?:side ?bar|navigation)|切换侧边栏|展开或收起侧边栏|主菜单|main menu)$/i;
  let timer, attempts = 0;
  const stop = () => {
    clearTimeout(timer);
    document.removeEventListener('pointerdown', manual, true);
    document.removeEventListener('keydown', manual, true);
    window.removeEventListener('pagehide',stop);
  };
  function manual(e) { if (e.isTrusted) stop(); }
  function check() {
    if (++attempts > 9 || !document.documentElement) { stop(); return; }
    const menus = Array.from(document.querySelectorAll(scope)).filter(n => {
      if (!visible(n)) return false;
      const r=n.getBoundingClientRect();
      return r.width >= 128 && r.height >= 120 && r.left < innerWidth/3 && r.right > 100;
    });
    const selectors = 'button[aria-label],button[title],[role="button"][aria-label],button[data-testid="close-sidebar-button"]';
    for (const el of document.querySelectorAll(selectors)) {
      if (!visible(el) || el.disabled || el.getAttribute('aria-disabled')==='true' ||
          el.getAttribute('aria-expanded')==='false' || el.closest('form,article,pre,[data-message-role],[data-message-author-role]')) continue;
      const name = (el.getAttribute('aria-label') || el.title || '').trim().replace(/\s*[（(].*$/,'');
      const specific = close.test(name) || (site==='chatgpt' && el.dataset.testid==='close-sidebar-button' && !name);
      if (!specific && !(toggle.test(name) && el.getAttribute('aria-expanded')==='true')) continue;
      const target = el.getAttribute('aria-controls');
      if (!menus.some(m => m.contains(el) || (target ? m.id===target :
          specific && el.getBoundingClientRect().left < m.getBoundingClientRect().right+60))) continue;
      stop();
      el.click();
      return;
    }
    timer = setTimeout(check, attempts < 4 ? 240 : 750);
  }
  document.addEventListener('pointerdown',manual,true);
  document.addEventListener('keydown',manual,true);
  window.addEventListener('pagehide',stop,{once:true});
  check();
}
module.exports = foldHistory;
