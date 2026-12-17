'use strict';
// 大厅公告的两头存储（2026-11-28，格式与签名见 ./announce.js）。
// 成员端：announce-inbox.json 存最近一次验签通过的清单、已读编号。已读的不再弹；清单里没有了（撤回）或过期的也不再显示。
const fs = require('node:fs');
const path = require('node:path');
const { writeFileAtomic } = require('../atomic-write');
const A = require('./announce');

const KEY_HOLD_MS = 30 * 60 * 1000;
const BROKEN = '公告记录暂时读不出来，请稍后再试';
const ACK_KEEP = 50;

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }
function writeJson(file, data) { fs.mkdirSync(path.dirname(file), { recursive: true }); writeFileAtomic(fs, file, JSON.stringify(data) + '\n'); }
const live = (items, t) => items.filter(it => it.exp > t);

// ackCounts(ids) → { id: 已读台数 }（收件机的社区统计里数）；publicKeyB64 只给单测换钥匙用。
function createAnnounceHost({ dataDir, now = Date.now, ackCounts = () => ({}), publicKeyB64 = A.ADMIN_PUBLIC_KEY_B64 } = {}) {
  const file = path.join(dataDir, 'community', 'announce-host.json');
  let state = null, held = null; // held: { key, until }

  // 只有「文件不存在」才当首次使用；文件在但一时读不出（被占用等）不缓存、不据空状态覆盖，下次操作再读（审查 P1-5）。
  // hold：被撤回的公告原定的到期时间，到点前回复里继续带清单，让成员端知道撤回；只是自然过期的不再带（审查 P1-1）。
  function load() {
    if (state) return state;
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
      if (!(e && e.code === 'ENOENT')) return { seq: 0, items: [], signed: null, hold: 0, broken: true };
    }
    const parsed = raw && raw.signed ? A.verifyBulletin(raw.signed, publicKeyB64) : null;
    // 文件在、却没有有效签名（缺字段或被改坏）：同样不缓存、不据空状态覆盖（第 2 轮核对 P1-1）。
    if (raw && !parsed) return { seq: 0, items: [], signed: null, hold: 0, broken: true };
    const hold = parsed && Number.isFinite(raw.hold) ? raw.hold : 0;
    state = parsed ? { seq: parsed.seq, items: parsed.items, signed: raw.signed, hold } : { seq: 0, items: [], signed: null, hold: 0 };
    return state;
  }

  function unlock(passphrase) {
    if (passphrase) {
      let k;
      try { k = A.deriveAdminKey(passphrase); } catch { return { ok: false, error: '口令不对' }; }
      if (k.publicKeyB64 !== publicKeyB64) return { ok: false, error: '口令不对' };
      held = { key: k.privateKey, until: now() + KEY_HOLD_MS };
    }
    if (!held || now() > held.until) { held = null; return { ok: false, error: '需要管理员口令', needPass: true }; }
    return { ok: true, key: held.key };
  }

  // s：发布或撤回开头那一次读到的状态；待签名的清单就是据它算的，提交也用它，不再另读一次。
  function commit(s, items, key) {
    if (s.broken) return { ok: false, error: BROKEN };
    const t = now(), seq = Math.max(t, s.seq + 1);
    const signed = A.signBulletin({ seq, items }, key);
    if (Buffer.byteLength(signed.p) > A.MAX_SIGNED_BYTES) return { ok: false, error: '所有有效公告合计字数超出上限，请缩短正文或先撤回旧的' };
    const parsed = A.verifyBulletin(signed, publicKeyB64);
    if (!parsed) return { ok: false, error: '签名自检失败' };
    const keep = new Set(parsed.items.map(it => it.id));
    const hold = Math.max(s.hold > t ? s.hold : 0, ...live(s.items, t).filter(it => !keep.has(it.id)).map(it => it.exp));
    try { writeJson(file, { signed, ...(hold ? { hold } : {}) }); } catch { return { ok: false, error: '公告记录写不进去，请稍后再试' }; }
    state = { seq: parsed.seq, items: parsed.items, signed, hold };
    return { ok: true };
  }

  // 给心跳与榜单回复用。有有效公告就带；撤回到一条不剩时继续带到被撤公告原定到期为止，成员端才知道撤回了；全是自然过期的就不再带。
  function signed() {
    const s = load(), t = now();
    if (!s.signed || s.broken) return null;
    return live(s.items, t).length || t < s.hold ? s.signed : null;
  }

  function list() {
    const s = load(), t = now(), items = live(s.items, t);
    if (s.broken) return { ok: false, error: BROKEN, items: [], unlocked: !!(held && t <= held.until), max: A.MAX_ITEMS };
    const acks = (() => { try { return ackCounts(items.map(it => it.id)) || {}; } catch { return {}; } })();
    return { ok: true, items: items.map(it => ({ ...it, acks: Number(acks[it.id]) || 0 })), unlocked: !!(held && t <= held.until), max: A.MAX_ITEMS };
  }

  // req: { level, title, body, days, passphrase }
  function publish(req = {}) {
    const title = A.cleanTitle(req.title), body = A.cleanBody(req.body);
    if (!title) return { ok: false, error: '标题不能为空' };
    if (!A.LEVELS.includes(req.level)) return { ok: false, error: '请选择普通或紧急' };
    const days = A.TTL_DAYS.includes(Number(req.days)) ? Number(req.days) : 3;
    const s = load(); if (s.broken) return { ok: false, error: BROKEN };
    const t = now(), items = live(s.items, t);
    if (items.length >= A.MAX_ITEMS) return { ok: false, error: `同时最多 ${A.MAX_ITEMS} 条，请先撤回旧的` };
    const u = unlock(req.passphrase); if (!u.ok) return u;
    const item = { id: A.newId(), level: req.level, title, body, at: t, exp: t + days * A.DAY_MS };
    const r = commit(s, [item, ...items], u.key);
    return r.ok ? { ...list(), published: item.id } : r;
  }

  function revoke(req = {}) {
    const s = load(); if (s.broken) return { ok: false, error: BROKEN };
    const items = live(s.items, now());
    if (!items.some(it => it.id === req.id)) return { ok: false, error: '这条已经不在了' };
    const u = unlock(req.passphrase); if (!u.ok) return u;
    const r = commit(s, items.filter(it => it.id !== req.id), u.key);
    return r.ok ? list() : r;
  }

  return { signed, list, publish, revoke, lock: () => { held = null; }, file };
}

