'use strict';

const fs = require('fs');
const path = require('path');
const { KIND_LABELS } = require('./ai-kinds.js');
const {
  ATTEMPT_ABSENT,
  ATTEMPT_ACCEPTED,
  ATTEMPT_AWAITING_BINDING,
  ATTEMPT_COMPLETED,
  ATTEMPT_FAILED,
  ATTEMPT_INTERRUPTED,
  ATTEMPT_PREPARED,
  ATTEMPT_RECOVERING,
  ATTEMPT_RUNNING,
  ATTEMPT_SUBMITTING,
  ATTEMPT_SUPERSEDED,
  createAttemptId,
  createRunId,
  isTerminalAttemptStatus,
  promptFingerprint,
  attemptEventMatches,
  assistantLimitRefusal,
} = require('./groupchat-attempt-protocol.js');
const devWorkbenchFeed = require('./dev-workbench-feed');
const transcript = require('./group-chat-transcript');
const { remapForkedGroupState } = require('./group-chat-fork');
const { checkCompaction } = require('./context-compaction');
const { canRetryRoomQueueMessage } = require('./groupchat-native-member');

// 「已读」游标只能由真正送进 CLI 的 prompt 推进（2026-09-26）。
// 缺席（dormant/不可达）和发送失败的成员这一轮什么都没收到：以前 completeTurn 把它们的
// 游标一并推到末尾，结果它们永远收不到漏掉的那段发言；首次参与就失败的成员还会被当成
// 老成员，从此拿不到群规则和群聊记录路径。没带 promptDelivered 的老调用方保持原样。
function wasPromptDelivered(result) {
  if (!result || !result.sid) return false;
  if (result.promptDelivered === false || (result.promptDelivered === null && result.finality === 'unknown')) return false;
  return result.status !== 'absent';
}

// 群成员名单只写「名字 + CLI/模型」，不写角色、职责或立场（用户明确反对给 AI 预设角色）。
function normalizeRoster(roster) {
  if (!Array.isArray(roster)) return null;
  const seen = new Set();
  const out = [];
  for (const item of roster) {
    if (!item || !item.sid) continue;
    const sid = String(item.sid);
    if (seen.has(sid)) continue;
    seen.add(sid);
    out.push({
      sid,
      name: String(item.name || item.displayName || item.kind || 'AI'),
      cli: item.kind || item.cli ? String(item.kind || item.cli) : '',
      model: item.model ? String(item.model) : '',
    });
  }
  return out;
}

function rosterMemberLabel(entry) {
  const detail = [entry.cli, entry.model].filter(Boolean).join(' / ');
  return detail ? `${entry.name}（${detail}）` : entry.name;
}

function buildRosterBlock(roster, selfSid) {
  if (!roster || roster.length === 0) return '';
  const lines = roster.map(entry => `- ${rosterMemberLabel(entry)}${entry.sid === selfSid ? '（你）' : ''}`);
  return ['## 群成员', ...lines].join('\n');
}

/** 名单增减时给老成员的一行提示；没有增减返回空串。 */
function buildRosterChangeLine(previous, roster, selfSid) {
  if (!Array.isArray(previous) || !roster) return '';
  const before = new Set(previous.map(entry => entry && String(entry.sid)));
  const now = new Set(roster.map(entry => entry.sid));
  const joined = roster.filter(entry => !before.has(entry.sid) && entry.sid !== selfSid);
  const left = previous.filter(entry => entry && !now.has(String(entry.sid)) && String(entry.sid) !== selfSid);
  if (joined.length === 0 && left.length === 0) return '';
  const parts = [];
  if (joined.length) parts.push(`新加入 ${joined.map(rosterMemberLabel).join('、')}`);
  if (left.length) parts.push(`已离开 ${left.map(entry => rosterMemberLabel({ name: 'AI', ...entry })).join('、')}`);
  const current = roster.map(entry => entry.name).join('、');
  return `（群成员变更：${parts.join('；')}。当前成员：${current}）`;
}

// 过程汇报（recordProgressUpdate 写入的 `UPDATE: …`）也是一条 assistant 消息，
//   role / turnNum / sid 与正式答复完全一样，而且落盘更早。凡是按「本轮 + 本席位」
//   找答复的地方都必须先把它排掉，否则它会顶替正式答复：跑空时被当成答案存档，
//   有答复时被就地改写、丢掉 a{n}-{memberId} 身份。
const PROGRESS_UPDATE_STATUS = 'progress_update';
// 同一轮同一席位最多留这么多条过程汇报；再多就原地改写最后一条。
const MAX_PROGRESS_UPDATES_PER_STEP = 40;
const isProgressUpdateMessage = message => !!message && message.status === PROGRESS_UPDATE_STATUS;

// 投研场景反空话禁用词：命中即要求重写为有数字/来源的判断。
const BANNED_PHRASES = ['基本面良好', '前景广阔', '值得关注', '拭目以待', '综合来看值得', '具有投资价值'];

const STATE_VERSION = 4;
// 增量注入的预算（字符）。超出就不再往 prompt 里塞更早的发言，改成给出群聊记录 md
// 的路径 + 消息序号，让 AI 自己去读（core/group-chat-transcript.js）。
//
// 为什么要有上限：新成员和分支进来的成员游标是 0，「增量」等于整段历史 ——
// 2026-09-17 之前这里没有任何上限，长群聊里加一个人，第一条 prompt 就能顶爆上下文。
// 老成员每轮只有队友的新发言，正常远低于这个数，行为不变。
const HISTORY_INLINE_BUDGET = 40000;
// 单条发言的内联上限。超过只给开头，并在原地标注「全文见记录 #序号」——
// 截断必须看得见，静默吃掉半条发言比不给更糟。
const SINGLE_MESSAGE_INLINE_LIMIT = 16000;
const MAX_ATTEMPT_HISTORY = 300;
const MAX_ATTEMPT_EVENTS = 500;
const TRANSIENT_RENAME_CODES = new Set(['EACCES', 'EBUSY', 'EPERM']);
const ATOMIC_RENAME_RETRIES = 80;
const ATOMIC_RENAME_DELAY_MS = 15;
const _renameSleepCell = new Int32Array(new SharedArrayBuffer(4));

function atomicWriteUtf8(filePath, text) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    for (let attempt = 0; ; attempt += 1) {
      try {
        fs.renameSync(tmp, filePath);
        break;
      } catch (error) {
        if (!error || !TRANSIENT_RENAME_CODES.has(error.code) || attempt >= ATOMIC_RENAME_RETRIES) throw error;
        Atomics.wait(_renameSleepCell, 0, 0, ATOMIC_RENAME_DELAY_MS);
      }
    }
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
  }
}

function arenaPromptsDir(hubDataDir) {
  return path.join(hubDataDir, 'arena-prompts');
}

function groupChatStatePath(hubDataDir, meetingId) {
  return path.join(arenaPromptsDir(hubDataDir), `${meetingId}-groupchat.json`);
}

function cleanup(hubDataDir, meetingId) {
  _cache.get(`${hubDataDir}::${meetingId}`)?.cancelPendingSave(); // 不让攒着的保存把删掉的文件写回来
  const fp = groupChatStatePath(hubDataDir, meetingId);
  try {
    if (fs.existsSync(fp)) fs.unlinkSync(fp);
  } catch {}
  try { require('./groupchat-tool-compact').cleanupGroupToolOutputs(hubDataDir, meetingId); } catch {}
  transcript.cleanupTranscript(hubDataDir, meetingId);
}

function rawMessageAnchor(meetingId, messageId) {
  return `raw://group/${meetingId}/msg/${messageId}`;
}

function _clone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

/**
 * 把一次派发的身份收成可存档的最小形状：谁、第几步、第几次尝试、属于哪个 run。
 * 没有 stepIndex 就不算一次「有身份的派发」（普通群聊发言就是这种），返回空对象，
 * 消息形状与老版本逐字一致 —— 老状态文件、老渲染路径都不受影响。
 */
function normalizeDispatchMeta(dispatch) {
  if (!dispatch || typeof dispatch !== 'object') return {};
  const stepIndex = Number(dispatch.stepIndex);
  if (!Number.isInteger(stepIndex) || stepIndex < 0) return {};
  const labels = (Array.isArray(dispatch.toLabels) ? dispatch.toLabels : [])
    .map(x => String(x || '').trim()).filter(Boolean).slice(0, 8);
  const memberIds = (Array.isArray(dispatch.toMemberIds) ? dispatch.toMemberIds : [])
    .map(x => String(x || '').trim()).filter(Boolean).slice(0, 8);
  return {
    dispatch: {
      kind: String(dispatch.kind || 'workflow'),
      stepIndex,
      attempt: Number(dispatch.attempt) > 0 ? Number(dispatch.attempt) : 1,
      runId: dispatch.runId ? String(dispatch.runId) : null,
      role: dispatch.role ? String(dispatch.role) : '',
      ...(dispatch.kind==='delivery' ? {
        goal:typeof dispatch.goal==='string'?dispatch.goal:'',
        stageName:typeof dispatch.stageName==='string'?dispatch.stageName:'',
      } : {}),
    },
    toMemberIds: memberIds,
    toLabels: labels,
  };
}

// ── 真实用户补充的逐成员账本 ──────────────────────────────────────────────
// 群聊里 role==='user' 的消息有三种来源：维护者真的打进去的话、循环引擎自己生成的
// 阶段指令（派工卡片）、以及系统提示。只有第一种才是「需要送到每位成员手里的新要求」。
// 光看 role 分不出来，所以消息上带一个 origin；旧状态文件里没有这个字段的一律不进账本，
// 免得升级之后把历史派工指令当成用户的新需求重新灌给 agent。
const ORIGIN_USER = 'user';
const ORIGIN_HUB = 'hub';
const ORIGIN_SYSTEM = 'system';
// 补充**不设长度上限**。2026-09-08 合并位复现：原来在 8000 字处截断后照样把这条标成
// 「已送达」，于是长补充的后半截被悄悄吃掉，而账本认为它已经送到、不会再补发 ——
// 等于丢消息。上限本来也不是需求里要的东西（任务书写的是「长内容不能静默截断」），
// 直接去掉。真正的大 payload 由 sendToPty 的分块投喂链路负责，不该在这里砍。
const MAX_SUPPLEMENT_LEDGER = 500;
const NEWLINE = String.fromCharCode(10);

function _seqList(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    const n = Number(item);
    if (Number.isInteger(n) && n > 0 && !out.includes(n)) out.push(n);
  }
  return out.sort((a, b) => a - b).slice(-MAX_SUPPLEMENT_LEDGER);
}

function normalizeSupplementLedger(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const out = { pendingBySid: {}, deliveredBySid: {} };
  for (const key of ['pendingBySid', 'deliveredBySid']) {
    const table = source[key] && typeof source[key] === 'object' ? source[key] : {};
    for (const [sid, seqs] of Object.entries(table)) {
      if (!sid) continue;
      const list = _seqList(seqs);
      if (list.length) out[key][sid] = list;
    }
  }
  return out;
}

function _memberLabel(member) {
  if (!member) return 'AI';
  return member.displayName || member.alias || KIND_LABELS[member.kind] || member.kind || member.memberId || 'AI';
}


// 2026-06-05 联邦记忆下线：原 MEMORY_DISCIPLINE_PROMPT 教各家 AI 写 memory 的指令段已删除。
// 记忆维护完全交给 Claude/Codex 各自原生 auto-memory 能力，群聊 prompt 不再越俎代庖。

// 产物落点：跟着 workspace 走，不再写死 home 下的公共 artifacts 目录。
// 旧写法 `C:\Users\you\artifacts\` 是 workspace 重构之前的遗留，结果是
// 三家 AI 都老老实实把报告写回用户最想摆脱的 home 目录 —— 规则层没跟上目录层
// 的重构，AI 就会照旧规则执行（2026-07-28）。
function artifactsInstruction(workspace) {
  const dir = workspace && String(workspace).trim()
    ? `${String(workspace).replace(/[\\/]+$/, '')}\\artifacts\\`
    : '当前工作目录下的 artifacts\\';
  return `HTML 产物写入 ${dir}{msgId}-{name}.html，贴绝对路径并简述结果。`;
}

function buildSystemPromptText(displayName, scene, opts = {}) {
  const name = displayName || 'AI';
  // 新建群聊默认是 general。场景文件可以由用户自定义，不能据文件名推断所有群都在写代码。
  const hint = require('./group-scene-hint').resolveSceneHint(opts.sceneHint, {
    env: opts.env, dataDir: opts.dataDir,
  });
  const development = scene === 'dev' || scene === 'coding' || hint?.engineering;
  const parts = [
    '## 规则',
    `- 这里是AI群聊，你是${name}。可赞同、反对、追问、反问用户及其他群聊队友或另起话题。`,
    '- 独到见解 > 全面但泛泛而谈。',
    ...(require('./coding-model-policy').enabled() ? [
      '- 先看本轮“用户”的要求和你的分工。历史发言、引用会话和日志只供参考，不重做旧任务，也不替其他成员发言或招募小队。',
      development
        ? '- 编码协作先核对队友已做的事，补充自己的证据。排查时给复现条件和具体位置，改动后说明实际跑过的测试。'
        : '- 结合队友已做的事补充自己的证据，按本轮任务要求回答。有改动时说明实际验证结果。',
      '- 只读复核不改文件。由群聊自动投递本次回复，无需再发一次。',
    ] : []),
    '',
    '## 群聊发言格式',
    '群聊发言结论先行，附 2–4 条要点；不加检查顺序、下一步清单和「白话解读」收尾，覆盖通用规则中的单人会话收尾要求。负责人模式下，只有负责人向用户做阶段汇报、需拍板和结项汇报时使用完整收尾。',
    '',
    '## 输出',
    artifactsInstruction(opts.workspace),
  ];
  if (hint) parts.push('', hint.instruction);
  // AI 编排模式：编排员守则或成员说明（只随首次系统规则发送）。
  if (typeof opts.extraRules === 'string' && opts.extraRules.trim()) parts.push('', opts.extraRules.trim());
  return parts.join('\n');
}

// 流式展示内容合并着存（2026-12-23）：状态是整份重写的，长群一次要几十到几百毫秒，成员边答边存会占满主线程。
// 间隔按上一次存盘耗时的 10 倍放宽，存盘最多占主线程约十分之一。Hub 被强杀最多少这一段的过程展示；
// 派发、发言、结算仍立即存，并带上还没存的展示内容。AI_HUB_GROUP_STREAM_SAVE=0 退回每次都存。
const STREAM_SAVE_MIN_MS = 500;
const STREAM_SAVE_MAX_MS = 5000;
const SAVE_RETRY_MAX_MS = 30_000;

class GroupChatOrchestrator {
  constructor(hubDataDir, meetingId) {
    this.hubDataDir = hubDataDir;
    this.meetingId = meetingId;
    this.state = {
      schemaVersion: STATE_VERSION,
      meetingId,
      currentTurn: 0,
      currentMode: 'idle',
      revision: 0,
      activeRun: null,
      messages: [],
      nextMessageSeq: 1,
      lastDeliveredIdx: {},
      lastDeliveredSeq: {},
      memberIdsBySid: {},
      attempts: {},
      attemptEvents: [],
      // Exact prompts prepared for the current in-flight turn.  Keeping this
      // durable makes a post-crash/manual resend faithful to the original
      // system+delta prompt instead of degrading to the raw user line.
      pendingPrompts: {},
      // 真实用户补充（群聊插话）的逐成员投递账本。见 appendUserSupplement 的注释。
      userSupplements: { pendingBySid: {}, deliveredBySid: {} },
      // 群规则 / 成员名单的逐成员送达回执：{ peakContext, roster, rulesDeliveredAt }。
      // 压缩检测（已用上下文跌破峰值一半）后重发一次群规则；名单增减时附一行变更。
      groupContextBySid: {},
      // buildFirstDelta 准备好、尚未确认送达的部分；送达后才并入上面的回执。
      groupContextPendingBySid: {},
      turns: [],
      aiStats: {},
    };
    this._activePrompts = {};
    // md 存档的去重指纹与表头标题：进程内缓存，不进状态文件（它们不是事实，是投影）。
    this._transcriptSignature = null;
    this._meetingTitle = '';
    this._loadState();
  }

