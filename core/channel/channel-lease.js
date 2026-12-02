'use strict';
//
// 设计修订 2 第 1 条（2026-11-29）：锁分层——
//   - 跨 Hub 互斥继续由 session-open-ownership（open-owners）负责，这里不建库、不做跨进程判断；
//     Hub 重启后用 seed() 接上，新授权的 fence 一定比上次大；
// 加锁顺序：mutex → 停来源 → 释放原生线程锁 → fence+1 → 启目标 → 绑定 PID；释放顺序相反。
//
// 只依赖 node 内置模块，不 require session-manager，便于抽成独立子包。
const { randomUUID } = require('crypto');

const CHANNELS = new Set(['structured', 'pty', 'pty-attached']);

function leaseError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

// 进程内按键串行。fn 可以是同步或异步函数。
class KeyedMutex {
  constructor() { this.tails = new Map(); }
  run(key, fn) {
    const prev = this.tails.get(key) || Promise.resolve();
    const next = prev.then(() => fn());
    const tail = next.catch(() => {});
    this.tails.set(key, tail);
    tail.then(() => { if (this.tails.get(key) === tail) this.tails.delete(key); });
    return next;
  }
}

class ChannelLease {
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.rows = new Map();     // key -> {key, channel, fence, token, holder_pid, holder_birth, updated_at}
    this.highWater = new Map(); // key -> 最大 fence（release 后也不回退）
    this.mutex = new KeyedMutex();
  }

  current(key) { const r = this.rows.get(String(key)); return r ? { ...r } : null; }

  /** 用会话记录里持久化的 fence 接上高水位（Hub 重启、会话恢复时）。 */
  seed(key, fence) {
    key = String(key);
    const f = Number(fence);
    if (Number.isSafeInteger(f) && f > (this.highWater.get(key) || 0)) this.highWater.set(key, f);
  }

  /**
   * 授权写入方。现有记录不是本次移交的来源（fromFence 不等于当前 fence）就拒绝：
   * 同一 Hub 里有记录就说明有写入方还没交出写权。
   * @returns {{key,channel,fence,token}}
   */
  acquire(key, channel, holder = {}, opts = {}) {
    key = String(key || '');
    if (!key) throw leaseError('LEASE_BAD_KEY', '写锁键为空');
    if (!CHANNELS.has(channel)) throw leaseError('LEASE_BAD_CHANNEL', '未知通道：' + channel);
    const old = this.rows.get(key);
    if (old && !opts.force && !(Number.isInteger(opts.fromFence) && opts.fromFence === old.fence)) {
      throw leaseError('LEASE_HELD', `会话正由 ${old.channel} 通道写入`, { holder: { ...old } });
    }
    const fence = Math.max((old?.fence || 0) + 1, (this.highWater.get(key) || 0) + 1);
    const row = { key, channel, fence, token: randomUUID(), holder_pid: holder.pid ?? null, holder_birth: holder.birth ?? null, updated_at: this.now() };
    this.rows.set(key, row);
    this.highWater.set(key, fence);
    return { key, channel, fence, token: row.token };
  }

  acquireSerial(key, channel, holder, opts) {
    return this.mutex.run(String(key), () => this.acquire(key, channel, holder, opts));
  }

  bindHolder(key, fence, holder = {}) {
    const row = this.rows.get(String(key));
    if (!row || row.fence !== fence) return false;
    row.holder_pid = holder.pid ?? null; row.holder_birth = holder.birth ?? null; row.updated_at = this.now();
    return true;
  }

  /** 只有 fence 匹配才删除。 */
  release(key, fence) {
    const row = this.rows.get(String(key));
    if (!row || row.fence !== fence) return false;
    this.rows.delete(String(key));
    return true;
  }

  /**
   * 原生 id 换绑（/clear、conversation_reset、原生 id 首次绑定）：记录挪到新键，并按新旧两键的最大 fence 换代
   * （新键上可能有更早的写入方用过更大的 fence，原样搬过去会让旧 fence 复活）。
   * @returns {number|false} 新 fence（调用方须落盘）；旧记录不匹配返回 false
   */
  rekey(oldKey, newKey, fence) {
    oldKey = String(oldKey); newKey = String(newKey || '');
    if (!newKey || oldKey === newKey) return this.check(oldKey, null, fence) ? fence : false;
    const row = this.rows.get(oldKey);
    if (!row || row.fence !== fence) return false;
    if (this.rows.has(newKey)) throw leaseError('LEASE_HELD', '新会话 id 已被别的写入方持有', { holder: this.current(newKey) });
    const next = Math.max(row.fence, this.highWater.get(oldKey) || 0, this.highWater.get(newKey) || 0) + 1;
    this.rows.delete(oldKey);
    row.key = newKey; row.fence = next; row.token = randomUUID(); row.updated_at = this.now();
    this.rows.set(newKey, row);
    this.highWater.set(newKey, next);
    this.highWater.set(oldKey, Math.max(this.highWater.get(oldKey) || 0, next));
    return next;
  }

  /** 写入闸门：当前 fence 是否仍属于 channel（channel 传 null 时只比 fence）。 */
  check(key, channel, fence) {
    const row = this.rows.get(String(key));
    if (!row || row.fence !== fence) return false;
    return channel == null || row.channel === channel;
  }

  close() { this.rows.clear(); }
}

module.exports = { ChannelLease, KeyedMutex, CHANNELS };
