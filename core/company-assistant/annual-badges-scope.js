'use strict';
// 年度徽章能读哪些私聊的权限快照：登录账号、忽略名单、归档开关。旧弹窗（main/ipc/annual-badges.js）和新页签共用。
const fs = require('node:fs'), path = require('node:path');
// owner 可由调用方给定：后台任务在登录续期的空档里也要能核对范围有没有变。
function snapshot(service, owner = service.archive.owner()) {
  if (!owner || service.closed || !service.archive.enabled()) return null;
  const { ignoreKeywords, ignoreConversations, archive, phone } = service.settings();
  // 只复用该登录账号已绑定的额外账号，不自动认领旧设置。
  const extraIds = phone?.extraIdsOwner && require('../self-distill/self-ids').sameStrict(phone.extraIdsOwner, owner)
    ? require('./data').ownExtraIds({ phone }, owner) : [];
  const settings = { ignoreKeywords, ignoreConversations, archive, extraIds };
  // settings() 遇损坏文件会返回默认设置，读取私聊时不允许因此放开范围。
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(service.defaultDir || service.dir, 'settings.json'), 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.archive === false) return null;
    for (const key of ['ignoreKeywords', 'ignoreConversations']) {
      if (key in raw && (!Array.isArray(raw[key]) || JSON.stringify(raw[key]) !== JSON.stringify(settings[key]))) return null;
    }
  } catch (e) { if (e.code !== 'ENOENT') return null; }
  return { owner, settings, fingerprint: JSON.stringify([service.dir, owner, settings]) };
}
module.exports = { snapshot };
