'use strict';

// 一份判定同时服务目录展示和下载核对。只收完整普通文件，不抽掉脚本再冒充已装好。
const { isSafeRelPath } = require('../community-plaza/catalog');
const limit = 400;
const docs = /\.(?:md|mdx|txt|ya?ml|json|csv|rst|toml|tsv|ini|xml|png|webp|jpe?g)$/i;
const unsupported = '含脚本、嵌套技能或特殊附件，请按原仓库说明安装';
const invalid = '内源目录或文件校验未通过，未安装。请重新扫描后重试';

function inspect(rows) {
  if (!Array.isArray(rows) || !rows.length) throw Error(invalid);
  if (rows.length > limit) throw Error('附件超过 400 项，请按原仓库说明安装');
  const files = [], names = new Set();
  for (const row of rows) {
    const rel = row?.rel;
    if (typeof rel !== 'string' || !isSafeRelPath(rel)) throw Error(invalid);
    const key = rel.normalize('NFC').toLowerCase();
    if (names.has(key) || key.split('/').some(s => s.startsWith('.') || s === 'node_modules')) throw Error(invalid);
    names.add(key);
    if (row.type === 'tree' && /^0?40000$/.test(row.mode)) continue;
    if (row.type !== 'blob' || !/^100(?:644|755)$/.test(row.mode)) throw Error(invalid);
    if (!docs.test(rel) || key.endsWith('/skill.md')) throw Error(unsupported);
    files.push(row);
  }
  if (!files.some(f => f.rel === 'SKILL.md')) throw Error(invalid);
  return files;
}
module.exports = { inspect, limit, invalid, unsupported };
