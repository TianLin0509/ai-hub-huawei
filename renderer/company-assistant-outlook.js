'use strict';
// 助理页的本机 Outlook 邮件界面（2026-12-10，用户 12-09 拍板 A+B）：
//   1. 回答下方的「邮件出处卡」：[归档库] 日期 发件人 · 《主题》 · 📎N，两个按钮「在 Outlook 打开原邮件」「提取附件」；
//   2. 回答底栏「✉️ 生成 Outlook 草稿」（只弹草稿窗，由用户核对收件人亲手发送）；
//   3. 顶栏「✉️ 搜全量邮件」抽屉：不调模型，关键词 / 发件人 / 时间段回车即查；关闭抽屉清空 DOM 与内存。
// 一个 Tab 一屏：结果每页 8 条，翻页不滚动；绝不没有响应：点了立刻变「…中」，搜索中显示已用秒数，终态给原因。
const PAGE_SIZE = 8;
const MAIL_ICON = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="5.5" width="17" height="13" rx="2"/><path d="m4 7 8 6 8-6"/></svg>';

const day = iso => { const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(iso || '')); return m ? m[1] : '日期未知'; };
const cardLabel = c => `邮件 · ${c.sender || '发件人未知'} · ${c.subject || '（无主题）'}`;
const sizeText = bytes => {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024 * 1024) return (n / (1024 * 1024 * 1024)).toFixed(1) + ' GB';
  if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n ? n + ' B' : '';
};

function mailCardsHtml(chat, esc) {
  const cards = Array.isArray(chat?.mailCards) ? chat.mailCards : [];
  if (!cards.length) return '';
  const rows = cards.map(c => `<div class="ca-mail-card" data-mail-card="${esc(c.id)}">
    <span class="ca-mail-store">[${esc(c.store || '邮箱')}]</span><span class="ca-mail-date">${esc(day(c.at))}</span>
    <span class="ca-mail-main" title="${esc(c.subject)}">${esc(c.sender)} · 《${esc(c.subject)}》${c.attachments ? ` · 📎${Number(c.attachments)}` : ''}</span>
    <span class="ca-mail-acts"><button type="button" class="ca-link" data-ca="outlook-open:${esc(chat.id)}|${esc(c.id)}">在 Outlook 打开原邮件</button>${c.attachments ? `<button type="button" class="ca-link" data-ca="outlook-extract:${esc(chat.id)}|${esc(c.id)}">提取附件</button>` : ''}</span></div>`).join('');
  return `<div class="ca-mail-cards" aria-label="邮件出处">${rows}</div>`;
}

function mountConfirmHtml(unmounted, esc) {
  const list = Array.isArray(unmounted) ? unmounted : [];
  if (!list.length) return '';
  const rows = list.map(f => {
    const sz = sizeText(f.size);
    return `<li><label class="cao-mount-item"><input type="checkbox" data-cao-pst value="${esc(f.path)}" checked><span class="cao-mount-path" title="${esc(f.path)}">${esc(f.path)}</span>${sz ? `<span class="cao-muted">(${esc(sz)})</span>` : ''}</label></li>`;
  }).join('');
  return `<div class="cao-mount-confirm" data-cao-mount-confirm>
    <div class="cao-mount-head"><b>确认将以下 ${list.length} 个历史归档（.pst）挂入本机 Outlook？</b>
      <span class="cao-muted">只把已有文件加入 Outlook 侧栏并纳入检索，不动邮件；如归档加密，Outlook 可能弹出密码框。</span></div>
    <ul class="cao-mount-list">${rows}</ul>
    <div class="cao-mount-acts"><button type="button" class="ca-btn primary small" data-cao="mount-confirm">确认纳入</button><button type="button" class="ca-btn small" data-cao="mount-cancel">取消</button></div></div>`;
}

function draftFootHtml(chat, esc, enabled) {
  if (!enabled || chat?.state !== 'done' || !String(chat?.a || '').trim()) return '';
  return `<div class="ca-mail-foot"><button type="button" class="ca-link" data-ca="outlook-draft:${esc(chat.id)}" title="把这条回答（含表格）生成一封 Outlook 草稿，收件人由你填、你自己发送"><i class="ca-mail-ico" aria-hidden="true"></i>生成 Outlook 草稿</button></div>`;
}

