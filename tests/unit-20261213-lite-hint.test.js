'use strict';
// 失败互指（core/web-roundtable/lite-hint.js，2026-12-13）：登录、人机验证、额度、网页打不开这几类报错才指向 AI圆桌lite；
// 脚本内部英文原文、网页关闭或休眠、成员还在回答等不附链接。谷歌登录交接没成按主进程给的结构化原因识别
// （关窗、取消、启动失败不附；从假 Chrome 到界面横幅的整条链路见 unit-20261213-google-login-hint.test.js）。
// 下载页地址只放在内源配置里，界面文件不写死地址。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { liteHintKind, googleLoginFailed, litePageUrl, HINT_TEXT, LINK_TEXT, GOOGLE_HINT_REASONS } = require('../core/web-roundtable/lite-hint');
const openx = require('../core/app-update/openx-config');

const ROOT = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('四类报错附链接：登录、人机验证、额度、网页打不开（含 lite 0.9.1 原文与 Hub 自己的报错）', () => {
  const cases = [
    ['该网页尚未登录。请在原网页登录后再发送；未发送本轮提问。', 'login'],
    ['网页要求登录后才继续回答，本轮没有收到完整回答。请在原网页登录后重试；不会自动重发。', 'login'],
    ['未找到可用输入框。请先打开网页完成登录或验证。', 'login'],
    ['输入框已消失，请检查登录状态。', 'login'],
    ['Please log in to continue', 'login'],
    ['网页要求人机验证，请先在原网页完成验证。', 'verification'],
    ['网页要求人机验证。请在原网页完成后重新提取；不会自动重发。', 'verification'],
    ['网页提示额度已用完（今日对话次数已达上限），未发送本轮提问。请等待额度恢复或在原网页处理。', 'quota'],
    ['已点击发送，但网页提示额度已用完（请明天再来）', 'quota'],
    ['找不到 chat.deepseek.com 的地址，请检查网络后重试。', 'unreachable'],
    ['kimi.com 连接超时，请检查网络或稍后重试。', 'unreachable'],
    ['无法连接 www.doubao.com，请检查网络或稍后重试。', 'unreachable'],
    ['网页未能打开：net::ERR_FAILED', 'unreachable'],
    ['真浏览器未能打开网页', 'unreachable'],
  ];
  for (const [text, kind] of cases) assert.equal(liteHintKind(text), kind, text);
  assert.ok(liteHintKind('网页 60 秒内没有打开完成，请点开原网页查看网络或登录'));
});

test('lite 0.10.0 起的人话报错同样能认出（同步新脚本后不用改这里）', () => {
  const cases = [
    ['网页需要登录：请点「打开网页」登录后，再点「重新发送」。本轮还没有发出。', 'login'],
    ['网页跳到了登录页。请点「打开网页」登录后，再点「重新发送」。', 'login'],
    ['网页要求人机验证：请点「打开网页」完成验证后，再点「重新发送」。本轮还没有发出。', 'verification'],
    ['网页提示额度已用完或请求太频繁：请等额度恢复，或点「换人」。本轮还没有发出。', 'quota'],
    ['网页打不开（网络不通、代理问题，或该网站在当前网络不可用）。请点「打开网页」检查后再试。', 'unreachable'],
  ];
  for (const [text, kind] of cases) assert.equal(liteHintKind(text), kind, text);
});

test('不附链接：脚本英文原文、网页关闭或休眠、成员还在回答、没装 Chrome、空报错', () => {
  for (const text of [
    'Could not establish connection. Receiving end does not exist.',
    'Receiving end does not exist',
    '网页脚本未就绪',
    '网页已关闭或休眠，回答没读完。重新打开网页后点「重新提取」。',
    '这位成员的下属网页已关闭。',
    '这位成员还在进行中',
    'Hub 重启前这位成员已经发出提问，回答没读完。可点「重新提取」接着读，不会重发。',
    '网页没有确认操作，请打开原网页检查。',
    '没找到 Chrome 或 Edge，真浏览器打不开网页',
    '', '   ', null, undefined,
  ]) assert.equal(liteHintKind(text), '', String(text));
});

