'use strict';
// 假官方市场命令（#3053 e2e 用）：只实现 `agentcenter skill add <id> --client claudecode|cac|codeAgent [-g] [-f] [--path X]`。
// 照真实行为往技能目录写一份 SKILL.md：带 -f 先删掉同名目录再写（覆盖语义），不带 -f 且已存在就报错退出。
// 不联网、不读任何账号；每次调用追加一行 JSON 到 FAKE_AGC_LOG（测试拿来核对调用了几次、装进了哪里）。
const fs = require('node:fs'), path = require('node:path');
const argv = process.argv.slice(2);
const log = row => { if (process.env.FAKE_AGC_LOG) fs.appendFileSync(process.env.FAKE_AGC_LOG, JSON.stringify({ at: Date.now(), argv, ...row }) + '\n'); };
const flag = name => argv.includes(name);
const opt = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : ''; };
if (argv[0] !== 'skill' || argv[1] !== 'add' || !argv[2]) { log({ code: 2 }); process.stderr.write('fake agentcenter: only "skill add" is supported\n'); process.exit(2); }
const id = argv[2], client = opt('--client');
const home = process.env.USERPROFILE || process.env.HOME;
let base;
if (opt('--path')) base = opt('--path');
else if (client === 'claudecode') base = path.join(home, '.claude', 'skills');
// 位置照 agentcenter 1.3.8：cac = CodeAgent 3，固定写用户目录；codeAgent = 老版 CodeAgent 2，写进 opencode 目录（返回成功，但 CodeAgent 3 看不到）
else if (client === 'cac') base = path.join(home, '.cac', 'skills');
else if (client === 'codeAgent') base = path.join(home, '.config', 'opencode', 'skills');
else { log({ code: 3 }); process.stderr.write('fake agentcenter: unknown client ' + client + '\n'); process.exit(3); }
const dir = path.join(base, id);
if (fs.existsSync(dir)) {
  if (!flag('-f')) { log({ code: 1, dir }); process.stderr.write('skill already exists: ' + id + '\n'); process.exit(1); }
  fs.rmSync(dir, { recursive: true, force: true });
}
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${id}\ndescription: 官方市场版 ${id}\n---\n官方正文（假官方命令写入）\n`);
log({ code: 0, dir });
process.stdout.write(`skill ${id} installed\n`);
