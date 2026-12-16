'use strict';
//
// 设计第 2.3 节 + 修订 1 第 2 条 + 修订 2 第 3 条（游标对账）：
//   - 存储 <HubData>/channel-outbox/<sessionId>.json，每次原子写（临时文件 + rename）。
//   - 条目：{id, text, source, createdAt, state, replayCount, cursor, sentAt, hash}
//       state：pending（没发出）| sent（发出了，待核对）| unsure（核对不出，等人判断）| confirmed
//   - 发出前记下会话记录游标（adapter.transcriptCursor）；只有「游标之后、且时间不早于发出时刻」出现
//     文本匹配的 user 条目才算确认。哈希用实际发出的文字（群聊包装后的那份）。
//   - 自动补发的前提：来源进程树已确认全部退出，且游标之后没有这句话；只补发 1 次，replayCount 持久化。
//   - 来源还活着或判断不了：标 unsure，由对话流③卡「这句话可能没送到」交给用户「重发 / 不发」。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { renameSync } = require('../fs-rename-retry');

const SOURCES = new Set(['user', 'group', 'auto']);
const MAX_REPLAYS = 1;
// 会话记录时间与 Hub 时钟可能差一点：允许记录时间比发出时刻早这么多毫秒。
const CLOCK_SKEW_MS = 2000;

function normalizeText(text) {
  return String(text ?? '').normalize('NFC').replace(/\r\n?/g, '\n').replace(/[ \t ]+/g, ' ')
    .split('\n').map(line => line.trim()).join('\n').replace(/\n{2,}/g, '\n').trim();
}
function textHash(text) {
  return crypto.createHash('sha256').update(normalizeText(text)).digest('hex').slice(0, 32);
}

// 修订 4 第 4 条：待发箱保存完整 payload（附件引用、clientSubmissionId、群聊 / 组队来源 ID 等）。
// 只留可序列化的数据：函数（shouldWrite 等回调）、Symbol 键不能落盘，放行时由调用方的当前状态重新判断。
// 活句柄（带方法 / Promise 的回执、观察器）序列化后只剩死字段：放行时被当成回执用会少 dispose()/wait()
// 而抛 TypeError（「turnStart.dispose is not a function」），还会读到过时的 started/resolved。
// 放行时 sendToPty 自己另起观察器，不需要这两个。
const LIVE_HANDLE_KEYS = new Set(['submissionReceipt', 'localCommandObserver']);
function serializablePayload(options) {
  if (!options || typeof options !== 'object') return null;
  const out = {};
  for (const [k, v] of Object.entries(options)) {
    if (LIVE_HANDLE_KEYS.has(k)) continue;
    if (typeof v === 'function' || typeof v === 'symbol' || v === undefined) continue;
    try { out[k] = JSON.parse(JSON.stringify(v)); } catch {}
  }
  return Object.keys(out).length ? out : null;
}

// Windows 上杀毒、索引会短暂占用文件：读、删遇到这几种错误稍等重试（与 fs-rename-retry 同一口径）。
const BUSY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const IO_RETRIES = 5;
const IO_DELAY_MS = 50;
const sleepCell = new Int32Array(new SharedArrayBuffer(4));
function retryBusy(fn, { retries = IO_RETRIES, delayMs = IO_DELAY_MS } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try { return fn(); }
    catch (error) {
      if (!error || !BUSY_CODES.has(error.code) || attempt >= retries) throw error;
      Atomics.wait(sleepCell, 0, 0, delayMs);
    }
  }
}

function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, data, 'utf8');
    renameSync(tmp, file, { retries: 5, delayMs: 50 });
  } catch (error) { try { fs.unlinkSync(tmp); } catch {} throw error; }
}

function safeId(sessionId) {
  const id = String(sessionId || '');
  if (!/^[a-zA-Z0-9_-]{1,200}$/.test(id)) throw new Error('会话 ID 无效');
  return id;
}

const live = e => e.state !== 'confirmed' && e.state !== 'dropped';

class Outbox {
  constructor({ directory, sessionId, now = Date.now } = {}) {
    if (!directory) throw new Error('Outbox 需要 directory');
    this.sessionId = safeId(sessionId);
    this.file = path.join(directory, this.sessionId + '.json');
    this.now = now;
    this.entries = this._load();
  }

