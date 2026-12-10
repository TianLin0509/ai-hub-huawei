'use strict';
// 本机 Outlook 邮件检索的轻量门面（怠速零开销，用户 12-09 18:42 红线）：
//   - 启动只加载本文件（node:fs / node:path），不起定时器、不起子进程、不加载检索服务。
//   - 是否装了经典版 Outlook 只用 fs.existsSync 查几条已知安装路径，结果缓存；没检测到就不给任何会话挂 MCP。
//   - 检索服务（service.js）、PowerShell 适配层只在第一次真的查邮件时才加载。
const fs = require('node:fs');
const path = require('node:path');

const OFFICE_DIRS = ['Office16', 'Office15'];
function outlookCandidates(env = process.env) {
  const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432].filter(Boolean);
  const out = [];
  for (const root of [...new Set(roots)]) {
    for (const dir of OFFICE_DIRS) {
      out.push(path.join(root, 'Microsoft Office', 'root', dir, 'OUTLOOK.EXE'));
      out.push(path.join(root, 'Microsoft Office', dir, 'OUTLOOK.EXE'));
    }
  }
  return out;
}

function createOutlookMailGate({ dataDir, env = process.env, existsSync = fs.existsSync, loadService = null, platform = process.platform, serviceDeps = {} } = {}) {
  let detected = null, settings = null, service = null;
  const settingsFile = dataDir ? path.join(dataDir, 'outlook-mail', 'settings.json') : '';
  const readSettings = () => {
    if (settings) return settings;
    settings = {};
    if (settingsFile) { try { settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8')) || {}; } catch { settings = {}; } }
    return settings;
  };
  const gate = {
    // 测试或特殊环境可用 CLAUDE_HUB_OUTLOOK_MAIL=1/0 强制开关（=1 只用于假 Outlook 的隔离测试）。
    available() {
      if (detected !== null) return detected;
      if (env.CLAUDE_HUB_OUTLOOK_MAIL === '0') return (detected = false);
      if (env.CLAUDE_HUB_OUTLOOK_MAIL === '1') return (detected = true);
      if (platform !== 'win32') return (detected = false);
      detected = outlookCandidates(env).some(p => { try { return existsSync(p); } catch { return false; } });
      return detected;
    },
    // 用户在抽屉里点了「关闭邮件检索」：不再给会话挂工具。
    enabled() { return gate.available() && readSettings().disabled !== true; },
    settings() { return { ...readSettings() }; },
    saveSettings(patch) {
      settings = { ...readSettings(), ...patch };
      if (!settingsFile) return settings;
      fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
      const tmp = settingsFile + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(settings, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, settingsFile);
      return settings;
    },
    loaded() { return !!service; },
    service(deps = {}) {
      if (service) return service;
      const make = loadService || (() => require('./service').createOutlookMailService);
      service = make()({ gate, ...serviceDeps, ...deps });
      return service;
    },
    // 关闭抽屉 / 退出：清掉内存里的结果缓存。
    dispose() { try { service?.dispose?.(); } catch { /* 无害 */ } },
  };
  return gate;
}

module.exports = { createOutlookMailGate, outlookCandidates };
