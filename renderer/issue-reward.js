'use strict';
// 「提 issue 赢 ChatGPT Plus」活动（2026-12-02 起，随 v5.6.183 上线）：
// - 主页一张活动卡，右上角 × 一键收起，收起后不再出现（记在 localStorage，换版本也不再弹）；
// - 一键反馈窗口顶部一行活动说明（用户正要提 issue，正是该看到的时候，不可收起但只占一行）；
// - 更新日志窗口顶部、升级后右下角提示里各带一行（主页卡已收起的，右下角提示里也不再带）。
// 活动文字只在这里改一处；样式在 styles/issue-reward.css，颜色全走主题变量，六套主题都成立。
(() => {
  const KEY = 'hub:issueReward:v1:dismissed';
  const TITLE = '提 issue 赢 ChatGPT Plus 会员';
  const LINE = '每月被采纳 issue 最多的前 5 位用户，各送 1 个月 ChatGPT Plus 会员';
  const RULES = [
    '从 v5.6.183 起，按自然月统计',
    '以「一键反馈」提交到内源 Issue、并被维护人标记采纳的条数为准',
    '同一问题以最先提交的人计',
    '每月初公布上月前 5 名，并经内源账号联系发放',
  ];
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const dismissed = () => { try { return localStorage.getItem(KEY) === '1'; } catch { return false; } };
  // 细则点一下就地展开在本窗口里（原来是悬停提示，在一键反馈、更新日志这类弹窗里会被压到窗口后面看不到，Issue #73）。
  const rulesButton = text => `<button type="button" class="ir-rules" data-ir="rules" aria-expanded="false">${text}</button>`;
  const rulesList = () => '<ol class="ir-rules-list" data-ir-rules hidden>' + RULES.map(r => `<li>${esc(r)}</li>`).join('') + '</ol>';
  function toggleRules(btn) {
    const list = btn.closest('[data-ir-box]')?.querySelector('[data-ir-rules]');
    if (!list) return;
    list.hidden = !list.hidden;
    btn.setAttribute('aria-expanded', String(!list.hidden));
    btn.classList.toggle('on', !list.hidden);
  }
  // 一行版是拼成字符串塞进别的窗口的，没法逐个挂监听；在文档上统一接点击。
  document.addEventListener('click', event => {
    const btn = event.target.closest?.('[data-ir="rules"]');
    if (btn) { event.preventDefault(); toggleRules(btn); }
  });

  function injectStyle() {
    if (document.getElementById('issue-reward-style')) return;
    const link = Object.assign(document.createElement('link'), { id: 'issue-reward-style', rel: 'stylesheet', href: 'styles/issue-reward.css' });
    document.head.append(link);
  }

  // 一行版：一键反馈、更新日志里用。
  function stripHtml() {
    injectStyle();
    return `<div class="ir-strip-box" data-ir-box><div class="ir-strip" data-ir="strip"><span class="ir-badge">🎁 有奖活动</span>`
      + `<span class="ir-strip-text">${esc(LINE)}</span>`
      + `${rulesButton('细则 ⓘ')}</div>${rulesList()}</div>`;
  }

  function openFeedback() {
    const open = window.__hubFeedback?.open;
    if (open) open(); else window.__hubToast?.('一键反馈还没准备好，请稍后在右上角菜单里点「一键反馈」');
  }

  function dismiss(card) {
    try { localStorage.setItem(KEY, '1'); } catch {}
    card.classList.add('ir-leaving');
    setTimeout(() => card.remove(), 220);
    window.__hubToast?.('已收起活动卡，之后不再显示；活动说明在「一键反馈」窗口里也能看到');
  }

  // 主页活动卡共用一行（本卡与 feature-survey.js 的调研卡并排）；行挂在入口卡下方内容区末尾，只往下长。
  function activityRow() {
    const existing = document.getElementById('hub-activity-row');
    if (existing) return existing;
    const body = document.querySelector('.home-welcome-body');
    if (!body) return null;
    injectStyle();
    const row = document.createElement('div');
    row.id = 'hub-activity-row';
    row.className = 'ir-row';
    body.append(row);
    return row;
  }

  function mountCard() {
    if (dismissed() || document.getElementById('issue-reward-card')) return;
    const host = activityRow();
    if (!host) return;
    injectStyle();
    const card = document.createElement('section');
    card.className = 'ir-card';
    card.id = 'issue-reward-card';
    card.setAttribute('aria-label', TITLE);
    card.innerHTML = '<span class="ir-confetti" aria-hidden="true"></span>'
      + '<button type="button" class="ir-close" data-ir="close" title="收起，不再显示" aria-label="收起活动卡">×</button>'
      + '<div class="ir-gift" aria-hidden="true">🎁</div>'
      + '<div class="ir-main" data-ir-box>'
      + '<div class="ir-eyebrow"><span class="ir-badge">每月有奖</span><span>v5.6.183 起</span></div>'
      + `<strong class="ir-title">${esc(TITLE)}</strong>`
      + `<p class="ir-text">${esc(LINE)}，感谢每一位帮 AI HUB 变好的你。</p>`
      + '<div class="ir-actions"><button type="button" class="ir-go" data-ir="go">去提 issue ›</button>'
      + `${rulesButton('活动细则 ⓘ')}</div>${rulesList()}`
      + '</div>';
    card.addEventListener('click', event => {
      const act = event.target.closest('[data-ir]')?.dataset.ir;
      if (act === 'close') dismiss(card);
      else if (act === 'go') openFeedback();
    });
    host.append(card);
  }

  window.__issueReward = { stripHtml, dismissed, activityRow, title: TITLE, line: LINE, noticeLine: '🎁 ' + TITLE + '，详见「一键反馈」' };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountCard, { once: true }); else mountCard();
})();
