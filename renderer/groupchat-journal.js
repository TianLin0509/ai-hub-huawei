'use strict';

// Reading preferences only. Runtime/submission truth remains owned by Main.
const preferences = new Map();
const colors = new Map();
let warned = false;
function read(key, fallback) {
  try { return typeof localStorage === 'undefined' ? fallback : JSON.parse(localStorage.getItem(key) || 'null') || fallback; }
  catch (error) { warn(error); return fallback; }
}
function warn(error) {
  if (!warned) { warned = true; console.warn('[groupchat-journal] reading preferences unavailable:', error.message); }
}
function save(key, value) {
  try { if (typeof localStorage !== 'undefined') localStorage.setItem(key, JSON.stringify(value)); }
  catch (error) { warn(error); }
}
function key(meeting, message) {
  // Keep manual disclosure through pending -> durable answer handoff.
  const act = message.committeeAct ? `${message.committeeAct}#${message.committeeRound || ''}` : '';
  return JSON.stringify([meeting.id, message.sid, message.sourceMessage || message.turnNum || message.id, act]);
}
// All new answers are readable immediately. Stored choices are explicit actions.
// 例外：负责人群的成员卡默认折叠成一行（defaults.minimized）；2026-10-06 改默认展开时误丢了这条，2026-10-23 恢复。
function preference(id, defaults = null) {
  if (!preferences.has(id)) {
    const stored=read('gc-journal:'+id, null);
    preferences.set(id, stored && typeof stored === 'object'
      ? {expanded:stored.expanded===true,minimized:stored.minimized===true}
      : {expanded:true,minimized:!!(defaults && defaults.minimized)});
  }
  return preferences.get(id);
}
function memberColor(meeting, sid) {
  const id = 'gc-journal-colors:'+meeting.id;
  if (!colors.has(id)) { const stored=read(id, []); colors.set(id,Array.isArray(stored)?stored.filter(x=>typeof x==='string'):[]); }
  const list = colors.get(id);
  if (!list.includes(sid)) { list.push(sid); save(id, list); }
  return list.indexOf(sid) % 8;
}
const paths = {
  fold:'<path d="m7 9 5-5 5 5M7 15l5 5 5-5"/>',
};
function icon(name) { return `<svg viewBox="0 0 24 24" aria-hidden="true">${paths[name]}</svg>`; }
function attributes(meeting, message, escapeHtml, { defaultMinimized = false } = {}) {
  const id = key(meeting,message), p = preference(id, { minimized: defaultMinimized });
  return `data-journal-key="${escapeHtml(id)}" data-journal-color="${memberColor(meeting,message.sid)}" data-journal-expanded="${!!p.expanded}" data-journal-minimized="${!!p.minimized}"`;
}
function actions({copy = '', prompt = '', attempt = '', resync = '', retry = '', submit = '', minimize = true}) {
  const secondary = '<button type="button" data-gc-multi-select>多选</button>' + prompt + retry;
  const diagnostic = attempt + resync;
  return `<div class="gc-journal-actions" data-copy-exclude>${copy.replace('📋','复制')}`
    + ((secondary || diagnostic) ? `<details class="gc-journal-menu"><summary aria-label="更多回答操作" title="更多回答操作">更多</summary><div class="gc-journal-menu-body">${secondary}${diagnostic ? `<div class="gc-journal-menu-label">运行诊断</div>${diagnostic}` : ''}</div></details>` : '')
    + submit + (minimize ? `<button type="button" class="gc-journal-minimize" data-journal-action="minimize" aria-label="折叠整张回答" title="折叠整张回答">${icon('fold')}</button>` : '') + '</div>';
}
function disclosure() { return '<button type="button" class="gc-journal-expand" data-copy-exclude data-journal-action="expand" aria-expanded="false" hidden>展开全文</button>'; }
// scope：只处理这张卡（流式补丁只改了一张卡，其他卡的状态和高度都没变）。
// 以前每个流式片段都把整面板所有卡片量一遍高度（群聊打字时渲染进程最热的一处）。
const setAttr = (el, name, value) => { if (el.getAttribute(name) !== value) el.setAttribute(name, value); };
const setData = (el, key, value) => { if (el.dataset[key] !== value) el.dataset[key] = value; };
// 单卡补丁前把上一帧已经算好的折叠状态带到新模板上，逐节点比对时就不会先抹掉、再加回来（负责人 #1151）。
function carryState(oldArticle, nextArticle) {
  if (!oldArticle || !nextArticle) return;
  // 不是同一张回答（换轮、换人）就不带旧状态（m14 审查 P1-1）。
  if (oldArticle.dataset.journalKey !== nextArticle.dataset.journalKey) return;
  // 「更多」菜单：用户点开后流式片段继续来，保持打开和已算好的浮层坐标，不在下一帧被关掉（m14 审查 P1-2）。
  const oldMenu = oldArticle.querySelector('.gc-journal-menu'), nextMenu = nextArticle.querySelector('.gc-journal-menu');
  if (oldMenu?.open && nextMenu) {
    nextMenu.open = true;
    const from = oldMenu.querySelector('.gc-journal-menu-body'), to = nextMenu.querySelector('.gc-journal-menu-body');
    if (from && to && from.hasAttribute('style')) to.setAttribute('style', from.getAttribute('style'));
  }
  for (const key of ['journalExpanded', 'journalMinimized']) if (oldArticle.dataset[key] !== undefined) nextArticle.dataset[key] = oldArticle.dataset[key];
  nextArticle.classList.toggle('gc-journal-long', oldArticle.classList.contains('gc-journal-long'));
  for (const selector of ['.gc-journal-expand', '.gc-journal-minimize']) {
    const from = oldArticle.querySelector(selector), to = nextArticle.querySelector(selector);
    if (!from || !to) continue;
    to.hidden = from.hidden;
    for (const name of ['aria-expanded', 'title', 'aria-label']) { if (from.hasAttribute(name)) to.setAttribute(name, from.getAttribute(name)); else to.removeAttribute(name); }
    if (selector === '.gc-journal-expand') to.textContent = from.textContent;
  }
}

