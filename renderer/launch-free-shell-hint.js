'use strict';
// 启动中心「免费模型推荐用 X」（推荐哪个见下方 FREE_LINE_PREFERRED；2026-12-10 产品负责人拍板时推荐 DSH：免费模型推荐下载使用 DSH，用 CodeAgent 肯定报错；Claude Code 也行，但 UI 要提示新人安装）。
// 什么时候出：已配好 API key（领了免费模型或部门 key）、选的是 DSH 或 Claude Code，而这台电脑 DSH 和 Claude Code 都没装。
// 出在建会话的位置（报错区前面），就地两个按钮：一键安装推荐的那个 / 改装另一个；安装中显示进度和「已用 N 秒」，
// 装好自动选中刚装的那个，失败给一句原因 + 「重试」。只在打开启动中心、切换类型时读一次状态，不轮询（怠速零开销）。

const CHOICES = Object.freeze({
  dsh: { id: 'dsh', kind: 'deepseek-acp', name: 'DSH', size: '约 255 MB（含运行所需的 Node）' },
  claude: { id: 'claude', kind: 'claude', name: 'Claude Code', size: '约 160 MB' },
});
const KINDS = new Set(['deepseek-acp', 'claude']);
// 免费模型线默认推荐哪个外壳（2026-12-11 产品口径：DSH 补齐前先推荐 Claude Code，DSH 通过外壳体检后改回 'dsh'）。
// 只改这一处：启动中心提示、新人精简准备（renderer/onboarding.js）、「改用免费模型继续」（renderer/use-free-model.js）一起跟。
const FREE_LINE_PREFERRED = 'claude';
const preferredOrder = () => (FREE_LINE_PREFERRED === 'dsh' ? ['dsh', 'claude'] : ['claude', 'dsh']);
const CSS = `
.launch-free-shell-hint { margin: 8px 0; padding: 10px 12px; border-radius: 8px; background: var(--hw-surface-2); font-size: 12.5px; line-height: 1.55; color: var(--fg-default); }
.launch-free-shell-hint b { color: var(--hw-brand); }
.lfsh-acts { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
.lfsh-btn { padding: 5px 12px; border-radius: 6px; border: 1px solid var(--border-subtle); background: var(--surface-raised); color: inherit; cursor: pointer; font: inherit; }
.lfsh-btn.primary { background: var(--hw-brand); border-color: var(--hw-brand); color: var(--hw-text-on); }
.lfsh-btn:disabled { opacity: .6; cursor: default; }
.lfsh-error { margin: 6px 0 0; color: var(--hw-red); }
#lc-f1-status[data-lfsh-hide="1"]:has([data-f1-install]) { display: none !important; }
`;
// 按文档判重（换窗口、多个测例各自一份 document 也能注入，审查 P2-1）。
function ensureCss(doc) {
  if (!doc || !doc.head || (doc.querySelector && doc.querySelector('style[data-lfsh="1"]'))) return;
  const style = doc.createElement('style'); style.dataset.lfsh = '1'; style.textContent = CSS; doc.head.appendChild(style);
}

function shouldShow({ kind = '', keySet = false, installed = {} } = {}) {
  return KINDS.has(kind) && !!keySet && !installed.dsh && !installed.claude;
}

// 定位中心的结论里能不能用：能用、暂时不可用（沿用上次能用的那份）都算装了（与启动中心卡片同一口径）。
const harnessReady = (peek, id) => { const r = peek && peek[id]; return !!(r && (r.verdict === 'ok' || r.verdict === 'unavailable')); };

// 首次准备与启动中心共用这份判断，不重复下载全局已有的组件。
function installedShells(setup, tools, peek) {
  const has = id => !!(setup && Array.isArray(setup.providers) && setup.providers.some(p => p && p.id === id && p.installed));
  const managed = id => !!(tools && tools.installed && tools.installed[id]);
  return { dsh: managed('dsh') || harnessReady(peek, 'dsh'), claude: managed('claude') || has('claude') || harnessReady(peek, 'claude') };
}