// 正文里的 [olm:…] 标签文字：用这一问的出处卡换成「邮件 · 发件人 · 主题」。
function mailLabelOf(chat, id) {
  const c = (chat?.mailCards || []).find(x => x.id === id);
  return c ? cardLabel(c) : '';
}

function findCard(chats, arg) {
  const [chatId, cardId] = String(arg || '').split('|');
  const chat = (chats || []).find(c => c.id === chatId);
  return (chat?.mailCards || []).find(c => c.id === cardId) || null;
}

// 按钮点下立刻变「…中」，结束恢复；失败交给 showMessage 说人话。
async function busy(button, label, fn, showMessage) {
  const old = button ? button.textContent : '';
  if (button) { button.disabled = true; button.textContent = label; }
  try { return await fn(); } catch (error) { showMessage?.(error.message); return null; }
  finally { if (button && button.isConnected) { button.disabled = false; button.textContent = old; } }
}

async function cardAction(verb, arg, button, { chats, call, showMessage }) {
  const card = findCard(chats, arg);
  if (!card && verb !== 'outlook-draft') { showMessage?.('找不到这封邮件的出处，请重新搜索'); return; }
  if (verb === 'outlook-open') return busy(button, '正在打开…', async () => { await call('outlook-open', card); showMessage?.('已在 Outlook 打开这封邮件'); }, showMessage);
  if (verb === 'outlook-extract') return busy(button, '正在提取…', async () => {
    const r = await call('outlook-extract', card);
    showMessage?.(r.summary || (r.saved?.length ? `已提取 ${r.saved.length} 个附件到：${r.dir}` : '这封邮件没有可提取的文档附件'));
  }, showMessage);
  if (verb === 'outlook-draft') return busy(button, '正在生成草稿…', async () => { await call('outlook-draft', { chatId: arg }); showMessage?.('草稿已在 Outlook 打开，请核对收件人后自己发送'); }, showMessage);
}