function enhance(panel, scope = null) {
  if (!panel) return;
  const root = scope && scope.isConnected !== false && panel.contains(scope) ? scope : panel;
  require('./message-disclosure-state').restore(root);
  // Three passes: write every card's state, measure them all, then write the
  // results. Writing and measuring card by card forced one full layout of the
  // whole history per card (200 short answers ≈ 4–8 s on entering a room).
  const cards = [];
  const articles = root === panel ? panel.querySelectorAll('[data-journal-key]')
    : [...(root.matches('[data-journal-key]') ? [root] : []), ...root.querySelectorAll('[data-journal-key]')];
  for (const article of articles) {
    const text = article.querySelector('.gc-journal-text');
    if (!text) continue;
    const p = preference(article.dataset.journalKey);
    // 只在值真的变了才写（流式时每帧都会走到这里，重复写会触发无谓的重排和变动，负责人 #1151）。
    setData(article, 'journalExpanded', String(!!p.expanded));
    setData(article, 'journalMinimized', String(!!p.minimized));
    cards.push({ article, text, p });
  }
  // Apply visibility before measuring a restored card; a hidden text box is 0px.
  for (const card of cards) card.long = card.text.scrollHeight > 260;
  for (const { article, text, p, long } of cards) {
    article.classList.toggle('gc-journal-long', long);
    const expand = article.querySelector('.gc-journal-expand');
    if (expand) {
      if (expand.hidden !== !long) expand.hidden = !long;
      const label = p.expanded ? '收起全文' : `长消息 · ${(text.textContent || '').length.toLocaleString('zh-CN')} 字 · 展开全文`;
      if (expand.textContent !== label) expand.textContent = label;
      setAttr(expand, 'aria-expanded', String(!!p.expanded));
    }
    const minimize = article.querySelector('.gc-journal-minimize');
    if (minimize) { const label=p.minimized ? '展开回答卡片' : '折叠整张回答'; setAttr(minimize,'title',label); setAttr(minimize,'aria-label',label); setAttr(minimize,'aria-expanded',String(!p.minimized)); }
  }
  if (!panel.__journalBound) {
    panel.__journalBound = true;
    panel.addEventListener('click',event=>{
      if (event.target.closest('.gc-journal-menu-body button')) event.target.closest('.gc-journal-menu').open=false;
      for (const menu of panel.querySelectorAll('.gc-journal-menu[open]')) if(!menu.contains(event.target))menu.open=false;
    });
    panel.addEventListener('keydown',event=>{
      const menu=event.target.closest('.gc-journal-menu[open]');
      if(!menu)return;
      if(event.key==='Escape'){event.preventDefault();event.stopPropagation();menu.open=false;menu.querySelector('summary').focus();}
      if(['ArrowDown','ArrowUp'].includes(event.key)){
        event.preventDefault();const buttons=[...menu.querySelectorAll('button:not(:disabled)')];
        if(buttons.length)buttons[(buttons.indexOf(event.target)+(event.key==='ArrowDown'?1:-1)+buttons.length)%buttons.length].focus();
      }
    });
    panel.addEventListener('toggle',event=>{
      const menu=event.target;
      if(!menu.matches('.gc-journal-menu[open]'))return;
      const body=menu.querySelector('.gc-journal-menu-body'),r=menu.querySelector('summary').getBoundingClientRect();
      body.style.left=Math.max(8,Math.min(r.right-200,window.innerWidth-208))+'px';
      body.style.top=Math.max(8,Math.min(r.bottom+5,window.innerHeight-body.offsetHeight-8))+'px';
    },true);
    panel.addEventListener('focusin',event=>{
      const text=event.target.closest('.gc-journal-text'),article=text?.closest('[data-journal-key]');
      if(article?.dataset.journalExpanded==='false' && event.target.getBoundingClientRect().bottom>text.getBoundingClientRect().bottom){
        const p=preference(article.dataset.journalKey);p.expanded=true;save('gc-journal:'+article.dataset.journalKey,p);enhance(panel);
      }
    });
  }
}
function handle(event,panel) {
  if(event.target.closest('[data-journal-collapse-all]')){
    event.preventDefault();event.stopPropagation();
    const scroll=panel.querySelector('.mr-gc-messages');scroll?._cardFollowController?.pause();
    for(const article of panel.querySelectorAll('[data-journal-key]')){
      const p=preference(article.dataset.journalKey);p.expanded=false;p.minimized=false;save('gc-journal:'+article.dataset.journalKey,p);
    }
    enhance(panel);return true;
  }
  const button=event.target.closest('[data-journal-action]');
  if(!button || !panel.contains(button))return false;
  const article=button.closest('[data-journal-key]');
  if(!article)return false;
  event.preventDefault();event.stopPropagation();
  const scroll=panel.querySelector('.mr-gc-messages');
  // User chose to read this card. Stop follow-latest before changing its height.
  scroll?._cardFollowController?.pause();
  const before=article.getBoundingClientRect().top, oldTop=scroll?.scrollTop;
  const p=preference(article.dataset.journalKey);
  if(button.dataset.journalAction==='minimize')p.minimized=!p.minimized;
  else {p.expanded=!p.expanded;p.minimized=false;}
  save('gc-journal:'+article.dataset.journalKey,p);
  enhance(panel);
  if(scroll){scroll.scrollTop=oldTop+article.getBoundingClientRect().top-before;if(article.getBoundingClientRect().bottom<scroll.getBoundingClientRect().top+50)article.scrollIntoView({block:'start'});}
  return true;
}
module.exports={ carryState,attributes,actions,disclosure,enhance,handle};
