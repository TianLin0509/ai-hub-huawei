'use strict';
// 网页链接的打开方式（Issue #526）：卡片、群聊里的网页链接默认在内置预览里打开；
// 按住 Ctrl（macOS 为 Cmd）再点，直接交给系统默认浏览器，省掉「先预览、再点外部打开」两步。
// 只认单独的 Ctrl/Cmd + 左键：Shift、Alt 组合留给别的手势，不在这里抢。
function wantsExternalBrowser(event) {
  if (!event || !(event.ctrlKey || event.metaKey)) return false;
  if (event.shiftKey || event.altKey) return false;
  return event.button == null || event.button === 0;
}

function isWebHref(href) {
  return /^https?:\/\//i.test(String(href || ''));
}

// 交给系统浏览器；失败时把原因交给 onError，让界面给出一句人话提示（不静默吞掉）。
async function openInExternalBrowser(href, { shell, onOpened, onError } = {}) {
  try {
    // 只放行原文就是 http(s):// 开头的地址；%68ttps:// 这类编码过的协议、file:、javascript: 一律不交给系统。
    if (!isWebHref(href)) throw new Error('不是网页地址，已拦下');
    if (!shell || typeof shell.openExternal !== 'function') throw new Error('系统浏览器不可用');
    await shell.openExternal(href);
    if (typeof onOpened === 'function') onOpened(href);
    return true;
  } catch (error) {
    if (typeof onError === 'function') onError(error, href);
    return false;
  }
}

module.exports = { wantsExternalBrowser, isWebHref, openInExternalBrowser };
