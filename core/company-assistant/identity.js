'use strict';
// WeLink 账号 → 人名统一解析出口（复用本机按身份隔离的 names-<sha256>.json 缓存）。
// 逐级兜底：消息/会话自带中文名 → 本地缓存 → contact detail 批量查 → search person 工号精确匹配 → 群成员列表；都查不到才保留账号。
// 显示格式：只写人名；同名时通过 duplicate / title 在悬停提示里带账号区分。内部存储与身份判断一律继续用原始账号。
// 只保留展示需要的字段，不落整份通讯录资料。
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const W = require('./welink');
const WA = require('./welink-account');
const { ACCOUNT_RE } = require('../welink-account-format');

const DAY = 86400000;
const MISS_TTL = 10 * 60000;
const NOT_FOUND_TTL = 24 * 3600000;
const EMP_RE = /^([a-z]{0,3})(\d{5,10})$/;
const ACCOUNT_CHANGED_RE = /登录账号已改变|account.?changed/i;
const SOURCE_RANK = Object.freeze({ 'contact-detail': 3, 'search-person': 2, conversation: 1, 'group-member': 1, archive: 0 });
const TRANSPORT_ERR_RE = /cannot connect to welink|proxy\s*failed|rate.?limit|too many requests|\b429\b|unauth|not authenticated|login expired|token.*expired|timed?\s*out/i;

const safeAccount = v => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.@+-]{0,127}$/.test(v);
const cleanName = v => (typeof v === 'string' ? v.replace(/[\x00-\x1f]/g, '').trim().slice(0, 128) : '');
const hasChinese = v => /\p{Script=Han}/u.test(v || '');
const escReg = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const digitsRaw = v => String(v || '').replace(/\D/g, '');
const digitsCore = v => digitsRaw(v).replace(/^0+/, '');

function looksLikeAccount(value) {
  const s = String(value ?? '').trim();
  if (!s || s.length > 20) return false;
  return ACCOUNT_RE.test(s.toLowerCase()) || /^\d{5,12}$/.test(s);
}

// 剥掉旧缓存/旧快照里同名时拼上的「（账号）」后缀，让显示层一律只写人名。
function stripAccountSuffix(value, account = '') {
  const s = cleanName(value);
  if (!s) return '';
  const m = /^(.*?)\s*(?:（([^（）]{2,40})）|\(([^()]{2,40})\))$/.exec(s);
  if (!m) return s;
  const head = m[1].trim(), inner = (m[2] || m[3] || '').trim();
  if (!head || !inner) return s;
  const acct = cleanName(account);
  const matchesAcct = acct && (inner === acct || (looksLikeAccount(acct) && (inner.toLowerCase() === acct.toLowerCase() || WA.same(inner, acct))));
  return matchesAcct || looksLikeAccount(inner) ? head : s;
}

// 过滤掉本身就是账号或「账号 工号」（staff_name）的伪姓名；中文名末尾附带 6 位以上工号时只留人名。
// 只有名字与账号完全相等，或名字/账号本身长得像 WeLink 账号时才丢弃，避免把 bot/Bot 这类仅差大小写的显示名误判成账号。
function cleanSeedName(value, account = '') {
  let s = stripAccountSuffix(value, account);
  if (!s) return '';
  if (hasChinese(s)) s = s.replace(/\s+[A-Za-z]{0,3}\d{6,12}$/, '').trim();
  if (!s) return '';
  const acct = cleanName(account);
  if (acct && (s === acct || (looksLikeAccount(acct) && (s.toLowerCase() === acct.toLowerCase() || WA.same(s, acct))))) return '';
  if (acct && new RegExp('^' + escReg(acct) + '\\s+\\d{4,12}$', 'i').test(s)) return '';
  if (/^[A-Za-z]{1,8}\d{4,12}\s+\d{4,12}$/.test(s)) return '';
  if (looksLikeAccount(s)) return '';
  return s;
}

function cacheFile(cacheDir, identity) {
  return cacheDir && identity
    ? path.join(cacheDir, 'names-' + createHash('sha256').update(String(identity)).digest('hex') + '.json')
    : null;
}

const cacheMemo = new Map();
const inFlight = new Map();
const indexedSources = new WeakMap();
const searchCursor = new Map();

