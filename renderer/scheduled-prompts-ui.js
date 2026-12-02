'use strict';
// 定时发送对话框（Issue #18 #27）：「新建」和「全部定时任务」两个页签，一个页签一屏，列表按页翻。
// 入口：会话或群聊右键「定时发送…」（预选这个目标）、设置菜单「⏰ 定时发送任务」（直接看列表）。
// 时间计算和主进程同一份（core/scheduled-prompts.js），界面上看到的「下次运行」就是到时真正发送的时间。
const sp = require('../core/scheduled-prompts');

const PAGE = 7;
const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
const STATUS = { sent: '已发送', waiting: '等空闲', sending: '发送中', retrying: '重试中', failed: '失败', missed: '错过', interrupted: '结果不明' };
const pad = n => String(n).padStart(2, '0');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function createScheduledPromptsUi({ document, ipcRenderer, toast = () => {} }) {
  let overlay = null, state = null;

  function close() { overlay?.remove(); overlay = null; state = null; document.removeEventListener('keydown', onKey, true); }
  function onKey(e) { if (e.key === 'Escape' && overlay) { e.preventDefault(); e.stopPropagation(); close(); } }

  async function open({ target = null, tab = 'new' } = {}) {
    close();
    const now = new Date(Date.now() + 5 * 60000);
    state = { tab, page: 0, tasks: [], targets: [], target, form: {
      kind: 'once', date: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`, time: `${pad(now.getHours())}:${pad(now.getMinutes())}`,
      weekdays: [1, 2, 3, 4, 5], everyHours: 2, text: '' } };
    overlay = document.createElement('div');
    overlay.className = 'sched-overlay';
    overlay.innerHTML = `<div class="sched-dialog" role="dialog" aria-modal="true" aria-label="定时发送">
      <header class="sched-head"><strong>定时发送</strong>
        <nav class="sched-tabs" role="tablist">
          <button type="button" role="tab" data-tab="new">新建</button>
          <button type="button" role="tab" data-tab="list">全部定时任务</button>
        </nav>
        <button type="button" class="sched-close" aria-label="关闭">×</button></header>
      <section class="sched-body"></section></div>`;
    document.body.appendChild(overlay);
    overlay.addEventListener('mousedown', e => { if (e.target === overlay) close(); });
    overlay.querySelector('.sched-close').addEventListener('click', close);
    overlay.querySelectorAll('[data-tab]').forEach(b => b.addEventListener('click', () => { state.tab = b.dataset.tab; render(); }));
    document.addEventListener('keydown', onKey, true);
    const [l, t] = await Promise.all([ipcRenderer.invoke('scheduled-prompts:list'), ipcRenderer.invoke('scheduled-prompts:targets')]);
    if (!state) return;
    state.tasks = l?.tasks || []; state.targets = t?.targets || [];
    if (target && !state.targets.some(x => x.type === target.type && x.id === target.id)) state.targets.unshift({ ...target, open: true });
    render();
  }

  function render() {
    if (!overlay) return;
    overlay.querySelectorAll('[data-tab]').forEach(b => {
      const on = b.dataset.tab === state.tab;
      b.classList.toggle('active', on); b.setAttribute('aria-selected', String(on));
      if (b.dataset.tab === 'list') b.textContent = `全部定时任务（${state.tasks.length}）`;
    });
    const body = overlay.querySelector('.sched-body');
    if (state.tab === 'new') renderForm(body); else renderList(body);
  }

  function preview() {
    try {
      const spec = sp.normalizeSpec(specInput(), Date.now());
      return { ok: true, text: `下次运行：${sp.fmtTime(sp.nextRun(spec, Date.now()))}${spec.kind === 'once' ? '，只发这一次' : `（${sp.describeSpec(spec)}）`}` };
    } catch (error) { return { ok: false, text: error.message }; }
  }
  function specInput() { const f = state.form; return { kind: f.kind, date: f.date, time: f.time, weekdays: f.weekdays, everyHours: Number(f.everyHours) }; }

  function renderForm(body) {
    const f = state.form, sel = state.target ? `${state.target.type}:${state.target.id}` : '';
    const opts = state.targets.map(x => `<option value="${esc(x.type + ':' + x.id)}" ${x.type + ':' + x.id === sel ? 'selected' : ''}>${x.type === 'meeting' ? '群聊 · ' : ''}${esc(x.title)}${x.open ? '' : '（休眠，到点自动恢复）'}</option>`).join('');
    body.innerHTML = `<form class="sched-form">
      <label class="sched-row"><span>发给</span><select name="target">${state.targets.length ? (sel ? '' : '<option value="">选择一个会话或群聊</option>') + opts : '<option value="">还没有可以接收指令的 AI 会话，先新建一个</option>'}</select></label>
      <label class="sched-row sched-text"><span>指令内容</span><textarea name="text" rows="4" maxlength="8000" placeholder="到点原样发给会话，例如：汇总今天的进展写进日报；也可以是 /compact 这类命令">${esc(f.text)}</textarea></label>
      <div class="sched-row"><span>频率</span><div class="sched-kinds" role="radiogroup">
        ${Object.entries({ once: '一次', daily: '每天', weekly: '每周', interval: '每隔 N 小时' }).map(([k, v]) => `<button type="button" role="radio" data-kind="${k}" aria-checked="${f.kind === k}" class="${f.kind === k ? 'active' : ''}">${v}</button>`).join('')}
      </div></div>
      <div class="sched-row"><span>时间</span><div class="sched-when">
        ${f.kind === 'once' ? `<input type="date" name="date" value="${esc(f.date)}"> ` : ''}
        ${f.kind === 'weekly' ? `<span class="sched-week">${WEEK.map((d, i) => `<label><input type="checkbox" name="wd" value="${i}" ${f.weekdays.includes(i) ? 'checked' : ''}>${d}</label>`).join('')}</span>` : ''}
        ${f.kind === 'interval' ? `每隔 <input type="number" name="everyHours" min="1" max="168" step="1" value="${esc(f.everyHours)}"> 小时，从保存时算起` : `<input type="time" name="time" value="${esc(f.time)}">`}
      </div></div>
      <p class="sched-preview"></p>
      <p class="sched-note">会话正在回答时，等这一轮结束再发；会话休眠时自动恢复再发。Hub 没开着时错过的不补发，重新打开后提示错过几次，按下一次时间继续。</p>
      <p class="sched-error" role="alert"></p>
      <div class="sched-actions"><button type="button" data-act="cancel">取消</button><button type="submit" class="primary">保存</button></div>
    </form>`;
    const form = body.querySelector('form'), pv = body.querySelector('.sched-preview'), err = body.querySelector('.sched-error');
    const sync = () => {
      const fd = new FormData(form);
      f.text = fd.get('text') || '';
      if (fd.has('date')) f.date = fd.get('date');
      if (fd.has('time')) f.time = fd.get('time');
      if (fd.has('everyHours')) f.everyHours = fd.get('everyHours');
      if (f.kind === 'weekly') f.weekdays = fd.getAll('wd').map(Number);
      const [type, ...rest] = String(fd.get('target') || '').split(':');
      state.target = type ? { type, id: rest.join(':') } : null;
      const p = preview(); pv.textContent = p.text; pv.classList.toggle('bad', !p.ok);
    };
    form.addEventListener('input', sync); form.addEventListener('change', sync); sync();
    form.querySelectorAll('[data-kind]').forEach(b => b.addEventListener('click', () => { sync(); f.kind = b.dataset.kind; renderForm(body); }));
    form.querySelector('[data-act="cancel"]').addEventListener('click', close);
    form.addEventListener('submit', async e => {
      e.preventDefault(); sync(); err.textContent = '';
      if (!state.target) { err.textContent = '请选择要发给哪个会话或群聊'; return; }
      const btn = form.querySelector('button[type="submit"]'); btn.disabled = true; btn.textContent = '保存中…';
      const res = await ipcRenderer.invoke('scheduled-prompts:create', { target: state.target, text: f.text, spec: specInput() }).catch(error => ({ ok: false, error: error.message }));
      btn.disabled = false; btn.textContent = '保存';
      if (!res?.ok) { err.textContent = res?.error || '保存失败'; return; }
      toast(`已保存定时任务，下次运行：${res.task.nextRunText}`);
      f.text = '';
      state.tab = 'list'; state.page = 0; await refresh();
    });
    form.querySelector('textarea').focus();
  }

  function resultText(r) {
    if (!r) return '<span class="sched-muted">还没运行过</span>';
    const at = new Date(r.at);
    return `<span class="sched-st sched-st-${esc(r.status)}">${STATUS[r.status] || esc(r.status)}</span> <span class="sched-muted">${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}</span>${r.message && r.message !== STATUS[r.status] ? `<div class="sched-msg" title="${esc(r.message)}">${esc(r.message)}</div>` : ''}`;
  }

  function renderList(body) {
    const rows = state.tasks, pages = Math.max(1, Math.ceil(rows.length / PAGE));
    state.page = Math.min(state.page, pages - 1);
    const slice = rows.slice(state.page * PAGE, state.page * PAGE + PAGE);
    body.innerHTML = rows.length ? `<table class="sched-table"><thead><tr><th>发给</th><th>指令</th><th>频率</th><th>下次运行</th><th>上次结果</th><th></th></tr></thead><tbody>
      ${slice.map(t => `<tr data-id="${esc(t.id)}" class="${t.enabled ? '' : 'off'}">
        <td class="sched-target" title="${esc(t.target.title)}">${t.target.type === 'meeting' ? '群聊 · ' : ''}${esc(t.target.title)}</td>
        <td class="sched-cmd" title="${esc(t.text)}">${esc(t.text)}</td>
        <td>${esc(t.frequency)}</td><td>${esc(t.nextRunText)}${t.missedTotal ? `<div class="sched-muted">累计错过 ${t.missedTotal} 次</div>` : ''}${t.mergedTotal ? `<div class="sched-muted">忙时合并 ${t.mergedTotal} 次</div>` : ''}</td>
        <td class="sched-result">${resultText(t.lastResult)}</td>
        <td class="sched-ops">${t.done ? '' : `<button type="button" data-op="toggle">${t.enabled ? '暂停' : '启用'}</button>`}<button type="button" data-op="remove" class="danger">删除</button></td></tr>`).join('')}
      </tbody></table>
      ${pages > 1 ? `<div class="sched-pager"><button type="button" data-page="-1" ${state.page ? '' : 'disabled'}>上一页</button><span>${state.page + 1} / ${pages}</span><button type="button" data-page="1" ${state.page < pages - 1 ? '' : 'disabled'}>下一页</button></div>` : ''}`
      : `<div class="sched-empty">还没有定时任务。<br>在会话或群聊上右键选「定时发送…」，或点上面的「新建」。<p><button type="button" class="primary" data-go-new>新建定时任务</button></p></div>`;
    body.querySelector('[data-go-new]')?.addEventListener('click', () => { state.tab = 'new'; render(); });
    body.querySelectorAll('[data-page]').forEach(b => b.addEventListener('click', () => { state.page += Number(b.dataset.page); render(); }));
    body.querySelectorAll('[data-op]').forEach(b => b.addEventListener('click', async () => {
      const id = b.closest('tr').dataset.id, task = state.tasks.find(t => t.id === id);
      const res = b.dataset.op === 'remove'
        ? await ipcRenderer.invoke('scheduled-prompts:remove', { id })
        : await ipcRenderer.invoke('scheduled-prompts:update', { id, patch: { enabled: !task.enabled } });
      if (!res?.ok) toast(res?.error || '操作失败', 'error');
      await refresh();
    }));
  }

  async function refresh() {
    if (!state) return;
    const res = await ipcRenderer.invoke('scheduled-prompts:list');
    if (!state) return;
    state.tasks = res?.tasks || []; render();
  }

  ipcRenderer.on('scheduled-prompts:changed', (_e, tasks) => {
    if (!state || !Array.isArray(tasks)) return;
    state.tasks = tasks;
    if (state.tab === 'list') render(); else overlay?.querySelector('[data-tab="list"]') && (overlay.querySelector('[data-tab="list"]').textContent = `全部定时任务（${tasks.length}）`);
  });
  // 错过、没发出去：右下角一条可换行的小提示，停 12 秒，点「查看」打开列表；不弹模态框打断手上的事。
  // 开机时几条任务同时错过：叠在同一条提示里（最多 3 行，多的写「另有 N 条」），不互相覆盖。
  let noticeLines = [];
  function notice(message, level) {
    let el = document.getElementById('sched-notice');
    if (!el) { el = document.createElement('div'); el.id = 'sched-notice'; el.className = 'sched-notice'; document.body.appendChild(el); noticeLines = []; }
    noticeLines.push(message);
    el.classList.toggle('error', level === 'error' || el.classList.contains('error'));
    const shown = noticeLines.slice(-3), more = noticeLines.length - shown.length;
    el.innerHTML = `<span>${shown.map(esc).join('<br>')}${more ? `<br>另有 ${more} 条，点「查看」` : ''}</span><button type="button" data-view>查看</button><button type="button" data-x aria-label="关闭">×</button>`;
    const dismiss = () => { el.remove(); noticeLines = []; };
    el.querySelector('[data-view]').addEventListener('click', () => { dismiss(); void open({ tab: 'list' }); });
    el.querySelector('[data-x]').addEventListener('click', dismiss);
    clearTimeout(el._t); el._t = setTimeout(dismiss, 12000);
  }
  ipcRenderer.on('scheduled-prompts:notice', (_e, n) => { if (n?.message) notice(n.message, n.type === 'failed' ? 'error' : 'info'); });

  return { open, close };
}

module.exports = { createScheduledPromptsUi };
