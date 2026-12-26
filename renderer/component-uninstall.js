'use strict';
// 组件一键卸载的界面（2026-12-21，mock：D:\AI-Artifacts\20261221-HUBH组件一键卸载-mock-claude.html）。
// 挂在「功能体检与组件中心 › 组件中心」（renderer/env-check.js）：每行右侧「卸载…」（HUB-H 装的）或「怎么卸」（别处装的），
// 标题栏「卸载全部外部 Agent…」。删除不可逆，所以这里是唯一要二次确认的地方：确认框列出每项路径和大小，凭据默认勾上可取消。
// 判断与删除都在主进程（main/ipc/component-uninstall-handlers.js → core/component-uninstall.js）。
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ROW_ID = { 'git-bash': 'git' };   // 体检里叫 git-bash，卸载这边叫 git
const fmtSize = (n, partial) => {
  if (n == null) return '';
  const v = n >= 1 << 30 ? `${(n / (1 << 30)).toFixed(1)} GB` : n >= 1 << 20 ? `${Math.round(n / (1 << 20))} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`;
  return partial ? `至少 ${v}` : v;
};

function createComponentUninstallView({ ipcRenderer, onChanged = () => {}, setMessage = () => {} }) {
  let inv = null, loading = null, howOpen = new Set();
  let dlg = null, state = null, seq = 0;   // seq：每次打开确认框一个编号，旧请求回来时编号对不上就丢掉（防取消后重开串成别的清单）   // state: { ids, title, plan, chosen:Set, phase:'loading'|'confirm'|'running'|'done'|'error', result, progress, error }

  function load() {
    if (loading) return loading;
    loading = ipcRenderer.invoke('components:uninstall-inventory').then(r => { inv = r && r.ok ? r : inv; return inv; })
      .catch(() => inv).finally(() => { loading = null; });
    return loading;
  }
  const comp = id => inv?.components?.find(c => c.id === (ROW_ID[id] || id)) || null;

  // 组件中心每行右侧的按钮。
  function rowButton(rowId) {
    const c = comp(rowId);
    if (!c) return '';
    if (c.hub) return `<button type="button" class="ec-btn" data-cu-one="${esc(c.id)}">卸载…</button>`;
    // CodeAgent 是公司自家工具、系统级安装：不代卸，只给 Windows 的卸载入口（总负责人 12-21 确认）。
    if (c.id === 'codeagent' && c.others.length) return '<button type="button" class="ec-btn" data-cu-apps>打开 Windows 应用设置</button>';
    if (c.others.length) return `<button type="button" class="ec-btn" data-cu-how="${esc(c.id)}" aria-expanded="${howOpen.has(c.id)}">${howOpen.has(c.id) ? '收起' : '怎么卸'}</button>`;
    return '';
  }
  // 「怎么卸」展开：路径、官方卸载方法、凭据位置。HUB-H 不动它。
  function howHtml(rowId) {
    const c = comp(rowId);
    if (!c || c.hub || !howOpen.has(c.id)) return '';
    return `<div class="cu-how"><div>这一份不是 HUB-H 装的，HUB-H 不会删它。</div>${c.others.map(o => `<div class="cu-how-row"><span class="cu-path" title="${esc(o.path)}">${esc(o.path)}</span><span class="cu-src">${esc(o.sourceLabel)}</span></div><div class="cu-cmd">${esc(o.howTo)}${/npm uninstall/.test(o.howTo) ? ` <button type="button" class="cu-link" data-cu-copy="${esc(o.howTo.replace(/^.*?：/, ''))}">复制命令</button>` : ''}</div>`).join('')}`
      + (c.credentials.length ? `<div class="cu-src">如需清除登录信息，可手动删除 ${c.credentials.map(x => esc(x.path)).join('、')}</div>` : '') + '</div>';
  }
  // 体检行里没有的、HUB-H 装过的组件（Kimi、Qwen、OpenCode、Hermes、pi、ZCode）补在组件中心末尾，同样能卸。
  // extras(id) → { buttons, progress }：组件中心给这些行加的「更新 / 切回」按钮和进度条。
  function extraRowsHtml(shownIds, extras = () => ({ buttons: '', progress: '' })) {
    const shown = new Set([...shownIds].map(id => ROW_ID[id] || id));
    const rows = (inv?.components || []).filter(c => c.hub && !shown.has(c.id));
    return rows.map(c => { const x = extras(c.id); return `<li class="ec-item ec-ok" data-ec-id="cu-${esc(c.id)}"><div class="ec-row"><span class="ec-dot" aria-hidden="true"></span><div class="ec-main"><div class="ec-name">${esc(c.name)}<span class="ec-state">HUB-H 安装</span></div><div class="ec-detail" title="${esc(c.programs.join('；'))}">${c.version ? 'v' + esc(c.version) + ' · ' : ''}${esc(c.programs[0] || '只剩安装登记')}</div>${x.progress}</div><div class="ec-actions">${x.buttons}<button type="button" class="ec-btn" data-cu-one="${esc(c.id)}">卸载…</button></div></div></li>`; }).join('');
  }
  function headerButtonHtml() { return '<button type="button" class="ec-btn cu-danger-outline" data-cu-all>卸载全部外部 Agent…</button>'; }

  // ---------- 确认框 ----------
  function ensureDlg() {
    if (dlg) return dlg;
    dlg = document.createElement('dialog');
    dlg.className = 'env-check-dialog cu-dialog';
    dlg.setAttribute('aria-label', '卸载组件');
    document.body.appendChild(dlg);
    dlg.addEventListener('click', onDlgClick);
    dlg.addEventListener('cancel', e => { if (state?.phase === 'running') e.preventDefault(); });
    dlg.addEventListener('close', () => { if (state?.phase !== 'running') state = null; });
    return dlg;
  }
  async function openFor(ids, title) {
    await load();
    ensureDlg();
    state = { ids, title, phase: 'loading', chosen: new Set(), seq: ++seq };
    draw();
    if (!dlg.open) dlg.showModal();
    await refreshPlan();
  }
  async function refreshPlan() {
    const mine = state; mine.phase = 'loading'; draw();
    let r;
    try { r = await ipcRenderer.invoke('components:uninstall-plan', { ids: mine.ids, ...(mine.chosenInit ? { credentials: [...mine.chosen] } : {}) }); } catch (error) { r = { ok: false, error: error.message }; }
    if (state !== mine || !dlg.open) return;   // 期间关掉或换成了别的确认框
    if (!r || !r.ok) { state.phase = 'error'; state.error = r?.error || '没查到组件情况'; draw(); return; }
    state.plan = r;
    if (!state.chosenInit) { state.chosenInit = true; for (const it of r.items) for (const c of it.credentials) if (c.defaultOn && !c.locked) state.chosen.add(c.path); }
    // 重新检查后只留还在、没锁、属于 HUB-H 装的组件的勾选（期间有东西被删或被锁）。
    const valid = new Set(r.items.filter(i => i.hub).flatMap(i => i.credentials.filter(c => !c.locked).map(c => c.path)));
    for (const p of [...state.chosen]) if (!valid.has(p)) state.chosen.delete(p);
    state.phase = 'confirm'; draw();
  }
  const box = (on, attrs = '', disabled = false) => `<input type="checkbox" class="cu-check" ${on ? 'checked' : ''} ${disabled ? 'disabled' : ''} ${attrs}>`;
  function draw() {
    if (!dlg || !state) return;
    const p = state.plan, items = p?.items || [];
    // 「不会动」一栏：不是 HUB-H 装的，以及 HUB-H 装的旁边另有别处装的那一份（共存时也让用户看到它不会被动）。
    const hub = items.filter(i => i.hub), notHub = items.filter(i => i.others.length);
    const head = `<div class="ec-head"><div class="ec-title"><strong>${esc(state.title)}</strong><div class="ec-summary">${state.ids.length > 1 ? '把 HUB-H 装的外部 Agent 一次卸掉，连同登录凭据。公司内源的 CodeAgent 不在此列。' : '以下内容会被删除，删了不能恢复。'}</div></div>${state.phase === 'running' ? '' : '<button type="button" class="ec-close" data-cu="close" aria-label="关闭">✕</button>'}</div>`;
    let body = '';
    if (state.phase === 'loading') body = '<p class="ec-intro">正在统计要删的文件和大小、检查有没有程序在用…（通常 2–5 秒）</p>';
    else if (state.phase === 'error') body = `<div class="cu-err">${esc(state.error)}</div>`;
    else if (state.phase === 'done' || state.phase === 'running') body = resultHtml();
    else {
      const usage = p.usage || {};
      if (usage.sessions?.length || usage.foreign?.length || usage.hubBackground?.length || usage.unknown) {
        body += '<div class="cu-busy">';
        if (usage.unknown) body += '<div>查不到哪些程序在运行，为免删坏，先不卸载。请稍后点「重新检查」。</div>';
        if (usage.sessions?.length) body += `<div>${usage.sessions.length} 个 Hub 会话正在用：${usage.sessions.map(s => '「' + esc(s.title) + '」').join('')}<button type="button" class="ec-btn primary" data-cu="close-sessions">关闭这 ${usage.sessions.length} 个会话</button></div>`;
        if (usage.hubBackground?.length) body += '<div>Hub 后台正在用它（比如刚装完在检测版本），通常几秒就结束，请稍后点「重新检查」。</div>';
        if (usage.foreign?.length) body += `<div>另有 ${usage.foreign.length} 个不是 Hub 启动的程序在用，Hub 不会结束它们，请自己关掉：${usage.foreign.slice(0, 6).map(f => esc(f.name) + '（PID ' + f.pid + '）').join('、')}${usage.foreign.length > 6 ? ' 等' : ''}</div>`;
        body += '<div><button type="button" class="ec-btn" data-cu="recheck">重新检查</button></div></div>';
      }
      if (hub.length) {
        body += `<div class="cu-sec">${state.ids.length > 1 ? `HUB-H 装的 · 会卸载（${hub.length}）` : '程序与安装登记'}</div>`;
        for (const it of hub) {
          const size = (it.programSizes || []).reduce((n, s) => n + (s.bytes || 0), 0), partial = (it.programSizes || []).some(s => s.partial);
          body += `<label class="cu-line">${box(true, '', true)}<span class="cu-name">${esc(it.name)}</span><span class="cu-path" title="${esc(it.programs.join('；'))}">${esc(it.programs.join('；') || '只剩安装登记')}${it.extra.some(e => e.kind === 'user-path') ? ' · 并从用户 PATH 去掉' : ''}</span><span class="cu-size">${fmtSize(size, partial)}</span></label>`;
          if (it.usedBy) body += `<div class="cu-note">${esc(it.usedBy)}：卸了它，那些组件可能用不了，之后可以再一键装回。</div>`;
        }
      } else if (!notHub.length) body += '<p class="ec-intro">这台电脑上没有 HUB-H 装的外部 Agent。</p>';
      const creds = hub.flatMap(it => it.credentials.map(c => ({ ...c, agent: it.name })));
      if (creds.length) {
        body += '<div class="cu-sec">登录凭据与配置 · 默认一起删，取消勾选就保留（下次装回直接登录）</div>';
        for (const c of creds) {
          body += `<label class="cu-line${c.locked ? ' cu-locked' : ''}">${box(state.chosen.has(c.path), `data-cu-cred="${esc(c.path)}"`, c.locked)}<span class="cu-name">${esc(c.agent)}</span><span class="cu-path" title="${esc(c.path)}">${esc(c.path)} · ${esc(c.locked ? c.lockReason : c.label)}</span><span class="cu-size">${fmtSize(c.bytes, c.partial)}</span></label>`;
        }
        if (creds.some(c => /\.claude$/i.test(c.path) && state.chosen.has(c.path))) body += '<div class="cu-note">删 .claude 后，Hub 里 Claude 会话的历史记录也会一起没有。</div>';
      }
      if (notHub.length) {
        body += `<div class="cu-sec">不是 HUB-H 装的 · 不会动（${notHub.reduce((n, i) => n + i.others.length, 0)}）</div>`;
        for (const it of notHub) {
          for (const o of it.others) body += `<div class="cu-line"><span class="cu-name">${esc(it.name)}</span><span class="cu-path" title="${esc(o.path)}">${esc(o.path)} · ${esc(o.howTo)}</span>${/npm uninstall/.test(o.howTo) ? `<button type="button" class="cu-link" data-cu-copy="${esc(o.howTo.replace(/^.*?：/, ''))}">复制命令</button>` : ''}</div>`;
          // 不是 HUB-H 装的：凭据不列入删除，只告诉在哪（总负责人 12-21 确认的说法）。
          if (!it.hub && it.credentials.length) body += `<div class="cu-note cu-plain">如需清除登录信息，可手动删除 ${it.credentials.map(x => esc(x.path)).join('、')}</div>`;
        }
      }
    }
    const blocked = p?.usage && (p.usage.unknown || p.usage.sessions?.length || p.usage.foreign?.length || p.usage.hubBackground?.length);
    const willDelete = hub.length + state.chosen.size;
    const foot = state.phase === 'confirm'
      ? `<span class="ec-msg">${blocked ? '先关掉正在用的程序' : `约 ${Math.max(3, hub.length * 3)} 秒 · 不会结束其他程序`}</span><button type="button" class="ec-btn" data-cu="close">取消</button><button type="button" class="ec-btn cu-danger" data-cu="run" ${blocked || !hub.length ? 'disabled' : ''}>${state.ids.length > 1 ? `删除并卸载 ${hub.length} 个` : '删除并卸载'}</button>`
      : state.phase === 'running' ? `<span class="ec-msg">${state.progress ? `正在卸载 ${esc(state.progress.name)}（第 ${state.progress.index + 1} 个，共 ${state.progress.total} 个）` : '正在卸载…'}</span>`
      : state.phase === 'done' ? `<span class="ec-msg">${esc(doneLine())}</span><button type="button" class="ec-btn" data-cu="copy-report">复制卸载报告</button><button type="button" class="ec-btn primary" data-cu="close">完成</button>`
      : state.phase === 'error' ? '<button type="button" class="ec-btn" data-cu="recheck">重试</button><button type="button" class="ec-btn" data-cu="close">关闭</button>' : '';
    dlg.innerHTML = `${head}<div class="ec-body cu-body">${body}</div><div class="ec-foot cu-foot">${foot}</div>`;
  }
  function doneLine() {
    const rs = state.result?.results || [];
    const ok = rs.filter(r => r.hub && !r.failed.length).length, bad = rs.filter(r => r.failed.length).length, skipped = rs.filter(r => !r.hub && !r.removed.length && r.notes.length).length;
    return [ok ? `已卸载 ${ok} 个` : '', bad ? `${bad} 个没卸干净` : '', skipped ? `${skipped} 个非 HUB-H 安装的未动` : ''].filter(Boolean).join('；') || '已完成';
  }
  function resultHtml() {
    const rs = state.result?.results;
    if (!rs) return '<p class="ec-intro">正在删除，请不要关 Hub。</p>';
    return rs.map(r => `<div class="cu-line"><span class="ec-dot" style="background:${r.failed.length ? 'var(--status-danger,#c0392b)' : 'var(--status-success,#15803d)'};opacity:1"></span><span class="cu-name">${esc(r.name)}</span><span class="cu-path">${r.failed.length ? esc(r.failed.map(f => f.path + '：' + f.error).join('；')) + '。关掉占用它的程序后再点一次卸载（必要时重启电脑）' : r.removed.length ? `已删除 ${r.removed.length} 项${r.removed.some(x => x.linkOnly) ? '（其中目录链接只移除了链接，目标数据仍保留）' : ''}` : esc(r.notes.join('；') || '没有要删的')}</span></div>`).join('');
  }
  async function runIt() {
    if (!state?.plan || state.phase !== 'confirm') return;
    const mine = state;
    state.phase = 'running'; state.progress = null; draw();
    const off = (() => { const h = (_e, p) => { state.progress = p; draw(); }; ipcRenderer.on('components:uninstall-progress', h); return () => ipcRenderer.removeListener('components:uninstall-progress', h); })();
    let r;
    // 只卸确认框里列出来的这些（按显示的清单，不按打开时的请求）。
    try { r = await ipcRenderer.invoke('components:uninstall-run', { ids: mine.plan.items.map(i => i.id), credentials: [...mine.chosen] }); }
    catch (error) { r = { ok: false, error: error.message }; }
    finally { off(); }
    if (state !== mine) return;
    if (r && r.blocked) { state.plan = { ...state.plan, usage: r.usage }; state.phase = 'confirm'; draw(); return; }
    if (!r || !r.results) { state.phase = 'error'; state.error = r?.error || '卸载没完成'; draw(); return; }
    state.result = r; state.phase = 'done'; draw();
    inv = null; await load(); onChanged({ ids: r.results.filter(x => !x.failed.length).map(x => x.id) });
  }
  // 勾选变了：只重查谁在用（不保留凭据时，外面开着的 claude.exe 不该挡住卸程序）。
  async function refreshUsage() {
    const mine = state;
    if (!mine?.plan) return;
    let r;
    try { r = await ipcRenderer.invoke('components:uninstall-usage', { ids: mine.ids, credentials: [...mine.chosen] }); } catch { return; }
    if (state !== mine || !r?.ok || mine.phase !== 'confirm') return;
    mine.plan = { ...mine.plan, usage: r.usage }; draw();
  }
  async function closeSessions() {
    const mine = state;
    const list = mine.plan?.usage?.sessions || [];
    mine.phase = 'loading'; draw();
    for (const s of list) { try { await ipcRenderer.invoke('close-session', s.id); } catch (_) { /* 关不掉的下面复检会再列出来 */ } }
    await new Promise(r => setTimeout(r, 2000));   // 会话里的子进程退出要一点时间，马上复检会把它们误列成「不是 Hub 启动的」
    if (state !== mine || !dlg.open) return;          // 等待期间关掉或换成了别的确认框
    await refreshPlan();
  }
  async function copy(text) {
    try { await navigator.clipboard.writeText(text); } catch { require('electron').clipboard.writeText(text); }
  }
  function onDlgClick(e) {
    const t = e.target;
    const cred = t.closest('[data-cu-cred]');
    if (cred) { if (cred.checked) state.chosen.add(cred.dataset.cuCred); else state.chosen.delete(cred.dataset.cuCred); draw(); void refreshUsage(); return; }
    const cp = t.closest('[data-cu-copy]');
    if (cp) { void copy(cp.dataset.cuCopy); cp.textContent = '已复制'; return; }
    const act = t.closest('[data-cu]')?.dataset.cu;
    if (act === 'close' && state?.phase !== 'running') { dlg.close(); state = null; return; }
    if (act === 'run') { void runIt(); return; }
    if (act === 'recheck') { void refreshPlan(); return; }
    if (act === 'close-sessions') { void closeSessions(); return; }
    if (act === 'copy-report' && state.result?.report) { void copy(state.result.report); t.textContent = '已复制'; }
  }

  // env-check.js 的点击先交给这里；处理了返回 true。
  function handleClick(t) {
    const one = t.closest('[data-cu-one]');
    if (one) { const c = comp(one.dataset.cuOne); void openFor([one.dataset.cuOne], `卸载 ${c ? c.name : one.dataset.cuOne}`); return true; }
    if (t.closest('[data-cu-apps]')) { void ipcRenderer.invoke('components:open-apps-settings').then(r => { if (r && !r.ok) setMessage(r.error || '没打开 Windows 应用设置', true); }).catch(e => setMessage(e.message, true)); return true; }
    if (t.closest('[data-cu-all]')) { void openFor((inv?.agentIds || ['claude', 'codex', 'dsh', 'kimi', 'qwen', 'opencode', 'hermes', 'pi', 'zcode', 'gemini', 'antigravity']), '卸载全部外部 Agent'); return true; }
    const how = t.closest('[data-cu-how]');
    if (how) { const id = how.dataset.cuHow; if (howOpen.has(id)) howOpen.delete(id); else howOpen.add(id); onChanged({ redrawOnly: true }); return true; }
    const cp = t.closest('[data-cu-copy]');
    if (cp) { void copy(cp.dataset.cuCopy); setMessage('已复制卸载命令'); return true; }
    return false;
  }

  return { load, rowButton, howHtml, extraRowsHtml, headerButtonHtml, handleClick, openFor };
}

module.exports = { createComponentUninstallView, fmtSize };
