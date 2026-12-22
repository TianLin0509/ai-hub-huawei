'use strict';
// 全天伴侣录音的落盘（2026-12-21）：<会议材料根>\全天伴侣\<日期 时分>-云会议\全天伴侣录音.webm + info.json。
// 录音分块追加写（每块约 10 秒），每 30 秒刷一次盘：Hub 或电脑突然断掉，已写的部分照样能播。
// 收尾时补上 WebM 时长和索引（复用会议录像的 fixWebmDuration），播放器能显示总时长、能拖动。
// 只增不删：这里没有任何删除录音的代码（不新增自动删除）。
const fs = require('node:fs');
const path = require('node:path');

const DIR = '全天伴侣';
const FILE = '全天伴侣录音.webm';
const INFO = 'info.json';
const MIN_FREE_BYTES = 5 * 1024 ** 3;
const SYNC_MS = 30000;

const pad = n => String(n).padStart(2, '0');
function folderName(startedAt, label = '云会议') {
  const d = new Date(startedAt);
  const safe = String(label || '云会议').replace(/[\\/:*?"<>|\r\n]+/g, ' ').trim().slice(0, 40) || '云会议';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}${pad(d.getMinutes())}-${safe}`;
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}
function pidAlive(pid) { try { process.kill(Number(pid), 0); return true; } catch (error) { return error.code === 'EPERM'; } }
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }

async function freeBytes(dir, { statfs = fs.promises.statfs } = {}) {
  let probe = dir;
  while (probe && !fs.existsSync(probe)) { const up = path.dirname(probe); if (up === probe) break; probe = up; }
  try { const s = await statfs(probe); return Number(s.bavail) * Number(s.bsize); } catch { return null; }
}

class CompanionStore {
  constructor({ root, now = () => Date.now(), fixDuration = (file, ms) => require('../meeting-webm-duration').fixWebmDuration(file, ms, { cueGapMs: 1000 }) } = {}) {
    this.base = root; this.now = now; this.fixDuration = fixDuration;
  }
  get root() { return path.join(typeof this.base === 'function' ? this.base() : this.base, DIR); }

  // 新开一场：建文件夹（同一分钟重名时加 -2、-3），写 info.json（state: recording）。
  open({ startedAt, app = '', label = '云会议' }) {
    fs.mkdirSync(this.root, { recursive: true });
    let name = folderName(startedAt, label), dir = path.join(this.root, name);
    for (let i = 2; fs.existsSync(dir); i++) dir = path.join(this.root, `${name}-${i}`);
    fs.mkdirSync(dir);
    const info = { version: 1, state: 'recording', app, startedAt, recordStartedAt: this.now(), endedAt: 0, durationMs: 0, bytes: 0, file: FILE, ownerPid: process.pid };
    writeJsonAtomic(path.join(dir, INFO), info);
    const fd = fs.openSync(path.join(dir, FILE), 'a');
    return { dir, info, fd, lastSync: this.now(), recordStartedAt: info.recordStartedAt };
  }

  // 写满整块（writeSync 可能只写进一部分）；写失败抛出，由调用方停录并记下原因。
  append(rec, buffer) {
    if (!rec || rec.fd == null || !buffer?.length) return;
    for (let off = 0; off < buffer.length;) off += fs.writeSync(rec.fd, buffer, off, buffer.length - off);
    rec.info.bytes += buffer.length; rec.appended = (rec.appended || 0) + buffer.length;
    if (this.now() - rec.lastSync >= SYNC_MS) {
      try { fs.fsyncSync(rec.fd); } catch (error) { rec.info.incomplete = true; rec.info.syncError = String(error.message || error).slice(0, 120); }
      rec.lastSync = this.now();
      rec.info.durationMs = this.now() - rec.recordStartedAt;
      try { writeJsonAtomic(path.join(rec.dir, INFO), rec.info); } catch { /* 下次再写 */ }
    }
  }

  // 收尾：关文件、补时长索引、info.json 记成 done（reason 写停录原因，如磁盘不足）。补索引失败不丢录音，只记下原因。
  // 收尾不抛异常：音频文件和 info.json 分别记结果（infoError），调用方据此告诉用户文件是否完整。
  async close(rec, { reason = '', incomplete = false } = {}) {
    if (!rec || rec.closed) return rec?.info;
    rec.closed = true;
    if (rec.fd != null) {
      try { fs.fsyncSync(rec.fd); } catch (error) { rec.info.incomplete = true; rec.info.syncError = String(error.message || error).slice(0, 120); }
      try { fs.closeSync(rec.fd); } catch { /* 已关 */ }
    }
    rec.fd = null;
    const file = path.join(rec.dir, FILE);
    Object.assign(rec.info, { state: 'done', endedAt: this.now(), durationMs: this.now() - rec.recordStartedAt, ...(reason ? { reason } : {}), ...(incomplete ? { incomplete: true } : {}) });
    // 查不到文件大小时保留累计写入量（标「大小未知」），绝不当成空的。
    let size = null; try { size = fs.statSync(file).size; } catch { rec.info.sizeUnknown = true; }
    if (size != null) rec.info.bytes = size;
    if (size > 0) {
      try { await this.fixDuration(file, rec.info.durationMs); rec.info.indexed = true; }
      catch (error) { rec.info.indexError = String(error?.message || error).slice(0, 200); }
      try { rec.info.bytes = fs.statSync(file).size; } catch { /* 保留原值 */ }
    }
    try { writeJsonAtomic(path.join(rec.dir, INFO), rec.info); }
    catch (error) { rec.info.infoError = String(error?.message || error).slice(0, 200); }
    return rec.info;
  }

  // 只删本次刚建、一个字节都没录到的那一场：先删自己的两个文件，文件夹空了才删，里面有别的东西就留着。
  discardEmpty(rec) {
    if (!rec || rec.appended > 0 || rec.info.bytes > 0 || rec.info.sizeUnknown) return false;
    try { if (fs.statSync(path.join(rec.dir, FILE)).size > 0) return false; } catch (error) { if (error.code !== 'ENOENT') return false; }
    for (const name of [FILE, INFO]) { try { fs.unlinkSync(path.join(rec.dir, name)); } catch { /* 没有就算了 */ } }
    try { fs.rmdirSync(rec.dir); return true; } catch { return false; }
  }

  // 上次 Hub 没正常收尾（崩溃、断电）留下的 recording：按文件实际大小和最后修改时间收成 interrupted 并补索引。
  // isAlive(pid)：录这一场的 Hub 进程还活着（另一个 HUB-H 正在录）就不碰它。
  async recover({ isAlive = pidAlive } = {}) {
    let names = [];
    try { names = fs.readdirSync(this.root); } catch { return 0; }
    let n = 0;
    for (const name of names) {
      const dir = path.join(this.root, name), info = readJson(path.join(dir, INFO));
      if (!info || info.state !== 'recording') continue;
      if (info.ownerPid && info.ownerPid !== process.pid && isAlive(info.ownerPid)) continue;
      const file = path.join(dir, FILE); // 文件名固定，不按 info 里写的路径去改别的文件
      let st = null; try { st = fs.statSync(file); } catch { /* 文件没了 */ }
      Object.assign(info, { state: 'interrupted', endedAt: st ? st.mtimeMs : info.recordStartedAt, bytes: st ? st.size : 0 });
      info.durationMs = Math.max(0, info.endedAt - (info.recordStartedAt || info.startedAt));
      if (st && st.size > 0) { try { await this.fixDuration(file, info.durationMs); info.indexed = true; } catch (error) { info.indexError = String(error?.message || error).slice(0, 200); } }
      try { writeJsonAtomic(path.join(dir, INFO), info); n++; } catch { /* 下次启动再试 */ }
    }
    return n;
  }

  // 列表：最近的在前；total 是全部场次的累计大小。
  list({ limit = 5 } = {}) {
    let names = [];
    try { names = fs.readdirSync(this.root, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name); } catch { return { root: this.root, count: 0, totalBytes: 0, items: [] }; }
    const items = [];
    let totalBytes = 0;
    for (const name of names) {
      const dir = path.join(this.root, name), info = readJson(path.join(dir, INFO));
      if (!info) continue;
      let bytes = info.bytes || 0;
      try { bytes = fs.statSync(path.join(dir, FILE)).size; } catch { /* 用记录值 */ }
      totalBytes += bytes;
      items.push({ name, dir, file: path.join(dir, FILE), state: info.state, app: info.app || '', startedAt: info.startedAt || 0, durationMs: info.durationMs || 0, bytes, reason: info.reason || '', incomplete: !!info.incomplete });
    }
    items.sort((a, b) => b.startedAt - a.startedAt);
    return { root: this.root, count: items.length, totalBytes, items: items.slice(0, limit) };
  }
}

module.exports = { CompanionStore, folderName, freeBytes, pidAlive, DIR, FILE, INFO, MIN_FREE_BYTES };