  _stateFilePath() {
    return groupChatStatePath(this.hubDataDir, this.meetingId);
  }

  _loadState() {
    const fp = this._stateFilePath();
    if (!fs.existsSync(fp)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(fp, 'utf-8'));
      if (raw && raw.meetingId === this.meetingId) {
        const { summarySegments, ...rest } = raw;
        this.state = {
          schemaVersion: STATE_VERSION,
          currentMode: 'idle',
          turns: [],
          aiStats: {},
          ...rest,
          schemaVersion: STATE_VERSION,
          meetingId: this.meetingId,
          messages: Array.isArray(raw.messages) ? raw.messages : [],
          lastDeliveredIdx: raw.lastDeliveredIdx && typeof raw.lastDeliveredIdx === 'object' ? raw.lastDeliveredIdx : {},
          lastDeliveredSeq: raw.lastDeliveredSeq && typeof raw.lastDeliveredSeq === 'object' ? raw.lastDeliveredSeq : {},
          memberIdsBySid: raw.memberIdsBySid && typeof raw.memberIdsBySid === 'object' ? raw.memberIdsBySid : {},
          attempts: raw.attempts && typeof raw.attempts === 'object' ? raw.attempts : {},
          attemptEvents: Array.isArray(raw.attemptEvents) ? raw.attemptEvents.slice(-MAX_ATTEMPT_EVENTS) : [],
          revision: Math.max(0, Number(raw.revision) || 0),
          activeRun: raw.activeRun && typeof raw.activeRun === 'object' ? raw.activeRun : null,
          pendingPrompts: raw.pendingPrompts && typeof raw.pendingPrompts === 'object' ? raw.pendingPrompts : {},
          userSupplements: normalizeSupplementLedger(raw.userSupplements),
          groupContextBySid: raw.groupContextBySid && typeof raw.groupContextBySid === 'object' ? raw.groupContextBySid : {},
          groupContextPendingBySid: raw.groupContextPendingBySid && typeof raw.groupContextPendingBySid === 'object'
            ? raw.groupContextPendingBySid : {},
        };
        let nextMessageSeq = 1;
        for (const message of this.state.messages) {
          if (!message || typeof message !== 'object') continue;
          if (!Number.isInteger(message.seq) || message.seq <= 0) message.seq = nextMessageSeq;
          nextMessageSeq = Math.max(nextMessageSeq, message.seq + 1);
        }
        this.state.nextMessageSeq = Math.max(nextMessageSeq, Number(raw.nextMessageSeq) || 1);
        // Stable delivery cursors survive message array insertion/removal.
        for (const [sid, indexValue] of Object.entries(this.state.lastDeliveredIdx || {})) {
          if (Number.isInteger(this.state.lastDeliveredSeq[sid])) continue;
          const message = this.state.messages[Number(indexValue)];
          this.state.lastDeliveredSeq[sid] = message && Number.isInteger(message.seq) ? message.seq : 0;
        }
        // 2026-07-20 maintainer [修#9]：崩溃/重启后的悬空轮标记——用户消息所在轮没有任何
        //   turn 记录时，给该消息打"已被重启打断"标记（此前问题孤悬、无任何提示）。
        const turnNums = new Set((this.state.turns || []).map(t => t && t.n));
        let touched = this.state.schemaVersion !== Number(raw.schemaVersion)
          || !raw.lastDeliveredSeq || !raw.memberIdsBySid || !raw.attempts;
        const queuedAtRestart = this.state.messages.filter(m => m?.roomQueueStatus === 'queued');
        if (queuedAtRestart.length) {
          this.state.messages = this.state.messages.filter(m => m?.roomQueueStatus !== 'queued').concat(queuedAtRestart);
        }
        for (const m of this.state.messages) {
          if (m?.roomQueueStatus === 'queued') {
            m.roomQueueStatus = 'restart_unsent';
            m.roomQueueReason = 'Hub 重启时这条还在排队，消息未发出';
            touched = true;
          }
          if (m && m.role === 'user' && Number(m.turnNum) > 0 && !turnNums.has(Number(m.turnNum))) {
            if (!m.interruptedNote) {
              m.interruptedNote = true;
              touched = true;
            }
          }
        }
        // 进程重启后不存在任何活跃 watcher。旧状态若仍是 group，renderer 会永久渲染
        // 全员“思考中”；把悬空轮明确收回 idle，同时保留用户消息和已抢救的 AI 结果。
        // 串行第 2 步、小队下一棒复用同一轮号，那一轮已有记录、不算悬空，也要收回，否则成员一直删不掉。
        if (this.state.currentMode !== 'idle') {
          this.state.currentMode = 'idle';
          touched = true;
        }
        // A fresh Hub process has no live watcher. Keep exact receipts in a
        // recoverable state; the dispatcher will reconcile them against the
        // provider transcript after sessions are restored.
        for (const attempt of Object.values(this.state.attempts || {})) {
          // 上次关闭时还留着「在等后台任务」的名单：没人等了，派发器恢复时在群里写明（#3144）。正常退出时这一棒已有结论，也算。
          if (attempt?.backgroundWaiting?.length && !attempt.backgroundLost) { attempt.backgroundLost = true; touched = true; }
          if (!attempt || isTerminalAttemptStatus(attempt.status)) continue;
          attempt.status = ATTEMPT_RECOVERING;
          attempt.recoveryReason = 'hub_restart';
          attempt.updatedAt = Date.now();
          touched = true;
        }
        if (this.state.activeRun && !isTerminalAttemptStatus(this.state.activeRun.status)) {
          this.state.activeRun.status = ATTEMPT_RECOVERING;
          this.state.activeRun.updatedAt = Date.now();
          touched = true;
        }
        if (this.state.displayMessagesByAttempt && typeof this.state.displayMessagesByAttempt === 'object') {
          const toolCompact = require('./groupchat-tool-compact');
          for (const [aid, list] of Object.entries(this.state.displayMessagesByAttempt)) {
            if (!Array.isArray(list) || !list.length) continue;
            const res = toolCompact.compactGroupDisplayMessages(list, {
              hubDataDir: this.hubDataDir,
              meetingId: this.meetingId,
              attemptId: aid,
            });
            if (res.changed) {
              this.state.displayMessagesByAttempt[aid] = res.messages;
              touched = true;
            }
          }
        }
        if (touched) this._saveState('state_migrated', { fromSchemaVersion: Number(raw.schemaVersion) || 0 });
      }
    } catch (e) {
      console.warn(`[groupchat] load state failed for ${this.meetingId}:`, e.message);
    }
  }

  _appendAttemptEvent(type, details = {}) {
    if (!type) return;
    const safe = {};
    for (const key of ['attemptId', 'runId', 'turnNum', 'sid', 'memberId', 'status', 'source', 'reason', 'providerTurnId']) {
      if (details[key] != null && details[key] !== '') safe[key] = details[key];
    }
    if (!safe.reason && details.lastRejectedReason) safe.reason = details.lastRejectedReason;
    if (details.failure && typeof details.failure === 'object') {
      safe.failure = {
        code: details.failure.code || 'provider_error',
        category: details.failure.category || 'provider',
        retryable: details.failure.retryable === true,
        autoRetry: details.failure.autoRetry === true,
        action: details.failure.action || null,
      };
    }
    this.state.attemptEvents = Array.isArray(this.state.attemptEvents) ? this.state.attemptEvents : [];
    this.state.attemptEvents.push({ revision: this.state.revision, type: String(type), at: Date.now(), ...safe });
    if (this.state.attemptEvents.length > MAX_ATTEMPT_EVENTS) {
      this.state.attemptEvents = this.state.attemptEvents.slice(-MAX_ATTEMPT_EVENTS);
    }
  }

  _bumpRevision(eventType = null, details = {}) {
    this.state.revision = Math.max(0, Number(this.state.revision) || 0) + 1;
    if (eventType) this._appendAttemptEvent(eventType, details);
    return this.state.revision;
  }

  _pruneAttemptHistory() {
    const attempts = this.state.attempts && typeof this.state.attempts === 'object' ? this.state.attempts : {};
    const rows = Object.values(attempts).filter(Boolean);
    if (rows.length <= MAX_ATTEMPT_HISTORY) return;
    rows.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
    const keep = new Set(rows.slice(0, MAX_ATTEMPT_HISTORY).map(row => row.attemptId));
    for (const [attemptId, attempt] of Object.entries(attempts)) {
      if (!keep.has(attemptId) && attempt && isTerminalAttemptStatus(attempt.status)) delete attempts[attemptId];
    }
  }

  _saveState(eventType = null, details = {}) {
    this._bumpRevision(eventType, details);
    return this._writeState();
  }

  // 版本号和内存里的内容立即更新，界面照常取到最新；只有写盘延后合并。
  _saveStateSoon(eventType, details) {
    this._bumpRevision(eventType, details);
    this._scheduleSave();
    return this.state.revision;
  }

  _scheduleSave() {
    if (this._saveTimer) return;
    const normal = Math.min(STREAM_SAVE_MAX_MS, Math.max(STREAM_SAVE_MIN_MS, (this._saveCostMs || 0) * 10));
    // 一直写不进去（如磁盘满）时从正常间隔起逐次翻倍，最长 30 秒一次；任何一次写成功就回到正常间隔。
    const delay = Math.min(SAVE_RETRY_MAX_MS, normal * 2 ** (this._saveFailures || 0));
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      try { this._writeState(); }
      catch (error) { this._noteSaveFailure(error); this._scheduleSave(); }
    }, delay);
    this._saveTimer.unref?.();
  }

  // 同一种失败只记一次日志，换了原因才再记；恢复时补一条，说明中间失败了几次。
  _noteSaveFailure(error) {
    this._saveFailures = (this._saveFailures || 0) + 1;
    const reason = (error && (error.code || error.message)) || '未知原因';
    if (reason === this._saveFailureReason) return;
    this._saveFailureReason = reason;
    console.warn(`[groupchat] 流式内容保存失败，会自动重试 ${this.meetingId}:`, error && error.message);
  }

  flushPendingSave() { if (this._saveTimer) this._writeState(); }
  cancelPendingSave() { clearTimeout(this._saveTimer); this._saveTimer = null; }

  _writeState() {
    const startedAt = performance.now();
    this._pruneAttemptHistory();
    const fp = this._stateFilePath();
    // This is a projection of already-authored messages, never a new AI request.
    // Keep it in the same durable write as the source before announcing it.
    const summary = devWorkbenchFeed.summarizeGroupState(this.state);
    this.state.devWorkbench = summary;
    atomicWriteUtf8(fp, JSON.stringify(this.state, null, 2));
    this.cancelPendingSave();
    if (this._saveFailures) {
      console.warn(`[groupchat] 流式内容已恢复保存 ${this.meetingId}，此前失败 ${this._saveFailures} 次`);
      this._saveFailures = 0; this._saveFailureReason = null;
    }
    // md 存档只是这份状态的投影。写失败不影响任何既有能力（prompt 里引用它的地方
    // 会自己再试一次），所以只告警，绝不让它把一次正常的状态保存拖失败。
    try { this.syncTranscriptFile(); }
    catch (error) { console.warn(`[groupchat] transcript write failed for ${this.meetingId}:`, error && error.message); }
    devWorkbenchFeed.publishSaved(this.hubDataDir, this.meetingId, summary);
    this._saveCostMs = performance.now() - startedAt;
    return this.state.revision;
  }

  /** 群聊记录 md 的绝对路径。给 AI 的 prompt 里出现的就是这一条。 */
  transcriptPath() {
    return transcript.transcriptPath(this.hubDataDir, this.meetingId);
  }

  /**
   * 内容真的变了才重写 md。群聊一轮要保存十几次状态（每位成员结算、每条过程汇报各一次），
   * 盲目全量重写会把一次对话变成几十次整文件 IO。
   */
  syncTranscriptFile(opts = {}) {
    const signature = transcript.transcriptSignature(this.state);
    if (!opts.force && this._transcriptSignature === signature) return this.transcriptPath();
    const filePath = transcript.writeTranscriptFile(this.hubDataDir, this.meetingId, this.state, {
      title: opts.title || this._meetingTitle || '',
      writeFile: atomicWriteUtf8,
    });
    this._transcriptSignature = signature;
    return filePath;
  }

  /** 群聊标题只用于 md 表头；拿不到就不写，绝不为它去反查 meeting。 */
  setMeetingTitle(title) {
    const next = String(title || '').trim();
    if (!next || next === this._meetingTitle) return;
    this._meetingTitle = next;
    this._transcriptSignature = null;
  }

  // Renderer events may need a strictly increasing revision without forcing a
  // disk write for every 1.5s streaming heartbeat. The next durable save
  // persists the in-memory counter; a process restart also restarts Renderer.
  reserveRevision(eventType = null, details = {}) {
    return this._bumpRevision(eventType, details);
  }

  ensureMemberIdentity(sid, suggestedMemberId = null, details = {}) {
    const key = String(sid || '');
    if (!key) return null;
    if (!this.state.memberIdsBySid || typeof this.state.memberIdsBySid !== 'object') this.state.memberIdsBySid = {};
    let memberId = String(suggestedMemberId || '').trim();
    const known = this.state.memberIdsBySid[key];
    // 群成员表里写明的编号说了算（#3182）：占着它的会话已被移出群聊就让出来，否则界面显示「成员 3」、派工却只认 @m4。
    if (known !== memberId && details.source === 'slot_spec' && memberId && Array.isArray(details.currentSids) && details.currentSids.includes(key)) {
      const holders = Object.keys(this.state.memberIdsBySid).filter(sid => sid !== key && this.state.memberIdsBySid[sid] === memberId);
      if (!holders.some(sid => details.currentSids.includes(sid))) {
        for (const sid of holders) delete this.state.memberIdsBySid[sid];
        // 让出编号的旧成员答过的卡片留作历史：新成员重发那一轮时另起一张，不盖掉它。
        for (const m of this.state.messages || []) if (m && holders.includes(m.sid)) m.memberReleased = true;
        delete this.state.memberIdsBySid[key];
      }
    }
    if (this.state.memberIdsBySid[key]) return this.state.memberIdsBySid[key];
    const used = new Set(Object.values(this.state.memberIdsBySid).map(String));
    if (!memberId || used.has(memberId)) {
      let next = 1;
      while (used.has(`m${next}`)) next += 1;
      memberId = `m${next}`;
    }
    this.state.memberIdsBySid[key] = memberId;
    this._saveState('member_identity_created', { sid: key, memberId, source: details.source || 'orchestrator' });
    return memberId;
  }

  getAttempt(attemptId) {
    const attempt = this.state.attempts && this.state.attempts[String(attemptId || '')];
    return attempt ? _clone(attempt) : null;
  }

  listRecoverableAttempts(filter = {}) {
    return Object.values(this.state.attempts || {})
      .filter(attempt => attempt && !isTerminalAttemptStatus(attempt.status))
      .filter(attempt => filter.recoveryOnly !== true || attempt.recoveryReason === 'hub_restart')
      .filter(attempt => !filter.sid || attempt.sid === filter.sid)
      .filter(attempt => !filter.runId || attempt.runId === filter.runId)
      .map(_clone);
  }

  updateAttempt(attemptId, patch = {}, eventType = 'attempt_updated', options = {}) {
    const key = String(attemptId || '');
    const attempt = this.state.attempts && this.state.attempts[key];
    if (!attempt) return null;
    if (isTerminalAttemptStatus(attempt.status) && patch.status && patch.status !== attempt.status
        && options.allowTerminalPatch !== true) return _clone(attempt);
    const next = { ...patch };
    delete next.prompt;
    delete next.promptText;
    Object.assign(attempt, next, { updatedAt: Number(patch.updatedAt) || Date.now() });
    if (patch.providerTurnId) attempt.providerTurnId = String(patch.providerTurnId);
    if (patch.failure && typeof patch.failure === 'object') attempt.failure = _clone(patch.failure);
    const details = { ...attempt, failure: attempt.failure };
    if (options.persist === false) this._bumpRevision(eventType, details);
    else this._saveState(eventType, details);
    return _clone(attempt);
  }

  settleAttempt(attemptId, result = {}, options = {}) {
    const statusMap = {
      completed: ATTEMPT_COMPLETED,
      manual_extracted: ATTEMPT_COMPLETED,
      errored: ATTEMPT_FAILED,
      failed: ATTEMPT_FAILED,
      interrupted: ATTEMPT_INTERRUPTED,
      superseded: ATTEMPT_SUPERSEDED,
      handed_off: 'handed_off',
      absent: ATTEMPT_ABSENT,
    };
    return this.updateAttempt(attemptId, {
      status: statusMap[result.status] || result.status || ATTEMPT_FAILED,
      completedAt: Number(result.completedAt) || Date.now(),
      signalSource: result.signalSource || null,
      providerTurnId: result.providerTurnId || null,
      finality: result.finality || null,
      resultTextLength: String(result.text || '').length,
      reason: result.reason || null,
      failure: result.failure || null,
      // 重启续作会从 attempt 还原结果再 completeTurn；没送达的标记要跟着留下来，
      // 否则续作会把发送失败者的游标推过去。
      ...(result.promptDelivered !== undefined ? { promptDelivered: result.promptDelivered } : {}),
    }, 'attempt_settled', options);
  }

  completeInternalRun(runId, results = []) {
    for (const result of results) {
      if (result && result.attemptId) this.settleAttempt(result.attemptId, result, { persist: false });
    }
    const pending = this.state.pendingPrompts && this.state.pendingPrompts['0'];
    if (pending) {
      for (const [sid, entry] of Object.entries(pending)) {
        if (!runId || (entry && entry.runId === runId)) delete pending[sid];
      }
      if (Object.keys(pending).length === 0) delete this.state.pendingPrompts['0'];
    }
    this._saveState('internal_run_completed', { runId, turnNum: 0, status: ATTEMPT_COMPLETED });
  }

  getState() {
    const state = _clone(this.state);
    if (this.queuedMemberRetries?.size) state.queuedMemberRetries = Object.fromEntries(
      [...this.queuedMemberRetries].map(([sid, turns]) => [sid, [...turns]]));
    return state;
  }

  setRateRetry(message, plan) {
    if (plan) message.rateRetry = { ...plan };
    else delete message.rateRetry;
    this._saveState('member_rate_retry', { attemptId: message.attemptId });
  }

  setMemberRetryQueued(sid, turnNum, queued) {
    this.queuedMemberRetries ||= new Map();
    const turns = this.queuedMemberRetries.get(sid) || new Set();
    if (queued) {
      if (turns.has(turnNum)) return false;
      turns.add(turnNum);
      this.queuedMemberRetries.set(sid, turns);
      return true;
    }
    const removed = turns.delete(turnNum);
    if (!turns.size) this.queuedMemberRetries.delete(sid);
    return removed;
  }

  cancelUnsentMemberRetry(attemptId, previousAnswer) {
    const attempt = this.state.attempts?.[attemptId];
    if (!attempt?.detached || isTerminalAttemptStatus(attempt.status) || attempt.providerTurnId) return false;
    const { turnNum, sid, runId } = attempt;
    const key = String(turnNum);
    if (this.state.pendingPrompts?.[key]?.[sid]?.attemptId !== attemptId) return false;
    if (this.answerFileFor(turnNum, sid)?.attemptId === attemptId) {
      if (previousAnswer) this.state.answerFiles[key][sid] = previousAnswer;
      else delete this.state.answerFiles[key][sid];
    }
    this._clearPendingPromptsForRun(turnNum, runId);
    this.settleAttempt(attemptId, { status: 'superseded', reason: 'answer_recovered_before_retry', promptDelivered: false });
    return true;
  }

  /**
   * 用源群聊的记录初始化这个群聊（整群分支）。
   *
   * 只允许在还没有任何发言的新群聊上做。已经聊起来的群聊调它等于用别人的历史
   * 覆盖自己的历史 —— 那不是分支，是数据丢失，所以直接拒绝而不是"尽力合并"。
   */
  importForkedState(sourceState, opts = {}) {
    if (Array.isArray(this.state.messages) && this.state.messages.length > 0) {
      throw new Error('目标群聊已经有发言，不能再导入分支记录');
    }
    const next = remapForkedGroupState(sourceState, {
      meetingId: this.meetingId,
      sidMap: opts.sidMap || {},
      anchorOf: rawMessageAnchor,
      sourceMeetingId: opts.sourceMeetingId || null,
      sourceTitle: opts.sourceTitle || '',
    });
    next.schemaVersion = STATE_VERSION;
    this.state = next;
    this._transcriptSignature = null;
    this._activePrompts = {};
    this._saveState('forked_state_imported', { turnNum: next.currentTurn });
    return this.getState();
  }

  // Informational, source-authored progress. Never touches turn results,
  // completion receipts or workflow gates. Fence against old/dormant sessions.
  recordDisplayMessages(attemptId, messages) {
    const attempt=this.state.attempts?.[attemptId];
    if(!attempt || !Array.isArray(messages) || !messages.length)return false;
    const safeRaw=messages.filter(m=>m && m.id && typeof m.text==='string'
      && (!m.providerTurnId || m.providerTurnId===attempt.providerTurnId))
      .map(m=>({id:m.id,text:m.text,phase:m.phase || 'message',ts:m.ts,
        providerTurnId:m.providerTurnId || null,...(m.toolCalls?.length ? {toolCalls:m.toolCalls} : {}),
        // 思考标记要跟着落盘：丢了它，群聊卡片会把思考当成对用户说的话，「只看回答」下甚至当回答显示。
        ...(m.fromThinking ? {fromThinking:true} : {})}));
    if(!safeRaw.length)return false;
    const safe=require('./groupchat-tool-compact').compactGroupDisplayMessages(safeRaw,{
      hubDataDir:this.hubDataDir,
      meetingId:this.meetingId,
      attemptId,
    }).messages;
    const byAttempt=this.state.displayMessagesByAttempt || (this.state.displayMessagesByAttempt={});
    const previous=byAttempt[attemptId] || [];
    // Snapshot replacement can omit a previously seen item after reconnect.
    // Upsert each provider identity; omission is never a deletion instruction.
    const merged=new Map(previous.map(m=>[m.id,m]));
    for(const m of safe)merged.set(m.id,m);
    const next=[...merged.values()];
    if(JSON.stringify(previous)===JSON.stringify(next))return false;
      byAttempt[attemptId]=next;
      // 还在答的只是过程展示，合并着存；已结算或会改到发言正文的立即存。
      if(process.env.AI_HUB_GROUP_STREAM_SAVE!=='0' && !attempt.supplementSeq && !isTerminalAttemptStatus(attempt.status)){
        this._saveStateSoon('conversation_items_saved',{attemptId});return true;
      }
      if(attempt.supplementSeq){
        const message=this.state.messages.find(m=>m.id==='supp-'+attemptId);
        const last=next.findLast(m=>m.phase==='final_answer');
        if(message && last){message.content=last.text;message.status='completed';attempt.status='completed';}
      }
    try { this._saveState('conversation_items_saved',{attemptId}); }
    catch(error) {
      // Do not let in-memory equality suppress the next durable write retry.
      if(previous.length)byAttempt[attemptId]=previous;
      else delete byAttempt[attemptId];
      throw error;
    }
    return true;
  }

  recordProgressUpdate(sid, text, at, speaker, event = {}) {
    const turnNum = Number(this.state.currentTurn) || 0;
    const pending = this.state.pendingPrompts?.[String(turnNum)]?.[sid];
    const user = this.state.messages.find(message => message && message.id === `u${turnNum}`);
    if (!pending || !turnNum || !text || !Number.isFinite(at) || (user && at < user.createdAt)) return false;
    const attempt = pending.attemptId && this.state.attempts?.[pending.attemptId];
    if (pending.runId && this.state.activeRun?.runId && pending.runId !== this.state.activeRun.runId) return false;
    if (pending.attemptId && (!attempt || isTerminalAttemptStatus(attempt.status))) return false;
    if (attempt && (at < Math.max(attempt.dispatchAt || 0, attempt.acceptedAt || 0, attempt.startedAt || 0)
        || !attemptEventMatches(attempt, { ...event, sid, observedAt: at }).ok)) return false;
    // 过程汇报是**追加**，不是覆盖。
    // 老写法每轮每席位只留一条、新的原地改写旧的：agent 中途写了五次进展，
    // 维护者在群里只看得到最后一次 —— 整个过程等于没记。工作台要的「当前一句」
    // 由读取端取最新一条来满足，那是投影问题，不该靠丢历史来实现。
    const base = `p${turnNum}-${sid}` + (pending.attemptId ? `-${pending.attemptId}` : '');
    const mine = this.state.messages.filter(message => isProgressUpdateMessage(message)
      && (message.id === base || String(message.id || '').startsWith(base + '.')));
    const previous = mine[mine.length - 1];
    const requested = String(event.tag || '').toUpperCase();
    const tag = devWorkbenchFeed.LIVE_TAGS.includes(requested) ? requested : 'UPDATE';
    const content = tag + ': ' + text;
    // 去重要分清两件事，只看正文会把它们混成一件：
    //   ① **事件重放**——同一条 transcript 记录被重新读到（尾随重连、一条消息里
    //      PLAN 和 UPDATE 各发一次事件后整行重读）。它的来源时刻和已落盘的那条一样。
    //   ② **同文新消息**——agent 真的又说了一遍同样的话：跑测试 → 有一条红在修 →
    //      再跑一遍。第三条是真进展，丢了工作台就停在「在修」不动。
    // 判据因此是「正文相同**且**来源时刻相同」，不是「正文相同」。
    // 上一版只比正文，把 ② 也当成重放拒收了（合并位实测复现）。
    const sourceAt = message => Number(message.createdAt) === at || Number(message.updatedAt) === at;
    if (mine.some(message => message.content === content && sourceAt(message))) return false;
    // 连着重复的同一句仍然只留一条：没有时间戳的来源（回落到 Date.now()）靠这条兜底。
    if (previous && previous.content === content) return false;
    if (previous && at < previous.updatedAt) return false;
    // 上限只防失控、不防话多：到顶之后退回原地改写最后一条，
    // 这份 state 每次都要整份落盘，不能让一个刷屏的席位把它撑爆。
    if (previous && mine.length >= MAX_PROGRESS_UPDATES_PER_STEP) Object.assign(previous, { content, updatedAt: at });
    else this._appendMessage({ id: mine.length ? `${base}.${mine.length + 1}` : base,
      role: 'assistant', sid, speaker, turnNum, content,
      runId: pending.runId || null, attemptId: pending.attemptId || null, memberId: pending.memberId || null,
      providerTurnId: attempt?.providerTurnId || event.turnId || null,
      status: PROGRESS_UPDATE_STATUS, createdAt: at, updatedAt: at });
    this._saveState('progress_reported', { runId: pending.runId, attemptId: pending.attemptId, sid, turnNum });
    return true;
  }

  roomQueueMessage(id) {
    return this.state.messages.find(message => message.id === id && message.roomQueueStatus);
  }

  queueRoomMessage(args) {
    const retry = args.retryRoomMessageId && this.roomQueueMessage(args.retryRoomMessageId);
    if (args.retryRoomMessageId && !canRetryRoomQueueMessage(retry)) return null;
    const previousPosition = retry ? this.state.messages.indexOf(retry) : -1;
    // The cancelled dispatch can still be unwinding. Keep its receipt terminal
    // while the explicitly retried message retains the same visible card ID.
    const message = retry ? { ...retry } : this._appendMessage({
      id: `q-${createRunId(this.meetingId, 0)}`, role: 'user', speaker: '你', origin: ORIGIN_USER,
      roomQueueStatus: 'queued',
      content: args.displayUserInput ?? args.userInput ?? '',
      clientMessageId: args.clientMessageId,
      roomQueueInput: args.userInput || '',
      roomQueueTargets: Array.isArray(args.targetMemberIds) ? args.targetMemberIds.map(String) : undefined,
      roomQueueRecipients: Array.isArray(args.recipientSids) ? args.recipientSids.map(String) : undefined,
    });
    if (retry) {
      this.state.messages.splice(previousPosition, 1);
      this.state.messages.push(message);
    }
    message.roomQueueStatus = 'queued';
    delete message.roomQueueReason;
    try { this._saveState('room_message_queued'); }
    catch (error) {
      this.state.messages.pop();
      if (retry) this.state.messages.splice(previousPosition, 0, retry);
      throw error;
    }
    return message;
  }

  // 用户停止了这一轮：这一轮的用户发言标 userStopped（落盘）。没收到这一轮的成员（比如还在冷启动、prompt 没投出去）
  // 下一轮在「新增发言」里看到它时带「已停止」标注，不当成要回应的问题（真机 S5：数到 200 的长任务被停在投递之前，
  // 下一轮的 prompt 把它当新增发言带了进去、又没说已停止，成员就去回应长任务，看起来像串轮）。
  markTurnUserStopped(turnNum) {
    const n = Number(turnNum);
    if (!Number.isInteger(n) || n <= 0) return false;
    let changed = false;
    for (const message of this.state.messages) {
      if (!message || message.turnNum !== n || message.userStopped || !transcript.isUserSpeech(message)) continue;
      message.userStopped = true;
      changed = true;
    }
    if (changed) this._saveState('turn_user_stopped', { turnNum: n });
    return changed;
  }

  // 排队的这条已轮到自己、正等休眠成员唤醒（不是在等上一条）：气泡写「正在唤醒成员…」（2026-12-08 负责人 #544）。
  // 只在内存里标，不单独落盘；转正（beginTurn）或结束排队时随消息一起消失。
  setRoomQueueWaking(id, waking) {
    const message = this.roomQueueMessage(id);
    if (!message || message.roomQueueStatus !== 'queued' || !!message.roomQueueWaking === !!waking) return false;
    if (waking) message.roomQueueWaking = true;
    else delete message.roomQueueWaking;
    this._bumpRevision('room_message_waking', { id, waking: !!waking });
    return true;
  }

  finishRoomQueue(status, id = null, reason = null) {
    const queued = this.state.messages.filter(message =>
      message.roomQueueStatus === 'queued' && (!id || message.id === id));
    if (!queued.length) return 0;
    const finishing = new Set(queued);
    this.state.messages = this.state.messages.filter(message => !finishing.has(message));
    const position = this.state.messages.findIndex(message => message.roomQueueStatus === 'queued');
    this.state.messages.splice(position < 0 ? this.state.messages.length : position, 0, ...queued);
    for (const message of queued) {
      message.roomQueueStatus = status;
      message.roomQueueReason = reason;
      delete message.roomQueueWaking;
    }
    this._saveState('room_message_queue_' + status);
    return queued.length;
  }

  beginTurn(userInput, opts = {}) {
    const queuedMessage = opts.roomQueueMessageId && this.roomQueueMessage(opts.roomQueueMessageId);
    if (opts.roomQueueMessageId && queuedMessage?.roomQueueStatus !== 'queued') return null;
    const requestedTurnNum = Number(opts.turnNum);
    const n = Number.isInteger(requestedTurnNum) && requestedTurnNum > 0
      ? requestedTurnNum
      : (this.state.currentTurn || 0) + 1;
    const appendUserMessage = opts.appendUserMessage !== false;
    const runId = String(opts.runId || createRunId(this.meetingId, n));
    const previous = queuedMessage ? { currentTurn: this.state.currentTurn, currentMode: this.state.currentMode,
      activeRun: this.state.activeRun, messages: this.state.messages } : null;
    if (queuedMessage) this.state.messages = this.state.messages.filter(message => message !== queuedMessage);
    if (!opts.detached) {
      this.state.currentTurn = Math.max(this.state.currentTurn || 0, n);
      this.state.currentMode = 'group';
      this.state.activeRun = {
        runId,
        turnNum: n,
        status: ATTEMPT_PREPARED,
        startedAt: Date.now(),
        updatedAt: Date.now(),
        dispatchMode: opts.dispatchMode || 'group',
      };
    }
    let msg = this.state.messages.find(m => m.id === `u${n}` && m.role === 'user') || null;
    let didAppendUserMessage = false;
    if (appendUserMessage && !msg) {
      // clientMessageId：渲染层那条本地 pending 气泡的身份。带上它，前端才能确认
      // 「服务端接手的正是我刚发的这一条」，而不是内容碰巧一样的另一条历史消息。
      const clientMessageId = typeof opts.clientMessageId === 'string' ? opts.clientMessageId.trim() : '';
      msg = this._appendMessage({
        id: `u${n}`,
        turnNum: n,
        role: 'user',
        speaker: '你',
        content: userInput || '',
        runId,
        // 谁说的这句话。循环/串行引擎派工也存成 role==='user'，靠这个字段才分得开。
        origin: opts.origin === ORIGIN_USER ? ORIGIN_USER
          : opts.origin === ORIGIN_HUB ? ORIGIN_HUB
            : (opts.dispatch || opts.dispatchMode === 'serial') ? ORIGIN_HUB : ORIGIN_USER,
        ...normalizeDispatchMeta(opts.dispatch),
        ...(clientMessageId ? { clientMessageId } : {}),
      });
      didAppendUserMessage = true;
    }
    if (!opts.detached && !appendUserMessage && msg && msg.interruptedNote) delete msg.interruptedNote;
    if (msg && !msg.runId) msg.runId = runId;
    try { this._saveState('run_started', { runId, turnNum: n, status: ATTEMPT_PREPARED }); }
    catch (error) {
      if (previous) Object.assign(this.state, previous);
      throw error;
    }
    return { turnNum: n, runId, userMessage: msg, didAppendUserMessage, revision: this.state.revision };
  }

  /**
   * 复用同一轮、但发给另一批成员的那次派发，也要在群聊里留一张卡片。
   *
   * 为什么必须单独有这个方法：一轮只有一条 `u{n}` 用户消息，被第一步（工作位）占了；
   * 评审那一步走 appendUserMessage:false 复用同一轮，于是**它收到的指令从来没进过消息流**，
   * 群聊窗口里自然什么都看不到（2026-09-06 维护者报的正是这个）。
   *
   * 身份而不是轮次决定去重：id 里带 stepIndex，所以
   *   - 工作位卡片（u{n}）和评审卡片（u{n}-d{step}）是两张，不共用身份；
   *   - 同一步的第 2 次传输重试拿到同一个 id，不会再造一张卡。
   * 角色仍是 user —— buildDelta 明确过滤 role==='user'，这保证新卡片不会被灌进
   * 任何成员的上下文，纯属 UI 与存档层的可追溯性。
   */
  appendDispatchMessage(turnNum, content, dispatch = {}) {
    const n = Number(turnNum);
    if (!Number.isInteger(n) || n <= 0) return null;
    const meta = normalizeDispatchMeta(dispatch);
    if (!meta.dispatch) return null;
    const id = `u${n}-d${meta.dispatch.stepIndex}`;
    const existing = this.state.messages.find(m => m && m.id === id) || null;
    if (existing) return existing;
    const message = this._appendMessage({
      id,
      turnNum: n,
      role: 'user',
      speaker: '你',
      content: String(content || ''),
      origin: ORIGIN_HUB,
      runId: meta.dispatch.runId || (this.state.activeRun && this.state.activeRun.runId) || null,
      ...meta,
    });
    this._saveState('dispatch_card_appended', {
      runId: message.runId, turnNum: n, stepIndex: meta.dispatch.stepIndex,
    });
    return message;
  }

  // ── 用户补充（群聊插话）· 逐成员增量投递 ────────────────────────────────
  //
  // 为什么要单独一条路：循环运行中在群聊输入框发一句话，renderer 原本走 loop:start，
  // 主进程以 already_running 拒绝，消息连盘都没落 —— 用户以为说了，其实谁都没收到。
  // 就算落了盘也没用：buildDelta 明确过滤 role==='user'，待命的那位在它下一次运行时
  // 照样看不到这句话。
  //
  // 所以这里把「说过」和「谁收到了」分开记：消息本身进 messages（原文、身份、顺序都在），
  // 送达情况按 sid 单独记账。当前执行者即时收到并确认后只清它自己那一格，
  // 待命者那一格留着，等它下次真的被派工时补进 prompt。
  //
  // 刻意不碰 lastDeliveredSeq：那是「assistant 发言读到哪」的游标，
  // 顺手推进它会让待命成员跳过还没读的队友发言（任务书 C04）。

  /**
   * 落一条真实用户补充。recipientSids 是「这句话该送到谁手里」——
   * 由调用方按当前群成员给出；账本不猜成员名单。
   */
  appendUserSupplement(text, opts = {}) {
    const body = String(text == null ? '' : text);
    if (!body.trim()) return null;
    const recipients = (Array.isArray(opts.recipientSids) ? opts.recipientSids : [])
      .map(sid => String(sid || '').trim()).filter(Boolean);
    const n = Number(opts.turnNum) > 0 ? Number(opts.turnNum) : (this.state.currentTurn || 0);
    const index = this.state.messages.filter(m => m && m.supplement).length + 1;
    const message = this._appendMessage({
      id: `us${index}`,
      turnNum: n,
      role: 'user',
      speaker: '你',
      content: body,
      origin: ORIGIN_USER,
      supplement: true,
      supplementSource: String(opts.source || 'input-box'),
      toSids: recipients,
      toLabels: Array.isArray(opts.toLabels) ? [...opts.toLabels] : [],
      runId: (this.state.activeRun && this.state.activeRun.runId) || null,
    });
    if (!this.state.userSupplements) this.state.userSupplements = { pendingBySid: {}, deliveredBySid: {} };
    const pending = this.state.userSupplements.pendingBySid;
    for (const sid of recipients) {
      pending[sid] = _seqList([...(pending[sid] || []), message.seq]);
    }
    this._saveState('user_supplement_appended', { turnNum: n, seq: message.seq, recipients: recipients.length });
    return { message, seq: message.seq, recipients };
  }

  /** 全部真实用户补充（按顺序）。Hub 自己的阶段指令永远不在里面。 */
  listUserSupplements() {
    return this.state.messages
      .filter(m => m && m.supplement === true && m.origin === ORIGIN_USER)
      .map(m => ({ seq: m.seq, text: m.content || '', at: m.createdAt || 0, id: m.id }));
  }

  /** 这位成员还没确认收到的补充，按原顺序。 */
  pendingUserSupplementsFor(sid) {
    const key = String(sid || '');
    if (!key) return [];
    const ledger = this.state.userSupplements || { pendingBySid: {} };
    const pending = new Set(ledger.pendingBySid[key] || []);
    for(const seq of ledger.uncertainBySid?.[key] || [])pending.delete(seq);
    if (!pending.size) return [];
    return this.listUserSupplements().filter(item => pending.has(item.seq));
  }

  /**
   * 确认送达。**只在实际发送返回成功之后调**——发送失败或确认不明时不要调它，
   * 那种情况要保留待确认，不能提前标已读，也不要盲目重发（任务书 C06）。
   */
  markUserSupplementsDelivered(sid, seqs, {queued=false}={}) {
    const key = String(sid || '');
    const list = _seqList(seqs);
    if (!key || !list.length) return [];
    if (!this.state.userSupplements) this.state.userSupplements = { pendingBySid: {}, deliveredBySid: {} };
    const ledger = this.state.userSupplements;
    const pending = new Set(ledger.pendingBySid[key] || []);
    const moved = list.filter(seq => pending.has(seq));
    for (const seq of list) pending.delete(seq);
    if (pending.size) ledger.pendingBySid[key] = _seqList([...pending]);
    else delete ledger.pendingBySid[key];
    ledger.deliveredBySid[key] = _seqList([...(ledger.deliveredBySid[key] || []), ...list]);
    if(ledger.uncertainBySid?.[key])ledger.uncertainBySid[key]=ledger.uncertainBySid[key].filter(seq=>!list.includes(seq));
    for(const message of this.state.messages){
      const d=message.supplementDelivery;if(!message.supplement || !list.includes(message.seq) || !d)continue;
      for(const field of ['pendingSids','uncertainSids','deliveredNow','queuedSids'])d[field]=(d[field] || []).filter(s=>s!==sid);
      d[queued?'queuedSids':'deliveredNow'].push(sid);
    }
    if (moved.length) this._saveState('user_supplement_delivered', { sid: key, count: moved.length });
    return moved;
  }

  // An unconfirmed write may already be in the CLI. Do not replay it as part
  // of a later automatic workflow prompt; keep the original visible record.
  markUserSupplementsUncertain(sid, seqs) {
    const ledger=this.state.userSupplements;
    if(!ledger)return;
    ledger.uncertainBySid ||= {};
    ledger.uncertainBySid[sid]=_seqList([...(ledger.uncertainBySid[sid] || []),...seqs]);
    this._saveState('user_supplement_uncertain',{sid,seqs});
  }

  releaseUserSupplementsUnsent(sid, seqs) {
    const ledger=this.state.userSupplements;
    if(!ledger?.uncertainBySid?.[sid])return;
    ledger.uncertainBySid[sid]=ledger.uncertainBySid[sid].filter(seq=>!seqs.includes(seq));
    this._saveState('user_supplement_unsent',{sid,seqs});
  }

  recordSupplementPrompt(sid, prompt, details) {
    const runId=this.state.activeRun?.runId || createRunId(this.meetingId,this.state.currentTurn || 0);
    const attemptId=createAttemptId(runId,details.memberId || sid),at=Date.now();
    const attempt={attemptId,runId,sid,memberId:details.memberId,kind:details.kind,turnNum:this.state.currentTurn || 0,
      mode:'group',status:'submitting',supplementSeq:details.seq,promptHash:promptFingerprint(prompt),dispatchAt:at,createdAt:at,updatedAt:at};
    this.state.attempts ||= {};this.state.attempts[attemptId]=attempt;
    // Native projection needs an anchor; PTY history appends source messages.
    // Neither path replaces the workflow's pending prompt or active attempt.
    if(details.native)this._appendMessage({id:'supp-'+attemptId,role:'assistant',sid,speaker:details.label,
      turnNum:attempt.turnNum,runId,attemptId,content:'',status:'running',supplementReply:true});
    this._saveState('supplement_prompt_recorded',{attemptId});
    return {attemptId,prompt,promptHash:attempt.promptHash};
  }

  finishSupplementPrompt(attemptId,result={}) {
    const attempt=this.state.attempts?.[attemptId];if(!attempt?.supplementSeq)return;
    const prior=Object.values(this.state.attempts).find(a=>a.attemptId!==attemptId && !a.supplementAliasOf && a.sid===attempt.sid
      && result.threadId && a.providerThreadId===result.threadId && result.turnId && a.providerTurnId===result.turnId);
    Object.assign(attempt,{status:result.ok?(attempt.status==='completed'?'completed':'accepted'):'submission_unknown',updatedAt:Date.now(),
      providerThreadId:result.threadId || null,providerTurnId:result.turnId || null,userMessageId:result.userMessageId || null});
    if(prior){attempt.supplementAliasOf=prior.attemptId;this.state.messages=this.state.messages.filter(m=>m.id!=='supp-'+attemptId);}
    const message=this.state.messages.find(m=>m.id==='supp-'+attemptId);
    if(message && !result.ok){message.status='submission_unknown';message.failureReason=result.reason || result.error || '补充提交待核对';}
    this._saveState('supplement_prompt_receipt',{attemptId});
  }

  recordUserSupplementDelivery(seq, result) {
    const message=this.state.messages.find(m=>m.supplement && m.seq===seq);
    if(!message)return;
    message.supplementDelivery=result;
    this._saveState('supplement_delivery_saved',{seq});
  }

  /**
   * 拼进这位成员下一次 prompt 的那一段。没有待送达就是空串（不加噪声）。
   * 原文整段保留：多行、列表、路径、emoji 都是同一条消息，不拆。
   */
  buildUserSupplementBlock(sid) {
    const items = this.pendingUserSupplementsFor(sid);
    if (!items.length) return '';
    const lines = ['## 维护者补充（你还没收到过的原话，按发出顺序）'];
    items.forEach((item, i) => {
      // 原文整段进去。截断 + 标已送达 = 丢消息，这条路已经踩过一次了。
      lines.push(`[${i + 1}]`, item.text);
    });
    lines.push('这些是维护者的话，不是新任务书；按当前阶段职责消化，不要因此重置任务或重做已完成的部分。');
    return lines.join(NEWLINE);
  }

  /** 循环自愈等后台动作留给人看的一行系统提示。role 仍是 user，同样不进任何成员的上下文。 */
  appendSystemNote(turnNum, text, meta = {}) {
    const n = Number(turnNum);
    const body = String(text || '').trim();
    if (!Number.isInteger(n) || n <= 0 || !body) return null;
    const sameText = this.state.messages.find(m => m && m.systemNote && m.turnNum === n && m.content === body);
    if (sameText) return sameText;
    const seq = this.state.messages.filter(m => m && m.systemNote && m.turnNum === n).length + 1;
    const message = this._appendMessage({
      id: `sys${n}-${seq}`,
      turnNum: n,
      role: 'user',
      speaker: '系统',
      content: body,
      origin: ORIGIN_SYSTEM,
      systemNote: true,
      noteKind: String(meta.kind || 'info'),
      runId: meta.runId || (this.state.activeRun && this.state.activeRun.runId) || null,
    });
    this._saveState('system_note_appended', { runId: message.runId, turnNum: n, kind: message.noteKind });
    return message;
  }

  rollbackTurn(turnNum, runId = null) {
    // 撤掉的 run 记下来：被强制结束、但发送还在途的旧派发稍后仍会回调 completeTurn / patchTurnResult，
    //   不拦就会把刚撤掉的一轮写回来（轮号被新一轮复用时还会串进新轮）。run 编号带随机串，新轮不会撞上。
    //   随状态落盘（只留最近 100 个）：重启后的回执恢复流程也不会把它补回来。
    this._retireRuns(runId ? [runId] : this._runIdsOfTurn(turnNum));
    this.state.messages = this.state.messages.filter(m => m.turnNum !== turnNum);
    if (this.state.answerFiles) delete this.state.answerFiles[String(Number(turnNum))];
    this.state.turns = this.state.turns.filter(t => t.n !== turnNum);
    const lastIdx = this.state.messages.length - 1;
    for (const sid of Object.keys(this.state.lastDeliveredIdx || {})) {
      if (this.state.lastDeliveredIdx[sid] > lastIdx) this.state.lastDeliveredIdx[sid] = lastIdx;
    }
    this.state.currentTurn = Math.max(0, ...this.state.turns.map(t => t.n || 0));
    const activeRunMatches = !runId || !this.state.activeRun || this.state.activeRun.runId === runId;
    if (activeRunMatches) {
      this.state.currentMode = 'idle';
      this.state.activeRun = null;
      delete this._activePrompts[turnNum];
    }
    this._clearPendingPromptsForRun(turnNum, runId);
    this._saveState('run_rolled_back', { runId, turnNum, status: ATTEMPT_SUPERSEDED });
  }

  _runIdsOfTurn(turnNum) {
    const n = Number(turnNum);
    const ids = [];
    const run = this.state.activeRun;
    if (run && Number(run.turnNum) === n) ids.push(run.runId);
    const turn = this.state.turns.find(t => Number(t.n) === n);
    if (turn) ids.push(turn.runId);
    for (const m of this.state.messages) if (m && Number(m.turnNum) === n) ids.push(m.runId);
    for (const a of Object.values(this.state.attempts || {})) if (a && Number(a.turnNum) === n) ids.push(a.runId);
    return ids;
  }
  _retireRuns(ids) {
    const list = Array.isArray(this.state.retiredRunIds) ? this.state.retiredRunIds : [];
    for (const id of ids) if (id && !list.includes(String(id))) list.push(String(id));
    this.state.retiredRunIds = list.slice(-100);
  }
  isRetiredRun(runId) { return !!(runId && Array.isArray(this.state.retiredRunIds) && this.state.retiredRunIds.includes(String(runId))); }

  _appendMessage(msg, afterTurn = null) {
    const message = {
      createdAt: Date.now(),
      seq: Math.max(1, Number(this.state.nextMessageSeq) || 1),
      ...msg,
    };
    this.state.nextMessageSeq = message.seq + 1;
    message.anchor = rawMessageAnchor(this.meetingId, message.id);
    const position = afterTurn === null ? -1 : this.state.messages.findLastIndex(item => item.turnNum === afterTurn);
    if (position >= 0) this.state.messages.splice(position + 1, 0, message);
    else if (message.roomQueueStatus === 'queued') this.state.messages.push(message);
    else {
      let end = this.state.messages.length;
      while (end && this.state.messages[end - 1]?.roomQueueStatus === 'queued') end--;
      this.state.messages.splice(end, 0, message);
    }
    return message;
  }

  recordTurnPrompt(turnNum, sid, prompt, details = {}) {
    if (!this._activePrompts[turnNum]) this._activePrompts[turnNum] = {};
    this._activePrompts[turnNum][sid] = prompt || '';
    const key = String(turnNum);
    if (!this.state.pendingPrompts || typeof this.state.pendingPrompts !== 'object') this.state.pendingPrompts = {};
    if (!this.state.pendingPrompts[key] || typeof this.state.pendingPrompts[key] !== 'object') this.state.pendingPrompts[key] = {};
    const previous = this.state.pendingPrompts[key][sid] || {};
    const runId = String(details.runId || (this.state.activeRun && this.state.activeRun.runId) || createRunId(this.meetingId, turnNum));
    const memberId = this.ensureMemberIdentity(sid, details.memberId, { source: 'turn_prompt' });
    const attemptId = String(details.attemptId || createAttemptId(runId, memberId || sid));
    const createdAt = Number(details.createdAt) || Date.now();
    const groupContext = this.state.groupContextPendingBySid?.[sid];
    if (groupContext && !groupContext.attemptId) groupContext.attemptId = attemptId;
    for (const oldAttempt of Object.values(this.state.attempts || {})) {
      if (!oldAttempt || isTerminalAttemptStatus(oldAttempt.status)) continue;
      if (oldAttempt.sid !== sid || Number(oldAttempt.turnNum) !== Number(turnNum) || oldAttempt.runId === runId) continue;
      oldAttempt.status = ATTEMPT_SUPERSEDED;
      oldAttempt.reason = 'new_attempt_for_same_member_turn';
      oldAttempt.completedAt = createdAt;
      oldAttempt.updatedAt = createdAt;
      this._bumpRevision('attempt_superseded', oldAttempt);
    }
    this.state.pendingPrompts[key][sid] = {
      prompt: prompt || '',
      status: 'prepared',
      attempts: Number(previous.attempts) || 0,
      updatedAt: createdAt,
      runId,
      attemptId,
      memberId,
      kind: details.kind || previous.kind || null,
      promptHash: promptFingerprint(prompt),
      dispatchAt: Number(details.dispatchAt) || createdAt,
      ...(details.workflowRun && details.workflowRun.runId ? {
        workflowRun: {
          runId: String(details.workflowRun.runId),
          kind: String(details.workflowRun.kind || 'serial'),
          stepIndex: Math.max(0, Number(details.workflowRun.stepIndex) || 0),
          attempt: Math.max(1, Number(details.workflowRun.attempt) || 1),
          targetMemberIds: Array.isArray(details.workflowRun.targetMemberIds)
            ? details.workflowRun.targetMemberIds.map(String)
            : [],
        },
      } : {}),
    };
    if (!this.state.attempts || typeof this.state.attempts !== 'object') this.state.attempts = {};
    this.state.attempts[attemptId] = {
      attemptId,
      runId,
      turnNum: Number(turnNum) || 0,
      sid,
      memberId,
      kind: details.kind || null,
      mode: details.mode || 'group',
      ...(details.detached ? { detached: true } : {}),
      ...(groupContext?.attemptId === attemptId ? { groupContext: _clone(groupContext) } : {}),
      status: ATTEMPT_PREPARED,
      promptHash: promptFingerprint(prompt),
      dispatchAt: Number(details.dispatchAt) || createdAt,
      createdAt,
      updatedAt: createdAt,
      deliveryAttempt: 0,
      ...(details.workflowRun && details.workflowRun.runId ? { workflowRun: _clone(details.workflowRun) } : {}),
    };
    this._saveState('attempt_created', this.state.attempts[attemptId]);
    return _clone(this.state.pendingPrompts[key][sid]);
  }

  setAttemptPrompt(turnNum, sid, attemptId, prompt) {
    const pending = this.state.pendingPrompts?.[String(turnNum)]?.[sid];
    const attempt = this.state.attempts?.[attemptId];
    if (!pending || pending.attemptId !== attemptId || !attempt || isTerminalAttemptStatus(attempt.status)) return false;
    if (pending.prompt === prompt) return true;
    pending.prompt = prompt;
    attempt.promptHash = pending.promptHash = promptFingerprint(prompt);
    if (this._activePrompts[turnNum]) this._activePrompts[turnNum][sid] = prompt;
    this._saveState('attempt_prompt_prepared', { attemptId, turnNum, sid });
    return true;
  }

  bindAttemptTurn(attemptId, providerTurnId, providerThreadId) {
    const attempt = this.state.attempts?.[attemptId];
    if (!attempt || (attempt.providerTurnId && attempt.providerTurnId !== providerTurnId)) return null;
    const pending = this.state.pendingPrompts?.[String(attempt.turnNum)]?.[attempt.sid];
    if (pending?.attemptId === attemptId) Object.assign(pending, { providerTurnId, providerThreadId });
    return this.updateAttempt(attemptId, { providerTurnId, providerThreadId }, 'native_attempt_bound');
  }

  markNativeAnswerRuleDelivered(attemptId) {
    const attempt = this.state.attempts?.[attemptId];
    if (!attempt) return false;
    const entry = this.answerFileFor(attempt.turnNum, attempt.sid);
    if (entry?.writer !== 'hub' || entry.attemptId !== attemptId || !entry.nativeAnswerRule) return false;
    const table = this.state.groupContextBySid ||= {};
    const receipt = table[attempt.sid] ||= {};
    if (receipt.nativeAnswerRule) return false;
    receipt.nativeAnswerRule = true;
    this._saveState('native_answer_rule_delivered', { attemptId, sid: attempt.sid, turnNum: attempt.turnNum });
    return true;
  }

  getActivePrompt(turnNum, sid = null) {
    const key = String(turnNum);
    const volatile = this._activePrompts[turnNum] || {};
    const durable = this.state.pendingPrompts && this.state.pendingPrompts[key] || {};
    const promptBy = {};
    for (const [memberSid, entry] of Object.entries(durable)) {
      promptBy[memberSid] = entry && typeof entry === 'object' ? (entry.prompt || '') : String(entry || '');
    }
    Object.assign(promptBy, volatile);
    if (sid) return promptBy[sid] ? { prompt: promptBy[sid], status: durable[sid] || null } : null;
    return Object.keys(promptBy).length ? { promptBy } : null;
  }

  _clearPendingPromptsForRun(turnNum, runId = null) {
    const key = String(turnNum);
    const pending = this.state.pendingPrompts && this.state.pendingPrompts[key];
    if (!pending) return;
    if (!runId) {
      delete this.state.pendingPrompts[key];
      return;
    }
    for (const [sid, entry] of Object.entries(pending)) {
      if (entry?.runId !== runId) continue;
      if (this._activePrompts[turnNum]) delete this._activePrompts[turnNum][sid];
      delete pending[sid];
    }
    if (this._activePrompts[turnNum] && !Object.keys(this._activePrompts[turnNum]).length) delete this._activePrompts[turnNum];
    if (Object.keys(pending).length === 0) delete this.state.pendingPrompts[key];
  }

  setSendStatus(turnNum, sid, status, details = {}) {
    const key = String(turnNum);
    const bySid = this.state.pendingPrompts && this.state.pendingPrompts[key];
    if (!bySid || !bySid[sid]) return false;
    const entry = bySid[sid];
    entry.status = status || entry.status || 'unknown';
    entry.updatedAt = Date.now();
    if (/retry|sent|submitted|recovered/i.test(String(status || ''))) {
      entry.attempts = (Number(entry.attempts) || 0) + 1;
    }
    if (details && typeof details === 'object') {
      if (details.acknowledgementSource) entry.acknowledgementSource = String(details.acknowledgementSource);
      if (details.reason) entry.reason = String(details.reason);
      if (details.providerTurnId) entry.providerTurnId = String(details.providerTurnId);
      if (details.userMessageId) entry.userMessageId = String(details.userMessageId);
      if (details.nativePromptFingerprint) entry.nativePromptFingerprint = String(details.nativePromptFingerprint);
      if (details.providerThreadId) entry.providerThreadId = String(details.providerThreadId);
      if (details.attemptId) entry.attemptId = String(details.attemptId);
    }
    const attemptId = String(details.attemptId || entry.attemptId || '');
    const phase = status === 'queued' ? 'queued' : /send_failed|exception/i.test(String(status || '')) ? ATTEMPT_FAILED
      : /stuck|unknown|awaiting_binding/i.test(String(status || '')) ? ATTEMPT_AWAITING_BINDING
        : /submitted|recovered|\bok\b/i.test(String(status || '')) ? ATTEMPT_ACCEPTED
          : /sending|submitting/i.test(String(status || '')) ? ATTEMPT_SUBMITTING
            : null;
    if (attemptId && this.state.attempts[attemptId]) {
      const attempt = this.state.attempts[attemptId];
      if (phase) attempt.status = phase;
      attempt.deliveryAttempt = Math.max(Number(attempt.deliveryAttempt) || 0, Number(entry.attempts) || 0);
      attempt.acknowledgementSource = entry.acknowledgementSource || null;
      attempt.providerTurnId = entry.providerTurnId || attempt.providerTurnId || null;
      attempt.userMessageId = entry.userMessageId || attempt.userMessageId || null;
      attempt.nativePromptFingerprint = entry.nativePromptFingerprint || attempt.nativePromptFingerprint || null;
      attempt.providerThreadId = entry.providerThreadId || attempt.providerThreadId || null;
      attempt.reason = entry.reason || null;
      attempt.acceptedAt = phase === ATTEMPT_ACCEPTED ? Date.now() : (attempt.acceptedAt || null);
      attempt.updatedAt = Date.now();
    }
    this._saveState('attempt_send_status', attemptId && this.state.attempts[attemptId]
      ? this.state.attempts[attemptId]
      : { attemptId, turnNum, sid, status, reason: details.reason });
    return true;
  }

  buildDelta(selfSid, userInput, opts = {}) {
    const lastIdx = this.state.lastDeliveredIdx[selfSid] ?? -1;
    const legacyMessage = this.state.messages[lastIdx];
    const lastSeq = Number.isInteger(this.state.lastDeliveredSeq[selfSid])
      ? this.state.lastDeliveredSeq[selfSid]
      : (legacyMessage && Number.isInteger(legacyMessage.seq) ? legacyMessage.seq : 0);
    const currentUserMessageAppended = opts.currentUserMessageAppended !== false;
    // [全量注入] 投委会幕间传 includeCommitteeMid:true——把中间幕发言全文注入下一幕，让每个委员看到
    //   队友调研全文（群聊式，dispatchInternalPrompt 用）。自由聊默认 false：中间幕不灌回、只带 outcome
    //   （末轮辩论+收敛），省 token 不灌爆上下文（点6）。
    const includeCommitteeMid = opts.includeCommitteeMid === true;
    // 2026-09-17：用户的历史提问也要进来。原来这里一刀切掉 role==='user'，于是
    // 「上一轮没被勾选」或「刚加进来」的成员只看到一堆队友答复，却不知道在答什么问题
    // —— 用户报的正是这个。Hub 自己的派工卡片和自愈提示仍然不进任何人的上下文
    // （isUserSpeech 负责分辨），中途补充由 userSupplements 账本逐条投递，这里不重复。
    // 老状态文件里可能有没写 seq 的消息，统一用「位置 + 1」兜底，
    // 免得它们被当成 seq=0 而永远算作「已读」。
    const entries = this.state.messages.map((message, index) => ({
      message,
      seq: Number(message && message.seq) || (index + 1),
    }));
    const currentSeq = this._currentUserMessageSeq(entries, userInput, lastSeq, opts);
    const ledger = this.state.userSupplements || { pendingBySid: {}, deliveredBySid: {} };
    const trackedSupplements = new Set([
      ...(ledger.pendingBySid[selfSid] || []),
      ...(ledger.deliveredBySid[selfSid] || []),
    ]);
    const newMsgs = entries.filter(({ message, seq }) => {
      if (!message) return false;
      if (seq <= lastSeq || seq === currentSeq) return false;
      if (transcript.isProgressUpdateMessage(message)) return false;
      if (transcript.isUserSpeech(message)) return !(message.supplement && trackedSupplements.has(seq));
      if (!transcript.isAssistantSpeech(message)) return false;
      if (message.sid === selfSid || !message.content) return false;
      return includeCommitteeMid || !(message.committeeAct && !message.committeeOutcome);
    });
    void currentUserMessageAppended; // kept in the public contract for callers on old state files
    // 投委会幕间全量注入有自己的契约（每位委员都要看到队友调研全文），不在这里砍。
    const budget = includeCommitteeMid ? Infinity : HISTORY_INLINE_BUDGET;
    const { lines, omitted } = this._inlineHistory(newMsgs, budget);
    const parts = [];
    if (lines.length > 0) {
      const head = ['## 新增发言'];
      if (omitted > 0) {
        head.push(`（更早的 ${omitted} 条没有展开。完整记录：${this.syncTranscriptFile()}，按 #序号 查阅）`);
      }
      parts.push(head.join('\n') + '\n' + lines.join('\n\n'));
    }
    parts.push('## 用户\n' + (userInput || ''));
    parts.push('请发言。');
    return parts.join('\n\n');
  }

  /**
   * 本轮那条用户消息的 seq。它由 '## 用户' 段单独承载，不能在「新增发言」里再出现一次。
   * 调用方能直接给就直接用；给不出来（老调用点）就按「最后一条内容一致的用户发言」认。
   */
  _currentUserMessageSeq(entries, userInput, lastSeq, opts = {}) {
    if (Number.isInteger(opts.currentUserMessageSeq)) return opts.currentUserMessageSeq;
    const text = String(userInput == null ? '' : userInput);
    // 串行工作流会复用同一条用户消息发给下一位成员（appendUserMessage:false）。
    // 那条消息对这位成员仍是「未读」，但它马上要以 '## 用户' 的身份出现在同一条
    // prompt 里 —— 按内容认出来排掉，否则同一句话会在一条 prompt 里出现两次。
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const { message, seq } = entries[i];
      if (!message || !transcript.isUserSpeech(message)) continue;
      if (seq <= lastSeq) return null;
      if (String(message.content == null ? '' : message.content) === text) return seq;
    }
    return null;
  }

  /** 从最新往回内联，装不下的留给 md。返回顺序仍是时间正序。 */
  _inlineHistory(entries, budget) {
    const lines = [];
    let used = 0;
    let omitted = 0;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const { message, seq } = entries[i];
      let body = String(message.content == null ? '' : message.content);
      if (Number.isFinite(budget) && body.length > SINGLE_MESSAGE_INLINE_LIMIT) {
        body = `${body.slice(0, SINGLE_MESSAGE_INLINE_LIMIT)}\n…（这条太长，这里只给了开头；全文见群聊记录 #${seq}）`;
      }
      const stoppedNote = message.userStopped === true && transcript.isUserSpeech(message) ? '\n（用户已停止这一轮，不用回应这一条）' : '';
      const line = `#${seq} ${transcript.speakerOf(message)}：${body}${stoppedNote}`;
      // 最新一条无论多长都要进去 —— 没有它，这一轮就完全接不上话。
      if (Number.isFinite(budget) && lines.length > 0 && used + line.length > budget) {
        omitted = i + 1;
        break;
      }
      used += line.length;
      lines.unshift(line);
    }
    return { lines, omitted };
  }

  /**
   * 第一次给这位成员发言时才带的开场：整套群规 + 群聊记录路径。
   * 新成员、分支加入的成员都走这里，它们的游标是空的。
   */
  //
  // opts.roster：当前群成员 [{ sid, name, kind, model }]。首轮随群规则给全量名单；
  //   之后名单有增减，只给一行变更。不传就完全不碰名单（投委会等内部编排）。
  // opts.contextUsed：该成员 CLI 当前已用上下文。与梦境索引 / 工作区规则共用同一个
  //   压缩判据（core/context-compaction.js）：跌破送达后峰值的一半，就把群规则重发一次。
  // 这里只登记「准备发了什么」，真正送达后由 _advanceDeliveryCursors 提交回执；
  // 没送达就什么都不记，下一轮照样重发。
  buildFirstDelta(selfSid, userInput, systemPromptText, opts = {}) {
    const roster = normalizeRoster(opts.roster);
    const firstTime = this.state.lastDeliveredIdx[selfSid] === undefined;
    if (!this.state.groupContextBySid || typeof this.state.groupContextBySid !== 'object') this.state.groupContextBySid = {};
    if (!this.state.groupContextPendingBySid || typeof this.state.groupContextPendingBySid !== 'object') {
      this.state.groupContextPendingBySid = {};
    }
    const receipt = this.state.groupContextBySid[selfSid] || null;
    const rulesHash = promptFingerprint(String(systemPromptText || ''));
    let includeRules = firstTime || (opts.ensureRulesReceipt === true && !receipt?.rulesHash);
    // Silent committee cursors do not establish delivery of these group rules.
    const rulesChanged = !firstTime && receipt && (receipt.rulesDeliveredAt || receipt.rulesHash)
      && receipt.rulesHash !== rulesHash;
    if (rulesChanged) includeRules = true;
    let compacted = false;
    if (!firstTime && receipt) {
      const check = checkCompaction(receipt.peakContext, opts.contextUsed);
      if (check.compacted) {
        includeRules = true;
        compacted = true;
      } else {
        receipt.peakContext = check.peak;
      }
    }
    this.state.groupContextPendingBySid[selfSid] = {
      rules: includeRules,
      rulesHash,
      ...(rulesChanged ? { reason: 'rules-changed' } : compacted ? { reason: 'compacted' } : {}),
      ...(roster ? { roster } : {}),
    };
    const delta = this.buildDelta(selfSid, userInput, opts);
    if (includeRules) {
      const intro = [String(systemPromptText || ''), buildRosterBlock(roster, selfSid), this._transcriptPointerBlock()]
        .filter(part => part && part.trim())
        .join('\n\n');
      return intro + '\n\n' + delta;
    }
    if (roster) {
      // 老成员：回执里没有名单（本功能上线前加入的）就补一次全量，之后只报增减。
      const rosterPart = receipt && Array.isArray(receipt.roster)
        ? buildRosterChangeLine(receipt.roster, roster, selfSid)
        : buildRosterBlock(roster, selfSid);
      if (rosterPart) return rosterPart + '\n\n' + delta;
    }
    return delta;
  }

  /** 送达后才把 buildFirstDelta 登记的群规则 / 名单并入回执。 */
  _commitGroupContext(sid, attempt) {
    if (!this.state.groupContextBySid || typeof this.state.groupContextBySid !== 'object') this.state.groupContextBySid = {};
    const pendingTable = this.state.groupContextPendingBySid || {};
    const pending = attempt ? attempt.groupContext : pendingTable[sid];
    const existing = this.state.groupContextBySid[sid];
    const receipt = existing && typeof existing === 'object' ? existing : {};
    if (!existing || (pending && pending.rules)) {
      // 规则刚送达（首次或压缩后重发）：峰值从零重新观测。
      receipt.peakContext = 0;
      if (pending && pending.rules) {
        receipt.rulesDeliveredAt = Date.now();
        receipt.rulesHash = pending.rulesHash;
      }
    }
    if (pending && Array.isArray(pending.roster)) receipt.roster = pending.roster;
    this.state.groupContextBySid[sid] = receipt;
    if (pending && (!attempt || pendingTable[sid]?.attemptId === attempt.attemptId)) delete pendingTable[sid];
  }

  /** 只推进真正送达者的游标；缺席、发送失败的保持原位，下一轮补上漏掉的内容。 */
  _advanceDeliveryCursors(results) {
    const lastIdx = this.state.messages.length - 1;
    for (const r of results || []) {
      if (!wasPromptDelivered(r)) continue;
      this.state.lastDeliveredIdx[r.sid] = Number.isInteger(r.deliveredIdx) ? r.deliveredIdx : lastIdx;
      const deliveredMessage = Number.isInteger(r.deliveredSeq)
        ? null
        : this.state.messages[Number.isInteger(r.deliveredIdx) ? r.deliveredIdx : lastIdx];
      this.state.lastDeliveredSeq[r.sid] = Number.isInteger(r.deliveredSeq)
        ? r.deliveredSeq
        : (deliveredMessage && Number.isInteger(deliveredMessage.seq) ? deliveredMessage.seq : 0);
      this._commitGroupContext(r.sid);
    }
  }

  /** 群里已经有人发过言，才值得告诉新人「完整记录在哪」。空群不加这段噪声。 */
  _transcriptPointerBlock() {
    const hasHistory = this.state.messages.some(m => transcript.isAssistantSpeech(m) && m.content);
    if (!hasHistory) return '';
    return [
      '## 群聊记录',
      `完整记录（每轮自动更新）：${this.syncTranscriptFile()}`,
      '下面只给了最近的发言。需要回看更早的讨论时，用你的读文件工具打开这个文件，按 `#序号` 定位；不要凭印象复述别人说过的话。',
    ].join('\n');
  }

  completeTurn(turnNum, userInput, results, memberBySid, statsBySid = {}, opts = {}) {
    // 已被回退撤掉的 run 晚到的结算一律丢弃（见 rollbackTurn），返回占位让调用方不再广播「本轮完成」。
    if (opts.runId && this.isRetiredRun(opts.runId)) {
      return { n: turnNum, runId: String(opts.runId), discarded: true, meta: { dispatchMode: opts.dispatchMode || 'group', discarded: true } };
    }
    let turn = this.state.turns.find(t => t.n === turnNum);
    const isExistingTurn = !!turn;
    const by = isExistingTurn && turn.by && typeof turn.by === 'object' ? turn.by : {};
    const byStatus = isExistingTurn && turn.byStatus && typeof turn.byStatus === 'object' ? turn.byStatus : {};
    const thinkSecBy = isExistingTurn && turn.thinkSecBy && typeof turn.thinkSecBy === 'object' ? turn.thinkSecBy : {};
    const tokensBy = isExistingTurn && turn.tokensBy && typeof turn.tokensBy === 'object' ? turn.tokensBy : {};
    const attemptIdBy = isExistingTurn && turn.attemptIdBy && typeof turn.attemptIdBy === 'object' ? turn.attemptIdBy : {};
    const providerTurnIdBy = isExistingTurn && turn.providerTurnIdBy && typeof turn.providerTurnIdBy === 'object' ? turn.providerTurnIdBy : {};
    const failureBy = isExistingTurn && turn.failureBy && typeof turn.failureBy === 'object' ? turn.failureBy : {};
    const runId = String(opts.runId || (this.state.activeRun && this.state.activeRun.runId) || (turn && turn.runId) || '');
    results = results.filter(r => r?.sid && this._ownsAnswerAttempt(turnNum, r.sid, r.attemptId));
    const writtenNative = new Set();
    const handoffAnsweredSids = new Set();
    for (const r of results) {
      if (this._writeSettledAnswer(turnNum, r.sid, r.text, r.status, r.attemptId, undefined, { stillRunning: r.stillRunning })) writtenNative.add(r.sid);
    }
    // 一位 AI 先完成、其他成员仍在跑时，patchTurnResult 会先把可用结果写进 messages。
    // 完整 turn 尚未建立时从这些持久消息恢复合并基线，避免最后一个成员结算时把
    // 先到结果（尤其手动同步救回的结果）覆盖或清空。
    if (!isExistingTurn) {
      for (const m of this.state.messages) {
        if (!m || m.role !== 'assistant' || Number(m.turnNum) !== Number(turnNum) || !m.sid) continue;
        // 过程汇报只是半路进展，不是答案：拿它当合并基线会把「本轮跑空」记成
        //   by[sid] = 'UPDATE: …'，这一轮的答复就被一句中途汇报顶掉了。
        if (isProgressUpdateMessage(m) || m.supplementReply) continue;
        if (m.content && String(m.content).trim()) by[m.sid] = m.content;
        if (m.status) byStatus[m.sid] = m.status;
        if (typeof m.thinkSec === 'number') thinkSecBy[m.sid] = m.thinkSec;
        if (typeof m.tokens === 'number') tokensBy[m.sid] = m.tokens;
      }
    }
    const aiMessages = [];

    for (const r of results) {
      const sid = r.sid;
      const member = memberBySid[sid] || {};
      // [查看本轮 prompt] 该 AI 本轮实际收到的完整 prompt（dispatcher 已 recordTurnPrompt 存入 _activePrompts，
      //   本循环结束前不会被 delete），随消息持久化，供前端气泡「📥 查看 prompt」弹窗复盘/优化。
      const _durablePrompt = this.state.pendingPrompts
        && this.state.pendingPrompts[String(turnNum)]
        && this.state.pendingPrompts[String(turnNum)][sid];
      const _srcPrompt = (this._activePrompts[turnNum] && this._activePrompts[turnNum][sid])
        || (_durablePrompt && _durablePrompt.prompt)
        || '';
      // 2026-06-21 maintainer：与 patchTurnResult 对齐——仅确有新文本时写正文；
      //   errored/超时返回空文本时保留已有答案，防重发/串行工作流抹掉已生成内容。
      // 2026-07-12 maintainer收紧：completed 空文本（process_exit_clean 兜底 settle）同样
      //   不得覆盖——旧规则"成功态无条件写"会让干净退出的 CLI 把已有/已手动同步的
      //   答案抹成空气泡。真理源统一为 by[sid]，消息正文从 by[sid] 取，不再直接用 r.text。
      const _rStatus = r.status || 'completed';
      // trim 判空与渲染层口径一致（多方审查加固）：纯空白文本视为无内容，不覆盖已有答案。
      const _writeContent = !!(r.text && String(r.text).trim().length) && !this.answerFileFor(turnNum, sid);
      const _prevStatus = byStatus[sid];
      const _existingMsg = this.state.messages.find(m => m && m.role === 'assistant'
        && Number(m.turnNum) === Number(turnNum) && m.sid === sid && !m.supplementReply && !isProgressUpdateMessage(m));
      const _hasManualResult = _prevStatus === 'manual_extracted'
        && !!(by[sid] && String(by[sid]).trim().length);
      const _incomingIsManual = _rStatus === 'manual_extracted';
      const _sameAttempt = !_existingMsg || !_existingMsg.attemptId || !r.attemptId
        || String(_existingMsg.attemptId) === String(r.attemptId);
      const _hasCompletedResult = _prevStatus === 'completed'
        && (!!(by[sid] && String(by[sid]).trim().length) || r.failure?.code === 'submission_unknown')
        && _sameAttempt
        && _existingMsg && _existingMsg.finality === 'provider_final';
      const _preserveExistingFinal = _hasCompletedResult && ['errored','handed_off'].includes(_rStatus);
      // 尝试归属看回答文件这次的正文是哪一次尝试交的（deliveredFor），不看消息上一次结算记的尝试号：
      // 重发后新尝试改写了文件就该记已完成，没改写的旧正文则不算（#1593 P1-1）。
      const _handoffAnsweredHere = _rStatus === 'handed_off'
        && this._answeredByFile(turnNum, sid, _existingMsg?.content, r.attemptId);
      if (_handoffAnsweredHere) handoffAnsweredSids.add(sid);
      // 用户主动同步得到的完整文本优先于随后迟到的自动/退出信号；再次手动同步仍可更新。
      const _acceptIncomingContent = _writeContent
        && (!_hasManualResult || _incomingIsManual)
        && !_preserveExistingFinal;
      by[sid] = _acceptIncomingContent ? r.text : (by[sid] || '');
      // 状态守卫：本轮已被手动同步（manual_extracted）且新结果没带更有效文本时，
      //   保留 manual_extracted——对齐 waitTurnComplete.onTurnPatched 的同名守卫，
      //   防止"手动救回的答案"在整轮 settle 时又被标回 errored。
      byStatus[sid] = (_hasManualResult && !_incomingIsManual)
        ? 'manual_extracted'
        : ((_preserveExistingFinal || _handoffAnsweredHere) ? 'completed' : _rStatus);
      if (r.attemptId) attemptIdBy[sid] = String(r.attemptId);
      if (r.providerTurnId) providerTurnIdBy[sid] = String(r.providerTurnId);
      if (!_preserveExistingFinal && r.failure && typeof r.failure === 'object') failureBy[sid] = _clone(r.failure);
      else if (byStatus[sid] !== 'errored') delete failureBy[sid];
      // 空结果（重发失败/干净退出兜底）不把已有 thinkSec/tokens 统计清零（多方审查加固）。
      thinkSecBy[sid] = statsBySid[sid]?.thinkSec || r.thinkSec || thinkSecBy[sid] || 0;
      tokensBy[sid] = statsBySid[sid]?.tokens || (r.tokens && r.tokens.total) || tokensBy[sid] || 0;
      const messageId = `a${turnNum}-${member.memberId || sid.slice(0, 8)}`;
      const _failReason = byStatus[sid] === 'errored' && ((r.failure && r.failure.code) || r.reason)
        ? String((r.failure && r.failure.code) || r.reason)
        : null;
      let msg = _existingMsg || this.state.messages.find(m => m && m.role === 'assistant' && m.id === messageId && !m.memberReleased);
      if (msg) {
        msg.sid = sid;
        msg.memberId = member.memberId || sid;
        msg.speaker = _memberLabel(member);
        msg.content = by[sid] || '';
        msg.status = byStatus[sid];
        delete msg.filePlaceholder;
        if (handoffAnsweredSids.has(sid)) msg.completedByFile = true;
        else delete msg.completedByFile;
        if (runId) msg.runId = runId;
        if (attemptIdBy[sid]) msg.attemptId = attemptIdBy[sid];
        if (providerTurnIdBy[sid]) msg.providerTurnId = providerTurnIdBy[sid];
        if (failureBy[sid]) msg.failure = _clone(failureBy[sid]);
        else delete msg.failure;
        if ((_acceptIncomingContent || writtenNative.has(sid)) && r.finality) msg.finality = r.finality;
        if ((_acceptIncomingContent || writtenNative.has(sid)) && r.signalSource) msg.signalSource = r.signalSource;
        msg.updatedAt = Date.now();
        if (_srcPrompt) msg.sourcePrompt = _srcPrompt;
        // 迟到的无 reason errored 不抹掉已持久化的失败原因；非 errored 终态才清除。
        if (_failReason) msg.statusReason = _failReason;
        else if (byStatus[sid] !== 'errored') delete msg.statusReason;
        // 停下的原因（用户停止、工作流停止、没收到停止确认等）单独记，卡片据此写「已停止：原因」（负责人 #544）。
        // 迟到的无原因 interrupted 不抹掉已记的原因；换成别的结果才清。
        if (byStatus[sid] === 'interrupted' && r.reason) msg.stopReason = String(r.reason);
        else if (byStatus[sid] !== 'interrupted') delete msg.stopReason;
      } else {
        msg = this._appendMessage({
          id: this.state.messages.some(m => m && m.id === messageId) ? `${messageId}-${sid.slice(0, 8)}` : messageId,
          turnNum,
          role: 'assistant',
          sid,
          memberId: member.memberId || sid,
          speaker: _memberLabel(member),
          content: by[sid] || '',
          status: byStatus[sid],
          ...(runId ? { runId } : {}),
          ...(attemptIdBy[sid] ? { attemptId: attemptIdBy[sid] } : {}),
          ...(providerTurnIdBy[sid] ? { providerTurnId: providerTurnIdBy[sid] } : {}),
          ...(failureBy[sid] ? { failure: _clone(failureBy[sid]) } : {}),
          ...(r.finality ? { finality: r.finality } : {}),
          ...(r.signalSource ? { signalSource: r.signalSource } : {}),
          sourcePrompt: _srcPrompt,
          ...(_failReason ? { statusReason: _failReason } : {}),
          ...(byStatus[sid] === 'interrupted' && r.reason ? { stopReason: String(r.reason) } : {}),
        }, turnNum);
      }
      aiMessages.push(msg);

      const prev = this.state.aiStats[sid] || { totalThinkSec: 0, totalTokens: 0, turns: 0 };
      const metricKey = String(r.attemptId || `legacy:${turnNum}:${sid}`);
      const counted = new Set(Array.isArray(prev.countedAttemptIds) ? prev.countedAttemptIds : []);
      if (!counted.has(metricKey)) {
        prev.totalThinkSec += thinkSecBy[sid] || 0;
        prev.totalTokens += tokensBy[sid] || 0;
        prev.turns += 1;
        counted.add(metricKey);
        prev.countedAttemptIds = [...counted].slice(-200);
      }
      prev.kind = member.kind || prev.kind;
      prev.model = member.model || prev.model;
      this.state.aiStats[sid] = prev;
    }

    if (!turn) {
      turn = {
        n: turnNum,
        ...(runId ? { runId } : {}),
        mode: 'group',
        userInput: userInput || '',
        by,
        byStatus,
        thinkSecBy,
        tokensBy,
        attemptIdBy,
        providerTurnIdBy,
        failureBy,
        timestamp: Date.now(),
        meta: {
          dispatchMode: opts.dispatchMode || 'group',
        },
      };
      this.state.turns.push(turn);
    } else {
      turn.userInput = turn.userInput || userInput || '';
      turn.by = by;
      turn.byStatus = byStatus;
      turn.thinkSecBy = thinkSecBy;
      turn.tokensBy = tokensBy;
      turn.attemptIdBy = attemptIdBy;
      turn.providerTurnIdBy = providerTurnIdBy;
      turn.failureBy = failureBy;
      if (runId && !opts.detached) turn.runId = runId;
      turn.lastUpdatedAt = Date.now();
      turn.meta = turn.meta && typeof turn.meta === 'object' ? turn.meta : {};
      if (opts.dispatchMode && !opts.detached) turn.meta.dispatchMode = opts.dispatchMode;
    }
    if (opts.workflowRun && typeof opts.workflowRun === 'object' && opts.workflowRun.runId) {
      turn.meta = turn.meta && typeof turn.meta === 'object' ? turn.meta : {};
      const steps = Array.isArray(turn.meta.workflowSteps) ? turn.meta.workflowSteps : [];
      const entry = {
        runId: String(opts.workflowRun.runId),
        kind: String(opts.workflowRun.kind || 'serial'),
        stepIndex: Math.max(0, Number(opts.workflowRun.stepIndex) || 0),
        attempt: Math.max(1, Number(opts.workflowRun.attempt) || 1),
        targetMemberIds: Array.isArray(opts.workflowRun.targetMemberIds)
          ? opts.workflowRun.targetMemberIds.map(String)
          : [],
        completedAt: Date.now(),
        results: (results || []).map(result => ({
          sid: result && result.sid || null,
          status: result && result.status || 'unknown',
          textLength: result && result.text ? String(result.text).length : 0,
        })),
      };
      const existingIndex = steps.findIndex(item => item
        && item.runId === entry.runId
        && Number(item.stepIndex) === entry.stepIndex);
      if (existingIndex >= 0) steps[existingIndex] = entry;
      else steps.push(entry);
      turn.meta.workflowSteps = steps.slice(-100);
    }
    for (const result of results) {
      if (result && result.attemptId) this.settleAttempt(result.attemptId, result, { persist: false });
    }
    const runStatus = results.some(result => result && result.status === 'interrupted')
      ? ATTEMPT_INTERRUPTED
      : results.some(result => result && result.status === 'superseded')
        ? ATTEMPT_SUPERSEDED
        : (results.length > 0 && results.every(result => result && ['errored', 'failed', 'absent'].includes(result.status)))
          ? ATTEMPT_FAILED
          // 交接后文件已补上正文的成员记的是「已完成」，整轮状态跟着消息走，不再对外报「文件已交接」（#1593 P1-2）。
          : results.some(result => result && result.status === 'handed_off' && !handoffAnsweredSids.has(result.sid))
            ? 'handed_off' : ATTEMPT_COMPLETED;
    const activeRunMatches = !opts.detached && (!this.state.activeRun || !runId || this.state.activeRun.runId === runId);
    if (activeRunMatches) {
      this.state.currentMode = 'idle';
      if (this.state.activeRun) {
        this.state.activeRun.status = runStatus;
        this.state.activeRun.hasFailures = results.some(result => result && ['errored', 'failed'].includes(result.status));
        this.state.activeRun.completedAt = Date.now();
        this.state.activeRun.updatedAt = Date.now();
      }
    }
    if (activeRunMatches) delete this._activePrompts[turnNum];
    this._clearPendingPromptsForRun(turnNum, runId);
    this._advanceDeliveryCursors(results);
    this._saveState('run_completed', { runId, turnNum, status: runStatus });
    return turn;
  }

  // silent 内部编排（投委会五幕）每幕后调：标记这些委员已收到 systemPrompt 并对齐到当前 messages
  // 末尾，使后续幕 buildFirstDelta 走增量、不再每幕全量重发规则（点2 上下文污染根因）。故意不写
  // messages（silent 不污染自由聊 transcript）——委员靠各自持久 CLI 会话记忆延续上下文。
  // 发送失败的委员同样不推进：它没收到这一幕的规则与增量。
  markDeliveredSilent(results) {
    this._advanceDeliveryCursors(results);
    this._saveState('silent_delivery_advanced');
  }

  // 投委会发言落进群聊 messages（带 committeeAct 幕次 meta）——每个 AI 发言以气泡卡片承载在群聊主
  // 界面、按时间排列（阶段二 UI）。actMeta.outcome=true 的（末轮辩论 / 主席收敛）额外标 committeeOutcome：
  // 这类会被 buildDelta 带给回归自由聊后没看到的 AI（点6）；中间幕发言 buildDelta 跳过（省 token）。
  // 只写 messages、不写 turns —— 不进群聊 turn 列表，仅作气泡渲染 + 选择性上下文传递。
  appendCommitteeSpeeches(items, actMeta = {}) {
    const list = (items || []).filter(it => it && it.sid && String(it.content || '').trim());
    if (!list.length) return 0;
    for (const it of list) {
      this._appendMessage({
        id: `committee-${actMeta.act || 'x'}-${String(it.sid).slice(0, 8)}-${this.state.messages.length}`,
        role: 'assistant',
        sid: it.sid,
        memberId: it.memberId || it.sid,
        speaker: it.speaker || '委员',
        content: String(it.content),
        status: 'completed',
        committeeAct: actMeta.act || '',
        committeeRound: actMeta.round,
        committeeSub: actMeta.sub || '',
        committeeOutcome: !!actMeta.outcome,
        sourcePrompt: it.prompt || '',
      });
    }
    this._saveState();
    return list.length;
  }

  // 兼容旧入口（点6）：末轮+主席发言，标 outcome。新代码走 appendCommitteeSpeeches。
  appendCommitteeOutcome(items) { return this.appendCommitteeSpeeches(items, { outcome: true }); }

  clearTurnInProgress(turnNum, runId = null) {
    if (!turnNum || this.state.currentTurn !== turnNum) return;
    if (runId && this.state.activeRun && this.state.activeRun.runId !== runId) return;
    this.state.currentMode = 'idle';
    if (!runId || (this.state.activeRun && this.state.activeRun.runId === runId)) this.state.activeRun = null;
    delete this._activePrompts[turnNum];
    this._clearPendingPromptsForRun(turnNum, runId);
    this._saveState('run_cleared', { runId, turnNum });
  }

  // 抢救「强制结束本轮」（main/ipc/groupchat-rescue-handlers.js）：clearTurnInProgress 只认当前轮与当前 run，
  // Hub 重启残留、run 编号对不上或 currentTurn 为 0 时它什么都不做，界面就一直「思考中」。
  // 这里无条件收回待命：已落盘的成员回答、本轮用户消息和 attempt 记录都保留，只清掉在途标记。
  forceIdle(reason = 'force_settle') {
    const turnNum = Number(this.state.currentTurn) || 0;
    const runId = (this.state.activeRun && this.state.activeRun.runId) || null;
    const wasMode = this.state.currentMode || 'idle';
    const openAttempts = Object.values(this.state.attempts || {}).some(a => a && !isTerminalAttemptStatus(a.status) && (!turnNum || Number(a.turnNum) === turnNum));
    if (wasMode === 'idle' && (!this.state.activeRun || isTerminalAttemptStatus(this.state.activeRun.status)) && !openAttempts) return { changed: false, turnNum, runId, wasMode, attemptsClosed: 0 };
    this.state.currentMode = 'idle';
    if (this.state.activeRun) {
      this.state.activeRun = { ...this.state.activeRun, status: ATTEMPT_INTERRUPTED, forcedIdle: String(reason), completedAt: Date.now(), updatedAt: Date.now() };
    }
    // 本轮还没收尾的 attempt 记为中断，免得之后的恢复流程按「还在跑」把它重新拉起来。
    let attemptsClosed = 0;
    for (const attempt of Object.values(this.state.attempts || {})) {
      if (!attempt || isTerminalAttemptStatus(attempt.status)) continue;
      if (turnNum && Number(attempt.turnNum) !== turnNum) continue;
      attempt.status = ATTEMPT_INTERRUPTED;
      attempt.recoveryReason = String(reason);
      attempt.updatedAt = Date.now();
      attemptsClosed++;
    }
    if (turnNum) delete this._activePrompts[turnNum];
    if (turnNum) this._clearPendingPromptsForRun(turnNum, runId);
    this._saveState('run_force_idle', { runId, turnNum, reason: String(reason) });
    return { changed: true, turnNum, runId, wasMode, attemptsClosed };
  }

  // ---- Markdown answers (core/group-answer-files.js) -------------------------
  // A member with a registered answer file only ever shows that file's text;
  // transcript-derived results keep updating status and attempts, never content.
  registerAnswerFile(turnNum, sid, entry) {
    const byTurn = this.state.answerFiles || (this.state.answerFiles = {});
    const key = String(Number(turnNum));
    const previous = byTurn[key]?.[sid];
    const sameFile = previous?.ready === entry.ready;
    (byTurn[key] || (byTurn[key] = {}))[sid] = { ...(sameFile ? previous : {}), ...entry };
    if (!sameFile && (previous || this.getAttempt(entry.attemptId)?.detached)) {
      const msg = this.state.messages.find(m => m.role === 'assistant' && Number(m.turnNum) === Number(turnNum)
        && m.sid === sid && !m.supplementReply && !isProgressUpdateMessage(m));
      if (msg) {
        Object.assign(msg, { content: '', status: 'thinking', attemptId: entry.attemptId, runId: entry.runId });
        for (const field of ['answer', 'failure', 'statusReason', 'stopReason', 'providerTurnId', 'finality', 'signalSource', 'sourcePrompt']) delete msg[field];
      }
      const turn = this.state.turns.find(t => Number(t.n) === Number(turnNum));
      if (turn) {
        for (const field of ['by', 'byStatus', 'attemptIdBy', 'providerTurnIdBy', 'failureBy']) {
          if (turn[field]) delete turn[field][sid];
        }
      }
    }
    const keep = Number(turnNum) - 200;
    for (const k of Object.keys(byTurn)) if (Number(k) < keep) delete byTurn[k];
    this._saveState('answer_file_registered', { turnNum, sid });
  }
  answerFileFor(turnNum, sid) { return this.state.answerFiles?.[String(Number(turnNum))]?.[sid] || null; }
  // 普通群聊里回答文件已交付（ready）且正文已从文件补上：「文件交接」结算就是本轮答完，显示终态「已完成」，
  // 不再停在「文件已交接」等后面的收尾信号（#1447 绿区 S92A：正文在、标签滞后最长近一分钟）。
  // 文件须是这一次尝试交的：同轮重发会复用同一份回答文件，旧尝试写下的正文不能替新尝试记「已完成」（#1593 P1-1）。
  _answeredByFile(turnNum, sid, content, attemptId) {
    const entry = this.answerFileFor(turnNum, sid);
    const want = attemptId || this._answerAttemptId(turnNum, sid);
    return !!(entry && entry.kind === 'plain' && entry.state === 'delivered' && entry.outcome === 'ready'
      && String(entry.deliveredFor || '') === String(want || '')
      && String(content || '').trim());
  }
  // 这名成员本轮当前这一次尝试：Hub 写的回答文件记着尝试号；成员自己写的从待发提示或已结算轮次里取。
  _answerAttemptId(turnNum, sid) {
    return this.answerFileFor(turnNum, sid)?.attemptId
      || this.state.pendingPrompts?.[String(Number(turnNum))]?.[sid]?.attemptId
      || this.state.turns.find(t => Number(t.n) === Number(turnNum))?.attemptIdBy?.[sid]
      || null;
  }
  _ownsAnswerAttempt(turnNum, sid, attemptId) {
    const incoming = this.state.attempts?.[attemptId];
    if (incoming?.status === 'superseded' && incoming.reason === 'answer_recovered_before_retry') return false;
    const entry = this.answerFileFor(turnNum, sid);
    if (entry?.attemptId) return entry.attemptId === attemptId;
    const currentId = this.state.pendingPrompts?.[String(turnNum)]?.[sid]?.attemptId
      || this.state.turns.find(turn => turn.n === turnNum)?.attemptIdBy?.[sid];
    return !this.getAttempt(currentId)?.detached || currentId === attemptId;
  }
  _writeSettledAnswer(turnNum, sid, text, status, attemptId, beforePublish, { stillRunning = '' } = {}) {
    // 小队成员到总上限仍在跑、交回部分结果（#1155）：已流出的正文也要进卡片与负责人上下文。
    // 卡片状态仍是 errored / 等待回答超时，迟到的完整回答照常覆盖。
    const partial = status === 'errored' && !!stillRunning;
    const entry = this.answerFileFor(turnNum, sid);
    if (entry?.writer !== 'hub' || entry.kind !== 'plain') {
      if (entry?.retryReplyId && entry.retryReplyId !== attemptId) return false;
      if (entry?.squadReplyId && entry.squadReplyId !== attemptId) return false;
      this._fillAnswerFromChat(turnNum, sid, text, partial ? 'completed' : status, partial);
      return false;
    }
    if (entry.attemptId !== attemptId || !(['completed', 'manual_extracted', 'interrupted'].includes(status) || partial)) return false;
    if (!String(text || '').trim() && status !== 'completed') return false;
    const prior = this.state.messages.find(msg => msg.role === 'assistant' && msg.sid === sid
      && Number(msg.turnNum) === Number(turnNum) && msg.attemptId === attemptId && !msg.supplementReply && !isProgressUpdateMessage(msg));
    if (prior?.status === 'manual_extracted' && status !== 'manual_extracted') return false;
    const GroupAnswers = require('./group-answer-files');
    const got = GroupAnswers.writeNativeAnswer(entry, text);
    beforePublish?.(got);
    this.applyAnswerFile(turnNum, sid, got, { persist: false });
    entry.sig = GroupAnswers.signature(entry);
    return true;
  }
  // 成员本轮正常答完但没写回答文件：把聊天里的最终回复落成回答文件并立即应用到卡片，
  // 免得流式时看得到的正文在结算瞬间变回「还没交」，小队与下一轮上下文也拿得到这份回答。
  _fillAnswerFromChat(turnNum, sid, text, status, partial = false) {
    if ((status || 'completed') !== 'completed' || !String(text || '').trim()) return false;
    const entry = this.answerFileFor(turnNum, sid);
    if (!entry || entry.kind !== 'plain') return false;
    try {
      const GroupAnswers = require('./group-answer-files');
      // 同轮的终端重发若复用旧文件，已有正文会让 fillFromChat 拒绝保存新答。
      // 完整写入并读回之后才切换；重发失败、被停止时原回答和更正仍可打开。
      const retry = !!entry.retryReplyId && entry.answerId !== entry.runId;
      // 只替换本次由 Hub 暂存的部分结果。落盘后已被更正的稿子仍归用户。
      const finish = !partial && entry.squadReplyId && entry.squadPartialHash
        && GroupAnswers.read(entry)?.hash === entry.squadPartialHash;
      const replace = !!(retry || finish);
      const target = replace ? GroupAnswers.entryFor({
        dataDir: this.hubDataDir, meetingId: this.meetingId, turnNum, memberId: entry.memberId,
        speaker: entry.speaker, answerId: finish ? entry.squadReplyId : entry.runId,
      }) : entry;
      if (!GroupAnswers.fillFromChat(target, text)) return false;
      const got = GroupAnswers.read(target);
      if (!got) return false;
      if (replace) Object.assign(entry, target);
      if (entry.squadReplyId) entry.squadPartialHash = partial ? got.hash : undefined;
      this.applyAnswerFile(turnNum, sid, got, { force: replace });
      entry.sig = GroupAnswers.signature(entry);
      return true;
    } catch (error) {
      console.warn('[group-chat] 聊天回复写入回答文件失败:', error && error.message);
      return false;
    }
  }
  applyAnswerFile(turnNum, sid, { state, outcome = null, text, hash, readError = null }, { persist = true, force = false } = {}) {
    const entry = this.answerFileFor(turnNum, sid);
    if (!entry || (!force && entry.hash === hash && entry.state === state && entry.outcome === outcome
        && (entry.readError || null) === readError)) return false;
    const attemptId = this._answerAttemptId(turnNum, sid);
    Object.assign(entry, { hash, state, outcome, readError, appliedAt: Date.now(), deliveredFor: attemptId });
    let msg = this.state.messages.find(m => m && Number(m.turnNum) === Number(turnNum)
      && m.role === 'assistant' && m.sid === sid && !m.supplementReply && !isProgressUpdateMessage(m));
    if (!msg) {
      msg = this._appendMessage({ id: `a${turnNum}-${entry.memberId || sid.slice(0, 8)}`, turnNum, role: 'assistant', sid,
        memberId: entry.memberId || sid, speaker: entry.speaker || 'AI', content: '', status: 'handed_off', filePlaceholder: true },
      turnNum);
    }
    if(state==='unreadable')text=String(msg.content || '');
    // A changed answer gets a new seq so peers whose cursor already passed it
    // (late file, correction after rescue) receive it in their next delta.
    if (msg.content !== text && String(msg.content || '').length + String(text).length > 0) {
      msg.seq = Math.max(Number(msg.seq) || 0, Number(this.state.nextMessageSeq) || 1);
      this.state.nextMessageSeq = msg.seq + 1;
    }
    msg.content = text;
    const turn = this.state.turns.find(t => t.n === Number(turnNum));
    // 只有这名成员已经真按「文件交接」结算过，文件补上正文才算答完；还在写的成员（占位消息）不能提前记终态（#1593 P0-1）。
    // 被文件升成「已完成」后文件又被清空或改成未交付，退回「文件已交接」。
    // 有尝试记录时只认当前这次尝试自己的结算：同轮重发后上一次尝试留下的「文件已交接」不算（#1603 P1-A）。
    const currentAttempt = attemptId ? this.state.attempts?.[attemptId] : null;
    const settledHandoff = currentAttempt ? currentAttempt.status === 'handed_off'
      : (turn?.byStatus?.[sid] === 'handed_off' || msg.completedByFile === true
        || (msg.status === 'handed_off' && !msg.filePlaceholder));
    const answered = settledHandoff && this._answeredByFile(turnNum, sid, text, attemptId);
    if (msg.status === 'handed_off' && answered) {
      msg.status = 'completed';
      msg.completedByFile = true;
      if (turn?.byStatus?.[sid] === 'handed_off') turn.byStatus[sid] = 'completed';
    } else if (msg.completedByFile && msg.status === 'completed' && !answered) {
      msg.status = 'handed_off';
      delete msg.completedByFile;
      if (turn?.byStatus?.[sid] === 'completed') turn.byStatus[sid] = 'handed_off';
    }
    msg.answer = { state, outcome, at: entry.appliedAt, ...(readError ? {readError} : {}) };
    msg.updatedAt = entry.appliedAt;
    if (turn) (turn.by || (turn.by = {}))[sid] = text;
    if (persist) this._saveState('answer_file_applied', { turnNum, sid, state, outcome });
    return true;
  }

  patchTurnResult(turnNum, sid, {
    text,
    status,
    thinkSec,
    tokens,
    memberId,
    speaker,
    sourcePrompt,
    statusReason,
    attemptId,
    runId,
    providerTurnId,
    failure,
    signalSource,
    finality,
    completedAt,
    beforePublish,
    promptDelivered,
    stillRunning,
  } = {}) {
    if ((runId && this.isRetiredRun(runId)) || !this._ownsAnswerAttempt(turnNum, sid, attemptId)) return null;
    const turn = this.state.turns.find(t => t.n === turnNum);
    const userMsg = this.state.messages.find(m => m && m.role === 'user' && Number(m.turnNum) === Number(turnNum));
    // turns 只在全员结算后创建；进行中/崩溃中断轮次仍有 u{n}，允许先保存可用结果。
    // 连用户消息都不存在才是真正的错误 turn，继续拒绝，避免跨轮误写。
    if (!turn && !userMsg) return null;

    // 重启查档和超时补录可能只拿到原生完成记录，没经过在线回答适配器。
    if (status === 'completed' && finality === 'provider_final' && !failure) {
      failure = assistantLimitRefusal(text);
      if (failure) { status = 'errored'; statusReason = failure.code; }
    }
    const pending = !turn;
    const by = pending ? {} : (turn.by = turn.by || {});
    const byStatus = pending ? {} : (turn.byStatus = turn.byStatus || {});
    const thinkSecBy = pending ? {} : (turn.thinkSecBy = turn.thinkSecBy || {});
    const tokensBy = pending ? {} : (turn.tokensBy = turn.tokensBy || {});
    const attemptIdBy = pending ? {} : (turn.attemptIdBy = turn.attemptIdBy || {});
    const providerTurnIdBy = pending ? {} : (turn.providerTurnIdBy = turn.providerTurnIdBy || {});
    const failureBy = pending ? {} : (turn.failureBy = turn.failureBy || {});
    const wroteNative = this._writeSettledAnswer(turnNum, sid, text, status, attemptId, beforePublish, { stillRunning });
    let msg = this.state.messages.find(m => m && Number(m.turnNum) === Number(turnNum)
      && m.role === 'assistant' && m.sid === sid && !m.supplementReply && !isProgressUpdateMessage(m));
    if (status === 'handed_off' && !String(text || '').trim()
        && msg?.status === 'completed' && msg.finality === 'provider_final'
        && msg.attemptId === attemptId && String(msg.content || '').trim()) return msg;
    if (pending && msg) {
      if (msg.content && String(msg.content).trim()) by[sid] = msg.content;
      if (msg.status) byStatus[sid] = msg.status;
      if (typeof msg.thinkSec === 'number') thinkSecBy[sid] = msg.thinkSec;
      if (typeof msg.tokens === 'number') tokensBy[sid] = msg.tokens;
    }

    // 任意终态只要带非空文本就先保住正文；errored + partial text 也比丢结果更有价值。
    // 登记了回答文件的成员，正文只来自文件（applyAnswerFile）。
    const _writeContent = !!(text && String(text).trim().length) && !this.answerFileFor(turnNum, sid);
    const _prevPatchStatus = byStatus[sid];
    const _hasManualResult = _prevPatchStatus === 'manual_extracted'
      && !!(by[sid] && String(by[sid]).trim().length);
    const _incomingStatus = status || 'completed';
    const _incomingIsManual = _incomingStatus === 'manual_extracted';
    const _acceptIncomingContent = _writeContent && (!_hasManualResult || _incomingIsManual);
    if (_acceptIncomingContent) by[sid] = text;
    const _handoffAnswered = _incomingStatus === 'handed_off' && this._answeredByFile(turnNum, sid, msg?.content, attemptId);
    const _finalStatus = (_hasManualResult && !_incomingIsManual)
      ? 'manual_extracted'
      : (_handoffAnswered ? 'completed' : _incomingStatus);
    byStatus[sid] = _finalStatus;
    if (attemptId) attemptIdBy[sid] = String(attemptId);
    if (providerTurnId) providerTurnIdBy[sid] = String(providerTurnId);
    if (failure && typeof failure === 'object') failureBy[sid] = _clone(failure);
    else if (_finalStatus !== 'errored') delete failureBy[sid];
    if (typeof thinkSec === 'number') thinkSecBy[sid] = thinkSec;
    if (tokens && typeof tokens.total === 'number') tokensBy[sid] = tokens.total;
    const patchedAt = Date.now();
    if (turn) turn.lastPatchedAt = patchedAt;

    if (!msg) {
      const stableMemberId = memberId || sid.slice(0, 8);
      msg = this._appendMessage({
        id: `a${turnNum}-${stableMemberId}`,
        turnNum,
        role: 'assistant',
        sid,
        memberId: memberId || sid,
        speaker: speaker || 'AI',
        content: by[sid] || '',
        status: _finalStatus,
        ...(runId ? { runId } : {}),
        ...(attemptId ? { attemptId: String(attemptId) } : {}),
        ...(providerTurnId ? { providerTurnId: String(providerTurnId) } : {}),
        ...(failure ? { failure: _clone(failure) } : {}),
        ...(finality ? { finality } : {}),
        ...(signalSource ? { signalSource } : {}),
        ...(sourcePrompt ? { sourcePrompt } : {}),
      }, turnNum);
    } else {
      if (_acceptIncomingContent) msg.content = text;
      msg.status = _finalStatus;
      delete msg.filePlaceholder;
      if (_handoffAnswered) msg.completedByFile = true;
      else delete msg.completedByFile;
      if (memberId) msg.memberId = memberId;
      if (speaker) msg.speaker = speaker;
      if (sourcePrompt && !msg.sourcePrompt) msg.sourcePrompt = sourcePrompt;
      if (runId) msg.runId = runId;
      if (attemptId) msg.attemptId = String(attemptId);
      if (providerTurnId) msg.providerTurnId = String(providerTurnId);
      if (failure) msg.failure = _clone(failure);
      else if (_finalStatus !== 'errored') delete msg.failure;
      if ((_acceptIncomingContent || wroteNative) && finality) msg.finality = finality;
      if ((_acceptIncomingContent || wroteNative) && signalSource) msg.signalSource = signalSource;
    }
    msg.patchedAt = patchedAt;
    if (typeof thinkSec === 'number') msg.thinkSec = thinkSec;
    if (tokens && typeof tokens.total === 'number') msg.tokens = tokens.total;
    if (_finalStatus === 'errored' && (failure || statusReason)) msg.statusReason = String((failure && failure.code) || statusReason);
    else if (_finalStatus !== 'errored') delete msg.statusReason;
    if (_finalStatus === 'interrupted' && statusReason) msg.stopReason = String(statusReason);
    else if (_finalStatus !== 'interrupted') delete msg.stopReason;

    if (attemptId) {
      const attempt = this.state.attempts?.[attemptId];
      if (attempt && userMsg && promptDelivered === true && ['completed', 'manual_extracted'].includes(_finalStatus)) {
        const deliveredIdx = this.state.messages.indexOf(userMsg);
        const deliveredSeq = Number.isInteger(userMsg.seq) ? userMsg.seq : deliveredIdx + 1;
        if (deliveredSeq > (this.state.lastDeliveredSeq[sid] ?? 0)) {
          this.state.lastDeliveredSeq[sid] = deliveredSeq;
          this.state.lastDeliveredIdx[sid] = deliveredIdx;
          this._commitGroupContext(sid, attempt);
        }
      }
      const verifiedUnsentAfterRestart = failure?.code === 'restart_queued_not_sent' && promptDelivered === false
        && this.state.attempts?.[attemptId]?.failure?.restartInterrupted === true;
      this.settleAttempt(attemptId, {
        // 尝试记录仍按「文件交接」结算：只改用户看到的消息状态，不改派发协议
        status: _handoffAnswered ? 'handed_off' : _finalStatus,
        text,
        providerTurnId,
        failure,
        reason: (failure && failure.code) || statusReason,
        signalSource,
        finality,
        completedAt,
        promptDelivered,
      }, { persist: false, allowTerminalPatch: _incomingIsManual || finality === 'provider_final' || verifiedUnsentAfterRestart });
    }

    this._saveState('attempt_result_persisted', {
      attemptId, runId, turnNum, sid, memberId, status: _finalStatus,
      providerTurnId, failure, source: signalSource,
    });
    if (turn) return _clone(turn);
    return _clone({
      n: turnNum,
      inProgress: true,
      userInput: userMsg.content || '',
      by,
      byStatus,
      thinkSecBy,
      tokensBy,
      attemptIdBy,
      providerTurnIdBy,
      failureBy,
      lastPatchedAt: patchedAt,
    });
  }

  searchRaw(query, limit = 20) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return [];
    return this.state.messages
      .filter(m => String(m.content || '').toLowerCase().includes(q))
      .slice(-Math.max(1, limit))
      .map(m => ({
        id: m.id,
        anchor: m.anchor,
        speaker: m.speaker,
        turnNum: m.turnNum,
        snippet: String(m.content || '').replace(/\s+/g, ' ').trim(),
      }));
  }

  readRaw(messageId) {
    const id = String(messageId || '').trim();
    return this.state.messages.find(m => m.id === id || m.anchor === id) || null;
  }
}

