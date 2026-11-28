'use strict';
// 快捷键表与「待你看」的挂载（页面不允许内联脚本，这里单独一个文件）。
// 主页「接着做」已由主页工作清单（renderer/home-workbench.js）取代，不再挂到主页。
require('./shortcut-help').mount({ document, escapeHtml });
// 底栏会话胶囊点「等你 / 未读」复用这里的跳转（window.__hubAttentionJump）。
window.__hubAttentionJump = require('./attention-jump').mount({ document, getSessions: () => sessions, getActiveSessionId: () => activeSessionId, selectSession,
  getLeadMap: () => require('./attention-jump').leadMapFrom(window.__teamUi, sessions, typeof meetings === 'undefined' ? {} : meetings) });
