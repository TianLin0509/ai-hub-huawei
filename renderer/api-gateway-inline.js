'use strict';
// 启动中心里就地配 API 网关（2026-11-19 同事反馈「找不到配置入口」）：模型卡里点「用部门 API key」，
// 卡片下面直接展开——先列出在别的工具里检测到的 key（一键用），没有就粘贴；地址已预填。
// 保存成功后三种会话一起切到网关，启动中心马上出现网关模型卡并选中默认模型，直接点「创建」即可。
const KINDS = ['claude', 'codex', 'deepseek-acp'];
const claimUi = require('./api-gateway-claim');

function createGatewayInline({ document, ipcRenderer, escapeHtml, onSaved = () => {} }) {
  let host = null, state = null;
  const reset = () => ({ open: false, busy: false, error: '', found: null, editAddr: false, draft: { baseURL: null, apiKey: '' }, gateway: null, claiming: false, progress: null, claimError: null, notice: '' });
  state = reset();
  // 保存或领取进行中：所有会写配置的按钮一起禁用（看得见的禁用，不静默吞点击）。
  const locked = () => state.busy || state.claiming;

  function render() {
    if (!host) return;
    if (!state.open) { host.hidden = true; host.innerHTML = ''; return; }
    host.hidden = false;
    const g = state.gateway || {};
    const found = (state.found || []).slice(0, 1);
    if (state.notice) {
      host.innerHTML = `<div class="gw-inline-found"><div class="gw-inline-hit"><span role="status">${escapeHtml(state.notice)}</span><button type="button" data-gwi="dismiss">收起</button></div></div>`;
      host.querySelectorAll('[data-gwi]').forEach(b => { b.onclick = () => void act(b.dataset.gwi, b.dataset.id); });
      return;
    }
    host.innerHTML = '<div class="gw-inline-head"><b>用部门 API key</b><span>没有 CodeAgent 账号也能用 Claude Code、Codex、DSH，key 只存在本机并用 Windows 账户加密。</span></div>'
      + (found.length ? '<div class="gw-inline-found">' + found.map(f =>
        `<div class="gw-inline-hit"><span>发现本机配置，授权后可预览</span>`
        + `<button type="button" class="primary" data-gwi="adopt" data-id="${escapeHtml(f.id)}"${locked() ? ' disabled' : ''}>打开连接管理</button></div>`).join('') + '</div>' : '')
      + claimHtml()
      + '<div class="gw-inline-form">'
      + `<label><span class="gw-inline-lab">网关地址${state.editAddr ? '' : ' <button type="button" class="gw-inline-link" data-gwi="addr">改地址</button>'}</span>`
      + `<input name="gwBaseURL" value="${escapeHtml(state.draft.baseURL ?? g.baseURL ?? '')}" ${state.editAddr ? '' : 'readonly'} spellcheck="false" autocomplete="off"></label>`
      + `<label><span class="gw-inline-lab">${found.length ? '或粘贴别的 key' : 'API key'}</span><input name="gwApiKey" type="password" value="${escapeHtml(state.draft.apiKey)}" placeholder="粘贴 sk- 开头的 key" spellcheck="false" autocomplete="off"></label>`
      + `<button type="button" class="primary" data-gwi="save"${locked() ? ' disabled' : ''}>${state.failed ? '重试' : '保存并继续'}</button></div>`
      + '<small>验证会发送一条测试消息，可能消耗少量额度。</small>'
      + `<p class="gw-inline-msg" role="status" aria-live="polite" data-state="${state.error ? 'error' : state.busy ? 'busy' : ''}">${escapeHtml(state.error || (state.busy ? '正在等待模型回复，最多 60 秒…' : ''))}</p>`;
    host.querySelectorAll('[data-gwi]').forEach(b => { b.onclick = () => void act(b.dataset.gwi, b.dataset.id); });
    for (const input of host.querySelectorAll('input')) input.oninput = () => { state.draft[input.name === 'gwBaseURL' ? 'baseURL' : 'apiKey'] = input.value; };
    const key = host.querySelector('input[name="gwApiKey"]');
    if (key) key.onkeydown = event => { if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); void act('save'); } };
  }

  // 一键领取免费 key（2026-12-08）：还没配 key 时排在最前面，点一下用 W3 登录态自动领网关 free 分组的 key。
  function claimHtml() {
    if (!claimUi.claimAvailable() || state.gateway?.keySet) return '';
    if (state.claiming) return `<div class="gw-inline-found"><p class="gw-inline-msg" role="status" aria-live="polite" data-state="busy" data-gwi-claim-line>${escapeHtml(claimUi.busyLine(state.progress))}</p></div>`;
    return '<div class="gw-inline-found"><div class="gw-inline-hit"><span>没有 key？用 W3 账号一键领取网关的免费模型，不用填任何东西</span>'
      + `<button type="button" class="primary" data-gwi="claim"${locked() ? ' disabled' : ''}>${state.claimError ? '重试领取' : '一键领取免费 key'}</button>`
      + (state.claimError ? '<button type="button" data-gwi="site">打开网站</button>' : '') + '</div>'
      + (state.claimError ? `<p class="gw-inline-msg" role="alert" data-state="error">${escapeHtml(state.claimError)}</p>` : '') + '</div>';
  }
  async function claim() {
    if (locked()) return;
    state.claiming = true; state.progress = null; state.claimError = null; state.error = ''; render();
    const result = await claimUi.runClaim({ ipcRenderer, useFor: state.gateway?.keySet ? [] : KINDS, onTick: p => {
      state.progress = p;
      const line = host?.querySelector('[data-gwi-claim-line]');
      if (line) line.textContent = claimUi.busyLine(p);
    } });
    state.claiming = false;
    if (result?.gateway) state.gateway = result.gateway;
    if (result?.ok) {
      // 不立刻收起：就地留一行结果（存到了哪、签到情况），用户点「收起」或开始创建时再收。
      state.notice = '已领到免费 key。' + claimUi.successNote(result);
      render();
      onSaved(result.gateway, { claimed: true, ...claimUi.savedView(result), note: claimUi.successNote(result) });
      return;
    }
    state.claimError = result?.error || '没领到 key，请重试。';
    render();
  }

  async function act(what, id) {
    if (what === 'addr') { state.editAddr = true; return render(); }
    if (what === 'dismiss') { state.open = false; state.notice = ''; return render(); }
    if (what === 'claim') return claim();
    if (what === 'site') return claimUi.openSite();
    if (locked()) return;
    const useFor = state.gateway?.keySet ? [] : KINDS;
    let request;
    if (what === 'adopt') {
      if (window.LaunchF1?.hasConn?.()) return window.LaunchF1.openConn();
      state.error = '请在 Token 页添加接口。'; return render();
    }
    {
      const apiKey = state.draft.apiKey.trim();
      if (!apiKey) { state.error = '请先粘贴 API key。'; state.failed = false; return render(); }
      request = ipcRenderer.invoke('api-gateway:save', { baseURL: state.draft.baseURL ?? state.gateway?.baseURL, apiKey, useFor });
    }
    state.busy = true; state.error = ''; state.failed = false; render();
    try {
      const result = await request;
      if (result?.gateway) state.gateway = result.gateway;
      if (!result?.ok) { state.error = result?.error || '保存没成功，请重试。'; state.failed = what === 'save'; return; }
      state.open = false; state.draft = { baseURL: null, apiKey: '' };
      onSaved(result.gateway);
    } catch (error) { state.error = '保存没成功：' + error.message; state.failed = what === 'save'; }
    finally { state.busy = false; render(); }
  }

  return {
    get isOpen() { return state.open; },
    attach(element) { host = element; render(); },
    async open() {
      state.open = true; state.error = ''; state.failed = false; state.notice = ''; render();
      const [gw, det] = await Promise.all([ipcRenderer.invoke('api-gateway:get').catch(() => null), ipcRenderer.invoke('api-gateway:detect').catch(() => null)]);
      state.gateway = gw?.gateway || state.gateway; state.found = det?.found || [];
      render();
      host?.querySelector(state.found.length ? '[data-gwi="adopt"]' : 'input[name="gwApiKey"]')?.focus();
    },
    // 关面板时领取还在后台跑：保留「领取中」，重开看到的是同一趟的进度，不能再点出第二趟。
    close() { state = { ...reset(), gateway: state.gateway, ...(state.claiming ? { claiming: true, progress: state.progress } : {}) }; render(); },
  };
}

module.exports = { createGatewayInline };
