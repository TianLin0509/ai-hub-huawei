'use strict';
// 启动中心 · CodeAgent「远程（SSH，试点）」填写区（2026-12-05）：服务器地址、远端目录、可选的远端命令，
// 「检查连接」一键预检（点下立刻显示在做哪一步，必有结果：通过 / 原因 + 下一步），最近用过的 5 个可直接选。
// 只在用户亲手把运行方式选成「远程」时出现；不改本地 CodeAgent 的任何默认。
// 预检结果只对当时的输入有效：改了地址或目录要重新检查；点「创建会话」时没检查过会先自动检查。

function createRemotePanel({ document, ipcRenderer, onChange = () => {} }) {
  let root = null, recent = [], checked = null, checking = null, status = { text: '', level: 'info', hint: '' };
  const key = v => `${v.target}\n${v.dir}\n${v.command || ''}`;
  const el = id => root && root.querySelector(`[data-remote="${id}"]`);

  function build() {
    if (root) return root;
    root = document.createElement('div');
    root.id = 'new-session-remote-panel';
    root.className = 'session-remote-panel';
    root.hidden = true;
    root.innerHTML = `
      <div class="session-remote-row">
        <label class="session-tuning-field"><span>服务器</span><input data-remote="target" type="text" spellcheck="false" autocomplete="off" placeholder="用户名@主机 或 用户名@主机:端口"></label>
        <label class="session-tuning-field"><span>远端目录</span><input data-remote="dir" type="text" spellcheck="false" autocomplete="off" placeholder="~/project 或 /home/用户名/project"></label>
        <label class="session-tuning-field"><span>远端命令</span><input data-remote="command" type="text" spellcheck="false" autocomplete="off" placeholder="codeagent"></label>
        <button type="button" class="tuning-default-btn" data-remote="check">检查连接</button>
      </div>
      <div class="session-remote-recent" data-remote="recent" hidden></div>
      <div class="session-tuning-note" data-remote="status" role="status" aria-live="polite"></div>
      <div class="session-tuning-note session-remote-hint" data-remote="hint"></div>
      <div class="session-tuning-note session-remote-warning" data-remote="shared-warning">试点期间请勿在多人共用的服务器上使用（连接口令会出现在服务器进程列表里）。</div>`;
    root.querySelector('[data-remote="check"]').addEventListener('click', () => { void check(); });
    for (const name of ['target', 'dir', 'command']) {
      const input = el(name);
      input.addEventListener('input', () => {
        // 选了最近用过的地址：目录、命令一起带出来。
        if (name === 'target') {
          const hit = recent.find(item => item.target === input.value.trim());
          if (hit && !el('dir').value.trim()) { el('dir').value = hit.dir; el('command').value = hit.command && hit.command !== 'codeagent' ? hit.command : ''; }
        }
        if (checked && key(checked) !== key(read())) { checked = null; setStatus('', 'info'); }
        onChange();
      });
      input.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); void check(); } });
    }
    return root;
  }
  function read() {
    return { target: (el('target')?.value || '').trim(), dir: (el('dir')?.value || '').trim(), command: (el('command')?.value || '').trim() || 'codeagent' };
  }
  function setStatus(text, level = 'info', hint = '') {
    status = { text, level, hint };
    const node = el('status'), hintNode = el('hint');
    if (node) { node.textContent = text; node.hidden = !text; node.dataset.level = level; }
    if (hintNode) {
      hintNode.textContent = hint || (text ? '' : '试点版只支持密钥登录：在本机终端运行 ssh 用户名@主机 不用输密码就能登录，这里才能连上。工具在服务器上执行；点「后台」打开的终端用本机 CodeAgent 连过去。');
      hintNode.hidden = !hintNode.textContent;
    }
  }
  async function loadRecent() {
    const result = await ipcRenderer.invoke('codeagent-remote:recent').catch(() => null);
    recent = Array.isArray(result?.items) ? result.items : [];
    // 最近用过的服务器：一排按钮（不用原生 datalist——Electron 里它的下拉由主进程绘制，隐藏窗口下会让 Hub 崩溃）。
    const list = el('recent');
    if (list) {
      list.replaceChildren(...recent.map(item => {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'tuning-default-btn'; b.dataset.remoteRecent = item.target;
        b.textContent = `${item.target} · ${item.dir}`;
        b.title = '用这台服务器和目录';
        b.addEventListener('click', () => {
          if (checking) return; // 检查中输入锁定
          el('target').value = item.target; el('dir').value = item.dir;
          el('command').value = item.command && item.command !== 'codeagent' ? item.command : '';
          if (checked && key(checked) !== key(read())) { checked = null; setStatus('', 'info'); }
          onChange();
        });
        return b;
      }));
      if (recent.length) list.prepend(Object.assign(document.createElement('span'), { className: 'session-tuning-note', textContent: '最近：' }));
      list.hidden = !recent.length;
    }
    // 第一次打开：直接填上最近一次用的（开箱即用）。
    if (recent[0] && !el('target').value.trim() && !el('dir').value.trim()) {
      el('target').value = recent[0].target; el('dir').value = recent[0].dir;
      el('command').value = recent[0].command && recent[0].command !== 'codeagent' ? recent[0].command : '';
    }
  }
  // 预检：同一组输入只跑一次；进行中再点直接等同一次。
  async function check() {
    const value = read();
    if (!value.target || !value.dir) { setStatus('请先填服务器地址和远端目录。', 'error'); el(value.target ? 'dir' : 'target')?.focus(); return null; }
    if (checked && key(checked) === key(value)) return checked;
    if (checking) return checking.promise;
    const button = el('check');
    const started = Date.now();
    setStatus(`正在连接 ${value.target}，检查目录和远端 CodeAgent…`, 'status');
    if (button) { button.disabled = true; button.textContent = '检查中…'; }
    // 检查期间锁住输入：结果只对检查时的那组地址和目录有效。
    const fields = ['target', 'dir', 'command'].map(el).filter(Boolean);
    for (const field of fields) field.readOnly = true;
    const timer = setInterval(() => setStatus(`正在连接 ${value.target}，检查目录和远端 CodeAgent…（已用 ${Math.round((Date.now() - started) / 1000)} 秒，最长约 20 秒）`, 'status'), 1000);
    const promise = ipcRenderer.invoke('codeagent-remote:precheck', value)
      .catch(error => ({ ok: false, message: error.message, hint: '' }))
      .then(result => {
        if (key(read()) !== key(value)) { checked = null; setStatus('输入改过了，请重新点「检查连接」。', 'error'); return null; } // 检查期间改了输入：作废这次结果
        if (result?.ok) {
          checked = { target: result.target, dir: result.dir, command: result.command };
          el('dir').value = result.dir;
          checked = read();
          setStatus(`✓ 已连通：远端 CodeAgent ${result.version || ''}，目录 ${result.dir}`.replace(/\s+，/, '，'), 'ok');
          void loadRecent();
          return checked;
        }
        checked = null;
        setStatus(`✗ ${result?.message || '检查失败'}`, 'error', result?.hint ? '下一步：' + result.hint : '');
        return null;
      })
      .finally(() => { clearInterval(timer); checking = null; for (const field of fields) field.readOnly = false; if (button) { button.disabled = false; button.textContent = '检查连接'; } onChange(); });
    checking = { value, promise };
    return promise;
  }
  return {
    mount(anchor) {
      build();
      if (anchor && root.parentNode !== anchor.parentNode) anchor.insertAdjacentElement('afterend', root);
      if (!status.text) setStatus('', 'info');
      return root;
    },
    show(visible) {
      if (!root) return;
      const was = !root.hidden;
      root.hidden = !visible;
      if (visible && !was) void loadRecent();
    },
    get visible() { return !!root && !root.hidden; },
    // 创建会话前：没检查过（或改过输入）就先检查；通过返回 { target, dir, command }，否则 null（原因已显示在面板里）。
    ensureChecked: () => check(),
    value: () => checked,
    read,
  };
}

module.exports = { createRemotePanel };
