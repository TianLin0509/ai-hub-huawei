'use strict';
// 更新日志（设置菜单「更新日志」）与「刚更新完」的提示：升级后第一次打开，右下角列出这次多了什么，主页顶部留一条入口，看过就收起。
// 数据是程序自带的 core/app-update/release-history.json，不联网。新装的电脑不提示，只有真的从旧版本升上来才提示。
(() => {
  const distribution = require('../core/distribution');
  if (!distribution.updateConfig) return;
  const { loadHistory, entriesSince } = require('../core/app-update/release-history');
  const { shouldNotifyUpdate, updateNoticeKey } = require('../core/app-update/manifest');
  const SEEN_KEY = 'hub:whatsNew:lastSeenVersion';
  const NOTICE_MS = 30000;
  // 展示时即记下版本，退出过快也不会在重启或下一班次重复提醒。
  const NOTICE_SHOWN_KEY = 'hub:whatsNew:noticeShownVersion';
  const INITIAL_VISIBLE = 5;
  const current = String(distribution.editionVersion || '');
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const read = () => { try { return localStorage.getItem(SEEN_KEY) || ''; } catch { return ''; } };
  const write = value => { try { localStorage.setItem(SEEN_KEY, value); } catch {} };
  const shortDate = date => (date ? date.slice(5) : '');
  const entries = loadHistory();
  let dialog = null, notice = null, banner = null, titlePill = null, noticeTimer = null;
  // 现在就算好：一键更新的结果提示比页面准备好更早来问。
  const lastSeen = read();
  // 旧版没点开过日志时，已读版本可能比实际升级起点更早。
  const from = !lastSeen ? upgradeFrom() : shouldNotifyUpdate(lastSeen, current) ? upgradeFrom(true) || lastSeen : lastSeen;
  let shown = '';
  try { shown = localStorage.getItem(NOTICE_SHOWN_KEY) || ''; } catch {}
  const notify = shouldNotifyUpdate(from, current) && updateNoticeKey(shown) !== updateNoticeKey(current);
  let unread = notify ? entriesSince(entries, from, current) : [];

  function upgradeFrom(currentOnly = false) {
    const fs = require('node:fs'), path = require('node:path');
    const root = path.join(require('../core/data-dir').getHubDataDir(), 'app-update');
    // 主进程可能已把结果改名为 .seen；只读，不消费它的结果提示。
    for (const name of ['last-result.json', 'last-result.json.seen']) {
      try {
        const result = JSON.parse(fs.readFileSync(path.join(root, name), 'utf8').replace(/^\uFEFF/, ''));
        if (currentOnly && result?.version !== current) return '';
        return result?.ok !== false && typeof result?.from === 'string' && /^\d+\.\d+\.\d+$/.test(result.from) && result.from !== current ? result.from : '';
      } catch (error) { if (error.code !== 'ENOENT') return ''; }
    }
    return '';
  }

  function featureGuide() {
    const enabled = name => distribution.featureEnabled(name);
    const company = distribution.target === 'company';
    const features = [], optional = [];
    if (company && enabled('companyAssistant')) { features.push('助理整理工作信息'); optional.push('助理'); }
    if (company && enabled('companyAssistant')) features.push('会议留存录音、原话和纪要', '会议室自动抢订', 'PPT 找原页');
    if (company && enabled('companyForum')) { features.push('帖子看发文和热帖'); optional.push('帖子'); }
    if (company && enabled('companyAttendance')) { features.push('考勤看工时'); optional.push('考勤'); }
    const extra = [];
    if (enabled('hubPet')) { extra.push('桌宠'); optional.push('桌宠'); }
    if (company) extra.push('号池');
    extra.push('『从此处分支』');
    const list = items => items.length > 1 ? items.slice(0, -1).join('、') + '和' + items.at(-1) : items.join('');
    return `这段时间新增了：${features.length ? features.join('；') + '；还有' : ''}${list(extra)}。入口都在左侧栏${optional.length ? `，${list(optional)}可在设置的『可选功能』里开启` : ''}。`;
  }

  function injectStyle() {
    if (document.getElementById('whats-new-style')) return;
    const link = Object.assign(document.createElement('link'), { id: 'whats-new-style', rel: 'stylesheet', href: 'styles/whats-new.css' });
    const controls = document.getElementById('controls-layer');
    if (controls) controls.before(link); else document.head.append(link);
  }

  function hideNotice() { clearTimeout(noticeTimer); notice?.remove(); notice = null; watchNoticeSpace(false); }
  function retireNotice() { hideNotice(); }

  // 右下角提示避开右侧号池额度栏（2026-12-06）：原先固定离窗口右边 24px，正好压住额度栏底部的「打开账号页」。
  // 额度栏显示时贴在它左边 12px；栏收起、展开或窗口变化时跟着挪。
  let spaceObserver = null;
  function placeNotice() {
    if (!notice) return;
    const panel = document.getElementById('account-quota-panel');
    const rect = panel && !panel.hidden && panel.getClientRects?.().length ? panel.getBoundingClientRect() : null;
    const right = rect && rect.width > 0 && rect.left < window.innerWidth ? Math.round(window.innerWidth - rect.left + 12) : 24;
    notice.style.right = `${right}px`;
  }
  function watchNoticeSpace(on) {
    if (!on) { window.removeEventListener?.('resize', placeNotice); spaceObserver?.disconnect(); spaceObserver = null; return; }
    window.addEventListener?.('resize', placeNotice);
    const panel = document.getElementById('account-quota-panel');
    if (panel && typeof window.ResizeObserver === 'function') { spaceObserver = new window.ResizeObserver(placeNotice); spaceObserver.observe(panel); }
  }

  function clearUnread() {
    write(current);
    unread = [];
    banner?.remove(); banner = null;
    titlePill?.remove(); titlePill = null;
    hideNotice();
  }

  // 每条后面的「去看看 / 怎么用」（Issue #31）：说明里提到的功能直接跳过去；任何一条都能交给「问问 Hub」讲怎么用。
  let linksModule = null;
  const links = () => (linksModule ||= require('./whats-new-links')); // 用到时再加载：打开更新日志之前不多读文件
  let featureIndex = null;
  const features = () => { if (!featureIndex) { try { featureIndex = require('./feature-search').loadFeatureIndex(); } catch { featureIndex = []; } } return featureIndex; };
  function noteActions(entry, index) {
    const note = entry.notes[index], found = links().featureFor(note, features());
    // 和设置搜索 / Ctrl+K 同一套可用性判断：这台电脑上没有这个入口（如分身只在公司服务在时显示）就不给「去看看」（返工 r1）。
    let item = null;
    if (found) { try { item = require('./feature-search').availability(document, window, found) ? found : null; } catch { item = null; } }
    const go = item ? `<button type="button" class="wn-act" data-wn="go" data-feature="${esc(item.id)}" title="跳到「${esc(item.name)}」">去看看</button>` : '';
    const ask = window.__hubHelpAsk ? `<button type="button" class="wn-act" data-wn="ask" data-version="${esc(entry.version)}" data-index="${index}" title="让「问问 Hub」讲讲这条怎么找到、怎么用">怎么用</button>` : '';
    return go || ask ? `<span class="wn-acts">${go}${ask}</span>` : '';
  }

  const LEGACY_BADGE_RE = /^(修复|新增|优化|会议|会议室|社区|社区统计|社区·我的团队|下载量|库地图|侧栏|底栏|外观|界面|界面简化|组队|组队混编|群聊|一键续跑|上轮未完成标记|会话卡片|图片转可编辑|侧栏与保存减负|公司联动|hub 命令)：\s*(.+)$/;

  function noteHtml(note) {
    const text = String(note == null ? '' : note).trim();
    const bracket = /^【([^】]{1,12})】\s*(.+)$/.exec(text);
    if (bracket) return `<span class="wn-badge">${esc(bracket[1])}</span>${esc(bracket[2])}`;
    const colon = LEGACY_BADGE_RE.exec(text);
    if (colon) return `<span class="wn-badge">${esc(colon[1])}</span>${esc(colon[2])}`;
    return esc(text);
  }

  function entryHtml(entry, isNew) {
    return `<section class="wn-entry${isNew ? ' is-new' : ''}"><header><b>v${esc(entry.version)}</b>`
      + `${isNew ? '<span class="wn-tag">本次新增</span>' : ''}<time>${esc(shortDate(entry.date))}</time></header>`
      + `<ul>${entry.notes.map((note, i) => `<li><span class="wn-note">${noteHtml(note)}</span>${noteActions(entry, i)}</li>`).join('')}</ul></section>`;
  }

  // 点「去看看 / 怎么用」离开更新日志：只关窗，不算看完（跨好几个版本升级的人还要回来看别的条目），标题栏入口留着；点「知道了」或关闭才算看过。
  let keepUnread = false;
  function leaveDialog() { keepUnread = true; dialog?.close(); }
  function runAction(button) {
    if (button.dataset.wn === 'go') {
      const item = features().find(x => x.id === button.dataset.feature);
      leaveDialog();
      if (item) void require('./feature-search').runFeature(item, { document, window, showMessage: text => window.__hubToast?.(text) });
      return true;
    }
    if (button.dataset.wn === 'ask') {
      const entry = entries.find(e => e.version === button.dataset.version), note = entry?.notes[Number(button.dataset.index)];
      leaveDialog();
      if (note) window.__hubHelpAsk?.ask(links().askQuestion(entry.version, note));
      return true;
    }
    return false;
  }

  // 5.6 正式版致谢（2026-11-27 从主页挪到这里）：只在公司版的更新日志顶上留一行。
  function thanksHtml() {
    return distribution.target === 'company'
      ? '<p class="wn-thanks" id="whats-new-thanks">🎉 5.6 正式版 · 感谢各位先锋测试官的共创：你们提的每一条反馈，都变成了今天的开箱即用。</p>'
      : '';
  }

  function openDialog() {
    injectStyle();
    retireNotice(); // 打开更新日志时右下角那条就收起，不叠在遮罩后面
    keepUnread = false;
    const isNew = new Set(unread.map(e => e.version));
    if (!dialog) {
      dialog = document.createElement('dialog');
      dialog.className = 'app-update-dialog whats-new-dialog';
      dialog.addEventListener('click', event => {
        const action = event.target.closest('[data-wn="go"],[data-wn="ask"]');
        if (action) { runAction(action); return; }
        if (event.target === dialog || event.target.closest('[data-wn="close"]')) dialog.close();
      });
      dialog.addEventListener('close', () => { dialog.remove(); dialog = null; if (!keepUnread) clearUnread(); keepUnread = false; });
      document.body.appendChild(dialog);
    }
    let body = '<p class="wn-empty">这个版本没有带更新日志。</p>';
    if (entries.length) {
      const lastNewIdx = entries.reduce((max, e, i) => (isNew.has(e.version) ? i + 1 : max), 0);
      const visibleCount = Math.max(INITIAL_VISIBLE, lastNewIdx);
      const recent = entries.slice(0, visibleCount);
      const older = entries.slice(visibleCount);
      body = recent.map(e => entryHtml(e, isNew.has(e.version))).join('')
        + (older.length
          ? `<details class="wn-older"><summary>展开更早的 ${older.length} 个版本</summary>${older.map(e => entryHtml(e, false)).join('')}</details>`
          : '');
    }
    dialog.innerHTML = '<div class="au-head"><div class="au-title"><strong>更新日志</strong>'
      + `<span>当前 v${esc(current)}${isNew.size ? ` · 这次升级带来 ${isNew.size} 个版本的改动` : ''} · 条目后「去看看」直达、「怎么用」问问 Hub</span></div>`
      + '<button type="button" class="au-close" data-wn="close" aria-label="关闭">×</button></div>'
      + `<div class="au-body wn-body">${window.__issueReward?.stripHtml?.() || ''}${thanksHtml()}${body}</div>`
      + '<div class="au-foot"><button type="button" class="au-btn primary" data-wn="close">知道了</button></div>';
    if (!dialog.open) dialog.showModal();
  }

  // 右下角的提示：不抢焦点、不挡操作，30 秒后自己收起（鼠标放上去时不收），右上角有 ×。
  // 2026-12-07：收起或 × 都算这一版看过，同一版本不再弹；活动广告不放这里（更新日志顶上仍有）。
  function showNotice() {
    if (notice || !unread.length) return;
    injectStyle();
    const notes = unread.flatMap(e => e.notes);
    notice = document.createElement('aside');
    notice.className = 'wn-notice';
    notice.setAttribute('role', 'status');
    notice.innerHTML = '<button type="button" class="wn-notice-x" data-wn="close" title="关闭" aria-label="关闭">×</button>'
      + `<strong>已更新到 v${esc(current)}</strong>${unread.length >= 3 ? `<p>${esc(featureGuide())}</p>` : ''}<ul>${notes.slice(0, 3).map(n => `<li>${esc(n)}</li>`).join('')}</ul>`
      + `<div class="wn-notice-foot">${notes.length > 3 ? `<span>还有 ${notes.length - 3} 条</span>` : '<span></span>'}`
      + '<button type="button" class="primary" data-wn="open">新功能怎么用</button></div>';
    notice.addEventListener('click', event => {
      const action = event.target.closest('[data-wn]')?.dataset.wn;
      if (action === 'open') openDialog();
      else if (action === 'close') retireNotice();
    });
    notice.addEventListener('keydown', event => { if (event.key === 'Escape') { event.stopPropagation(); retireNotice(); } });
    noticeTimer = setTimeout(retireNotice, NOTICE_MS);
    notice.addEventListener('mouseenter', () => clearTimeout(noticeTimer));
    notice.addEventListener('mouseleave', () => { noticeTimer = setTimeout(retireNotice, NOTICE_MS); });
    document.body.appendChild(notice);
    try { localStorage.setItem(NOTICE_SHOWN_KEY, current); } catch {}
    placeNotice(); watchNoticeSpace(true);
  }

  function showBanner() {
    if (banner || !unread.length) return;
    const host = document.getElementById('home-notices') || document.querySelector('.home-welcome-body');
    if (!host) return;
    injectStyle();
    banner = document.createElement('button');
    banner.type = 'button';
    banner.className = 'wn-banner';
    banner.id = 'whats-new-banner';
    const first = unread[0].notes[0] || '';
    banner.innerHTML = `<span class="wn-tag">v${esc(current)} 新变化</span><span class="wn-banner-text">${esc(first)}</span><span class="wn-banner-more">新功能怎么用 ›</span>`;
    banner.addEventListener('click', openDialog);
    host.prepend(banner);
  }

  // 标题栏版本号旁的「本版新功能」（Issue #31）：主页 v3 起主页不放更新提示（.home-notices 隐藏），右下角提示 30 秒就收，
  // 升级后错过了就只剩设置菜单里的「更新日志」。这里留一个不打扰的入口，点开更新日志，看过就消失。
  function showTitlePill() {
    if (titlePill || !unread.length) return;
    const anchor = document.getElementById('hub-version');
    if (!anchor) return;
    injectStyle();
    titlePill = document.createElement('button');
    titlePill.type = 'button';
    titlePill.id = 'whats-new-pill';
    titlePill.className = 'hub-update-pill wn-title-pill';
    titlePill.textContent = '本版新功能';
    titlePill.title = `v${current} 更新了什么、怎么用（看过就不再显示）`;
    titlePill.addEventListener('click', openDialog);
    anchor.after(titlePill);
  }

  function addMenuEntry() {
    const menu = document.getElementById('options-menu');
    if (!menu || document.getElementById('options-whats-new')) return;
    const item = document.createElement('div');
    item.className = 'options-item'; item.id = 'options-whats-new'; item.textContent = '📝 更新日志';
    item.addEventListener('click', () => { menu.style.display = 'none'; openDialog(); });
    const update = document.getElementById('options-check-update');
    if (update) update.after(item); else menu.appendChild(item);
  }

  function start() {
    addMenuEntry();
    // 新装，或升上来了但这几个版本没有日志（比如日志文件读不到）：记下当前版本，不提示。
    if (!unread.length) { if (lastSeen !== current) write(current); return; }
    showBanner();
    showTitlePill();
    showNotice();
  }

  // 一键更新的结果提示用：有日志就由这里说，那边不再单独弹「已更新」。
  window.__whatsNew = { open: openDialog, hasUnread: () => unread.length > 0, needsFallback: notify && !unread.length };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true }); else start();
})();
