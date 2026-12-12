'use strict';
// w3 登录中心此刻算不算「已登录」（2026-12-10 包2#2：w3 / OneBox 会话工具按需挂载用）。纯函数，只看登录中心的公开状态。
//   - 确认登上了（state=ok）：算；
//   - 登上过（登录资料里有不含凭据的标记 hasSession，或状态文件里有 lastConfirmedAt）且没被判成要重新登录、没暂停：算——启动后第一次确认前状态是「未知 / 确认中」，
//     不能因此让刚开 Hub 就开的会话少了工具；
//   - 登录中心关着、暂停、要重新登录、从没登上过：不算。
function w3SignedIn(status) {
  if (!status || typeof status !== 'object') return false;
  if (status.enabled === false || status.paused === true) return false;
  if (status.state === 'ok') return true;
  // 登上过：有登录标记，或状态文件里有确认登上的时间（标记文件是后来才有的，老版本登上过的人只有后者）。
  const signedBefore = status.hasSession === true || Number(status.lastConfirmedAt) > 0;
  return signedBefore && status.state !== 'need-login';
}
module.exports = { w3SignedIn };