// ---- 抽屉 ----
function mountOutlookDrawer(host, { call, esc, showMessage, onClose, sendToChat }) {
  const state = { status: null, items: [], page: 0, result: null, searching: false, startedAt: 0, error: '', timer: null, closed: false, mountConfirm: false };
  host.innerHTML = `<div class="cao-drawer" role="dialog" aria-label="历史邮件快搜">
    <div class="cao-head"><div><h3>${MAIL_ICON} 历史邮件快搜</h3><p>只读查本机 Outlook 的主邮箱和历史归档，不调模型、不改邮件。</p></div>
      <button type="button" class="ca-btn small" data-cao="close" aria-label="关闭">关闭</button></div>
    <div class="cao-badges" data-cao-slot="badges"><span class="cao-muted">正在识别本机邮箱和归档…</span></div>
    <div data-cao-slot="mount"></div>
    <div data-cao-slot="body"></div></div>`;
  const $ = sel => host.querySelector(sel);
  const stopTimer = () => { if (state.timer) { clearInterval(state.timer); state.timer = null; } };

  function badgesHtml() {
    const s = state.status;
    if (!s) return '<span class="cao-muted">正在识别本机邮箱和归档…</span>';
    if (s.available === false) return `<span class="cao-warn">${esc(s.reason || '本机没有经典版 Outlook')}</span>`;
    if (!s.consent) return '';
    const parts = (s.badges || []).map(b => `<span class="cao-badge${b.startsWith('⚠') ? ' warn' : ''}">${esc(b)}</span>`);
    if (s.error) parts.push(`<span class="cao-warn">${esc(s.error)}</span>`);
    if ((s.unmounted || []).length) parts.push(`<span class="cao-badge add">发现 ${s.unmounted.length} 个未挂载历史归档<button type="button" class="ca-link" data-cao="mount">一键纳入检索</button></span>`);
    return parts.join('') || '<span class="cao-muted">没有识别到邮箱</span>';
  }
  function consentHtml(disabled) {
    return `<div class="cao-consent"><b>${disabled ? '本机邮件检索已关闭' : '第一次使用，需要你允许一次'}</b>
      <p>只在本机读取 Outlook 里的主邮箱和已挂载的历史归档：不移动、不删除、不发送、不改已读状态；数据不出本机（送进会话时只交给当前会话的模型）。允许后一直有效，随时可在这里关闭。</p>
      <button type="button" class="ca-btn primary" data-cao="allow">${disabled ? '重新打开' : '允许'}</button></div>`;
  }
  function resultHtml() {
    const r = state.result;
    if (state.searching) return `<p class="cao-status run">正在搜索… 已用 <span data-cao-since>${Math.floor((Date.now() - state.startedAt) / 1000)}</span> 秒（归档多时首次约 5–20 秒）</p>`;
    if (state.error) return `<p class="cao-status err">${esc(state.error)}</p>`;
    if (!r) return '<p class="cao-status">输入关键词、发件人或时间段，回车即查（只按主题和发件人匹配）。</p>';
    const pages = Math.max(1, Math.ceil(r.items.length / PAGE_SIZE));
    const page = Math.min(state.page, pages - 1);
    const rows = r.items.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE).map(c => `<li class="cao-row">
      <span class="cao-row-main" title="${esc(c.subject)}"><span class="ca-mail-store">[${esc(c.store)}]</span> ${esc(day(c.at))} ${esc(c.sender)} · 《${esc(c.subject)}》${c.attachments ? ` · 📎${Number(c.attachments)}` : ''}</span>
      <span class="cao-row-acts"><button type="button" class="ca-link" data-cao="open:${esc(c.id)}">打开原件</button>${c.attachments ? `<button type="button" class="ca-link" data-cao="extract:${esc(c.id)}">提取附件</button>` : ''}<button type="button" class="ca-link" data-cao="chat:${esc(c.id)}">送进会话让 AI 总结</button></span></li>`).join('');
    const notes = [`命中 ${r.total} 封${r.total > r.items.length ? `，列出最新 ${r.items.length} 封` : ''}；扫了 ${r.storeCount} 个库 ${r.scanned} 封，用时 ${(r.elapsedMs / 1000).toFixed(1)} 秒`];
    if (r.budgetTruncated || (r.truncated && !r.capTruncated)) notes.push('⚠ 超时截断，还有归档没扫完，请缩小时间段');
    if (r.capTruncated) notes.push(`⚠ 命中太多，只在最新 ${r.cap || 2000} 条里排序，请缩小时间段或加发件人`);
    if ((r.skipped || []).length) notes.push(`⚠ ${r.skipped.join('、')} 加密或异常，已跳过`);
    return `<p class="cao-status ok">${esc(notes.join('；'))}</p>${rows ? `<ul class="cao-list">${rows}</ul>` : '<p class="cao-muted">没有命中，换个关键词或放宽时间段试试。</p>'}
      ${pages > 1 ? `<div class="cao-pager"><button type="button" class="ca-btn small" data-cao="prev"${page === 0 ? ' disabled' : ''}>上一页</button><span>${page + 1} / ${pages}</span><button type="button" class="ca-btn small" data-cao="next"${page >= pages - 1 ? ' disabled' : ''}>下一页</button></div>` : ''}`;
  }
  function render() {
    if (state.closed) return;
    $('[data-cao-slot="badges"]').innerHTML = badgesHtml();
    const s = state.status, body = $('[data-cao-slot="body"]'), mountSlot = $('[data-cao-slot="mount"]');
    if (mountSlot) mountSlot.innerHTML = state.mountConfirm && s?.consent && !s?.disabled ? mountConfirmHtml(s.unmounted, esc) : '';
    if (!s || s.available === false) { body.innerHTML = ''; return; }
    if (!s.consent || s.disabled) { body.innerHTML = consentHtml(s.disabled); return; }
    if (!body.querySelector('.cao-form')) {
      body.innerHTML = `<form class="cao-form" data-cao-form>
        <input class="ca-input" name="keyword" placeholder="关键词（主题或发件人）" aria-label="关键词">
        <input class="ca-input" name="sender" placeholder="发件人" aria-label="发件人">
        <input class="ca-input" type="date" name="from" aria-label="开始日期"><span class="cao-muted">至</span><input class="ca-input" type="date" name="to" aria-label="结束日期">
        <button type="submit" class="ca-btn primary">搜索</button></form>
        <div data-cao-slot="result"></div>
        <div class="cao-foot"><button type="button" class="ca-link" data-cao="disable">关闭本机邮件检索</button></div>`;
      body.querySelector('[data-cao-form]').addEventListener('submit', event => { event.preventDefault(); void search(); });
      // 输入框里回车即查（日期框里回车也算）。
      body.querySelector('[data-cao-form]').addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing && event.target.matches('input')) { event.preventDefault(); void search(); } });
    }
    body.querySelector('[data-cao-slot="result"]').innerHTML = resultHtml();
  }
  async function loadStatus(discover = true) {
    try { state.status = await call('outlook-status', { discover }); } catch (error) { state.status = { available: true, consent: true, error: error.message, badges: [] }; }
    render();
  }
  async function search() {
    const form = host.querySelector('[data-cao-form]');
    if (!form || state.searching) return;
    const q = Object.fromEntries(['keyword', 'sender', 'from', 'to'].map(k => [k, String(form.elements[k].value || '').trim()]));
    if (!q.keyword && !q.sender && !q.from && !q.to) { state.error = '至少填一个条件：关键词、发件人或时间段'; state.result = null; render(); return; }
    state.searching = true; state.error = ''; state.startedAt = Date.now(); state.page = 0;
    const button = form.querySelector('button[type="submit"]'); button.disabled = true; button.textContent = '搜索中…';
    stopTimer();
    state.timer = setInterval(() => { const el = host.querySelector('[data-cao-since]'); if (el) el.textContent = String(Math.floor((Date.now() - state.startedAt) / 1000)); }, 1000);
    render();
    try { state.result = await call('outlook-search', q); } catch (error) { state.result = null; state.error = '没搜成：' + error.message; }
    finally { stopTimer(); state.searching = false; if (button.isConnected) { button.disabled = false; button.textContent = '搜索'; } }
    render();
  }
  const itemOf = id => (state.result?.items || []).find(c => c.id === id);
  host.addEventListener('click', async event => {
    const button = event.target.closest('[data-cao]');
    if (!button || !host.contains(button)) return;
    const [verb, arg] = String(button.dataset.cao).split(/:(.*)/s);
    if (verb === 'close') { close(); return; }
    if (verb === 'prev' || verb === 'next') { state.page += verb === 'next' ? 1 : -1; render(); return; }
    if (verb === 'allow') { await busy(button, '正在打开…', async () => { await call('outlook-consent', { allow: true }); await loadStatus(true); }, showMessage); return; }
    if (verb === 'disable') { await busy(button, '正在关闭…', async () => { await call('outlook-consent', { allow: false }); state.result = null; state.mountConfirm = false; await loadStatus(false); }, showMessage); return; }
    if (verb === 'mount') {
      state.mountConfirm = !state.mountConfirm;
      render();
      return;
    }
    if (verb === 'mount-cancel') {
      state.mountConfirm = false;
      render();
      return;
    }
    if (verb === 'mount-confirm') {
      const paths = [...host.querySelectorAll('input[data-cao-pst]:checked')].map(el => String(el.value || '')).filter(Boolean);
      if (!paths.length) { showMessage?.('请至少勾选一个 .pst 历史归档文件'); return; }
      await busy(button, '正在纳入…', async () => {
        const r = await call('outlook-mount', { paths });
        state.mountConfirm = false;
        showMessage?.(`已纳入 ${r.mounted.length} 个归档${r.failed.length ? `，${r.failed.length} 个没纳入（文件不存在或打不开）` : ''}`);
        await loadStatus(true);
      }, showMessage);
      return;
    }
    const item = itemOf(arg);
    if (!item) return;
    if (verb === 'open') await busy(button, '正在打开…', () => call('outlook-open', item), showMessage);
    else if (verb === 'extract') await busy(button, '正在提取…', async () => { const r = await call('outlook-extract', item); showMessage?.(r.summary || (r.saved?.length ? `已提取 ${r.saved.length} 个附件到：${r.dir}` : '这封邮件没有可提取的文档附件')); }, showMessage);
    else if (verb === 'chat') { try { await call('outlook-pin', { id: item.id }); } catch { /* 出处过期时 AI 会按主题重查 */ } sendToChat?.(`总结这封邮件的要点和需要我做的事：《${item.subject}》（${item.sender}，${day(item.at)}）[${item.id}]`); close(); }
  });
  function close() {
    if (state.closed) return;
    state.closed = true; stopTimer();
    state.items = []; state.result = null; state.status = null; state.mountConfirm = false;
    host.innerHTML = '';
    void call('outlook-close', {}).catch(() => {});
    onClose?.();
  }
  void loadStatus(true);
  return { close, search };
}

module.exports = { mailCardsHtml, draftFootHtml, mountConfirmHtml, mailLabelOf, findCard, cardAction, mountOutlookDrawer, PAGE_SIZE };
