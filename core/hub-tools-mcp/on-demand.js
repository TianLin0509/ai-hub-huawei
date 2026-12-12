'use strict';
// Hub 小工具的「勾选清单」和「命令行按需调用」（2026-12-10 包2 第二版）。
// - catalog：新建会话「MCP 工具」弹层里的勾选项：这台 Hub 有哪几样、现在能不能用（不能用写原因）、用户上次勾了哪些。
//   判据只读内存状态或做轻量文件检查，不起进程、不开定时器。
// - invokeTool：hub w3 read / hub onebox read / hub mail search / hub pet remind 走到这里，直接调各服务在 Hub 主进程里的同一个入口
//   （MCP 工具进程原来也是经本机接口回调到这里），不起 MCP 进程；命令行进程本身跑完就退。
const selection = require('./selection');

const LABELS = Object.freeze({
  w3: { name: 'w3 文档读取与搜索', desc: '读 w3 页面、搜 w3 内容（只读）' },
  onebox: { name: 'OneBox 文档与表格', desc: '读 OneBox 文档、表格，列云空间文件' },
  mail: { name: '本机 Outlook 邮件', desc: '检索、阅读本机经典版 Outlook 的邮件（只读）' },
  pet: { name: '桌宠提醒', desc: '让 AI 定到点提醒（仅 CodeAgent 会话）' },
});

const safe = fn => { try { return fn(); } catch { return undefined; } };

// probes：每一样一个 { exists(), available(), reason }。exists 为假的不列（这个版本没有这项功能）。
function catalog(probes = {}, picked = []) {
  const chosen = new Set(selection.normalize(picked) || []);
  const items = [];
  for (const key of selection.KEYS) {
    const probe = probes[key];
    if (!probe || safe(() => probe.exists()) !== true) continue;
    const available = safe(() => probe.available()) === true;
    items.push({ key, ...LABELS[key], available, reason: available ? '' : (probe.reason || '这台电脑现在用不了'), on: chosen.has(key) });
  }
  return { items, picked: [...chosen].filter(key => items.some(item => item.key === key)) };
}

// 命令行能调的工具 → 归哪一样。写表格不开放命令行（要在会话里勾 OneBox 并开表格写入）。
const TOOL_KEY = Object.freeze({
  w3_read_page: 'w3', w3_search: 'w3',
  onebox_read: 'onebox', onebox_space_list: 'onebox',
  outlook_mail_search: 'mail', outlook_mail_read: 'mail',
  pet_remind_create: 'pet',
});

// services：{ w3, onebox, assistantTools, petEnabled }，前三样各自的 invoke({ name, arguments, callerSessionId })。
// petEnabled：桌宠开着没有（关着时会话里也不挂提醒工具，命令行同样拦下，返工 #3；已挂着的 MCP 照旧不受影响）。
function createToolInvoker(services = {}) {
  return async function invokeTool(sessionId, tool, args = {}) {
    const name = String(tool || '');
    const key = Object.hasOwn(TOOL_KEY, name) ? TOOL_KEY[name] : null;
    if (!key) throw new Error('不认识的工具：' + name);
    const input = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    const request = { name, arguments: input, callerSessionId: String(sessionId || '') };
    if (key === 'w3') { const svc = safe(() => services.w3?.()); if (!svc) throw new Error('这台 Hub 没有 w3 读取功能'); return svc.invoke(request); }
    if (key === 'onebox') { const svc = safe(() => services.onebox?.()); if (!svc) throw new Error('这台 Hub 没有 OneBox 功能'); return svc.invoke(request); }
    if (name === 'pet_remind_create' && safe(() => services.petEnabled?.()) !== true) throw new Error('桌宠没开，定不了提醒；请先在设置里打开桌宠');
    const tools = safe(() => services.assistantTools?.());
    if (!tools) throw new Error(key === 'mail' ? '这台 Hub 没有本机邮件检索功能' : '这台 Hub 没有桌宠提醒功能');
    return tools.invoke(request);
  };
}

module.exports = { LABELS, TOOL_KEY, catalog, createToolInvoker };
