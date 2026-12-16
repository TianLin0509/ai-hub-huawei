'use strict';
// 失败互指（2026-12-13）：AI 网页、网页圆桌遇到登录、人机验证、额度、网页打不开这几类问题时，在出错提示旁指向 AI圆桌lite
// （Chrome 扩展，直接用 Chrome 里已有的登录状态）。只在出错时出现，默认界面不变。
// 下载页地址在内源配置里（core/app-update/openx-config.js 的 downloadPageByProject），由界面经「open-external-url」用系统浏览器打开。
const LITE_PROJECT_ID = 8279;
const HINT_TEXT = '也可以在 Chrome 中使用 AI圆桌lite，直接使用 Chrome 已有的登录状态。';
const LINK_TEXT = '获取 AI圆桌lite';

// 按报错文字归类（lite 网页脚本和 Hub 自己的报错都是中文）。
// 不附链接的：脚本内部的英文原文（如 Receiving end does not exist）、网页关闭或休眠、成员还在回答、没装 Chrome 等——换到 Chrome 里也解决不了。
const KINDS = [
  ['login', /登录|\b(?:log|sign)[ -]?in\b/i],
  ['verification', /人机验证|安全验证|验证码|完成验证|\bcaptcha\b/i],
  ['quota', /额度|用量上限|次数上限|使用上限|请求(?:过于|太)频繁|\brate[ -]?limit|\busage limit|too many requests/i],
  ['unreachable', /网页打不开|网页未能打开|未能打开网页|没有打开完成|无法打开|无法连接|连接超时|找不到 ?\S+ ?的地址|安全连接未通过|网络拦截/],
];

// 返回 'login' | 'verification' | 'quota' | 'unreachable' | ''（不附链接）。
function liteHintKind(text) {
  const value = String(text || '');
  if (!value.trim()) return '';
  const hit = KINDS.find(([, re]) => re.test(value));
  return hit ? hit[0] : '';
}

// AI 网页的谷歌登录交接没成、且换到 Chrome 里有望解决时才附（2026-12-13 审查第 3 项）。
// 按主进程给的结构化原因判断（item.noticeReason，取自 main/web-google-login.js 的 loginFailure），不按文字猜：
// 上层把所有失败都包装成「谷歌登录没有完成：…」，连用户自己关掉登录窗口也带「谷歌」「登录」。
// 附：rejected 谷歌或网站没接受这次登录 | network 登录助手打不开谷歌登录页 | timeout 10 分钟没完成。
// 不附：canceled 取消（网页休眠或关闭、Hub 退出）| closed 用户关掉登录窗口 | launch 登录助手的 Chrome 没起来 | busy 已有登录窗口开着 | 没带原因。
const GOOGLE_HINT_REASONS = Object.freeze(['rejected', 'network', 'timeout']);
function googleLoginFailed(item) {
  return !!item?.noticeBad && GOOGLE_HINT_REASONS.includes(String(item?.noticeReason || ''));
}

// 免登录下载页；配置里没有（或不是 https）就返回空串，界面不出链接。
function litePageUrl(config) {
  try {
    const cfg = config || require('../app-update/openx-config');
    const url = cfg && cfg.downloadPageByProject && cfg.downloadPageByProject[LITE_PROJECT_ID];
    return typeof url === 'string' && /^https:\/\/\S+$/i.test(url) ? url : '';
  } catch { return ''; }
}

module.exports = { liteHintKind, googleLoginFailed, litePageUrl, HINT_TEXT, LINK_TEXT, LITE_PROJECT_ID, GOOGLE_HINT_REASONS };
