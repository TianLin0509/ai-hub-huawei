'use strict';

// PTY Claude / CodeAgent 的原生身份什么时候可以跟着 CLI 换。
//
// 顶层 CLI 在 TUI 里执行 /clear、/new、/resume，或者退出后在同一个 shell 里重新启动，
// 都会换一个新的 session_id。嵌套进程（模型在 Bash/PowerShell 工具里跑的 `claude -p` / `codeagent -p`）
// 和子代理会继承 CLAUDE_HUB_SESSION_ID，它们的 hook 同样带着别的 session_id 打进来。
// 两者只看 SessionStart 分不开。
//
// 真机实测：
//   - Claude Code TUI（2026-09-25）：
//       /clear：SessionEnd(旧 id, reason=clear) → 约 0.6s 后 SessionStart(新 id, source=clear)
//       /exit ：SessionEnd(旧 id, reason=prompt_input_exit)
//     判据：只有「当前绑定的会话自己先宣布结束」之后的新 SessionStart 才允许改绑。
//   - CodeAgent CLI 1.2615.02.05（2026-12-20 绿区真机探针，#2847）：
//       无 SessionEnd；TUI 启动和执行 /new（即 /new(clear)）本身不发 hook；
//       用户发下一句时先发 SessionStart(新 id, source='startup', process_id=同一顶层进程 PID)，
//       紧接着发 UserPromptSubmit(新 id, process_id=同一顶层进程 PID)（两进程并发投递，可能相差数毫秒乱序）。
//     判据（均以调用方已校验同工作目录、同记录桶、非子代理为前提）：
//       1) source 在 clear/resume/new 中 → 允许改绑；
//       2) 已记下当前绑定身份的顶层 CLI 进程 PID（且 PTY 实例未换）时：
//          - process_id === 已记 PID → 必为同一顶层 CLI 进程内换对话（/new、/clear），允许改绑（并兼容 UserPromptSubmit 抢先于 SessionStart 到达的竞态）；
//          - process_id !== 已记 PID → 必为嵌套子进程（如工具里跑的 codeagent -p），坚决拒收；
//       3) 刚从 --resume 恢复、本 PTY 生命周期尚未收到过任何旧 id hook（尚未得知顶层 PID）时：
//          - 首选由调用方通过进程树核验 process_id 是否属于本 PTY 直接拉起的顶层 CLI（topLevelCheck='top-level'）；
//          - 进程树明确判为嵌套/已退出/PTY 外进程时坚决拒收（即使此前输入过 /new 也不放行）；
//          - 仅当当前机器进程枚举不可用（topLevelCheck='unavailable'）时，退回本 PTY 键盘重置意图兜底（noteInput）。

const CLAUDE_SWITCH_SOURCES = new Set(['clear', 'resume']);
const CODEAGENT_SWITCH_SOURCES = new Set(['clear', 'resume', 'new']);
// CLI 真正退出的原因；之后在同一个 shell 里重新启动的 claude 才算接班。
const EXIT_REASONS = new Set(['prompt_input_exit', 'logout', 'other', 'bypass_permissions_disabled']);
const SWITCH_WINDOW_MS = 30_000;
const RESET_CMD_RE = /^\/(?:n(?:e(?:w)?)?|c(?:l(?:e(?:a(?:r)?)?)?)?)?(?:\s|$)/i;
const MAX_ESC_LEN = 1024;

function normalizePid(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isSafeInteger(n) && n > 0) return n;
    }
  }
  return null;
}

