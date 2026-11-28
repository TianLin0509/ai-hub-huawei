'use strict';
// 身份、端口、令牌从会话环境变量读（同 hub-team）。组队子命令原样转给 hub-team：hub team status 等同 hub-team status。
// 服务端在 core/hub-cli/service.js，走本机 /api/hub。
const fs = require('node:fs');
const crypto = require('node:crypto');
const teamCli = require('./hub-team');

const HELP = `hub —— Hub 会话命令（CodeAgent 会话可用；PowerShell 里前面加 &）
  hub sessions [--query 关键词] [--status running|idle|waiting|closed] [--all]
      列会话：编号、标题、模型、状态、目录、负责人/成员、由谁建。
  hub session new --task "…"|--task-file 路径 [--account 账号id|personal] [--model 模型] [--cwd 绝对目录] [--title 标题] [--watch] [--key 操作键]
      新建 CodeAgent 会话并下任务。--account 只认号池账号或 personal，--model 只能选该账号自带的模型（hub accounts 查）；
      不写用推荐账号和账号默认模型。回执给会话编号和实际生效的账号、模型。新会话是普通侧栏会话，不进你的团队。
  hub session send --to <编号|编号前8位|唯一标题> --message "…"|--message-file 路径 [--watch] [--key 操作键]
      给别的会话发话：对方正忙就排队，这一轮结束后送达，不打断；没打开的会话会先恢复。消息开头自动带你的会话标记。
  hub session read --id <编号|标题> [--tail N]
      读它的进展卡和最近 N 条回复（N 最多 5）。
  --watch  对方下一次回复后，Hub 把摘要作为一条消息送回你这个会话（24 小时内有效）。
  hub accounts / hub models    CodeAgent 账号与各账号可选模型。
  hub team <子命令…>            组队命令，等同 hub-team（status / propose / send / read / allow / restart / dismiss）。
护栏：
  - 防繁殖：经 hub 建出的会话最多到第 2 层（组队成员算第 1 层），每个会话每小时最多建 8 个（设置 hubCli 可调）。
  - 发送方标记自动加；不能发给自己；Hub 内部会话（助理、论坛等）、群聊成员、终端不收、不读、不列。
  - 不开放：关闭会话、切换账号、改 Hub 设置、按键、停止——这些找用户。
多行任务或消息写成文件用 --task-file / --message-file（hub.cmd 是批处理，换行后的内容会被截掉）。
结果不明（超时）时用同一个 --key 重试，不会重复建会话或重复发消息。`;

const readUtf8 = file => fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
const text = (opt, inline, fileKey) => opt[fileKey] ? readUtf8(String(opt[fileKey])) : typeof opt[inline] === 'string' ? opt[inline] : undefined;

function buildRequest(argv) {
  if (argv[0] === 'team') return { team: teamCli.buildRequest(argv.slice(1)) };
  const opt = teamCli.parse(argv, ['watch', 'all', 'help']), [a, b] = opt._;
  const key = typeof opt.key === 'string' ? opt.key : crypto.randomUUID();
  if (!a || a === 'help' || opt.help) return { help: true };
  if (a === 'sessions') return { action: 'sessions', args: { query: typeof opt.query === 'string' ? opt.query : '', status: typeof opt.status === 'string' ? opt.status : '', all: !!opt.all } };
  if (a === 'models' || a === 'accounts') return { action: a, args: {} };
  if (a === 'session' && b === 'new') {
    const task = text(opt, 'task', 'task-file');
    if (typeof task !== 'string' || !task.trim()) throw Error('用法：hub session new --task "…"（或 --task-file 文件）[--account] [--model] [--cwd] [--title] [--watch]');
    const args = { task, operationKey: key, watch: !!opt.watch };
    for (const k of ['model', 'account', 'cwd', 'title']) if (typeof opt[k] === 'string') args[k] = opt[k];
    return { action: 'session-new', args, timeoutMs: 180000 };
  }
  if (a === 'session' && b === 'send') {
    const message = text(opt, 'message', 'message-file');
    if (typeof opt.to !== 'string' || typeof message !== 'string' || !message.trim()) throw Error('用法：hub session send --to <编号|唯一标题> --message "…"（或 --message-file 文件）[--watch]');
    return { action: 'session-send', args: { to: opt.to, message, operationKey: key, watch: !!opt.watch }, timeoutMs: 180000 };
  }
  if (a === 'session' && b === 'read') {
    if (typeof opt.id !== 'string' || !opt.id.trim()) throw Error('用法：hub session read --id <编号|标题> [--tail N]');
    return { action: 'session-read', args: { id: opt.id, tail: Number(opt.tail) || 1 } };
  }
  throw Error('不认识的子命令；hub help 看用法');
}

async function main(argv) {
  const req = buildRequest(argv);
  if (req.help) { process.stdout.write(HELP + '\n'); return; }
  const result = req.team ? await teamCli.post(req.team)
    : await teamCli.post({ action: req.action, args: req.args }, process.env, { path: '/api/hub', timeoutMs: req.timeoutMs || 30000 });
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

if (require.main === module) main(process.argv.slice(2)).catch(error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });
module.exports = { buildRequest, HELP };