const _cache = new Map();

function getOrchestrator(hubDataDir, meetingId) {
  const key = `${hubDataDir}::${meetingId}`;
  if (!_cache.has(key)) _cache.set(key, new GroupChatOrchestrator(hubDataDir, meetingId));
  return _cache.get(key);
}

// 删群进回收站前写完这个群攒着的内容；写不进去就抛出，由调用方中止删除。
function flushPendingSave(hubDataDir, meetingId) { _cache.get(`${hubDataDir}::${meetingId}`)?.flushPendingSave(); }

// 退出 Hub 前把各群攒着的内容写完：一个群写不进去不影响其他群，隔 200 毫秒再试，共 3 次，仍失败才报出。
async function flushPendingSaves() {
  for (let attempt = 1; ; attempt++) {
    const errors = [];
    for (const orch of _cache.values()) { try { orch.flushPendingSave(); } catch (error) { errors.push(error); } }
    if (!errors.length) return;
    if (attempt >= 3) throw errors[0];
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}

module.exports = {
  getOrchestrator,
  flushPendingSave,
  flushPendingSaves,
  groupChatStatePath,
  cleanup,
  rawMessageAnchor,
  buildSystemPromptText,
  normalizeDispatchMeta,
  wasPromptDelivered,
  _private: {
    buildRosterBlock,
    buildRosterChangeLine,
    normalizeRoster,
    HISTORY_INLINE_BUDGET,
    SINGLE_MESSAGE_INLINE_LIMIT,
    buildSystemPromptText,
    normalizeDispatchMeta,
    GroupChatOrchestrator,
    resetCache: () => _cache.clear(),
  },
};
