'use strict';

function size(bytes) {
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? (mb / 1024).toFixed(1) + ' GB' : Math.ceil(mb) + ' MB';
}
function describePreview(data, defer) {
  const estimate = defer ? data.all : data.now;
  const lines = [];
  if (estimate.bytes) {
    // 短任务还要核对登记、启动工具和清理旧件。按跨盘实测给这些步骤留出时间。
    const seconds = Math.max(20, Math.round(estimate.seconds / 10) * 10);
    const duration = seconds < 60 ? seconds + ' 秒' : Math.round(estimate.seconds / 60) + ' 分钟';
    lines.push('可搬 ' + size(estimate.bytes) + '，预计约 ' + duration + '。');
    const free = data.freeBytes - estimate.bytes - data.reserveBytes;
    lines.push('目标盘可用 ' + size(data.freeBytes) + '，需预留 ' + size(data.reserveBytes) +
      (free < 0 ? '，还差 ' + size(-free) + '，请换个位置。' : '，空间充足。'));
  } else if (!data.tools.length && !data.skipped.length) {
    lines.push('其他位置没有需要搬迁的工具。');
  }
  const idle = data.tools.filter(t => !t.busy).map(t => t.name + ' ' + size(t.bytes));
  if (idle.length) lines.push(idle.join(' · '));
  for (const tool of data.tools.filter(t => t.busy)) {
    const who = [...tool.sessions.map(s => '会话「' + s + '」'), ...tool.programs].join('、');
    lines.push((defer ? '下次启动再搬 ' : '暂不搬 ') + tool.name + '，' + (who || '其他程序') + '正在使用。');
  }
  for (const tool of data.skipped) lines.push(tool.name + ' 暂不搬，' + tool.reason);
  return lines.join('\n');
}

function describeState(state, active) {
  if (!state) return '';
  const done = state.tools.filter(t => ['registered','moved','retained','manual'].includes(t.phase)).length;
  const summary = '已切换 ' + done + '/' + state.tools.length + ' 个工具';
  if (state.state === 'cancelled') return ['已停止后续搬迁，' + summary + '，未搬的工具仍在原处。',
    ...state.tools.filter(t => t.phase === 'manual').map(t => t.reason)].join('\n');
  if (active || state.state === 'running') {
    const p = state.progress;
    const phase = { checking:'正在核对', copy:'正在复制', verify:'正在校验',
      recheck:'正在复核新位置', cleaning:'正在清理已搬的旧文件' }[p?.phase] || '正在准备';
    const name = state.tools.find(t => t.id === p?.id)?.name || '';
    const percent = p?.total ? ' ' + Math.floor(p.bytes * 100 / p.total) + '%' : '';
    return phase + ' ' + name + percent + '，' + summary + '。';
  }
  const pending = state.tools.filter(t => ['deferred','skipped'].includes(t.phase));
  const failed = state.tools.filter(t => t.phase === 'failed');
  const lines = [state.state === 'pending' && !pending.length
    ? '重启 Hub 后自动搬到 ' + state.target + '。' : summary + '。'];
  for (const t of pending) lines.push((t.name || t.id) + ' ' + (t.reason || '正在使用') + '，' + (t.phase === 'deferred' ? '下次启动再搬。' : '已跳过。'));
  for (const t of failed) lines.push((t.name || t.id) + ' 未搬迁，' + (t.reason || '请重新检查文件位置。'));
  for (const t of state.tools.filter(t => ['registered','retained','manual'].includes(t.phase))) {
    lines.push((t.name || t.id) + ' 的旧文件未确认清理完成。' + (t.reason || ''));
  }
  return lines.join('\n');
}

