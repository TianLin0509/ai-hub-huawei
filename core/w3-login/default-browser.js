'use strict';
// 认出这台电脑的默认浏览器（2026-12-14）：只用来给「用 Chrome 登录」按钮起名字，认不出就叫「用默认浏览器登录」。
// 读当前用户 http 协议的关联（HKCU\…\UrlAssociations\http\UserChoice 的 ProgId）：登录回调地址是 http://，
// Windows 允许 http、https 分别关联不同浏览器，按实际打开的协议认（复审 Codex P1-1）。不改注册表、不起浏览器。
// reg.exe 后台无窗口运行（windowsHide），3 秒超时；非 Windows 或读失败一律返回 ''。
const { execFile } = require('child_process');

const KEY = 'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\http\\UserChoice';

// ProgId → 浏览器类别。只认几种常见的，其余（含 360、QQ 浏览器等国产壳）返回 ''，按钮用通用说法。
function browserFromProgId(progId) {
  const p = String(progId || '').trim();
  if (/^ChromeHTML/i.test(p)) return 'chrome';
  if (/^MSEdgeHTM/i.test(p)) return 'edge';
  if (/^FirefoxURL/i.test(p)) return 'firefox';
  return '';
}

// reg query 的输出里取 ProgId 的值（REG_SZ）。
function parseRegOutput(text) {
  const m = /^\s*ProgId\s+REG_SZ\s+(\S.*?)\s*$/mi.exec(String(text || ''));
  return m ? m[1] : '';
}

function detectDefaultBrowser({ platform = process.platform, run = null, timeoutMs = 3000 } = {}) {
  if (platform !== 'win32') return Promise.resolve('');
  const exec = run || (() => new Promise(resolve => {
    execFile('reg.exe', ['query', KEY, '/v', 'ProgId'], { windowsHide: true, timeout: timeoutMs }, (err, stdout) => resolve(err ? '' : String(stdout || '')));
  }));
  return Promise.resolve().then(exec).then(out => browserFromProgId(parseRegOutput(out))).catch(() => '');
}

module.exports = { detectDefaultBrowser, browserFromProgId, parseRegOutput };