  _load() {
    let text;
    try { text = retryBusy(() => fs.readFileSync(this.file, 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') return [];
      // 读不出来（被占用、没权限等）不是文件坏了：抛给调用方，不清空、不改名，原文件留着下次再读。
      throw Object.assign(new Error('待发箱暂时读不出来：' + error.message), { code: error.code || 'OUTBOX_READ', cause: error });
    }
    let raw;
    try { raw = JSON.parse(text); }
    catch (error) {
      // 只有内容确实解析不了才按损坏处理：改名留证，从空开始，并把原因交给调用方记日志。
      try { fs.renameSync(this.file, this.file + '.corrupt-' + Date.now()); } catch {}
      this.loadError = error.message;
      return [];
    }
    // 旧版本落盘的待发箱可能带着活句柄的死字段（submissionReceipt 等），读回时同样剥掉，回放不再拿它当回执。
    return Array.isArray(raw?.entries) ? raw.entries.filter(e => e && typeof e.id === 'string' && typeof e.text === 'string')
      .map(e => (e.payload && typeof e.payload === 'object' ? { ...e, payload: serializablePayload(e.payload) || undefined } : e)) : [];
  }

  // 先在副本上改、写盘成功后才替换内存：写盘失败时内存与磁盘一致（调用方看到的仍是改之前的状态）。
  _mutate(fn) {
    const next = this.entries.map(e => ({ ...e }));
    const result = fn(next);
    if (result === false) return false;
    const kept = next.filter(live);
    this._write(kept);
    this.entries = kept;
    return result;
  }

  _write(entries) {
    if (!entries.length) {
      try { retryBusy(() => fs.unlinkSync(this.file)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      return;
    }
    writeAtomic(this.file, JSON.stringify({ sessionId: this.sessionId, entries }, null, 2));
  }

  list() { return this.entries.map(e => ({ ...e })); }
  /** 还没核对完的条数（pending + sent + unsure）。 */
  pendingCount() { return this.entries.length; }
  /** 真正在等投递的条数（pending）：界面「待发 / 排队 N 条」只认这个口径；已发出在途（sent）、等人判断（unsure）不算。 */
  waitingCount() { return this.entries.filter(e => e.state === 'pending').length; }
  /** 已发出、还没在会话记录里核对到的条数（sent）。 */
  inFlightCount() { return this.entries.filter(e => e.state === 'sent').length; }
  unsure() { return this.entries.filter(e => e.state === 'unsure').map(e => ({ ...e })); }

  /**
   * 新建条目。extra.sent = {cursor}：建条目与「已发出」一次落盘（直接发送用）——落盘失败就什么都没留下，
   * 调用方不得投递；落盘成功才投递，崩溃重启后看到的是「已发待核对」，按会话记录核对，不会当成没发过再发一次。
   */
  add(text, source = 'user', extra = {}) {
    if (typeof text !== 'string' || !text.trim()) throw new Error('待发内容为空');
    const sent = extra.sent && typeof extra.sent === 'object';
    const entry = {
      id: extra.id || crypto.randomUUID(), text, source: SOURCES.has(source) ? source : 'auto',
      createdAt: this.now(), state: sent ? 'sent' : 'pending', replayCount: 0, hash: textHash(text),
      ...(sent ? { cursor: extra.sent.cursor === undefined ? null : extra.sent.cursor, sentAt: this.now() } : {}),
      ...(extra.clientSubmissionId ? { clientSubmissionId: String(extra.clientSubmissionId).slice(0, 160) } : {}),
      ...(serializablePayload(extra.payload) ? { payload: serializablePayload(extra.payload) } : {}),
    };
    this._mutate(next => { next.push(entry); return true; });
    return { ...entry };
  }

  get(id) { const e = this.entries.find(x => x.id === id); return e ? { ...e } : null; }

  /**
   * 发出前登记。
   * @param {string} id
   * @param {{cursor?:any, text?:string, replay?:boolean}} [o]  cursor：发出那一刻的会话记录游标（拿不到为 undefined）；
   *   text：实际发出的文字（包装后），用它算哈希；replay=true 计一次补发。
   */
  markSent(id, { cursor, text, replay = false } = {}) {
    return this._mutate(next => {
      const e = next.find(x => x.id === id);
      if (!e) return false;
      if (replay || e.replayDue) e.replayCount = (e.replayCount || 0) + 1;
      delete e.replayDue;
      if (typeof text === 'string' && text) { e.sentText = text; e.hash = textHash(text); }
      e.cursor = cursor === undefined ? null : cursor;
      e.state = 'sent'; e.sentAt = this.now();
      return true;
    });
  }
  /** 核对后确认没落盘、且允许自动补发：退回 pending 并记下「这次是补发」（落盘，崩溃后不会当成新话）。 */
  markReplayDue(id) {
    return this._mutate(next => {
      const e = next.find(x => x.id === id);
      if (!e || e.state !== 'sent') return false;
      e.state = 'pending'; e.replayDue = true;
      return true;
    });
  }
  /** 补记投递回执里的原生证据（userMessageId 等），供之后一对一确认。 */
  note(id, fields = {}) {
    return this._mutate(next => {
      const e = next.find(x => x.id === id);
      if (!e) return false;
      for (const k of ['userMessageId']) if (fields[k]) e[k] = String(fields[k]);
      if (fields.clientSubmissionId && !e.clientSubmissionId) e.clientSubmissionId = String(fields.clientSubmissionId);
      // W-B：交回失败后把卡片排队的话改为送进终端（payload.viewOrigin 改 terminal）。
      if (fields.payload && typeof fields.payload === 'object') e.payload = { ...(e.payload || {}), ...fields.payload };
      return true;
    });
  }
  markConfirmed(id) { return this._set(id, 'confirmed'); }
  markUnsure(id, { why = null } = {}) {
    return this._mutate(next => {
      const e = next.find(x => x.id === id);
      if (!e) return false;
      if (why) e.unsureWhy = String(why);
      e.state = 'unsure';
      return true;
    });
  }
  drop(id) { return this._set(id, 'dropped'); }
  /** 明确没发出（notSent）：退回 pending，不计补发次数。 */
  markNotSent(id, { replay = false } = {}) {
    return this._mutate(next => {
      const e = next.find(x => x.id === id);
      if (!e || e.state !== 'sent') return false;
      e.state = 'pending';
      if (replay && e.replayCount > 0) e.replayCount -= 1;
      return true;
    });
  }
  /** 用户在③卡点「重发」：回到 pending，由下一次放行发出（用户亲手决定，不受补发上限限制）。 */
  requeue(id) {
    return this._mutate(next => {
      const e = next.find(x => x.id === id);
      if (!e || e.state !== 'unsure') return false;
      e.state = 'pending'; e.userRequeued = true;
      return true;
    });
  }
  remove(id) {
    if (!this.entries.some(x => x.id === id)) return false;
    return this._mutate(next => { next.splice(next.findIndex(x => x.id === id), 1); return true; });
  }
  _set(id, state) {
    return this._mutate(next => {
      const e = next.find(x => x.id === id);
      if (!e) return false;
      e.state = state;
      return true;
    });
  }

  /**
   * 判断一条已发出的条目在会话记录里是否落盘。
   * @param {object} e  条目
   * @param {Array<{text:string, at?:number}>|null} userEntriesAfterCursor  游标之后的 user 条目；null = 读不到
   * @param {Set<object>} [used]  同一批里已被别的条目抵扣的记录
   * @returns {'confirmed'|'missing'|'unknown'}
   */
  static judge(e, userEntriesAfterCursor, used = new Set(), { cleanText = null } = {}) {
    if (!Array.isArray(userEntriesAfterCursor) || e.cursor == null) return 'unknown';
    const sentAt = Number(e.sentAt) || 0;
    const fresh = u => !used.has(evidenceKey(u)) && (!Number.isFinite(Number(u.at)) || !u.at || Number(u.at) >= sentAt - CLOCK_SKEW_MS);
    // 修订 3 B2 / 修订 4 第 7 条：先按原生消息 id，再按 clientSubmissionId，最后按剥掉 Hub 包装块的净文本。
    let hit = e.userMessageId ? userEntriesAfterCursor.find(u => fresh(u) && u.id && String(u.id) === e.userMessageId) : null;
    if (!hit && e.clientSubmissionId) hit = userEntriesAfterCursor.find(u => fresh(u) && u.clientSubmissionId && u.clientSubmissionId === e.clientSubmissionId);
    // 文字兜底不认「明确属于别的提交」的记录（记录带着另一个提交号）：同一句连发、重发时不互相顶替。
    const otherSubmission = u => !!(u.clientSubmissionId && e.clientSubmissionId && u.clientSubmissionId !== e.clientSubmissionId);
    if (!hit) hit = userEntriesAfterCursor.find(u => fresh(u) && !otherSubmission(u) && textMatches(u.text, e, cleanText));
    if (hit) { used.add(evidenceKey(hit)); return 'confirmed'; }
    return 'missing';
  }
}

// 同一条记录在不同游标下读出来是不同对象：用 id（没有就用位置 + 文字）认出是同一条证据。
function evidenceKey(u) {
  if (u && u.id) return 'id:' + u.id;
  return 'pos:' + (u?.pos ?? '') + ':' + (u?.at ?? '') + ':' + textHash(u?.text);
}

// Hub 发出前会在正文前面加包装块（通用规则、工作区规则、梦境索引、粘贴外壳），会话记录里的 user 文本可能带着它们。
// 子包不认识 Hub 的包装格式：由调用方传入 cleanText（Hub 里是 synthetic-user-filter.splitHubEnvelopes）剥掉后再比。
function textMatches(recordText, e, cleanText = null) {
  const candidates = [recordText];
  if (typeof cleanText === 'function') { try { candidates.push(cleanText(recordText)); } catch {} }
  const own = normalizeText(e.sentText || e.text);
  const ownRaw = normalizeText(e.text);
  return candidates.some(c => {
    const rec = normalizeText(c);
    return !!rec && (textHash(rec) === e.hash || rec === own || rec === ownRaw);
  });
}

/**
 *
 * 待发箱里的哈希按基础正文算，文字对不上不代表没送到；补发会让成员收到两遍。交给人（结果不明卡 + 群聊卡片的重试）判断。
 * 精确身份（userMessageId / clientSubmissionId）能对上的照常确认。
 */
function autoReplayAllowed(e) { return e?.source !== 'group'; }

module.exports = { Outbox, normalizeText, textHash, textMatches, autoReplayAllowed, serializablePayload, MAX_REPLAYS, CLOCK_SKEW_MS };
