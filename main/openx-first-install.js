'use strict';
// 首次安装补记（2026-11-30）：免登录下载页上的「直链」不经内源计数接口，从直链下载安装的那一次内源统计不到。
// 下载页的直链都带一个来源标记（?src=hub-direct，见发版流水线 openx/pages-commit.js）；浏览器把下载来源写进安装包的
// Zone.Identifier（Windows 的「来自网络」标记，HostUrl 一行）。新装或覆盖安装后第一次启动时，在「下载」文件夹里找当前版本的
// 安装包：来源是带标记的直链，才补记这一次；走计数链接下的（内源已经记过）、Hub 自己下的（自己记过）都不带标记，不会重复记。
// 每个版本只查一次（结果记在 openx-first-install.json），找不到就不记。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MARK = 'src=hub-direct';
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_FILES = 400;
// 本版本的安装版与免安装版（附件原名；浏览器按直链保存时文件名可能是随机串，所以按来源地址认，不按文件名认）。
const fullFileRe = version => new RegExp(`^AIHubHuawei-(?:Setup-${version.replace(/\./g, '\\.')}\\.exe|${version.replace(/\./g, '\\.')}-win-x64\\.zip)$`, 'i');

function hostUrlOf(text) {
  const m = /^\s*HostUrl\s*=\s*(\S+)\s*$/mi.exec(String(text || ''));
  return m ? m[1] : '';
}
const withoutQuery = u => { try { const x = new URL(u); return x.origin + x.pathname; } catch { return ''; } };

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } }

// 「下载」文件夹里最近 30 天的 .exe / .zip，读各自的来源地址。
function scanDownloads({ dirs, now = Date.now, fsImpl = fs } = {}) {
  const out = [];
  for (const dir of dirs) {
    let names = [];
    try { names = fsImpl.readdirSync(dir); } catch { continue; }
    for (const name of names.slice(0, MAX_FILES)) {
      if (!/\.(exe|zip)$/i.test(name)) continue;
      const file = path.join(dir, name);
      try {
        const st = fsImpl.statSync(file);
        if (!st.isFile() || now() - st.mtimeMs > MAX_AGE_MS) continue;
        const zone = fsImpl.readFileSync(file + ':Zone.Identifier', 'utf8');
        const host = hostUrlOf(zone);
        if (host) out.push({ file, host });
      } catch { /* 没有来源标记或读不了就跳过 */ }
    }
  }
  return out;
}

async function checkFirstInstall({ version, recorder, openxSource, fetchImpl, dataDir, dirs = [path.join(os.homedir(), 'Downloads')],
  now = Date.now, fsImpl = fs, logger = console } = {}) {
  const v = String(version || '').trim();
  if (!v || !recorder || !dataDir) return { status: 'skipped', reason: '缺少参数' };
  if (typeof recorder.isEnabled === 'function' && !recorder.isEnabled()) return { status: 'skipped', reason: '下载记录已关闭' };
  const stateFile = path.join(dataDir, 'openx-first-install.json');
  const st = readJson(stateFile);
  st.checked = st.checked && typeof st.checked === 'object' ? st.checked : {};
  if (st.checked[v]) return { status: 'skipped', reason: '这一版已经查过' };
  const done = (result) => {
    st.checked[v] = { at: now(), status: result.status };
    const keys = Object.keys(st.checked);
    if (keys.length > 50) for (const k of keys.slice(0, keys.length - 50)) delete st.checked[k];
    try { fsImpl.mkdirSync(dataDir, { recursive: true }); fsImpl.writeFileSync(stateFile, JSON.stringify(st)); } catch { /* 下次再查 */ }
    return result;
  };
  const already = typeof recorder.statusFor === 'function' ? recorder.statusFor(v) : null;
  if (already && already.status === 'recorded') return done({ status: 'skipped', reason: '这一版已经计过' });
  let pages;
  try { pages = await openxSource.loadPages({ fetchImpl }); } catch (e) { return { status: 'skipped', reason: '读不到版本索引：' + (e && e.message) }; }
  // 当前版本在内源上的安装包：直链地址（去掉查询串）→ 发布与附件编号。
  const re = fullFileRe(v), byUrl = new Map();
  for (const rec of pages.records || []) {
    for (const p of pages.details.get(String(rec.id)) || []) {
      if (!re.test(p.originalFileName)) continue;
      const key = withoutQuery(p.url);
      if (key) byUrl.set(key, { releaseId: rec.id, releaseVersion: rec.version, packageId: p.id != null ? p.id : null, file: p.originalFileName });
    }
  }
  if (!byUrl.size) return done({ status: 'skipped', reason: '内源上没有这一版的安装包' });
  const hit = scanDownloads({ dirs, now, fsImpl }).find(x => x.host.includes(MARK) && byUrl.has(withoutQuery(x.host)));
  if (!hit) return done({ status: 'skipped', reason: '没找到从直链下载的安装包' });
  const meta = byUrl.get(withoutQuery(hit.host));
  try {
    const r = await recorder.record({ version: v, ...meta, projectName: openxSource.projectName ? openxSource.projectName() : '', kind: 'manual-installer' });
    logger.info?.(`[openx-first-install] 直链安装 ${v}：${r && r.status}`);
    return done({ status: r && r.status === 'recorded' ? 'recorded' : 'tried', file: meta.file });
  } catch (e) {
    return { status: 'failed', reason: e && e.message ? e.message : String(e) };
  }
}

module.exports = { checkFirstInstall, scanDownloads, hostUrlOf, MARK };
