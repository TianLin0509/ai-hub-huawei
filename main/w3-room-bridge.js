'use strict';
// w3 登录中心 ↔ 会议室组件的桥（2026-12-06，设计 v2 §4）。
// HUB-H 把「登录一次、各功能共用」的那份 Edge 资料写进会议室组件目录下的 hub-control/shared-profile.json，
// 组件 2.2.0 起据此在预订时用这份资料（旧组件不读这个文件，行为不变）。文件字段：
//   enabled（中心开着）、paused（用户点了「退出 w3 登录」）、generation（以上任一变化就加 1，组件拿到锁后复读、对不上就不用）、
//   leaseUntil（租约 45 分钟，HUB-H 每 10 分钟续；HUB-H 退出或回退到旧版后最多 45 分钟自动停用）、
//   hubPid（组件发现这个进程不在就立即停用，不等租约）、profileDir / lockFile、testBlockXgate（只在隔离测试实例）、lastLoginOkAt。
// 不写任何凭据；只写路径与开关。
const fs = require('fs');
const path = require('path');
const { insideRealDirectory } = require('../core/w3-login/test-isolation');

const LEASE_MS = 45 * 60000;
const RENEW_MS = 10 * 60000;
const ACK_MS = 30000;

function createRoomBridge({ center, rooms, dataDir, now = Date.now, timers = { setInterval, clearInterval }, pid = process.pid, ackMs = ACK_MS, pollMs = 300 } = {}) {
  let lastLoginOkAt = 0;
  let renew = null;
  const file = () => { const home = rooms?.home?.(); return home ? path.join(home, 'hub-control', 'shared-profile.json') : ''; };
  const read = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
  // 测试钩子（屏蔽 xGate）只在中心本身是测试实例、且会议室组件目录位于隔离数据目录里时才传给组件（设计审 Codex ⑦）。
  function testBlock() {
    try {
      if (!center.testBlockXgate?.()) return false;
      return insideRealDirectory(dataDir, rooms.home());
    } catch { return false; }
  }
  function body() {
    const s = center.status();
    const testBlockXgate = testBlock();
    const sharedReady = typeof center.roomSharedReady === 'function' ? !!center.roomSharedReady() : true;
    return { enabled: !!(center.enabled() && sharedReady), paused: !!s.paused, profileDir: center.paths.profile, lockFile: center.paths.lock,
      testBlockXgate, ...(testBlockXgate ? { testDataDir: dataDir } : {}) };
  }
  // 写开关文件；组件目录还没建（没装过会议室组件）时不建目录、不写。返回写入的内容。
  function write() {
    const f = file();
    if (!f || !fs.existsSync(path.dirname(path.dirname(f)))) return null;
    const prev = read(f) || {};
    const b = body();
    const key = JSON.stringify([b.enabled, b.paused, b.profileDir]);
    const prevKey = JSON.stringify([!!prev.enabled, !!prev.paused, prev.profileDir]);
    const generation = (Number(prev.generation) || 0) + (key === prevKey && prev.hubPid === pid ? 0 : 1);
    const next = { v: 1, ...b, generation, leaseUntil: now() + LEASE_MS, hubPid: pid, lastLoginOkAt: Math.max(lastLoginOkAt, Number(prev.lastLoginOkAt) || 0), writtenAt: now() };
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.${pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next), 'utf8');
    fs.renameSync(tmp, f);
    return next;
  }
  const safeWrite = () => { try { return write(); } catch { return null; } };
  // 退出 w3 登录时：等组件确认没在用共享资料（status.json 里 sharedInUse 为假，或组件没接通），最多 30 秒。
  // 确认后中心还要拿同一把资料锁才删资料。等不到确认时，由中心保留资料并提示重试。
  async function ack(signal) {
    const end = now() + ackMs;
    while (!signal?.aborted) {
      let h = null;
      try { h = rooms.helper?.(); } catch { h = null; }
      if (!h || !h.sharedInUse) return true;
      if (now() >= end) return false;
      await new Promise(r => { const t = setTimeout(r, pollMs); t.unref?.(); });
    }
    return false;
  }
  // 放号前 10 分钟到放号后 5 分钟、或组件正在用共享资料 / 正在跑预订：w3 登录中心的后台确认让路（不占资料锁）。
  function quiet() {
    let h = null;
    try { h = rooms.helper?.(); } catch { h = null; }
    if (h && (h.sharedInUse || (h.running && h.mode && h.mode !== 'daemon'))) return true;
    let open = '';
    try { open = rooms.status?.()?.schedule?.openTime || ''; } catch { open = ''; }
    const m = /^(\d{1,2}):(\d{2})/.exec(open);
    if (!m || !h?.running) return false;
    const d = new Date(now()), at = new Date(d.getFullYear(), d.getMonth(), d.getDate(), Number(m[1]), Number(m[2])).getTime();
    const DAY = 86400000;
    return [at - DAY, at, at + DAY].some(t => now() >= t - 10 * 60000 && now() <= t + 5 * 60000);
  }
  function onLoginOk() { lastLoginOkAt = now(); safeWrite(); }
  function start() {
    center.on('login-ok', onLoginOk);
    center.setRoomBridge({
      write: safeWrite,
      ack,
      quiet,
      installed: () => { const h = rooms?.home?.(); return !!(h && fs.existsSync(h)); },
    });
    renew = timers.setInterval(safeWrite, RENEW_MS);
    renew.unref?.();
    return safeWrite();
  }
  function stop() { if (renew) timers.clearInterval(renew); renew = null; center.off?.('login-ok', onLoginOk); }
  return { write, ack, quiet, start, stop, file, LEASE_MS };
}

module.exports = { createRoomBridge, LEASE_MS, RENEW_MS };
