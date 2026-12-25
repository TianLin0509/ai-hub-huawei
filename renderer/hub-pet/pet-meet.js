'use strict';
// 会议前台的卡片和小胶囊（2026-12-24）：只画主进程给的内容，点了什么原样报回去；流程都在 core/hub-pet/meeting-flow.js。
// 卡片和普通气泡分开：开会时普通气泡本来就不出来（只亮小圆点），不会同时有两张。
(function () {
  const $ = id => document.getElementById(id);
  const TALK = [['less', '少说'], ['normal', '正常'], ['off', '不说']];
  function pillText(pill, now, en) {
    if (!pill) return '';
    const T = s => (en && en[s]) || s;
    if (pill.kind === 'offer') return T('录这场会');
    const min = Math.max(0, Math.floor((now - (Number(pill.since) || now)) / 60000));
    if (pill.lost) return T('画面断开，没在录');
    if (pill.paused) return T('录制暂停');
    if (!min) return T('正在录 · 刚开始');
    if (en) return 'Recording · ' + (min >= 60 ? Math.floor(min / 60) + ' h ' : '') + (min % 60) + ' min';
    return '正在录 · ' + (min >= 60 ? Math.floor(min / 60) + ' 小时 ' + (min % 60) + ' 分' : min + ' 分钟');
  }
  function create({ api, layout, setHit }) {
    const card = $('mcard'), pill = $('meet-pill'), pillLabel = $('meet-pill-text');
    const el = { title: $('mcard-title'), text: $('mcard-text'), lines: $('mcard-lines'), buttons: $('mcard-buttons'), talk: $('mcard-talk'), foot: $('mcard-foot') };
    const T = s => (cur && cur.en && cur.en[s]) || s;   // 英文界面：主进程随状态带来的对照表
    let cur = null, cardId = '', timer = 0, hideTimer = 0;
    const act = (action, value) => api.meet?.(action, value);
    const button = (cls, label, action, value) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = cls; b.dataset.hit = 'meet'; b.textContent = label; b.dataset.act = action;
      b.addEventListener('click', e => {
        e.stopPropagation();
        el.buttons.querySelectorAll('button').forEach(x => { x.disabled = true; });
        if (action === 'decline' || action === 'never' || action === 'close') paintCard(null);
        act(action, value);
      });
      return b;
    };
    function paintCard(c) {
      if (!c) {
        if (!cardId && card.hidden) return;
        cardId = ''; clearTimeout(hideTimer); hideTimer = 0;
        card.hidden = true; card.classList.remove('in', 'out'); setHit(false);
        return;
      }
      if (c.id === cardId) {   // 还是这张卡：只有说明可能后补（全天伴侣比问句晚几秒录起来），按钮和动画不重来
        if (!c.mic && el.text.textContent !== (c.text || '')) el.text.textContent = c.text || '';
        return;
      }
      cardId = c.id; clearTimeout(hideTimer);
      card.className = 'ncard mcard kind-' + c.kind + (c.tone === 'bad' ? ' bad' : '');
      card.setAttribute('role', c.kind === 'ask' || c.tone === 'bad' ? 'alertdialog' : 'status');
      el.title.textContent = c.title || '';
      el.text.replaceChildren(document.createTextNode(c.text || ''), ...(c.mic ? [button('mlink', c.mic.label, c.mic.id)] : []));
      el.lines.replaceChildren(...(c.lines || []).map(line => {
        const li = document.createElement('li'), tag = document.createElement('i'), span = document.createElement('span');
        li.title = line.text; tag.textContent = line.label || line.tag; tag.className = line.tag === '待确认' ? 'ask' : line.tag === '新待办' ? 'todo' : ''; span.textContent = line.text; li.append(tag, span); return li;
      }));
      el.lines.hidden = !(c.lines && c.lines.length);
      el.buttons.replaceChildren(...(c.buttons || []).map(b => button('mbtn' + (b.primary ? ' primary' : '') + (b.id === 'stop' ? ' stop' : ''), b.label, b.id)));
      el.buttons.hidden = !(c.buttons && c.buttons.length);
      el.talk.hidden = !c.talk;
      if (c.talk) el.talk.replaceChildren(document.createTextNode(T('会上有新决定时')), ...TALK.map(([id, label]) => { const b = button('mtalk' + (id === c.talk ? ' on' : ''), T(label), 'talk', id); b.setAttribute('aria-pressed', String(id === c.talk)); return b; }));
      el.foot.replaceChildren(...(c.foot ? [button('mfoot', c.foot.label, c.foot.id)] : [])); el.foot.hidden = !c.foot;
      card.hidden = false; void card.offsetWidth; card.classList.add('in');
    }
    function paintPill(p) {
      clearTimeout(timer); timer = 0;
      pill.hidden = !p; if (!p) return;
      const text = pillText(p, Date.now(), cur && cur.en);
      if (pillLabel.textContent !== text) pillLabel.textContent = text;
      pill.className = 'meet-pill ' + p.kind + (p.paused || p.lost ? ' paused' : '');
      pill.title = T(p.kind === 'rec' ? '正在录会，点开可以结束、看纪要、提问' : '在云会议里，点一下可以开始录制');
      pill.setAttribute('aria-label', pill.title);
      if (p.kind === 'rec' && !p.paused && !p.lost) timer = setTimeout(() => { paintPill(cur && cur.pill); layout(); }, 60000 - ((Date.now() - (Number(p.since) || 0)) % 60000) + 50);
    }
    pill.addEventListener('click', e => { e.stopPropagation(); act('pill'); });
    $('mcard-close').addEventListener('click', e => { e.stopPropagation(); paintCard(null); act('close'); });
    return {
      show(meet) { cur = meet || null; paintCard(cur && cur.card); paintPill(cur && cur.pill); },
      card: () => (card.hidden ? null : card), pill: () => (pill.hidden ? null : pill),
      debug: () => ({ card: card.hidden ? null : { title: el.title.textContent, text: el.text.textContent, lines: [...el.lines.children].map(x => x.textContent), buttons: [...el.buttons.children].map(x => x.textContent) }, pill: pill.hidden ? null : pillLabel.textContent }),
    };
  }
  const api = { create, pillText };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else window.HubPetMeet = api;
})();
