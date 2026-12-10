'use strict';

// 新手攻略清单（2026-12-10）：读 core/guide-blogs.json，给底栏「新手指引」弹窗和各页角落「使用指南」用。
// 链接只放行模板里那一个站点的 https 地址（稼先帖子），postId 必须是 32 位十六进制；不合格的条目当作「即将上线」，不出链接。
const DATA = require('./guide-blogs.json');
const { DEFAULT_DOMAIN } = require('./company-domain');

const POST_ID_RE = /^[0-9a-f]{32}$/;

// 模板里的 {companyDomain} 换成内置公司域名（和考勤、论坛同一来源）；拿不到域名时整份清单不出链接。
function templateOf(data = DATA) {
  const raw = String(data.linkTemplate || '');
  if (!raw.includes('{companyDomain}')) return raw;
  return DEFAULT_DOMAIN ? raw.split('{companyDomain}').join(DEFAULT_DOMAIN) : '';
}

function templateUrl(data = DATA) {
  try { return new URL(templateOf(data).replace('{postId}', '0'.repeat(32))); } catch { return null; }
}

// 允许打开的站点：只认模板里的主机名（不在代码里另写一份内网域名）。
function allowedHost(data = DATA) {
  const url = templateUrl(data);
  return url && url.protocol === 'https:' && !url.port ? url.hostname : '';
}

function publishedIds(data = DATA) {
  return new Set((Array.isArray(data.items) ? data.items : []).filter(item => item && item.status === 'published' && POST_ID_RE.test(String(item.postId || ''))).map(item => item.postId));
}

// 规范化并校验：只放行「模板站点 + 帖子详情路径 + 清单里已发布的 postId + 模板的其余参数」，返回规范化后的地址；
// 不是字符串、含空白或反斜杠、带端口或账号、换了路径或参数的一律返回空串（交给系统浏览器的只会是这里返回的值）。
function normalizeGuideUrl(href, data = DATA) {
  const tpl = templateUrl(data);
  const host = allowedHost(data);
  if (!tpl || !host || typeof href !== 'string' || !href || /[\s\\]/.test(href)) return '';
  // 原文就得以「https://站点/」开头：不收写了端口（含 :443、:0443 这类会被解析器吞掉的写法）、账号或大小写变体的地址
  if (!href.startsWith(`https://${host}/`)) return '';
  let url;
  try { url = new URL(href); } catch { return ''; }
  if (url.protocol !== 'https:' || url.hostname !== host || url.port || url.username || url.password || url.hash) return '';
  if (url.pathname !== tpl.pathname) return '';
  const want = [...tpl.searchParams.keys()].sort().join('&');
  const got = [...url.searchParams.keys()].sort().join('&');
  if (want !== got || [...url.searchParams.keys()].length !== new Set(url.searchParams.keys()).size) return '';
  for (const [key, value] of tpl.searchParams) if (key !== 'postId' && url.searchParams.get(key) !== value) return '';
  const postId = url.searchParams.get('postId');
  if (!POST_ID_RE.test(postId || '') || !publishedIds(data).has(postId)) return '';
  return url.href;
}

function isAllowedUrl(href, data = DATA) {
  return !!normalizeGuideUrl(href, data);
}

function linkFor(item, data = DATA) {
  if (!item || item.status !== 'published' || !POST_ID_RE.test(String(item.postId || ''))) return '';
  return normalizeGuideUrl(templateOf(data).replace('{postId}', item.postId), data);
}

// 弹窗用：按分组排好，每条带可点的链接（即将上线的 href 为空）。
function guideGroups(data = DATA) {
  const items = Array.isArray(data.items) ? data.items : [];
  return (Array.isArray(data.groups) ? data.groups : []).map(group => ({
    id: String(group.id), name: String(group.name || group.id), hint: String(group.hint || ''),
    items: items.filter(item => item && item.group === group.id).map(item => ({
      ep: String(item.ep || ''), title: String(item.title || ''), learn: String(item.learn || ''), href: linkFor(item, data),
    })),
  })).filter(group => group.items.length);
}

// 页面角落用：功能入口选择器 → 已发布的那篇攻略（没有或还没发就不在表里）。
function entryGuides(data = DATA) {
  const map = new Map();
  for (const item of Array.isArray(data.items) ? data.items : []) {
    const href = linkFor(item, data);
    if (!href) continue;
    for (const entry of Array.isArray(item.entries) ? item.entries : []) {
      if (!map.has(entry)) map.set(entry, { ep: String(item.ep), title: String(item.title), href });
    }
  }
  return map;
}

module.exports = { templateOf, DATA, POST_ID_RE, allowedHost, normalizeGuideUrl, isAllowedUrl, linkFor, guideGroups, entryGuides };
