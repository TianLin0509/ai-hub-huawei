'use strict';
const { scopeForPortal } = require('../w3-login/cookies');

function networkError(label) {
  return { ok: false, error: '连不上' + label + '，请检查公司网络后重试' };
}

// 只有已知的单点登录站点才提示登录。断网时 Edge 也会切换到别的 host。
function pageFailure(label, url, host) {
  const portal = new URL(url);
  portal.hostname = portal.hostname.replace(/^(?:agent|open\.codehub)\./, 'w3.');
  return scopeForPortal(portal)?.loginHosts.includes(host)
    ? { ok: false, needsLogin: true } : networkError(label);
}

// Edge 管道超时返回 timeout，w3 捕获异常时返回 closed。两种情况页面都可能还在。
async function openMarketPage(page, url, label, signal, { ready = () => true, now = Date.now } = {}) {
  const stopped = () => signal?.aborted || page.closed;
  const aborted = { ok: false, aborted: true };
  const host = new URL(url).host;
  const nav = await page.send('Page.navigate', { url }, 10000);
  if (stopped()) return aborted;
  if (nav?.closed || nav?.timeout || nav?.error || nav?.result?.errorText) return networkError(label);
  const deadline = now() + 20000;
  let current;
  while (!stopped() && now() < deadline) {
    const ev = await page.send('Runtime.evaluate', { expression: 'location.host', returnByValue: true }, 4000);
    if (stopped()) return aborted;
    // 跨站登录跳转可能销毁前一个执行上下文。仅探测落点时，允许在原时限内等新页面。
    current = ev?.result?.result?.value;
    if (ev?.closed || ev?.timeout || current === 'chromewebdata') return networkError(label);
    if (current === host && ready()) return null;
    await new Promise(resolve => setTimeout(resolve, 400));
  }
  if (stopped()) return aborted;
  // 官方前端可能没有发出带 CSRF 的请求，同源落地后仍可用页面自己的 cookie 查询。
  return current === host ? null : pageFailure(label, url, current);
}

module.exports = { networkError, pageFailure, openMarketPage };
