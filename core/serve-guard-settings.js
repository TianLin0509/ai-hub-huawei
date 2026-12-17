'use strict';
// 个人共享 serve（普通 CodeAgent 卡片、分身镜像、工具按需网关）的叠加设置（--settings 的 permissions.deny），2026-12-17。
//
// 为什么要它：终端方式靠同步 PreToolUse hook（upload-guard，core/claude-hook-integration.js）拦「往我方服务器上传」，
// 但 serve 方式不执行 PreToolUse hook（12-05 真机核实）；普通卡片又是免确认档（bypassPermissions），命令行工具不发权限请求，
// 进程内守卫（core/member-card-gate.js）根本不会被问到。绿区 12-17 实测：同一条上传写法终端拦、普通卡片照常执行。
// 叠加设置在 PowerPoint 拦截之外再加「上传写法 + 我方服务器」的 deny；命中时 serve 直接拒，免确认档也照拒（PowerPoint 拦截 12-11 同法核实）。
// 不受限的电脑、读不到我方服务器（没配对）时，内容与原来一样（只有 PowerPoint 拦截，文件名也不变），行为不变。
//
// 带了上传 deny 的设置文件：
//   - 文件名带内容摘要（codeagent-serve-guard-<摘要>.json）：配对线路变了换新文件，codeagent-serve-host acquireHost 按路径比对，
//     空闲的旧 serve 换新、在用的等它空闲后换（与 PowerPoint 开关变化同一条路）。
//   - required=true：serve 不接受这份设置时不去掉设置硬起（不带 settingsOptional），按启动失败退回终端方式（终端有 hook 兜着）。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PREFIX = 'codeagent-serve-guard-';

// 受限电脑上往我方服务器的上传 deny；不受限、公开版、读不到主机时返回 []。
function uploadDenyRules() {
  // eslint-disable-next-line no-unreachable
  return [];
}

// 返回 { file, required, failed? }：file 为空表示不带叠加设置（不挡会话启动）；required=true 表示设置里有上传拦截，起 serve 时不许去掉；
// failed：需要上传拦截但设置文件没写成，调用方不得起这台 serve（按启动失败改走终端）。
function sharedServeSettings(dataDir, { env = process.env, fsModule = fs, uploadDeny = uploadDenyRules } = {}) {
  const ppt = require('./powerpoint-guard');
  let upload = [];
  try { upload = uploadDeny() || []; } catch { upload = []; }
  if (!upload.length) return { file: ppt.serveSettingsFile(dataDir, { env, fsModule }), required: false };
  if (!dataDir) return { file: '', required: false };
  const deny = require('./permission-rule-lint').keepValid([...(ppt.enabled(env) ? ppt.DENY : []), ...upload], 'serve-guard');
  const body = JSON.stringify({ permissions: { deny } }, null, 2);
  const file = path.join(dataDir, 'member-card-settings', PREFIX + crypto.createHash('sha256').update(body).digest('hex').slice(0, 12) + '.json');
  try {
    let same = false;
    try { same = fsModule.readFileSync(file, 'utf8') === body; } catch { /* 还没有 */ }
    if (!same) {
      fsModule.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fsModule.writeFileSync(tmp, body, 'utf8');
      try { fsModule.renameSync(tmp, file); } catch (error) { try { fsModule.unlinkSync(tmp); } catch { /* 已不在 */ } throw error; }
    }
    return { file, required: true };
  } catch (error) {
    // 写不进去：不退回只有 PowerPoint 拦截的那份（审查 P0-3）。failed 交给调用方，起 serve 时按启动失败报出（codeagent-serve-host startBlocker），
    // 会话改走终端（终端有 upload-guard hook）并记冷却。
    const failed = '上传拦截设置没写成，这次改用终端方式：' + String(error && error.message || error).slice(0, 120);
    console.warn('[serve-guard-settings] ' + failed);
    return { file, required: true, failed };
  }
}

module.exports = { sharedServeSettings, uploadDenyRules, PREFIX };
