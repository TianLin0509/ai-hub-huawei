'use strict';
// 工作目录 .mcp.json 写成「中性」内容（2026-12-11，助理类会话串号修复）。
// 交互式 CodeAgent 和 CodeAgent serve 只认工作目录里的 .mcp.json（session-manager syncCodeAgentProjectMcp 的注释），
// 同一个工作目录的几个会话（电脑、手机、简报助理；会议的两条工作线）各写一份，后写的覆盖先写的，
// 改放进这个会话自己的启动环境；工具进程是 CLI / serve 的子进程，会继承到本会话的值（绿区 2615 真机 9cd65abb0：
// 同目录中性 .mcp.json，两台助理专用 serve、两个交互式终端并发，各自的工具进程拿到的都是自己的值）。
// 写进文件的内容对同目录的每个会话都一样，原子改名、内容不变不重写；非 HUB_ 的变量（用户自己登记的 MCP 配置）原样留在条目里。
// 注意：条目里留下的变量会压过继承来的值，所以旧版本留下的带编号的文件必须在启动时改写成中性内容（这里每次启动都核对）。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const HOIST_KEY = /^HUB_[A-Z0-9_]+$/;
// 记下这次放进会话环境的变量名：共享 serve 由第一个会话的环境拉起，要按这个名单把它们清掉（core/codeagent-serve.js serveEnv）。
const KEYS_VAR = 'HUB_SESSION_MCP_ENV_KEYS';
const PROJECT_MCP_MARK = '.mcp.json.hub-owned';
// 管住没经名单登记的来路（各提供者经 opts.extraEnv 注入的按会话变量，审查 F11 P1-1）。
const PER_SESSION_KEY = /^HUB_(?:COMPANY_ASSISTANT|COMPANY_TOOLSET|OUTLOOK|PET|MEETING|ASSISTANT|W3_READER|ONEBOX_MCP|LOCAL_DOCS|SESSION_MCP_ENV_KEYS)(?:_|$)/;

// servers：{ 名字: { command, args, env, ... } } → { servers: 中性条目, env: 要放进会话环境的变量 }。
// 两个条目用同一个变量名却给了不同的值：不能合进同一个环境，两边都留在条目里，并在 clash 里列出；
// syncProjectMcp 见到 clash 就不落盘（HUB_ 变量不能写进共享的 .mcp.json，审查 F11 P2-2）。
function neutralize(servers) {
  const hoisted = {}, clash = new Set();
  for (const cfg of Object.values(servers || {})) {
    for (const [key, value] of Object.entries(cfg?.env || {})) {
      if (!HOIST_KEY.test(key) || key === KEYS_VAR) continue;
      if (Object.hasOwn(hoisted, key) && hoisted[key] !== String(value)) clash.add(key);
      else hoisted[key] = String(value);
    }
  }
  for (const key of clash) delete hoisted[key];
  const out = {};
  for (const [name, cfg] of Object.entries(servers || {})) {
    // 没带 env 的条目原样照抄（不平白多出一个空 env）。
    if (!cfg || typeof cfg !== 'object' || !cfg.env || typeof cfg.env !== 'object') { out[name] = cfg; continue; }
    const env = {};
    for (const [key, value] of Object.entries(cfg.env || {})) if (!Object.hasOwn(hoisted, key)) env[key] = value;
    out[name] = { ...cfg, env };
  }
  return { servers: out, env: hoisted, clash: [...clash] };
}

function applyHoisted(env, hoisted) {
  if (!env || !hoisted) return env;
  const keys = Object.keys(hoisted);
  if (!keys.length) return env;
  Object.assign(env, hoisted);
  const prev = String(env[KEYS_VAR] || '').split(',').filter(Boolean);
  env[KEYS_VAR] = [...new Set([...prev, ...keys])].join(',');
  return env;
}

function stripHoisted(env) {
  if (!env) return env;
  for (const key of String(env[KEYS_VAR] || '').split(',')) if (HOIST_KEY.test(key)) delete env[key];
  delete env[KEYS_VAR];
  for (const key of Object.keys(env)) if (PER_SESSION_KEY.test(key)) delete env[key];
  return env;
}

