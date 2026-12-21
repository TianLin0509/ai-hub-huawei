'use strict';
// 首页「连接你的 AI」里的「用 API key 开始」（2026-11-19 定方案 A）：部门 API key 用户不装 CodeAgent 也能开会话。
// 本机没有 CodeAgent、也还没配网关时醒目显示并标推荐；已有 CodeAgent 的用户只看到一行小字入口，默认行为不变。
// 就地完成：网关地址已预填，粘 key →「保存并继续」当场验证（试一条对话）→ 选默认模型。Key 只在主进程加密保存。
(() => {
  const distribution = require('../core/distribution');
  if (distribution.target !== 'company') return;
  const { ipcRenderer } = require('electron');
  const KINDS = ['claude', 'codex', 'deepseek-acp'];
  const claimUi = require('./api-gateway-claim');
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // draft：用户在表单里填了还没保存成功的地址和 key，重画（报错、验证中）时原样保留，不让他重填（E2E 实测发现）。
  let state = { gateway: null, codeagent: null, claude: null, codex: null, dsh: null, expanded: false, editAddr: false, busy: false, error: null, justSaved: false, draft: { baseURL: null, apiKey: '' }, found: [], claim: { busy: false, progress: null, error: null }, claimNote: '', claimView: null };
  // 正在保存 key 或正在领取免费 key 时，所有会写配置的按钮一起锁住（视觉上禁用，不静默吞点击）。
  const locked = () => state.busy || state.claim.busy;
  let box = null;

  function mount() {
    const section = document.getElementById('community-setup');
    if (!section) return false;
    if (!box) {
      box = document.createElement('div');
      box.id = 'api-gateway-start';
      box.className = 'api-gw';
      section.querySelector('#community-providers')?.after(box);
    }
    return true;
  }
  // 推荐（醒目卡片）：本机没有 CodeAgent，或在别的工具里检测到了 API 网关 key（多半是 API 用户）。
  const recommended = () => (state.codeagent === false || state.found.length > 0) && !state.gateway?.keySet;

  function modelsHtml() {
    const g = state.gateway;
    return '<div class="api-gw-models" role="radiogroup" aria-label="默认模型">' + (g.choices || []).map(c =>
      `<button type="button" role="radio" data-gw-model="${esc(c.id)}" aria-checked="${c.id === g.model}"><b>${esc(c.id)}</b>${c.note ? `<span>${esc(c.note)}</span>` : ''}</button>`).join('') + '</div>';
  }
  function render() {
    if (!mount()) return;
    const g = state.gateway;
    if (!g) { box.innerHTML = ''; return; }
    if (g.keySet && !state.justSaved && !state.expanded) {
      // 已配好：一行状态，不占地方。
      box.innerHTML = `<p class="api-gw-line"><span class="api-gw-dot" aria-hidden="true"></span>API 网关已连接 · ${g.models.length} 个模型 · 默认 ${esc(g.model)}`
        + ' <button type="button" class="api-gw-link" data-gw="expand">更换 key 或模型</button></p>';
      return bind();
    }
    if (!g.keySet && state.named?.length && !state.expanded && !state.justSaved) {
      box.innerHTML = `<p class="api-gw-line"><span class="api-gw-dot" aria-hidden="true"></span>已添加 API Key · ${esc(state.named.map(src => src.label || src.id).slice(0, 2).join('、'))}${state.named.length > 2 ? ` 等 ${state.named.length} 个` : ''} · 可在新建会话中选用`
        + ' <button type="button" class="api-gw-link" data-gw="expand">改用部门网关 key</button></p>';
      return bind();
    }
    if (!recommended() && !state.expanded && !state.justSaved) {
      box.innerHTML = '<p class="api-gw-line">有部门的 API key？<button type="button" class="api-gw-link" data-gw="expand">用 API key 开始</button>'
        + (claimUi.claimAvailable() ? '　没有 key？<button type="button" class="api-gw-link" data-gw="claim">用 W3 一键领免费 key</button>' : '') + '</p>';
      return bind();
    }
    if (state.justSaved) {
      const needCli = state.claude === false ? '<p class="api-gw-note">还差一步：Claude Code 显示「未安装」，点它旁边的「安装」即可（也可以先用 Codex）。</p>' : '';
      box.innerHTML = '<div class="api-gw-card"><h3>已连通，选一个默认模型</h3>'
        + (state.claimView?.target === 'source'
          ? `<p class="api-gw-ok">已领到免费 key · 另存为「${esc(state.claimView.label)}」· ${state.claimView.models.length} 个模型 · key 已用 Windows 账户加密保存</p>`
          : `<p class="api-gw-ok">API 网关已连通 · 找到 ${g.models.length} 个模型${g.unlimited ? ' · 额度不限' : ''} · key 已用 Windows 账户加密保存</p>`)
        + (state.claimNote ? `<p class="api-gw-note">${esc(state.claimNote)}</p>` : '')
        + (state.claimView?.target === 'source' ? '' : modelsHtml()) + needCli
        + '<div class="api-gw-actions"><button type="button" class="primary" data-gw="start">开始第一个会话</button><button type="button" data-gw="done">完成</button></div>'
        + '<p class="api-gw-msg" role="status" aria-live="polite"></p></div>';
      return bind();
    }
    const err = state.error;
    const tag = state.found.length ? '推荐 · 发现本机配置' : '推荐 · 本机没有 CodeAgent';
    box.innerHTML = `<div class="api-gw-card${recommended() ? ' rec' : ''}"><h3>用 API key 开始${recommended() ? ` <span class="api-gw-tag">${tag}</span>` : ''}</h3>`
      + '<p class="api-gw-note">适合部门发了 API key、没有 CodeAgent 账号的同事。Claude Code、Codex、DSH 会话都会走这个 key。也可以在「新建会话」的模型卡里点「用部门 API key」。</p>'
      + (g.keySet ? '' : state.found.slice(0, 1).map(f => `<div class="api-gw-hit"><span>发现本机配置，授权后可预览</span>`
        + `<button type="button" class="primary" data-gw="adopt" data-id="${esc(f.id)}"${locked() ? ' disabled' : ''}>查看并导入</button></div>`).join(''))
      + (g.keySet ? '' : claimHtml())
      + `<label>网关地址 ${state.editAddr ? '' : '<span class="api-gw-tag gray">已预填</span> <button type="button" class="api-gw-link" data-gw="addr">改地址</button>'}`
      + `<input name="baseURL" value="${esc(state.draft.baseURL ?? g.baseURL)}" ${state.editAddr ? '' : 'readonly'} spellcheck="false" autocomplete="off"></label>`
      + `<label>API key <span class="api-gw-note-inline">只存在本机，用 Windows 账户加密</span>`
      + `<input name="apiKey" type="password" value="${esc(state.draft.apiKey)}" placeholder="${g.keySet ? '已保存；留空保留原 key' : '粘贴 sk- 开头的 key'}" spellcheck="false" autocomplete="off"${err?.code === 'bad_key' ? ' aria-invalid="true"' : ''}></label>`
      + '<small>验证会发送一条测试消息，可能消耗少量额度。</small>'
      + (state.busy ? '<p class="api-gw-msg busy" role="status">正在验证模型，最多 60 秒…</p>' : '')
      + (err ? `<div class="api-gw-err" role="alert"><span>${esc(err.message)}</span><button type="button" data-gw="save">${err.code === 'unreachable' ? '重试' : '重新验证'}</button>${err.code === 'unreachable' && !state.editAddr ? '<button type="button" data-gw="addr">改地址</button>' : ''}</div>` : '')
      + `<div class="api-gw-actions"><button type="button" class="primary" data-gw="save"${locked() ? ' disabled' : ''}>保存并继续</button>`
      + (g.keySet || !recommended() ? '<button type="button" data-gw="collapse">收起</button>' : '') + '<span class="api-gw-note-inline">点一下就会验证，不用去设置页</span></div></div>';
    bind();
  }
  // 「一键领取免费 key」：没有 key 的同事用 W3 登录态自动领网关 free 分组的 key（main/ascend-free-key.js）。
  function claimHtml() {
    if (!claimUi.claimAvailable()) return '';
    const c = state.claim;
    // 进度行和空闲态同一结构（行内 span），高度不跳、没有段落上边距。
    if (c.busy) return `<div class="api-gw-hit"><span class="api-gw-msg busy" role="status" aria-live="polite" data-gw-claim-line>${esc(claimUi.busyLine(c.progress))}</span></div>`;
    const err = c.error ? `<div class="api-gw-err" role="alert"><span>${esc(c.error.message)}</span><button type="button" data-gw="claim">重试</button><button type="button" data-gw="site">打开网站</button></div>` : '';
    if (err) return err; // 失败时只留原因和「重试」「打开网站」，不再重复一个大按钮
    return '<div class="api-gw-hit"><span>没有 key？用 W3 账号一键领取网关的免费模型（DeepSeek、GLM、Qwen），不用填任何东西</span>'
      + `<button type="button" class="primary" data-gw="claim"${locked() ? ' disabled' : ''}>一键领取免费 key</button></div>`;
  }
  async function claim() {
    if (locked()) return;
    state.expanded = true; state.justSaved = false; state.error = null; state.claimNote = ''; state.claimView = null;
    state.claim = { busy: true, progress: null, error: null };
    render();
    const useFor = state.gateway?.keySet ? [] : KINDS;
    const result = await claimUi.runClaim({ ipcRenderer, useFor, onTick: p => {
      state.claim.progress = p;
      const line = box?.querySelector('[data-gw-claim-line]');
      if (line) line.textContent = claimUi.busyLine(p);
    } });
    if (result?.gateway) state.gateway = result.gateway;
    if (result?.ok) {
      state.claim = { busy: false, progress: null, error: null };
      state.claimNote = claimUi.successNote(result);
      state.claimView = claimUi.savedView(result);
      state.justSaved = true; state.expanded = false;
    } else state.claim = { busy: false, progress: null, error: { code: result?.code || 'failed', message: result?.error || '没领到 key，请重试。' } };
    render();
  }
  function bind() {
    box.querySelectorAll('[data-gw]').forEach(button => { button.onclick = () => void act(button.dataset.gw, button.dataset.id); });
    box.querySelectorAll('[data-gw-model]').forEach(button => { button.onclick = () => void pickModel(button.dataset.gwModel); });
    const key = box.querySelector('input[name="apiKey"]');
    if (key) key.onkeydown = event => { if (event.key === 'Enter') { event.preventDefault(); void act('save'); } };
    for (const input of box.querySelectorAll('input[name="baseURL"], input[name="apiKey"]')) input.oninput = () => { state.draft[input.name] = input.value; };
  }
  async function act(what, id) {
    if (what === 'expand') { state.expanded = true; state.justSaved = false; return render(); }
    if (what === 'collapse' || what === 'done') { state.expanded = false; state.justSaved = false; state.error = null; state.claimView = null; state.claimNote = ''; return render(); }
    if (what === 'addr') { state.editAddr = true; return render(); }
    if (what === 'claim') return claim();
    if (what === 'site') return claimUi.openSite();
    // 「开始第一个会话」直接开 Claude Code（走刚保存的部门 key）：不落回上次的 CodeAgent（R45：装了 CodeAgent 但没模型权限的同事点了就失败）。
    if (what === 'start') {
      state.justSaved = false; state.expanded = false; render();
      // 本机已装、能走部门 key 的第一个（Claude Code → Codex → DSH），都没装才落回 Claude Code（审查 P1-3）。
      const target = require('./launch-model-cards').gatewayLaunchTarget(option => (option === 'claude' ? state.claude : option === 'codex' ? state.codex : state.dsh));
      if (window.WorkspaceController?.openNewSessionModal) window.WorkspaceController.openNewSessionModal({ kind: target.kind });
      else document.getElementById('btn-new')?.click();
      return;
    }
    if (!['save', 'adopt'].includes(what) || locked()) return;
    if (what === 'adopt') {
      // 12-20：就地弹窗导入（读之前仍逐来源问），不再跳启动中心；保存后刷新本卡。
      try { require('./conn-dialog').openConnDialog({ document, ipcRenderer, focus: 'add', onSaved: () => { state.expanded = false; state.error = null; void refresh(); } }); return; }
      catch { state.error = { message: '请在 Token 页添加接口。' }; return render(); }
    }
    const baseURL = box.querySelector('input[name="baseURL"]')?.value || state.gateway.baseURL;
    const apiKey = box.querySelector('input[name="apiKey"]')?.value || '';
    if (what === 'save' && !apiKey && !state.gateway.keySet) { state.error = { code: 'no_key', message: '请先粘贴 API key。' }; return render(); }
    state.draft = { baseURL, apiKey };
    state.busy = true; state.error = null; render();
    try {
      // 第一次配：三种会话一起切到 API 网关（没有 CodeAgent 时它们本来就用不了公司模型）；之后只换 key 不动线路。
      const useFor = state.gateway.keySet ? [] : KINDS;
      const result = await ipcRenderer.invoke('api-gateway:save', { baseURL, apiKey, useFor });
      if (result?.gateway) state.gateway = result.gateway;
      if (!result?.ok) { state.error = { code: result?.code || 'error', message: result?.error || '保存没成功，请重试。' }; return; }
      state.justSaved = true; state.expanded = false; state.editAddr = false; state.draft = { baseURL: null, apiKey: '' }; state.claimView = null; state.claimNote = '';
    } catch (error) { state.error = { code: 'error', message: '保存没成功：' + error.message }; }
    finally { state.busy = false; render(); }
  }
  async function pickModel(model) {
    const msg = () => box.querySelector('.api-gw-msg');
    try {
      const result = await ipcRenderer.invoke('api-gateway:set-model', { model });
      if (result?.gateway) state.gateway = result.gateway;
      // 已切到网关的会话种类也换成这个默认模型。
      for (const kind of KINDS) {
        const p = result?.providers?.[kind];
        if (p?.backend === 'proxy' && p.upstream === 'gateway') await ipcRenderer.invoke('company-api:save', { kind, backend: 'gateway', model });
      }
      render();
      if (msg()) msg().textContent = `默认模型已改为 ${model}，新建会话生效。`;
    } catch (error) { if (msg()) msg().textContent = '没改成：' + error.message; }
  }
  async function refresh() {
    try {
      const [gw, setup, det, api] = await Promise.all([ipcRenderer.invoke('api-gateway:get'), ipcRenderer.invoke('community:setup'),
        ipcRenderer.invoke('api-gateway:detect').catch(() => null), ipcRenderer.invoke('company-api:get').catch(() => null)]);
      state.gateway = gw?.gateway || state.gateway;
      // 就地弹窗导入的配置另存为命名来源（不写默认网关）：有可用的命名来源也算已连上，不再反复推荐导入（审查 M1）。
      if (Array.isArray(gw?.sources)) state.named = gw.sources.filter(src => src && src.id !== 'default' && src.keySet && src.enabled !== false);
      state.found = det?.found || [];
      const find = id => setup?.providers?.find(p => p.id === id);
      state.codeagent = find('codeagent') ? !!find('codeagent').installed : null;
      state.claude = find('claude') ? !!find('claude').installed : null;
      state.codex = find('codex') ? !!find('codex').installed : null;
      state.dsh = typeof api?.dshCliReady === 'boolean' ? api.dshCliReady : null;
    } catch { /* 首页其余部分照常 */ }
    render();
  }
  function init() {
    let tries = 0;
    const wait = () => { if (mount()) { void refresh(); return; } if (++tries < 40) setTimeout(wait, 250); };
    wait();
    document.addEventListener('click', event => { if (event.target?.id === 'community-refresh') setTimeout(() => void refresh(), 300); });
    ipcRenderer.on('company-api:changed', () => { if (!locked()) void refresh(); });
    window.__apiGatewayStart = () => { state.expanded = true; render(); box?.scrollIntoView({ block: 'center' }); box?.querySelector('input[name="apiKey"]')?.focus(); };
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true }); else init();
})();
