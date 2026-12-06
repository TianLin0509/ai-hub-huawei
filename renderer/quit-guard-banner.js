'use strict';
// 「等它们答完再退出」的等待条（Issue #181）：主进程每次变化推 quit-guard:changed（null = 不在等）。
// 显示还剩几个、是谁、已等多久（每秒走一次）；「现在就退出」与「取消」随时可点，点下立即有反馈。
function formatWaited(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  return sec < 60 ? `${sec} 秒` : `${Math.floor(sec / 60)} 分 ${String(sec % 60).padStart(2, '0')} 秒`;
}
function bannerText(view, now = Date.now()) {
  if (!view) return '';
  const names = (view.titles || []).join('、') + (view.more ? `，另有 ${view.more} 个` : '');
  if (!view.count) return '任务都答完了，正在退出…';
  return `等 ${view.count} 个任务答完再退出：${names} · 已等 ${formatWaited(now - view.since)}`;
}
function createQuitGuardBanner({ document, ipcRenderer, now = () => Date.now(), setIntervalFn = setInterval, clearIntervalFn = clearInterval }) {
  const el = document.createElement('div');
  el.id = 'quit-guard-banner'; el.hidden = true; el.setAttribute('role', 'status'); el.setAttribute('aria-live', 'polite');
  el.innerHTML = '<i class="qg-dot"></i><span class="qg-text"></span><button type="button" data-qg="now"></button><button type="button" data-qg="cancel">取消</button>';
  document.body.append(el);
  const text = el.querySelector('.qg-text'), nowBtn = el.querySelector('[data-qg="now"]'), cancelBtn = el.querySelector('[data-qg="cancel"]');
  let view = null, timer = null;
  const paint = () => { text.textContent = bannerText(view, now()); };
  function show(next) {
    view = next || null;
    if (!view) { el.hidden = true; if (timer) { clearIntervalFn(timer); timer = null; } return; }
    // 每次进入等待都把两个按钮复原（上一轮点过「取消」会留下「取消中…」和禁用）。
    nowBtn.textContent = '现在就退出'; cancelBtn.textContent = '取消';
    nowBtn.disabled = false; cancelBtn.disabled = false;
    el.hidden = false; paint();
    if (!timer) timer = setIntervalFn(paint, 1000);
  }
  const act = async (channel, btn, busyText) => {
    nowBtn.disabled = true; cancelBtn.disabled = true; const old = btn.textContent; btn.textContent = busyText;
    const restore = () => { btn.textContent = old; nowBtn.disabled = false; cancelBtn.disabled = false; };
    try {
      const r = await ipcRenderer.invoke(channel);
      if (r && r.ok === false) { restore(); text.textContent = r.error ? `没能执行：${r.error}` : '没能执行，请再点一次'; return; }
      // 以主进程当前状态为准（不在等就收起），不靠推送，按钮不会卡在禁用。
      show(await ipcRenderer.invoke('quit-guard:state'));
    } catch { restore(); text.textContent = '没能执行，请再点一次'; }
  };
  nowBtn.addEventListener('click', () => act('quit-guard:now', nowBtn, '正在退出…'));
  cancelBtn.addEventListener('click', () => act('quit-guard:cancel', cancelBtn, '取消中…'));
  ipcRenderer.on('quit-guard:changed', (_e, next) => show(next));
  Promise.resolve(ipcRenderer.invoke('quit-guard:state')).then(show).catch(() => {});
  return { show, get view() { return view; }, el };
}
module.exports = { createQuitGuardBanner, bannerText, formatWaited };
