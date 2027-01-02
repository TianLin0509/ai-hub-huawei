'use strict';
// 启动中心「恢复会话」· 远程 Linux SSH / CodeAgent 会话发现与一键恢复轻量面板（方向 10 合理裁剪版）。
// 零侵入约定：
// - 仅在用户主动点击「远程 Linux 恢复」后才读取本地 ~/.ssh/config 与已保存主机；
// - 绝不后台扫网、绝不弹出密码框或保存明文密码；
// - 未配置 SSH 主机时展示一句简洁提示 + 就地轻量添加表单，完全不干扰本地会话恢复。

const REMOTE_PAGE_SIZE = 5;
const DISCOVER_GUARD_MS = 30_000;
const RESUME_GUARD_MS = 30_000;

const esc = value => String(value == null ? '' : value)
  .replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function withGuard(promise, ms, onTimeout) {
  let timer = null;
  const guard = new Promise(resolve => { timer = setTimeout(() => resolve(onTimeout()), ms); });
  return Promise.race([Promise.resolve(promise), guard]).finally(() => clearTimeout(timer));
}

function formatHostLabel(host) {
  if (!host) return '';
  const alias = String(host.alias || host.host || '').trim();
  const detailParts = [];
  if (host.hostName && host.hostName !== alias) {
    detailParts.push(`${host.user ? `${host.user}@` : ''}${host.hostName}${host.port ? `:${host.port}` : ''}`);
  } else if (host.user || host.port) {
    detailParts.push(`${host.user ? `${host.user}@` : ''}${host.host || alias}${host.port ? `:${host.port}` : ''}`);
  }
  if (host.proxyJump) detailParts.push(`跳板 ${host.proxyJump}`);
  if (host.workDir) detailParts.push(host.workDir);
  return detailParts.length ? `${alias}（${detailParts.join(' · ')}）` : alias;
}

function remoteSessionSummary(session) {
  return String(session?.summary || '').trim() || '（无首句摘要）';
}

function isPureLocalState(hosts) {
  return !Array.isArray(hosts) || hosts.length === 0;
}

