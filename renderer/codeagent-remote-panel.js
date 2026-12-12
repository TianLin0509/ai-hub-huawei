'use strict';
// 启动中心 · CodeAgent「运行在」（远程 SSH 第 1 期，2026-12-11）。
// 一行下拉：本机（默认）/ 服务器列表（最近用过的在前，然后是 ~/.ssh/config 里的主机）/ 添加服务器…
// 选了服务器：下方一块紧凑的检查区——远端目录 +「检查连接」+ 逐项打勾清单（能登录 → 目录存在 → CodeAgent 已装 → 已登录 → 能启动），
// 哪一步不行就在那一行旁边放对应按钮；认证失败就地给密码框 +「帮我配免密」（密码只用这一次，不进任何状态、日志、本地存储）。
// 选「本机」时什么都不出现，现有行为完全不变。
// 点「检查连接」「帮我配免密」立刻变「…中」并显示已用秒数；后端不回也有终态（超时给原因 + 重试）。
// 预检结果只对当时的输入有效：改了服务器、目录、命令或跳板机要重新检查；点「创建会话」时没检查过会先自动检查。
// 后端字段（steps、hosts、setup-key）还没有时容错：按旧的一行状态显示，主机列表退回「最近用过」。

const fieldHint = require('./launch-field-hint');

const LOCAL = 'local';
const ADD = 'add';
const STEP_ORDER = ['login', 'dir', 'installed', 'logged-in', 'serve'];
const STEP_LABELS = { login: '能登录', dir: '目录存在', installed: 'CodeAgent 已装', 'logged-in': '已登录', serve: '能启动' };
const STEP_ICONS = { ok: '✓', fail: '✗', warn: '!', skip: '–', pending: '…' };
const ACTION_TEXT = { copy: '复制命令', 'edit-dir': '改目录', recheck: '重新检查' };
// 「复制」按钮按这一步要复制的东西说清楚（装 CodeAgent、登录 CodeAgent）。
const COPY_TEXT = { installed: '复制安装命令', 'logged-in': '复制登录命令' };
// 后端自带超时（约 20 秒）；界面再兜一层，保证「检查中…」一定有终态。
const PRECHECK_GUARD_MS = 60_000;
const SETUP_GUARD_MS = 90_000;
const INFO_TEXT = 'CodeAgent 在服务器上运行、改服务器上的文件，本机只负责显示卡片；点「后台」打开的终端用本机 CodeAgent 连过去。'
  + '请勿在多人共用的服务器上使用：启动口令会出现在服务器的进程列表里。';
const SETUP_KEY_NOTE = '密码只用这一次，帮你把本机钥匙放到服务器上，不会保存。';
const PASSWORD_ONLY_NOTE = '这台服务器只允许密码登录：本次运行期间记住密码，重启 Hub 后要再输一次。';

const hostKey = h => `${h.target}\n${h.dir || ''}`;
const valueKey = v => [v.target, v.dir, v.command || ''].join('\n');
const isMissingHandler = error => /No handler registered/i.test(String(error && error.message || error));

