'use strict';
// 一键更新的版本清单 latest.json（2026-10-13，公司版）。发版时由 scripts/prepare-release.js 在 CI 里
// 按真正打出来的包生成，GitHub Release 和阿里云放同一份。客户端只信清单里的大小和 sha256。
//
// {
//   "schema": 1, "product": "AI Hub Community", "version": "1.0.1", "publishedAt": "...", "notes": ["..."],
//   "runtime": { "electron": "41.2.0", "native": { "node-pty": "1.1.0" } },
//   "incremental": { "file": "AIHubHuawei-1.0.1-update.gz", "bytes": 7467767, "sha256": "..." },
//   "incrementalDelta": { "file": "…-update-delta.gz", "bytes": 9000000, "sha256": "…",
//                         "requires": [{ "path": "app.asar.unpacked/…exe", "bytes": 80568759, "sha256": "…" }] },
//   "installer":   { "file": "AIHubHuawei-Setup-1.0.1.exe", "bytes": 94000000, "sha256": "..." }
// }
//
// 增量包只换 app.asar 和 app.asar.unpacked 里不属于依赖的文件；Electron 或原生依赖的版本变了
// （runtime 对不上）就只能走完整安装包。
// incrementalDelta（v3.1.3）：只带这一版变了的文件，requires 列出「本机应该已经是这个样子」的文件。
// 客户端下载前先按 requires 核对本机，全部对上才下小包，否则回到 incremental（完整更新包）。
// old 客户端只认 incremental，所以它必须始终是完整的（schema 1）。
const fs = require('fs');
const path = require('path');

const SHA = /^[a-f0-9]{64}$/;
const FILE = /^[A-Za-z0-9._-]{1,120}$/;

function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v || '').trim());
  return m ? m.slice(1).map(Number) : null;
}
function compareVersions(a, b) {
  const x = parseVersion(a), y = parseVersion(b);
  if (!x || !y) throw new Error(`版本号无法比较：${a} / ${b}`);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

// 发版节奏（2026-10-24 用户）：只改末位 z 的小更新不打扰大家——不弹窗、不挂红点、左上角不提示，
// 只有在设置里点「检查更新」才看得到；x 或 y 变了才照常提醒。版本号读不懂时按「要提醒」处理。
function isNotableUpdate(current, latest) {
  const a = parseVersion(current), b = parseVersion(latest);
  if (!a || !b) return true;
  return a[0] !== b[0] || a[1] !== b[1];
}
// 主动提醒新版本的唯一判断（2026-12-05 定）：只有前两位（主.次）升了才提醒，每个新的主.次版本只提醒一次
// （见 updateNoticeKey）；只改末位完全不打扰（后台静默下载，下次重启生效）。清单标了 urgent（紧急/强制）照常提醒。
// 版本号读不懂：不提醒，也不报错。弹窗、设置红点、底栏、左上角标签、侧栏「已就绪」都只认这一个函数（经 latest.notify）。
function shouldNotifyUpdate(current, next, { urgent = false } = {}) {
  if (urgent === true) return true;
  const a = parseVersion(current), b = parseVersion(next);
  if (!a || !b) return false;
  return b[0] > a[0] || (b[0] === a[0] && b[1] > a[1]);
}
// 「同一个主.次版本只提醒一次」用的记号：5.7.0 和 5.7.3 同记为 5.7。
function updateNoticeKey(version) {
  const v = parseVersion(version);
  return v ? `${v[0]}.${v[1]}` : String(version || '');
}
function checkAsset(asset, label) {
  if (!asset || typeof asset !== 'object') throw new Error(`清单缺少${label}`);
  if (!FILE.test(String(asset.file || ''))) throw new Error(`清单里${label}的文件名不合规`);
  if (!Number.isInteger(asset.bytes) || asset.bytes < 1024 || asset.bytes > 600 * 1024 * 1024) throw new Error(`清单里${label}的大小不在允许范围`);
  if (!SHA.test(String(asset.sha256 || ''))) throw new Error(`清单里${label}的校验值无效`);
  return { file: asset.file, bytes: asset.bytes, sha256: asset.sha256 };
}

// 增量小包里的文件名只能是程序自己的文件（app.asar 或解包目录，不含 node_modules）。
const REL = /^app\.asar(\.unpacked\/(?!node_modules\/)[A-Za-z0-9._@%+()\[\]-]+(\/[A-Za-z0-9._@%+()\[\]-]+)*)?$/;

function checkDelta(asset) {
  const base = checkAsset(asset, '增量小包');
  const list = asset.requires;
  if (!Array.isArray(list) || list.length > 200) throw new Error('清单里增量小包的核对项不合规');
  const requires = list.map(item => {
    if (!item || !REL.test(String(item.path || '')) || !SHA.test(String(item.sha256 || ''))
      || (item.bytes !== undefined && (!Number.isInteger(item.bytes) || item.bytes < 0))) throw new Error('清单里增量小包的核对项不合规');
    return { path: item.path, sha256: item.sha256, ...(item.bytes !== undefined ? { bytes: item.bytes } : {}) };
  });
  if (asset.schema === 3) {
    if (!parseVersion(asset.baseVersion) || !asset.resultAsar || !SHA.test(String(asset.resultAsar.sha256 || ''))
      || !Number.isSafeInteger(asset.resultAsar.bytes) || asset.resultAsar.bytes < 16 || asset.resultAsar.bytes > 600 * 1024 * 1024
      || !requires.some(item => item.path === 'app.asar')
      || !requires.some(item => item.path === 'app.asar.unpacked/core/app-update/asar-delta-capability.json')) throw Error('清单里 ASAR 差量基线不合规');
    return { ...base, requires, schema: 3, baseVersion: asset.baseVersion,
      resultAsar: { bytes: asset.resultAsar.bytes, sha256: asset.resultAsar.sha256 } };
  }
  if (asset.schema !== undefined && asset.schema !== 2) throw Error('清单里增量小包格式不认识');
  return { ...base, requires };
}

function validateManifest(raw) {
  const m = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!m || m.schema !== 1) throw new Error('版本清单的格式不认识');
  if (!parseVersion(m.version)) throw new Error('版本清单里的版本号无效');
  const runtime = m.runtime && typeof m.runtime === 'object' ? m.runtime : null;
  if (!runtime || !/^\d+\.\d+\.\d+/.test(String(runtime.electron || ''))) throw new Error('版本清单缺少运行时信息');
  return {
    schema: 1,
    // 静默送达的远程总开关：万一哪一版静默替换出问题，发版时在清单里写 quiet:false，所有人立刻停止后台下载和退出时替换。
    quiet: m.quiet !== false,
    // 紧急 / 强制更新：末位变化也照常提醒（shouldNotifyUpdate）。
    ...(m.urgent === true ? { urgent: true } : {}),
    ...(m.canary && /^[a-f0-9]{40}$/.test(m.canary.sha) ? { canary: { sha: m.canary.sha } } : {}),
    product: String(m.product || ''),
    version: String(m.version).replace(/^v/, ''),
    publishedAt: String(m.publishedAt || ''),
    notes: Array.isArray(m.notes) ? m.notes.map(String).slice(0, 30) : [],
    runtime: { electron: String(runtime.electron), native: runtime.native && typeof runtime.native === 'object' ? { ...runtime.native } : {} },
    incremental: m.incremental ? checkAsset(m.incremental, '增量包') : null,
    incrementalDelta: m.incrementalDelta ? checkDelta(m.incrementalDelta) : null,
    installer: checkAsset(m.installer, '完整安装包'),
  };
}

