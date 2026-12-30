'use strict';

const STORAGE_KEY = 'hub.displayPresets.v1';
// 2026-12-08：整体缩放从「Electron 缩放级别（每档约 1.2 倍）」改成百分比 90%–150%、每档 5%（zoomPercent）；
// 旧的 zoomLevel 读取时换算成最接近的百分比。会话栏标题字号单独一项（sessionTitleFontSize，null = 跟随主题默认）。
const ZOOM_PERCENT_MIN = 90, ZOOM_PERCENT_MAX = 150, ZOOM_PERCENT_STEP = 5;
const LIMITS = Object.freeze({fontSize:[10,28],terminalFontSize:[10,28],zoomPercent:[ZOOM_PERCENT_MIN,ZOOM_PERCENT_MAX],railWidth:[36,112],sessionWidth:[152,560],uiFontSize:[11,16],sessionTitleFontSize:[11,15],inputHeight:[40,120]});
const STEPS = Object.freeze({zoomPercent:ZOOM_PERCENT_STEP});
const PHONE = Object.freeze({fontSize:18,terminalFontSize:14,zoomPercent:100,railWidth:44,sessionWidth:200,uiFontSize:13,sessionTitleFontSize:null,inputHeight:52});
const DESKTOP_DEFAULTS = Object.freeze({fontSize:16,terminalFontSize:16,zoomPercent:100});
const DESKTOP_SESSION_WIDTH = 224;
const FIELDS = {fontSize:'卡片正文字号',terminalFontSize:'CLI 终端字号',zoomPercent:'界面大小',railWidth:'导航栏宽',sessionWidth:'会话栏宽',sessionTitleFontSize:'会话标题字号',uiFontSize:'输入框与标题字号',inputHeight:'输入框高度'};

function normalizeZoomPercent(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 100;
  const stepped = Math.round(n / ZOOM_PERCENT_STEP) * ZOOM_PERCENT_STEP;
  return Math.max(ZOOM_PERCENT_MIN, Math.min(ZOOM_PERCENT_MAX, stepped));
}
// 旧缩放级别 → 百分比：Electron 的缩放倍数 = 1.2^级别，取最接近的 5% 档再限在 90–150（+2→145%，+3 及以上→150%）。
function zoomLevelToPercent(level) {
  const n = Number(level);
  if (!Number.isFinite(n)) return 100;
  return normalizeZoomPercent(100 * Math.pow(1.2, n));
}

function normalizeProfile(value, fallback) {
  const result = {};
  const source = value && typeof value === 'object' ? { ...value } : {};
  if ((source.zoomPercent === undefined || source.zoomPercent === null) && source.zoomLevel !== undefined && source.zoomLevel !== null) {
    source.zoomPercent = zoomLevelToPercent(source.zoomLevel);
  }
  for (const [key,[min,max]] of Object.entries(LIMITS)) {
    const raw = source[key];
    if (raw === null || raw === undefined || !Number.isFinite(Number(raw))) { result[key] = fallback[key] ?? null; continue; }
    result[key] = key === 'zoomPercent' ? normalizeZoomPercent(raw) : Math.max(min,Math.min(max,Math.round(Number(raw))));
  }
  return result;
}
// 窗口变窄时，拖宽过的会话栏让位给主区（主区至少留 640px），但不窄过该模式的默认宽；
// 只改显示、不改存下的值，窗口放大后回到拖过的宽度。没拖过（null）就不管，默认布局不变。
// availableWidth = 窗口宽 − 左侧导航实测宽（导航可调到 100px 以上，展开抽屉时更宽）。
const MAIN_MIN_WIDTH = 640;
function fitSessionWidth(saved, availableWidth, floor) {
  if (saved == null || !Number.isFinite(Number(saved))) return saved ?? null;
  const room = Number(availableWidth);
  if (!Number.isFinite(room) || room <= 0) return saved;
  return Math.min(saved, Math.max(floor, room - MAIN_MIN_WIDTH));
}
// 会话栏能用的宽度：窗口宽减去左侧导航当前实际占的宽。
function sessionRoom(document) {
  const view = document?.defaultView;
  const vw = Number(view?.innerWidth);
  if (!Number.isFinite(vw) || vw <= 0) return NaN;
  const rail = document.getElementById?.('scene-rail');
  const railWidth = rail && typeof rail.getBoundingClientRect === 'function' ? rail.getBoundingClientRect().width || 0 : 0;
  return vw - railWidth;
}
function loadPresets(storage, legacy = {}) {
  const legacyZoom = legacy.zoomPercent != null ? normalizeZoomPercent(legacy.zoomPercent) : zoomLevelToPercent(legacy.zoomLevel || 0);
  const desktop = {fontSize:legacy.fontSize || 16,zoomPercent:legacyZoom,railWidth:null,sessionWidth:null,uiFontSize:null,sessionTitleFontSize:null,inputHeight:null};
  let saved;
  try { saved = JSON.parse(storage.getItem(STORAGE_KEY)); } catch (_) {}
  desktop.terminalFontSize = normalizeProfile(saved?.desktop,desktop).fontSize;
  const phone = normalizeProfile(saved?.phone,PHONE);
  // Only migrate the former default once; keep custom widths and later choices.
  if (!saved?.singleLineSidebar && phone.sessionWidth === 176) phone.sessionWidth = PHONE.sessionWidth;
  const desktopProfile = normalizeProfile(saved?.desktop,desktop);
  if (!saved?.compactRail) {
    if (desktopProfile.railWidth === 88) desktopProfile.railWidth = 44;
    if (phone.railWidth === 64) phone.railWidth = 44;
  }
  return {mode:saved?.mode === 'phone' ? 'phone' : 'desktop', singleLineSidebar: true, compactRail: true,
    desktop:desktopProfile,phone};
}

