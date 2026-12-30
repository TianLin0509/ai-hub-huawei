'use strict';
// 全天伴侣：判断「此刻是否在开云会议」（2026-12-21）。
//
// 做法：读 Windows 记录的「哪个程序正在用麦克风」（设置 → 隐私 → 麦克风背后的同一份记录，
// HKCU\...\CapabilityAccessManager\ConsentStore\microphone\NonPackaged）。每个用过麦克风的桌面程序一项，
// LastUsedTimeStop 为 0 表示它此刻正占着麦克风。会议软件入会就打开麦克风（静音时也不释放），离会才关，
// 所以「会议程序那一项 Stop 为 0」就是在会中，Start 就是入会时间。
// 黄区实测（12-21）：WeLinkMeeting.exe（窗口标题 CloudMeeting）16:22 入会后 Stop=0；WeLink 内的即时会议是 InstanceMeeting.exe。
// 开销：只在开关打开时每 5 秒跑一次 reg query（系统自带、几十毫秒就退出），不常驻任何进程。
const { execFile } = require('node:child_process');

const KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone\\NonPackaged';
// 云会议类程序（只认会议本体，不认 WeLink 主程序：它的语音消息、单聊通话也会占麦克风）。
const MEETING_EXE = /^(welinkmeeting|instancemeeting|welinkhwmsdk|wemeeting|cloudmeeting|hwmeeting)\.exe$/i;
const POLL_MS = 5000;
const FILETIME_EPOCH_MS = 11644473600000; // 1601-01-01 到 1970-01-01
const path = require('node:path');
const sys32 = exe => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', exe);

function filetimeMs(hex) {
  const n = BigInt(hex || '0');
  return n > 0n ? Number(n / 10000n) - FILETIME_EPOCH_MS : 0;
}

