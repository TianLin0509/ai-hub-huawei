'use strict';
// 桌宠窗口的 preload：只开放桌宠自己用的几条 IPC。
const { contextBridge, ipcRenderer } = require('electron');

ipcRenderer.on('hub-pet:theme', (_event, state) => {
  document.body?.classList.toggle('dark', state?.dark === true);
});

function on(channel, fn) {
  if (typeof fn !== 'function') return;
  ipcRenderer.on(channel, (_event, payload) => fn(payload));
}

contextBridge.exposeInMainWorld('hubPet', {
  ready: () => ipcRenderer.send('hub-pet:ready'),
  hit: (value) => ipcRenderer.send('hub-pet:hit', !!value),
  // 2026-12-05：zone＝点在头（摸头）还是肚子（戳一下）。
  press: (target, zone) => ipcRenderer.send('hub-pet:press', { target: String(target || 'pet'), zone: zone === 'head' ? 'head' : 'belly' }),
  release: () => ipcRenderer.send('hub-pet:release'),
  bodyBox: (box) => ipcRenderer.send('hub-pet:body-box', box && typeof box === 'object' ? { left: +box.left || 0, right: +box.right || 0, top: +box.top || 0, bottom: +box.bottom || 0, role: String(box.role || '').slice(0, 40) } : null),
  menu: () => ipcRenderer.send('hub-pet:menu'),
  // 2026-12-05：鼠标在身上按住 Ctrl 滚轮调大小；final=true 是停手 600ms 后的那一次（写盘）。
  scale: (value, final) => ipcRenderer.send('hub-pet:scale', { scale: Number(value), final: final === true }),
  // 2026-11-12：鼠标在身上来回蹭 = 摸摸。
  pet: () => ipcRenderer.send('hub-pet:pet'),
  openNotice: (item, inbox = false) => ipcRenderer.send('hub-pet:open-notice', { id: String(item && item.id || ''), sessionId: item && item.sessionId ? String(item.sessionId) : '', inbox: inbox === true }),
  // 2026-11-09：通知卡片（停留、收起）、问助理输入框。
  hold: (on) => ipcRenderer.send('hub-pet:hold', on === true),
  dismiss: () => ipcRenderer.send('hub-pet:dismiss'),
  // 2026-12-05：面板逐条已读 / 全部已读；卡片「另有 N 个」「10 分钟后」。
  dotRead: (id) => ipcRenderer.send('hub-pet:dot-read', String(id || '').slice(0, 160)),
  // 复审 P1-1/P1-2：「全部已读」带上面板里显示的 id；卡片按钮带卡片 id，主进程核对后经 onCardResult 回报成没成。
  dotReadAll: (ids) => ipcRenderer.send('hub-pet:dot-read-all', Array.isArray(ids) ? ids.slice(0, 200).map(id => String(id || '').slice(0, 160)) : []),
  cardMore: (id) => ipcRenderer.send('hub-pet:card-more', String(id || '').slice(0, 160)),
  cardLater: (id) => ipcRenderer.send('hub-pet:card-later', String(id || '').slice(0, 160)),
  // 第二轮：等你确认卡上的「允许一次 / 拒绝」，action 只认 allow / deny，主进程核对后经 onCardResult 回报。
  cardApprove: (id, action) => ipcRenderer.send('hub-pet:card-approve', { id: String(id || '').slice(0, 160), action: action === 'allow' || action === 'deny' ? action : '' }),
  onCardResult: (fn) => on('hub-pet:card-result', fn),
  // 2026-11-17：闲聊气泡下的回应按钮（up 喜欢 / down 少说 / snooze 久坐提醒晚 20 分钟）。
  reply: (id, choice) => ipcRenderer.send('hub-pet:reply', { id: String(id || '').slice(0, 160), choice: String(choice || '').slice(0, 12) }),
  ask: (text, enableAssistant = false, meeting = false) => ipcRenderer.send('hub-pet:ask', { text: String(text || '').slice(0, 2000), enableAssistant: enableAssistant === true, ...(meeting === true ? { meeting: true } : {}) }),
  // 2026-12-24：会议前台卡片和小胶囊上的按钮。
  meet: (action, value) => ipcRenderer.send('hub-pet:meet', { action: String(action || '').slice(0, 16), value: String(value || '').slice(0, 16) }),
  askClose: () => ipcRenderer.send('hub-pet:ask-close'),
  // Issue #32：详情面板开着时「只在提醒时出现」不躲。
  panelOpen: (on) => ipcRenderer.send('hub-pet:panel-open', on === true),
  inboxExpand: () => ipcRenderer.send('hub-pet:inbox-expand'),
  inboxCollapse: () => ipcRenderer.send('hub-pet:inbox-collapse'),
  // 2026-11-17 r27c：点会话状态灯直达那个会话。
  openSession: (id) => ipcRenderer.send('hub-pet:open-session', String(id || '').slice(0, 160)),
  // 2026-11-17 r27f：悬停快捷钮（问 / 信 / 摸）、系统偏好（减少动态效果）、鼠标靠近。
  quick: (type) => ipcRenderer.send('hub-pet:quick', String(type || '').slice(0, 12)),
  prefs: (p) => ipcRenderer.send('hub-pet:prefs', { reducedMotion: !!(p && p.reducedMotion) }),
  onNear: (fn) => on('hub-pet:near', fn),
  onAskOpen: (fn) => on('hub-pet:ask-open', fn),
  onAskResult: (fn) => on('hub-pet:ask-result', fn),
  onState: (fn) => on('hub-pet:state', fn),
  onMotion: (fn) => on('hub-pet:motion', fn),
  onPanel: (fn) => on('hub-pet:panel', fn),
  onPanelRemove: (fn) => on('hub-pet:panel-remove', fn),
  onInboxStatus: (fn) => on('hub-pet:inbox-status', fn),
  onProbe: (fn) => on('hub-pet:probe', fn),
});
