'use strict';
// 会议页「全天伴侣」开关与录音列表（2026-12-21）。
// 开关在标题行（任何阶段都显示），旁边一行状态：待命 / 伴侣录音中 · 已录 N 分钟 / 停录原因；关着时什么都不显示。
// 「更多」面板里一块「全天伴侣录音」：共 N 场 · 占用、最近 5 场、打开文件夹（打开过开关才显示）。
// 只在开关开着且会议页可见时每 5 秒问一次状态；关着不轮询。
const POLL_MS = 5000;
const TIP = '打开后，HUB-H 开着时，云会议一入会就在后台自动录音（只录声音，不启动 AI、不转写、不外发），离会自动保存到会议材料文件夹的「全天伴侣」里，不会自动删除。要 AI 纪要时照常点「开始会议」。';

function esc(s) { return String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]); }

function companionToggleHtml() {
  return `<span class="meeting-companion" data-m="companion-wrap"><label class="meeting-chip" title="${esc(TIP)}"><input type="checkbox" role="switch" data-m="companion" aria-label="全天伴侣">全天伴侣</label><small class="meeting-companion-state" data-m="companion-state" role="status" hidden></small></span>`;
}

function companionListHtml() {
  return `<div class="meeting-companion-list" data-m="companion-list" hidden><h4>全天伴侣录音</h4><div class="meeting-storage"><span data-m="companion-total"></span><button class="ca-btn" data-act-local="companion-open" title="在资源管理器里打开全天伴侣录音所在的文件夹">打开文件夹</button></div><div class="meeting-companion-items" data-m="companion-items"></div><p class="meeting-storage-note">只录声音，留在本机，不自动删除；点一行在资源管理器里定位到那个文件。</p></div>`;
}

const pad = n => String(n).padStart(2, '0');
function minutes(ms) { return Math.max(0, Math.floor((Number(ms) || 0) / 60000)); }
function durationText(ms) { const m = minutes(ms); return m >= 60 ? `${Math.floor(m / 60)} 小时 ${pad(m % 60)} 分` : `${m} 分钟`; }
function sizeText(bytes) { const mb = (Number(bytes) || 0) / 1024 ** 2; return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb < 100 ? mb.toFixed(1) : Math.round(mb)} MB`; }
function whenText(ms) { const d = new Date(ms); return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`; }

// 状态行文字：{ text, tone: ''|'rec'|'warn' }；关着返回 null（不显示）。
function stateLine(s) {
  if (!s || !s.enabled) return null;
  if (s.phase === 'recording') return { text: `伴侣录音中 · 已录 ${minutes(s.elapsedMs)} 分钟${s.warn ? `（${s.warn}）` : ''}`, tone: 'rec' };
  if (s.phase === 'starting') return { text: '检测到云会议，正在开始录音…', tone: 'rec' };
  if (s.phase === 'disk' || s.phase === 'error') return { text: s.message || '录音出错，1 分钟后自动再试', tone: 'warn' };
  if (s.phase === 'remote') return { text: '另一个 HUB-H 窗口在负责录音', tone: '' };
  if (s.warn) return { text: `待命 · ${s.warn}`, tone: 'warn' };
  return { text: '待命', tone: '' };
}

function itemsHtml(items) {
  return (items || []).map(x => {
    const live = x.state === 'recording';
    const right = live ? '正在录' : `${durationText(x.durationMs)} · ${sizeText(x.bytes)}${x.state === 'interrupted' ? ' · 中断' : ''}${x.incomplete ? ' · 不完整' : ''}`;
    return `<button type="button" class="meeting-companion-item" data-companion-name="${esc(x.name)}" title="${esc(x.file)}"><span>${esc(whenText(x.startedAt))} ${esc(x.name.replace(/^\S+ \d{4}-/, ''))}</span><small>${esc(right)}</small></button>`;
  }).join('');
}

function createCompanionToggle({ root, ipc, setTimer = setInterval, clearTimer = clearInterval, visible = () => root.isConnected && !root.hidden && document.visibilityState !== 'hidden' }) {
  const q = name => root.querySelector(`[data-m="${name}"]`);
  const input = q('companion'), line = q('companion-state'), list = q('companion-list'), wrap = q('companion-wrap'), label = input.closest('label');
  const call = async (channel, payload) => {
    const r = await ipc.invoke('company-assistant:' + channel, payload);
    if (r && r.ok === false) throw new Error(r.error || '操作没成功');
    return r;
  };
  let status = null, timer = null, pending = false, everOn = false;

  function render() {
    input.checked = !!status?.enabled; input.disabled = pending;
    const l = stateLine(status);
    line.hidden = !l; line.textContent = l?.text || ''; line.title = l?.text || ''; line.dataset.tone = l?.tone || '';
    wrap.dataset.tone = l?.tone || ''; label.title = l?.text ? `全天伴侣：${l.text}` : TIP;
    if (status?.enabled) everOn = true;
    list.hidden = !everOn;
  }
  function watch() {
    if (status?.enabled && !timer) timer = setTimer(() => { if (visible()) void refresh(); }, POLL_MS);
    if (!status?.enabled && timer) { clearTimer(timer); timer = null; }
  }
  async function refresh() {
    try { status = await call('meeting-companion:status'); } catch (error) { status = { enabled: input.checked, phase: 'error', message: error.message }; }
    render(); watch();
    return status;
  }
  async function loadList() {
    try {
      const r = await call('meeting-companion:list', { limit: 5 });
      if (r.count) everOn = true;
      q('companion-total').textContent = r.count ? `共 ${r.count} 场 · 占用 ${sizeText(r.totalBytes)}` : '还没有录音';
      q('companion-items').innerHTML = itemsHtml(r.items);
      list.hidden = !everOn;
    } catch (error) { q('companion-total').textContent = error.message; }
  }
  input.addEventListener('change', async () => {
    const want = input.checked, prev = !!status?.enabled; pending = true; render(); input.checked = want;
    let failed = '';
    try { status = await call('meeting-companion:set', { enabled: want }); }
    catch (error) { failed = error.message; status = { ...(status || {}), enabled: prev }; }
    pending = false; render(); watch();
    if (failed) { line.hidden = false; line.textContent = failed; line.title = failed; line.dataset.tone = 'warn'; wrap.dataset.tone = 'warn'; label.title = `全天伴侣：${failed}`; }
  });
  const onClick = e => {
    const item = e.target.closest?.('[data-companion-name]');
    if (item) { void call('meeting-companion:open', { name: item.dataset.companionName }).catch(err => { q('companion-total').textContent = err.message; }); return; }
    if (e.target.closest?.('[data-act-local="companion-open"]')) void call('meeting-companion:open', {}).catch(err => { q('companion-total').textContent = err.message; });
  };
  list.addEventListener('click', onClick);
  const more = q('more');
  const onMore = () => { if (more.open) void loadList(); };
  more?.addEventListener('toggle', onMore);
  void refresh().then(() => loadList());
  return {
    refresh, loadList, status: () => status,
    dispose: () => { if (timer) clearTimer(timer); timer = null; list.removeEventListener('click', onClick); more?.removeEventListener('toggle', onMore); },
  };
}

module.exports = { companionToggleHtml, companionListHtml, createCompanionToggle, stateLine, itemsHtml, durationText, sizeText, POLL_MS };