// 会话栏标题没单独设置时的实际字号：读一行真实标题的计算字号；读不到按主题默认（公司外壳 14px，其余 12px）。
function defaultSessionTitleFont(document) {
  const [min,max] = LIMITS.sessionTitleFontSize;
  const root = document?.documentElement;
  const view = document?.defaultView;
  const sample = typeof document?.querySelector === 'function' ? document.querySelector('#session-list .sl-title, #session-list .session-name') : null;
  if (sample && !root?.dataset?.sessionTitleFont && typeof view?.getComputedStyle === 'function') {
    const px = parseFloat(view.getComputedStyle(sample).fontSize);
    if (Number.isFinite(px) && px > 0) return Math.max(min, Math.min(max, Math.round(px)));
  }
  return typeof root?.hasAttribute === 'function' && root.hasAttribute('data-hw-shell') ? 14 : 12;
}

function createDisplayPresets({document,storage,fontSize,zoomLevel,zoomPercent,applyFont,applyTerminalFont,applyZoom,onLayoutChange}) {
  const state = loadPresets(storage,{fontSize,zoomLevel,zoomPercent});
  const listeners = new Set();
  const notify = () => { for (const fn of listeners) { try { fn({...state[state.mode]}, state.mode); } catch (_) {} } };
  let titleDefault = null;
  // 只缓存从真实标题量到的默认值；会话列表还没渲染时按主题给估计值、下次再量。
  const titleFont = () => {
    const own = state[state.mode].sessionTitleFontSize;
    if (own != null) return own;
    if (titleDefault != null) return titleDefault;
    const value = defaultSessionTitleFont(document);
    if (typeof document?.querySelector === 'function' && document.querySelector('#session-list .sl-title, #session-list .session-name')) titleDefault = value;
    return value;
  };
  const root = document.documentElement;
  const switcher = document.getElementById('display-preset-switch');
  const panel = document.getElementById('display-preset-settings');
  const settings = document.getElementById('btn-display-settings');
  const save = () => {
    try { storage.setItem(STORAGE_KEY,JSON.stringify(state)); }
    catch (error) { console.warn('[display-presets] 显示设置没存下，本次运行仍然生效：', error?.message); }
  };
  const paint = () => {
    root.dataset.displayMode = state.mode;
    const profile = state[state.mode];
    // 先在「没单独设置」时记下主题默认的标题字号（设置后计算字号就变了），再打开覆盖开关。
    if (profile.sessionTitleFontSize == null) delete root.dataset.sessionTitleFont;
    else root.dataset.sessionTitleFont = 'custom';
    for (const [key,css] of Object.entries({railWidth:'--display-rail-width',sessionWidth:'--display-session-width',uiFontSize:'--display-ui-font',sessionTitleFontSize:'--display-session-title-font',inputHeight:'--display-input-height'})) {
      let value = profile[key];
      if (key === 'sessionWidth') value = fitSessionWidth(value, sessionRoom(document), state.mode === 'phone' ? PHONE.sessionWidth : DESKTOP_SESSION_WIDTH);
      if (value == null) root.style.removeProperty(css);
      else root.style.setProperty(css,value+'px');
    }
    // 没单独设置标题字号时，标题跟着「输入框与标题字号」和主题走：每次重画都在变量写完后重量一次，设置页显示的默认值不滞后。
    titleDefault = null; titleFont();
    root.style.setProperty('--display-reading-font',profile.fontSize+'px');
    root.style.setProperty('--display-cli-font',profile.terminalFontSize+'px');
    for (const button of switcher.querySelectorAll('[data-display-mode]')) button.setAttribute('aria-pressed',String(button.dataset.displayMode === state.mode));
    for (const input of panel.querySelectorAll('[data-display-field]')) {
      const key = input.dataset.displayField;
      input.value = key === 'sessionTitleFontSize' ? titleFont() : (profile[key] ?? {railWidth:44,sessionWidth:224,uiFontSize:13,inputHeight:48}[key]);
      input.nextElementSibling.textContent = key === 'zoomPercent' ? input.value+'%' : input.value;
    }
    panel.querySelector('strong').textContent = (state.mode === 'phone' ? '手机' : '电脑')+'显示参数';
  };
  const apply = () => { paint(); applyFont(state[state.mode].fontSize); applyTerminalFont?.(state[state.mode].terminalFontSize); applyZoom(state[state.mode].zoomPercent); save(); onLayoutChange(); notify(); };
  // 设置页「字体与大小」和这里读写同一份数据：改一项立即生效并通知两边刷新。value 为 null 表示恢复默认。
  const update = (field, value) => {
    if (!(field in LIMITS)) return null;
    const profile = state[state.mode];
    if (value === null || value === undefined) {
      profile[field] = state.mode === 'phone' ? (PHONE[field] ?? null) : (DESKTOP_DEFAULTS[field] ?? null);
    } else profile[field] = normalizeProfile({[field]:value}, {})[field];
    apply();
    return profile[field];
  };
  const setMode = mode => {
    if (!['desktop','phone'].includes(mode)) return;
    state.mode = mode; apply();
  };
  const close = () => { panel.hidden = true; settings.setAttribute('aria-expanded','false'); };
  for (const button of switcher.querySelectorAll('[data-display-mode]')) button.addEventListener('click',()=>setMode(button.dataset.displayMode));
  for (const [key,label] of Object.entries(FIELDS)) {
    const row = document.createElement('label'); row.textContent = label;
    const input = document.createElement('input'); input.type='range'; input.min=LIMITS[key][0]; input.max=LIMITS[key][1]; input.step=String(STEPS[key] || 1); input.dataset.displayField=key; input.setAttribute('aria-label',label);
    const output = document.createElement('output');
    row.append(input,output); panel.querySelector('.display-preset-fields').appendChild(row);
    input.addEventListener('input',()=>{state[state.mode][key]=Number(input.value);apply();});
  }
  // 从左下「主题」弹层打开时，面板贴在弹层右侧、底边对齐，不压住弹层。
  const placePanel = () => {
    const host = settings.closest && settings.closest('#theme-menu');
    const win = document.defaultView;
    if (!host || !win || panel.hidden) return;
    const r = host.getBoundingClientRect();
    if (!r.width) return;
    panel.style.left = Math.max(8, Math.min(r.right + 8, win.innerWidth - 316)) + 'px';
    panel.style.right = 'auto'; panel.style.top = 'auto';
    panel.style.bottom = Math.max(8, win.innerHeight - r.bottom) + 'px';
  };
  settings.addEventListener('click',()=>{panel.hidden=!panel.hidden;settings.setAttribute('aria-expanded',String(!panel.hidden));paint();placePanel();});
  // 这组按钮在左栏的「主题」浮层里：不冒泡，否则各二级页面会当成点了导航而退出（#2987，和浮层里别的按钮同一做法）。
  switcher.addEventListener('click',event=>event.stopPropagation());
  document.addEventListener('click',event=>{if(!panel.hidden&&!switcher.contains(event.target)&&!panel.contains(event.target))close();});
  document.addEventListener('keydown',event=>{if(event.key==='Escape')close();});
  // 窗口缩放、左侧导航变宽变窄时重新套一次会话栏宽度（每帧最多一次）。
  const view = document.defaultView;
  let resizeQueued = false;
  const queuePaint = () => {
    if (resizeQueued) return;
    resizeQueued = true;
    const run = () => { resizeQueued = false; paint(); };
    if (typeof view?.requestAnimationFrame === 'function') view.requestAnimationFrame(run); else run();
  };
  view?.addEventListener?.('resize',queuePaint);
  const rail = document.getElementById('scene-rail');
  if (rail && typeof view?.ResizeObserver === 'function') new view.ResizeObserver(queuePaint).observe(rail);
  return {init:apply,setMode,update,sessionTitleFont:titleFont,
    get mode(){return state.mode;},
    get profile(){return {...state[state.mode]};},
    onChange(fn){ listeners.add(fn); return () => listeners.delete(fn); },
    record(field,value){state[state.mode][field]=value;save();paint();notify();}};
}
module.exports = {STORAGE_KEY,PHONE,LIMITS,MAIN_MIN_WIDTH,DESKTOP_SESSION_WIDTH,ZOOM_PERCENT_MIN,ZOOM_PERCENT_MAX,ZOOM_PERCENT_STEP,
  normalizeZoomPercent,zoomLevelToPercent,defaultSessionTitleFont,fitSessionWidth,sessionRoom,loadPresets,normalizeProfile,createDisplayPresets};
