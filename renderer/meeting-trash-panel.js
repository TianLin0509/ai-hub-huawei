'use strict';

// 左侧「最近删除」（负责人 #1075 方案 A）：列出删除的群聊，恢复（放回原处，重启 Hub 后出现在左侧）或彻底删除。
// 2026-12-10 起侧栏批量删除的会话也收在这里（manifest.kind === 'session'，Issue #89）。
// 每个按钮点下立刻变「…中」，结果写在这一行和底部状态行里（恢复成功写明「重启 Hub 后会出现在左侧」），不让人以为没反应。

const escapeHtml = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function rowsHtml(items) {
  if (!items.length) return '<p class="meeting-trash-empty">最近没有删除的群聊或会话。</p>';
  return items.map(item => {
    const when = new Date(item.deletedAt).toLocaleString('zh-CN', { hour12: false });
    // 人数按成员名单算，名字只列有标题的（负责人 #1099 P2）。
    const count = (item.members || []).length;
    const members = (item.members || []).map(m => m.title).filter(Boolean);
    const isSession = item.kind === 'session';
    const who = isSession ? '会话' : !count ? '群聊 · 无成员记录' : `群聊 · ${count} 位成员` + (members.length ? `（${members.slice(0, 4).join('、')}${count > Math.min(4, members.length) ? ' 等' : ''}）` : '');
    const name = item.title || (isSession ? '未命名会话' : '未命名群聊');
    return `<div class="meeting-trash-row" data-trash-id="${escapeHtml(item.id)}" data-trash-kind="${isSession ? 'session' : 'meeting'}">`
      + `<div class="meeting-trash-main"><strong data-i18n-skip>${escapeHtml(name)}</strong>`
      + `<small>${escapeHtml(when)} 删除 · ${escapeHtml(who)} · ${item.daysLeft} 天后彻底清除</small>`
      + `<small class="meeting-trash-result" role="status"></small></div>`
      + `<button type="button" class="hub-button hub-button-primary" data-trash-restore="${escapeHtml(item.id)}">恢复</button>`
      + `<button type="button" class="hub-button" data-trash-purge="${escapeHtml(item.id)}" data-trash-title="${escapeHtml(name)}">彻底删除</button></div>`;
  }).join('');
}

function restoreOutcome(result) {
  if (result && result.ok) return { ok: true, text: result.note || (result.live === false ? '已恢复，重启 Hub 后会出现在左侧。' : '已恢复，已回到左侧。') };
  return { ok: false, text: result?.message || '恢复没有完成，回收记录还在，可以再试一次。' };
}

function open({ document, ipcRenderer, confirm = (m, o) => require('./ui-feedback').confirmHubAction(m, { document, ...o }) }) {
  const dialog = document.createElement('dialog');
  dialog.className = 'hub-dialog meeting-trash-dialog';
  dialog.setAttribute('aria-label', '最近删除');
  dialog.innerHTML = '<h2>最近删除</h2><p class="hub-dialog-body">删除的群聊和会话保留 30 天，恢复后会直接回到左侧列表。</p>'
    + '<div class="meeting-trash-list"><p class="meeting-trash-empty">正在读取…</p></div>'
    + '<p class="meeting-trash-status" role="status"></p><footer class="hub-dialog-actions"><button type="button" class="hub-button" data-trash-close>关闭</button></footer>';
  const list = dialog.querySelector('.meeting-trash-list');
  const status = dialog.querySelector('.meeting-trash-status');
  const paint = async () => {
    const res = await ipcRenderer.invoke('meeting-trash:list').catch(error => ({ ok: false, message: error.message, items: [] }));
    list.innerHTML = res?.ok ? rowsHtml(res.items || []) : `<p class="meeting-trash-empty">读不到「最近删除」：${escapeHtml(res?.message || '')}</p>`;
  };
  dialog.addEventListener('click', async event => {
    const target = event.target;
    if (target.closest?.('[data-trash-close]')) { dialog.close(); dialog.remove(); return; }
    const restore = target.closest?.('[data-trash-restore]');
    const purge = target.closest?.('[data-trash-purge]');
    const button = restore || purge;
    if (!button || button.disabled) return;
    const row = button.closest('.meeting-trash-row');
    const result = row?.querySelector('.meeting-trash-result');
    const id = button.getAttribute(restore ? 'data-trash-restore' : 'data-trash-purge');
    if (purge) {
      let ok = false;
      try { ok = await confirm('彻底删除后不能再恢复。', { title: `彻底删除「${button.getAttribute('data-trash-title') || '这一项'}」？`, danger: true, acceptLabel: '彻底删除', cancelLabel: '取消' }); }
      catch (error) { if (result) result.textContent = '确认框没有打开（' + (error?.message || error) + '），什么都没删。'; return; }
      if (!ok) return;
    }
    row.querySelectorAll('button').forEach(b => { b.disabled = true; });
    button.textContent = restore ? '正在恢复…' : '正在删除…';
    const res = await ipcRenderer.invoke(restore ? 'meeting-trash:restore' : 'meeting-trash:purge', id).catch(error => ({ ok: false, message: error.message }));
    const outcome = restore ? restoreOutcome(res) : res?.ok ? { ok: true, text: '已彻底删除。' } : { ok: false, text: res?.message || '彻底删除没有完成，可以再试一次。' };
    status.textContent = outcome.text;
    if (outcome.ok) { row.classList.add('is-done'); if (result) result.textContent = outcome.text; button.textContent = restore ? '已恢复' : '已删除'; return; }
    if (result) result.textContent = outcome.text;
    row.querySelectorAll('button').forEach(b => { b.disabled = false; });
    button.textContent = restore ? '重试恢复' : '重试';
  });
  dialog.addEventListener('cancel', () => dialog.remove());
  document.body.appendChild(dialog);
  dialog.showModal();
  void paint();
  return dialog;
}

module.exports = { rowsHtml, restoreOutcome, open };
