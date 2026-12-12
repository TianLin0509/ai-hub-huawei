'use strict';
// 快捷键表与「待你看」的挂载（页面不允许内联脚本，这里单独一个文件）。
// 主页「接着做」已由主页工作清单（renderer/home-workbench.js）取代，不再挂到主页。
require('./shortcut-help').mount({ document, escapeHtml });
// 功能大全与入口悬停的「什么时候用」（2026-12-11，Issue #823 等）：放在快捷键后面挂，菜单项排在它后面。
try { window.__hubFeatureGuide = require('./feature-guide').mount({ document, window, showMessage: message => (typeof showToast === 'function' ? showToast(message) : undefined) }); } catch (error) { console.warn('[feature-guide] 初始化失败：', error.message); }
// 底栏会话胶囊点「等你 / 未读」复用这里的跳转（window.__hubAttentionJump）。
window.__hubAttentionJump = require('./attention-jump').mount({ document, getSessions: () => sessions, getActiveSessionId: () => activeSessionId, selectSession,
  getLeadMap: () => require('./attention-jump').leadMapFrom(window.__teamUi, sessions, typeof meetings === 'undefined' ? {} : meetings),
  // 「未读」跳转与底栏数字同一套名单（#112）：群聊走打开群聊，没有可跳的给一句提示。
  getMeetings: () => (typeof meetings === 'undefined' ? {} : meetings),
  getActiveMeetingId: () => (typeof activeMeetingId === 'undefined' ? null : activeMeetingId),
  selectMeeting: id => { if (typeof selectMeeting === 'function') void selectMeeting(id); },
  notify: message => (typeof showToast === 'function' ? showToast(message, 'info') : undefined) });
