'use strict';
// 关窗口最小化到托盘（2026-11-12 同事提出）：「可选功能」里打开后，点主窗口的关闭只把窗口藏起来，
// 托盘留一个图标：单击或双击图标、右键「打开 AI Hub」都能把窗口叫回来，右键「退出 AI Hub」才真正退出。
// 默认关：老习惯是关窗口就退出（会话随之收尾），不替用户改。开关存在 optional-features.json 的 tray 项。

// closeChoice（2026-11-21，同事反馈「点关闭直接退出，找不到最小化到托盘」）：托盘没开、也从没选过时，
// 第一次点关闭就地问一句「最小化到托盘 / 退出」，选择记住，之后在「可选功能」里随时改。
//   { pending(): bool, ask(win): 'tray' | 'quit' | 'cancel', remember(tray: bool) }
// busyClose（Issue #24，2026-12-01）：没开「最小化到托盘」时点关闭，若有会话正在回答，先问一次
// 「最小化到托盘，任务继续（推荐）/ 仍然退出 / 取消」；没有会话在回答照旧直接关（与以前一致，不多弹窗）。
//   busyClose.list() → 正在回答的会话 [{ title }]；busyClose.ask(win, list, { allowTray }) → 'tray' | 'quit' | 'cancel' | 'wait'。
// Issue #181（2026-12-06）：多一个「等它们答完再退出」（'wait' → busyClose.wait('quit')，见 main/quit-guard.js）；
// 托盘「退出」以前直接退，现在也先问（没有在跑的照旧直接退）。
function createTrayController({ Tray, Menu, getIcon, getMainWindow, focusWindow, quit, isEnabled, canNotify = () => true, closeChoice = null, busyClose = null, logger = console, title = 'AI Hub' }) {
  let tray = null;
  let quitting = false;

  function ensureTray() {
    if (tray) return tray;
    tray = new Tray(getIcon());
    tray.setToolTip(title);
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: `打开 ${title}`, click: () => focusWindow() },
      { type: 'separator' },
      { label: `退出 ${title}`, click: () => requestQuit() },
    ]));
    tray.on('click', () => focusWindow());
    tray.on('double-click', () => focusWindow());
    return tray;
  }

  function destroyTray() {
    if (!tray) return;
    try { tray.destroy(); } catch (_) {}
    tray = null;
  }

  // 开关变化或启动时调用：开着就常驻托盘图标，关掉就收起（窗口藏着时先叫回来，免得找不到）。
  function sync() {
    if (isEnabled()) { try { ensureTray(); } catch (error) { logger.warn?.('[tray] 托盘图标没建起来：', error && error.message); } return; }
    const win = getMainWindow();
    if (win && !win.isDestroyed() && !win.isVisible()) focusWindow();
    destroyTray();
  }

  // 界面语言切换后重建托盘菜单（菜单文字在建菜单时按当前语言翻译）。
  function refresh() {
    if (!tray) return;
    destroyTray();
    sync();
  }

  function askFirstClose(event, win) {
    let pending = false;
    try { pending = !!(closeChoice && closeChoice.pending()); } catch (_) { pending = false; }
    if (!pending) return 'quit';
    let choice = 'quit';
    try { choice = closeChoice.ask(win); } catch (error) { logger.warn?.('[tray] 关窗选择框没弹出来，按原样退出：', error && error.message); return 'quit'; }
    // 点了「取消」或按 Esc：窗口不关，下次点关闭再问。
    if (choice === 'cancel') { event.preventDefault(); return 'cancel'; }
    try { closeChoice.remember(choice === 'tray'); } catch (error) { logger.warn?.('[tray] 关窗选择没存上：', error && error.message); }
    return choice === 'tray' ? 'tray' : 'quit';
  }

  // 有会话正在回答时退出前问一次。返回 'tray'（只这一次藏到托盘，不改设置）、'quit'、'wait'（等答完再退）或 'cancel'。
  function askBusyClose(win, { allowTray = true } = {}) {
    if (!busyClose) return 'quit';
    let list = [];
    try { list = busyClose.list() || []; } catch (_) { list = []; }
    if (!list.length) return 'quit';
    let choice;
    try { choice = busyClose.ask(win, list, { allowTray }) || 'cancel'; }
    catch (error) { logger.warn?.('[tray] 会话在回答的关窗确认没弹出来，按原样退出：', error && error.message); return 'quit'; }
    // 等待器没接上（老调用方）：不能假装在等，按取消处理，让用户再选。
    // 除了「等」以外的选择（取消、最小化到托盘、仍然退出）都把已在进行的等待停掉：
    // 否则藏到托盘后任务答完会静默退出，或「取消」了却到点照样退。
    if (choice !== 'wait') { try { busyClose.cancelWait?.(); } catch (_) { /* 没在等就没什么可取消 */ } }
    if (choice === 'wait') {
      if (typeof busyClose.wait !== 'function') return 'cancel';
      try { busyClose.wait('quit'); } catch (error) { logger.warn?.('[tray] 等答完再退出没开始：', error && error.message); return 'cancel'; }
    }
    return choice;
  }

  // 托盘「退出」：没有在跑的直接退；有就把窗口叫出来再问（等待进度显示在窗口里）。
  function requestQuit() {
    if (quitting) { quit(); return 'quit'; }
    const win = getMainWindow();
    let busy = 'quit';
    if (busyClose) {
      let list = [];
      try { list = busyClose.list() || []; } catch (_) { list = []; }
      if (list.length) {
        try { focusWindow(); } catch (_) { /* 叫不出窗口也照样问 */ }
        busy = askBusyClose(win && !win.isDestroyed() ? win : null, { allowTray: false });
      }
    }
    if (busy === 'quit') { quitting = true; quit(); }
    return busy;
  }

  // 主窗口 close 事件里先问它：返回 true 表示已藏到托盘（或用户取消了关闭），调用方别再走退出流程。
  function interceptClose(event) {
    if (quitting) return false;
    const win = getMainWindow();
    if (!win || win.isDestroyed()) return false;
    let once = false;
    if (!isEnabled()) {
      const choice = askFirstClose(event, win);
      if (choice === 'cancel') return true;
      if (choice !== 'tray' || !isEnabled()) {
        const busy = askBusyClose(win);
        if (busy === 'cancel' || busy === 'wait') { event.preventDefault(); return true; }
        if (busy !== 'tray') return false;
        once = true;
      }
    }
    try { ensureTray(); } catch (error) { logger.warn?.('[tray] 托盘图标没建起来，按原样退出：', error && error.message); return false; }
    event.preventDefault();
    win.hide();
    // 只这一次藏到托盘：窗口再打开时，没开托盘功能就把临时图标收起。
    if (once && typeof win.once === 'function') win.once('show', () => { if (!isEnabled()) destroyTray(); });
    // 不再弹 Windows 气泡「已最小化到托盘」（2026-12-04 提示盘点 D08）：首次关窗的选择框已说明去了托盘，
    //   托盘图标本身就是可见反馈；canNotify 参数保留给调用方，不再使用。
    return true;
  }

  return {
    sync,
    refresh,
    interceptClose,
    requestQuit,
    markQuitting() { quitting = true; },
    resetQuitting() { quitting = false; },
    dispose: destroyTray,
    get active() { return !!tray; },
  };
}

