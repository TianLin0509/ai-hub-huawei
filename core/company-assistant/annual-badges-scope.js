'use strict';
// 年度徽章能读哪些私聊的权限快照：登录账号、筛选模式与白/黑名单、归档开关。旧弹窗（main/ipc/annual-badges.js）和新页签共用。
const fs = require('node:fs'), path = require('node:path');
const { effectiveFilterMode, ownExtraIds } = require('./data');
const { sameStrict } = require('../self-distill/self-ids');
// owner 可由调用方给定：后台任务在登录续期的空档里也要能核对范围有没有变。
function snapshot(service, owner = service.archive.owner()) {
  if (!owner || service.closed || !service.archive.enabled()) return null;
  const rawSettings = service.settings();
  const {
    filterMode: rawFilterMode,
    allowConversations: rawAllowConversations,
    allowKeywords: rawAllowKeywords,
    ignoreKeywords: rawIgnoreKeywords,
    ignoreConversations: rawIgnoreConversations,
    archive,
    phone,
  } = rawSettings;
  const filterMode = effectiveFilterMode(rawSettings);
  // 只复用该登录账号已绑定的额外账号，不自动认领旧设置。
  const extraIds = phone?.extraIdsOwner && sameStrict(phone.extraIdsOwner, owner)
    ? ownExtraIds({ phone }, owner) : [];
  // 按有效筛选模式裁剪生效名单：切回「全量收取」或「白名单」时，保留的历史黑名单不再幽灵拦截；
  // 切到「黑名单」时也不携带未生效的白名单，保持各消费者与 fingerprint 口径严格一致（P1-6）。
  const settings = {
    filterMode,
    allowConversations: filterMode === 'whitelist' ? (Array.isArray(rawAllowConversations) ? rawAllowConversations : []) : [],
    allowKeywords: filterMode === 'whitelist' ? (Array.isArray(rawAllowKeywords) ? rawAllowKeywords : []) : [],
    ignoreKeywords: filterMode === 'blacklist' ? (Array.isArray(rawIgnoreKeywords) ? rawIgnoreKeywords : []) : [],
    ignoreConversations: filterMode === 'blacklist' ? (Array.isArray(rawIgnoreConversations) ? rawIgnoreConversations : []) : [],
    archive,
    extraIds,
  };
  // settings() 遇损坏文件会返回默认设置，读取私聊时不允许因此放开范围。
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(service.defaultDir || service.dir, 'settings.json'), 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.archive === false) return null;
    if ('filterMode' in raw && (typeof raw.filterMode !== 'string' || raw.filterMode !== rawFilterMode)) return null;
    const rawMap = {
      ignoreKeywords: rawIgnoreKeywords,
      ignoreConversations: rawIgnoreConversations,
      allowKeywords: rawAllowKeywords,
      allowConversations: rawAllowConversations,
    };
    for (const [key, loaded] of Object.entries(rawMap)) {
      if (key in raw && (!Array.isArray(raw[key]) || JSON.stringify(raw[key]) !== JSON.stringify(loaded))) return null;
    }
  } catch (e) { if (e.code !== 'ENOENT') return null; }
  return { owner, settings, fingerprint: JSON.stringify([service.dir, owner, settings]) };
}
module.exports = { snapshot };
