'use strict';

const { familyOf, versionOf, SAFE_ID } = require('./model-catalog.cjs');

// #2992（12-22）：公司上游在流里回的是后端真实名（maas-deepseek-v4-1-flash-261017），请求里是目录别名
// （maas-deepseek-v4.1-flash-volcengine-codeagent），严格相等就把 Codex 每一轮都掐断。只放过「同一个模型」：
// 两边把 . _ 空格 / 当 -、去掉线路 / 供应商标签后，家族 + 版本 + 规格词必须完全一致；版本段里的数字一律保留。
// 只对「末尾」的 4 位以上日期 / 构建戳网开一面（重档审查 P1：不能放过明确指定的不同日期版本）：
//   两边都有：相同，或短的是长的末尾（1017 ↔ 261017）才算同一个；只有上游有：目录别名不带戳、后端带构建戳，放行；
//   只有请求有：用户明确点了那一版，上游回的不带戳，拦。换家族 / 版本 / 规格、不认识的标签，照旧当成上游换了模型拦下。
const ROUTE_TAGS = new Set(['maas', 'codeagent', 'volcengine', 'volcano', 'ascend']);
function modelParts(name) {
  const tokens = String(name || '').toLowerCase().replace(/[._\s/]+/g, '-').split('-').filter(t => t && !ROUTE_TAGS.has(t));
  const stamp = tokens.length > 1 && /^\d{4,}$/.test(tokens[tokens.length - 1]) ? tokens.pop() : '';
  return { core: tokens.join('-'), stamp };
}
const sameStamp = (a, b) => a === b || (a.length !== b.length && (a.length > b.length ? a.endsWith(b) : b.endsWith(a)) && Math.min(a.length, b.length) >= 4);
function sameUpstreamModel(requested, upstream) {
  if (!requested || !upstream) return false;
  if (requested === upstream) return true;
  const a = modelParts(requested), b = modelParts(upstream);
  if (!a.core || a.core !== b.core) return false;
  if (a.stamp && b.stamp) return sameStamp(a.stamp, b.stamp);
  return !a.stamp; // 只有上游带戳（或都不带）放行；只有请求带戳拦
}

// 实际回执中，菜单 GLM-5.3-CodeAgent-Auto 的作答名为 Glm-5.3；也见过实际由 DeepSeek 作答。
// 只根据回答提供的证据判断。只有显式矛盾才打断普通会话；独立复核必须有正向证据。
function compareReply(requested, upstream) {
  if (typeof requested !== 'string' || typeof upstream !== 'string' ||
      !SAFE_ID.test(requested) || !SAFE_ID.test(upstream)) return 'unknown';
  const clean = name => name.toLowerCase().replace(/-auto$/, '').replace(/^dsv41$/, 'deepseek-v4.1-flash');
  const a = clean(requested), b = clean(upstream);
  if (sameUpstreamModel(a, b)) return 'match';
  const family = familyOf(a), seen = familyOf(b);
  if (!family || !seen) return 'unknown';
  if (family !== seen) return 'mismatch';
  const version = versionOf(a), otherVersion = versionOf(b);
  if (version && otherVersion && version !== otherVersion) return 'mismatch';
  const variant = v => /(?:^|[-_.])(flash|pro|air|lite|plus|max)(?=$|[-_.])/.exec(v)?.[1];
  if (variant(a) && variant(b) && variant(a) !== variant(b)) return 'mismatch';
  const x = modelParts(a), y = modelParts(b);
  if (x.stamp && y.stamp && !sameStamp(x.stamp, y.stamp)) return 'mismatch';
  return 'unknown';
}

module.exports = { sameUpstreamModel, compareReply };