test('谷歌登录交接没成：按主进程给的结构化原因判断，关窗、取消、启动失败不推荐（审查第 3 项，用上层包装后的真实提示）', () => {
  const item = (notice, noticeReason) => ({ noticeBad: true, notice, noticeReason });
  // 不附：用户自己关掉登录窗口（「关掉那个窗口即为取消」）、网页休眠或关闭时取消、登录助手的 Chrome 没起来、已有登录窗口开着
  assert.equal(googleLoginFailed(item('谷歌登录没有完成：登录窗口已关闭', 'closed')), false);
  assert.equal(googleLoginFailed(item('谷歌登录没有完成：调试连接已断开', 'closed')), false);
  assert.equal(googleLoginFailed(item('谷歌登录没有完成：这个网页已休眠或关闭', 'canceled')), false);
  assert.equal(googleLoginFailed(item('谷歌登录没有完成：真 Chrome 启动失败：spawn C:\\Chrome\\chrome.exe ENOENT', 'launch')), false);
  assert.equal(googleLoginFailed(item('谷歌登录没有完成：真 Chrome 25 秒内没有启动完成', 'launch')), false);
  assert.equal(googleLoginFailed(item('谷歌登录没有完成：谷歌登录窗口已经开着，请先在那个 Chrome 窗口里完成，或关掉它再试', 'busy')), false);
  // 附：谷歌或网站没接受这次登录、打不开谷歌登录页、10 分钟没完成
  assert.equal(googleLoginFailed(item('网站没有接受这次谷歌登录，网页仍要求登录。过一分半钟再点登录可重试。', 'rejected')), true);
  assert.equal(googleLoginFailed(item('谷歌没有接受同步过来的登录，网页仍要求登录。过一分半钟再点登录可重试。', 'rejected')), true);
  assert.equal(googleLoginFailed(item('谷歌登录没有完成：这个 Chrome 会被谷歌认成自动化程序，登录会被拒，请把这条提示反馈给维护者', 'rejected')), true);
  assert.equal(googleLoginFailed(item('谷歌登录没有完成：真 Chrome 打不开谷歌登录页（net::ERR_CONNECTION_TIMED_OUT），请检查网络或代理', 'network')), true);
  assert.equal(googleLoginFailed(item('谷歌登录没有完成：10 分钟内没有完成，已取消', 'timeout')), true);
  // 不按文字猜：没带原因的（意外报错、别的提示）一律不附；不是出错提示也不附
  assert.equal(googleLoginFailed(item('谷歌登录没有完成：浏览器没有响应：Page.navigate', '')), false);
  assert.equal(googleLoginFailed({ noticeBad: true, notice: '谷歌登录没有完成：登录窗口已关闭' }), false);
  assert.equal(googleLoginFailed({ noticeBad: false, notice: '谷歌登录已交给真 Chrome：请在弹出的 Chrome 窗口里选择谷歌账号', noticeReason: 'rejected' }), false);
  assert.equal(googleLoginFailed(item('没能打开新的浏览器窗口：spawn failed', '')), false);
  assert.equal(googleLoginFailed(null), false);
  // 附链接的原因都是主进程真会给出的原因
  const { LOGIN_FAILURES } = require('../main/web-google-login');
  for (const reason of GOOGLE_HINT_REASONS) assert.ok(LOGIN_FAILURES.includes(reason), reason);
});

test('下载页地址：取内源配置里的 8279 免登录页；配置缺失或不是 https 时不出链接', () => {
  const url = litePageUrl();
  assert.equal(url, openx.downloadPageByProject[8279]);
  assert.ok(url.startsWith(new URL(openx.fileSite).origin + '/'), url);
  assert.match(url, /\/gitbook\/project\/8279\/AI-Roundtable-Lite_hub-pages\/_book\/$/);
  assert.equal(litePageUrl({ downloadPageByProject: {} }), '');
  assert.equal(litePageUrl({ downloadPageByProject: { 8279: 'http://example.invalid/' } }), '');
  assert.equal(litePageUrl({}), '');
});

test('文案与接线：正式文案；两个界面都从配置取地址、点了用系统浏览器打开，不写死地址', () => {
  assert.equal(HINT_TEXT, '也可以在 Chrome 中使用 AI圆桌lite，直接使用 Chrome 已有的登录状态。');
  assert.equal(LINK_TEXT, '获取 AI圆桌lite');
  for (const [file, attr] of [['renderer/web-sessions-ui.js', 'data-ws-lite'], ['renderer/web-roundtable-ui.js', 'data-wrt-lite']]) {
    const src = read(file);
    assert.ok(src.includes("require('../core/web-roundtable/lite-hint')"), file);
    assert.ok(src.includes(attr), `${file} 缺 ${attr}`);
    assert.ok(src.includes("ipcRenderer.invoke('open-external-url', url)"), file);
    assert.doesNotMatch(src, /openx\./i, `${file} 不应写死内源地址`);
  }
});