function createClaudeIdentitySwitch({ now = () => Date.now(), windowMs = SWITCH_WINDOW_MS, resetWindowMs = 0 } = {}) {
  const ended = new Map();      // hubSessionId -> { id, reason, at, promptId }
  const processes = new Map();  // hubSessionId -> { id, pid, token }
  const inputLines = new Map(); // hubSessionId -> { buf, token, inPaste, esc, escBuf, escSawEsc }
  const resets = new Map();     // hubSessionId -> { boundId, token, at }

  const tokenMatches = (savedToken, incomingToken) => !incomingToken || !savedToken || savedToken === incomingToken;

  function hasProcess(hubSessionId, boundId, processToken = null) {
    if (!hubSessionId || !boundId) return false;
    const proc = processes.get(hubSessionId);
    return !!(proc && proc.id === String(boundId) && tokenMatches(proc.token, processToken));
  }

  function noteProcess(hubSessionId, boundId, processId, processToken = null) {
    const pid = normalizePid(processId);
    if (!hubSessionId || !boundId || !pid) return false;
    const bid = String(boundId);
    const prev = processes.get(hubSessionId);
    if (prev && prev.id === bid && tokenMatches(prev.token, processToken)) {
      // 同一身份、同一 PTY 周期里已经锁定的顶层进程号，不被其他进程号覆写。
      if (prev.pid !== pid) return false;
      if (!prev.token && processToken) prev.token = processToken;
      resets.delete(hubSessionId);
      return true;
    }
    processes.set(hubSessionId, { id: bid, pid, token: processToken || null });
    resets.delete(hubSessionId);
    return true;
  }

  function noteInput(hubSessionId, data, { boundId = null, processToken = null } = {}) {
    if (!hubSessionId || typeof data !== 'string' || !data) return false;
    let st = inputLines.get(hubSessionId);
    if (!st || (processToken && st.token && st.token !== processToken)) {
      st = { buf: '', token: processToken || null, inPaste: false, esc: null, escBuf: '', escSawEsc: false };
      inputLines.set(hubSessionId, st);
    } else if (processToken && !st.token) {
      st.token = processToken;
    }
    // 独立的单字节 ESC（用户按 Esc 取消斜杠菜单）：立即清空行缓冲。
    if (!st.esc && !st.inPaste && data === '\x1b') {
      st.buf = '';
      return false;
    }
    let armed = false;
    for (let i = 0; i < data.length; i += 1) {
      const ch = data[i];
      if (st.esc === 'esc') {
        if (ch === '[') { st.esc = 'csi'; st.escBuf = ''; continue; }
        if (ch === ']') { st.esc = 'osc'; st.escBuf = ''; st.escSawEsc = false; continue; }
        if (ch === 'P' || ch === '_' || ch === '^') { st.esc = 'st'; st.escBuf = ''; st.escSawEsc = false; continue; }
        if (ch === 'O') { st.esc = 'ss3'; st.escBuf = ''; continue; }
        if (ch === '\\') { st.esc = null; continue; }
        // 裸 ESC 后跟普通字符：视作按了 Esc，清缓冲并继续处理当前字符。
        st.esc = null;
        if (!st.inPaste) st.buf = '';
      } else if (st.esc === 'csi') {
        if (/[@-~]/.test(ch)) {
          const seq = st.escBuf + ch;
          st.esc = null;
          st.escBuf = '';
          if (seq === '200~') { st.inPaste = true; st.buf = ''; }
          else if (seq === '201~') { st.inPaste = false; st.buf = ''; }
        } else if (st.escBuf.length < MAX_ESC_LEN) {
          st.escBuf += ch;
        } else {
          st.esc = null;
          st.escBuf = '';
        }
        continue;
      } else if (st.esc === 'osc') {
        if (ch === '\x07') { st.esc = null; st.escBuf = ''; st.escSawEsc = false; continue; }
        if (st.escSawEsc && ch === '\\') { st.esc = null; st.escBuf = ''; st.escSawEsc = false; continue; }
        st.escSawEsc = ch === '\x1b';
        if (st.escBuf.length < MAX_ESC_LEN) st.escBuf += ch;
        else { st.esc = null; st.escBuf = ''; st.escSawEsc = false; }
        continue;
      } else if (st.esc === 'st') {
        if (st.escSawEsc && ch === '\\') { st.esc = null; st.escBuf = ''; st.escSawEsc = false; continue; }
        st.escSawEsc = ch === '\x1b';
        if (st.escBuf.length < MAX_ESC_LEN) st.escBuf += ch;
        else { st.esc = null; st.escBuf = ''; st.escSawEsc = false; }
        continue;
      } else if (st.esc === 'ss3') {
        st.esc = null;
        continue;
      }

      if (ch === '\x1b') {
        st.esc = 'esc';
        continue;
      }
      if (st.inPaste) continue;

      if (ch === '\r' || ch === '\n') {
        const line = st.buf.trim();
        st.buf = '';
        if (RESET_CMD_RE.test(line)) {
          resets.set(hubSessionId, { boundId: boundId ? String(boundId) : null, token: processToken || null, at: now() });
          armed = true;
        }
        continue;
      }
      if (ch === '\x03' || ch === '\x15') {
        st.buf = '';
        continue;
      }
      if (ch === '\x7f' || ch === '\b') {
        st.buf = st.buf.slice(0, -1);
        continue;
      }
      if (ch === '\t') continue;
      if (ch >= ' ' && st.buf.length < 64) st.buf += ch;
    }
    return armed;
  }

  function commitRebind(hubSessionId, newBoundId, processId = null, processToken = null) {
    if (!hubSessionId || !newBoundId) return false;
    ended.delete(hubSessionId);
    resets.delete(hubSessionId);
    const pid = normalizePid(processId);
    if (pid) {
      processes.set(hubSessionId, { id: String(newBoundId), pid, token: processToken || null });
    } else {
      const prev = processes.get(hubSessionId);
      if (prev && tokenMatches(prev.token, processToken)) {
        processes.set(hubSessionId, { id: String(newBoundId), pid: prev.pid, token: processToken || prev.token });
      }
    }
    return true;
  }

  function observe(hubSessionId, {
    event, boundId, incomingId, source = null, reason = null, agentId = null, promptId = null,
    endOptional = false, processId = null, processToken = null, topLevelCheck = null, hasProcessEvidence = false,
  } = {}) {
    if (!hubSessionId || !incomingId) return { action: 'ignore', why: 'no-identity' };
    if (agentId) return { action: 'ignore', why: 'subagent' };
    const incomingPid = normalizePid(processId);
    if (event === 'session-end') {
      if (!boundId || incomingId !== boundId) return { action: 'ignore', why: 'foreign-end' };
      ended.set(hubSessionId, { id: boundId, reason: reason || null, at: now(), promptId: promptId || null });
      return { action: 'record-end' };
    }
    if (event !== 'session-start' && event !== 'prompt') return { action: 'ignore', why: 'not-lifecycle' };
    if (!boundId || incomingId === boundId) {
      if (boundId && incomingId === boundId && incomingPid) noteProcess(hubSessionId, boundId, incomingPid, processToken);
      return { action: 'same' };
    }

    const src = String(source || '');
    const end = ended.get(hubSessionId);
    const proc = processes.get(hubSessionId);
    const procValid = !!(proc && proc.id === boundId && tokenMatches(proc.token, processToken));

    // CodeAgent（不登记 SessionEnd）：调用方确认工作目录和记录目录都对得上之后：
    //   1) 已锁下顶层 CLI PID 时，所有改绑来源先统一校验进程归属：缺失 PID、非 top-level 或不同 PID 一律拒收；
    //   2) 尚未锁下 PID 时：
    //      - source 在 clear/resume/new 中（且未被进程树判为嵌套/外部）→ 放行；
    //      - startup 或抢先到达的 prompt：
    //        * 进程树从 X-Hub-Hook-Pid 确认属于本 PTY 直接启动的顶层 CLI（topLevelCheck='top-level'）→ 放行并锁定其 CLI PID；
    //        * 进程树判为嵌套/已退出/无 CLI 宿主/PTY 外 → 坚决拒收，不走键盘兜底；
    //        * 缺失进程标识（无 incomingPid 且无 hasProcessEvidence）→ 一律拒收（missing-process-id）；
    //        * 仅携带有效 hook 进程标识且当前机器进程枚举不可用（'unavailable'）时，退回本 PTY 键盘重置意图兜底。
    // 注意：endOptional 分支不在 observe 阶段提前覆写 processes/resets，由调用方在 updateSessionTranscriptBinding
    // 真正落盘成功后再调 commitRebind，避免被 fork 守卫拒绝时把原合法绑定状态冲掉。
    if ((!end || end.id !== boundId) && endOptional) {
      if (procValid) {
        // 已锁下顶层 PID 时，所有来源（含 clear/resume/new）缺失 PID、进程树拒收或 PID 不一致一律拒收。
        if (topLevelCheck && topLevelCheck !== 'top-level' && topLevelCheck !== 'unavailable') {
          return { action: 'ignore', why: 'foreign-process' };
        }
        if (!incomingPid || proc.pid !== incomingPid) {
          return { action: 'ignore', why: 'foreign-process' };
        }
        if (event === 'session-start' && CODEAGENT_SWITCH_SOURCES.has(src)) {
          return { action: 'rebind', cycleId: null, via: 'switch-source' };
        }
        if (src === 'startup' || event === 'prompt') {
          return { action: 'rebind', cycleId: null, via: 'same-process' };
        }
      }
      if (event === 'session-start' && CODEAGENT_SWITCH_SOURCES.has(src)) {
        if (topLevelCheck && topLevelCheck !== 'top-level' && topLevelCheck !== 'unavailable') {
          return { action: 'ignore', why: 'foreign-process' };
        }
        return { action: 'rebind', cycleId: null, via: 'switch-source' };
      }
      if ((src === 'startup' || event === 'prompt') && !procValid) {
        if (!incomingPid && !hasProcessEvidence) {
          return { action: 'ignore', why: 'missing-process-id' };
        }
        if (topLevelCheck === 'top-level') {
          return { action: 'rebind', cycleId: null, via: 'verified-top-level' };
        }
        if (topLevelCheck === 'unavailable') {
          const reset = resets.get(hubSessionId);
          const resetOk = !!(reset
            && (!reset.boundId || reset.boundId === boundId)
            && tokenMatches(reset.token, processToken)
            && (!(resetWindowMs > 0) || now() - reset.at <= resetWindowMs));
          if (resetOk) {
            return { action: 'rebind', cycleId: null, via: 'armed-reset' };
          }
        }
        if (topLevelCheck && topLevelCheck !== 'unavailable') {
          return { action: 'ignore', why: 'foreign-process' };
        }
      }
    }

    if (event !== 'session-start') return { action: 'ignore', why: 'not-lifecycle' };
    if (!end || end.id !== boundId) return { action: 'ignore', why: 'bound-session-still-running' };
    const accepted = CLAUDE_SWITCH_SOURCES.has(src)
      ? now() - end.at <= windowMs
      : src === 'startup' && EXIT_REASONS.has(String(end.reason || ''));
    if (!accepted) return { action: 'ignore', why: `unproven-${src || 'unknown'}-after-${end.reason || 'end'}` };
    ended.delete(hubSessionId);
    resets.delete(hubSessionId);
    // SessionEnd 的 prompt_id 标识这次 /clear 的执行周期（R7：一个周期只确认一条提交）。
    return { action: 'rebind', cycleId: end.promptId || null, via: 'session-end' };
  }

  function forget(hubSessionId) {
    ended.delete(hubSessionId);
    processes.delete(hubSessionId);
    inputLines.delete(hubSessionId);
    resets.delete(hubSessionId);
  }

  return {
    observe,
    hasProcess,
    noteProcess,
    noteInput,
    commitRebind,
    forget,
    _ended: ended,
    _processes: processes,
    _resets: resets,
  };
}

// /clear、/compact 的提交确认：谁该被哪个信号确认，由 claude-local-command-acks 决定
// （按会话、命令、提交顺序、执行周期归属；第 5 轮 R7）。这里保留旧入口名。
const { localCommandAcksFor, parseLocalCommand } = require('./claude-local-command-acks');

function claudeLocalCommand(text) {
  const parsed = parseLocalCommand(text);
  return parsed ? parsed.command : null;
}

function observeClaudeLocalCommand(manager, sessionId, command, args = '') {
  if (!['clear', 'compact'].includes(command)) throw new Error('unsupported Claude local command: ' + command);
  return localCommandAcksFor(manager).register(sessionId, command, args);
}

const observeClaudeClearCommand = (manager, sessionId) => observeClaudeLocalCommand(manager, sessionId, 'clear');

module.exports = {
  createClaudeIdentitySwitch, claudeLocalCommand, observeClaudeLocalCommand, observeClaudeClearCommand,
  SWITCH_WINDOW_MS, EXIT_REASONS,
};
