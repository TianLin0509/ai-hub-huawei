'use strict';
// 组件版本号比较（2026-12-25，组件中心「更新到 vX」）。各组件的写法不一样：
//   2.1.358                         标准 semver
//   0.3.0-rc.4+tui.0.21.3           DSH：先比核心，再比 +tui. 后面的界面包版本
//   4.2.0-53                        ZCode：预发布段是数字，按数字比（-9 < -53）
//   2.56.0+windows.4 / 2.56.0.windows.4   Git for Windows：最后一段是构建号
// 读不懂的一律当「比不出」，调用方不提示更新：宁可少提示，不拿猜的结论让用户白下几百 MB。
const CORE = /(\d+)\.(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*))?/;

function parseVersion(text) {
  const raw = String(text == null ? '' : text).trim().replace(/^v(?=\d)/i, '');
  const at = raw.indexOf('+');
  const head = at < 0 ? raw : raw.slice(0, at);
  let build = at < 0 ? '' : raw.slice(at + 1);
  let core = head;
  const win = /^(\d+\.\d+\.\d+)\.windows\.(\d+)$/i.exec(head);
  if (win) { core = win[1]; build = `windows.${win[2]}`; }
  const m = CORE.exec(core);
  if (!m || m[0] !== core) return null;
  const tui = /^tui\.(.+)$/i.exec(build), windows = /^windows\.(\d+)$/i.exec(build);
  return { nums: [m[1], m[2], m[3] || 0, m[4] || 0].map(Number), pre: m[5] ? m[5].split('.') : [],
    tui: tui ? parseVersion(tui[1]) : null, windows: windows ? Number(windows[1]) : null };
}
function comparePre(a, b) {
  if (!a.length || !b.length) return a.length === b.length ? 0 : a.length ? -1 : 1;   // 正式版 > 预发布版
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i], y = b[i];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (x === y) continue;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) { if (Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1; continue; }
    if (nx !== ny) return nx ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}
function compareParsed(x, y) {
  for (let i = 0; i < 4; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i] < y.nums[i] ? -1 : 1;
  const pre = comparePre(x.pre, y.pre);
  if (pre) return pre;
  // 附加段只在两边都有时才比：只读到核心版本（dsh --version 不报界面包）时不能硬说谁新。
  if (x.tui && y.tui) return compareParsed(x.tui, y.tui);
  if (x.windows != null && y.windows != null && x.windows !== y.windows) return x.windows < y.windows ? -1 : 1;
  return 0;
}
// -1 / 0 / 1；有一边读不懂返回 null。
function compareVersions(a, b) {
  const x = parseVersion(a), y = parseVersion(b);
  return x && y ? compareParsed(x, y) : null;
}
const isNewer = (candidate, current) => compareVersions(candidate, current) === 1;
// 按钮上的短版本号：去掉 + 后面的附加段。
const shortVersion = v => String(v || '').replace(/^v/i, '').split('+')[0];

module.exports = { parseVersion, compareVersions, isNewer, shortVersion };
