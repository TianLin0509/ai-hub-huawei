'use strict';
// 定时发送对话框（Issue #18 #27）：「新建」和「全部定时任务」两个页签，一个页签一屏，列表按页翻。
// 12-17：列表每行可「编辑」（改指令、时间、频率，复用新建表单）；每天/每周一天可设多个时刻。
// 入口：会话或群聊右键「定时发送…」（预选这个目标）、设置菜单「⏰ 定时发送任务」（直接看列表）。
// 时间计算和主进程同一份（core/scheduled-prompts.js），界面上看到的「下次运行」就是到时真正发送的时间。
const sp = require('../core/scheduled-prompts');

const PAGE = 7;
const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
const STATUS = { sent: '已发送', waiting: '等空闲', sending: '发送中', retrying: '重试中', failed: '失败', missed: '错过', skipped: '跳过', interrupted: '结果不明' };
const pad = n => String(n).padStart(2, '0');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function createScheduledPromptsUi({ document, ipcRenderer, toast = () => {} }) {
  let overlay = null, state = null;

  function close() { overlay?.remove(); overlay = null; state = null; document.removeEventListener('keydown', onKey, true); }
  function onKey(e) { if (e.key === 'Escape' && overlay) { e.preventDefault(); e.stopPropagation(); close(); } }

  function blankForm() {
    const now = new Date(Date.now() + 5 * 60000);
    return { kind: 'once', date: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`, times: [`${pad(now.getHours())}:${pad(now.getMinutes())}`],
      weekdays: [1, 2, 3, 4, 5], everyHours: 2, everyMinutes: 30, text: '' };
  }
  // 编辑：把已有任务摊回表单；没动过的频率保存时不重发（「每隔 N 小时 / 分钟」重发会把起点挪到现在）。
  function formFromTask(t) {
    const f = blankForm(), s = t.spec || {};
    f.kind = s.kind || 'once'; f.text = t.text || '';
    if (s.kind === 'once') { const d = new Date(s.at); f.date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; f.times = [`${pad(d.getHours())}:${pad(d.getMinutes())}`]; }
    if (s.kind === 'daily' || s.kind === 'weekly') f.times = [...sp.specTimes(s)];
    if (s.kind === 'weekly') f.weekdays = [...s.weekdays];
    if (s.kind === 'interval') f.everyHours = s.everyHours;
    if (s.kind === 'minutes') f.everyMinutes = s.everyMinutes;
    return f;
  }

  // 编辑和新建各用各的草稿：进编辑前的新建表单（含预选的发送对象）原样留着，退出编辑就换回来。
  function endEdit() { if (!state?.edit) return; state.form = state.edit.draft; state.edit = null; }

  async function open({ target = null, tab = 'new' } = {}) {
    close();
    state = { tab, page: 0, tasks: [], targets: [], target, edit: null, form: blankForm() };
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
    overlay.querySelectorAll('[data-tab]').forEach(b => b.addEventListener('click', () => {
      if (b.dataset.tab === state.tab) return; // 点当前页签（含编辑中的「编辑」）不动，免得清掉没保存的修改
      endEdit(); state.tab = b.dataset.tab; render();
    }));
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
      if (b.dataset.tab === 'new') b.textContent = state.edit ? '编辑' : '新建';
    });
    const body = overlay.querySelector('.sched-body');
    if (state.tab === 'new') renderForm(body); else renderList(body);
  }

  function preview() {
    const e = state.edit;
    if (e && JSON.stringify(specInput()) === e.specKey) {
      if (e.done) return { ok: true, text: '这条任务已结束（结果见列表「上次结果」）；只改指令不会再发，改到以后的时间会重新启用' };
      if (!e.enabled) return { ok: true, text: `已暂停（${e.frequency}），保存后仍暂停` };
      return { ok: true, text: `下次运行：${e.nextRunText}（${e.frequency}，时间没改）` };
    }
    try {
      const spec = sp.normalizeSpec(specInput(), Date.now());
      return { ok: true, text: `下次运行：${sp.fmtTime(sp.nextRun(spec, Date.now()))}${spec.kind === 'once' ? '，只发这一次' : `（${sp.describeSpec(spec)}）`}` };
    } catch (error) { return { ok: false, text: error.message }; }
  }
  function specInput() {
    const f = state.form;
    if (f.kind === 'once') return { kind: f.kind, date: f.date, time: f.times[0] };
    if (f.kind === 'interval') return { kind: f.kind, everyHours: Number(f.everyHours) };
    if (f.kind === 'minutes') return { kind: f.kind, everyMinutes: Number(f.everyMinutes) };
    const s = { kind: f.kind, time: f.times[0], times: [...f.times] };
    if (f.kind === 'weekly') s.weekdays = [...f.weekdays].sort();
    return s;
  }
  const MAX_TIMES = sp.MAX_TIMES || 12;
  function timeInputs(f) {
    if (f.kind === 'once') return `<input type="time" name="time" value="${esc(f.times[0])}">`;
    const many = f.times.length > 1;
    return `<span class="sched-times">${f.times.map((v, i) => `<span class="sched-time"><input type="time" name="time" value="${esc(v)}" aria-label="第 ${i + 1} 个时刻">${many ? `<button type="button" class="sched-time-x" data-time-x="${i}" aria-label="删掉这个时刻" title="删掉这个时刻">×</button>` : ''}</span>`).join('')}${f.times.length < MAX_TIMES ? '<button type="button" class="sched-time-add" data-time-add title="一天里再加一个发送时刻">＋ 时刻</button>' : ''}</span>`;
  }

  function renderForm(body) {
    const f = state.form, editing = state.edit, tg = editing ? editing.target : state.target, sel = tg ? `${tg.type}:${tg.id}` : '';
    const gone = editing && !state.targets.some(x => x.type === tg.type && x.id === tg.id);
    const opts = (gone ? `<option value="${esc(sel)}" selected>${tg.type === 'meeting' ? '群聊 · ' : ''}${esc(tg.title)}（找不到了，到点会跳过）</option>` : '') + state.targets.map(x => `<option value="${esc(x.type + ':' + x.id)}" ${x.type + ':' + x.id === sel ? 'selected' : ''}>${x.type === 'meeting' ? '群聊 · ' : ''}${esc(x.title)}${x.open ? '' : '（休眠，到点自动恢复）'}</option>`).join('');
    body.innerHTML = `<form class="sched-form">
      <label class="sched-row"><span>发给</span><select name="target" ${editing ? 'disabled title="改发送对象请删掉重建"' : ''}>${state.targets.length || gone ? (sel ? '' : '<option value="">选择一个会话或群聊</option>') + opts : '<option value="">还没有可以接收指令的 AI 会话，先新建一个</option>'}</select></label>
      <label class="sched-row sched-text"><span>指令内容</span><textarea name="text" rows="4" maxlength="8000" placeholder="到点原样发给会话，例如：汇总今天的进展写进日报；也可以是 /compact 这类命令">${esc(f.text)}</textarea></label>
      <div class="sched-row"><span>频率</span><div class="sched-kinds" role="radiogroup">
        ${Object.entries({ once: '一次', daily: '每天', weekly: '每周', interval: '每隔 N 小时', minutes: '每隔 N 分钟' }).map(([k, v]) => `<button type="button" role="radio" data-kind="${k}" aria-checked="${f.kind === k}" class="${f.kind === k ? 'active' : ''}">${v}</button>`).join('')}
      </div></div>
      <div class="sched-row"><span>时间</span><div class="sched-when">
        ${f.kind === 'once' ? `<input type="date" name="date" value="${esc(f.date)}"> ` : ''}
        ${f.kind === 'weekly' ? `<span class="sched-week">${WEEK.map((d, i) => `<label><input type="checkbox" name="wd" value="${i}" ${f.weekdays.includes(i) ? 'checked' : ''}>${d}</label>`).join('')}</span>` : ''}
        ${f.kind === 'interval' ? `每隔 <input type="number" name="everyHours" min="1" max="168" step="1" value="${esc(f.everyHours)}"> 小时，${state.edit ? '改了间隔才从保存时重新算起' : '从保存时算起'}` : f.kind === 'minutes' ? `每隔 <input type="number" name="everyMinutes" min="${sp.MIN_MINUTES}" max="${sp.MAX_MINUTES}" step="1" value="${esc(f.everyMinutes)}"> 分钟，${state.edit ? '改了间隔才从保存时重新算起' : '从保存时算起'}` : timeInputs(f)}
      </div></div>
      <p class="sched-preview"></p>
      <p class="sched-note">会话正在回答时，等这一轮结束再发；会话休眠时自动恢复再发。Hub 没开着时错过的不补发，重新打开后提示错过几次，按下一次时间继续。${f.kind === 'minutes' ? '上一次还没跑完，这次就跳过；电脑睡眠醒来只补一次。间隔越短，消耗的额度越多。' : ''}</p>
      <p class="sched-error" role="alert"></p>
      <div class="sched-actions"><button type="button" data-act="cancel">取消</button><button type="submit" class="primary">保存</button></div>
    </form>`;
    const form = body.querySelector('form'), pv = body.querySelector('.sched-preview'), err = body.querySelector('.sched-error');
    const sync = () => {
      const fd = new FormData(form);
      f.text = fd.get('text') || '';
      if (fd.has('date')) f.date = fd.get('date');
      if (fd.has('time')) {
        // 原生时间控件也接受 HH:mm:00。仅去掉全零秒，非零秒仍按分钟精度拒绝，不提前发送。
        const ts = fd.getAll('time').map(v => String(v).replace(/^(\d{2}:\d{2}):00(?:\.0{1,3})?$/, '$1'));
        f.times = f.kind === 'once' ? [ts[0], ...f.times.slice(1)] : ts;
      }
      if (fd.has('everyHours')) f.everyHours = fd.get('everyHours');
      if (fd.has('everyMinutes')) f.everyMinutes = fd.get('everyMinutes');
      if (f.kind === 'weekly') f.weekdays = fd.getAll('wd').map(Number);
      if (!editing) { const [type, ...rest] = String(fd.get('target') || '').split(':'); state.target = type ? { type, id: rest.join(':') } : null; }
      if (err.textContent && err.textContent === pv.textContent) err.textContent = '';
      const p = preview(); pv.textContent = p.text; pv.classList.toggle('bad', !p.ok);
    };
    form.addEventListener('input', sync); form.addEventListener('change', sync); sync();
    form.querySelectorAll('[data-kind]').forEach(b => b.addEventListener('click', () => { sync(); f.kind = b.dataset.kind; renderForm(body); }));
    form.querySelector('[data-time-add]')?.addEventListener('click', () => {
      sync(); const last = f.times[f.times.length - 1] || '09:00', h = (Number(last.slice(0, 2)) + 1) % 24;
      f.times.push(`${pad(h)}:${last.slice(3, 5) || '00'}`); renderForm(body);
      const ins = body.querySelectorAll('input[name="time"]'); ins[ins.length - 1]?.focus();
    });
    form.querySelectorAll('[data-time-x]').forEach(b => b.addEventListener('click', () => { sync(); f.times.splice(Number(b.dataset.timeX), 1); renderForm(body); }));
    form.querySelector('[data-act="cancel"]').addEventListener('click', () => { if (editing) { endEdit(); state.tab = 'list'; render(); } else close(); });
    form.addEventListener('submit', async e => {
      e.preventDefault(); sync(); err.textContent = '';
      if (!editing && !state.target) { err.textContent = '请选择要发给哪个会话或群聊'; return; }
      const btn = form.querySelector('button[type="submit"]'); btn.disabled = true; btn.textContent = '保存中…';
      let req;
      if (editing) {
        const patch = { text: f.text };
        if (JSON.stringify(specInput()) !== editing.specKey) patch.spec = specInput();
        if (editing.done && patch.spec) patch.enabled = true; // 已跑完的任务改了时间：重新启用
        req = ipcRenderer.invoke('scheduled-prompts:update', { id: editing.id, patch });
      } else req = ipcRenderer.invoke('scheduled-prompts:create', { target: state.target, text: f.text, spec: specInput() });
      const res = await req.catch(error => ({ ok: false, error: error.message }));
      if (!state) return; // 保存途中关了对话框
      btn.disabled = false; btn.textContent = '保存';
      if (!res?.ok) { err.textContent = res?.error || '保存失败'; return; }
      toast(editing ? `已保存修改${res.task.enabled ? `，下次运行：${res.task.nextRunText}` : res.task.done ? '（这条任务已结束，不会再发）' : '（任务仍暂停）'}` : `已保存定时任务，下次运行：${res.task.nextRunText}`);
      if (editing) endEdit(); else f.text = '';
      state.tab = 'list'; if (!editing) state.page = 0; await refresh();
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
        <td><div class="sched-freq" title="${esc(t.frequency)}">${esc(t.frequency)}</div></td><td>${esc(t.nextRunText)}${t.missedTotal ? `<div class="sched-muted">累计错过 ${t.missedTotal} 次</div>` : ''}${t.mergedTotal ? `<div class="sched-muted">忙时合并 ${t.mergedTotal} 次</div>` : ''}${t.skippedTotal ? `<div class="sched-muted">跳过 ${t.skippedTotal} 次</div>` : ''}</td>
        <td class="sched-result">${resultText(t.lastResult)}</td>
        <td class="sched-ops"><button type="button" data-op="edit">编辑</button>${t.done ? '' : `<button type="button" data-op="toggle">${t.enabled ? '暂停' : '启用'}</button>`}<button type="button" data-op="remove" class="danger">删除</button></td></tr>`).join('')}
      </tbody></table>
      ${pages > 1 ? `<div class="sched-pager"><button type="button" data-page="-1" ${state.page ? '' : 'disabled'}>上一页</button><span>${state.page + 1} / ${pages}</span><button type="button" data-page="1" ${state.page < pages - 1 ? '' : 'disabled'}>下一页</button></div>` : ''}`
      : `<div class="sched-empty">还没有定时任务。<br>在会话或群聊上右键选「定时发送…」，或点上面的「新建」。<p><button type="button" class="primary" data-go-new>新建定时任务</button></p></div>`;
    body.querySelector('[data-go-new]')?.addEventListener('click', () => { state.tab = 'new'; render(); });
    body.querySelectorAll('[data-page]').forEach(b => b.addEventListener('click', () => { state.page += Number(b.dataset.page); render(); }));
    body.querySelectorAll('[data-op]').forEach(b => b.addEventListener('click', async () => {
      const id = b.closest('tr').dataset.id, task = state.tasks.find(t => t.id === id);
      if (!task) return;
      if (b.dataset.op === 'edit') {
        const draft = state.edit ? state.edit.draft : state.form;
        state.form = formFromTask(task);
        state.edit = { id, draft, target: { ...task.target }, done: !!task.done, enabled: !!task.enabled, nextRunText: task.nextRunText, frequency: task.frequency, specKey: JSON.stringify(specInput()) };
        state.tab = 'new'; render(); return;
      }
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
