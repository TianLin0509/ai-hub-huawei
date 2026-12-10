'use strict';
// 实时工作状态本地识别器（2026-12-09 广场 v2）：
// 严格遵循隐私红线——绝不读取窗口标题、文件名、网址或聊天内容，仅结合本机 AI Hub 会话/专注/会议状态与前台应用进程名（如 code / powerpnt / winword / wemeetapp），
// 在本地映射为固定枚举状态词（working / coding / meeting / ppt / writing / research / discuss / focus / lunch / idle / sleep）。
const { spawn } = require('node:child_process');
const { LIVE_STATUSES } = require('./schema');

const PROC_RULES = Object.freeze([
  {
    status: 'meeting',
    reason: '检测到会议软件在前台',
    names: new Set([
      'wemeetapp', 'tencentmeeting', 'teams', 'ms-teams', 'zoom', 'lync',
      'welinkmeeting', 'cloudlink', 'feishumeeting', 'dingtalkmeeting', 'webex', 'ciscojabber',
    ]),
  },
  {
    status: 'coding',
    reason: '检测到开发工具在前台',
    names: new Set([
      'code', 'code - insiders', 'cursor', 'windsurf', 'trae', 'devenv', 'idea64', 'idea',
      'pycharm64', 'pycharm', 'webstorm64', 'webstorm', 'goland64', 'goland', 'clion64', 'clion',
      'rider64', 'rider', 'studio64', 'eclipse', 'sublime_text', 'notepad++',
      'windowsterminal', 'wt', 'powershell', 'pwsh', 'cmd', 'mintty', 'git-bash',
      'matlab', 'mobaxterm', 'finalshell', 'xshell', 'securecrt', 'putty', 'zed',
    ]),
  },
  {
    status: 'ppt',
    reason: '检测到演示文稿软件在前台',
    names: new Set(['powerpnt', 'wpp', 'keynote']),
  },
  {
    status: 'writing',
    reason: '检测到文档或邮件软件在前台',
    names: new Set([
      'winword', 'wps', 'typora', 'obsidian', 'notion', 'onenote',
      'xmind', 'visio', 'outlook', 'foxmail', 'thunderbird', 'wordpad', 'notepad',
    ]),
  },
  {
    status: 'discuss',
    reason: '检测到团队沟通软件在前台',
    names: new Set(['welink', 'wechat', 'weixin', 'wxwork', 'feishu', 'lark', 'dingtalk', 'slack', 'qq']),
  },
  {
    status: 'research',
    reason: '检测到浏览器或阅读器在前台',
    names: new Set([
      'chrome', 'msedge', 'firefox', 'brave', 'arc', 'opera', 'vivaldi',
      'acrord32', 'acrobat', 'foxitpdfreader', 'foxitreader', 'sumatrapdf', 'wpspdf', 'cajviewer',
    ]),
  },
  {
    status: 'working',
    reason: '检测到办公工具在前台',
    names: new Set(['excel', 'et', 'figma', 'draw.io', 'postman', 'apifox', 'navicat', 'dbeaver', 'datagrip', 'wireshark']),
  },
]);

const HUB_SELF_PROCS = new Set(['electron', 'ai-hub', 'ai hub', 'aihub']);

function normalizeProcName(raw) {
  return String(raw || '').trim().toLowerCase().replace(/\.exe$/i, '');
}

function classifyProcessName(raw) {
  const name = normalizeProcName(raw);
  if (!name || HUB_SELF_PROCS.has(name)) return null;
  for (const rule of PROC_RULES) {
    if (rule.names.has(name)) return { status: rule.status, reason: rule.reason, source: 'app' };
  }
  return null;
}

