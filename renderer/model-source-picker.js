'use strict';

const { isFreeSource } = require('../core/token-free-source');
const { DEFAULT_BASE_URL } = require('../core/api-gateway');
const tools = { claude: ['Claude Code', 'Messages'], 'deepseek-acp': ['DSH', 'Chat Completions'], codex: ['Codex', 'Responses'] };
const sources = { personal: 'CodeAgent · 本人', dept: '部门 API', free: '免费 API', own: '自有接口' };
const messages = {
  missing: '还未登录 CodeAgent。登录后请刷新目录。',
  login: 'CodeAgent 登录已过期，请重新登录后刷新目录。',
  forbidden: '此账号未获模型访问权限。请申请开通，或选择其他来源。',
  shared: '正在使用共享号池。请在 Token 页切回本机账号，或选择其他来源。',
  empty: '本人目录没有返回模型。请刷新目录，或选择其他来源。',
  preparing: '个人账号还在准备中，请稍后刷新目录。',
  not_ready: '模型服务尚未就绪，请检查安装和登录状态。',
  storage: '目录保存失败，请检查磁盘空间和写入权限。',
  failed: '目录读取失败，请检查内网连接后重试。',
  unreachable: '对话服务连接失败，请检查网络后重试。',
  denied: '此来源无权使用该模型，请检查接口权限或选择其他来源。',
  changed: '模型或来源已变更，请刷新目录后重新验证。',
  busy: '模型繁忙，请稍后重试。',
  timeout: '等待回复超时，请检查网络后重试。',
  chat: '未收到有效的文字回复。请重试或选择其他模型。',
};
function groupOf(s) {
  if (isFreeSource(s)) return 'free';
  try { return new URL(s.baseURL).host === new URL(DEFAULT_BASE_URL).host ? 'dept' : 'own'; }
  catch { return 'own'; }
}
function sourceRows(group, kind, personal, saved) {
  if (group === 'personal') return [...new Set(personal)].map(model => ({
    label: sources.personal, pick: { source: 'company', personalOnly: true, model },
  }));
  return saved.filter(s => s.keySet && s.enabled !== false && groupOf(s) === group &&
    (!(s.anthropicOnly || s.protocol === 'anthropic') || kind === 'claude'))
    .flatMap(s => [...new Set(s.enabledModels || [])].map(model => ({
      label: s.label || sources[group], pick: { source: 'gateway', gatewayId: s.id, model },
    })));
}
const esc = text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const button = (action, label, value = '', cls = '') =>
  `<button type="button" data-ms="${action}" data-value="${value}" class="${cls}">${label}</button>`;

