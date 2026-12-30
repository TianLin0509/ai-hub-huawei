'use strict';

// 启动时 state.json（会话和群聊的总表）读坏的提示文案（负责人 #1075）。info 来自主进程 core/state-store.js lastLoadRecovery()。
function message(info) {
  if (!info || typeof info !== 'object') return '';
  if (info.tailRestored) return `上个版本漏加载的 ${info.tailRestored} 个历史会话已经找回，左侧可以照常打开。`;
  const when = info.backupAt ? new Date(info.backupAt).toLocaleString('zh-CN', { hour12: false }) : '';
  const kept = info.corruptCopy ? `读坏的那份已另存为 ${info.corruptCopy}，没有删。` : '';
  if (info.restored) {
    return `会话和群聊的总表（state.json）${info.reason || '读不通'}，已改用备份 state.json.bak${when ? `（${when} 的）` : ''}恢复。`
      + `这之后新建或改过的会话、群聊，Hub 会从各自的文件里补回；如果仍有缺的，请在左侧搜索或从「历史会话」里找回。${kept}`;
  }
  return `会话和群聊的总表（state.json）${info.reason || '读不通'}，而且没有可用的备份 state.json.bak。`
    + `Hub 已从各会话、各群聊自己的文件里尽量找回；没找回的请先不要删数据目录里的文件，联系维护者处理。${kept}`;
}

module.exports = { message };