function classifySession(info = {}) {
  const scene = String(info.sceneId || info.scene || '').toLowerCase();
  const title = String(info.title || info.name || '').toLowerCase();
  const blob = `${scene} ${title}`;
  if (info.meetingId || /roundtable|team|圆桌|评审|讨论|对齐/.test(blob)) {
    return { status: 'discuss', reason: '正在 AI Hub 进行讨论或评审', source: 'session' };
  }
  if (/ppt|slide|胶片|汇报|演示/.test(blob)) {
    return { status: 'ppt', reason: '正在 AI Hub 制作演示材料', source: 'session' };
  }
  if (/writ|report|doc|周报|文档|方案|总结|邮件|写作/.test(blob)) {
    return { status: 'writing', reason: '正在 AI Hub 撰写材料或方案', source: 'session' };
  }
  if (/research|study|调研|查资料|检索|论文|阅读/.test(blob)) {
    return { status: 'research', reason: '正在 AI Hub 调研查资料', source: 'session' };
  }
  if (/\bcode\b|\bfix\b|\bbug\b|\btest\b|refactor|代码|调试|开发|重构|实现/.test(blob)) {
    return { status: 'coding', reason: '正在 AI Hub 敲代码', source: 'session' };
  }
  return { status: 'working', reason: '正在 AI Hub 推进任务', source: 'session' };
}

function isLunchWindow(nowMs) {
  const d = new Date(nowMs);
  const mins = d.getHours() * 60 + d.getMinutes();
  return mins >= 11 * 60 + 50 && mins <= 13 * 60 + 10;
}

// 综合本地实时信号推断当前状态；仅返回白名单枚举与一句不含私密信息的中文说明。
function detectLiveStatus({
  inMeeting = false,
  focusActive = false,
  assistantBusy = false,
  sessions = [],
  foregroundApp = '',
  idleSec = 0,
  now = Date.now(),
} = {}) {
  const idle = Math.max(0, Number(idleSec) || 0);
  if (inMeeting) return { status: 'meeting', reason: '检测到你正在会议中', source: 'meeting' };
  if (focusActive) return { status: 'focus', reason: '专注计时进行中', source: 'focus' };
  if (idle >= 600) return { status: 'sleep', reason: '已静置 10 分钟以上', source: 'idle' };

  // 2026-12-10：前台软件优先于后台会话（在 Word/PPT/浏览器/WeLink 时如实显示当前前台工作，不再被后台代码会话一律判成「码代码」；
  // 只有前台就是 AI Hub 自身或未识别到外部软件时，才回退到 AI Hub 活跃会话状态）。
  const procHit = classifyProcessName(foregroundApp);
  if (procHit && idle < 240) return procHit;

  const activeList = Array.isArray(sessions) ? sessions.filter(s => s && s.active) : [];
  if (activeList.length) {
    return classifySession(activeList[0]);
  }
  if (assistantBusy) return { status: 'research', reason: '助理正在帮你查资料', source: 'assistant' };

  const recentList = Array.isArray(sessions) ? sessions.filter(s => s && s.recent) : [];
  if (recentList.length && idle < 180) {
    // 来源记成 recent：会话这一刻没在跑，只是 3 分钟内动过（广场照样显示，桌宠不当作在干活，Issue #1019）。
    return { ...classifySession(recentList[0]), source: 'recent' };
  }

  if (idle >= 180) {
    if (isLunchWindow(now)) return { status: 'lunch', reason: '午饭时段暂离，自动切为干饭中', source: 'time' };
    return { status: 'idle', reason: '暂时休息一下', source: 'idle' };
  }
  return { status: 'working', reason: '正在电脑前活跃办公', source: 'active' };
}

// Windows 前台进程名轻探针：单常驻隐藏进程、仅读进程可执行名（绝不读窗口标题），父进程退出自动销毁。
function buildForegroundProcScript(parentPid, intervalSec) {
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$ProgressPreference = 'SilentlyContinue'",
    "Add-Type -Namespace HubCommunity -Name FgProc -MemberDefinition '" + [
      '[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
      '[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);',
    ].join(' ') + "'",
    "$last = ''",
    'while ($true) {',
    '  if (-not (Get-Process -Id ' + Number(parentPid) + ' -ErrorAction SilentlyContinue)) { exit 0 }',
    "  $name = ''",
    '  try {',
    '    $h = [HubCommunity.FgProc]::GetForegroundWindow()',
    '    if ($h -ne [IntPtr]::Zero) {',
    '      [uint32]$fgPid = 0',
    '      [void][HubCommunity.FgProc]::GetWindowThreadProcessId($h, [ref]$fgPid)',
    '      if ($fgPid -gt 0) {',
    '        $p = [System.Diagnostics.Process]::GetProcessById([int]$fgPid)',
    '        if ($p -and $p.ProcessName) { $name = $p.ProcessName }',
    '      }',
    '    }',
    '  } catch {}',
    '  if ($name -ne $last) { [Console]::Out.WriteLine("P " + $name); [Console]::Out.Flush(); $last = $name }',
    '  Start-Sleep -Seconds ' + Math.max(5, Number(intervalSec) || 10),
    '}',
  ].join('\n');
}

