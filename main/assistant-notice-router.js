'use strict';
// 提醒总线上的一条提醒往哪走（2026-12-12 从 main.js 抽出来，便于单测）：窗口里的轻提示、助理页留存、右下角小卡。
// 「想看再看」的（3 级，见 core/notice-level.js）默认只留在助理页：记进今天栏、亮未读点，不出轻提示、不弹小卡。
// 安静要同时满足三条，缺一条就照常提醒——宁可多弹一条，不丢提醒：
//   1. 助理这项功能开着（关着时助理页打不开，留在里面等于看不到）；
//   2. 定级和设置都读得到（出错、设置还没就绪时按照常提醒算）；
//   3. 这条确实在助理页留住了（助理服务没起来、写盘失败就照常提醒）。
const NL = require('../core/notice-level');

// 交给右下角小卡的内容。级别在这里定好带过去：小卡那头只拿得到类别，拿不到编号和 tone，自己定不准。
// 点小卡去哪：考勤提醒去考勤页，团队来信去社区「我的团队」，其余去助理页（页面认固定编号 company-assistant）。
function cardPayload(notice) {
  return {
    sessionId: notice.page === 'attendance' ? 'page:attendance' : notice.kind === 'crew' ? (notice.sessionId || 'community-crew') : 'company-assistant',
    title: notice.title, body: notice.text, kind: 'assistant', noticeKind: notice.kind, noticeLevel: NL.noticeLevel(notice),
    ...(notice.kind === 'digest' ? { noticeId: notice.id } : {}),
  };
}

// petSettings() → 桌宠与回执的设置（里面有 notifyMinor）；assistantOn() → 助理功能开没开；keep(notice) → 记进助理页，记不住就抛错；
// toRenderer(payload) → 发给主窗口；skipCardInForeground(notice) → Hub 在前台且这条不要紧；showCard(payload) → 弹右下角小卡。
function createAssistantNoticeRouter({ petSettings, assistantOn, keep, toRenderer, skipCardInForeground, showCard, logger = console }) {
  const warn = (what, error) => { try { logger.warn?.('[company-assistant] ' + what, error && error.message); } catch { /* 日志出错不影响提醒 */ } };
  return function routeAssistantNotice(notice) {
    if (!notice) return 'ignored';
    let quiet = false;
    try { quiet = assistantOn() === true && NL.isQuietNotice(notice, petSettings()); } catch (error) { warn('notice level', error); quiet = false; }
    if (quiet) { try { keep(notice); } catch (error) { warn('keep notice', error); quiet = false; } }
    try { toRenderer(quiet ? { ...notice, quiet: true } : notice); } catch (error) { warn('notice to renderer', error); }
    if (quiet) return 'kept';
    // Hub 在前台：窗口里已有轻提示和未读点，不再弹桌面小卡（要紧的照弹）。判断出错就照弹。
    let skip = false;
    try { skip = skipCardInForeground(notice) === true; } catch (error) { warn('foreground check', error); }
    if (skip) return 'foreground';
    try { void showCard(cardPayload(notice)); } catch (error) { warn('notification', error); }
    return 'card';
  };
}

module.exports = { createAssistantNoticeRouter, cardPayload };