function buildSourceIndex(source) {
  const byNorm = new Map();
  const byDigits = new Map();
  const isMap = source instanceof Map;
  const iter = isMap ? source.entries() : Object.entries(source);
  let size = 0;
  for (const [k, raw] of iter) {
    size += 1;
    const nk = WA.norm(k);
    if (!nk) continue;
    let bucket = byNorm.get(nk);
    if (!bucket) { bucket = []; byNorm.set(nk, bucket); }
    bucket.push([k, raw]);
    const em = EMP_RE.exec(nk);
    if (em) {
      let db = byDigits.get(em[2]);
      if (!db) { db = []; byDigits.set(em[2], db); }
      db.push([k, raw]);
    }
  }
  const idx = { byNorm, byDigits, size };
  indexedSources.set(source, idx);
  return idx;
}

function memoSet(file, key, entries) {
  if (cacheMemo.size >= 16 && !cacheMemo.has(file)) cacheMemo.delete(cacheMemo.keys().next().value);
  buildSourceIndex(entries);
  cacheMemo.set(file, { key, entries });
}

function cacheVersion(cacheDir, identity) {
  const file = cacheFile(cacheDir, identity);
  if (!file) return '';
  try {
    const st = fs.statSync(file, { bigint: true });
    return `${st.size}|${st.mtimeNs}`;
  } catch { return ''; }
}

function readCache(file) {
  try {
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    return c.version === 1 && c.entries && typeof c.entries === 'object' ? c.entries : {};
  } catch { return {}; }
}

function readCachedEntries(cacheDir, identity) {
  const file = cacheFile(cacheDir, identity);
  if (!file) return {};
  try {
    const st = fs.statSync(file, { bigint: true });
    const key = `${st.size}|${st.mtimeNs}`;
    const hit = cacheMemo.get(file);
    if (hit && hit.key === key) return hit.entries;
    const entries = readCache(file);
    memoSet(file, key, entries);
    return entries;
  } catch {
    cacheMemo.delete(file);
    return {};
  }
}

function rankOf(entry) { return SOURCE_RANK[entry?.source] ?? 0; }

function keepExisting(latest, incoming, now) {
  if (!latest?.name || latest.status !== 'resolved' || Number(latest.expiresAt) <= now) return false;
  if (incoming.status !== 'resolved') return true;
  if (rankOf(latest) !== rankOf(incoming)) return rankOf(latest) > rankOf(incoming);
  return Number(latest.resolvedAt || 0) > Number(incoming.resolvedAt || 0);
}

async function mergeCache(file, updates, now) {
  // Hub 与 CLI 是不同进程。锁内只做同步读改写，防止两份旧副本相互覆盖。
  const lock = file + '.lock', deadline = Date.now() + 500;
  let fd, tmp;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    while (fd === undefined) {
      try { fd = fs.openSync(lock, 'wx'); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        // 临时写锁不包含资料；上个进程崩溃遗留的锁可回收。
        try { if (Date.now() - fs.statSync(lock).mtimeMs > 30000) fs.unlinkSync(lock); } catch { /* 下轮再试 */ }
        if (Date.now() >= deadline) return readCache(file);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
    const merged = readCache(file);
    for (const [account, incoming] of Object.entries(updates)) {
      const latest = merged[account];
      merged[account] = keepExisting(latest, incoming, now) ? latest : incoming;
    }
    for (const [account, value] of Object.entries(merged)) {
      if (!value || Number(value.expiresAt) < now - 7 * DAY) delete merged[account];
    }
    tmp = file + '.' + randomUUID() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries: merged }), 'utf8');
    fs.renameSync(tmp, file); tmp = null;
    try {
      const st = fs.statSync(file, { bigint: true });
      memoSet(file, `${st.size}|${st.mtimeNs}`, merged);
    } catch { cacheMemo.delete(file); }
    return merged;
  } catch { return readCache(file); }
  finally {
    if (tmp) try { fs.unlinkSync(tmp); } catch { /* 下次清理 */ }
    if (fd !== undefined) { try { fs.closeSync(fd); } finally { try { fs.unlinkSync(lock); } catch { /* 锁会过期 */ } } }
  }
}

