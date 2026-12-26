'use strict';
// w3 登录中心的 Edge 资料目录（2026-12-06）：<数据目录>/w3-login/edge-profile。
// 只放在 HUB-H 自己的数据目录下，不复制、不读用户自己的 Edge 资料。
//   - 首次创建写 Preferences：session.restore_on_startup=1（「继续上次浏览」，12-05 实测登录才能跨重启保留）；
//   - 每次启动前把上次的退出状态改成正常退出，强杀过也不出「恢复页面」、不丢会话；
//   - 删除和重建只认这一个目录，路径必须落在 <数据目录>/w3-login/ 里。
const fs = require('fs');
const path = require('path');
const { defaultBrowserHolds } = require('./profile-lock');

const ROOT_NAME = 'w3-login';
const PROFILE_NAME = 'edge-profile';

function paths(dataDir) {
  const root = path.join(dataDir, ROOT_NAME);
  return {
    root,
    profile: path.join(root, PROFILE_NAME),
    lock: path.join(root, 'profile.lock'),
    state: path.join(root, 'state.json'),
    stats: path.join(root, 'route-stats.json'),
  };
}

function readJsonResult(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { status: 'missing', value: undefined };
    return { status: 'error', code: (e && e.code) || 'READ_ERR', value: undefined };
  }
  try {
    return { status: 'ok', value: JSON.parse(raw) };
  } catch {
    return { status: 'error', code: 'PARSE_ERR', value: undefined };
  }
}
function readJson(file, fallback) {
  const r = readJsonResult(file);
  return r.status === 'ok' ? r.value : fallback;
}
function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

// 目标目录必须正好是 <数据目录>/w3-login/edge-profile（或其 broken 备份），防止误删别处。
function assertOwned(dataDir, target) {
  const root = path.resolve(dataDir, ROOT_NAME) + path.sep;
  const t = path.resolve(target);
  const name = path.basename(t);
  if (!t.startsWith(root) || path.dirname(t) + path.sep !== root || !(name === PROFILE_NAME || name.startsWith(PROFILE_NAME + '.broken-'))) {
    throw new Error('w3 登录资料路径不在 HUB-H 数据目录内，拒绝操作');
  }
  return t;
}

// 准备资料：没有就建并写「继续上次浏览」；有就确保该设置仍在、并把退出状态改成正常。返回 { dir, created }。
function prepareProfile(dataDir) {
  const { profile } = paths(dataDir);
  const created = !fs.existsSync(profile);
  const def = path.join(profile, 'Default');
  fs.mkdirSync(def, { recursive: true });
  const prefFile = path.join(def, 'Preferences');
  const prefs = readJson(prefFile, {}) || {};
  prefs.session = { ...(prefs.session || {}), restore_on_startup: 1 };
  prefs.profile = { ...(prefs.profile || {}), exit_type: 'Normal', exited_cleanly: true };
  try { fs.writeFileSync(prefFile, JSON.stringify(prefs)); } catch (e) { if (created) throw e; }
  // 首次运行向导、默认浏览器提示都不要出现在登录小窗里
  const localState = path.join(profile, 'Local State');
  if (!fs.existsSync(localState)) { try { fs.writeFileSync(localState, JSON.stringify({ browser: { has_seen_welcome_page: true } })); } catch { /* 少一层体验优化 */ } }
  return { dir: profile, created };
}

// Edge 自己的单实例锁：只探测、不删除（复审 agy V2-P0-2：删 lockfile 可能让两个 Edge 同时写一份资料）。
// Windows 上运行中的 Edge 以独占方式打开 lockfile，能以读写打开说明没人占用；崩溃留下的旧 lockfile 由 Edge 自己处理。
function clearStaleEdgeLock(dataDir) {
  const { profile } = paths(dataDir);
  return { busy: defaultBrowserHolds(profile) };
}

// 明确的损坏证据（负责人决定 ②）：Preferences 或 Local State 存在但不是合法 JSON。一般启动失败不算损坏，不重建。
function corruptionEvidence(dataDir) {
  const { profile } = paths(dataDir);
  for (const [name, f] of [['Preferences', path.join(profile, 'Default', 'Preferences')], ['Local State', path.join(profile, 'Local State')]]) {
    let raw;
    try { raw = fs.readFileSync(f, 'utf8'); } catch (e) { if (e.code === 'ENOENT') continue; return ''; }
    try { const v = JSON.parse(raw); if (!v || typeof v !== 'object' || Array.isArray(v)) return name; } catch { return name; }
  }
  return '';
}

function removeProfile(dataDir) {
  const { profile } = paths(dataDir);
  if (!fs.existsSync(profile)) return true;
  assertOwned(dataDir, profile);
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  return !fs.existsSync(profile);
}

// 资料损坏：先改名挪开（改名比删除更不容易被占用卡住），再删备份；删不掉的备份下次再清。
function resetProfile(dataDir, now = Date.now()) {
  const { root, profile } = paths(dataDir);
  if (fs.existsSync(profile)) {
    const bak = assertOwned(dataDir, path.join(root, `${PROFILE_NAME}.broken-${now}`));
    // 改名失败说明资料正被占用：不硬删（复审 Antigravity V2-P0-2），交给调用方报错。
    fs.renameSync(profile, bak);
  }
  sweepBroken(dataDir);
  return prepareProfile(dataDir);
}
function sweepBroken(dataDir) {
  const { root } = paths(dataDir);
  let names = [];
  try { names = fs.readdirSync(root); } catch (e) { return e.code === 'ENOENT'; }
  let removed = true;
  for (const n of names) {
    if (!n.startsWith(PROFILE_NAME + '.broken-')) continue;
    try { fs.rmSync(assertOwned(dataDir, path.join(root, n)), { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); }
    catch { removed = false; }
  }
  return removed;
}

module.exports = { paths, readJson, readJsonResult, writeJsonAtomic, assertOwned, prepareProfile, clearStaleEdgeLock, corruptionEvidence, removeProfile, resetProfile, sweepBroken, ROOT_NAME, PROFILE_NAME };
