'use strict';
// 一键反馈前先查版本（2026-12-16）：不少反馈来自老版本，新版可能已经修好。
// 同一次运行里 10 分钟内查过就直接用（成功结果 10 分钟、失败 1 分钟，由 loadPages 自己的缓存保证；这里再按结果缓存一层，免得重复解析）。
// 结果：latest（已是最新，或本机比索引还新）/ outdated（有更新的程序版）/ failed（读不到，不拦反馈）。

const { compareVersions } = require('./app-update/manifest');
const { SIG_FILE_SUFFIX } = require('./app-update/manifest-signing');
const MANIFEST_FILE = 'latest.json';
// 安装包 .exe / 免安装 .zip / 更新包 -update.gz、-update-delta.gz（core/app-update/manifest.js）。
const PACKAGE_RE = /\.(exe|zip|7z|gz)$/i;

const OK_TTL_MS = 10 * 60 * 1000;
const FAIL_TTL_MS = 60 * 1000;
const BUDGET_MS = 3000;
const PROGRAM_RE = /^(\d+\.\d+\.\d+)(?:\s|$)/;

const norm = v => String(v || '').trim().replace(/^v/i, '');
const validVersion = v => /^\d+\.\d+\.\d+/.test(norm(v));

// 索引里最新的程序版本号：版本名以 x.y.z 开头（可带「 更新包」等后缀），排除组件（room-runtime-2.1.0 等）和 member-*；
// details 给了就只认带版本清单 latest.json 和签名 latest.json.sig 的版本——手动更新只认这样的版本
// （openx-source fetchManifest），发版中途只传了一半的不算「最新」，免得提示升级却升不到（审查 P1-6）。只看索引里的附件名，不多发请求。
function latestProgramVersion(pages) {
  const records = pages && Array.isArray(pages.records) ? pages.records : [];
  const details = pages && pages.details && typeof pages.details.get === 'function' ? pages.details : null;
  let best = '';
  for (const r of records) {
    const m = PROGRAM_RE.exec(norm(r && r.version));
    if (!m) continue;
    if (details) {
      const files = details.get(String(r.id)) || [];
      const ok = f => f && /^https:\/\//i.test(String(f.url || ''));
      const has = name => files.some(f => ok(f) && String(f.originalFileName || '').toLowerCase() === name);
      // 还要有程序包本身（安装包或更新包），只传了清单没传包的不算（复审 r2）。
      const hasPackage = files.some(f => ok(f) && PACKAGE_RE.test(String(f.originalFileName || '')));
      if (!has(MANIFEST_FILE) || !has(MANIFEST_FILE + SIG_FILE_SUFFIX) || !hasPackage) continue;
    }
    if (!best || compareVersions(m[1], best) > 0) best = m[1];
  }
  return best;
}

function createVersionCheck({ loadPages, currentVersion, now = Date.now, budgetMs = BUDGET_MS } = {}) {
  let cached = null;   // { at, ttl, result }
  let inflight = null;
  const current = norm(typeof currentVersion === 'function' ? currentVersion() : currentVersion);

  async function run() {
    if (!validVersion(current)) return { status: 'failed', current, latest: '', reason: '读不到本机版本号' };
    if (typeof loadPages !== 'function') return { status: 'failed', current, latest: '', reason: '没有配置版本索引' };
    let timer;
    try {
      const pages = await Promise.race([
        Promise.resolve().then(() => loadPages()),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${Math.round(budgetMs / 1000)} 秒内没查到最新版本（超时）`)), budgetMs); }),
      ]);
      const latest = latestProgramVersion(pages);
      if (!latest) return { status: 'failed', current, latest: '', reason: '版本索引里没有程序版本' };
      return compareVersions(latest, current) > 0
        ? { status: 'outdated', current, latest, reason: '' }
        : { status: 'latest', current, latest, reason: '' };
    } catch (error) {
      return { status: 'failed', current, latest: '', reason: String((error && error.message) || error || '版本检查失败').slice(0, 120) };
    } finally { clearTimeout(timer); }
  }

  async function check({ force = false } = {}) {
    if (!force && cached && now() - cached.at <= cached.ttl) return { ...cached.result, cached: true };
    if (inflight) return inflight;
    inflight = run().then(result => {
      cached = { at: now(), ttl: result.status === 'failed' ? FAIL_TTL_MS : OK_TTL_MS, result };
      return result;
    }).finally(() => { inflight = null; });
    return inflight;
  }

  return { check, current: () => current };
}

// 写进反馈「环境 / 版本与系统」一节的一句（给维护人分诊用，只用中文，不进界面翻译）。只认 outdated / failed，其余返回空。
// 不碰用户写的正文：正文会被诊断拆分、截断、公开 Issue 过滤，且参与去重（审查 P1-1/2/3）。
function noteFor(gate) {
  if (!gate || typeof gate !== 'object') return '';
  const clean = s => String(s || '').replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 120);
  const v = s => (validVersion(s) ? 'v' + norm(s).slice(0, 24) : '');
  if (gate.status === 'outdated') {
    const cur = v(gate.current), latest = v(gate.latest);
    if (!cur || !latest) return '';
    return `落后，在用 ${cur}，最新是 ${latest}（已提示先升级，用户选择仍要反馈）`;
  }
  if (gate.status === 'failed') {
    const reason = clean(gate.reason);
    return `版本检查失败${reason ? '（' + reason + '）' : ''}`;
  }
  return '';
}

// 界面直接送来的 versionNote 一律丢掉，只认这里生成的。
function applyVersionNote(payload) {
  if (!payload || typeof payload !== 'object') return payload || {};
  const { versionGate, versionNote: _ignored, ...rest } = payload;
  const note = noteFor(versionGate);
  return note ? { ...rest, versionNote: note } : rest;
}

module.exports = { createVersionCheck, latestProgramVersion, noteFor, applyVersionNote, OK_TTL_MS, FAIL_TTL_MS, BUDGET_MS };