// 首次关窗的选择框（Electron dialog.showMessageBoxSync，按钮顺序即返回下标）。文字经 main/i18n-main.js 按词典翻译。
const CLOSE_CHOICE_BUTTONS = ['最小化到托盘', '退出 AI Hub', '取消'];
function closeChoiceDialogOptions() {
  return {
    type: 'question',
    title: '关闭 AI Hub',
    message: '点关闭时，要最小化到托盘还是退出？',
    detail: [
      '最小化到托盘：窗口收到右下角托盘，会话照常在后台跑；单击托盘图标打开，右键「退出 AI Hub」才真正退出。',
      '退出：结束所有会话，关掉 Hub。',
      '',
      '这个选择会记住，以后可在「设置 → 性能与组件 → 功能与组件 → 可选功能 → 关窗口时最小化到托盘」里改。',
    ].join('\n'),
    buttons: CLOSE_CHOICE_BUTTONS.slice(),
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  };
}
function closeChoiceFromButton(index) {
  return index === 0 ? 'tray' : index === 1 ? 'quit' : 'cancel';
}

// 有会话正在回答时点关闭（Issue #24）：按钮顺序与上面一致，同样用 closeChoiceFromButton 换成 'tray' / 'quit' / 'cancel'。
const BUSY_CLOSE_BUTTONS = ['最小化到托盘，任务继续（推荐）', '仍然退出', '取消'];
function busyCloseDialogOptions(list = []) {
  const names = list.slice(0, 5).map(x => `· ${x.title || '未命名会话'}`);
  if (list.length > 5) names.push(`· 另有 ${list.length - 5} 个`);
  return {
    type: 'warning',
    title: '关闭 AI Hub',
    message: `${list.length} 个会话正在回答，现在退出会把回答打断在半路。`,
    detail: [...names, '',
      '最小化到托盘：窗口收到右下角托盘，会话继续回答；单击托盘图标打开。只这一次，不改你的设置。',
      '仍然退出：结束所有会话（下次打开后侧栏会提示续跑）。'].join('\n'),
    buttons: BUSY_CLOSE_BUTTONS.slice(),
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  };
}

module.exports = { createTrayController, closeChoiceDialogOptions, closeChoiceFromButton, busyCloseDialogOptions };
