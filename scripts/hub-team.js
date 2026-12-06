'use strict';
// 负责人组队的命令行入口（2026-11-01）。在 Hub 会话里运行：身份、端口、令牌都从会话环境变量读，
// 不需要额外配置。用法：
//   hub-team status
//   hub-team accounts
//   accounts 返回号池 rows、其他后端 backends 与混编配方 recommendedMix；CodeAgent 成员用 account 指定账号，其他后端写 kind、不写 account。
//   kind 可选 codeagent / claude / codex / deepseek-acp（DSH，也可写 dsh）。
//   省略 model 时沿用账号模型；不支持修改推理档位和速度。
//   hub-team propose --plan-file 计划.json        计划：{"goal":"…","members":[{"role":"…","task":"…","kind":"codeagent|claude|codex|deepseek-acp","account":"…","model":"…","cwd":"…","title":"…"}]}
//   赛马：{"goal":"…","race":true,"task":"所有参赛者做的同一道题","members":[{"account":"…","model":"…"},{"account":"…","model":"…"}]}（同题多人各做一版；交齐后 Hub 出成绩单，只叫醒负责人一次）
//   hub-team send --to lead|m1 --message "…" [--wake|--no-wake] [--interrupt] [--deliver]
//   hub-team send --to m1 --message-file 消息.md
//   hub-team read --id 12（短号数字或 msg-xxx 长编号）读取完整原文；仅本队负责人和消息参与者可读
//   hub-team allow --a m1 --b m2 [--off] [--reason "…"]
//   hub-team pass --to m1     负责人放行该成员最近被权限守卫拦下的那一条命令（30 分钟内原样重试一次有效）
//   hub-team restart --member m1
//   hub-team dismiss --member m1
const fs = require('node:fs');
const http = require('node:http');

function parse(argv, extraFlags = []) {
  const out = { _: [] };
  const flags = new Set(['wake', 'no-wake', 'interrupt', 'deliver', 'off', ...extraFlags]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const key = a.slice(2), next = argv[i + 1];
    if (flags.has(key)) out[key] = true;
    else if (next === undefined) throw Error(`参数 --${key} 缺少值；多行正文请用 --message-file，计划用 --plan-file`);
    else { out[key] = next; i++; }
  }
  return out;
}
const readUtf8 = file => fs.readFileSync(file, 'utf8').replace(/^﻿/, '');

function buildRequest(argv) {
  const opt = parse(argv), action = opt._[0];
  // 多出来的零散参数几乎都是正文被拆开了（引号、换行），整条拦下，不静默只送前一截。
  require('./cmd-argv-guard').rejectStrayArgs(opt._.slice(1));
  switch (action) {
    case 'status': case 'accounts': return { action, args: {} };
    case 'propose': {
      if (!opt['plan-file']) throw Error('用法：propose --plan-file 计划.json');
      return { action, args: JSON.parse(readUtf8(opt['plan-file'])) };
    }
    case 'send': {
      const message = opt['message-file'] ? readUtf8(opt['message-file']) : opt.message;
      if (!opt.to || typeof message !== 'string') throw Error('用法：send --to lead|m1 --message "…"（或 --message-file 文件）[--wake|--no-wake] [--interrupt] [--deliver]');
      return { action, args: { to: String(opt.to), message, ...(opt.wake ? { wake: true } : opt['no-wake'] ? { wake: false } : {}), interrupt: !!opt.interrupt, ...(opt.deliver ? { deliver: true } : {}) } };
    }
    case 'read': {
      if (typeof opt.id !== 'string' || !opt.id.trim()) throw Error('用法：read --id <消息编号>');
      return { action, args: { messageId: opt.id } };
    }
    case 'allow': return { action, args: { memberA: String(opt.a || ''), memberB: String(opt.b || ''), allow: !opt.off, reason: opt.reason ? String(opt.reason) : '' } };
    case 'pass': {
      if (typeof opt.to !== 'string' || !opt.to.trim()) throw Error('用法：pass --to <成员编号>（放行该成员最近被拦的那一条命令，30 分钟内原样重试一次有效）');
      return { action, args: { to: opt.to.trim() } };
    }
    case 'restart': case 'dismiss': return { action, args: { memberId: String(opt.member || '') } };
    default: throw Error('动作：status / accounts / propose / send / read / allow / pass / restart / dismiss');
  }
}

