'use strict';
// 设置页「模型与账号 › 会议功能」分组（2026-12-12 会议第 1 期，拆「…」面板）：自动更新理解间隔、会议 AI / 快速档模型、截图区域、本地转写。
// 照「资源与后台」的写法（renderer/background-features.js）：在 #config-main-view 末尾挂一个分组，
// 由 renderer/config-settings-tabs.js 的规则（#cfg-meeting-section → 「会议功能」页签）归类；改动立即生效，不经「保存」按钮。
// 控件由会议页建好、处理事件。没打开会议时，两个入口改的是同一份新会议默认值。

const DEFAULTS_KEY = 'hub:meeting:defaults';
function readDefaults(win) {
  let saved;
  try { saved = JSON.parse(win.localStorage.getItem(DEFAULTS_KEY)); } catch {}
  return {
    interval: [0, 1, 3, 5, 10].includes(saved?.interval) ? saved.interval : 3,
    engine: typeof saved?.engine === 'string' ? saved.engine : '',
    fastModel: typeof saved?.fastModel === 'string' ? saved.fastModel : '',
  };
}

function saveDefault(win, name, value) {
  const next = readDefaults(win);
  if (name === 'interval') next.interval = Number(value);
  else if (name === 'engine') next.engine = value;
  else if (name === 'fast-model') next.fastModel = value;
  win.localStorage.setItem(DEFAULTS_KEY, JSON.stringify(next));
  return next;
}

// 接口路线不覆盖全局选择。终端和快速档互斥，不能让隐藏的旧选择影响开会。
function startDefaults(saved, state) {
  const result = { interval: saved.interval };
  if (state?.route?.mode === 'interface') return result;
  if (state?.engines?.length) result.engine = saved.engine;
  else result.fastModel = saved.fastModel;
  return result;
}

function mountMeetingSettings({ document, window, ensure }) {
  const view = document.getElementById('config-main-view');
  // renderer.js 在设置弹窗的标记之前加载：那时还没有 #config-main-view，等文档解析完再挂（同 config-settings-tabs.js）。
  if (!view && document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => mountMeetingSettings({ document, window, ensure }), { once: true });
    return null;
  }
  if (!view) return null;
  let section = document.getElementById('cfg-meeting-section');
  if (!section) {
    section = document.createElement('div');
    section.id = 'cfg-meeting-section';
    section.className = 'company-meeting-settings';
    section.innerHTML = '<div class="config-section-label"><span>会议</span><span>改了就生效，不需要点保存</span></div><div data-meeting-settings-host></div>';
    view.appendChild(section);
  }
  const host = section.querySelector('[data-meeting-settings-host]');
  // 设置弹窗打开时确保会议页的控件已建好并挪进来（会议页没打开过也能调截图区域、装本地转写）。
  const modal = document.getElementById('config-modal');
  if (modal && typeof ensure === 'function') {
    const sync = () => { if (!modal.classList.contains('hidden')) { try { ensure(host); } catch (error) { console.warn('[meeting-settings]', error.message); } } };
    new window.MutationObserver(sync).observe(modal, { attributes: true, attributeFilter: ['class'] });
  }
  return { host, section };
}

// 打开设置并切到「会议功能」页签，可选聚焦某个控件（会议页「换引擎」等入口用）。
async function openMeetingSettings({ window, focus } = {}) {
  if (typeof window.__hubOpenConfigModal !== 'function') return false;
  await window.__hubOpenConfigModal();
  const ok = window.__hubSettingsTabs?.activate?.('meeting') === true;
  if (focus) { try { focus.focus({ preventScroll: true }); } catch (_) { /* 控件不在时不聚焦 */ } }
  return ok;
}

module.exports = { mountMeetingSettings, openMeetingSettings, readDefaults, saveDefault, startDefaults };
