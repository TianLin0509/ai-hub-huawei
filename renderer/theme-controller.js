'use strict';

const {
  THEMES,
  DEFAULT_THEME,
  THEME_STORAGE_KEY,
  THEME_ATTRIBUTE,
  THEME_PREFERENCE_KEY,
  THEME_UNSAVED_KEY,
  readInitialTheme,
  normalizeTheme,
  nextTheme,
} = require('../core/theme-config.js');

const GITHUB_DARK = {
  background: '#0d1117', foreground: '#f0f6fc', cursor: '#58a6ff',
  cursorAccent: '#0d1117', selectionBackground: 'rgba(88, 166, 255, 0.3)',
  black: '#484f58', red: '#ff7b72', green: '#3fb950', yellow: '#d29922',
  blue: '#58a6ff', magenta: '#bc8cff', cyan: '#39d353', white: '#f0f6fc',
  brightBlack: '#6e7681', brightRed: '#ffa198', brightGreen: '#56d364',
  brightYellow: '#e3b341', brightBlue: '#79c0ff', brightMagenta: '#d2a8ff',
  brightCyan: '#56d364', brightWhite: '#ffffff',
};

// Warm gold for the real PTY: the terminal supplies ANSI/default colors while
// Claude, Codex and other TUIs still own their truecolor rendering and input.
const DEEP_SEA_DARK = {
  ...GITHUB_DARK,
  background: '#081420', foreground: '#e8e3d8', cursor: '#e6bb7c',
  cursorAccent: '#081420', selectionBackground: 'rgba(230, 187, 124, 0.3)',
  black: '#3a4b5c', red: '#dc8585', green: '#86cda5', yellow: '#ddb575',
  blue: '#92bad5', magenta: '#c4a4ce', cyan: '#80c6c1', white: '#e8e3d8',
  brightBlack: '#8b9fb1', brightRed: '#f0a6a0', brightGreen: '#a9deb8',
  brightYellow: '#f2d29b', brightBlue: '#b0d2e9', brightMagenta: '#dcc0e1',
  brightCyan: '#a6dcd3', brightWhite: '#fff7eb',
};

const COLD_WHITE = {
  background: '#fbfcfd', foreground: '#303b4b', cursor: '#3065bd',
  cursorAccent: '#fbfcfd', selectionBackground: 'rgba(48, 101, 189, 0.20)',
  black: '#303b4b', red: '#b42335', green: '#18704a', yellow: '#856000',
  blue: '#3065bd', magenta: '#7944a1', cyan: '#16717e', white: '#526172',
  brightBlack: '#637084', brightRed: '#b42335', brightGreen: '#18704a',
  brightYellow: '#856000', brightBlue: '#3065bd', brightMagenta: '#7944a1',
  brightCyan: '#16717e', brightWhite: '#222a36',
};

/**
 * Cold white has a light ANSI palette and contrast protection for CLI-owned
 * RGB text. Other themes keep their established palettes. Buffer contents,
 * input, native colors and lifecycle events remain owned by the terminal.
 */
const XTERM_THEMES = THEMES.reduce((acc, t) => {
  acc[t.id] = t.id === 'codex' ? COLD_WHITE : t.id === 'dark' ? DEEP_SEA_DARK : GITHUB_DARK;
  return acc;
}, {});

function resolveXtermTheme(theme) {
  return XTERM_THEMES[normalizeTheme(theme)] || XTERM_THEMES[DEFAULT_THEME];
}

// 公司 Code Agent 的界面（opentui）自己铺满黑底；浅色主题下终端其余部分是白的，黑白拼在一起很突兀。
// 这类会话在浅色主题下整体用深色终端配色，像一张统一的深色控制台卡片（2026-10-08 公司验收后用户提出）。
function resolveXtermOptions(theme, kind = '') {
  const light = normalizeTheme(theme) === 'codex';
  if (light && String(kind || '').startsWith('codeagent')) return { theme: GITHUB_DARK, minimumContrastRatio: 1 };
  return { theme: resolveXtermTheme(theme), minimumContrastRatio: light ? 4.5 : 1 };
}