function registerSessionKeys(env, extra) {
  if (!env || !extra) return env;
  const keys = Object.keys(extra).filter(key => HOIST_KEY.test(key) && key !== KEYS_VAR);
  if (!keys.length) return env;
  const prev = String(env[KEYS_VAR] || '').split(',').filter(Boolean);
  env[KEYS_VAR] = [...new Set([...prev, ...keys])].join(',');
  return env;
}

// 原子写：临时文件名带进程号和随机串（几个会话同时启动不互相踩临时文件），内容和现有的一样就不写。
function writeAtomic(file, body, fsModule = fs) {
  try { if (fsModule.readFileSync(file, 'utf8') === body) return false; } catch { /* 还没有 */ }
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fsModule.writeFileSync(tmp, body, { mode: 0o600 });
  // Windows 上 .mcp.json 被别的进程或杀毒短暂占用时稍等重试（core/fs-rename-retry，审查 F11 P1-2）。
  try { if (fsModule === fs) require('./fs-rename-retry').renameSync(tmp, file); else fsModule.renameSync(tmp, file); } catch (error) { try { fsModule.unlinkSync(tmp); } catch { /* 已不在 */ } throw error; }
  return true;
}

// 只写 Hub 数据目录里的工作目录，不碰用户自己的项目；旁边留标记文件，没有 Hub 工具时只删自己写过的那份。
// 返回要放进这个会话启动环境的变量（调用方用 applyHoisted 合进去）；没写或写不了返回 {}。
function syncProjectMcp(cwd, hubConfigFile, hubDataDir, fsModule = fs) {
  try {
    if (!cwd || !hubDataDir) return {};
    const rel = path.relative(path.resolve(hubDataDir), path.resolve(cwd));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || require('./data-dir').isUserWorkspaceRelative(rel)) return {};
    const file = path.join(cwd, '.mcp.json'), mark = path.join(cwd, PROJECT_MCP_MARK);
    let mcpServers = {};
    if (hubConfigFile) {
      try { mcpServers = JSON.parse(String(fsModule.readFileSync(hubConfigFile, 'utf8')).replace(/^﻿/, '')).mcpServers || {}; } catch { mcpServers = {}; }
    }
    if (Object.keys(mcpServers).length) {
      if (fsModule.existsSync(file) && !fsModule.existsSync(mark)) { console.warn('[codeagent] 工作目录已有别人的 .mcp.json，不覆盖：', file); return {}; }
      const neutral = neutralize(mcpServers);
      if (neutral.clash.length) {
        // 同名 HUB_ 变量取值冲突：中性化不了，不落盘；Hub 以前写的那份（可能带旧编号）一并删掉，免得旧值压过会话环境。
        console.warn('[project-mcp] 两个工具条目的 ' + neutral.clash.join(',') + ' 取值不同，不写工作目录 .mcp.json：', file);
        if (fsModule.existsSync(mark)) fsModule.rmSync(file, { force: true });
        return neutral.env;
      }
      // 写不进也照样把变量交给会话环境：多放几个本会话自己的变量没有害处，文件里留着的旧值仍会压过它们（只记日志）。
      // 空目录冷启动先写标记再写文件：几个会话同时启动时，后来者不会看到「有 .mcp.json 没标记」而误当成别人的（审查 F11 P1-2）。
      let markMadeNow = false;
      try {
        if (!fsModule.existsSync(mark)) { fsModule.writeFileSync(mark, 'AI Hub 写的 .mcp.json；没有 Hub 工具时 Hub 会删掉它\n'); markMadeNow = true; }
        writeAtomic(file, JSON.stringify({ mcpServers: neutral.servers }, null, 2), fsModule);
      } catch (error) {
        console.warn('[codeagent] 写工作目录 .mcp.json 失败：', error.message);
        if (markMadeNow && !fsModule.existsSync(file)) { try { fsModule.rmSync(mark, { force: true }); } catch { /* 留着也只是多个标记 */ } }
      }
      return neutral.env;
    }
    if (fsModule.existsSync(mark)) {
      fsModule.rmSync(file, { force: true });
      fsModule.rmSync(mark, { force: true });
    }
    return {};
  } catch (error) { console.warn('[codeagent] 写工作目录 .mcp.json 失败：', error.message); return {}; }
}

module.exports = { HOIST_KEY, KEYS_VAR, PROJECT_MCP_MARK, PER_SESSION_KEY, neutralize, applyHoisted, stripHoisted, registerSessionKeys, writeAtomic, syncProjectMcp };