// reg query /s 的输出 → [{ path, exe, startMs, stopped }]
function parseRegOutput(text) {
  const out = [];
  let cur = null;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (/^HKEY_/i.test(line)) {
      const tail = line.slice(line.lastIndexOf('\\') + 1);
      cur = tail.includes('#') ? { path: tail.replace(/#/g, '\\'), exe: tail.slice(tail.lastIndexOf('#') + 1), startMs: 0, stopped: true } : null;
      if (cur) out.push(cur);
      continue;
    }
    const m = cur && line.match(/^\s+(LastUsedTimeStart|LastUsedTimeStop)\s+REG_QWORD\s+(0x[0-9a-f]+)/i);
    if (!m) continue;
    if (/Start$/i.test(m[1])) cur.startMs = filetimeMs(m[2]);
    else cur.stopped = BigInt(m[2]) !== 0n;
  }
  return out;
}

// 正占着麦克风的会议程序，按入会时间从早到晚（检测器逐个核进程还在不在，跳过崩溃留下的旧记录）。
function meetingCandidates(entries) {
  return (entries || []).filter(e => MEETING_EXE.test(e.exe) && !e.stopped && e.startMs > 0)
    .sort((a, b) => a.startMs - b.startMs).map(e => ({ exe: e.exe, path: e.path, startedAt: e.startMs }));
}
function activeMeeting(entries) { return meetingCandidates(entries)[0] || null; }

// reg、tasklist 在中文 Windows 上按 GBK 输出：先当 UTF-8 严格解，解不开再按 GB18030
function text(v) {
  if (!Buffer.isBuffer(v)) return String(v || '');
  try { return new TextDecoder('utf-8', { fatal: true }).decode(v); } catch { return new TextDecoder('gb18030').decode(v); }
}
function listProcesses({ run = execFile } = {}) {
  return new Promise(resolve => {
    try {
      run(sys32('tasklist.exe'), ['/NH', '/FO', 'CSV'], { windowsHide: true, timeout: 6000, encoding: 'buffer', maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
        const names = [...text(stdout).matchAll(/^"([^"]+)"/gm)].map(m => m[1]);
        resolve(error || !names.length ? null : names);
      });
    } catch { resolve(null); }
  });
}

// 会议软件有没有开着（静音旁听、只看共享屏幕时不占麦克风）。true / false / null＝查不出来
async function meetingOpen({ run = execFile, names } = {}) {
  if (names === undefined) names = await listProcesses({ run });
  if (!Array.isArray(names) || !names.length) return null;
  const hit = [...new Set(names.filter(n => MEETING_EXE.test(n) || /^wemeetapp\.exe$/i.test(n)).map(n => n.replace(/\.exe$/i, '')))];
  if (!hit.length) return false;
  // 会议程序不开会时也常驻后台（窗口全隐藏）：有看得见的窗口（含最小化）才算开着
  const cmd = `@(Get-Process -Name ${hit.join(',')} -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }).Count`;
  return new Promise(resolve => {
    try {
      run(sys32('WindowsPowerShell\\v1.0\\powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', cmd], { windowsHide: true, timeout: 8000, encoding: 'buffer' }, (error, stdout) => {
        const n = text(stdout).trim(); resolve(error || !/^\d+$/.test(n) ? null : Number(n) > 0);
      });
    } catch { resolve(null); }
  });
}

function readOnce({ run = execFile, timeoutMs = 4000 } = {}) {
  return new Promise(resolve => {
    try {
      run(sys32('reg.exe'), ['query', KEY, '/s'], { windowsHide: true, timeout: timeoutMs, encoding: 'buffer', maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
        if (!error) return resolve({ ok: true, entries: parseRegOutput(text(stdout)) });
        // 只有「reg 正常跑完、退出码 1、没有输出」才是「这台电脑还没有任何程序用过麦克风」；
        // 超时被杀、被信号结束、其他退出码、有半截输出，一律当「这次没读成」，由调用方沿用上次结论。
        const clean = error.code === 1 && !error.killed && !error.signal && !text(stdout).trim(), denied = clean && !/^\s*$|unable to find|找不到/i.test(text(stderr)); // 拒绝访问也是退出码 1：会议伴侣照旧按没人用处理（不然离会后一直算在会），自动导出看 denied 当「看不出」
        resolve(clean ? { ok: true, entries: [], ...(denied ? { denied } : {}) } : { ok: false, entries: [], error: String(error.message || error).slice(0, 200) });
      });
    } catch (error) { resolve({ ok: false, entries: [], error: error.message }); }
  });
}

// 进程还在不在（会议程序崩溃时那一项的 Stop 会一直停在 0，不能据此一直录下去）。
function processAlive(exe, { run = execFile, names } = {}) {
  if (names !== undefined) return Promise.resolve(Array.isArray(names) && names.length
    ? names.some(n => n.toLowerCase() === String(exe).toLowerCase()) : null);
  return new Promise(resolve => {
    try {
      run(sys32('tasklist.exe'), ['/FI', `IMAGENAME eq ${exe}`, '/NH', '/FO', 'CSV'], { windowsHide: true, timeout: 4000, encoding: 'buffer' }, (error, stdout) => {
        if (error) return resolve(null); // 查不出来不下结论
        resolve(text(stdout).toLowerCase().includes(`"${String(exe).toLowerCase()}"`));
      });
    } catch { resolve(null); }
  });
}

// 定时检测：只在 start() 之后跑，stop() 后不留任何定时器。onChange(meeting|null) 只在状态变化时回调。
function createMeetingDetector({ onChange, read = readOnce, alive = processAlive, pollMs = POLL_MS, aliveEveryMs = 60000,
  setTimer = setTimeout, clearTimer = clearTimeout, now = () => Date.now() } = {}) {
  let timer = null, running = false, current = null, lastAliveCheck = 0, busy = false;
  const dead = new Set(); // 核过进程已不在的旧记录（exe|入会时间），不再每轮重核
  const key = m => m ? `${m.exe}|${m.startedAt}` : '';
  async function pick(candidates) {
    for (const c of candidates) {
      const k = key(c);
      if (dead.has(k)) continue;
      // 正在录的这一场：每分钟核一次；核不出来（null）保持在会，不因一次查询失败断录。
      if (k === key(current)) {
        if (now() - lastAliveCheck < aliveEveryMs) return c;
        lastAliveCheck = now();
        const a = await alive(c.exe);
        if (a === false) { dead.add(k); continue; }
        return c;
      }
      // 新开录：必须确认进程还在（查不出来就下轮再看，不凭旧记录开录）。
      const a = await alive(c.exe);
      if (a === true) { lastAliveCheck = now(); return c; }
      if (a === false) dead.add(k);
    }
    return null;
  }
  async function tick() {
    timer = null;
    if (!running || busy) return schedule();
    busy = true;
    try {
      const r = await read();
      const next = r.ok ? await pick(meetingCandidates(r.entries)) : current; // 读失败沿用上次结论，不因一次失败断录
      if (running && key(next) !== key(current)) { current = next; try { onChange?.(current); } catch { /* 回调自己兜底 */ } }
    } finally { busy = false; schedule(); }
  }
  function schedule() { if (running && !timer) timer = setTimer(tick, pollMs); }
  return {
    start() { if (running) return; running = true; timer = setTimer(tick, 0); },
    stop() { running = false; if (timer) clearTimer(timer); timer = null; current = null; },
    current: () => current,
    running: () => running,
  };
}

module.exports = { KEY, MEETING_EXE, POLL_MS, parseRegOutput, activeMeeting, meetingCandidates, filetimeMs, readOnce, listProcesses, processAlive, meetingOpen, createMeetingDetector };
