'use strict';
// 每日固定提醒的小面板（2026-12-04）：助理页页头「每日提醒」和桌宠右键「每日提醒…」都打开它。
// 一条规则 = 时间 + 提醒内容 + 重复（每天 / 工作日 / 指定星期几）；到点桌宠冒泡（知道了 / 10 分钟后），同时发桌面通知。
// 数据在主进程桌宠提醒里（core/company-assistant/pet-reminders.js），这里只经 company-assistant:daily-* 读写。
const WEEK = [[1, '一'], [2, '二'], [3, '三'], [4, '四'], [5, '五'], [6, '六'], [0, '日']];
const PRESETS = [['daily', '每天', [0, 1, 2, 3, 4, 5, 6]], ['weekdays', '工作日', [1, 2, 3, 4, 5]], ['custom', '自选', null]];

function presetOf(days) {
  const key = (days || []).join(',');
  const hit = PRESETS.find(([, , d]) => d && d.join(',') === key);
  return hit ? hit[0] : 'custom';
}

// host：面板容器；call(channel, payload)：调用 company-assistant:<channel>，失败抛错；onClose：关面板。
function mountDailyPanel(host, { call, esc, showMessage, onClose = () => {}, now = () => Date.now() }) {
  let rules = [], max = 20, loading = true, loadError = '', editing = null, busy = '', formError = '';
  const blank = () => {
    const d = new Date(now() + 60 * 60 * 1000);
    return { id: '', title: '', time: String(d.getHours()).padStart(2, '0') + ':00', days: [1, 2, 3, 4, 5] };
  };

  function rowHtml(rule) {
    return `<li class="cad-row${rule.enabled ? '' : ' off'}" data-id="${esc(rule.id)}">
      <button type="button" class="cad-main" data-d="edit" title="点一下修改">
        <span class="cad-time">${esc(rule.time)}</span>
        <span class="cad-text"><b>${esc(rule.title)}</b><small>${esc(rule.repeatText)}${rule.enabled && rule.nextText ? ' · 下次 ' + esc(rule.nextText) : rule.enabled ? '' : ' · 已暂停'}</small></span>
      </button>
      <label class="cad-switch" title="${rule.enabled ? '暂停这条' : '恢复这条'}"><input type="checkbox" data-d="toggle"${rule.enabled ? ' checked' : ''}${busy ? ' disabled' : ''} aria-label="${rule.enabled ? '暂停' : '恢复'}：${esc(rule.title)}"><i></i></label>
      <button type="button" class="cad-del" data-d="remove" title="删掉这条" aria-label="删掉：${esc(rule.title)}"${busy ? ' disabled' : ''}>×</button>
    </li>`;
  }
  function formHtml() {
    const f = editing, preset = f.preset || presetOf(f.days);
    return `<form class="cad-form" data-slot="form" autocomplete="off">
      <div class="cad-line">
        <input type="time" class="cad-in cad-in-time" data-f="time" value="${esc(f.time)}" aria-label="提醒时间" required>
        <input type="text" class="cad-in cad-in-title" data-f="title" value="${esc(f.title)}" maxlength="80" placeholder="提醒我做什么，例如：写日报" aria-label="提醒内容">
      </div>
      <div class="cad-line cad-repeat" role="radiogroup" aria-label="重复">
        ${PRESETS.map(([k, label]) => `<button type="button" role="radio" class="cad-pill${preset === k ? ' on' : ''}" aria-checked="${preset === k}" data-d="preset" data-v="${k}">${label}</button>`).join('')}
        <span class="cad-week"${preset === 'custom' ? '' : ' hidden'}>${WEEK.map(([d, n]) => `<button type="button" class="cad-day${f.days.includes(d) ? ' on' : ''}" aria-pressed="${f.days.includes(d)}" data-d="day" data-v="${d}">${n}</button>`).join('')}</span>
      </div>
      ${formError ? `<p class="cad-err" role="alert">${esc(formError)}</p>` : ''}
      <div class="cad-line cad-actions">
        ${rules.length ? '<button type="button" class="ca-btn small" data-d="cancel">取消</button>' : ''}
        <button type="submit" class="ca-btn small primary" data-d="save"${busy === 'save' ? ' disabled' : ''}>${busy === 'save' ? '保存中…' : f.id ? '保存修改' : '添加'}</button>
      </div>
    </form>`;
  }
  function render() {
    const keepFocus = document.activeElement && host.contains(document.activeElement) ? document.activeElement.dataset.f : '';
    const list = loading ? '<p class="cad-dim">正在读取…</p>'
      : loadError ? `<p class="cad-err">${esc(loadError)} <button type="button" class="ca-link" data-d="reload">重试</button></p>`
        : rules.length ? `<ul class="cad-list">${rules.map(rowHtml).join('')}</ul>` : '<p class="cad-dim">还没有每日提醒。在下面写一条，比如「工作日 17:30 写日报」。</p>';
    host.innerHTML = `<div class="cad" role="dialog" aria-label="每日提醒">
      <div class="cad-head"><div><h3>每日提醒</h3><p>到点桌宠冒泡提醒，同时发桌面通知；Hub 没开时错过的，下次打开补最近一次。<span class="cad-i" title="「工作日」指周一到周五，不识别法定节假日和调休">ⓘ 工作日＝周一至周五，不含节假日调休</span></p></div>
        <button type="button" class="cad-x" data-d="close" title="关闭（Esc）" aria-label="关闭">×</button></div>
      ${list}
      ${editing ? formHtml() : !loading && !loadError ? `<button type="button" class="cad-add" data-d="new"${rules.length >= max ? ' disabled title="最多 ' + max + ' 条"' : ''}>＋ 新加一条</button>` : ''}
    </div>`;
    const focus = keepFocus && host.querySelector(`[data-f="${keepFocus}"]`);
    if (focus) focus.focus();
  }
  function readForm() {
    const form = host.querySelector('[data-slot="form"]');
    if (form && editing) { editing.title = form.querySelector('[data-f="title"]').value; editing.time = form.querySelector('[data-f="time"]').value; }
  }
  function apply(r) { rules = r.rules || []; max = r.max || max; }

  const gone = () => !host.isConnected;   // 面板已关：迟到的结果不再写界面
  async function load() {
    loading = true; loadError = ''; render();
    try { apply(await call('daily-reminders')); if (!rules.length && !editing) editing = blank(); }
    catch (error) { loadError = '没读到每日提醒：' + error.message; }
    if (gone()) return;
    loading = false; render();
    if (editing) host.querySelector('[data-f="title"]')?.focus();
  }
  async function save() {
    if (busy || !editing) return;   // 保存中再按回车 / 再点：不重复新建
    readForm();
    if (!editing.title.trim()) { formError = '写一下提醒我做什么'; render(); host.querySelector('[data-f="title"]')?.focus(); return; }
    if (!editing.days.length) { formError = '至少选一天'; render(); return; }
    busy = 'save'; formError = ''; render();
    try {
      const r = await call('daily-reminder-save', { id: editing.id || undefined, title: editing.title, time: editing.time, days: editing.days, enabled: editing.enabled !== false });
      apply(r); editing = null;
      showMessage?.(`已设好：${r.rule.repeatText} ${r.rule.time} 提醒「${r.rule.title}」`);
    } catch (error) { formError = '没保存上：' + error.message + '，改一下再点保存'; }
    busy = ''; if (!gone()) render();
  }
  async function rowAct(verb, id, input) {
    if (busy) { if (input) input.checked = !input.checked; return; }
    busy = verb; render();
    try {
      if (verb === 'toggle') apply(await call('daily-reminder-toggle', { id, enabled: input.checked }));
      if (verb === 'remove') { apply(await call('daily-reminder-remove', { id })); if (editing && editing.id === id) editing = null; showMessage?.('已删掉这条每日提醒'); }
    } catch (error) { showMessage?.('没改成：' + error.message); try { apply(await call('daily-reminders')); } catch (_) {} }
    busy = ''; if (!gone()) render();
  }

  host.onclick = event => {
    const b = event.target.closest('[data-d]');
    if (!b || b.disabled) return;
    const verb = b.dataset.d, row = b.closest('.cad-row'), id = row && row.dataset.id;
    if (verb === 'toggle') return;   // 交给 change
    event.preventDefault();
    if (verb === 'close') { onClose(); return; }
    if (verb === 'reload') { void load(); return; }
    if (verb === 'new') { editing = blank(); formError = ''; render(); host.querySelector('[data-f="title"]')?.focus(); return; }
    if (verb === 'cancel') { editing = null; formError = ''; render(); return; }
    if (verb === 'edit') { const r = rules.find(x => x.id === id); if (r) { editing = { ...r, days: r.days.slice() }; formError = ''; render(); host.querySelector('[data-f="title"]')?.focus(); } return; }
    if (verb === 'remove') { void rowAct('remove', id); return; }
    if (verb === 'preset') {
      readForm();
      const p = PRESETS.find(([k]) => k === b.dataset.v);
      editing.preset = p[0]; if (p[2]) editing.days = p[2].slice();
      render(); return;
    }
    if (verb === 'day') {
      readForm();
      const d = Number(b.dataset.v);
      editing.preset = 'custom';
      editing.days = editing.days.includes(d) ? editing.days.filter(x => x !== d) : [...editing.days, d].sort((x, y) => x - y);
      render(); return;
    }
    if (verb === 'save') { void save(); }
  };
  host.onchange = event => {
    const input = event.target.closest('[data-d="toggle"]');
    if (input) { const row = input.closest('.cad-row'); void rowAct('toggle', row.dataset.id, input); }
  };
  host.onsubmit = event => { event.preventDefault(); void save(); };
  void load();
  return { reload: load, debug: () => ({ rules, editing, busy, loading }) };
}

module.exports = { mountDailyPanel, presetOf };