function normalizeEntry(raw, account) {
  if (typeof raw === 'string') {
    const name = cleanSeedName(raw, account);
    return name ? { name, status: 'resolved', source: 'archive', resolvedAt: 0, expiresAt: Infinity } : null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const name = cleanSeedName(raw.name, account);
  return { ...raw, name };
}

function lookupEntry(source, account, { now = null, allowStale = true, includeMiss = false } = {}) {
  if (!source) return null;
  const acct = cleanName(String(account ?? ''));
  if (!acct) return null;
  const isMap = source instanceof Map;
  const usable = e => {
    if (!e) return false;
    if (now !== null && !allowStale && Number.isFinite(Number(e.expiresAt)) && Number(e.expiresAt) <= now) return false;
    return includeMiss ? true : Boolean(e.name);
  };
  const score = (e, exact) => {
    const fresh = now === null || !Number.isFinite(Number(e.expiresAt)) || Number(e.expiresAt) > now ? 1 : 0;
    const resolved = e.name && e.status === 'resolved' ? 2 : e.name ? 1 : 0;
    return resolved * 100 + fresh * 20 + rankOf(e) * 4 + (exact ? 1 : 0);
  };
  const directRaw = isMap ? source.get(acct) : (Object.prototype.hasOwnProperty.call(source, acct) ? source[acct] : undefined);
  const direct = normalizeEntry(directRaw, acct);
  if (usable(direct) && direct.name && direct.status === 'resolved' && (now === null || !Number.isFinite(Number(direct.expiresAt)) || Number(direct.expiresAt) > now)) {
    return direct;
  }
  let best = usable(direct) ? direct : null;
  let bestScore = best ? score(best, true) : -1;
  const normAcct = WA.norm(acct);
  const idx = indexedSources.get(source);
  const useIndex = Boolean(idx && (!isMap || idx.size === source.size));
  const checkPair = (k, raw) => {
    if (k === acct) return;
    if (WA.norm(k) !== normAcct && !WA.same(k, acct)) return;
    const e = normalizeEntry(raw, acct);
    if (!usable(e)) return;
    const sc = score(e, false);
    if (sc > bestScore) { best = e; bestScore = sc; }
  };
  if (useIndex) {
    const normHits = idx.byNorm.get(normAcct);
    if (normHits) for (const [k, raw] of normHits) checkPair(k, raw);
    const em = EMP_RE.exec(normAcct);
    if (em) {
      const digitHits = idx.byDigits.get(em[2]);
      if (digitHits) for (const [k, raw] of digitHits) checkPair(k, raw);
    }
    return best;
  }
  const iter = isMap ? source.entries() : Object.entries(source);
  for (const [k, raw] of iter) checkPair(k, raw);
  return best;
}

function lookupName(source, account, opts) {
  const e = lookupEntry(source, account, opts);
  return e?.name || '';
}

function seedNamesMap({ cacheDir, identity, conversations, archiveNames, extra } = {}) {
  const map = new Map();
  const put = (acct, raw) => {
    const a = cleanName(String(acct ?? ''));
    const n = cleanSeedName(raw, a);
    if (a && n) map.set(a, n);
  };
  if (archiveNames && typeof archiveNames === 'object') {
    for (const [a, n] of archiveNames instanceof Map ? archiveNames.entries() : Object.entries(archiveNames)) put(a, n);
  }
  for (const c of conversations || []) {
    if (c && !c.group && c.id) put(c.id, c.name);
  }
  const cached = readCachedEntries(cacheDir, identity);
  const rows = Object.entries(cached)
    .map(([a, e]) => [a, normalizeEntry(e, a)])
    .filter(([, e]) => e && e.name)
    .sort(([, a], [, b]) => Number(a.status === 'resolved') - Number(b.status === 'resolved') || rankOf(a) - rankOf(b));
  for (const [a, e] of rows) map.set(a, e.name);
  if (extra && typeof extra === 'object') {
    for (const [a, n] of extra instanceof Map ? extra.entries() : Object.entries(extra)) put(a, typeof n === 'string' ? n : n?.name);
  }
  buildSourceIndex(map);
  return map;
}

function findDuplicateNames(items) {
  const groups = new Map();
  for (const item of items || []) {
    const [rawAcct, rawName] = Array.isArray(item) ? item : [item?.account ?? item?.id, item?.name ?? item?.text ?? item?.who];
    const acct = cleanName(String(rawAcct ?? ''));
    const name = cleanSeedName(rawName, acct);
    if (!acct || !name) continue;
    let list = groups.get(name);
    if (!list) { list = []; groups.set(name, list); }
    if (!list.some(prev => WA.same(prev, acct))) list.push(acct);
  }
  const dup = new Set();
  for (const [name, list] of groups) if (list.length > 1) dup.add(name);
  return dup;
}

// 统一显示层出口：消息自带中文名 → 本地缓存/映射 → 非中文人名种子 → 原始账号。
// 显示文本永远只写人名；同名时 duplicate=true 且 title 返回账号，供界面悬停区分。
function formatContactName(account, { seed = '', names = null, duplicates = null, mine = false, selfLabel = '我', fallback = '' } = {}) {
  const acct = cleanName(String(account ?? ''));
  if (mine) return { text: selfLabel, name: selfLabel, account: acct, title: '', duplicate: false, resolved: true };
  const cleanedSeed = cleanSeedName(seed, acct);
  const cached = acct && names ? lookupName(names, acct) : '';
  const name = cleanedSeed && hasChinese(cleanedSeed) ? cleanedSeed : (cached || cleanedSeed);
  const dup = Boolean(name && acct && (
    typeof duplicates === 'boolean' ? duplicates
      : duplicates instanceof Set ? duplicates.has(name)
        : duplicates instanceof Map ? (duplicates.get(name)?.size || 0) > 1
          : false
  ));
  return {
    text: name || acct || fallback,
    name: name || '',
    account: acct,
    title: dup ? acct : '',
    duplicate: dup,
    resolved: Boolean(name),
  };
}

function isTransportFailure(r, data) {
  const code = String(data?.code ?? data?.resultCode ?? '');
  if (code === '47111') return false;
  if (['401', '403', '429'].includes(code)) return true;
  const text = `${r?.stdout || ''}\n${r?.stderr || ''}`;
  if (TRANSPORT_ERR_RE.test(text)) return true;
  return Number(r?.code || 0) !== 0 && !data;
}

function matchContactDetailUser(user, batch) {
  const ids = [user?.w3Account, user?.personAccount, user?.welinkId]
    .filter(v => typeof v === 'string' && v.trim())
    .map(v => v.trim());
  if (!ids.length) return [];
  // 同一条返回记录里的多个账号字段必须指向同一个人，避免混绑。
  for (let i = 1; i < ids.length; i += 1) {
    if (!WA.same(ids[0], ids[i])) return [];
  }
  return batch.filter(b => ids.some(id => id === b || id.toLowerCase() === b.toLowerCase() || WA.same(id, b)));
}

function collectSearchPeople(raw) {
  const found = [];
  const walk = (v, depth) => {
    if (depth > 5 || !v || typeof v !== 'object') return;
    if (Array.isArray(v)) {
      for (const x of v) {
        if (x && typeof x === 'object' && !Array.isArray(x) && (x.chineseName || x.englishName || x.welinkId || x.employeeNumber || x.w3Account)) {
          found.push(x);
        } else {
          walk(x, depth + 1);
        }
      }
      return;
    }
    for (const x of Object.values(v)) walk(x, depth + 1);
  };
  walk(raw, 0);
  return found;
}

function matchSearchPerson(list, account) {
  const acct = cleanName(account);
  if (!acct || !list.length) return null;
  const direct = list.filter(p => [p?.w3Account, p?.personAccount, p?.welinkId]
    .some(id => typeof id === 'string' && id.trim() && WA.same(id.trim(), acct)));
  let hits = direct;
  if (!hits.length) {
    const rawD = digitsRaw(acct), core = digitsCore(acct);
    if (rawD.length >= 4 && core) {
      hits = list.filter(p => [p?.employeeNumber, p?.workId]
        .some(d => digitsRaw(d).length >= 4 && digitsCore(d) === core));
    }
  }
  if (!hits.length) return null;
  const names = new Set();
  let workId = '';
  for (const h of hits) {
    const n = cleanSeedName(h.chineseName, acct) || cleanSeedName(h.englishName, acct);
    if (n) names.add(n);
    if (!workId && typeof (h.workId || h.employeeNumber) === 'string') workId = h.workId || h.employeeNumber;
  }
  if (names.size !== 1) return null;
  return { name: [...names][0], ...(workId ? { workId } : {}) };
}

function readSeed(seeds, account) {
  if (!seeds) return '';
  const raw = seeds instanceof Map ? seeds.get(account) : seeds[account];
  return cleanSeedName(raw, account);
}

async function saveResolvedNames({ cacheDir, identity, updates, now = Date.now() }) {
  const file = cacheFile(cacheDir, identity);
  if (!file || !updates) return {};
  const box = Object.create(null);
  const iter = updates instanceof Map ? updates.entries() : Object.entries(updates);
  for (const [acct, val] of iter) {
    if (!safeAccount(acct)) continue;
    const rawName = typeof val === 'string' ? val : val?.name;
    const name = cleanSeedName(rawName, acct);
    if (!name) continue;
    const source = (typeof val === 'object' && val?.source) || 'search-person';
    const ttlMs = (typeof val === 'object' && Number(val?.ttlMs) > 0) ? Number(val.ttlMs) : (source === 'conversation' || source === 'group-member' ? DAY : 7 * DAY);
    box[acct] = { name, status: 'resolved', source, resolvedAt: now, expiresAt: now + ttlMs, ...(typeof val === 'object' && typeof val?.workId === 'string' && val.workId ? { workId: val.workId } : {}) };
  }
  if (!Object.keys(box).length) return readCachedEntries(cacheDir, identity);
  return mergeCache(file, box, now);
}

async function resolveNames({
  run, cacheDir, identity, accounts, seeds = new Map(), groupIds = [],
  now = Date.now(), batchSize = 10, maxCalls = 16, budgetMs = 30000,
  searchFallback = true, maxSearchCalls = 4, maxGroupCalls = 4,
  onProgress = null,
}) {
  const wanted = [...new Set((accounts || []).filter(a => typeof a === 'string' && a.trim()).map(a => a.trim()))];
  const entries = new Map(), updates = Object.create(null);
  const file = cacheFile(cacheDir, identity);
  let cached = file ? readCache(file) : {};
  const pending = [];
  let calls = 0, newlyResolved = 0, transportFailed = false, abortedBySwitch = false;
  const isSwitchErr = err => Boolean(err && (err.code === 'ACCOUNT_CHANGED' || ACCOUNT_CHANGED_RE.test(String(err.message || err))));
  const deadline = Date.now() + budgetMs;
  if (file) buildSourceIndex(cached);

  const classify = (account, cacheObj) => {
    const seed = readSeed(seeds, account);
    // 1) 消息里自带的中文名优先，零 CLI 开销。
    if (seed && hasChinese(seed)) {
      const entry = { name: seed, status: 'resolved', source: 'conversation', resolvedAt: now, expiresAt: now + DAY };
      entries.set(account, entry);
      updates[account] = entry;
      return false;
    }
    // 2) 本地缓存（含大小写与同人工号前缀兼容）。
    const old = lookupEntry(cacheObj, account, { now, includeMiss: true });
    if (old && Number(old.expiresAt) > now && (!seed || old.name || old.status === 'resolved')) {
      entries.set(account, old);
      return false;
    }
    entries.set(account, {
      name: cleanSeedName(old?.name, account) || seed,
      status: old?.name ? 'stale' : seed ? 'fallback' : 'unresolved',
      source: old?.source || (seed ? 'conversation' : ''),
      resolvedAt: old?.resolvedAt || null,
    });
    return Boolean(identity && safeAccount(account));
  };

  for (const account of wanted) {
    if (classify(account, cached)) pending.push(account);
  }

  const canQuery = typeof run === 'function' && maxCalls > 0 && pending.length > 0 && Date.now() < deadline;
  const ownKeys = [];
  let releaseOwn = null;

  if (canQuery) {
    // 同一账号进程内并发去重：已在途的先等它写完缓存，避免重复敲 welink-cli。
    let toFetch = pending;
    if (file) {
      const waitList = [];
      const mine = [];
      for (const account of pending) {
        const key = `${file}::${WA.norm(account)}`;
        const existing = inFlight.get(key);
        if (existing) waitList.push({ account, promise: existing });
        else mine.push({ account, key });
      }
      if (mine.length) {
        const gate = new Promise(resolve => { releaseOwn = resolve; });
        for (const { key } of mine) { inFlight.set(key, gate); ownKeys.push(key); }
      }
      toFetch = mine.map(x => x.account);
      if (waitList.length) {
        const left = Math.max(1, deadline - Date.now());
        let timer;
        try {
          await Promise.race([
            Promise.allSettled(waitList.map(w => w.promise)),
            new Promise(resolve => { timer = setTimeout(resolve, left); timer.unref?.(); }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        cached = readCache(file);
        buildSourceIndex(cached);
        for (const { account } of waitList) {
          if (classify(account, cached) && Date.now() < deadline) {
            const key = `${file}::${WA.norm(account)}`;
            if (!inFlight.has(key)) {
              if (!releaseOwn) {
                const gate = new Promise(resolve => { releaseOwn = resolve; });
                inFlight.set(key, gate);
              } else {
                inFlight.set(key, inFlight.get(ownKeys[0]));
              }
              ownKeys.push(key);
              toFetch.push(account);
            }
          }
        }
      }
    }

    const missStatus = new Map();
    const recordResolved = (account, entry) => {
      const prev = entries.get(account);
      if (!prev?.name || prev.status !== 'resolved') newlyResolved += 1;
      entries.set(account, entry);
      updates[account] = entry;
      missStatus.delete(account);
    };
    const flushProgress = async () => {
      if (!onProgress || !Object.keys(updates).length) return;
      if (file) await mergeCache(file, updates, now);
      try { onProgress(entries); } catch { /* 回调失败不中断解析 */ }
    };

    try {
      // 3a) contact detail 批量查询（47111 二分拆批，容忍大小写与 w3Account/personAccount 同人异写法）。
      const chunks = [];
      const size = Math.max(1, Math.min(20, batchSize));
      for (let i = 0; i < toFetch.length; i += size) chunks.push(toFetch.slice(i, i + size));
      while (chunks.length && calls < maxCalls && Date.now() < deadline && !transportFailed) {
        const batch = chunks.shift();
        let r, data;
        try {
          calls += 1;
          r = await run(['contact', 'detail', ...batch], { timeoutMs: Math.max(1, Math.min(8000, deadline - Date.now())) });
          data = W.parseJson(r?.stdout);
          if (Number(r?.code || 0) !== 0 || !data || String(data.code) !== '0' || !Array.isArray(data.users)) {
            if (String(data?.code) === '47111' && batch.length > 1) {
              const half = Math.ceil(batch.length / 2);
              chunks.unshift(batch.slice(0, half), batch.slice(half));
              continue;
            }
            if (isTransportFailure(r, data)) transportFailed = true;
            const st = String(data?.code) === '47111' ? 'not-found' : 'error';
            for (const account of batch) missStatus.set(account, st);
            continue;
          }
        } catch (err) {
          transportFailed = true;
          if (isSwitchErr(err)) { abortedBySwitch = true; break; }
          for (const account of batch) missStatus.set(account, 'error');
          continue;
        }
        const found = new Map(), conflicted = new Set();
        for (const user of data.users) {
          const matched = matchContactDetailUser(user, batch);
          if (!matched.length) continue;
          for (const account of matched) {
            const name = cleanSeedName(user.chineseName, account) || cleanSeedName(user.englishName, account);
            if (!name) continue;
            if (found.has(account) && found.get(account).name !== name) conflicted.add(account);
            found.set(account, {
              name, status: 'resolved', source: 'contact-detail', resolvedAt: now, expiresAt: now + 7 * DAY,
              ...(typeof user.workId === 'string' && user.workId ? { workId: user.workId } : {}),
            });
          }
        }
        let batchHit = false;
        for (const account of batch) {
          const entry = !conflicted.has(account) && found.get(account);
          if (entry) { recordResolved(account, entry); batchHit = true; }
          else missStatus.set(account, 'unresolved');
        }
        if (batchHit) await flushProgress();
      }

      // 3b) search person 兜底：仅对 contact detail 没查到的账号，严格按账号或工号数字匹配；按上次尝试时间升序并轮换，避免总挑前几个。
      const searchTried = new Set();
      if (searchFallback !== false && !transportFailed && missStatus.size > 0 && calls < maxCalls && Date.now() < deadline) {
        const cursorKey = file || String(identity || 'mem');
        const rawList = [...missStatus.keys()];
        const triedAtOf = acct => Number(lookupEntry(cached, acct, { includeMiss: true })?.searchTriedAt || 0);
        const startOffset = rawList.length ? (searchCursor.get(cursorKey) || 0) % rawList.length : 0;
        const rotated = rawList.slice(startOffset).concat(rawList.slice(0, startOffset));
        rotated.sort((a, b) => triedAtOf(a) - triedAtOf(b));
        let searchCalls = 0;
        for (const account of rotated) {
          if (transportFailed || calls >= maxCalls || searchCalls >= maxSearchCalls || Date.now() >= deadline) break;
          try {
            calls += 1;
            searchCalls += 1;
            const r = await run(['search', 'person', '--text', account], { timeoutMs: Math.max(1, Math.min(8000, deadline - Date.now())) });
            const data = W.parseJson(r?.stdout);
            const code = data?.code ?? data?.resultCode;
            if (Number(r?.code || 0) !== 0 || !data || (code !== undefined && !['0', '200'].includes(String(code)))) {
              if (isTransportFailure(r, data)) transportFailed = true;
              continue;
            }
            searchTried.add(account);
            const hit = matchSearchPerson(collectSearchPeople(data), account);
            if (hit) {
              recordResolved(account, {
                name: hit.name, status: 'resolved', source: 'search-person', resolvedAt: now, expiresAt: now + 7 * DAY,
                ...(hit.workId ? { workId: hit.workId } : {}),
              });
              await flushProgress();
            }
          } catch (err) {
            transportFailed = true;
            if (isSwitchErr(err)) abortedBySwitch = true;
            break;
          }
        }
        if (searchCalls > 0) searchCursor.set(cursorKey, (startOffset + searchCalls) % Math.max(1, rawList.length));
      }

      // 4) 群成员列表兜底：仅当调用方传入 groupIds 且仍有未解析账号时按群查一次。
      const uniqGroups = [...new Set((groupIds || []).map(g => String(g || '').trim()).filter(Boolean))].slice(0, maxGroupCalls);
      if (uniqGroups.length && !transportFailed && missStatus.size > 0 && calls < maxCalls && Date.now() < deadline) {
        for (const gid of uniqGroups) {
          if (transportFailed || !missStatus.size || calls >= maxCalls || Date.now() >= deadline) break;
          try {
            calls += 1;
            const r = await run(['im', 'query-group-member', '--group-id', gid], { timeoutMs: Math.max(1, Math.min(8000, deadline - Date.now())) });
            const data = W.parseJson(r?.stdout);
            if (Number(r?.code || 0) !== 0 || !data) {
              if (isTransportFailure(r, data)) transportFailed = true;
              continue;
            }
            const members = W.groupMembers(r.stdout);
            let grpHit = false;
            for (const m of members) {
              if (!m.account) continue;
              const name = cleanSeedName(m.name, m.account);
              if (!name) continue;
              for (const account of [...missStatus.keys()]) {
                if (WA.same(m.account, account)) {
                  recordResolved(account, { name, status: 'resolved', source: 'group-member', resolvedAt: now, expiresAt: now + DAY });
                  grpHit = true;
                }
              }
            }
            if (grpHit) await flushProgress();
          } catch (err) {
            transportFailed = true;
            if (isSwitchErr(err)) abortedBySwitch = true;
            break;
          }
        }
      }

      // 5) 仍查不到的写入冷却：确认「人员不存在」（47111 且已过 search 兜底或未启用 search 兜底）冷却 24 小时；临时失败/未轮到兜底冷却 10 分钟。
      if (!abortedBySwitch) {
        for (const [account, status] of missStatus) {
          const previous = entries.get(account) || {};
          const prevTriedAt = Number(lookupEntry(cached, account, { includeMiss: true })?.searchTriedAt || 0);
          const confirmedMissing = status === 'not-found' && (searchFallback === false || searchTried.has(account));
          const ttl = confirmedMissing ? NOT_FOUND_TTL : MISS_TTL;
          const entry = {
            ...previous,
            status: previous.name ? 'stale' : status,
            expiresAt: now + ttl,
            ...(searchTried.has(account) ? { searchTriedAt: now } : prevTriedAt ? { searchTriedAt: prevTriedAt } : {}),
          };
          entries.set(account, entry);
          updates[account] = entry;
        }
      }
      for (const account of chunks.flat()) {
        const prev = entries.get(account) || {};
        entries.set(account, { ...prev, status: prev.name ? 'stale' : 'pending' });
      }

      if (file && !abortedBySwitch && Object.keys(updates).length) {
        const merged = await mergeCache(file, updates, now);
        buildSourceIndex(merged);
        for (const account of wanted) {
          const latest = lookupEntry(merged, account, { now, includeMiss: true });
          const own = entries.get(account);
          if (latest?.name && latest.status === 'resolved' && Number(latest.expiresAt) > now
            && (own?.status !== 'resolved' || (rankOf(latest) >= rankOf(own) && Number(latest.resolvedAt || 0) >= Number(own?.resolvedAt || 0)))) {
            entries.set(account, latest);
          }
        }
      }
    } finally {
      for (const key of ownKeys) inFlight.delete(key);
      if (releaseOwn) releaseOwn();
    }
  } else {
    for (const account of pending) {
      const prev = entries.get(account) || {};
      entries.set(account, { ...prev, status: prev.name ? 'stale' : (maxCalls === 0 ? 'pending' : prev.status || 'unresolved') });
    }
    if (file && Object.keys(updates).length) {
      await mergeCache(file, updates, now);
    }
  }

  // 显示格式：只写人名；同名时不拼进正文，通过 duplicate=true 与 title=account 交由悬停区分。
  const duplicates = findDuplicateNames([...entries.entries()].map(([account, entry]) => [account, entry.name]));
  for (const [account, entry] of entries) {
    const clean = cleanSeedName(entry.name, account);
    const duplicate = Boolean(clean && duplicates.has(clean));
    entries.set(account, {
      ...entry,
      name: clean,
      displayName: clean || account,
      duplicate,
      title: duplicate ? account : '',
    });
  }

  buildSourceIndex(entries);
  return {
    entries,
    duplicates,
    stats: {
      total: wanted.length,
      resolved: [...entries.values()].filter(e => e.status === 'resolved' && e.name).length,
      unresolved: [...entries.values()].filter(e => !(e.status === 'resolved' && e.name)).length,
      calls,
      newlyResolved,
    },
  };
}

// 助理本机显示用「人名 工号」（2026-12-09 用户反馈：以前只显示「首字母+工号」的账号，希望和 WeLink 一样写全名加工号）。
// 工号取账号里的数字（l00123456 → 00123456，前导零保留）；人名没查到时照旧显示账号。只用于本机界面与交给本机助理的数据，不写进发出去的消息。
function personLabel(m) {
  if (!m) return '';
  if (m.mine) return '我';
  const acct = cleanName(String(m.account ?? ''));
  const name = cleanSeedName(m.senderName || m.sender || m.name || '', acct);
  const id = digitsRaw(acct);
  if (name && id.length >= 5) return `${name} ${id}`;
  return name || cleanName(m.sender || '') || acct;
}

function applyNames(messages, resolution) {
  const map = resolution?.entries;
  if (!map || !Array.isArray(messages)) return messages;
  return messages.map(m => {
    if (!m) return m;
    const e = lookupEntry(map, m.account, { includeMiss: true });
    if (!e) return m;
    const clean = cleanSeedName(e.name, m.account);
    const displayName = clean || m.account;
    return {
      ...m,
      sender: m.mine ? '我' : displayName,
      senderName: clean,
      nameDuplicate: Boolean(!m.mine && e.duplicate && clean),
      nameStatus: e.status,
      nameSource: e.source,
      nameResolvedAt: e.resolvedAt || null,
    };
  });
}

function applyConversationNames(conversations, resolution) {
  const map = resolution?.entries;
  if (!map || !Array.isArray(conversations)) return conversations;
  return conversations.map(c => {
    if (!c || c.group || !c.id) return c;
    const e = lookupEntry(map, c.id, { includeMiss: true });
    if (!e) return c;
    const clean = cleanSeedName(e.name, c.id);
    if (!clean) return c;
    return { ...c, name: clean, nameDuplicate: Boolean(e.duplicate), nameStatus: e.status };
  });
}

module.exports = {
  DAY,
  MISS_TTL,
  NOT_FOUND_TTL,
  safeAccount,
  cleanName,
  hasChinese,
  looksLikeAccount,
  stripAccountSuffix,
  cleanSeedName,
  cacheFile,
  cacheVersion,
  readCachedEntries,
  lookupEntry,
  lookupName,
  seedNamesMap,
  findDuplicateNames,
  formatContactName,
  personLabel,
  matchSearchPerson,
  matchContactDetailUser,
  saveResolvedNames,
  resolveNames,
  applyNames,
  applyConversationNames,
};