// 验证结果只在这一次打开中有效。换工具不串用，刷新目录丢弃该来源的旧结论。
function openSourcePicker({ document, ipcRenderer, kind = 'claude', launch = false, manage }) {
  const win = document.defaultView;
  if (!tools[kind] || document.querySelector('dialog.ms-picker[open]')) return;
  const dlg = document.createElement('dialog');
  dlg.className = 'ms-picker';
  dlg.setAttribute('aria-label', '更多模型来源');
  document.body.append(dlg);
  const results = new Map();
  let group = 'personal', saved = [], personal = [], items = [], page = 0, pending = null;
  let haveSaved = false;
  let epoch = 0, busy = '', problem = '', hint = '', failed = '', timeout;
  const key = row => JSON.stringify([kind, row.pick.gatewayId, row.pick.model]);
  const close = () => { ++epoch; clearTimeout(timeout); dlg.close(); dlg.remove(); };
  dlg.addEventListener('cancel', e => { e.preventDefault(); close(); });
  dlg.addEventListener('keydown', e => e.stopPropagation());
  const size = 6;
  function draw() {
    const tabs = (set, action, chosen) => Object.entries(set).map(([v, t]) =>
      button(action, Array.isArray(t) ? t[0] : t, v, chosen === v ? 'on' : '')).join('');
    items = sourceRows(group, kind, personal, saved);
    const count = items.filter(row => results.get(key(row)) === true).length;
    const pages = Math.ceil(items.length / size);
    page = Math.min(page, Math.max(0, pages - 1));
    const rows = items.slice(page * size, (page + 1) * size).map((row, i) => {
      const ok = results.get(key(row));
      const label = ok ? (launch ? '选用' : '用于新会话') : ok === false ? '重试' : '验证对话';
      return `<div class="ms-line"><div><b title="${esc(row.pick.model)}">${esc(row.pick.model)}</b><small>${esc(row.label)}</small></div>
        <span class="${ok ? 'good' : ''}">${ok ? '对话通过' : ok === false ? '未通过' : '待验证'}</span>
        ${button('pick', label, page * size + i, ok ? 'primary' : '')}</div>`;
    }).join('');
    let feedback = '';
    if (busy) feedback = esc(busy);
    else if (pending) feedback = `<span>用 ${tools[kind][0]} 向「${esc(pending.label)}」的 ${esc(pending.pick.model)} 发送一条测试消息？</span>${button('cancel','取消')}${button('confirm','发送验证','','primary')}`;
    else if (problem) {
      const login = group === 'personal' && ['login','missing'].includes(problem);
      feedback = `<span>${esc(messages[problem] || messages.failed)}</span>${login ? button('login', problem === 'login' ? '重新登录' : '登录 CodeAgent') + '<span data-ms-signin-slot hidden></span>' : ''}${button('refresh','刷新目录')}`;
    } else if (hint) feedback = esc(hint);
    const empty = group === 'personal' || problem ? '' : `<div class="ms-note">当前工具没有可选的${sources[group]}模型。${button('manage',group === 'free' ? '去开通' : '去配置')}</div>`;
    dlg.innerHTML = `<header><strong>${launch ? '新建会话 · 更多选择' : 'Token · 更多来源'}</strong>
      ${button('close', launch ? '返回启动中心' : '返回概览','','link')}</header>
      <div class="ms-grid"><aside>${tabs(sources,'group',group)}</aside><section>
      <div class="ms-tools">${tabs(tools,'kind',kind)}<small>${tools[kind][1]}</small></div>
      <div class="ms-caption"><b>${sources[group]}</b><small>${items.length ? `目录 ${items.length} 项 当前工具对话通过 ${count} 项` : ''}</small>
      ${!problem && !busy ? button('refresh','刷新目录','','link') : ''}</div>
      <div class="ms-list">${rows || (!busy ? empty : '')}</div>
      ${pages > 1 ? `<footer>${page ? button('prev','上一页') : ''}${page+1} / ${pages}${page+1 < pages ? button('next','下一页') : ''}</footer>` : ''}
      ${feedback ? `<div class="ms-note${problem || failed ? ' warn' : ''}" role="status">${feedback}</div>` : ''}
      </section></div>`;
    for (const b of dlg.querySelectorAll('button')) {
      const a = b.dataset.ms;
      if (['group','kind'].includes(a)) b.setAttribute('aria-pressed', String(b.classList.contains('on')));
      b.disabled = (busy && !['close','group'].includes(a)) || (pending && !['close','confirm','cancel','group','kind'].includes(a));
    }
  }
  function reset() {
    ++epoch; clearTimeout(timeout);
    busy = problem = hint = failed = ''; pending = null;
  }
  async function run(text, task) {
    reset();
    const id = epoch, current = () => id === epoch && dlg.open;
    busy = text; draw();
    timeout = setTimeout(() => { if (current()) { reset(); problem = 'timeout'; draw(); } }, 115000);
    try { await task(current); }
    catch { if (current()) problem = 'failed'; }
    finally { if (current()) { clearTimeout(timeout); busy = ''; draw(); } }
  }
  async function refresh() {
    const mine = group === 'personal';
    if (mine) personal = []; else { saved = []; haveSaved = false; }
    for (const k of results.keys()) if ((JSON.parse(k)[1] === null) === mine) results.delete(k);
    page = 0;
    await run(mine ? '正在查询本人目录，首次准备约需一分钟…' : '正在读取已配置的来源…', async current => {
      const r = await ipcRenderer.invoke(mine ? 'company-proxy:personal-models' : 'api-sources:list');
      if (mine && r?.code === 'login' && current()) {
        const pool = await ipcRenderer.invoke('codeagent-pool:list');
        if (current()) problem = pool?.personal?.present === false ? 'missing' : 'login';
        return;
      }
      if (!current()) return;
      if (!r?.ok) { problem = r?.code || 'failed'; return; }
      if (mine) {
        personal = r.models || [];
        if (!personal.length) problem = 'empty';
      } else { saved = r.sources || []; haveSaved = true; }
    });
  }
  function confirm(row) {
    return run('正在验证文字对话，通常需要几秒到一分钟…', async current => {
      const r = await ipcRenderer.invoke('company-proxy:verify-model', { kind, ...row.pick });
      if (!current()) return;
      results.set(key(row), r?.ok === true);
      if (r?.ok) hint = tools[kind][0] + ' 对话通过，可选用。';
      else {
        failed = key(row);
        if (r?.code === 'login' && group === 'personal') { personal = []; problem = 'login'; }
        else if (r?.code === 'forbidden') problem = group === 'personal' ? 'forbidden' : 'denied';
        else if (r?.code === 'login') hint = '此接口授权失败，请检查来源设置。';
        else hint = messages[r?.code === 'failed' ? 'unreachable' : r?.code] || messages.chat;
      }
    });
  }
  dlg.addEventListener('click', e => {
    const b = e.target.closest('button[data-ms]');
    if (!b || b.disabled) return;
    const { ms, value } = b.dataset;
    if (ms === 'close') return close();
    if (ms === 'manage') { close(); manage(group === 'free' ? 'free' : 'dept'); return; }
    if (ms === 'group' && value !== group) {
      group = value; reset(); page = 0;
      if (group === 'personal' ? personal.length : haveSaved) return draw();
      return void refresh();
    }
    if (ms === 'refresh') return void refresh();
    if (ms === 'login') return void run('正在打开 CodeAgent 登录窗口…', async current => {
      const r = await ipcRenderer.invoke('codeagent-pool:personal-login');
      if (current()) { if (r?.ok === false) problem = 'not_ready'; else hint = '请在 CodeAgent 窗口完成登录，然后刷新目录。'; }
    });
    if (ms === 'kind') {
      if (busy) return;
      kind = value; page = 0; pending = null; hint = failed = '';
    }
    if (ms === 'next') page++;
    if (ms === 'prev') page--;
    if (ms === 'cancel') pending = null;
    if (ms === 'confirm' && pending) return void confirm(pending);
    if (ms === 'pick') {
      const row = items[Number(value)];
      if (!row) return;
      if (results.get(key(row)) === true) return void run('正在检查本次会话的模型…', async current => {
        const wc = win.WorkspaceController;
        const ok = await wc.applySourcePick(kind, row.pick, current, launch);
        if (current()) { if (ok) close(); else problem = 'changed'; }
      });
      pending = row; hint = failed = '';
    }
    draw();
  });
  dlg.showModal();
  void refresh();
}
module.exports = { openSourcePicker, sourceRows, groupOf };