function createForegroundAppWatch({ platform = process.platform, spawnFn = spawn, intervalSec = 10, logger = console } = {}) {
  let child = null;
  let current = '';
  let stopped = true;
  function handleLine(line) {
    const text = String(line || '').trim();
    if (!text.startsWith('P')) return;
    current = normalizeProcName(text.slice(1));
  }
  function start() {
    if (platform !== 'win32' || child) return false;
    stopped = false;
    try {
      const encoded = Buffer.from(buildForegroundProcScript(process.pid, intervalSec), 'utf16le').toString('base64');
      child = spawnFn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      logger.warn?.('[community] foreground app watch unavailable:', e && e.message);
      child = null;
      return false;
    }
    const me = child;
    let buf = '';
    child.stdout.on('data', chunk => {
      if (child !== me || stopped) return;
      buf += chunk.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        handleLine(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    child.on('error', () => {
      if (child === me) { child = null; current = ''; try { me.kill(); } catch {} }
    });
    child.on('exit', () => {
      if (child === me) { child = null; current = ''; }
    });
    return true;
  }
  function stop() {
    stopped = true;
    const me = child;
    child = null;
    current = '';
    if (me) try { me.kill(); } catch {}
  }
  return {
    start,
    stop,
    current: () => current,
    isRunning: () => !!child,
    _handleLine: handleLine,
  };
}

function sanitizeDetectedStatus(raw) {
  const s = typeof raw === 'string' ? raw : (raw && typeof raw.status === 'string' ? raw.status : '');
  const reason = raw && typeof raw === 'object' && typeof raw.reason === 'string' ? raw.reason : '';
  const source = raw && typeof raw === 'object' && LIVE_SOURCES.has(raw.source) ? raw.source : '';
  return { status: LIVE_STATUSES.includes(s) ? s : '', reason, ...(source ? { source } : {}) };
}

// 识别来源（2026-12-11 Issue #1019）：桌宠据此区分「真有活在跑」（前台软件、会话在跑）和「人在电脑前」的兜底判断。
const LIVE_SOURCES = new Set(['meeting', 'focus', 'idle', 'app', 'session', 'recent', 'assistant', 'time', 'active']);

// 驻留防抖平滑器（2026-12-09 广场 v2.1）：
// 会议 / 专注 / 静置打盹立刻生效；日常应用切换需连续稳定 confirmSamples 次采样才切换，避免切去瞥一眼消息就来回跳动。
function createStatusSmoother({ confirmSamples = 2, instantStatuses = ['meeting', 'focus', 'sleep'] } = {}) {
  const instant = new Set(instantStatuses);
  let committed = null;
  let pending = null;
  let streak = 0;
  return {
    push(sample) {
      const clean = sanitizeDetectedStatus(sample);
      if (!clean.status) return committed || clean;
      if (!committed || instant.has(clean.status) || clean.status === committed.status) {
        committed = clean;
        pending = null;
        streak = 0;
        return committed;
      }
      if (pending && pending.status === clean.status) {
        streak += 1;
      } else {
        pending = clean;
        streak = 1;
      }
      if (streak >= Math.max(1, Number(confirmSamples) || 2)) {
        committed = clean;
        pending = null;
        streak = 0;
      }
      return committed;
    },
    current: () => committed || { status: '', reason: '' },
    reset() { committed = null; pending = null; streak = 0; },
  };
}

module.exports = {
  PROC_RULES,
  normalizeProcName,
  classifyProcessName,
  classifySession,
  detectLiveStatus,
  createStatusSmoother,
  createForegroundAppWatch,
  sanitizeDetectedStatus,
  LIVE_SOURCES,
  buildForegroundProcScript,
};