function createAnnounceInbox({ dataDir, now = Date.now, publicKeyB64 = A.ADMIN_PUBLIC_KEY_B64 } = {}) {
  const file = path.join(dataDir, 'community', 'announce-inbox.json');
  let state = null;
  function load() {
    if (state) return state;
    const raw = readJson(file) || {};
    const parsed = raw.signed ? A.verifyBulletin(raw.signed, publicKeyB64) : null;
    const acked = Array.isArray(raw.acked) ? raw.acked.filter(id => A.ID_RE.test(id)).slice(-ACK_KEEP) : [];
    state = { seq: parsed ? parsed.seq : 0, items: parsed ? parsed.items : [], signed: parsed ? raw.signed : null, acked };
    return state;
  }
  const save = () => { try { writeJson(file, { signed: state.signed, acked: state.acked }); } catch { /* 存不下下次再存 */ } };

  // 收到一份清单：验签、比序号。返回 true 表示内容有变化（界面该刷新）。
  function accept(signed) {
    const s = load();
    const parsed = A.verifyBulletin(signed, publicKeyB64);
    if (!parsed || parsed.seq <= s.seq) return false;
    state = { ...s, seq: parsed.seq, items: parsed.items, signed: { p: signed.p, s: signed.s } };
    save();
    return true;
  }
  // 该弹的：有效、没读过。紧急的排前面。
  function pending() {
    const s = load(), t = now();
    return live(s.items, t).filter(it => !s.acked.includes(it.id)).sort((a, b) => (a.level === b.level ? b.at - a.at : a.level === 'urgent' ? -1 : 1));
  }
  function ack(id) {
    const s = load();
    if (!A.ID_RE.test(String(id)) || s.acked.includes(id)) return false;
    s.acked = [...s.acked, id].slice(-ACK_KEEP); save();
    return true;
  }
  // 随心跳上报的已读编号：只报当前清单里还有效的（最多 5 个）。
  function ackedLive() {
    const s = load(), t = now();
    return live(s.items, t).filter(it => s.acked.includes(it.id)).map(it => it.id).slice(0, A.MAX_ITEMS);
  }
  function all() { const s = load(); return live(s.items, now()).map(it => ({ ...it, read: s.acked.includes(it.id) })); }
  return { accept, pending, ack, ackedLive, all, file };
}

module.exports = { createAnnounceHost, createAnnounceInbox, KEY_HOLD_MS };
