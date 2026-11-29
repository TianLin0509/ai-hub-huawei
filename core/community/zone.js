'use strict';
// 本机所在网络区域（2026-11-29，社区分区统计用）：只读 CodeAgent 自己缓存的 .cac.json 里两个字段——区域名（enterpriseNetworkZoneCache）
// 和区域字母（enterpriseUserDetailCache.region：y/g/b）。与 core/company-proxy/upstream-profile.mjs 的 detectCodeAgentZone 同一口径，
// 这里是同步的轻量版，不加载公司反代那一套模块。读不到、格式不对就返回空串（汇总时算「其他」）。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ZONES = ['yellow', 'green', 'blue'];
const LETTERS = { y: 'yellow', g: 'green', b: 'blue' };
const MAX_BYTES = 4 * 1024 * 1024;

function cacheFiles(env = process.env, home = env.USERPROFILE || os.homedir()) {
  const files = [];
  const dir = String(env.CODEAGENT3_CONFIG_DIR || '') || (home ? path.join(home, '.cac') : '');
  if (dir && path.isAbsolute(dir)) files.push(path.join(dir, '.cac.json'));
  if (home && path.isAbsolute(home)) files.push(path.join(home, '.cac.json'));
  return files;
}

function readCaches(files) {
  const out = [];
  for (const file of files) {
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.size > MAX_BYTES) continue;
      const j = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      if (j && typeof j === 'object') out.push({ word: j.enterpriseNetworkZoneCache, letter: j.enterpriseUserDetailCache && j.enterpriseUserDetailCache.region });
    } catch { /* 读不到换下一个 */ }
  }
  return out;
}

function detectZoneSync({ env = process.env, home } = {}) {
  const caches = readCaches(cacheFiles(env, home));
  for (const c of caches) { const w = String(c.word || '').toLowerCase(); if (ZONES.includes(w)) return w; }
  for (const c of caches) { const l = String(c.letter || '').toLowerCase(); if (Object.hasOwn(LETTERS, l)) return LETTERS[l]; }
  return '';
}

module.exports = { detectZoneSync, cacheFiles, ZONES };