/**
 * 运行时换主题后强制整树重算样式。
 *
 * Chromium 不会把 :root 上 data-theme 的变化完整传播给所有引用 var() 的后代。
 * 隔离实例实测：419 个可见元素里有 15 个（侧栏搜索入口、会话筛选 tab、章节动作
 * 按钮等）停在上一个主题的颜色上，等多久都不会自己恢复。冷启动时每套皮肤都正确，
 * 只有运行时切换会踩到，所以很容易在开发期漏掉。
 *
 * 短暂 display:none 会把渲染树拆掉，挂回来时样式必然重算。中间那次 offsetHeight
 * 读取是必须的——不强制 flush，浏览器会把两次赋值合并成无事发生。
 * 代价是一帧，换主题本来就是低频操作。
 */
function forceStyleRecalc(root) {
  if (!root || !root.style) return;
  const previous = root.style.display;
  try {
    root.style.display = 'none';
    void root.offsetHeight;
  } finally {
    root.style.display = previous;
  }
}

function buildPickerMarkup() {
  // 菜单项照 THEMES 清单生成：加皮肤只改 core/theme-config.js，这里不用动。
  return THEMES.map(t => (
    '<button type="button" class="options-theme-item" role="radio" aria-checked="false"'
    + ' data-theme-id="' + t.id + '">'
    + '<span class="options-theme-swatch" aria-hidden="true">'
    + t.swatch.map(c => '<i style="background:' + c + '"></i>').join('')
    + '</span>'
    + '<span class="options-theme-copy"><strong>' + t.label + '</strong>'
    + '<small>' + t.hint + '</small></span>'
    + '<span class="options-theme-check" aria-hidden="true">✓</span>'
    + '</button>'
  )).join('');
}

