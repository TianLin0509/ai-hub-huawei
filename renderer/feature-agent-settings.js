'use strict';
// 全局设置和功能入口共用行组件与 IPC；即时保存，不改启动中心的默认模型。
(function featureAgentSettings() {
  const { ipcRenderer } = require('electron');
  const esc = text => String(text ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let state = null, popup = null, group = 'common', presetNote = '';
  const style = document.createElement('style');
  style.textContent = `
    #cfg-feature-agents { padding:8px 0; }
    .fa-group-tabs { display:flex; gap:8px; margin-bottom:12px; }
    .fa-group-tabs button { padding:5px 14px; border:0; border-radius:6px; background:transparent; color:inherit; cursor:pointer; }
    .fa-group-tabs button[aria-selected=true] { color:var(--brand,#3478f6); background:var(--brand-tint,#eaf2ff); }
    .fa-group-tabs .fa-presets { margin-left:auto; display:flex; gap:4px; align-items:center; }
    .fa-group-tabs .fa-presets button { color:var(--brand,#3478f6); font:12px 'Microsoft YaHei',sans-serif; padding:5px 8px; }
    .fa-group-tabs .fa-presets button:disabled { color:var(--text-secondary,#5b6573); opacity:.6; cursor:default; }
    #cfg-feature-agents .fa-row { grid-template-columns:minmax(96px,1fr) 88px minmax(124px,176px) minmax(0,1.3fr) 60px; gap:6px; }
    #cfg-feature-agents .fa-group-tabs { flex-wrap:wrap; row-gap:4px; }
    .fa-loading { display:inline-flex; align-items:center; gap:8px; color:var(--text-secondary); font-size:13px; }
    .fa-loading em { font-style:normal; font-variant-numeric:tabular-nums; }
    .fa-spin { width:14px; height:14px; flex:none; box-sizing:border-box; border:2px solid var(--border-subtle); border-top-color:var(--brand); border-radius:50%; animation:fa-spin .8s linear infinite; }
    @keyframes fa-spin { to { transform:rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .fa-spin { animation-duration:2.4s; } }
    .fa-row { display:grid; grid-template-columns:minmax(150px,1fr) 96px 186px minmax(0,1.5fr) 66px; align-items:center; gap:8px; padding:4px 0; border-bottom:1px solid var(--border-subtle,#dfe3ea); }
    .fa-row label { font-size:13px; margin:0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .fa-row select { width:100%; min-width:0; height:32px; padding:0 7px; color:var(--text-primary,#242a33); background:var(--surface-raised); border:1px solid var(--border-subtle,#dfe3ea); border-radius:6px; font:12px 'Microsoft YaHei',sans-serif; }
    .fa-revert { border:0; background:transparent; color:var(--brand-text,var(--brand,#3478f6)); cursor:pointer; padding:2px 2px; white-space:nowrap; font:12px 'Microsoft YaHei',sans-serif; }
    .fa-revert:disabled { color:var(--text-secondary); cursor:default; }
    .fa-entry { flex:none; max-width:220px; overflow:hidden; text-overflow:ellipsis; }
    .fa-reset,.fa-entry { border:0; border-radius:5px; color:var(--brand-text,var(--brand,#3478f6)); background:transparent; padding:5px 6px; cursor:pointer; white-space:nowrap; font:12px 'Microsoft YaHei',sans-serif; }
    .fa-row .fa-auto { display:block; font-size:11px; line-height:14px; color:var(--text-secondary,#5b6573); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .fa-row .fa-warning { grid-column:1/-1; color:var(--hw-amber,#966019); font-size:12px; }
    .fa-inline-warning { display:flex; align-items:center; gap:4px; margin:0 16px 6px; min-width:0; font:12px 'Microsoft YaHei',sans-serif; color:var(--hw-amber,#966019); }
    .fa-inline-warning span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .fa-inline-warning button { flex:none; }
    .fa-popup { position:fixed; z-index:10020; width:min(820px,calc(100vw - 32px)); padding:16px; border:1px solid var(--border-subtle,#dfe3ea); border-radius:10px; background:var(--bg-primary,#fff); color:var(--text-primary,#242a33); box-shadow:0 8px 32px #0002; }
    .fa-popup header { display:flex; justify-content:space-between; align-items:center; }
    .fa-popup header button { border:0; background:transparent; color:inherit; cursor:pointer; }
    .fa-popup .fa-row { grid-template-columns:110px 96px 180px minmax(160px,1fr) 66px; }
    #cfg-feature-agents [role=status] { font-size:12px; min-height:18px; }
    .fa-foot { display:flex; align-items:center; gap:12px; min-height:18px; min-width:0; padding-top:6px; font-size:12px; }
    .fa-foot .fa-gw { flex:0 1 auto; min-width:0; display:flex; align-items:center; gap:4px; color:var(--text-secondary,#5b6573); }
    .fa-foot .fa-gw span { min-width:0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .fa-foot .fa-gw i { flex:0 0 auto; font-style:normal; cursor:help; color:var(--brand,#3478f6); }
    .fa-foot [role=status] { flex:1 1 40%; min-width:120px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .fa-row .fa-hint { grid-column:1/-1; font-size:12px; color:var(--text-secondary,#5b6573); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .fa-row .fa-hint i { font-style:normal; cursor:help; color:var(--brand,#3478f6); margin-left:4px; }
    .fa-row .fa-custom { grid-column:1/-1; display:flex; align-items:center; gap:6px; min-width:0; }
    .fa-row .fa-custom[hidden] { display:none; }
    .fa-row .fa-custom input { width:260px; height:30px; padding:0 8px; border:1px solid var(--border-subtle,#dfe3ea); border-radius:6px; font:12px 'Microsoft YaHei',sans-serif; color:var(--text-primary,#242a33); background:var(--surface-raised); }
    .fa-row .fa-custom [role=status] { font-size:12px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; min-width:0; }
  `;
  document.head.append(style);
  // 读取模型清单时的等待态（2026-12-06 Wave 3b）：转圈 + 实时「已用 N 秒」，不再只有一行静态字。
  // 计时器只有一个；页面上不再有可见的计时文字（读完被行内容替换、读失败换成原因、弹窗关闭或设置页收起）时自己停掉。
  let loadingTicker = null;
  function showLoading(host) {
    if (!host) return;
    host.innerHTML = `<span class="fa-loading" role="status"><i class="fa-spin" aria-hidden="true"></i>正在读取模型…<em data-fa-elapsed data-fa-started="${Date.now()}">已用 0 秒</em></span>`;
    ensureLoadingTicker();
  }
  function ensureLoadingTicker() {
    if (loadingTicker || !document.querySelector('[data-fa-elapsed]')) return;
    loadingTicker = setInterval(() => {
      const live = [...document.querySelectorAll('[data-fa-elapsed]')].filter(el => el.isConnected && el.getClientRects().length);
      if (!live.length) { clearInterval(loadingTicker); loadingTicker = null; return; }
      for (const el of live) el.textContent = `已用 ${Math.max(0, Math.round((Date.now() - Number(el.dataset.faStarted)) / 1000))} 秒`;
    }, 1000);
  }
  function rows(host, ids) {
    if (host.id === 'cfg-feature-agents' && !ids) {
      const page = host.parentElement?.dataset?.settingsPage;
      if (page === 'agents' || page === 'ppt') group = page === 'ppt' ? 'ppt' : 'common';
      host.innerHTML = `<div class="fa-group-tabs" role="tablist" aria-label="功能分类"><button type="button" data-fa-group="common" aria-selected="${group === 'common'}">日常功能</button><button type="button" data-fa-group="ppt" aria-selected="${group === 'ppt'}">PPT</button>${presetButtons()}</div><div id="fa-settings-page" data-fa-page></div>`;
      rows(host.querySelector('[data-fa-page]'), state.features.filter(f => f.id.startsWith('ppt') === (group === 'ppt')).map(f => f.id));
      return;
    }
    const features = state?.features.filter(f => !ids || ids.includes(f.id)) || [];
    host.innerHTML = features.map(f => {
      // 选项表与当前值都由主进程给（core/feature-agent-choice.js featureOptions / currentValues）：公司版的 Claude Code / Codex / DSH
      // 只当外壳，模型只有部门 API key 和公司模型两种来源，和启动中心同一份枚举。
      const selected = f.choice, cur = f.current || { backend: '', model: '' };
      const options = f.options || [];
      const backend = options.find(o => o.value === cur.backend);
      const models = backend?.models || [];
      const iface = f.iface || null, viaIface = !!iface?.active, touched = !!selected || !!f.ifacePick;
      const backendOptions = options.filter(o => o.available || o.value === cur.backend || o.reason);
      const defaultBackend = f.id === 'meeting' ? '默认·会议所选' : viaIface && f.ifacePick && !selected ? '接口' : `默认（当前：${f.defaultText.split(' · ')[0]}）`;
      // 公司版里部门 key 经 Claude Code 外壳跑（下拉值是 claude）：选中项如实写「部门 API key」，不只写外壳名（全新用户验收第 3 项）。
      const viaKey = !viaIface && !!selected && (selected.kind === 'api-gateway' || selected.source === 'gateway');
      const backendTitle = viaIface && touched ? iface.label : selected ? (viaKey ? `部门 API key（${backend?.label || 'Claude Code'} 外壳）` : backend?.label || selected.kind) : `默认（当前：${f.defaultText}）`;
      const stale = cur.model && !models.some(m => m.value === cur.model);
      const staleLabel = selected?.model ? `${selected.model}（${f.legacy ? '公司里用不了' : '不可用'}）` : '本机默认模型（公司里用不了）';
      return `<div class="fa-row" data-fa-row="${f.id}"><label for="fa-backend-${host.id}-${f.id}">${esc(f.label)}${!selected && f.auto ? `<span class="fa-auto" data-fa-auto title="${esc(f.defaultText)}">默认：${esc(f.defaultText)}（未检测到可用的 CodeAgent）</span>` : ''}${touched && f.routeText ? `<span class="fa-auto" data-fa-actual title="${esc(f.routeText)}">实际：${esc(f.routeText)}</span>` : ''}</label>
        ${modeSelect(f)}<select data-fa-backend id="fa-backend-${host.id}-${f.id}" aria-label="${esc(f.label)}后端" title="${esc(backendTitle)}"><option value="" title="${esc(f.defaultText)}">${esc(defaultBackend)}</option>${backendOptions.map(b => `<option value="${esc(b.value)}"${b.value === cur.backend ? ' selected' : ''}${b.available ? '' : ' disabled'} title="${esc(b.reason || b.label)}">${esc(b.value === cur.backend && viaIface ? iface.label : viaKey && b.value === cur.backend ? `部门 API key（${b.label} 外壳）` : b.label)}${b.available ? '' : `（${esc(b.reason || '不可用')}）`}</option>`).join('')}</select>
        ${cur.backend === 'stats-only' ? `<select data-fa-model aria-label="${esc(f.label)}模型" disabled><option value="">不调模型</option></select>` : iface ? ifaceSelect(f, iface, selected) : f.id === 'meeting' ? `<select data-fa-model aria-label="${esc(f.label)}模型" disabled title="${esc((selected?.model ? `之前选的：${selected.model}。` : '') + MEETING_WHERE)}"><option value="">${MEETING_WHERE}</option></select>` : `<select data-fa-model aria-label="${esc(f.label)}模型"${selected && backend?.available ? '' : ' disabled'}><option value="">默认（当前：${esc(backend?.defaultModel || f.defaultText)}）</option>${stale || (f.legacy && !cur.model) ? `<option selected value="${esc(cur.model)}">${esc(staleLabel)}</option>` : ''}${models.map(m => `<option value="${esc(m.value)}"${m.value === cur.model ? ' selected' : ''}${m.unavailable ? ' disabled' : ''}>${esc(m.label || m.id)}</option>`).join('')}${backend?.allowCustom ? '<option value="__custom__">手填模型名…</option>' : ''}</select>`}
        ${touched ? '<button class="fa-reset" data-fa-reset type="button">恢复默认</button>' : ''}${f.warning ? `<span class="fa-warning" role="status">${esc(f.warning)}</span>` : ''}${gatewayExtras(f, backend, features.length)}${customBox(iface || backend)}</div>`;
    }).join('') + footer(features, host);
    if (host.id === 'fa-assistant-settings') {
      const overridden = features.filter(f => f.selected).map(f => f.id === 'avatar' ? '分身' : '助理');
      if (overridden.length) {
        const note = document.createElement('p'); note.className = 'fa-legacy-override'; note.setAttribute('role', 'status');
        note.textContent = `${overridden.join('、')}正在使用功能选型，下方供应商默认设置暂不生效。`; host.append(note);
      }
    }
  }
  const MEETING_WHERE = '在「设置 → 模型与账号 → 会议功能」里选会议 AI';
  // 先走接口的行：第三格直接选接口的来源和模型，按来源分组；用不了的灰着写原因（core/feature-agent-choice.js interfaceRow）。
  function ifaceSelect(f, iface, selected) {
    const first = f.ifacePick ? '默认（Hub 自动选）' : `默认（当前：${f.defaultText}）`, now = iface.groups.flatMap(g => g.options).find(o => o.value && o.value === iface.value);
    const title = f.routeText || (f.ifacePick ? now?.label : '') || f.defaultText;
    // 外壳那格已经选了模型时没有「默认」可回，回默认用右边的「恢复默认」。
    return `<select data-fa-model data-fa-iface aria-label="${esc(f.label)}模型" title="${esc(title)}">${selected && iface.value && !iface.picked ? '' : `<option value="">${esc(first)}</option>`}`
      + (iface.stale ? `<option selected value="${esc(iface.value)}">${esc(iface.stale)}</option>` : '')
      + iface.groups.map(g => `<optgroup label="${esc(g.label)}">${g.options.map(o => `<option value="${esc(o.value)}"${o.value && o.value === iface.value && !iface.stale ? ' selected' : ''}${o.unavailable ? ' disabled' : ''} title="${esc(o.reason || `${g.label} · ${o.label}`)}">${esc(o.label)}${o.unavailable && o.reason ? `（${esc(o.reason)}）` : ''}</option>`).join('')}</optgroup>`).join('')
      + `${iface.allowCustom ? '<option value="__custom__">手填部门 API key 的模型名…</option>' : ''}</select>`;
  }
  // 「方式」：接口（不起 Agent，直接调模型）/ 卡片 / 终端 / 一问一答；自动 = 按功能默认顺序，失败自动改用下一种。没有可选项的行留空占位。
  const MODE_INFO = '接口：不起 Agent，直接把文字发给模型，最快最省；卡片：共享 CodeAgent 后台；终端：每次开 CodeAgent 终端；一问一答：起一次 CodeAgent 答完退出。'
    + '选「自动」时按功能默认顺序，失败会自动改用下一种并提示；手动指定的方式失败时不自动换。';
  function modeSelect(f) {
    const m = f.mode;
    if (!m) return '<span aria-hidden="true"></span>';
    return `<select data-fa-mode aria-label="${esc(f.label)}方式" title="${esc((m.current ? '' : (m.autoTitle || '') + '。') + MODE_INFO)}"${m.fixed && !m.current ? ' disabled' : ''}><option value="" title="${esc(m.autoTitle || '')}">${esc(m.auto)}</option>${m.options.map(o => `<option value="${esc(o.value)}"${o.value === m.current ? ' selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`;
  }
  async function saveMode(row, mode) {
    presetNote = '';
    const host = row.parentElement;
    row.querySelectorAll('select,button').forEach(el => { el.disabled = true; });
    try {
      const result = await ipcRenderer.invoke('feature-agents:set-mode', { feature: row.dataset.faRow, mode });
      if (!result?.ok) throw new Error(result?.error || '保存失败');
      state = result; refresh();
      presetNote = '已保存方式，下次任务生效';
      const note = (document.getElementById(host.id) || host).querySelector('[data-fa-message]');
      if (note) note.textContent = presetNote;
    } catch (error) {
      const note = host.querySelector('[data-fa-message]'); if (note) { note.textContent = error.message; note.title = error.message; }
      row.querySelectorAll('select,button').forEach(el => { el.disabled = false; });
    }
  }
  // 一键预设：和分类标签同一行靠右，不占额外高度（一个 Tab 一屏）。
  const LITE_PRESET_INFO = '把「默认」或选了 CodeAgent 的互动功能切到卡片模式，多个功能共用一个后台进程，保留已选模型。卡片模式启动失败会自动切到终端模式。';
  function presetSummary() {
    const lite = state?.backends.find(b => b.kind === 'codeagent-lite');
    // 蒸馏自己这类一次性调用不参与一键 Lite（与 core/feature-agent-choice.js applyPreset 一致）。
    const eligible = (state?.features || []).filter(f => f.kinds.includes('codeagent-lite') && !f.noPreset);
    const convertible = eligible.filter(f => !f.choice || f.choice.kind === 'codeagent');
    const liteCount = eligible.filter(f => f.choice?.kind === 'codeagent-lite').length;
    return { available: !!lite?.available, convertible: convertible.length, liteCount };
  }
  function presetButtons() {
    const s = presetSummary();
    const why = !s.available ? '本机卡片模式暂不可用（未检测到可用的 CodeAgent）' : !s.convertible ? '可切换的功能都已使用卡片模式' : LITE_PRESET_INFO;
    const toLite = `<button type="button" data-fa-preset="codeagent-lite" title="${esc(why)}"${s.available && s.convertible ? '' : ' disabled'}>一键切换到卡片模式</button>`;
    const reset = s.liteCount ? `<button type="button" data-fa-preset="reset-lite" title="${esc(`将使用卡片模式的 ${s.liteCount} 项功能及其模型恢复为默认配置`)}">还原默认方式</button>` : '';
    return `<span class="fa-presets">${toLite}${reset}</span>`;
  }
  async function applyPreset(button) {
    const preset = button.dataset.faPreset;
    const host = document.getElementById('cfg-feature-agents');
    host?.querySelectorAll('[data-fa-preset]').forEach(el => { el.disabled = true; });
    let text;
    try {
      const r = await ipcRenderer.invoke('feature-agents:preset', { preset });
      if (!r?.ok) throw new Error(r?.error || '保存失败');
      state = r; refresh();
      const changed = r.changed?.length || 0, skipped = r.skipped?.length || 0;
      text = preset === 'reset-lite'
        ? (changed ? `已将 ${changed} 项从卡片模式还原为默认，下次任务生效` : '没有需要还原的卡片模式功能')
        : !changed ? '没有可切换的功能（已使用卡片模式或其他后端）'
          : skipped ? `已将 ${changed} 项切换为卡片模式，保留已选其他后端的 ${skipped} 项，下次任务生效`
            : `已将 ${changed} 项互动功能切换为卡片模式，下次任务生效`;
    } catch (error) { text = error.message; }
    // 回执记在模块里：随后到达的 feature-agents:changed 会重绘列表，不能把这句冲掉。
    presetNote = text; refresh();
  }
  // 部门 API key（网关）：8 项会话功能都能选（2026-11-24）。说明统一放在底部一行（细节放 ⓘ），和保存结果同一行，不每行挂提示，
  // 设置页「日常功能」不因此变长（一个 Tab 一屏）；ⓘ 在截断文字之外，永不被裁。行内只在「只有助理一项、本机又没有 CodeAgent」时
  // 提示可改用部门 key。手填模型框默认收起，下拉选「手填模型名…」才展开。
  const GATEWAY_INFO = 'Claude Code / Codex / DSH 在这里只当外壳：模型来自启动中心同一份来源——部门 API key（经 Hub 本机反代连部门网关，key 用 Windows 账户加密，不落明文）、'
    + '公司模型（CodeAgent 账号）、「连接管理」里的自有接口和自有 API 账号。会话类功能用 Claude Code 外壳（只挂该功能自己的工具）；单次任务（问问 Hub、PPT 库地图、进展卡）三个外壳都能用。'
    + '没有可用的 CodeAgent（没装或没有模型权限）时，没选过的功能默认沿用启动中心给 Claude Code 选好的线路，没选过再用部门 key；选过的照旧。部门 key 的模型可以手填，先试跑一句测通再用。';
  const GATEWAY_LINE = 'Claude Code、Codex、DSH 只当外壳，模型来自部门 API key、公司模型或自有 API';
  // 公司版外壳没有可用模型（没存部门 key、也没有 CodeAgent 账号）：底部一行说清缺什么，旁边一键去配置（开箱即用），不每行重复。
  function setupNeed(features) {
    for (const f of features) for (const o of f.options || []) if (['gateway', 'source', 'own'].includes(o.setup) && !o.available) return o;
    return null;
  }
  function footer(features, host) {
    const need = setupNeed(features);
    // 两种用户各给一个一键入口：有部门 key 的去「API 网关」，有自己接口的去「自有接口」。
    const setup = need ? `<span class="fa-gw" data-fa-setup><span title="${esc(need.reason)}">Claude Code / Codex / DSH 只当外壳，${esc(need.reason || '需要先配置部门 API key 或自有 API')}</span>`
      + `${need.setup === 'own' ? '' : '<button type="button" class="fa-reset" data-fa-open-gateway>去配置部门 API key</button>'}<button type="button" class="fa-reset" data-fa-open-own>去配置自有 API</button><i title="${esc(GATEWAY_INFO)}" aria-label="${esc(GATEWAY_INFO)}">ⓘ</i></span>` : '';
    const note = setup || (features.some(f => f.kinds.includes('api-gateway'))
      ? `<span class="fa-gw"><span title="${esc(GATEWAY_LINE)}">${esc(GATEWAY_LINE)}</span><i title="${esc(GATEWAY_INFO)}" aria-label="${esc(GATEWAY_INFO)}">ⓘ</i></span>` : '');
    // 设置页和 ⚙ Agent 弹窗都显示回执（一键预设、手填模型检测结果），随后到达的重绘不冲掉。
    const status = ['fa-settings-page', 'fa-popup-body'].includes(host?.id) ? presetNote : '';
    return `<div class="fa-foot">${note}<span role="status" data-fa-message${status ? ` title="${esc(status)}"` : ''}>${esc(status)}</span></div>`;
  }
  function gatewayExtras(f, backend, count) {
    if (!f.kinds.includes('api-gateway')) return '';
    // 底部已有网关说明：行内只留「只有助理一项、本机没有 CodeAgent」时的引导，不重复「正在用」。
    const noCodeagent = state?.backends.find(b => b.kind === 'codeagent')?.available === false;
    const line = count === 1 && f.id === 'assistant' && noCodeagent && !f.selected ? '没有 CodeAgent 也能用：后端选「Claude Code」，模型用部门 API key 或自有 API' : '';
    return line ? `<span class="fa-hint">${line}</span>` : '';
  }
  // 手填模型框：部门 API key（网关）和单次任务的 CodeAgent（问问 Hub / PPT 库地图 / 进展卡摘要，R53）都有；默认收起，下拉选「手填模型名…」才展开。
  function customBox(backend) {
    return backend?.allowCustom ? `<div class="fa-custom" data-fa-custom hidden><input data-fa-custom-input maxlength="128" placeholder="模型名，例如 deepseek-v4.1-flash-1017" aria-label="手填模型名"><button type="button" class="fa-reset" data-fa-custom-check>检测并使用</button><span role="status" data-fa-custom-msg></span></div>` : '';
  }
  // 第三格选的是接口模型时，保存和手填检测都按接口算，不动第二格的后端。
  const uiBackend = row => (row.querySelector('[data-fa-iface]') ? 'interface' : row.querySelector('[data-fa-backend]')?.value || '');
  async function checkCustom(row) {
    const input = row.querySelector('[data-fa-custom-input]'), msg = row.querySelector('[data-fa-custom-msg]'), btn = row.querySelector('[data-fa-custom-check]');
    const model = input.value.trim();
    presetNote = '';
    if (!model) { msg.textContent = '先填模型名'; input.focus(); return; }
    btn.disabled = true; msg.textContent = '正在试跑一句检测连通…';
    try {
      const r = await ipcRenderer.invoke('feature-agents:custom-model', { feature: row.dataset.faRow, model, backend: uiBackend(row) });
      if (!r?.ok) { msg.textContent = r?.error || '没有连通'; msg.title = r?.error || ''; return; }
      // 刷新会重画各处的行：按发起检测的那个容器（设置页或 ⚙ Agent 弹窗）找回状态栏，不落到别处同名行上。
      const host = row.parentElement, hostId = host?.id;
      state = r; refresh();
      const note = (hostId ? document.getElementById(hostId) : host)?.querySelector('[data-fa-message]');
      const text = r.warning || `已连通${r.checked?.firstMs ? `（首字 ${(r.checked.firstMs / 1000).toFixed(1)} 秒）` : ''}，下次提问起用 ${model}`;
      presetNote = text;
      if (note) { note.textContent = text; note.title = text; }
    } catch (error) { msg.textContent = error.message; }
    finally { btn.disabled = false; }
  }
  // 预热：某个功能的「⚙」入口第一次露出来（用户打开了这个页面或面板）时，请主进程在后台拉起模型代理、等模型目录，
  // 首问就不用多等 8–18 秒；同一行 5 分钟内只预热一次。入口一直藏着（页面没打开）时不预热，Hub 启动时也不预热。
  const warmedAt = new Map();
  const warm = id => {
    const feature = String(id || '').split(',')[0];
    if (!feature || Date.now() - (warmedAt.get(feature) || 0) < 5 * 60 * 1000) return;
    warmedAt.set(feature, Date.now());
    void ipcRenderer.invoke('feature-runtime:warm', { feature }).catch(() => {});
  };
  const visibility = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver(list => { for (const e of list) if (e.isIntersecting) warm(e.target.dataset.featureAgent); }) : null;
  const watchVisible = b => { try { visibility?.observe(b); } catch { /* 老环境没有 IntersectionObserver：不预热 */ } };
  // 合并短时间内的多次重取（多个入口同时挂上）；至少隔 5 秒。
  let reloadTimer = null, reloadedAt = 0;
  function reloadSoon() {
    if (reloadTimer || Date.now() - reloadedAt < 5000) return;
    reloadTimer = setTimeout(() => { reloadTimer = null; reloadedAt = Date.now(); void load().then(refresh).catch(() => {}); }, 300);
  }
  async function load() {
    const result = await ipcRenderer.invoke('feature-agents:get');
    if (!result?.ok) throw new Error(result?.error || '模型清单读取失败');
    state = result; return result;
  }
  function refresh() {
    const host = document.getElementById('cfg-feature-agents');
    if (host && state) rows(host);
    if (popup && state) rows(popup.querySelector('[data-fa-body]'), popup._ids);
    document.querySelectorAll('[data-feature-agents]').forEach(host => rows(host, host.dataset.featureAgents.split(',')));
    mount();
  }
  // 选了外壳、但「方式」仍先走接口：说清先走谁、怎样才直接用它，免得以为没换成。
  function savedText(f, ui) {
    const picked = f?.iface?.active && ui?.backend && ui.backend !== 'interface' && f.options?.find(o => o.value === ui.backend);
    return picked ? `已保存：先走接口，不通时改用 ${picked.label}；想直接用它，把「方式」改成别的` : '已保存，下次任务生效';
  }
  // ui = { backend, model }：下拉里的原值，由主进程换成要存的选择（公司版外壳 + 来源）；null = 恢复默认。
  async function save(row, ui) {
    presetNote = '';
    const host = row.parentElement, message = host.querySelector('[data-fa-message]');
    row.querySelectorAll('select,button').forEach(el => { el.disabled = true; });
    try {
      const result = await ipcRenderer.invoke('feature-agents:set', { feature: row.dataset.faRow, ui: ui || { backend: '', model: '' } });
      if (!result?.ok) throw new Error(result?.error || '保存失败');
      state = result; refresh();
      (document.getElementById(host.id) || host).querySelector('[data-fa-message]').textContent = presetNote = savedText(state.features.find(f => f.id === row.dataset.faRow), ui); // 记下来：随后的重画不冲掉回执
    } catch (error) {
      message.textContent = error.message; message.title = error.message;
      row.querySelectorAll('select,button').forEach(el => { el.disabled = false; });
    }
  }
  document.addEventListener('change', event => {
    const row = event.target.closest('[data-fa-row]'); if (!row) return;
    if (event.target.matches('[data-fa-mode]')) {
      void saveMode(row, event.target.value);
    } else if (event.target.matches('[data-fa-backend]')) {
      void save(row, { backend: event.target.value, model: '' });
    } else if (event.target.matches('[data-fa-model]') && event.target.value === '__custom__') {
      const box = row.querySelector('[data-fa-custom]');
      if (box) { box.hidden = false; box.querySelector('input')?.focus(); }
    } else if (event.target.matches('[data-fa-model]')) {
      void save(row, { backend: uiBackend(row), model: event.target.value });
    }
  });
  let openedOnTick = false, openedAnchor = null;
  function close() { popup?.remove(); popup = null; openedAnchor = null; openedOnTick = false; }
  async function open(ids, anchor) {
    close();
    // 防止页面点击监听里程序化调用 open() 后，同一点击冒泡到 document 被误判为外部点击立即关掉（Codex P1-2）。
    openedAnchor = anchor || null;
    openedOnTick = true;
    queueMicrotask(() => { openedOnTick = false; });
    // 新开的弹窗不带上一次（设置页或别的弹窗）留下的回执。
    presetNote = '';
    popup = document.createElement('section'); popup.className = 'fa-popup'; popup.setAttribute('role', 'dialog'); popup.setAttribute('aria-label', '功能使用的 Agent');
    popup.innerHTML = '<header><strong>功能使用的 Agent</strong><button type="button" data-fa-close aria-label="关闭">✕</button></header><div id="fa-popup-body" data-fa-body role="group"></div>';
    popup._ids = ids; document.body.append(popup);
    showLoading(popup.querySelector('[data-fa-body]'));
    const box = anchor?.getBoundingClientRect();
    popup.style.top = `${Math.min(box?.bottom || 100, window.innerHeight - 310)}px`;
    popup.style.left = `${Math.max(16, Math.min(box?.left || 300, window.innerWidth - 752))}px`;
    popup.querySelector('[data-fa-close]').focus();
    try { await load(); refresh(); } catch (error) { if (popup) popup.querySelector('[data-fa-body]').textContent = error.message; }
  }
  function openApiKeepPopup(mode) {
    const res = window.__companyApiOpen?.('claude', undefined, { mode });
    const bind = () => {
      const dlg = document.getElementById('company-api-dialog');
      if (!dlg || dlg.dataset?.faCloseBound === '1') return !!dlg;
      if (dlg.dataset) dlg.dataset.faCloseBound = '1';
      dlg.addEventListener('close', () => {
        if (popup) { reloadedAt = 0; void load().then(refresh).catch(() => {}); }
      }, { once: true });
      return true;
    };
    if (!bind()) Promise.resolve(res).then(() => { bind(); }).catch(() => {});
  }
  document.addEventListener('click', event => {
    const tab = event.target.closest('[data-fa-group]');
    if (tab) { group = tab.dataset.faGroup; presetNote = ''; refresh(); return; }
    const preset = event.target.closest('[data-fa-preset]');
    if (preset) { if (!preset.disabled) void applyPreset(preset); return; }
    const entry = event.target.closest('[data-feature-agent]');
    if (entry) { void open(entry.dataset.featureAgent.split(','), entry); return; }
    if (event.target.closest('[data-fa-close]')) { close(); return; }
    // 配置部门 API / 自有 API 时保留「功能使用的 Agent」弹窗在底层，配置窗关闭后自动刷新选项（P2 小修 S9 / Codex P1-8）。
    if (event.target.closest('[data-fa-open-gateway]')) { openApiKeepPopup('gateway'); return; }
    if (event.target.closest('[data-fa-open-own]')) { openApiKeepPopup('own'); return; }
    const check = event.target.closest('[data-fa-custom-check]');
    if (check) { void checkCustom(check.closest('[data-fa-row]')); return; }
    const reset = event.target.closest('[data-fa-reset]');
    if (reset) { void save(reset.closest('[data-fa-row]'), null); return; }
    if (!popup) return;
    if (openedOnTick || (openedAnchor && (event.target === openedAnchor || openedAnchor.contains?.(event.target)))) return;
    // 子弹窗（如 #company-api-dialog）点关闭按钮会同步 dialog.close() 后再冒泡到 document：用 composedPath 识别源弹窗，不误关底层浮层（Codex P1-8）。
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
    const fromDialog = path.some(n => n && n.tagName === 'DIALOG') || !!event.target?.closest?.('dialog');
    if (fromDialog || document.querySelector('dialog[open]')) return;
    if (!popup.contains(event.target)) close();
  });
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && popup && !document.querySelector('dialog[open]')) { event.stopPropagation(); close(); } }, true);
  // 设置页或齿轮小窗开着时加了、停用了来源或改了勾选：清单当场跟上，不用关掉重开。
  ipcRenderer.on('company-api:changed', () => { if (popup || (modal && !modal.classList.contains('hidden'))) { reloadedAt = 0; void load().then(refresh).catch(() => {}); } });
  // 功能页面按需加载、重绘后重挂入口；只监听结构变化，不轮询。
  const entries = [['#help-ask-panel .ha-tools', 'help'], ['.company-ppt-page .pptw-head-right', 'ppt,pptMap,pptMake,pptImgtext'],
    ['#company-assistant-page .ca-head-right', 'assistant'], ['.avx-head .avx-right', 'avatar'], ['.cf-head', 'forum'], ['.pg-head', 'progress'], ['.meeting-topbar .meeting-actions', 'meeting'], ['.mr-input-row > .prompt-polish-tools', 'text']];
  // 入口按钮的文字和悬停提示（同一处算，一起更新）。入口写实际路线（5.6.241 用户反馈：写存下的兜底外壳会误导）。
  // 页面自己报的路线（data-route-label：问问 Hub 面板含一问一答实际用的引擎、会议页写这场会议的理解引擎）优先，
  function entryText(head, id) {
    const f = state?.features.find(f => f.id === id.split(',')[0]);
    const shown = !f?.choice ? '' : (f.choice.kind === 'api-gateway' || f.choice.source === 'gateway') ? '部门 API key'
      : (f.options || []).find(o => o.value === f.current?.backend)?.label || state.backends.find(b => b.kind === f.choice.kind)?.label || f.choice.kind;
    const route = head.dataset.routeLabel ? { label: head.dataset.routeLabel, title: head.dataset.routeTitle || head.dataset.routeLabel, panel: true } : f?.route || null;
    const label = route ? `⚙ ${route.label}` : f?.choice ? `⚙ ${shown}` : '⚙ Agent';
    // 窄处（如会议准备页右上角）按钮文字可能被省略，悬停时看全名。
    const tip = route ? `${route.title || route.label}${f?.choice ? ` · 所选：${shown}` : ''} · 点开选择 Agent 与模型`
      : `${label.replace(/^⚙\s*/, '')} · 选择这个功能使用的 Agent 与模型`;
    return { route, label, tip };
  }
  // 页面改了自己报的路线（如会议切换引擎）时调用：按钮文字和悬停提示一起刷新，不等入口重挂。
  function applyRoute(head, id) {
    const b = head?.querySelector?.(`[data-feature-agent="${id}"]`);
    if (!b) return null;
    const { label, tip } = entryText(head, id);
    if (b.textContent !== label) b.textContent = label;
    if (b.title !== tip) b.title = tip;
    return { label, tip };
  }
  function mount() {
    const view = document.getElementById('config-main-view');
    if (view && !document.getElementById('cfg-feature-agents')) {
      const host = document.createElement('div'); host.id = 'cfg-feature-agents'; host.setAttribute('aria-label', '功能使用的 Agent'); view.append(host);
      showLoading(host);
    }
    for (const [selector, id] of entries) for (const head of document.querySelectorAll(selector)) {
      let b = head.querySelector(`[data-feature-agent="${id}"]`);
      if (!b) {
        b = document.createElement('button'); b.type = 'button'; b.className = 'fa-entry'; b.dataset.featureAgent = id;
        b.title = '选择这个功能使用的 Agent 与模型'; head.append(b);
        reloadSoon(); // 页面刚打开：路线可能已变（降级到期、模型目录到了），取一次新的
        watchVisible(b);
      }
      const { route, label, tip } = entryText(head, id);
      if (b.textContent !== label) b.textContent = label;
      if (b.title !== tip) b.title = tip;
      // 已降级：入口旁「改回」（问问 Hub 面板自己有，不重复）。
      let back = head.querySelector(`[data-fa-revert="${id}"]`);
      if (route && !route.panel && route.revert) {
        if (!back) {
          back = document.createElement('button'); back.type = 'button'; back.className = 'fa-revert'; back.dataset.faRevert = id; back.textContent = '改回'; back.title = '下次先用接口';
          back.onclick = async event => {
            event.stopPropagation();
            back.disabled = true; back.textContent = '改回中…';
            // 点击时读最新的路线（按钮创建后降级的功能集合可能变了）
            const latest = state?.features.find(x => x.id === id.split(',')[0])?.route;
            const list = latest?.features?.length ? latest.features : [id.split(',')[0]];
            const results = await Promise.all(list.map(feature => ipcRenderer.invoke('feature-runtime:revert', { feature }).catch(error => ({ ok: false, error: error.message }))));
            const bad = results.find(r => !r?.ok);
            if (bad) { back.disabled = false; back.textContent = '重试改回'; back.title = bad?.error || '改回失败'; return; }
            await load().catch(() => {}); refresh();
          };
        }
        if (back.previousElementSibling !== b) b.after(back);
      } else back?.remove();
      for (const f of state?.features.filter(f => id.split(',').includes(f.id)) || []) {
        const header = head.closest('header') || head;
        let hint = header.parentElement.querySelector(`[data-fa-unavailable="${f.id}"]`);
        if (!f.warning) { hint?.remove(); continue; }
        if (!hint) {
          hint = document.createElement('div'); hint.dataset.faUnavailable = f.id; hint.className = 'fa-inline-warning'; hint.setAttribute('role', 'status');
          const text = document.createElement('span'); text.textContent = f.legacy ? '之前选的模型公司里用不了，本次沿用默认，请重选' : '所选后端或模型不可用，本次沿用默认'; text.title = f.warning; hint.append(text);
          const reset = document.createElement('button'); reset.type = 'button'; reset.className = 'fa-reset'; reset.textContent = '恢复默认';
          reset.onclick = async () => {
            const r = await ipcRenderer.invoke('feature-agents:set', { feature: f.id, choice: null });
            if (r?.ok) { state = r; refresh(); } else text.textContent = r?.error || '保存失败';
          };
          hint.append(reset); header.after(hint);
        }
      }
    }
    for (const host of document.querySelectorAll('[data-feature-agents]')) if (state && !host.querySelector('[data-fa-row]')) rows(host, host.dataset.featureAgents.split(','));
  }
  let scheduled = false;
  // 只在变化可能碰到入口时才重挂：新加的节点本身或里面有入口所在的标题栏，或变化就发生在标题栏里
  // （它的子节点被整体重画、按钮被冲掉）。群聊、终端流式输出每秒几十次改动与入口无关，
  // 以前每次都在整页上跑 8 个选择器（群聊打字时约占渲染进程 4% CPU）。window.__hubGcLite=false 恢复每次都挂。
  const watched = [...entries.map(([selector]) => selector), '#config-main-view', '[data-feature-agents]'].join(',');
  const touches = node => node.nodeType === 1 && (node.matches(watched) || !!node.querySelector(watched));
  const relevant = records => window.__hubGcLite === false || records.some(record => (record.target.nodeType === 1 && record.target.matches(watched))
    || [...record.addedNodes].some(touches));
  new MutationObserver(records => { if (!scheduled && relevant(records)) { scheduled = true; queueMicrotask(() => { scheduled = false; mount(); }); } }).observe(document.body, { childList: true, subtree: true });
  // index.html 里这个脚本排在设置弹窗前面，执行时弹窗还没解析出来：等页面解析完再找，否则「打开设置就重读清单」一直没装上。
  let modal = null;
  // 只在弹窗由隐藏变为打开的那一下清回执；打开期间其他 class 抖动不清。
  let modalWasHidden = true;
  let cfgTabObserved = false;
  let loadFailed = false;
  const watchCfgTab = () => {
    if (cfgTabObserved) return;
    const tabs = ['cfg-tab-agents','cfg-tab-ppt'].map(id => document.getElementById(id)).filter(Boolean);
    if (!tabs.length) return;
    cfgTabObserved = true;
    const observer = new MutationObserver(() => {
      if (tabs.some(tab => tab.getAttribute('aria-selected') === 'true')) queueMicrotask(ensureLoadingTicker);
    });
    for (const tab of tabs) observer.observe(tab, { attributes: true, attributeFilter: ['aria-selected'] });
  };
  const watchModal = () => {
    modal = document.getElementById('config-modal');
    if (!modal) return;
    modalWasHidden = modal.classList.contains('hidden');
    new MutationObserver(() => {
      const hidden = modal.classList.contains('hidden');
      const opened = modalWasHidden && !hidden;
      modalWasHidden = hidden;
      if (opened) {
        presetNote = '';
        watchCfgTab();
        const host = document.getElementById('cfg-feature-agents');
        if (host && (!state || loadFailed) && !host.querySelector('[data-fa-elapsed]')) showLoading(host);
        ensureLoadingTicker(); // 读取中关掉又打开：计时接着走
      }
      if (!hidden) void load().then(() => { loadFailed = false; refresh(); }).catch(error => {
        loadFailed = true;
        const host = document.getElementById('cfg-feature-agents');
        if (host) host.textContent = error.message;
      });
    }).observe(modal, { attributes: true, attributeFilter: ['class'] });
    modal.addEventListener('click', event => {
      if (event.target?.closest?.('#cfg-tab-agents,#cfg-tab-ppt')) queueMicrotask(ensureLoadingTicker);
    });
    watchCfgTab();
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watchModal, { once: true }); else watchModal();
  // 一键预设自己触发的变更保留回执；别处（单项修改、其他窗口）改了选型就清掉，免得旧回执误导。
  ipcRenderer.on('feature-agents:changed', (_event, detail = {}) => { if (!detail?.preset && !detail?.checked) presetNote = ''; void load().then(refresh).catch(() => {}); });
  // 接口方式自动降级提示：右下角一行「已改用 X，原因 Y」+「改回」，12 秒后自动收起；同一功能只留最新一条。
  const fallbackStyle = document.createElement('style');
  fallbackStyle.textContent = `.fr-notices{position:fixed;right:16px;bottom:44px;z-index:10030;display:flex;flex-direction:column;gap:6px;max-width:min(560px,calc(100vw - 32px));}
    .fr-notice{display:flex;align-items:center;gap:8px;padding:8px 10px;border:1px solid var(--border-subtle,#dfe3ea);border-radius:8px;background:var(--bg-primary,#fff);color:var(--text-primary,#242a33);box-shadow:0 4px 16px rgba(var(--rgb-overlay), .16);font:12px 'Microsoft YaHei',sans-serif;}
    .fr-notice span{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
    .fr-notice button{flex:none;border:0;background:transparent;color:var(--brand,#3478f6);cursor:pointer;font:12px 'Microsoft YaHei',sans-serif;padding:2px 4px;}`;
  document.head.append(fallbackStyle);
  // 降级提示避开右侧号池额度栏与会话输入栏（2026-12-06 Wave 3b）：原先固定离窗口右边 16px，会盖住额度栏底部的「打开账号页」；
  // 左移后若当前开着会话输入栏，再抬到输入栏上方 10px，避免盖住右下角发送按钮。只动位置，不碰提示内容。
  const placeFallbackBox = () => {
    const box = document.querySelector('.fr-notices');
    if (!box || !box.childElementCount) return;
    const panel = document.getElementById('account-quota-panel');
    // 助理页右侧「今天」栏展开时（2026-12-10 D5）：提示条同样让到栏左边，不盖住栏底的 4 个 Tab。
    const today = document.querySelector('#company-assistant-page:not([hidden]) .ca-split:not(.fold) .ca-today');
    const rectOf = el => (el && !el.hidden && el.getClientRects?.().length ? el.getBoundingClientRect() : null);
    const rect = [rectOf(panel), rectOf(today)].filter(r => r && r.width > 0 && r.left < window.innerWidth).sort((a, b) => a.left - b.left)[0] || null;
    const right = rect ? Math.round(window.innerWidth - rect.left + 12) : 16;
    box.style.right = `${right}px`;
    box.style.maxWidth = `min(560px, calc(100vw - ${right + 16}px))`;
    const visibleBars = [...document.querySelectorAll('.floating-input-bar.visible')]
      .filter(el => !el.hidden && el.getClientRects?.().length && el.getBoundingClientRect().height > 0);
    syncFallbackResizeTargets(panel, visibleBars);
    const boxRight = window.innerWidth - right;
    const boxLeft = boxRight - Math.min(560, box.offsetWidth || 360);
    let highestTop = Infinity;
    for (const bar of visibleBars) {
      const bRect = bar.getBoundingClientRect();
      if (bRect.right > boxLeft && bRect.left < boxRight && bRect.top < highestTop) highestTop = bRect.top;
    }
    const bottom = Number.isFinite(highestTop) ? Math.max(44, Math.min(window.innerHeight - 80, Math.round(window.innerHeight - highestTop + 10))) : 44;
    box.style.bottom = `${bottom}px`;
  };
  let fallbackResizeWatched = false;
  let fallbackRO = null;
  let fallbackMO = null;
  let fallbackPlaceQueued = false;
  let watchedQuotaPanel = null;
  const watchedComposerBars = new Set();
  const scheduleFallbackPlace = () => {
    if (fallbackPlaceQueued) return;
    fallbackPlaceQueued = true;
    queueMicrotask(() => { fallbackPlaceQueued = false; placeFallbackBox(); });
  };
  const syncFallbackResizeTargets = (panel, bars) => {
    if (!fallbackRO) return;
    if (watchedQuotaPanel !== panel) {
      if (watchedQuotaPanel) fallbackRO.unobserve(watchedQuotaPanel);
      watchedQuotaPanel = panel || null;
      if (watchedQuotaPanel) fallbackRO.observe(watchedQuotaPanel);
    }
    const next = new Set(bars || []);
    for (const old of [...watchedComposerBars]) {
      if (!next.has(old)) { fallbackRO.unobserve(old); watchedComposerBars.delete(old); }
    }
    for (const bar of next) {
      if (!watchedComposerBars.has(bar)) { fallbackRO.observe(bar); watchedComposerBars.add(bar); }
    }
  };
  const stopFallbackWatch = () => {
    if (fallbackResizeWatched) { window.removeEventListener('resize', placeFallbackBox); fallbackResizeWatched = false; }
    if (fallbackRO) { fallbackRO.disconnect(); fallbackRO = null; }
    if (fallbackMO) { fallbackMO.disconnect(); fallbackMO = null; }
    watchedQuotaPanel = null; watchedComposerBars.clear();
  };
  const removeFallbackRow = row => {
    if (!row || !row.isConnected) return;
    const box = row.parentElement;
    row.remove();
    const cur = document.querySelector('.fr-notices');
    if ((!box || !box.childElementCount) && (!cur || !cur.childElementCount)) stopFallbackWatch();
  };
  const watchFallbackSpace = () => {
    if (!fallbackResizeWatched) {
      fallbackResizeWatched = true;
      window.addEventListener('resize', placeFallbackBox);
    }
    if (!fallbackRO && typeof window.ResizeObserver === 'function') {
      fallbackRO = new window.ResizeObserver(placeFallbackBox);
    }
    if (!fallbackMO && typeof window.MutationObserver === 'function' && document.body) {
      fallbackMO = new window.MutationObserver(records => {
        for (const r of records) {
          const t = r.target;
          if (r.type === 'attributes' && t?.nodeType === 1 && (t.id === 'account-quota-panel' || t.classList?.contains('floating-input-bar'))) {
            scheduleFallbackPlace(); return;
          }
          if (r.type === 'childList' && ([...r.addedNodes, ...r.removedNodes].some(n => n?.nodeType === 1 && (n.id === 'account-quota-panel' || n.classList?.contains('floating-input-bar') || n.querySelector?.('#account-quota-panel, .floating-input-bar'))))) {
            scheduleFallbackPlace(); return;
          }
        }
      });
      fallbackMO.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'hidden'] });
    }
  };
  ipcRenderer.on('feature-runtime:notice', (_event, note = {}) => {
    if (!note?.text) return;
    reloadedAt = 0; reloadSoon(); // 刚降级：入口改写「已改用 X」+「改回」
    let box = document.querySelector('.fr-notices');
    if (!box) { box = document.createElement('div'); box.className = 'fr-notices'; box.setAttribute('role', 'status'); document.body.append(box); }
    const feature = String(note.feature || '');
    box.querySelector(`[data-fr-feature="${CSS.escape(feature)}"]`)?.remove();
    const row = document.createElement('div'); row.className = 'fr-notice'; row.dataset.frFeature = feature;
    const text = document.createElement('span'); text.textContent = note.text; text.title = note.text; row.append(text);
    if (note.revert !== false && !note.manual) {
      const back = document.createElement('button'); back.type = 'button'; back.textContent = '改回'; back.title = '下次重新先用接口方式';
      back.onclick = async () => {
        back.disabled = true; back.textContent = '改回中…';
        const r = await ipcRenderer.invoke('feature-runtime:revert', { feature }).catch(error => ({ ok: false, error: error.message }));
        text.textContent = r?.ok ? '已改回，下次先用接口方式' : (r?.error || '改回失败'); back.remove();
        if (r?.ok) { reloadedAt = 0; reloadSoon(); } // 入口按钮跟着改回
        setTimeout(() => removeFallbackRow(row), 3000);
      };
      row.append(back);
    }
    const close = document.createElement('button'); close.type = 'button'; close.textContent = '✕'; close.setAttribute('aria-label', '关闭'); close.onclick = () => removeFallbackRow(row); row.append(close);
    box.append(row);
    watchFallbackSpace(); placeFallbackBox();
    setTimeout(() => { if (!row.matches(':hover')) removeFallbackRow(row); }, 12000);
  });
  window.__featureAgents = { open, refresh: () => load().then(refresh), applyRoute, entryText };
  mount();
  void load().then(refresh).catch(() => {});
})();
