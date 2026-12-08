'use strict';
// 团队 tab v2：队友来访会话执行器。
// 按分身配置起（或接着用）一个真实会话，送进带来源前缀的提问，等这一轮结束取最终回复。
// - 新建走 sessionOperations.createSession（与 hub 命令、委托任务同一条），后台打开不抢焦点；purpose 固定为 teammate-visitor，
//   hub 命令行据此拒绝它（core/hub-cli/service.js），CodeAgent 启动时也不附加本机聊天记录目录（core/session-manager.js）。
// - 发话走 session:send-prompt 提交闭环；判定答完 = 不在回合中，且最后一条完成回复换成了新的（与 hub --watch 同口径）。
const crypto = require('node:crypto');

const POLL_MS = 1500;
const TURN_TIMEOUT_MS = 2 * 3600 * 1000;
const BUSY_WAIT_MS = 30 * 60 * 1000;
const PURPOSE = 'teammate-visitor';

// 会话落盘的权限档（live 会话在 info 里，休眠会话在元数据顶层）；取不到返回空串。
function accessOf(s) { const v = s && ((s.info && s.info.visitorAccess) || s.visitorAccess); return v === 'readonly' || v === 'full' ? v : ''; }
// 会话启动时记下的分身配置指纹（权限档 + 真实目录 + 种类）。
function fpOf(s) { return String((s && ((s.info && s.info.visitorFp) || s.visitorFp)) || ''); }