// 读状态：key 看 api-gateway:get；DSH / Claude Code 认 Hub 自管的、本机全局装的（定位中心缓存，不起进程）和本机命令（审查 P1-1）。
// 返回 null 表示这次一个都没读到（不缓存，下次重画再读，审查 P2-2）。
async function readState(ipcRenderer) {
  const [gw, tools, setup, peek] = await Promise.all([
    ipcRenderer.invoke('api-gateway:get').catch(() => null),
    ipcRenderer.invoke('cli-tools:state').catch(() => null),
    ipcRenderer.invoke('community:setup').catch(() => null),
    ipcRenderer.invoke('harness:peek-all').catch(() => null),
  ]);
  if (!gw && !tools) return null;
  return {
    keySet: !!(gw && gw.gateway && gw.gateway.keySet),
    available: !!(tools && tools.available),
    installed: installedShells(setup, tools, peek),
  };
}

function hintHtml({ available = true, busy = '', error = '' } = {}, esc = s => String(s)) {
  const dis = busy ? ' disabled' : '';
  const why = error ? `<p class="lfsh-error" role="status">${esc(error)}</p>` : '';
  const [first, second] = preferredOrder().map(id => CHOICES[id]);
  if (!available) {
    return `<div class="lfsh-text"><b>免费模型推荐用 ${first.name}</b>：这台电脑还没有 DSH 和 Claude Code，暂时不能一键安装，可以在「Token › 部门 API › 连接与安装」里手动装。</div>${why}`;
  }
  return `<div class="lfsh-text"><b>免费模型推荐用 ${first.name}</b>：这台电脑还没有 DSH 和 Claude Code，装一个就能开始（从公司内源下载，装进 Hub 自己的目录，不用管理员权限）。</div>`
    + `<div class="lfsh-acts"><button type="button" class="lfsh-btn primary" data-lfsh="${first.id}"${dis}>${busy === first.id ? `正在安装 ${first.name}…` : `一键安装 ${first.name}（推荐，${esc(first.size)}）`}</button>`
    + `<button type="button" class="lfsh-btn" data-lfsh="${second.id}"${dis}>${busy === second.id ? `正在安装 ${second.name}…` : `改装 ${second.name}（${esc(second.size)}）`}</button></div>`
    + why;
}

const optionOf = kind => (kind === 'deepseek-acp' ? 'deepseek' : kind); // 启动中心里 DSH 那张卡的 data-kind 是 deepseek
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 装好后接着做（审查 P0-1）：先让定位中心重新确认（fresh），等启动中心那张卡标成「已装」再点它——
// 卡还标着未装时点下去会被「安装说明」弹窗拦下。等不到就不点，返回 false，由调用方给一句「点左侧 X 开始」。
async function selectWhenReady(doc, ipcRenderer, kind, { waitMs = 15000, step = 200 } = {}) {
  const card = () => doc.querySelector && doc.querySelector(`.new-session-option[data-kind="${optionOf(kind)}"]`);
  try { await ipcRenderer.invoke('harness:locate-all', { fresh: true }); } catch { /* 没有定位中心就看卡片自己刷新 */ }
  for (const end = Date.now() + waitMs; Date.now() < end;) {
    const btn = card();
    if (btn && btn.dataset && btn.dataset.installed === '1') { btn.click(); return true; }
    await sleep(step);
  }
  return false;
}

