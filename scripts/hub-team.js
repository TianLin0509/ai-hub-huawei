'use strict';
// 负责人组队的命令行入口（2026-11-01）。在 Hub 会话里运行：身份、端口、令牌都从会话环境变量读，不需要额外配置。
// 用法见下面的 HELP（hub-team help 打印；说明书里出现的子命令与参数都必须写在 HELP 里，单测核对）。
const fs = require('node:fs');
const http = require('node:http');

function parse(argv, extraFlags = []) {
  const out = { _: [] };
  const flags = new Set(['wake', 'no-wake', 'interrupt', 'deliver', 'off', 'note', ...extraFlags]);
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

const HELP = `hub-team —— 组队命令（负责人与成员共用；PowerShell 里前面加 &；也可写 hub team <子命令>）
【卡片模式（结构化）会话】每条命令末尾加 --hub-session <本会话会话号>（系统提示「AI HUB 会话身份」给了会话号）。
【多行内容】.cmd 会截断换行后的正文：消息写 UTF-8 文件用 --message-file，计划用 --plan-file。
  hub-team status
      看全队：成员状态、worktree、未送达消息、计划与授权。
  hub-team accounts
      号池 rows、其他后端 backends（线路、就绪、模型）与混编配方 recommendedMix。
  hub-team propose --plan-file 计划.json
      招人。计划：{"goal":"…","members":[{"role":"…","task":"…","title":"…","cwd":"…","kind":"codeagent|claude|codex|deepseek-acp","account":"…","model":"…","access":"read","fresh":true,"worktree":false}]}
      kind 不写是 codeagent（dsh 等同 deepseek-acp）；只有 CodeAgent 写 account；model 从 accounts 的清单选。计划不能写 effort / fastMode / speed / codexSpeedTier。
      赛马：{"goal":"…","race":true,"task":"所有参赛者做的同一道题","members":[{"model":"…"},{"kind":"claude"}]}（交齐后 Hub 出成绩单，只叫醒负责人一次）
  hub-team send --to lead|m1 --message "…"|--message-file 文件 [--wake|--no-wake] [--note] [--interrupt] [--deliver]
      发给负责人默认留言（攒批送达），卡住、失败、要拍板加 --wake；成员交可验收结果加 --deliver（附交付自检，负责人处理后离队休眠）。
      负责人发给成员：默认排队、对方空闲时送达；--interrupt 插进它正在做的事；--note 只知会、不叫醒、不清交卷状态，随下一条正式消息送达。
      --note 不能和 --wake / --deliver / --interrupt 同用。
  hub-team read --id 12      读完整原文（短号只写数字，或 msg- 长编号）；仅本队负责人和消息参与者可读。
  hub-team cancel --id 12    撤回还在排队、没送出的消息（原发件人或负责人可撤，抄送一并撤；撤交付会清掉「已交付」标记）。
  hub-team allow --a m1 --b m2 [--off] [--reason "…"] [--wake]
      负责人开放（--off 收回）两名成员直接交流；默认通知不单独叫醒两人，要他们立刻对话加 --wake。
  hub-team pass --to m1 [--scope del|git] [--ttl 分钟]
      负责人放行成员被权限守卫拦下的命令：不带 --scope 放行最近那一条（30 分钟内原样重试一次有效）；
      --scope 范围放行，TTL 内（默认 30、上限 120 分钟）同类不再逐条拦：git 只覆盖推非主干分支，del 只覆盖工作根第 2 层以下与临时目录；
      推/改主干、合入脚本、杀进程、改生产配置、API 密钥仍逐条批。
  hub-team restart --member m1    重启卡住或离线的成员（接着原会话）。
  hub-team dismiss --member m1    让成员离队（会话保留在侧栏）。
  hub-team help                   打印本说明。`;

function buildRequest(argv) {
  const opt = parse(argv), action = opt._[0];
  // 多出来的零散参数几乎都是正文被拆开了（引号、换行），整条拦下，不静默只送前一截。
  require('./cmd-argv-guard').rejectStrayArgs(opt._.slice(1));
  switch (action) {
    case 'help': return { help: true };
    case 'status': case 'accounts': return { action, args: {} };
    case 'propose': {
      if (!opt['plan-file']) throw Error('用法：propose --plan-file 计划.json');
      const value = readUtf8(opt['plan-file']);
      try { return { action, args: JSON.parse(value) }; }
      catch (error) {
        if (!require('../core/coding-driver').enabled()) throw error;
        const at = /position (\d+)/.exec(String(error.message));
        const lines = value.slice(0, at ? Number(at[1]) : value.length).split(/\r?\n/);
        throw Error(`计划文件 JSON 格式有误，未提交。请检查第 ${lines.length} 行第 ${lines.at(-1).length + 1} 列附近的引号、逗号和括号。文件只放一份完整的计划对象。`);
      }
    }
    case 'send': {
      const message = opt['message-file'] ? readUtf8(opt['message-file']) : opt.message;
      if (!opt.to || typeof message !== 'string') throw Error('用法：send --to lead|m1 --message "…"（或 --message-file 文件）[--wake|--no-wake] [--note] [--interrupt] [--deliver]');
      if (opt.note && (opt.wake || opt.deliver || opt.interrupt)) throw Error('--note 只用于负责人给成员留言，不能和 --wake / --deliver / --interrupt 同用');
      return { action, args: { to: String(opt.to), message, ...(opt.wake ? { wake: true } : opt['no-wake'] ? { wake: false } : {}), ...(opt.note ? { note: true } : {}), interrupt: !!opt.interrupt, ...(opt.deliver ? { deliver: true } : {}) } };
    }
    case 'cancel': {
      if (typeof opt.id !== 'string' || !opt.id.trim()) throw Error('用法：cancel --id <短号数字或 msg- 长编号>（撤回还在排队、没送出的消息）');
      return { action, args: { messageId: opt.id.trim() } };
    }
    case 'read': {
      if (typeof opt.id !== 'string' || !opt.id.trim()) throw Error('用法：read --id <消息编号>');
      return { action, args: { messageId: opt.id } };
    }
    case 'allow': return { action, args: { memberA: String(opt.a || ''), memberB: String(opt.b || ''), allow: !opt.off, reason: opt.reason ? String(opt.reason) : '', ...(opt.wake ? { wake: true } : {}) } };
    case 'pass': {
      if (typeof opt.to !== 'string' || !opt.to.trim()) throw Error('用法：pass --to <成员编号> [--scope del|git] [--ttl 分钟]（不带 --scope：放行该成员最近被拦的那一条，30 分钟内原样重试一次有效）');
      if (opt.scope !== undefined && !/^(del|git)$/i.test(String(opt.scope).trim()))
        throw Error('--scope 只能是 del 或 git；杀进程、改 Hub 生产配置、计费 API 密钥必须逐条放行');
      if (opt.ttl !== undefined && opt.scope === undefined) throw Error('--ttl 只配合 --scope 使用（逐条放行固定 30 分钟）');
      if (opt.ttl !== undefined && !(Number(opt.ttl) > 0)) throw Error('--ttl 写分钟数（默认 30，上限 120）');
      return { action, args: { to: opt.to.trim(), ...(opt.scope !== undefined ? { scope: String(opt.scope).trim().toLowerCase() } : {}), ...(opt.ttl !== undefined ? { ttl: Number(opt.ttl) } : {}) } };
    }
    case 'restart': case 'dismiss': return { action, args: { memberId: String(opt.member || '') } };
    default: throw Error('动作：status / accounts / propose / send / cancel / read / allow / pass / restart / dismiss / help（hub-team help 看参数）');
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
        else reject(Object.assign(Error(parsed.error || `Hub 返回 ${res.statusCode}`), parsed.code ? { code: parsed.code } : {}));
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
  if (req.help) { process.stdout.write(HELP + '\n'); return; }
  const result = await post(req, id.env);
  const warning = cmdGuard.annotateReceipt(result, req.args?.message);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (warning) process.stderr.write(cmdGuard.red(warning) + '\n');
}

// hub-team.cmd 启动时先按原始命令行核对参数（cmd 会把多行参数截成第一行），见 scripts/cmd-argv-guard.js。
if (require.main === module) Promise.resolve().then(() => main(require('./cmd-argv-guard').guardCmdArgv(process.argv.slice(2), process.env, 'hub-team').argv)).catch(error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });
module.exports = { buildRequest, post, parse, main, HELP };