function mountToolMove(document, ipc, refresh) {
  const el = id => document.getElementById('cfg-' + id);
  const wrap = el('tool-move'), root = el('work-file-root'), enable = el('move-installed-tools');
  const drive = el('move-drive'), detail = el('move-detail');
  const defer = el('move-defer'), cancel = el('move-cancel'), resume = el('move-resume');
  if (![wrap,root,enable,drive,detail,defer,cancel,resume,el('move-defer-label')].every(Boolean)) return null;
  let generation = 0, timer, current, scannedRoot;
  async function ask(action, value) {
    const res = await ipc.invoke('tools:move',action,value);
    if (!res?.ok) throw Error(res?.message || '搬迁状态暂时不可用');
    return res.value;
  }
  function show(text) {
    detail.hidden = !text;
    detail.textContent = text || '';
  }
  function next() {
    clearTimeout(timer);
    current = null;
    return ++generation;
  }
  function close() {
    next();
    wrap.hidden = true;
    if (enable.checked) ask('dismiss').catch(error => console.warn('[tool-move]', error.message));
  }
  function reset() {
    close();
    drive.replaceChildren();
    drive.hidden = cancel.hidden = resume.hidden = el('move-defer-label').hidden = true;
    enable.checked = defer.checked = enable.disabled = false;
    show('');
  }
  async function status(seq) {
    try {
      const result = await ask('status');
      if (seq !== generation || !result.available) return;
      wrap.hidden = false;
      const { state, active, problem } = result;
      enable.disabled = active || ['pending','running'].includes(state?.state);
      cancel.hidden = !enable.disabled;
      const cleanup = state && !enable.disabled && state.state !== 'cancelled' &&
        state.tools.some(t => t.phase === 'retained');
      resume.hidden = active || !(problem || cleanup);
      resume.textContent = cleanup ? '继续清理旧文件' : '继续搬迁';
      show(problem || describeState(state, active));
      if (active) timer = setTimeout(() => status(seq), 600);
      else if (!enable.disabled && enable.checked) rootChanged();
    } catch (error) {
      if (seq === generation) { wrap.hidden = false; show(error.message); }
    }
  }
  function open() { return status(next()); }
  function render() {
    if (!current) return;
    const busy = current.tools.some(t => t.busy);
    if (!busy && defer.checked) { defer.checked = false; refresh(); }
    el('move-defer-label').hidden = !busy;
    show(describePreview(current, defer.checked));
  }
  async function scan(seq) {
    try {
      if (drive.options.length < 2) {
        const drives = await ask('drives');
        if (seq !== generation) return;
        drive.replaceChildren();
        for (const choice of [{drive:''}, ...drives]) {
          const option = document.createElement('option');
          option.value = choice.drive;
          option.textContent = choice.drive ? choice.drive + ' 可用 ' + size(choice.freeBytes) : '选择本机固定盘';
          drive.appendChild(option);
        }
        if (!drives.length) throw Error('未找到可用的本机固定盘。');
      }
      drive.hidden = false;
      const input = root.value.trim();
      drive.value = Array.from(drive.options).find(o => o.value && input.toLowerCase().startsWith(o.value.toLowerCase()))?.value || '';
      if (!input) { show('请选择工具要搬到的本机固定盘。'); return; }
      const value = await ask('preview', input);
      if (seq !== generation || input !== root.value.trim()) return;
      scannedRoot = input;
      current = value;
      render();
    } catch (error) {
      if (seq === generation) show(error.message);
    }
  }
  function rootChanged() {
    if (!enable.checked || enable.disabled) return;
    const seq = next();
    el('move-defer-label').hidden = true;
    show('正在检查磁盘、工具大小和占用情况…');
    timer = setTimeout(() => scan(seq), 300);
  }
  function discard() {
    reset();
    ask('dismiss').catch(error => show(error.message));
    open();
  }
  root.addEventListener('input',rootChanged);
  drive.addEventListener('change', () => {
    if (!drive.value) return;
    root.value = require('../core/work-file-root').normalizeChoice(drive.value);
    rootChanged();
    refresh();
  });
  enable.addEventListener('change', () => {
    if (enable.checked) rootChanged();
    else discard();
    refresh();
  });
  defer.addEventListener('change',render);
  async function action(command) {
    const seq = next();
    try {
      await ask(command);
      if (seq === generation) await status(seq);
    } catch (e) { if (seq === generation) show(e.message); }
  }
  cancel.addEventListener('click', () => action('cancel'));
  resume.addEventListener('click', () => action('resume'));
  function request() {
    if (!enable.checked || enable.disabled) return null;
    if (!current || root.value.trim() !== scannedRoot) throw Error('请先完成工具搬迁检查，或取消勾选。');
    const estimated = defer.checked ? current.all : current.now;
    if (!estimated.bytes) throw Error('没有可搬迁的工具，请取消勾选或选择下次启动时再搬。');
    if (estimated.bytes + current.reserveBytes > current.freeBytes) throw Error('目标盘空间不足，请换一个位置。');
    return { token: current.token, retryBusy: defer.checked };
  }
  return { open, close, reset, rootChanged, discard, request, saved(result) {
    reset();
    if (result.moveError) { wrap.hidden = false; show(result.moveError); }
    else open();
  } };
}

module.exports = { mountToolMove, describePreview, describeState };
