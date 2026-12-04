'use strict';
// 会议采集打不开（画面被占用）时，告诉用户「可能是哪类程序」（2026-12-05）。
// 只读进程列表、按进程名认常见的录屏 / 直播 / 远程控制软件；从不结束、不操作任何进程。
// 正在被录的云会议窗口本身不算（它一直开着，列出来只会误导）。
// 只认用户会话里的前台程序：Session 0（系统服务）不算，*_service、gamebarftserver 这类随系统常驻的服务进程也不算——
// 装了没开、或系统自带的服务一直在，算进来会让没在用远控的人也看到「正开着向日葵 / ToDesk」。
const path = require('node:path');
const KNOWN = [
  [/^obs(32|64)?\.exe$/i, 'OBS（录屏）'],
  [/^bdcam\.exe$/i, 'Bandicam（录屏）'],
  [/^sharex\.exe$/i, 'ShareX（录屏）'],
  [/^(camrecorder|camtasia\w*)\.exe$/i, 'Camtasia（录屏）'],
  [/^evcapture\.exe$/i, 'EV 录屏'],
  [/^screentogif\.exe$/i, 'ScreenToGif（录屏）'],
  [/^ocam\.exe$/i, 'oCam（录屏）'],
  [/^gamebar\.exe$/i, 'Xbox Game Bar（系统录屏）'],
  [/^todesk\.exe$/i, 'ToDesk（远程控制）'],
  [/^(sunloginclient|awesun)\.exe$/i, '向日葵（远程控制）'],
  [/^teamviewer\.exe$/i, 'TeamViewer（远程控制）'],
  [/^anydesk\.exe$/i, 'AnyDesk（远程控制）'],
];
function matchHolders(names) {
  const out = [];
  for (const name of names || []) for (const [re, label] of KNOWN) if (re.test(String(name).trim()) && !out.includes(label)) out.push(label);
  return out;
}
// tasklist /fo csv /nh 每行："映像名称","PID","会话名","会话#","内存使用"。会话# 为 0 的是系统服务，跳过。
function parseTasklist(csv) {
  const out = [];
  for (const line of String(csv || '').split(/\r?\n/)) {
    const cols = [...line.matchAll(/"([^"]*)"/g)].map(m => m[1]);
    if (!cols[0]) continue;
    if (cols.length >= 4 && cols[3].trim() === '0') continue;
    out.push(cols[0]);
  }
  return out;
}
// 用 System32 下的全路径，不靠 PATH 找（PATH 里同名程序不会被误调）。
const tasklistPath = () => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tasklist.exe');
function listHolders({ platform = process.platform, exec = require('node:child_process').execFile } = {}) {
  if (platform !== 'win32') return Promise.resolve([]);
  return new Promise(resolve => {
    try {
      exec(tasklistPath(), ['/fo', 'csv', '/nh'], { windowsHide: true, timeout: 3000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => resolve(error ? [] : matchHolders(parseTasklist(stdout))));
    } catch (_) { resolve([]); }
  });
}
module.exports = { listHolders, matchHolders, parseTasklist, tasklistPath };
