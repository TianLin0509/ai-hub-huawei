'use strict';
// 公司助理各用途后台会话的标题（service.js 建会话用；渲染端按它认出简报会话，不弹「回答已完成」通知，Issue #121）。
const TITLES = Object.freeze({ desk: '公司助理', phone: '公司助理 · 手机', brief: '公司助理 · 简报', ppt: 'PPT 素材助理' });

module.exports = { TITLES };
