'use strict';
// 大厅公告（2026-11-28）：维护人偶尔发的全员公告。主进程验过管理员签名后，界面只负责展示和记已读（main/community-service.js）。
// 普通：右下角一张温和的卡片，点「知道了」或右上角关闭即算已读；紧急：居中弹窗，必须点「我已知晓」才关得掉。
// 已读的不再弹；一次只弹一条，紧急的先弹。公告内容一律用 textContent 写入，不解析任何标记。
// 管理员面板（只在收件机本机，从社区页的收件机状态行打开）：发布、看已读台数、撤回。
(() => {
  if (require('../core/distribution').target !== 'company') return; // 社区与公告只在公司版
  const { ipcRenderer } = require('electron');
  const FIRST_DELAY_MS = 8000;
  const TITLE_MAX = 30, BODY_MAX = 500;
  // Styles are injected once; comments inside the template stay in English (i18n scanner).
  const css = `
  .lan-card { position: fixed; right: 20px; bottom: 44px; z-index: 9000; width: min(340px, calc(100vw - 40px)); box-sizing: border-box; padding: 14px 16px 12px;
    border: 1px solid var(--border-subtle, #e3e1ea); border-radius: 12px; background: var(--surface-raised, #fff); color: var(--fg-default, #1f2330);
    box-shadow: 0 12px 32px rgba(var(--rgb-shadow), .16); font-size: 13px; line-height: 1.6; animation: lan-in .25s ease-out; }
  @keyframes lan-in { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: none; } }
  .lan-kicker { font-size: 12px; color: var(--fg-muted, #6b7080); display: flex; align-items: center; gap: 6px; }
  .lan-kicker i { width: 6px; height: 6px; border-radius: 50%; background: var(--brand); display: inline-block; }
  .lan-x { position: absolute; top: 8px; right: 10px; border: 0; background: none; color: var(--fg-muted, #8a8f9c); cursor: pointer; font-size: 16px; line-height: 1; padding: 4px; }
  .lan-title { font-size: 15px; font-weight: 600; margin: 4px 0 2px; word-break: break-word; }
  .lan-body { white-space: pre-wrap; word-break: break-word; max-height: 40vh; overflow: auto; }
  .lan-foot { display: flex; align-items: center; justify-content: space-between; margin-top: 10px; font-size: 12px; color: var(--fg-muted, #6b7080); }
  .lan-btn { border: 1px solid var(--border-subtle, #dcd9e6); background: var(--surface-sunken, #f6f5fa); color: inherit; border-radius: 8px; padding: 5px 14px; cursor: pointer; font: inherit; }
  .lan-btn.primary { background: var(--brand); border-color: var(--brand); color: #fff; } /* theme-ok white text on brand fill */
  .lan-btn.danger { background: rgb(var(--rgb-danger)); border-color: rgb(var(--rgb-danger)); color: #fff; } /* theme-ok white text on danger fill */
  .lan-btn:disabled { opacity: .6; cursor: default; }
  .lan-dialog { position: fixed; inset: 0; margin: auto; height: fit-content; width: min(520px, calc(100vw - 48px)); padding: 0; border: 0; border-radius: 14px;
    background: var(--surface-raised, #fff); color: var(--fg-default, #1f2330); box-shadow: 0 24px 60px rgba(var(--rgb-shadow), .28); font: inherit; overflow: hidden; }
  .lan-dialog::backdrop { background: rgba(var(--rgb-shadow), .45); }
  .lan-urgent-bar { background: rgb(var(--rgb-danger)); color: #fff; /* theme-ok white text on danger fill */ padding: 10px 20px; font-size: 13px; font-weight: 600; letter-spacing: .5px; }
  .lan-urgent-main { padding: 16px 20px 18px; font-size: 14px; line-height: 1.7; }
  .lan-urgent-main .lan-title { font-size: 18px; margin: 0 0 8px; }
  .lan-urgent-main .lan-foot { margin-top: 16px; }
  .lan-admin { padding: 18px 20px; font-size: 13px; line-height: 1.6; }
  .lan-admin h3 { margin: 0 0 10px; font-size: 15px; }
  .lan-row { display: flex; gap: 10px; align-items: center; margin: 8px 0; }
  .lan-row label, .lan-row span { white-space: nowrap; }
  .lan-input, .lan-text { width: 100%; box-sizing: border-box; padding: 7px 10px; border: 1px solid var(--border-subtle, #dcd9e6); border-radius: 8px; font: inherit; background: var(--surface-sunken, #f6f5fa); color: inherit; }
  .lan-text { height: 96px; resize: none; }
  .lan-count { font-size: 12px; color: var(--fg-muted, #8a8f9c); text-align: right; }
  .lan-msg { min-height: 20px; color: var(--fg-muted, #6b7080); }
  .lan-msg.err { color: rgb(var(--rgb-danger)); }
  .lan-list { border-top: 1px solid var(--border-subtle, #ecebf2); margin-top: 12px; padding-top: 10px; }
  .lan-item { display: flex; align-items: center; gap: 8px; padding: 6px 0; }
  .lan-item .t { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .lan-tag { font-size: 11px; padding: 1px 6px; border-radius: 6px; background: var(--brand-tint); color: var(--brand-text); }
  .lan-tag.urgent { background: rgba(var(--rgb-danger), .12); color: rgb(var(--rgb-danger)); }
  .lan-meta { font-size: 12px; color: var(--fg-muted, #8a8f9c); white-space: nowrap; }
  `;
  let styled = false;
  function style() {
    if (styled) return; styled = true;
    const el = document.createElement('style'); el.textContent = css; document.head.appendChild(el);
  }
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  // 管理员写的标题、正文原样显示，英文界面不翻译（审查 P1-4）。
  const own = (tag, cls, text) => { const e = el(tag, cls, text); e.setAttribute('data-i18n-skip', ''); return e; };
  const pad = n => String(n).padStart(2, '0');
  const when = ms => { const d = new Date(ms); return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`; };

  // ── 成员端展示 ──
  // current：在屏的那一条 { id, remove }。每次刷新都和最新的待弹清单对一下：被撤回、过期或有更该先弹的（紧急），
  // 就先撤下在屏的（不记已读）再弹新的。busy/queued 防止启动定时器和推送同时进来叠出两份（审查 P1）。
  // 管理员面板开着时先不弹，关掉面板再弹（审查 P2）。
  let current = null, busy = false, queued = false, timer = null, adminOpen = false, expTimer = null;
  async function refresh() {
    if (busy) { queued = true; return; }
    busy = true;
    if (expTimer) { clearTimeout(expTimer); expTimer = null; }
    let r = null;
    try {
      r = await ipcRenderer.invoke('community:announce-pending').catch(() => null);
      const item = !adminOpen && r && r.ok && Array.isArray(r.items) ? r.items[0] : null;
      if (current && (!item || item.id !== current.id)) { current.remove(); current = null; }
      if (!item || current) return;
      style();
      const done = async () => { current = null; await ipcRenderer.invoke('community:announce-ack', { id: item.id }).catch(() => null); void refresh(); };
      current = item.level === 'urgent' ? showUrgent(item, done) : showNormal(item, done);
    } finally {
      // 在屏的那条到期就撤下换下一条（不记已读，审查 P1-2）；长有效期分段等，不超过定时器上限。
      const it = current && r && Array.isArray(r.items) ? r.items.find(x => x.id === current.id) : null;
      if (it && it.exp > Date.now()) expTimer = setTimeout(() => void refresh(), Math.min(it.exp - Date.now() + 1000, 6 * 3600 * 1000));
      busy = false;
      if (queued) { queued = false; void refresh(); }
    }
  }
  function showNormal(item, done) {
    const card = el('div', 'lan-card'); card.setAttribute('role', 'status'); card.dataset.announceId = item.id;
    const kick = el('div', 'lan-kicker'); kick.append(el('i'), el('span', '', '大厅公告'));
    const x = el('button', 'lan-x', '×'); x.type = 'button'; x.title = '关闭';
    const foot = el('div', 'lan-foot'); const ok = el('button', 'lan-btn', '知道了'); ok.type = 'button';
    foot.append(el('span', '', when(item.at)), ok);
    card.append(kick, x, own('div', 'lan-title', item.title));
    if (item.body) card.append(own('div', 'lan-body', item.body));
    card.append(foot);
    const close = () => { card.remove(); void done(); };
    x.addEventListener('click', close); ok.addEventListener('click', close);
    document.body.appendChild(card);
    return { id: item.id, remove: () => card.remove() };
  }
  function showUrgent(item, done) {
    const dlg = el('dialog', 'lan-dialog'); dlg.dataset.announceId = item.id;
    const main = el('div', 'lan-urgent-main');
    const foot = el('div', 'lan-foot'); const ok = el('button', 'lan-btn danger', '我已知晓'); ok.type = 'button';
    foot.append(el('span', '', `发布于 ${when(item.at)}`), ok);
    main.append(own('div', 'lan-title', item.title));
    if (item.body) main.append(own('div', 'lan-body', item.body));
    main.append(foot);
    dlg.append(el('div', 'lan-urgent-bar', '紧急公告'), main);
    // 紧急公告必须点按钮确认，Esc 关不掉。新版内核连按两次 Esc 会无视 cancel 拦截直接关掉，所以再拦按键、没确认就关了的重新弹出（审查 P1-5）。
    let settled = false;
    dlg.addEventListener('cancel', e => e.preventDefault());
    dlg.addEventListener('keydown', e => { if (e.key === 'Escape') e.preventDefault(); });
    dlg.addEventListener('close', () => { if (!settled && dlg.isConnected) { try { dlg.showModal(); } catch { dlg.setAttribute('open', ''); } } });
    ok.addEventListener('click', () => { settled = true; dlg.close(); dlg.remove(); void done(); });
    document.body.appendChild(dlg);
    try { dlg.showModal(); } catch { dlg.setAttribute('open', ''); }
    ok.focus();
    return { id: item.id, remove: () => { settled = true; try { dlg.close(); } catch { /* 已关 */ } dlg.remove(); } };
  }
  ipcRenderer.on?.('community:announce', () => { if (timer) return; timer = setTimeout(() => { timer = null; void refresh(); }, 500); });
  setTimeout(() => void refresh(), FIRST_DELAY_MS);

  // ── 管理员面板（收件机本机） ──
  // 2026-12-17：关面板后「关闭」事件要等下一帧才派发（后台或隐藏窗口里约 0.3 s 以上），这段时间里再点「大厅公告」曾被
  // adminOpen 挡掉、面板打不开（357 两实例验收连续失败）。现在按钮关和事件关都同步收尾，判断以面板是否真开着为准。
  let adminDlg = null;
  async function openAdmin() {
    if (adminDlg && adminDlg.isConnected && adminDlg.open) return;
    if (adminDlg) adminDlg.hubFinish?.();
    style();
    const dlg = el('dialog', 'lan-dialog');
    const box = el('div', 'lan-admin');
    box.append(el('h3', '', '大厅公告'));
    const lv = el('div', 'lan-row');
    const mk = (value, text, checked) => { const l = el('label'); const r = el('input'); r.type = 'radio'; r.name = 'lan-level'; r.value = value; r.checked = checked; l.append(r, document.createTextNode(' ' + text)); return l; };
    const days = el('select', 'lan-input'); days.style.width = 'auto';
    for (const [v, t] of [[1, '1 天'], [3, '3 天'], [7, '7 天'], [30, '30 天']]) { const o = el('option', '', t); o.value = String(v); if (v === 3) o.selected = true; days.append(o); }
    lv.append(mk('normal', '普通（右下角提示）', true), mk('urgent', '紧急（弹窗，需确认）', false));
    const ttl = el('div', 'lan-row'); ttl.append(el('span', '', '有效期'), days);
    const title = el('input', 'lan-input'); title.maxLength = TITLE_MAX; title.placeholder = '标题，例如：新年快乐';
    const body = el('textarea', 'lan-text'); body.maxLength = BODY_MAX; body.placeholder = '正文（纯文本，可留空）';
    const count = el('div', 'lan-count', `0/${BODY_MAX}`);
    body.addEventListener('input', () => { count.textContent = `${[...body.value].length}/${BODY_MAX}`; });
    const pass = el('input', 'lan-input'); pass.type = 'password'; pass.placeholder = '管理员口令'; pass.autocomplete = 'off';
    const passRow = el('div', 'lan-row'); passRow.append(pass);
    const msg = el('div', 'lan-msg');
    const foot = el('div', 'lan-foot');
    const close = el('button', 'lan-btn', '关闭'); close.type = 'button';
    const send = el('button', 'lan-btn primary', '发布'); send.type = 'button';
    const btns = el('span'); btns.style.display = 'flex'; btns.style.gap = '8px'; btns.append(close, send);
    foot.append(el('span', '', '同事约 1 小时内收到（隔离网络的电脑收不到）'), btns);
    const list = el('div', 'lan-list');
    box.append(lv, ttl, title, body, count, passRow, msg, foot, list);
    dlg.append(box);
    const say = (text, err) => { msg.textContent = text || ''; msg.classList.toggle('err', !!err); };
    function paint(r) {
      list.textContent = '';
      passRow.style.display = r && r.unlocked ? 'none' : '';
      const items = r && r.ok && Array.isArray(r.items) ? r.items : [];
      if (!items.length) { list.append(el('div', 'lan-meta', r && r.ok === false && r.error ? r.error : '当前没有有效公告')); return; }
      for (const it of items) {
        const row = el('div', 'lan-item');
        const tag = el('span', 'lan-tag' + (it.level === 'urgent' ? ' urgent' : ''), it.level === 'urgent' ? '紧急' : '普通');
        const rv = el('button', 'lan-btn', '撤回'); rv.type = 'button';
        rv.addEventListener('click', async () => {
          rv.disabled = true;
          const passphrase = pass.value; pass.value = '';
          const res = await ipcRenderer.invoke('community:announce-revoke', { id: it.id, passphrase }).catch(e => ({ ok: false, error: e.message }));
          rv.disabled = false;
          if (!res || !res.ok) { say((res && res.error) || '撤回没成功', true); if (res && res.needPass) { passRow.style.display = ''; pass.focus(); } return; }
          pass.value = ''; say('已撤回，同事下次同步后不再显示'); paint(res);
        });
        row.append(tag, own('span', 't', it.title), el('span', 'lan-meta', `已读 ${it.acks} 台 · 至 ${when(it.exp)}`), rv);
        list.append(row);
      }
    }
    send.addEventListener('click', async () => {
      const passphrase = pass.value; pass.value = '';
      const level = box.querySelector('input[name="lan-level"]:checked')?.value || 'normal';
      if (!title.value.trim()) { say('标题不能为空', true); title.focus(); return; }
      send.disabled = true; say('正在签名发布…');
      const res = await ipcRenderer.invoke('community:announce-publish', { level, title: title.value, body: body.value, days: Number(days.value), passphrase })
        .catch(e => ({ ok: false, error: e.message }));
      send.disabled = false;
      if (!res || !res.ok) { say((res && res.error) || '发布没成功', true); if (res && res.needPass) { passRow.style.display = ''; pass.focus(); } return; }
      title.value = ''; body.value = ''; pass.value = ''; count.textContent = `0/${BODY_MAX}`;
      say('已发布'); paint(res);
    });
    // Esc 或按钮关掉都从页面移除，并补弹面板开着期间到的公告；只收尾一次。
    const finish = () => { if (adminDlg !== dlg) return; adminDlg = null; adminOpen = false; dlg.remove(); void refresh(); };
    dlg.hubFinish = finish;
    close.addEventListener('click', () => { try { dlg.close(); } catch { /* 已关 */ } finish(); });
    dlg.addEventListener('close', finish);
    adminDlg = dlg; adminOpen = true;
    if (current) { current.remove(); current = null; }
    document.body.appendChild(dlg);
    try { dlg.showModal(); } catch { dlg.setAttribute('open', ''); }
    paint(await ipcRenderer.invoke('community:announce-host-list').catch(() => null));
    title.focus();
  }
  window.hubLobbyAnnounce = { open: openAdmin, refresh };
})();
