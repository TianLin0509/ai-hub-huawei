'use strict';
// OneBox 会话工具按需挂载用的「本机免密可用吗」（2026-12-10 包2返工#1）。
// OneBox 第一层鉴权是本机 SPES5（xGate 的 18080 / 63735 端口）纯 HTTP 免密，不依赖 w3 登录中心；
// 所以只看 w3 登录中心会让「没在 Hub 登过 w3、但开着 xGate 免密」的人丢掉 OneBox 工具。
// 这里只做 TCP 连接试探（每个端口 200 毫秒、不发数据），结果缓存；不起定时器、不起子进程，
// 由调用方在 Hub 启动时探一次、之后每次新建会话顺手在后台刷新（最多 5 分钟一次）。
const STALE_MS = 5 * 60 * 1000;

function createSpesGate({ probe = null, ports = [18080, 63735], now = () => Date.now(), staleMs = STALE_MS } = {}) {
  const tcp = probe || ((port) => require('./client').defaultTcpProbe(port));
  let reachable = null, checkedAt = 0, pending = null;
  const gate = {
    // null＝还没探过（调用方按「不挂」处理）；true / false＝最近一次结果。
    reachable: () => reachable,
    refresh() {
      if (pending) return pending;
      pending = Promise.all(ports.map(port => Promise.resolve().then(() => tcp(port)).catch(() => false)))
        .then(list => { reachable = list.some(Boolean); checkedAt = now(); return reachable; })
        .finally(() => { pending = null; });
      return pending;
    },
    // 结果过期就在后台刷新一次（不等它），返回当前已知结果。
    peek() {
      if (!pending && (reachable === null || now() - checkedAt > staleMs)) gate.refresh().catch(() => {});
      return reachable;
    },
  };
  return gate;
}

// OneBox 工具挂不挂：w3 已登录、勾了表格写入（用过）、登录中心记下 xGate 端口在（on / off）、或 SPES5 端口确实探得到。
// 还没探完（冷启动）、探测缺失或出错都按「不挂」：关闭态不能被「不知道」击穿（二审）；探完后新开的会话自然会挂上。
function oneboxMountable({ w3SignedIn = false, writeOn = false, xgate = '', spes = false } = {}) {
  if (w3SignedIn || writeOn) return true;
  if (xgate === 'on' || xgate === 'off') return true;
  return spes === true;
}

module.exports = { createSpesGate, oneboxMountable, STALE_MS };