// 一个启动中心一个实例。render(kind) 在打开启动中心、切换 AI 类型、重画时调用；没必要出时把提示块藏起来。
function createLaunchFreeShellHint({ document: doc, ipcRenderer, esc = s => String(s), onInstalled = null, progressView = null } = {}) {
  let host = null, body = null, box = null, busy = '', error = '', last = null, seq = 0;
  const select = onInstalled || (kind => selectWhenReady(doc, ipcRenderer, kind));
  function ensureHost() {
    if (host && host.isConnected) return host;
    // 挂载点（F1 核过）：「#new-session-progress（有的话）之前，否则 #new-session-error 之前」，顺序：提示 → 进度 → 报错。
    const anchor = doc.getElementById('new-session-progress') || doc.getElementById('new-session-error');
    if (!anchor || !anchor.parentNode) return null;
    ensureCss(doc);
    host = doc.createElement('div');
    host.className = 'launch-free-shell-hint';
    host.hidden = true;
    // 文案 / 按钮 / 报错放 body，进度条放单独的 box：重画只动 body，装的过程中进度条不会被冲掉（审查 P1-3）。
    body = doc.createElement('div'); body.className = 'lfsh-body'; body.dataset.html = '';
    box = doc.createElement('div'); box.className = 'lfsh-progress';
    host.appendChild(body); host.appendChild(box);
    anchor.parentNode.insertBefore(host, anchor);
    host.addEventListener('click', event => {
      const btn = event.target.closest && event.target.closest('[data-lfsh]');
      if (btn && !btn.disabled) void install(btn.dataset.lfsh);
    });
    return host;
  }
  // 同屏只留一个 DSH 安装入口：提示块显示时给启动中心那条「X 未安装 [安装]」状态条打标记，由样式收起（不改它自己的渲染）；提示收起时去掉标记。
  function markF1(hide) {
    const bar = doc.getElementById && doc.getElementById('lc-f1-status');
    if (!bar || !bar.dataset) return;
    if (hide) bar.dataset.lfshHide = '1'; else delete bar.dataset.lfshHide;
  }
  function paint() {
    const el = ensureHost();
    if (!el) return;
    const tail = !!error && !busy && last && last.installed && (last.installed.dsh || last.installed.claude); // 装好但没能自动选中时留的那一句
    if (!tail && (!last || !shouldShow(last)) && !busy) { el.hidden = true; markF1(false); return; }
    el.hidden = false;
    markF1(!tail);
    const html = tail ? `<p class="lfsh-error" role="status">${esc(error)}</p>` : hintHtml({ available: last ? last.available : true, busy, error }, esc);
    if (body.dataset.html !== html) { body.innerHTML = html; body.dataset.html = html; }
  }
  // 启动中心每次重画都会调：换了 AI 类型或上次读状态超过 30 秒才去读一次（4 个轻量查询，不起进程），其余只按已知状态重画，不轮询。
  let readAt = 0;
  async function render(kind, { now = Date.now() } = {}) {
    if (last && last.kind === kind && now - readAt < 30000) { paint(); return; }
    if (!KINDS.has(kind) && !busy) { last = { ...(last || {}), kind }; error = ''; readAt = 0; paint(); return; }
    const mine = ++seq;
    const state = await readState(ipcRenderer);
    if (mine !== seq) return;
    if (!state) { paint(); return; } // 这次没读到：不记读的时间，下次重画再读
    readAt = now;
    last = { ...state, kind };
    paint();
  }
  async function install(id) {
    const choice = CHOICES[id];
    if (!choice || busy) return;
    busy = id; error = ''; paint();
    const view = progressView || require('./download-progress-view');
    let unmount = () => {};
    try { unmount = view.mount(box, 'cli:' + id, { title: `安装 ${choice.name}`, ipcRenderer, doneMs: 2000 }); } catch { /* 进度条挂不上也照装，按钮上有「正在安装…」 */ }
    // 点下即有进度和已用秒数（审查 P1-3）：主进程第一条进度到之前，先在本地发一条「正在连接内源」，进度条立刻出来并开始计时。
    try { if (typeof ipcRenderer.emit === 'function') ipcRenderer.emit('download-progress:update', {}, { point: 'cli:' + id, phase: 'connecting', message: '正在连接公司内源…' }); } catch { /* 只影响初始那一行 */ }
    let result;
    try { result = await ipcRenderer.invoke('cli-tools:install', { id }); }
    catch (e) { result = { ok: false, error: e.message }; }
    finally { try { unmount(); } catch { /* 已卸 */ } if (box) box.innerHTML = ''; busy = ''; }
    if (!result || !result.ok) {
      error = `${choice.name} 没装上：${(result && result.error) || '未知原因'}。可以再点一次重试，或改装另一个。`;
      paint();
      return;
    }
    if (last) last.installed = { ...last.installed, [id]: true };
    paint();
    let picked = false;
    try { picked = await select(choice.kind); } catch { picked = false; }
    if (picked === false) {
      // 卡片迟迟没刷新成「已装」：不硬点（会弹安装说明），留一句终态。
      error = `${choice.name} 已装好：点左侧「${choice.name}」就能开始。`;
      paint();
    }
  }
  return { render, install, get busy() { return busy; } };
}

module.exports = { createLaunchFreeShellHint, shouldShow, readState, installedShells, hintHtml, selectWhenReady, CHOICES, FREE_LINE_PREFERRED, preferredOrder };
