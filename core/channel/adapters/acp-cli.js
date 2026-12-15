'use strict';
// 「官方 ACP + 真实终端」一族（core/acp-cli-families.js：opencode 等）的通用交接适配器：冷接，每会话独占进程。
// 合同：core/channel/registry.js 文件头。
//
// 结构化侧 = 该 CLI 的 `acp` 子命令，由通用 AcpSession 驱动（卡片：工具卡、权限确认、停止、会话中切权限）；
// 终端侧 = 该 CLI 自己的 TUI（各家的终端会话类，如 OpencodeCliSession）。两侧共用 CLI 自己的会话存储，会话 id（info.acpSid）相同。
// - 去终端：停卡片进程（按进程树，进程独占）→ 宿主按记录以终端恢复同一 id；
// - 回卡片：停终端进程 → 宿主以卡片恢复（AcpSession 用 session/load 接回同一 id）。
// 起停都走宿主的 relaunch / stopCurrent（session-manager 的「休眠 → 恢复」管线），这里只核对接回的是不是原会话。
// 待发箱核对：两侧的用户原话都从句柄读（卡片读 AcpSession 历史，终端读各家会话类的 records）；读不到时 complete:false，不自动补发。

const FAMILIES = require('../../acp-cli-families');

// 两头都是冷启：和 CLI 握手上限（opencode 120 秒）对齐再留余量，整机满载时实测新建 83 秒、开终端 41 秒（审查 P2-2）。
const PTY_READY_TIMEOUT_MS = 150_000;
const STRUCTURED_READY_TIMEOUT_MS = 150_000;

// 卡片句柄 = AcpSession（有 respond / interrupt / history）；终端句柄 = 其他（各家终端会话类）。
// 不靠 info.runtimeBackend 区分：provider CLI 的终端会话也记成 'acp'（会话记录、恢复复用同一套 acpSid 管道）。
function isCardHandle(handle) {
  if (!handle || typeof handle !== 'object') return false;
  try { if (handle instanceof require('../../acp-session').AcpSession) return true; } catch {}
  return false;
}
function cardOf(ctx) {
  for (const h of [ctx?.structured, ctx?.handle]) if (isCardHandle(h)) return h;
  return null;
}
function terminalOf(ctx) {
  for (const h of [ctx?.pty, ctx?.handle]) if (h && !isCardHandle(h)) return h;
  return null;
}
const pidOf = handle => { const p = Number(handle?.pid); return p > 0 ? [p] : []; };
// 停下在跑的一轮最多等 4 秒：外层交接给 stopStructured 的总上限是 15 秒，要留够时间给后面的 stopCurrent（审查 P2-4）。
const INTERRUPT_SETTLE_MS = 4_000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function mismatch(family, side) {
  return Object.assign(new Error(`${family.label} ${side}接回的不是原会话`), { code: 'ACP_CLI_SESSION_MISMATCH' });
}

// 用户原话：卡片按 AcpSession 历史（含当前轮），终端按会话类记下的 records（opencode 记 user 消息）。
function userMessagesOf(handle) {
  if (!handle) return null;
  if (isCardHandle(handle)) {
    const out = [];
    let i = 0;
    for (const turn of handle.history?.values?.() || []) {
      // 接回时按 CLI 回放补进卡片的轮次是交接前的旧话（终端侧的 records 里已有），不参与待发箱核对（审查 P2-3）。
      if (turn.importedFrom === 'replay') continue;
      const items = turn.id === handle.active?.turnId ? [...(handle.items?.values?.() || [])] : turn.items || [];
      const user = items.find(item => item.type === 'userMessage');
      if (!user) continue;
      const text = (user.content || []).filter(c => c.type === 'text').map(c => c.text || '').join('\n');
      out.push({ id: user.id || `${turn.id}:user`, text, ts: Number(user.hubStartedAt || turn.hubStartedAt) || 0, clientSubmissionId: user.clientId || null, sourceIndex: i++ });
    }
    return out;
  }
  if (Array.isArray(handle.records)) {
    return handle.records.map((r, i) => ({ id: r.userMessageId || r.id || `cli:${i}`, text: r.text || '', ts: Number(r.createdAt || r.ts) || 0,
      clientSubmissionId: r.submissionId || null, sourceIndex: i }));
  }
  return null;
}