// hub 命令（scripts/hub.js）共用：同一套会话身份，换路径与等待时长。
function post(body, env = process.env, { path: apiPath = '/api/team', timeoutMs = 30000 } = {}) {
  // DSH 成员的终端会去掉名字带 TOKEN 的变量，Hub 另给了别名 CLAUDE_HUB_HOOK_AUTH / CLAUDE_HUB_TEAM_AUTH（core/acp-profiles.js）。
  const token = env.CLAUDE_HUB_TOKEN || env.CLAUDE_HUB_HOOK_AUTH, teamToken = env.CLAUDE_HUB_TEAM_TOKEN || env.CLAUDE_HUB_TEAM_AUTH;
  const port = Number(env.CLAUDE_HUB_PORT), sessionId = env.CLAUDE_HUB_SESSION_ID;
  const claim = env.CLAUDE_HUB_SERVE_CLAIM === '1' && Number.isInteger(port) && port > 0 && port < 65536;
  const missing = claim ? [] : [['CLAUDE_HUB_PORT', env.CLAUDE_HUB_PORT], ['CLAUDE_HUB_TOKEN', token], ['CLAUDE_HUB_SESSION_ID', sessionId], ['CLAUDE_HUB_TEAM_TOKEN', teamToken]]
    .filter(([, value]) => !value).map(([key]) => key);
  if (missing.length || !Number.isInteger(port) || port < 1 || port > 65535) return Promise.reject(Error(
    `组队身份不可用：${missing.length ? '缺少 ' + missing.join(' / ') : 'CLAUDE_HUB_PORT 不是有效端口'}。` +
    '卡片模式（结构化）会话：在命令参数末尾加 --hub-session <本会话会话号>（会话号写在系统提示「AI HUB 会话身份」一节），Hub 核对命令出自本会话后放行，无需重开会话。' +
    '终端模式会话：在 Hub 左侧栏重新打开该会话后运行 status；Hub 招来的成员（CodeAgent、Claude Code、Codex、DSH）启动时自动带身份；外部终端未接通此组队入口。' +
    '若旧会话只缺 CLAUDE_HUB_TEAM_TOKEN，请重开该会话以注入身份。不要复制、打印或手工补写其他会话的令牌，无需重启整个 Hub。'));
  const data = Buffer.from(JSON.stringify(claim ? { ...body, serveClaim: true, ...(sessionId ? { sessionId } : {}) } : { ...body, token, sessionId, teamToken }), 'utf8');
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: apiPath, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': data.length } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        clearTimeout(deadline);
        let parsed = {};
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch {}
        if (res.statusCode === 200) resolve(parsed.result);
        else reject(Error(parsed.error || `Hub 返回 ${res.statusCode}`));
      });
    });
    const deadline = setTimeout(() => {
      const error = Error(apiPath === '/api/team' ? 'Hub 没在 30 秒内回应，结果未知：先用 status 核对，别直接重发' : `Hub 没在 ${Math.round(timeoutMs / 1000)} 秒内回应，结果未知：用同一个 --key 重试不会重复执行`);
      reject(error);
      req.destroy(error);
    }, timeoutMs);
    req.on('error', error => { clearTimeout(deadline); reject(Error('连不上 Hub：' + error.message)); });
    req.end(data);
  });
}

async function main(argv, env = process.env) {
  const cmdGuard = require('./cmd-argv-guard');
  // 结构化会话（共享 serve）没有身份变量：按 --hub-session 会话号补齐（scripts/hub-identity.js）。
  const id = require('./hub-identity').resolveEnv(argv, env);
  const req = buildRequest(id.argv);
  const result = await post(req, id.env);
  const warning = cmdGuard.annotateReceipt(result, req.args?.message);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (warning) process.stderr.write(cmdGuard.red(warning) + '\n');
}

// hub-team.cmd 启动时先按原始命令行核对参数（cmd 会把多行参数截成第一行），见 scripts/cmd-argv-guard.js。
if (require.main === module) Promise.resolve().then(() => main(require('./cmd-argv-guard').guardCmdArgv(process.argv.slice(2), process.env, 'hub-team').argv)).catch(error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });
module.exports = { buildRequest, post, parse, main };
