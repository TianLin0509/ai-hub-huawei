'use strict';

// CodeAgent Credit 额度与忙闲状态轻量展示模块（#3549）。
//
// 设计原则：
// 1. 纯只读复用现有快照（codeagentQuotaBar 内存数据或 core/unified-model-pool.js summarizeCodeAgentCredit），绝不新增轮询；
// 2. 无读数、离线或非公司环境时静默隐藏（hidden = true / 返回空字符串），不显示占位符、不弹报错红字；
// 3. 第一眼只呈现余量百分比与当前忙闲状态（如「Credit 78% · 忙时」「Credit 92% · 闲时2折」），三档详情收进悬停提示。

const { summarizeCodeAgentCredit } = require('../core/unified-model-pool');

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

function resolveSessionCreditSummary(session, { usageFor = null, readings = null, quotaTarget = null, now = Date.now() } = {}) {
  if (!session || typeof session !== 'object') return null;
  const kind = String(session.kind || '').replace(/-resume$/i, '').toLowerCase();
  const isCodeAgent = kind === 'codeagent';
  const isCompanyProxy = session.companyRoute === 'proxy' && session.companyUpstream !== 'gateway';
  if (!isCodeAgent && !isCompanyProxy) return null;
  // 远程会话使用远端身份，不借用本机账号 Credit 读数。
  if (isCodeAgent && session.codeagentRemote) return null;

  let accountKey = '';
  let accountLabel = '';
  if (isCompanyProxy) {
    // 公司模型反代会话按 company-route-view.quotaTarget 归属账号：
    // 共享号池（shared === true）或尚未分配账号时返回 null，绝不误显个人号或本机额度。
    let target = null;
    try {
      target = typeof quotaTarget === 'function'
        ? quotaTarget(session)
        : require('./company-route-view').quotaTarget(session);
    } catch { target = null; }
    if (!target || !target.account) return null;
    accountKey = String(target.account);
    accountLabel = session.companyProxyLabel || (accountKey === 'personal' ? '个人账号' : accountKey);
  } else {
    accountKey = session.codeagentPoolAccount || 'personal';
    accountLabel = session.codeagentPoolLabel || (accountKey === 'personal' ? '个人账号' : accountKey);
  }

  const usageEntry = typeof usageFor === 'function' ? usageFor(accountKey) : null;
  const statsMap = {};
  const readingMap = readings && typeof readings === 'object' ? readings : null;
  if (readingMap) {
    const matched = readingMap[accountLabel] || readingMap[accountKey] || (accountKey === 'personal' ? readingMap['个人账号'] : null);
    if (matched && typeof matched === 'object') statsMap[accountKey] = matched;
  }
  const usageMap = usageEntry ? { [accountKey]: usageEntry } : {};
  return summarizeCodeAgentCredit({
    usage: usageMap,
    creditReadings: statsMap,
    accountKey,
    now,
  });
}

function creditBadgeHtml(summary) {
  if (!summary || !summary.visible || !summary.shortText) return '';
  const level = summary.level || 'ok';
  const period = summary.periodState || 'normal';
  const staleAttr = summary.stale ? ' data-stale="1"' : '';
  return `<span class="ump-credit-badge" data-ca-credit-badge data-level="${escapeHtml(level)}" data-period="${escapeHtml(period)}"${staleAttr} title="${escapeHtml(summary.tooltip || summary.shortText)}" aria-label="${escapeHtml(summary.shortText)}">${escapeHtml(summary.shortText)}</span>`;
}

// 挂载到会话底栏（composer-rail）的轻量状态胶囊；无数据时保持 hidden=true，零视觉干扰。
function createCodeAgentCreditBadge({ document, onClick = null } = {}) {
  const element = document.createElement('button');
  element.type = 'button';
  element.className = 'composer-ca-credit';
  element.dataset.caCreditStatus = '1';
  element.hidden = true;
  let lastKey = '';
  let currentSummary = null;

  if (typeof onClick === 'function') {
    element.addEventListener('click', (event) => {
      event.stopPropagation();
      if (!currentSummary) return;
      onClick(currentSummary);
    });
  }

  return {
    element,
    update(summary) {
      const visible = !!(summary && summary.visible && summary.shortText);
      const key = visible
        ? JSON.stringify([summary.shortText, summary.level, summary.periodState, summary.stale, summary.tooltip])
        : 'hidden';
      if (key === lastKey) return;
      lastKey = key;
      currentSummary = visible ? summary : null;
      element.hidden = !visible;
      if (!visible) {
        element.textContent = '';
        element.removeAttribute('title');
        element.removeAttribute('aria-label');
        delete element.dataset.level;
        delete element.dataset.period;
        delete element.dataset.stale;
        return;
      }
      element.textContent = summary.shortText;
      element.dataset.level = summary.level || 'ok';
      element.dataset.period = summary.periodState || 'normal';
      if (summary.stale) element.dataset.stale = '1';
      else delete element.dataset.stale;
      element.title = summary.tooltip || summary.shortText;
      element.setAttribute('aria-label', summary.shortText);
    },
  };
}

module.exports = {
  resolveSessionCreditSummary,
  creditBadgeHtml,
  createCodeAgentCreditBadge,
};