function withGuard(promise, ms, onTimeout) {
  let timer = null;
  const guard = new Promise(resolve => { timer = setTimeout(() => resolve(onTimeout()), ms); });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

// 服务器列表：最近用过的在前、~/.ssh/config 的在后；同一台既在最近、又在 config 里，只留最近那条（带目录）。
function normalizeHosts(items) {
  const seen = new Set();
  const list = (Array.isArray(items) ? items : []).filter(item => item && typeof item.target === 'string' && item.target.trim()).map(item => ({
    ...item,
    target: item.target.trim(),
    source: item.source === 'ssh-config' ? 'ssh-config' : 'recent',
    label: String(item.label || (item.dir ? `${item.target.trim()} · ${item.dir}` : item.target.trim())),
  })).filter(item => {
    const k = item.source === 'ssh-config' ? 'cfg|' + item.target : hostKey(item);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const recent = list.filter(h => h.source === 'recent');
  const recentTargets = new Set(recent.map(h => h.target));
  return [...recent, ...list.filter(h => h.source === 'ssh-config' && !recentTargets.has(h.target))];
}

// 预检结果 → 清单与能否创建：任一步 fail 挡创建，warn 不挡；后端没有 steps（旧版）时按 ok 判断，
// 只在认证失败时补出「帮我配免密」（其余按旧逻辑显示一行状态）。
function judgeResult(result) {
  const r = result || {};
  const raw = Array.isArray(r.steps) && r.steps.length ? r.steps : null;
  const steps = raw ? raw.map(s => ({ ...s, label: s.label || STEP_LABELS[s.id] || s.id })) : [];
  const failed = steps.some(s => s.state === 'fail');
  const passed = raw ? (!failed && (r.ok === true || steps.every(s => s.state === 'ok' || s.state === 'warn'))) : r.ok === true;
  const legacyAction = !raw && !passed && r.code === 'auth' ? 'setup-key' : '';
  const needsSetupKey = !passed && (steps.some(s => s.state === 'fail' && s.action === 'setup-key') || legacyAction === 'setup-key');
  return { steps, passed, legacyAction, needsSetupKey };
}

function createRemotePanel({ document, ipcRenderer, onChange = () => {}, clipboard = null, now = () => Date.now() }) {
  let root = null, panel = null;
  let hosts = [], hostsLoaded = false, hostsLoading = null;
  let where = LOCAL, available = false, selectGen = 0;
  let checked = null, checking = null, lastResult = null, steps = [];
  let setupBusy = null, setupNote = '', setupError = '', setupCopy = '';
  let status = { text: '', level: 'info', hint: '' };
  const el = id => root && root.querySelector(`[data-remote="${id}"]`);

  function build() {
    if (root) return root;
    root = document.createElement('div');
    root.id = 'new-session-where';
    root.className = 'session-where';
    root.hidden = true;
    root.innerHTML = `
      <label class="session-tuning-field session-where-field" id="new-session-where-field" for="new-session-where-select"><span>运行在</span>
        <span class="session-where-line"><select id="new-session-where-select" data-remote="where" aria-label="运行在"></select><span class="session-where-beta" data-remote="beta" title="远程运行是试用功能，欢迎反馈" hidden>试用</span><span class="session-where-info" data-remote="info"></span></span>
      </label>
      <div class="session-remote-panel" id="new-session-remote-panel" hidden>
        <div class="session-remote-row">
          <label class="session-remote-input" data-remote="target-field" hidden><span>服务器</span><input data-remote="target" type="text" spellcheck="false" autocomplete="off" placeholder="用户名@主机 或 用户名@主机:端口"></label>
          <label class="session-remote-input"><span>远端目录</span><input data-remote="dir" type="text" spellcheck="false" autocomplete="off" placeholder="~/project 或 /home/用户名/project"></label>
          <button type="button" class="session-remote-btn primary" data-remote="check">检查连接</button>
        </div>
        <div class="session-remote-dirs" data-remote="dirs" hidden></div>
        <details class="session-remote-more" data-remote="more">
          <summary>更多</summary>
          <div class="session-remote-row">
            <label class="session-remote-input"><span>远端命令</span><input data-remote="command" type="text" spellcheck="false" autocomplete="off" placeholder="留空自动找（codeagent / codeagentcli）"></label>
          </div>
          <div class="session-remote-note">要经跳板机的服务器：在本机 ~/.ssh/config 里给它写 ProxyJump，这里选它就行。</div>
        </details>
        <div class="session-remote-status" data-remote="status" role="status" aria-live="polite" hidden></div>
        <ol class="session-remote-steps" data-remote="steps" hidden></ol>
        <div class="session-remote-setup" data-remote="setup" hidden>
          <div class="session-remote-row" data-remote="setup-row">
            <label class="session-remote-input"><span>服务器密码</span><input data-remote="password" type="password" autocomplete="off" spellcheck="false" placeholder="输入这台服务器的登录密码"></label>
            <button type="button" class="session-remote-btn primary" data-remote="setup-key">帮我配免密</button>
          </div>
          <div class="session-remote-small" data-remote="setup-note">${SETUP_KEY_NOTE}</div>
          <div class="session-remote-small session-remote-setup-status" data-remote="setup-status-line" hidden><span data-remote="setup-status" role="status" aria-live="polite"></span><button type="button" class="session-remote-btn" data-remote="copy-pub" hidden>复制公钥</button></div>
        </div>
        <div class="session-remote-small" data-remote="hint" hidden></div>
      </div>`;
    panel = root.querySelector('#new-session-remote-panel');
    fieldHint.setIconHint(el('info'), INFO_TEXT, { tone: 'risk' });
    el('where').addEventListener('change', () => select(el('where').value));
    el('check').addEventListener('click', () => { void check({ force: true }); });
    el('setup-key').addEventListener('click', () => { void setupKey(); });
    el('copy-pub').addEventListener('click', () => {
      const ok = copyText(setupCopy);
      setupError = ok ? '已复制本机公钥：发给服务器管理员，让他加到你账号的 ~/.ssh/authorized_keys，加好后点「检查连接」。' : '复制失败，请手动选中复制：' + setupCopy;
      paint();
    });
    el('password').addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); void setupKey(); } });
    for (const name of ['target', 'dir', 'command']) {
      const input = el(name);
      input.addEventListener('input', () => { invalidateIfChanged(); onChange(); });
      input.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); void check({ force: true }); } });
    }
    el('steps').addEventListener('click', event => {
      const button = event.target.closest && event.target.closest('[data-step-action]');
      if (button) stepAction(button.dataset.stepAction, button.dataset.stepId);
    });
    el('dirs').addEventListener('click', event => {
      const chip = event.target.closest && event.target.closest('[data-remote-dir]');
      if (!chip || checking || setupBusy) return;
      el('dir').value = chip.dataset.remoteDir;
      invalidateIfChanged();
      onChange();
    });
    renderOptions();
    return root;
  }

  // ===== 主机列表 =====
  async function loadHosts() {
    if (hostsLoading) return hostsLoading;
    hostsLoading = (async () => {
      let items = null;
      try {
        const result = await ipcRenderer.invoke('codeagent-remote:hosts');
        if (Array.isArray(result?.items)) items = result.items;
      } catch (error) { if (!isMissingHandler(error)) console.warn('[codeagent-remote] 读服务器列表失败：' + (error && error.message)); }
      if (!items) {
        // 旧后端：只有最近用过的。
        const result = await ipcRenderer.invoke('codeagent-remote:recent').catch(() => null);
        items = (Array.isArray(result?.items) ? result.items : []).map(item => ({ ...item, source: 'recent' }));
      }
      const prev = selectedHost();
      hosts = normalizeHosts(items);
      // 列表重排后按服务器本身找回当前选择（下标会变）；找不到就当成「添加服务器…」，已填的内容不丢。
      if (prev) {
        const index = [hosts.findIndex(h => h.source === prev.source && hostKey(h) === hostKey(prev)), hosts.findIndex(h => h.target === prev.target)].find(i => i >= 0);
        where = index != null ? 'h' + index : ADD;
      }
      hostsLoaded = true;
      renderOptions();
      return hosts;
    })().finally(() => { hostsLoading = null; });
    return hostsLoading;
  }

  function renderOptions() {
    const sel = el('where');
    if (!sel) return;
    const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    let html = '<option value="local">本机</option>';
    let lastSource = '';
    hosts.forEach((h, i) => {
      const section = h.source !== lastSource ? (h.source === 'ssh-config' ? '~/.ssh/config 里的主机' : '最近用过的服务器') : '';
      lastSource = h.source;
      html += `<option value="h${i}"${section ? ` data-section="${esc(section)}"` : ''} title="${esc([h.target, h.dir, h.proxyJump ? '经跳板机 ' + h.proxyJump + '（~/.ssh/config）' : ''].filter(Boolean).join(' · '))}">${esc(h.label)}</option>`;
    });
    html += `<option value="add"${hosts.length ? ' data-section=" "' : ''}>添加服务器…</option>`;
    if (sel.dataset.html !== html) { sel.innerHTML = html; sel.dataset.html = html; }
    sel.value = where;
    if (sel.value !== where) { where = LOCAL; sel.value = LOCAL; }
  }

  const selectedHost = () => (/^h\d+$/.test(where) ? hosts[Number(where.slice(1))] || null : null);

  function select(value, { auto = true } = {}) {
    if (checking || setupBusy) { renderOptions(); return; }
    selectGen += 1;
    where = value === ADD || /^h\d+$/.test(value) ? value : LOCAL;
    const host = selectedHost();
    resetCheck();
    clearSetup();
    if (where === ADD) {
      for (const name of ['target', 'dir', 'command']) el(name).value = '';
    } else if (host) {
      el('target').value = host.target;
      // ~/.ssh/config 里的主机没记过目录：先用家目录，开箱就能检查。
      el('dir').value = host.dir || '~';
      el('command').value = host.command && host.command !== 'codeagent' ? host.command : '';
    }
    el('more').open = !!el('command').value;
    paint();
    onChange();
    if (where === ADD) setTimeout(() => el('target')?.focus(), 0);
    // 选的是列表里的服务器：直接检查一次（结果就地打勾）。
    else if (host && auto) void check({ force: true });
  }

  // ===== 检查 =====
  function read() {
    return {
      target: (el('target')?.value || '').trim(),
      dir: (el('dir')?.value || '').trim(),
      command: (el('command')?.value || '').trim() || 'codeagent',
    };
  }
  function resetCheck() { checked = null; lastResult = null; steps = []; setStatus('', 'info'); }
  function clearSetup() { setupNote = ''; setupError = ''; setupCopy = ''; if (el('password')) el('password').value = ''; }
  function copyText(text) {
    if (!text) return false;
    try { (clipboard || require('electron').clipboard).writeText(text); return true; } catch { return false; }
  }
  function invalidateIfChanged() {
    if (checking || setupBusy) return;
    if ((checked || lastResult) && lastResult?.key !== valueKey(read())) { resetCheck(); clearSetup(); paint(); }
  }
  function setStatus(text, level = 'info', hint = '') { status = { text, level, hint }; }

  function pendingSteps(activeIndex = 0) {
    return STEP_ORDER.map((id, i) => ({ id, state: 'pending', label: STEP_LABELS[id], detail: i === activeIndex ? '检查中…' : '', active: i === activeIndex }));
  }

  async function check({ force = false } = {}) {
    if (where === LOCAL) return null;
    // 远端目录没填：先用家目录（开箱就能检查，通过后输入框里显示解析出的绝对路径）。
    if (el('dir') && !el('dir').value.trim() && el('target')?.value.trim()) el('dir').value = '~';
    const value = read();
    if (!value.target) {
      setStatus('请先填服务器（用户名@主机，非默认端口写成 用户名@主机:端口）。', 'error');
      paint();
      el('target')?.focus();
      return null;
    }
    if (checking) return checking.promise;
    // 配免密进行中：等它结束后自己会重新检查。
    if (setupBusy) return null;
    if (!force && checked && lastResult?.passed && lastResult.key === valueKey(value)) return checked;
    const started = now();
    clearSetupStatusOnly();
    steps = pendingSteps(0);
    lastResult = null; checked = null;
    const tick = () => {
      const sec = Math.round((now() - started) / 1000);
      setStatus(`正在检查 ${value.target}（已用 ${sec} 秒，通常 2–10 秒，最长约 20 秒）`, 'status');
      const button = el('check');
      if (button) button.textContent = `检查中… ${sec} 秒`;
      paint();
    };
    const fields = ['target', 'dir', 'command', 'where'].map(el).filter(Boolean);
    for (const field of fields) { if (field.tagName === 'SELECT') field.disabled = true; else field.readOnly = true; }
    const button = el('check');
    if (button) button.disabled = true;
    const promise = withGuard(
      Promise.resolve().then(() => ipcRenderer.invoke('codeagent-remote:precheck', value)).catch(error => ({ ok: false, code: 'error', message: error.message, hint: '' })),
      PRECHECK_GUARD_MS,
      () => ({ ok: false, code: 'timeout', message: `检查超过 ${PRECHECK_GUARD_MS / 1000} 秒没有结果`, hint: '确认网络后点「重新检查」。' }),
    ).then(result => applyResult(value, result));
    checking = { value, promise, timer: null };
    tick();
    checking.timer = setInterval(tick, 1000);
    try { return await promise; }
    finally {
      clearInterval(checking?.timer);
      checking = null;
      for (const field of fields) { if (field.tagName === 'SELECT') field.disabled = false; else field.readOnly = false; }
      if (button) { button.disabled = false; button.textContent = '检查连接'; }
      paint();
      onChange();
    }
  }

  function clearSetupStatusOnly() { setupError = ''; setupCopy = ''; }

  function applyResult(value, result) {
    result = result || { ok: false, message: '检查失败' };
    const judged = judgeResult(result);
    steps = judged.steps;
    const passed = judged.passed;
    const resolved = { target: result.target || value.target, dir: result.dir || value.dir, command: result.command || value.command };
    if (passed && result.dir && el('dir')) el('dir').value = result.dir;
    lastResult = { key: valueKey(passed ? { ...value, dir: resolved.dir } : value), passed, result, needsSetupKey: judged.needsSetupKey };
    if (passed) {
      checked = { ...resolved, ...(result.auth ? { auth: result.auth } : {}) };
      const warns = steps.filter(s => s.state === 'warn');
      // 有逐项清单时版本、目录、提示都在清单里，这里只给一句结论，不重复；旧后端没有清单时照旧一行说全。
      if (steps.length) setStatus(`✓ 已连通，可以创建会话${warns.length ? `（${warns.length} 项提示见下，不影响创建）` : ''}`, warns.length ? 'warn' : 'ok');
      else setStatus(`✓ 已连通：远端 CodeAgent ${result.version || ''}，目录 ${resolved.dir}`.replace(/\s+，/, '，'), 'ok');
      void afterPassed(resolved);
      return checked;
    }
    checked = null;
    // 认证失败时下面就有密码框 +「帮我配免密」，不再重复一大段手工配钥匙的说明（不支持一键配免密时会在那里补上）。
    // 有逐项清单时原因已写在打叉的那一行，状态行不再重复，只留「下一步」。
    setStatus(steps.length ? '' : `✗ ${result.message || '检查失败'}`, 'error', result.hint && !judged.needsSetupKey ? '下一步：' + result.hint : '');
    // 认证失败：把密码框亮出来并聚焦。
    if (needsSetupKey()) setTimeout(() => el('password')?.focus(), 0);
    return null;
  }

  // 通过后：服务器记进最近（后端在通过时已记），刷新列表；「添加服务器…」切到新记的那一项。
  async function afterPassed(resolved) {
    const gen = selectGen;
    await loadHosts().catch(() => null);
    if (gen !== selectGen || where === LOCAL) return;
    const index = hosts.findIndex(h => h.source === 'recent' && h.target === resolved.target && (h.dir || '') === resolved.dir);
    if (index >= 0) where = 'h' + index;
    renderOptions();
    paint();
    onChange();
  }

  const needsSetupKey = () => !!lastResult && lastResult.needsSetupKey;

  function stepAction(action, id) {
    if (action === 'copy') {
      const step = steps.find(s => s.id === id);
      const text = step?.copyText || '';
      if (!text) return;
      const ok = copyText(text);
      setStatus(ok ? '已复制命令：在服务器终端里粘贴运行，然后点「重新检查」。' : '复制失败，请手动选中命令复制：' + text, ok ? 'status' : 'error');
      paint();
    } else if (action === 'edit-dir') {
      const input = el('dir');
      if (input) { input.focus(); input.select?.(); }
    } else if (action === 'recheck') void check({ force: true });
  }

  // ===== 配免密 =====
  async function setupKey() {
    if (setupBusy || checking) return;
    const input = el('password');
    const password = input ? input.value : '';
    // 读出来就清空：密码不留在输入框、不进任何状态。
    if (input) input.value = '';
    if (!password) { setupError = '请先输入服务器密码。'; paint(); input?.focus(); return; }
    const value = read();
    const started = now();
    const button = el('setup-key');
    setupError = ''; setupNote = ''; setupCopy = '';
    const tick = () => {
      const sec = Math.round((now() - started) / 1000);
      setupNote = `正在把本机钥匙放到 ${value.target}（已用 ${sec} 秒，通常 5–20 秒）`;
      if (button) button.textContent = `配置中… ${sec} 秒`;
      paint();
    };
    const gen = selectGen;
    const locked = ['target', 'dir', 'command', 'where', 'check'].map(el).filter(Boolean);
    for (const field of locked) { if (field.tagName === 'SELECT' || field.tagName === 'BUTTON') field.disabled = true; else field.readOnly = true; }
    if (button) button.disabled = true;
    if (input) input.disabled = true;
    setupBusy = { timer: null };
    tick();
    setupBusy.timer = setInterval(tick, 1000);
    let result;
    try {
      result = await withGuard(
        Promise.resolve().then(() => ipcRenderer.invoke('codeagent-remote:setup-key', { target: value.target, password }))
          .catch(error => (isMissingHandler(error)
            ? { ok: false, code: 'unsupported', message: '这个版本还不能一键配免密' }
            : { ok: false, code: 'error', message: error.message })),
        SETUP_GUARD_MS,
        () => ({ ok: false, code: 'timeout', message: `配置超过 ${SETUP_GUARD_MS / 1000} 秒没有结果` }),
      );
    } finally {
      clearInterval(setupBusy?.timer);
      setupBusy = null;
      if (button) { button.disabled = false; button.textContent = '帮我配免密'; }
      if (input) input.disabled = false;
      for (const field of locked) { if (field.tagName === 'SELECT' || field.tagName === 'BUTTON') field.disabled = false; else field.readOnly = false; }
    }
    // 期间面板被重置（关掉重开等）：这次结果不属于当前选择，不动状态。
    if (gen !== selectGen) { paint(); return; }
    setupNote = '';
    if (result?.ok) {
      setupNote = result.passwordOnly ? PASSWORD_ONLY_NOTE : '已配好免密，正在重新检查…';
      paint();
      await check({ force: true });
      if (!result.passwordOnly && checked) setupNote = '';
      paint();
      return;
    }
    const code = result?.code;
    setupError = code === 'bad-password' ? '密码不对，请重新输入。'
      : code === 'otp' ? '这台服务器登录还要验证码（二次认证），一键配免密暂不支持：请在本机终端用 ssh 登录一次手动放钥匙，或换不需要验证码的账号。'
      : code === 'no-password-login' ? `${result.message || '这台服务器不允许用密码登录'}：${result.hint || '请服务器管理员把本机公钥加到你的账号上。'}`
      : code === 'unsupported' ? `${result.message}。${lastResult?.result?.hint || ''}`
      : `${result?.message || '配置失败'}${result?.hint ? '。下一步：' + result.hint : ''}`;
    setupCopy = code === 'no-password-login' && result.copyText ? String(result.copyText) : '';
    paint();
    input?.focus();
  }

  // ===== 绘制 =====
  function paint() {
    if (!root) return;
    const remote = where !== LOCAL;
    if (panel) panel.hidden = !remote;
    if (el('beta')) el('beta').hidden = !remote;
    root.dataset.where = remote ? (where === ADD ? 'add' : 'host') : 'local';
    const targetField = el('target-field');
    if (targetField) targetField.hidden = where !== ADD;
    // 远端目录的其他最近用法（同一台服务器用过的别的目录）：小标签，点一下填入。
    const dirs = el('dirs');
    if (dirs) {
      const target = read().target;
      const list = [...new Set(hosts.filter(h => h.source === 'recent' && h.target === target && h.dir).map(h => h.dir))];
      const show = remote && list.length > 1;
      dirs.hidden = !show;
      const html = show ? '<span>最近目录：</span>' + list.map(d => `<button type="button" class="session-remote-chip" data-remote-dir="${d.replace(/"/g, '&quot;')}">${d.replace(/</g, '&lt;')}</button>`).join('') : '';
      if (dirs.dataset.html !== html) { dirs.innerHTML = html; dirs.dataset.html = html; }
    }
    const statusNode = el('status');
    if (statusNode) {
      statusNode.textContent = status.text;
      statusNode.hidden = !remote || !status.text;
      statusNode.dataset.level = status.level;
    }
    const hintNode = el('hint');
    if (hintNode) { hintNode.textContent = status.hint || ''; hintNode.hidden = !remote || !status.hint; }
    paintSteps(remote);
    const setup = el('setup');
    // 密码框只在认证没过（或正在配）时出现；配好后只留一句结果（如「只允许密码登录」），不再摆着密码框。
    const askPassword = needsSetupKey() || !!setupBusy;
    const showSetup = remote && (askPassword || !!setupNote || !!setupError);
    if (setup) setup.hidden = !showSetup;
    const setupRow = el('setup-row');
    if (setupRow) setupRow.hidden = !askPassword;
    const setupNoteNode = el('setup-note');
    if (setupNoteNode) setupNoteNode.hidden = !askPassword;
    const statusLine = el('setup-status-line');
    const setupStatus = el('setup-status');
    if (setupStatus && statusLine) {
      const text = setupError || setupNote;
      setupStatus.textContent = text;
      statusLine.hidden = !text;
      statusLine.dataset.level = setupError && !/^已复制/.test(setupError) ? 'error' : 'status';
    }
    const copyPub = el('copy-pub');
    if (copyPub) copyPub.hidden = !setupCopy;
  }

  function paintSteps(remote) {
    const list = el('steps');
    if (!list) return;
    list.hidden = !remote || !steps.length;
    const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const html = steps.map(s => {
      const action = s.state === 'fail' || s.state === 'warn' ? s.action : '';
      const buttonText = action === 'copy' ? COPY_TEXT[s.id] || ACTION_TEXT.copy : ACTION_TEXT[action];
      const button = action && buttonText && (action !== 'copy' || s.copyText)
        ? `<button type="button" class="session-remote-btn" data-step-action="${esc(action)}" data-step-id="${esc(s.id)}"${action === 'copy' ? ` title="${esc(s.copyText)}"` : ''}>${buttonText}</button>` : '';
      return `<li class="session-remote-step" data-step="${esc(s.id)}" data-state="${esc(s.state)}"${s.active ? ' data-active="1"' : ''}>`
        + `<span class="session-remote-step-icon" aria-hidden="true">${STEP_ICONS[s.state] || '·'}</span>`
        + `<span class="session-remote-step-label">${esc(s.label)}</span>`
        + `<span class="session-remote-step-detail" title="${esc(s.detail || '')}">${esc(s.detail || '')}</span>${button}</li>`;
    }).join('');
    if (list.dataset.html !== html) { list.innerHTML = html; list.dataset.html = html; }
  }

  return {
    mount(anchor) {
      build();
      if (anchor && root.parentNode !== anchor.parentNode) anchor.insertAdjacentElement('afterend', root);
      paint();
      return root;
    },
    // 「运行在」这一行出不出现（只给普通 CodeAgent 会话）；隐藏时不改选择，但 isRemote() 由调用方结合种类判断。
    setAvailable(visible) {
      if (!root) return;
      const was = available;
      available = !!visible;
      root.hidden = !available;
      if (available && !was && !hostsLoaded) void loadHosts();
    },
    // 重开启动中心：回到「本机」，重新读一次服务器列表（新记的最近用过能马上出现）。
    reset() {
      if (checking) return;
      selectGen += 1;
      where = LOCAL;
      resetCheck();
      clearSetup();
      hostsLoaded = false;
      renderOptions();
      paint();
      if (available) void loadHosts();
    },
    setLocal() { if (where !== LOCAL) select(LOCAL); },
    select: (value, opts) => select(value, opts),
    isRemote: () => where !== LOCAL,
    get available() { return available; },
    get where() { return where; },
    get checking() { return !!checking; },
    get visible() { return !!root && !root.hidden; },
    // 创建会话前：没检查过（或改过输入）就先检查；通过返回 { target, dir, command, auth? }（不含密码），否则 null（原因已在面板里）。
    ensureChecked: () => check({ force: false }),
    value: () => (checked ? { target: checked.target, dir: checked.dir, command: checked.command, ...(checked.auth ? { auth: checked.auth } : {}) } : null),
    summary: () => {
      const v = checked || read();
      return v.target ? `${v.target}:${v.dir || '~'}` : '';
    },
    loadHosts,
    read,
    _state: () => ({ where, hosts: hosts.slice(), steps: steps.slice(), status: { ...status }, setupNote, setupError, setupCopy, checked }),
  };
}

module.exports = { createRemotePanel, normalizeHosts, judgeResult, STEP_ORDER, STEP_LABELS, SETUP_KEY_NOTE, PASSWORD_ONLY_NOTE };