function forFamily(familyName) {
  const family = FAMILIES.familyOf(familyName);
  if (!family) throw new Error('不是 ACP 卡片一族：' + familyName);
  const handlesOf = ctx => [terminalOf(ctx), cardOf(ctx)].filter(Boolean);
  // 原生编号：族可自定（Kimi 同时记在 kimiSid），缺省 acpSid。
  const nativeId = info => (typeof family.nativeId === 'function' ? family.nativeId(info) : info?.acpSid) || null;
  const hooks = {};
  // 终端是 CLI 自己的 TUI（没有 start()）：按屏幕判就绪，遮挡交给控制器按键。
  if (typeof family.terminalReady === 'function') hooks.terminalReady = family.terminalReady;
  if (typeof family.prelude === 'function') hooks.prelude = text => family.prelude(text);
  if (Number.isSafeInteger(family.screenLines)) hooks.screenLines = family.screenLines;
  // 去终端前先停下卡片里在跑的一轮、等它收尾，再按缺省结束卡片进程。
  if (family.interruptBeforeStop === true) hooks.stopStructured = async (ctx, { settleMs = INTERRUPT_SETTLE_MS } = {}) => {
    const card = cardOf(ctx);
    if (!card) return { sourceConfirmedStopped: true, noHandle: true };
    if (card.active) {
      try { await card.interrupt(); } catch (_) {}
      const deadline = Date.now() + settleMs;
      while (card.active && Date.now() < deadline) await sleep(100);
    }
    if (typeof ctx?.stopCurrent === 'function') await ctx.stopCurrent({ timeoutMs: 8000 });
    else { try { card.kill(); } catch (_) {} }
    return { sourceConfirmedStopped: true };
  };
  if (family.precheckHandoff === true) hooks.precheck = (ctx, to) => (typeof ctx?.precheckLaunch === 'function' ? ctx.precheckLaunch(to) : undefined);
  return {
    kind: family.kind, hotAttach: false, sharedHost: false, terminalWritesWhenAttached: false, serverSerialized: false,
    ptyReadyTimeoutMs: PTY_READY_TIMEOUT_MS, structuredReadyTimeoutMs: STRUCTURED_READY_TIMEOUT_MS,
    ...(hooks.prelude ? { prelude: hooks.prelude } : {}),
    ...(hooks.screenLines ? { screenLines: hooks.screenLines } : {}),
    ...(hooks.stopStructured ? { stopStructured: hooks.stopStructured } : {}),
    ...(hooks.precheck ? { precheck: hooks.precheck } : {}),
    nativeId,
    structuredPids(ctx) { return pidOf(cardOf(ctx)); },
    ptyPids(ctx) { return pidOf(terminalOf(ctx)); },
    // 起停沿用缺省（宿主 relaunchStructured / startPty / stopCurrent）：进程独占，按进程树结束即可。
    async ready(ctx, channel) {
      if (channel !== 'structured' && hooks.terminalReady) {
        if (typeof ctx?.waitPtyReady === 'function') return ctx.waitPtyReady({ timeoutMs: PTY_READY_TIMEOUT_MS, isReady: hooks.terminalReady, prelude: null, ...(hooks.screenLines ? { screenLines: hooks.screenLines } : {}) });
        const deadline = Date.now() + PTY_READY_TIMEOUT_MS;
        while (Date.now() < deadline) {
          if (hooks.terminalReady(typeof ctx?.screenText === 'function' ? ctx.screenText(hooks.screenLines ? { lastLines: hooks.screenLines } : undefined) : '')) return;
          await sleep(100);
        }
        throw new Error(`${family.label} 终端还没就绪`);
      }
      const handle = channel === 'structured' ? cardOf(ctx) : terminalOf(ctx);
      if (!handle) throw new Error(channel === 'structured' ? `${family.label} 卡片还没建立` : `${family.label} 终端还没打开`);
      await handle.start();
      if (handle.runtime?.connection && handle.runtime.connection !== 'connected') {
        throw new Error(`${family.label} ${channel === 'structured' ? '卡片' : '终端'}未就绪：` + (handle.runtime?.reason || handle.runtime.connection));
      }
      const id = nativeId(ctx?.info);
      // 族可自定「同一会话」的判法（ZCode：卡片按 ACP 编号接回、交接按 sess_… 记，换成同一个再比）。
      const same = typeof family.sameSession === 'function' ? family.sameSession(id, handle.threadId, ctx?.info) : handle.threadId === id;
      if (id && handle.threadId && !same) throw mismatch(family, channel === 'structured' ? '卡片' : '终端');
    },
    async transcriptCursor(ctx) {
      const counts = {};
      for (const handle of handlesOf(ctx)) counts[isCardHandle(handle) ? 'structured' : 'pty'] = userMessagesOf(handle)?.length || 0;
      return { type: 'acp-cli', family: family.kind, sessionId: nativeId(ctx?.info), at: Date.now(), counts };
    },
    async transcriptTail(ctx, { cursor } = {}) {
      const handles = handlesOf(ctx);
      const lists = handles.map(userMessagesOf);
      if (!handles.length || lists.some(list => list === null)) return { messages: [], complete: false, danglingTool: null };
      // 回卡片时终端轮次没补上（对不上或出错）：卡片侧原话不全，不自动补发（审查 P2-3）。
      const card = cardOf(ctx);
      if (card && ['skipped', 'failed'].includes(card.replayImport?.state)) return { messages: [], complete: false, danglingTool: danglingToolOf(card) };
      const since = Number(cursor?.at) || 0;
      const seen = new Set();
      const messages = [];
      for (const list of lists) for (const m of list) {
        if (m.ts && m.ts < since) continue;
        const key = m.clientSubmissionId || `${m.text}\u0000${Math.round(m.ts / 1000)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        messages.push(m);
      }
      messages.sort((a, b) => a.ts - b.ts);
      return { messages, userTexts: messages.map(m => m.text), complete: true, danglingTool: danglingToolOf(cardOf(ctx)) };
    },
    unsupportedInStructured(text) {
      const t = String(text || '').trim();
      return family.unsupportedInCard instanceof RegExp ? family.unsupportedInCard.test(t) : /^\/(?:login|logout)\b/i.test(t);
    },
  };
}

function danglingToolOf(handle) {
  if (!isCardHandle(handle)) return null;
  const last = [...(handle.history?.values?.() || [])].at(-1);
  if (!last || last.status === 'completed') return null;
  const items = last.id === handle.active?.turnId ? [...(handle.items?.values?.() || [])] : last.items || [];
  const tool = items.filter(item => item.type === 'acpTool' && item.status === 'inProgress').at(-1);
  return tool ? { id: tool.toolCallId || tool.id, name: tool.title || tool.kind || 'tool' } : null;
}

module.exports = { forFamily, isCardHandle, userMessagesOf };