// 本机运行时：Electron 版本 + app.asar.unpacked/node_modules 下各依赖的版本。
function currentRuntime({ resourcesPath = process.resourcesPath, electron = process.versions.electron } = {}) {
  const native = {};
  const dir = resourcesPath ? path.join(resourcesPath, 'app.asar.unpacked', 'node_modules') : null;
  if (dir && fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir)) {
      const candidates = name.startsWith('@') ? fs.readdirSync(path.join(dir, name)).map(n => `${name}/${n}`) : [name];
      for (const pkg of candidates) {
        try { native[pkg] = JSON.parse(fs.readFileSync(path.join(dir, pkg, 'package.json'), 'utf8')).version || ''; } catch (_) {}
      }
    }
  }
  return { electron: String(electron || ''), native };
}

function sameRuntime(a, b) {
  if (!a || !b || a.electron !== b.electron) return false;
  const keys = new Set([...Object.keys(a.native || {}), ...Object.keys(b.native || {})]);
  for (const k of keys) if ((a.native || {})[k] !== (b.native || {})[k]) return false;
  return true;
}

// 该怎么更新：none（已是最新）/ incremental（只换 app.asar 和解包文件）/ full（完整安装包），附一句人话原因。
// v3.1.3 起：只要清单里有 incrementalDelta，就先按它走小包（下载前核对 requires，对不上再回完整更新包）；
// 无论从哪一版过来都直接升到最新版，不需要逐版升级。
// allowSame（2026-10-28，core/edition-channel.js）：换成另一个版本的同版本号安装包时，版本号相同也照常更新。
// allowDowngrade（2026-11-16）：原先给「版本」页签回退旧版用；R35 已删掉回退界面，现在只有测试会传。
// 降级只用完整更新包（不走差量小包），运行时不一致的旧版不能降级。
function planUpdate(manifest, { version, runtime, allowSame = false, allowDowngrade = false }) {
  const cmp = compareVersions(manifest.version, version);
  if (allowDowngrade && cmp < 0) {
    if (!manifest.incremental) return { kind: 'none', reason: `v${manifest.version} 没有完整更新包，不能回退` };
    if (!sameRuntime(manifest.runtime, runtime)) return { kind: 'none', reason: `v${manifest.version} 的底层运行时和本机不同，不能回退` };
    return { kind: 'incremental', downgrade: true, reason: `回退到 v${manifest.version}：下载该版完整更新包，只换程序文件，设置和数据保留` };
  }
  if (cmp < 0 || (cmp === 0 && !allowSame)) return { kind: 'none', reason: `已是最新：v${version}` };
  if (!manifest.incremental && !manifest.incrementalDelta) return { kind: 'full', reason: '这一版只提供完整安装包' };
  if (!sameRuntime(manifest.runtime, runtime)) {
    const why = manifest.runtime.electron !== runtime.electron ? `底层运行时从 Electron ${runtime.electron} 升到 ${manifest.runtime.electron}` : '终端组件等原生依赖有变化';
    return { kind: 'full', reason: `${why}，需要完整安装包` };
  }
  return { kind: 'incremental', reason: manifest.incrementalDelta ? '只下载这一版变化的程序文件，直接升到最新版，不用逐版升级' : '只需下载变化的程序文件' };
}

module.exports = { parseVersion, compareVersions, isNotableUpdate, shouldNotifyUpdate, updateNoticeKey, validateManifest, currentRuntime, sameRuntime, planUpdate };