function defaultRelTime(ms, now = Date.now()) {
  if (!ms) return '';
  const diff = Math.max(0, now - ms);
  const min = Math.floor(diff / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function defaultFullTime(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function createRemoteLinuxResumeView({
  document,
  ipcRenderer,
  onBack = () => {},
  onResumed = () => {},
  relTime = defaultRelTime,
  fullTime = defaultFullTime,
  now = () => Date.now(),
} = {}) {
  const container = document.createElement('div');
  container.className = 'lc-rl';
  container.dataset.remoteLinuxView = '1';

  const state = {
    active: false,
    hostsLoaded: false,
    hostsLoading: false,
    hosts: [],
    hostsError: '',
    selectedAlias: '',
    workDir: '',
    addOpen: false,
    addForm: { alias: '', host: '', user: '', port: '', workDir: '', cli: 'codeagent' },
    addError: '',
    addBusy: false,
    discover: 'idle', // idle | loading | done | error
    discoverStarted: 0,
    discoverToken: 0,
    discoverError: '',
    discoverHint: '',
    discoverWarning: '',
    sessions: [],
    page: 1,
    selectedKey: '',
    resumeBusy: false,
    resumeError: '',
    ticker: null,
  };

  const sessionKey = s => `${s.provider || 'codeagent'}:${s.sessionId}`;
  const currentHost = () => state.hosts.find(h => h.alias === state.selectedAlias) || null;
  const selectedSession = () => state.sessions.find(s => sessionKey(s) === state.selectedKey) || null;

  function elapsedText(from) {
    const sec = Math.floor((now() - from) / 1000);
    return sec >= 2 ? `（已用 ${sec} 秒）` : '';
  }

  function stopTicker() {
    clearInterval(state.ticker);
    state.ticker = null;
  }

  function startTicker() {
    stopTicker();
    state.ticker = setInterval(() => {
      if (!state.active || state.discover !== 'loading') { stopTicker(); return; }
      const el = container.querySelector('[data-rl-elapsed]');
      if (el) el.textContent = elapsedText(state.discoverStarted);
    }, 1000);
  }

  async function loadHosts({ selectAlias = '' } = {}) {
    if (!ipcRenderer || typeof ipcRenderer.invoke !== 'function') {
      state.hostsLoaded = true;
      state.hosts = [];
      paint();
      return [];
    }
    state.hostsLoading = true;
    state.hostsError = '';
    paint();
    try {
      const res = await ipcRenderer.invoke('remote-linux:list-hosts');
      state.hostsLoading = false;
      state.hostsLoaded = true;
      if (res && res.ok === false) {
        state.hostsError = res.error || '读取远程主机列表失败';
        state.hosts = [];
      } else {
        state.hosts = Array.isArray(res?.hosts) ? res.hosts : [];
        const preferred = selectAlias
          || (state.hosts.some(h => h.alias === state.selectedAlias) ? state.selectedAlias : (state.hosts[0]?.alias || ''));
        if (preferred !== state.selectedAlias) {
          state.selectedAlias = preferred;
          const found = currentHost();
          state.workDir = found?.workDir || '';
        }
      }
    } catch (error) {
      state.hostsLoading = false;
      state.hostsLoaded = true;
      state.hosts = [];
      state.hostsError = /No handler registered/i.test(String(error?.message || error))
        ? '当前版本暂未启用远程 Linux 恢复通道'
        : String(error?.message || error);
    }
    paint();
    return state.hosts;
  }

  async function discover() {
    const host = currentHost();
    if (!host || state.discover === 'loading') return null;
    const token = ++state.discoverToken;
    state.discover = 'loading';
    state.discoverStarted = now();
    state.discoverError = '';
    state.discoverHint = '';
    state.discoverWarning = '';
    state.resumeError = '';
    paint();
    startTicker();

    const payload = {
      host: host.alias,
      workDir: state.workDir.trim(),
      limit: 30,
    };

    const res = await withGuard(
      Promise.resolve()
        .then(() => ipcRenderer.invoke('remote-linux:discover-sessions', payload))
        .catch(error => ({ ok: false, code: 'error', error: String(error?.message || error), hint: '' })),
      DISCOVER_GUARD_MS,
      () => ({ ok: false, code: 'timeout', error: '扫描远端会话超过 30 秒没有响应', hint: '请检查网络与免密登录后重试。' }),
    );
    if (token !== state.discoverToken) return null;
    stopTicker();
    if (!res || res.ok !== true) {
      state.discover = 'error';
      state.sessions = [];
      state.selectedKey = '';
      state.discoverError = res?.error || '扫描远端会话失败';
      state.discoverHint = res?.hint || '';
      paint();
      return res;
    }
    state.discover = 'done';
    state.sessions = Array.isArray(res.sessions) ? res.sessions : [];
    state.discoverWarning = res.warning || '';
    state.page = 1;
    state.selectedKey = state.sessions[0] ? sessionKey(state.sessions[0]) : '';
    paint();
    return res;
  }

  async function saveNewHost() {
    if (state.addBusy) return;
    state.addError = '';
    const f = state.addForm;
    const hostVal = f.host.trim() || f.alias.trim();
    if (!hostVal) {
      state.addError = '请填写主机别名或地址（例如 dev-linux 或 10.0.0.10）';
      paint();
      return;
    }
    state.addBusy = true;
    paint();
    try {
      const res = await ipcRenderer.invoke('remote-linux:save-host', {
        alias: f.alias.trim() || hostVal,
        host: hostVal,
        user: f.user.trim(),
        port: f.port.trim(),
        workDir: f.workDir.trim(),
        cli: f.cli || 'codeagent',
      });
      state.addBusy = false;
      if (!res || res.ok !== true) {
        state.addError = res?.error || '保存主机失败';
        paint();
        return;
      }
      const savedAlias = res.host?.alias || f.alias.trim() || hostVal;
      state.hosts = Array.isArray(res.hosts) ? res.hosts : state.hosts;
      state.selectedAlias = savedAlias;
      state.workDir = res.host?.workDir || '';
      state.addOpen = false;
      state.addForm = { alias: '', host: '', user: '', port: '', workDir: '', cli: 'codeagent' };
      state.discover = 'idle';
      state.sessions = [];
      state.selectedKey = '';
      paint();
      void discover();
    } catch (error) {
      state.addBusy = false;
      state.addError = String(error?.message || error);
      paint();
    }
  }

  async function removeCurrentHost() {
    const host = currentHost();
    if (!host || host.source !== 'saved') return;
    try {
      const res = await ipcRenderer.invoke('remote-linux:remove-host', { alias: host.alias });
      if (res?.ok) {
        state.discoverToken += 1;
        stopTicker();
        state.hosts = Array.isArray(res.hosts) ? res.hosts : [];
        state.selectedAlias = state.hosts[0]?.alias || '';
        state.workDir = currentHost()?.workDir || '';
        state.discover = 'idle';
        state.sessions = [];
        state.selectedKey = '';
        state.discoverError = '';
        state.discoverHint = '';
        state.discoverWarning = '';
        state.resumeError = '';
        paint();
      }
    } catch (error) {
      state.discoverError = String(error?.message || error);
      paint();
    }
  }

  async function resumeSelected() {
    const host = currentHost();
    const item = selectedSession();
    if (!host || !item || state.resumeBusy) return;
    state.resumeBusy = true;
    state.resumeError = '';
    paint();
    const res = await withGuard(
      Promise.resolve()
        .then(() => ipcRenderer.invoke('remote-linux:resume-session', {
          host: host.alias,
          cwd: item.cwd || state.workDir.trim(),
          sessionId: item.sessionId,
          provider: item.provider,
          cli: item.cli || host.cli,
          summary: item.summary,
        }))
        .catch(error => ({ ok: false, error: String(error?.message || error) })),
      RESUME_GUARD_MS,
      () => ({ ok: false, error: '启动远程终端超时，请检查侧栏是否已创建会话后重试。' }),
    );
    state.resumeBusy = false;
    if (!res || res.ok !== true) {
      state.resumeError = res?.error || '未能拉起远程会话终端';
      paint();
      return;
    }
    paint();
    onResumed(res);
  }

  function addFormHtml() {
    const f = state.addForm;
    return `<section class="lc-rl-add-card" aria-label="添加远程 SSH 主机">
      <div class="lc-rl-add-grid">
        <label class="lc-rl-field"><span>主机别名</span><input type="text" data-rl-input="alias" spellcheck="false" autocomplete="off" placeholder="如 gpu-dev（选填）" value="${esc(f.alias)}"></label>
        <label class="lc-rl-field"><span>主机地址</span><input type="text" data-rl-input="host" spellcheck="false" autocomplete="off" placeholder="user@host 或 ~/.ssh/config 别名" value="${esc(f.host)}"></label>
        <label class="lc-rl-field"><span>用户名（选填）</span><input type="text" data-rl-input="user" spellcheck="false" autocomplete="off" placeholder="留空走 ssh config" value="${esc(f.user)}"></label>
        <label class="lc-rl-field"><span>端口（选填）</span><input type="text" data-rl-input="port" inputmode="numeric" spellcheck="false" autocomplete="off" placeholder="默认 22" value="${esc(f.port)}"></label>
        <label class="lc-rl-field"><span>默认工作目录（选填）</span><input type="text" data-rl-input="workDir" spellcheck="false" autocomplete="off" placeholder="如 ~/project 或 /data/work" value="${esc(f.workDir)}"></label>
        <label class="lc-rl-field"><span>远端 CLI</span><select data-rl-input="cli"><option value="codeagent"${f.cli === 'codeagent' ? ' selected' : ''}>CodeAgent</option><option value="claude"${f.cli === 'claude' ? ' selected' : ''}>Claude Code</option></select></label>
      </div>
      ${state.addError ? `<div class="lc-f34-error" role="alert"><span>${esc(state.addError)}</span></div>` : ''}
      <div class="lc-rl-add-foot">
        <span class="lc-f34-dim">仅保存主机与目录配置，不保存密码；连接复用系统 SSH 密钥 / ssh-agent。</span>
        <button type="button" class="lc-f1-btn" data-rl-act="cancel-add"${state.addBusy ? ' disabled' : ''}>取消</button>
        <button type="button" class="lc-f1-btn primary" data-rl-act="save-host"${state.addBusy ? ' disabled' : ''}>${state.addBusy ? '正在保存…' : '保存并扫描'}</button>
      </div>
    </section>`;
  }

  function bodyHtml() {
    if (state.hostsLoading && !state.hostsLoaded) {
      return '<div class="lc-f34-state" role="status"><i class="lc-f34-spin" aria-hidden="true"></i><span>正在读取本机 SSH 主机配置…</span></div>';
    }
    if (state.hostsError) {
      return `<div class="lc-f34-state bad" role="alert"><span>${esc(state.hostsError)}</span><button type="button" class="lc-f1-btn" data-rl-act="reload-hosts">重试</button></div>`;
    }
    if (isPureLocalState(state.hosts)) {
      return `<div class="lc-f34-state" role="status">
        <span>未检测到远程 Linux 主机。可在 ~/.ssh/config 添加 Host 配置，或手动登记常用主机（不保存密码，零影响本地会话）。</span>
        <button type="button" class="lc-f1-btn primary" data-rl-act="toggle-add">${state.addOpen ? '收起表单' : '+ 添加 SSH 主机'}</button>
      </div>${state.addOpen ? addFormHtml() : ''}`;
    }

    const host = currentHost();
    const toolbar = `<div class="lc-rl-bar">
      <select class="lc-f34-folder lc-rl-host-select" data-rl-host aria-label="选择远程 Linux 主机">${state.hosts.map(h => `<option value="${esc(h.alias)}"${h.alias === state.selectedAlias ? ' selected' : ''}>${esc(formatHostLabel(h))}</option>`).join('')}</select>
      <input type="text" class="lc-rl-dir-input" data-rl-workdir spellcheck="false" autocomplete="off" placeholder="筛选远端目录（选填，如 ~/proj）" aria-label="筛选远端目录" value="${esc(state.workDir)}">
      <button type="button" class="lc-f1-btn primary" data-rl-act="discover"${state.discover === 'loading' ? ' disabled' : ''}>${state.discover === 'loading' ? '扫描中…' : '扫描远端会话'}</button>
      <button type="button" class="lc-f1-btn" data-rl-act="toggle-add">${state.addOpen ? '收起' : '+ 添加主机'}</button>
      ${host && host.source === 'saved' ? '<button type="button" class="lc-f1-btn" data-rl-act="remove-host" title="仅移除 Hub 保存的记录，不改动 ~/.ssh/config">删除</button>' : ''}
    </div>`;

    const addSection = state.addOpen ? addFormHtml() : '';
    const warningHtml = state.discoverWarning
      ? `<div class="lc-f34-partial" role="status">${esc(state.discoverWarning)}</div>` : '';

    let content = '';
    if (state.discover === 'idle') {
      content = `<div class="lc-f34-state" role="status">
        <span>已选择主机 ${esc(host ? host.alias : '')}。点击「扫描远端会话」通过本机 OpenSSH 只读查询近期 CodeAgent / Claude 会话。</span>
        <span class="lc-f34-dim">复用系统 SSH 密钥 / ssh-agent，后台无窗运行，不自动扫网。</span>
      </div>`;
    } else if (state.discover === 'loading') {
      content = `<div class="lc-f34-state" role="status"><i class="lc-f34-spin" aria-hidden="true"></i><span>正在连接 ${esc(host ? host.alias : '')} 扫描远端会话…</span><span data-rl-elapsed>${elapsedText(state.discoverStarted)}</span></div>`;
    } else if (state.discover === 'error') {
      content = `<div class="lc-f34-state bad" role="alert">
        <span>${esc(state.discoverError)}</span>
        ${state.discoverHint ? `<span class="lc-f34-dim">${esc(state.discoverHint)}</span>` : ''}
        <button type="button" class="lc-f1-btn" data-rl-act="discover">重试扫描</button>
      </div>`;
    } else if (!state.sessions.length) {
      content = `<div class="lc-f34-state" role="status">
        <span>该主机上未发现可恢复的历史会话。</span>
        <span class="lc-f34-dim">可清空目录筛选后重新扫描，或在远端运行一次 CodeAgent / Claude。</span>
        <button type="button" class="lc-f1-btn" data-rl-act="discover">重新扫描</button>
      </div>`;
    } else {
      const pages = Math.max(1, Math.ceil(state.sessions.length / REMOTE_PAGE_SIZE));
      state.page = Math.min(Math.max(1, state.page), pages);
      const rows = state.sessions.slice((state.page - 1) * REMOTE_PAGE_SIZE, state.page * REMOTE_PAGE_SIZE);
      if (!rows.some(r => sessionKey(r) === state.selectedKey)) {
        state.selectedKey = rows[0] ? sessionKey(rows[0]) : '';
      }
      const listHtml = `<div class="lc-f34-rows" role="listbox" aria-label="远端可恢复会话">${rows.map(it => {
        const key = sessionKey(it);
        const sel = key === state.selectedKey;
        const badge = it.provider === 'claude' ? 'Claude' : 'CodeAgent';
        return `<button type="button" class="lc-f34-hrow${sel ? ' selected' : ''}" role="option" aria-selected="${sel}" data-rl-item="${esc(key)}">
          <span class="ai-logo logo-${it.provider === 'claude' ? 'claude' : 'codeagent'} lc-f34-logo"></span>
          <span class="lc-f34-hmain">
            <span class="lc-f34-htitle"><b data-i18n-skip>${esc(remoteSessionSummary(it))}</b><span class="lc-f34-chipm">${badge}</span></span>
            <small class="lc-f34-cwd" data-i18n-skip>📁 ${esc(it.cwd || '（未记录远端目录）')} · ${esc(it.sessionId.slice(0, 12))}</small>
          </span>
          <span class="lc-f34-hmeta"><span>${esc(relTime(it.updatedAt))}</span><small>${esc(it.cli || 'codeagent')}</small></span>
        </button>`;
      }).join('')}</div>`;
      const pager = pages > 1 ? `<div class="lc-f34-pager"><span>共 ${state.sessions.length} 条 · 第 ${state.page}/${pages} 页</span>
        <div class="lc-f34-pages">
          <button type="button" class="lc-f34-pg" data-rl-page="${state.page - 1}"${state.page <= 1 ? ' disabled' : ''}>‹ 上一页</button>
          <button type="button" class="lc-f34-pg" data-rl-page="${state.page + 1}"${state.page >= pages ? ' disabled' : ''}>下一页 ›</button>
        </div></div>` : '';
      const selItem = selectedSession();
      const summaryCard = selItem ? `<section class="lc-f34-sum-card" aria-label="选中的远端会话">
        <div class="lc-f34-sum-title"><span class="ai-logo logo-${selItem.provider === 'claude' ? 'claude' : 'codeagent'} lc-f34-logo"></span><b data-i18n-skip>${esc(remoteSessionSummary(selItem))}</b><span class="lc-f34-chipm" data-i18n-skip>${esc(host ? host.alias : '')}</span></div>
        <div class="lc-f34-sum-meta"><span data-i18n-skip>📁 ${esc(selItem.cwd || '~')}</span><span>🕒 ${esc(fullTime(selItem.updatedAt))}</span><span data-i18n-skip>ID: ${esc(selItem.sessionId)}</span></div>
        ${state.resumeError ? `<div class="lc-f34-error" role="alert"><span>${esc(state.resumeError)}</span></div>` : ''}
        <div class="lc-f34-sum-act">
          <span class="lc-f34-dim">将在 Hub 中新开 SSH 终端并直接续接该远端会话</span>
          <button type="button" class="lc-f34-primary" data-rl-act="resume"${state.resumeBusy ? ' disabled' : ''} aria-busy="${state.resumeBusy}">${state.resumeBusy ? '<i class="lc-f34-spin" aria-hidden="true"></i><span>正在打开远程终端…</span>' : '<span>一键恢复会话</span>'}</button>
        </div>
      </section>` : '';
      content = `${listHtml}${pager}${summaryCard}`;
    }

    return `${toolbar}${addSection}${warningHtml}${content}`;
  }

  function paint() {
    if (!state.active) return;
    container.innerHTML = `
      <div class="lc-f1-titlebar">
        <div class="lc-f1-title"><span class="lc-f34-logo lc-f34-logo-text lc-f34-logo-brand" aria-hidden="true">SSH</span><div><h2>远程 Linux 会话恢复</h2><small>通过本机 OpenSSH 发现远端 CodeAgent / Claude 会话并一键续接</small></div></div>
        <button type="button" class="lc-f1-btn" data-rl-act="back">‹ 返回本地会话</button>
      </div>
      ${bodyHtml()}`;
  }

  container.addEventListener('click', event => {
    const item = event.target.closest?.('[data-rl-item]');
    if (item) {
      if (state.selectedKey === item.dataset.rlItem && event.detail >= 2) { void resumeSelected(); return; }
      state.selectedKey = item.dataset.rlItem;
      state.resumeError = '';
      paint();
      return;
    }
    const pg = event.target.closest?.('[data-rl-page]');
    if (pg && !pg.disabled) {
      state.page = Number(pg.dataset.rlPage) || 1;
      paint();
      return;
    }
    const act = event.target.closest?.('[data-rl-act]');
    if (!act || act.disabled) return;
    const what = act.dataset.rlAct;
    if (what === 'back') { close(); onBack(); }
    else if (what === 'reload-hosts') void loadHosts();
    else if (what === 'discover') void discover();
    else if (what === 'toggle-add') { state.addOpen = !state.addOpen; state.addError = ''; paint(); }
    else if (what === 'cancel-add') { state.addOpen = false; state.addError = ''; paint(); }
    else if (what === 'save-host') void saveNewHost();
    else if (what === 'remove-host') void removeCurrentHost();
    else if (what === 'resume') void resumeSelected();
  });

  container.addEventListener('change', event => {
    if (event.target.matches?.('[data-rl-host]')) {
      state.discoverToken += 1;
      stopTicker();
      state.selectedAlias = event.target.value;
      const host = currentHost();
      state.workDir = host?.workDir || '';
      state.discover = 'idle';
      state.sessions = [];
      state.selectedKey = '';
      state.discoverError = '';
      state.discoverHint = '';
      state.discoverWarning = '';
      state.resumeError = '';
      paint();
      return;
    }
    const field = event.target.dataset?.rlInput;
    if (field && Object.hasOwn(state.addForm, field)) {
      state.addForm[field] = event.target.value;
    }
  });

  container.addEventListener('input', event => {
    if (event.target.matches?.('[data-rl-workdir]')) {
      state.workDir = event.target.value;
      return;
    }
    const field = event.target.dataset?.rlInput;
    if (field && Object.hasOwn(state.addForm, field)) {
      state.addForm[field] = event.target.value;
    }
  });

  container.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.isComposing) return;
    if (event.target.matches?.('[data-rl-workdir]')) {
      event.preventDefault();
      void discover();
    } else if (event.target.dataset?.rlInput && event.target.tagName === 'INPUT') {
      event.preventDefault();
      void saveNewHost();
    }
  });

  function open() {
    const wasActive = state.active;
    state.active = true;
    paint();
    if (!wasActive && !state.hostsLoading) void loadHosts();
  }

  function close() {
    state.active = false;
    stopTicker();
  }

  return {
    el: container,
    open,
    close,
    paint,
    loadHosts,
    discover,
    resumeSelected,
    state: () => ({
      active: state.active,
      hostsLoaded: state.hostsLoaded,
      hosts: state.hosts.slice(),
      selectedAlias: state.selectedAlias,
      discover: state.discover,
      sessions: state.sessions.slice(),
      selectedKey: state.selectedKey,
      addOpen: state.addOpen,
      discoverError: state.discoverError,
      resumeError: state.resumeError,
    }),
  };
}

module.exports = {
  REMOTE_PAGE_SIZE,
  createRemoteLinuxResumeView,
  formatHostLabel,
  remoteSessionSummary,
  isPureLocalState,
};