function createVisitorRunner({ createSession, sendPrompt, getSession, getSessionMetadata = () => null, resumeSession, isAgentTurnActive, lastFinal, closeSession = null, onCreated = () => {},
  // 重启续答认领：(sessionId, needle) => { state: answered|pending|ambiguous|missing|unreadable, text }（core/teammates/answer-after.js）
  answerAfter = null,
  // 作答过程（2026-12-08）：读来访会话最近几轮的结构化记录（与卡片同一套解析），交给 onProgress 推给提问方。
  readTurns = null,
  pollMs = POLL_MS, turnTimeoutMs = TURN_TIMEOUT_MS, sleep = ms => new Promise(r => setTimeout(r, ms)), now = Date.now } = {}) {
  async function ensureSession({ sessionId, avatar, title, isRevoked = () => false }) {
    // 复用前核对：会话落盘的权限档必须与分身当前权限档一致，不一致（含取不到）就新起（审核第九轮③）。
    if (sessionId && isRevoked(sessionId)) sessionId = '';
    if (sessionId) { const s = getSession(sessionId) || getSessionMetadata(sessionId); if (accessOf(s) !== avatar.access || (avatar.fp && fpOf(s) !== avatar.fp)) sessionId = ''; }
    if (sessionId && getSession(sessionId)) return sessionId;
    if (sessionId && resumeSession) {
      try { await resumeSession(sessionId); } catch { /* 恢复不了就新建 */ }
      if (getSession(sessionId)) return sessionId;
    }
    const kind = String(avatar.kind || 'codeagent');
    // 权限档（规格修订 5）：只读档不带任何启动参数，由 session-manager 按 visitorAccess 挂只读守卫；挂不上会抛错，这里不兜底。
    if (!['readonly', 'full'].includes(avatar.access)) throw new Error('分身权限配置无效，没有起会话');
    const base = avatar.access === 'readonly' ? {} : (avatar.opts || {});
    const opts = { ...base, cwd: avatar.cwd || undefined, title, workspaceLabel: title, openInBackground: true, purpose: PURPOSE, visitorAccess: avatar.access, ...(avatar.fp ? { visitorFp: avatar.fp } : {}),
      modelCreationContext: '队友来访' };
    const created = await createSession(kind, opts);
    if (!created || !created.id) throw new Error('没能为队友起会话');
    try { await onCreated(created.id, { title }); } catch { /* 放进目录失败不影响作答 */ }
    return created.id;
  }

  async function run({ sessionId, avatar, title, prompt, onSession, onSent, onProgress = null, resume = null, currentFp = null, isRevoked = () => false, isDone = () => false }) {
    // 重启续答：提问已写进这个会话时——停机前已答完就直接取那条回复；会话还开着就只等新回复，不重复发；
    // 会话是随 Hub 重启被关掉、那一轮被打断的，恢复后重发一次（回合没答完就不存在重复作答）。
    const alive = !!(resume && sessionId && getSession(sessionId));
    // 重启续答认领（审核第十三轮）：先核对权限档、指纹、撤销，不通过就不认领；再在落盘的会话记录里找到带本问编号的那条提问，
    // 只认紧跟其后的最终回复。证明不了就不猜：给发问方明确失败、不自动重答（避免重复），也不带出别的回复。
    // 只有「找到本问、其后什么都没有」（这一轮被打断）才接着等或重发一次。
    if (resume && sessionId) {
      const unconfirmed = () => Object.assign(new Error('对方 Hub 重启，这一问没能确认答完，请重新提问'), { code: 'RESTART_UNCONFIRMED' });
      const meta = getSession(sessionId) || getSessionMetadata(sessionId);
      if (isRevoked(sessionId) || accessOf(meta) !== avatar.access || (avatar.fp && fpOf(meta) !== avatar.fp)) throw unconfirmed();
      let found = { state: 'unreadable' };
      try { if (answerAfter) found = answerAfter(sessionId, resume.needle || '') || found; } catch { /* 读不了按无法确认 */ }
      if (found.state === 'answered') { if (onSession) onSession(sessionId); return { sessionId, text: String(found.text || '') }; }
      if (found.state !== 'pending') throw unconfirmed();
    }
    const sid = await ensureSession({ sessionId, avatar, title, isRevoked });
    if (onSession) onSession(sid);
    if (resume && sid === sessionId && sessionId && alive) return waitReply(sid, resume.baseline || null, onProgress);
    // 本机用户正好在这个来访会话里打字或上一轮还没完：等它空闲再送，不打断。
    const busyEnd = now() + BUSY_WAIT_MS;
    while (isAgentTurnActive(sid) && now() < busyEnd) await sleep(pollMs);
    const baseline = lastFinal(sid)?.id || null;
    // 写入前最后一步：等空闲期间分身被改过（权限、目录、种类），就不往按旧配置起的会话里写，交回接待方改走新会话。
    // 提交前最后一关：会话没被撤销、分身指纹仍等于起会话时的那个。这里先查一次，发送层在真正按下回车前再查一次（shouldSubmit）。
    const stillValid = () => !isDone() && !isRevoked(sid) && (!currentFp || !avatar.fp || currentFp() === avatar.fp);
    const changedErr = () => (isDone() ? Object.assign(new Error('这条来问已经答完'), { code: 'ALREADY_DONE' }) : Object.assign(new Error('分身配置已改，改到新会话重新作答'), { code: 'AVATAR_CHANGED' }));
    if (!stillValid()) throw changedErr();
    const receipt = await sendPrompt(sid, prompt, crypto.randomUUID(), { shouldSubmit: stillValid });
    if (receipt && (receipt.stopped || receipt.notSent) && !stillValid()) throw changedErr();
    if (!receipt || receipt.notSent || (receipt.ok === false && !receipt.unconfirmed && receipt.sendStatus !== 'stuck')) {
      throw new Error((receipt && (receipt.message || receipt.error)) || '提问没有送进来访会话');
    }
    if (onSent) onSent(baseline);
    return waitReply(sid, baseline, onProgress);
  }
  // 读一次过程交给回调；读不了或回调出错都不影响作答。
  async function pushProgress(sid, onProgress, final = false) {
    if (!onProgress || !readTurns) return;
    if (!final && typeof onProgress.ready === 'function' && !onProgress.ready()) return; // 发不了（限流、退避、在路上）就不解析
    try { const r = await readTurns(sid); await onProgress((r && r.turns) || [], { final }); } catch { /* 过程只是附带信息 */ }
  }
  async function waitReply(sid, baseline, onProgress = null) {
    const end = now() + turnTimeoutMs;
    while (now() < end) {
      await sleep(pollMs);
      if (!getSession(sid)) throw new Error('来访会话被关闭，这一轮没答完');
      if (isAgentTurnActive(sid)) { await pushProgress(sid, onProgress); continue; }
      const last = lastFinal(sid);
      if (last && last.id && last.id !== baseline) { await pushProgress(sid, onProgress, true); return { sessionId: sid, text: String(last.text || '') }; }
    }
    // 超时：先停掉这个来访会话的 CLI，确认停了再交出并发名额（审核第九轮 G）；停不掉就把「等它停下」交给调用方。
    const err = new Error('来访会话 2 小时没答完，已停止');
    if (closeSession) {
      try { await closeSession(sid); }
      catch (e) {
        err.message = '来访会话 2 小时没答完，停止时出错：' + (e && e.message);
        err.whenStopped = (async () => { for (let i = 0; i < 360 && getSession(sid); i++) await sleep(5000); })();
      }
    }
    throw err;
  }
  return { run, PURPOSE };
}

module.exports = { createVisitorRunner, PURPOSE, accessOf, fpOf };