function createThemeController({ document, localStorage, terminalCache, openConfigModal, onThemeApplied = () => {}, saveTheme = () => {}, reportEvent: rawReportEvent = () => {} }) {
  // 现场记录只是取证：上报本身出错不能影响按钮。
  const reportEvent = (event, extra) => { try { rawReportEvent(event, extra); } catch {} };
  if (!document) throw new Error('document is required');
  if (!terminalCache) throw new Error('terminalCache is required');
  if (typeof openConfigModal !== 'function') throw new Error('openConfigModal is required');

  const store = localStorage || null;

  function readStoredTheme() {
    if (!store || typeof store.getItem !== 'function') return DEFAULT_THEME;
    try {
      return readInitialTheme(store);
    } catch {
      return DEFAULT_THEME;
    }
  }

  function writeStoredTheme(theme) {
    let saved;
    try { saved = saveTheme(theme); } catch { saved = false; }
    if (!store || typeof store.setItem !== 'function') return;
    try {
      store.setItem(THEME_STORAGE_KEY, theme);
      store.setItem(THEME_PREFERENCE_KEY, '1');
      store.setItem(THEME_UNSAVED_KEY, saved === false ? '1' : '');
    } catch {
      // 存不下只影响下次启动的默认值，不该拦住这次切换。
    }
  }

  // theme-bootstrap.js 已经在首帧前打过一次 data-theme；这里以 DOM 上的实际值
  // 为准，读不到再回落 localStorage，保证控制器和页面看到的是同一套主题。
  let currentTheme = (() => {
    const root = document.documentElement;
    const fromDom = root && typeof root.getAttribute === 'function'
      ? root.getAttribute(THEME_ATTRIBUTE)
      : null;
    return fromDom ? normalizeTheme(fromDom) : readStoredTheme();
  })();

  function syncPicker() {
    const host = document.getElementById('options-theme-picker');
    if (!host || typeof host.querySelectorAll !== 'function') return;
    for (const btn of host.querySelectorAll('[data-theme-id]')) {
      const on = btn.getAttribute('data-theme-id') === currentTheme;
      btn.setAttribute('aria-checked', String(on));
      if (btn.classList && typeof btn.classList.toggle === 'function') {
        btn.classList.toggle('selected', on);
      }
    }
  }

  function renderPicker() {
    const host = document.getElementById('options-theme-picker');
    if (!host) return;
    if (!host.dataset || host.dataset.rendered !== '1') {
      host.innerHTML = buildPickerMarkup();
      if (host.dataset) host.dataset.rendered = '1';
      host.addEventListener('click', (e) => {
        const btn = e.target && typeof e.target.closest === 'function'
          ? e.target.closest('[data-theme-id]')
          : null;
        if (!btn) return;
        e.stopPropagation();
        setTheme(btn.getAttribute('data-theme-id'));
      });
    }
    syncPicker();
  }

  function applyTheme(theme = currentTheme) {
    const previousTheme = currentTheme;
    currentTheme = normalizeTheme(theme);

    const root = document.documentElement;
    if (root && typeof root.setAttribute === 'function') {
      root.setAttribute(THEME_ATTRIBUTE, currentTheme);
    }
    if (previousTheme !== currentTheme) forceStyleRecalc(root);

    for (const [, cached] of terminalCache) {
      Object.assign(cached.terminal.options, resolveXtermOptions(currentTheme, cached.kind));
    }

    onThemeApplied(currentTheme);

    syncPicker();
    return currentTheme;
  }

  function setTheme(theme) {
    const applied = applyTheme(theme);
    writeStoredTheme(applied);
    return applied;
  }

  /** 循环到下一套，用于快捷键轮换。 */
  function cycleTheme() {
    return setTheme(nextTheme(currentTheme));
  }

  function getTheme() {
    return currentTheme;
  }

  function init() {
    renderPicker();
    applyTheme();

    // 冷杉 v2 T0：主题选择器从 options 菜单搬到 rail 的主题按钮弹层。
    // 宿主节点 id 仍是 options-theme-picker，所以 renderPicker/syncPicker 一行没改；
    // 这里只多接一个开合。两个弹层共用同一套「点外面 / Esc 关掉」的规则，
    // 用一张表描述，避免第三个弹层出现时再抄一遍。
    const optionsBtn = document.getElementById('btn-options');
    const optionsMenu = document.getElementById('options-menu');
    const themeBtn = document.getElementById('btn-theme');
    const themeMenu = document.getElementById('theme-menu');

    const popovers = [
      { btn: optionsBtn, menu: optionsMenu },
      { btn: themeBtn, menu: themeMenu },
    ].filter(p => p.btn && p.menu);

    if (!popovers.length) return;

    // 现场记录 + 自愈（2026-12-17 同事反馈「主题、设置点了没反应，切走窗口再回来就好」）：
    // 弹层打开后 1 秒，自己的入场动画还停在第 0 毫秒（画面这段时间没刷新），或没出过一帧，或不透明度不到一半，
    // 就把这条入场动画跳到终态，并往 window-events.log 记一行 page-popover-unseen（是否失焦、是否出帧），用来定因。
    // 每个弹层只留最近一次打开的观察（重开、关掉都作废旧的），只碰弹层自身的入场动画，不碰里面控件的动画。
    const ENTRANCE = new Set(['rail-popover-in', 'rail-options-fade-in']);
    const watchers = new Map();
    function watchOpen(kind, el, isOpen) {
      try {
        const win = document.defaultView;
        if (!win || !el || typeof win.setTimeout !== 'function') return;
        const token = {};
        if (watchers.has(kind)) win.clearTimeout(watchers.get(kind).timer);
        const t0 = Date.now();
        let framed = typeof win.requestAnimationFrame !== 'function';
        try { win.requestAnimationFrame(() => { framed = true; }); } catch { framed = true; }
        let entrance = [];
        try { entrance = el.getAnimations().filter(a => ENTRANCE.has(a.animationName)); } catch {}
        token.timer = win.setTimeout(() => {
          try {
            if (watchers.get(kind) !== token) return;
            watchers.delete(kind);
            if (!isOpen()) return;
            const opacity = Number(win.getComputedStyle(el).opacity);
            const stuck = entrance.filter(a => a.playState === 'running' && !a.currentTime);
            if (framed && !(opacity < 0.5) && !stuck.length) return;
            for (const a of stuck) { try { a.finish(); } catch {} }
            const nativeHidden = (() => { try { return document.__hubRealVisibility ? !!document.__hubRealVisibility.nativeHidden() : !!document.hidden; } catch { return null; } })();
            reportEvent('popover-unseen', { kind, framed, opacity, stuckAnimations: stuck.length, focused: !!document.hasFocus?.(), hidden: !!document.hidden, nativeHidden, ms: Date.now() - t0 });
          } catch {}
        }, 1000);
        watchers.set(kind, token);
      } catch {}
    }
    // 点击有没有进到处理函数：按下了主题 / 设置，松开后 800ms 处理函数还没跑，就记一行 page-rail-click-lost
    // （松开没到、或松开到了但 click 没生成），区分「点击被吃掉」和「打开了但画面没刷新」。每次按下最多一行。
    const handled = new WeakMap();
    let settingsSeq = 0;
    function watchPress(btn, kind) {
      const lost = (press, retried) => {
        try {
          if (handled.get(btn) !== press) return;
          handled.delete(btn);
          reportEvent('rail-click-lost', { kind, pointerup: press.up, retried, focused: !!document.hasFocus?.(), hidden: !!document.hidden, ms: Date.now() - press.at });
        } catch {}
      };
      btn.addEventListener('pointerdown', (e) => {
        try {
          if (e.button !== 0) return;
          const win = document.defaultView;
          // 上一次按下还没等到点击就又按了（用户觉得没反应、马上重点）：先把上一次记下，免得被这次覆盖掉。
          const prev = handled.get(btn);
          if (prev) lost(prev, true);
          const press = { at: Date.now(), up: false };
          handled.set(btn, press);
          btn.addEventListener('pointerup', () => { press.up = true; try { win.setTimeout(() => lost(press, false), 800); } catch {} }, { once: true });
          win.setTimeout(() => { if (!press.up) lost(press, false); }, 3000);
        } catch {}
      }, true);
    }
    // 左栏底部取证（2026-12-17 负责人 #2508）：document 捕获阶段看落在左栏底部（主题、设置所在的区域）的
    // pointerdown / click：记命中的元素、最上层是不是按钮本身（被盖住）、页面是否有焦点；
    // 按钮自己的点击处理入口另记一行 rail-click-handled。两种行对照即可分出「被盖住 / 没焦点吞掉首击 / 处理函数里提前返回」。
    // 只写本地 window-events.log；不改任何交互。限频分两桶（快审 P1：共用一桶会把第二次点击的处理入口行挤掉，伪造「没进处理」）：
    // 区域行每分钟 4 行、处理入口每分钟 2 行，合计最多 6 行，正好完整记下两次点击的三行对照。
    const traceBuckets = { zone: [], handled: [] };
    const TRACE_LIMIT = { zone: 4, handled: 2 };
    function trace(event, extra) {
      try {
        const kind = event === 'rail-click-handled' ? 'handled' : 'zone';
        const times = traceBuckets[kind];
        const now = Date.now();
        while (times.length && now - times[0] > 60000) times.shift();
        if (times.length >= TRACE_LIMIT[kind]) return;
        times.push(now);
        reportEvent(event, extra);
      } catch {}
    }
    const describe = el => {
      if (!el || !el.tagName) return '';
      const cls = typeof el.className === 'string' ? el.className : (el.getAttribute?.('class') || '');
      return (el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (cls ? '.' + cls.trim().split(/\s+/).join('.') : '')).slice(0, 60);
    };
    const railZone = document.querySelector?.('#scene-rail .rail-utilities') || null;
    if (railZone && typeof document.addEventListener === 'function') {
      const onZone = (e) => {
        try {
          const r = railZone.getBoundingClientRect();
          if (!r.width || !r.height) return;   // 左栏收起或被重绘替换：矩形全 0，键盘触发的 (0,0) click 不算
          if (!(e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom)) return;
          const top = document.elementFromPoint?.(e.clientX, e.clientY) || null;
          const btn = top?.closest?.('#btn-theme, #btn-options') || e.target?.closest?.('#btn-theme, #btn-options') || null;
          trace('rail-zone-' + e.type, {
            target: describe(e.target), top: describe(top),
            // covered：最上层既不是按钮、也不在左栏底部区域里（点在按钮间空隙不算被盖住）
            covered: !!top && !btn && !railZone.contains(top), button: btn ? btn.id : '',
            focused: !!document.hasFocus?.(), hidden: !!document.hidden, buttons: e.buttons, pointerType: e.pointerType || '',
          });
        } catch {}
      };
      for (const type of ['pointerdown', 'click']) document.addEventListener(type, onZone, { capture: true, passive: true });
    }

    const configModalOpen = () => { const m = document.getElementById('config-modal'); return !!m && !m.classList.contains('hidden') && m.getClientRects().length > 0; };

    function closeAll(except) {
      for (const p of popovers) {
        if (p === except) continue;
        p.menu.style.display = 'none';
        if (typeof p.btn.setAttribute === 'function' && p.btn.getAttribute('aria-expanded') !== null) {
          p.btn.setAttribute('aria-expanded', 'false');
        }
      }
    }

    for (const p of popovers) {
      watchPress(p.btn, p.btn === themeBtn ? 'theme' : 'settings');
      p.btn.addEventListener('click', (e) => {
        e.stopPropagation();
        handled.delete(p.btn);
        trace('rail-click-handled', { button: p.btn.id, cfgSections: !!document.getElementById('cfg-sections'), menuDisplay: p.menu.style.display, focused: !!document.hasFocus?.() });
        if (p.btn === optionsBtn && document.getElementById('cfg-sections')) {
          closeAll(null);
          // 设置工作台要先读配置（异步）：真正显示出来以后再开始观察出帧；2 秒还没读完配置单独记一行（区分「配置读不出」和「画面没刷新」）。
          const t0 = Date.now();
          const seq = ++settingsSeq;
          let settled = false;
          const win = document.defaultView;
          try { win?.setTimeout?.(() => { if (!settled && seq === settingsSeq) reportEvent('settings-open-slow', { focused: !!document.hasFocus?.(), ms: Date.now() - t0 }); }, 2000); } catch {}
          Promise.resolve(openConfigModal()).then(() => {
            settled = true;
            if (seq !== settingsSeq) return;
            if (configModalOpen()) watchOpen('settings', document.getElementById('config-modal'), configModalOpen);
            else reportEvent('settings-not-opened', { focused: !!document.hasFocus?.(), ms: Date.now() - t0 });
          }, () => { settled = true; if (seq === settingsSeq) reportEvent('settings-not-opened', { error: true, ms: Date.now() - t0 }); });
          return;
        }
        const open = p.menu.style.display === 'none';
        closeAll(p);
        p.menu.style.display = open ? 'block' : 'none';
        if (typeof p.btn.setAttribute === 'function' && p.btn.getAttribute('aria-expanded') !== null) {
          p.btn.setAttribute('aria-expanded', String(open));
        }
        if (open) watchOpen(p.btn === themeBtn ? 'theme' : 'options', p.menu, () => p.menu.style.display === 'block');
      });

      p.menu.addEventListener('mousedown', (e) => {
        if (e.target === p.menu) closeAll(null);
      });
    }

    document.addEventListener('mousedown', (e) => {
      const inside = popovers.some(p => p.btn.contains(e.target) || p.menu.contains(e.target));
      if (!inside) closeAll(null);
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeAll(null);
    });

    const settingsItem = document.getElementById('options-settings');
    if (settingsItem) {
      settingsItem.addEventListener('click', async (e) => {
        e.stopPropagation();
        closeAll(null);
        openConfigModal();
      });
    }
  }

  init();
  return { applyTheme, setTheme, cycleTheme, getTheme, init };
}

module.exports = {
  XTERM_THEMES,
  resolveXtermTheme,
  resolveXtermOptions,
  forceStyleRecalc,
  buildPickerMarkup,
  createThemeController,
};
