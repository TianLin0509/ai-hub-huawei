'use strict';
// 卡片成员（组队、群聊里以卡片方式运行的 CodeAgent 成员）的专用 serve：每个成员一个进程，与独立终端模式「一会话一进程」同一结构。
//
// 为什么不和用户自己的 Lite 卡片共用一个 serve（2026-12-05 真机探针 tests/e2e-serve-route-probe.js）：
//   - 共用时工具进程拿不到逐会话的身份变量，hub-team / hub 认不出是谁；子 Agent、权限请求还要逐条查归属。
//   - 每成员一个 serve：启动时带上本成员的 Hub 身份变量（工具里的命令照终端成员一样认人），
//     这台 serve 上的所有权限请求（含子 Agent）都只属于这名成员。
// 守卫分两层：
//   ① 启动叠加设置（--settings）里的 permissions.deny：serve 上真实生效、不依赖权限请求。
//      只放「serve 自认只读、不发权限请求就执行」的那类：群聊只读成员整类禁命令行与改文件；所有成员禁读按量计费 API 的密钥。
//      推主干为何不用 deny（负责人 12-05 定）：命中 deny 时 serve 直接拒、不发权限请求，守卫就叫不醒负责人、
//      hub-team pass 也放不了行，「拦下 → 叫醒负责人 → 放行后原样重试」的闭环会断；而 git push 不是 serve 自认的只读命令，
//      每次都发权限请求（真机 12-05 探针），交给 ② 的守卫一定拦得住。
//      serve 下 PreToolUse hook 不执行（探针三种写法都是 0 次），所以终端方式那条 hook 在这里只能靠 ① ② 补。
//   ② 其余工具请求逐条发权限请求，由本 serve 内的成员守卫作答（core/codeagent-serve-session.js permissionGate）。
// 残余盲区（须明示）：serve 自认只读、又不在 ① 里的命令只能事后核对（core/codeagent-serve-session.js auditUngatedTool）；
//   变量拼接（如先把名字拆开再拼）能绕过 ① 的按字面匹配。
// deny 写法会随 CodeAgent 升级漂移：每个版本首个卡片成员起来后核对一次（core/member-card-selfcheck.js）。
// 内存：每个成员 serve 空闲约 0.55 GB 工作集 / 0.8 GB 私有、就绪约 2.7 s（绿区 12-05），3 个约 1.7 / 2.4 GB；终端成员 3 个约 3.0 / 4.3 GB。
// 凭据：所有成员 serve 用同一个账号配置目录（不复制），与终端成员多进程共用配置目录是同一结构。
const fs = require('fs');
const os = require('os');
const path = require('path');

const KEY_NAMES = ['DEEPSEEK_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CLAUDE_API_KEY'];
// 与成员守卫第 ⑤ 类（core/member-guard-rules.js API_KEY_NAMES）同口径：只拦「取值」写法，grep 源码里的变量名不拦。
const KEY_DENY = Object.freeze([
  ...KEY_NAMES.flatMap(name => [
    `Bash(*$${name}*)`, `Bash(*\${${name}}*)`, `Bash(*%${name}%*)`, `Bash(*$env:${name}*)`, `Bash(*printenv ${name}*)`,
    `PowerShell(*$env:${name}*)`, `PowerShell(*%${name}%*)`, `PowerShell(*env:${name}*)`,
  ]),
  // 网关密钥目录按路径（命令里出现 …/api-gateway/… 这样的目录写法：读、搜、列都拦），单提 api-gateway 这个词或 gateway.json 不拦。
  'Bash(*api-gateway/*)', 'Bash(*api-gateway\\*)', 'PowerShell(*api-gateway/*)', 'PowerShell(*api-gateway\\*)',
  // 同一目录的 8.3 短名（API-GA~1 这类），大小写两种都写（2026-12-07）。
  'Bash(*api-ga~*)', 'Bash(*API-GA~*)', 'PowerShell(*api-ga~*)', 'PowerShell(*API-GA~*)',
]);
// 读文件规则只认绝对路径写法（「//盘符:/…」，正斜杠）；「**/…」通配在 serve 上不生效（绿区 12-05 探针 tests/e2e-serve-deny-read-probe.js）。
// 残余：这一版 serve 的 Grep 只认整类禁，按路径的写法（目录、目录/**、上级/**、Read 规则）6 种实测都不生效（探针 --grep）；
//   仍写上 Grep 路径规则（以后的版本认了就生效）。网关密钥文件本身加密存放；终端方式的 hook 同样不拦读、搜。
// 目录：本 Hub 的数据目录，以及默认数据目录 ~/.ai-hub-community（与 main/team/member-guard.js 同口径）。
function absRule(tool, dir) { return `${tool}(//${path.resolve(dir).replace(/\\/g, '/').replace(/^\/+/, '')}/**)`; }
// mirrorHome：成员镜像用户目录。镜像本身不链 Hub 数据目录（prepareMemberHome 跳过），这里把镜像里的同名位置也写上，纵深防御（终审 4）。
// 每个目录同时写给定写法、真实长路径与 8.3 短名（core/path-forms.js）：deny 按字面路径匹配，短名、长名互换不能绕过（2026-12-07）。
// 另加设备前缀与本机 UNC 写法（\\?\、\\.\、\\localhost\c$\，12-08 绿区真机发现 \\?\ 能绕过）。
function gatewayReadDeny(dataDir, home = os.homedir(), mirrorHome = '', { forms = require('./path-forms').pathForms, prefixed = require('./path-forms').prefixedForms } = {}) {
  const dirs = [...new Set([dataDir, home && path.join(home, '.ai-hub-community'), mirrorHome && path.join(mirrorHome, '.ai-hub-community')]
    .filter(Boolean).map(d => path.resolve(String(d), 'api-gateway')))];
  const seen = new Set();
  return [...forms(dirs), ...(prefixed ? prefixed(dirs) : [])].flatMap(dir => ['Read', 'Grep'].map(tool => absRule(tool, dir)))
    .filter(r => { const k = r.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
}
// 群聊只读成员：命令行与改文件整类禁掉；写回答目录（Write）仍发权限请求，由守卫按真实路径判（main/team/member-guard.js）。
const READ_ONLY_DENY = Object.freeze(['Bash', 'PowerShell', 'Edit', 'MultiEdit', 'NotebookEdit']);

function memberSettings({ readOnly = false, dataDir = '', sid = '' } = {}) {
  const mirror = dataDir && sid ? homePath(dataDir, sid) : '';
  // PowerPoint 不在这里 deny（复审 12-11）：卡片成员的 PowerPoint 检查由成员守卫逐条精判（core/member-card-gate.js 调 hook 的 ppt 档），
  // deny 命中时 serve 直接拒、负责人放不了行，字面规则还会误拦研发命令。
  const deny = [...(readOnly ? READ_ONLY_DENY : []), ...KEY_DENY, ...gatewayReadDeny(dataDir, os.homedir(), mirror)];
  return { permissions: { deny: require('./permission-rule-lint').keepValid(deny, 'member-card') } };
}

const SETTINGS_DIR = 'member-card-settings';
function settingsPath(dataDir, sid) {
  return path.join(dataDir, SETTINGS_DIR, String(sid).replace(/[^\w.-]/g, '_') + '.json');
}
function writeMemberSettings(dataDir, sid, opts = {}, fsModule = fs) {
  const file = settingsPath(dataDir, sid);
  fsModule.mkdirSync(path.dirname(file), { recursive: true });
  fsModule.writeFileSync(file, JSON.stringify(memberSettings({ dataDir, sid, ...opts }), null, 2), 'utf8');
  return file;
}
function removeMemberSettings(dataDir, sid, fsModule = fs) {
  try { fsModule.rmSync(settingsPath(dataDir, sid), { force: true }); } catch { /* 下次启动覆盖 */ }
  try { if (clearMirror(homePath(dataDir, sid), fsModule)) fsModule.rmSync(ownerPath(dataDir, sid), { force: true }); } catch { /* 下次启动再清；只摘链接，不穿透到真实用户目录 */ }
}

// 用户 MCP（负责人 12-05 定）：serve 照读用户目录 ~/.cac.json 顶层登记的全部 MCP，每个成员 serve 都各起一份
//（黄区真机：11 个顶层 MCP 时一个成员 serve 1.63 GB / 35 个进程，不挂 MCP 0.67 GB / 5 个）。
// 成员 serve 只带与工作目录相关的 MCP 加 read-KIA（和手动会话同一取舍，core/codeagent-member-mcp.js relatedOnly；
// 组队 worktree 另带原仓库按目录登记的 MCP）。serve 不认 --disabled-mcp-servers / --strict-mcp-config（黄区实测加上就起不来），
// 只能换它读的 ~/.cac.json，所以用一个「镜像用户目录」：真实用户目录里的每一项都原样链回去（目录用目录联接、文件用硬链接），
// 只有 .cac.json 换成去掉无关 MCP 的副本。成员工具里看到的 ~/.gitconfig、~/.npmrc、~/.ssh、~/.pip、~/AppData 都是真实那份
//（黄区实测：218 项链接、git 全局身份一致、MCP 进程 35 → 5）。凭据仍从 --config-dir 读。
// 已知限制：用「写临时文件再改名」方式改写用户目录根下文件（如 git config --global）时，改到的是镜像里那份；新建在用户目录根下的文件留在镜像里。
// 组队计划给成员写 "mcp": "full" 时用真实用户目录（完整用户 MCP）。镜像准备失败时用真实用户目录，并在卡片上提示一句。
// 清理只摘链接（目录联接用 rmdir 摘掉、硬链接只删这一个名字），绝不穿透到真实用户目录；唯一整体删除的是镜像里的 ~\.cac：
//   它不从真实用户目录链过来（MIRROR_SKIP_DIRS），是 CodeAgent 在镜像里自建的运行目录，逐层确认里面没有联接或符号链接才删。
//   先核对镜像根本身是 Hub 建的真实目录（在 <数据目录>/member-card-settings/home-* 下、不是联接或符号链接），否则拒绝清理；
//   根下只有一个名字的文件（链接数 1：成员在 ~ 下新建的、或「写临时文件再改名」替换掉的配置）不删，留在原处并写日志，
//   清理报告「没清干净」；Hub 自己写的 .cac.json 照常删。
// 多开（几个 Hub 窗口共用数据目录）：每个镜像旁边记一个 .owner（建它的 Hub 进程号与启动时间），清旧镜像只清进程已不在的。
// .cac.json 的备份、临时文件也不链：CodeAgent 原地写备份会经硬链接改到真实用户目录里那份（2026-12-13 工具按需网关复核）。
const MIRROR_SKIP = /^(\.cac\.json.*|ntuser.*|nul)$/i;
// 账号凭据与别的 AI 工具的配置不透传进镜像（AG P1-6③）：CodeAgent 账号凭据走 --config-dir 显式给，不经 ~；
// 研发要用的 .gitconfig、.git-credentials、.npmrc、.ssh、.pip、AppData 照旧透传（负责人 12-05 定：保留真实 git/npm/ssh 配置）。
const MIRROR_SKIP_DIRS = new Set(['.cac', '.claude', '.codex', '.claude-session-hub', '.aws', '.azure', '.kube', '.docker', '.gnupg', '.netrc', '.gemini']);
// 这些缺了会直接影响研发（提交身份、公司源、密钥）：链不上就不用镜像。按小写比（Windows 文件名不分大小写）。
const MIRROR_CRITICAL = new Set(['.gitconfig', '.npmrc', '.ssh', '.pip', 'pip', 'appdata', '.git-credentials']);
function homePath(dataDir, sid) {
  return path.join(dataDir, SETTINGS_DIR, 'home-' + String(sid).replace(/[^\w.-]/g, '_'));
}
function ownerPath(dataDir, sid) { return homePath(dataDir, sid) + '.owner'; }
const PROCESS_STARTED_AT = Math.round(Date.now() - process.uptime() * 1000);
// 登记所有权：写成功并读回一致才算登记上（写不上就不启用这个镜像，免得别的 Hub 窗口把在用的当成无主清掉）。
function writeOwner(file, fsModule = fs) {
  const body = JSON.stringify({ pid: process.pid, startedAt: PROCESS_STARTED_AT });
  try { fsModule.writeFileSync(file, body, 'utf8'); return fsModule.readFileSync(file, 'utf8') === body; } catch { return false; }
}
// 建这个镜像的 Hub 进程是否还在。本进程号相同但启动时间不同 = 上一次运行留下的（进程号复用）。
function ownerAlive(file, fsModule = fs, isAlive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; } }) {
  let owner = null;
  try { owner = JSON.parse(fsModule.readFileSync(file, 'utf8')); } catch { return false; }
  const pid = Number(owner?.pid);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return Math.abs(Number(owner.startedAt) - PROCESS_STARTED_AT) < 2000;
  return isAlive(pid);
}
// 镜像根是 Hub 建的真实目录：名字是 home-*、本身不是联接或符号链接，且实际位置（逐级解析联接后的真实路径）
// 就在 Hub 数据目录的 member-card-settings 里——父目录被换成联接、指到别处的也不算（终审）。
function isOwnMirrorRoot(dir, fsModule = fs) {
  if (!/^home-/.test(path.basename(dir)) || path.basename(path.dirname(dir)) !== SETTINGS_DIR) return false;
  try {
    const st = fsModule.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    const real = fsModule.realpathSync.native ? fsModule.realpathSync.native(dir) : fsModule.realpathSync(dir);
    const parentReal = fsModule.realpathSync.native ? fsModule.realpathSync.native(path.dirname(dir)) : fsModule.realpathSync(path.dirname(dir));
    const parentSt = fsModule.lstatSync(path.dirname(dir));
    if (parentSt.isSymbolicLink()) return false;
    return path.dirname(real).toLowerCase() === parentReal.toLowerCase() && path.basename(real).toLowerCase() === path.basename(dir).toLowerCase()
      && path.basename(parentReal).toLowerCase() === SETTINGS_DIR;
  } catch { return false; }
}
// 目录树里有没有联接或符号链接（有就不整体删，免得删到链接指向的地方）；读不了按有算。
function hasLinkInside(dir, fsModule = fs, depth = 0) {
  if (depth > 12) return true;
  let entries = [];
  try { entries = fsModule.readdirSync(dir, { withFileTypes: true }); } catch { return true; }
  for (const e of entries) {
    if (e.isSymbolicLink()) return true;
    const p = path.join(dir, e.name);
    let st;
    try { st = fsModule.lstatSync(p); } catch { return true; }
    if (st.isSymbolicLink()) return true;
    // 按 lstat 的结果判断是不是目录再往下走（不信 readdir 的类型，联接在个别版本上会被报成目录）。
    if (st.isDirectory() && hasLinkInside(p, fsModule, depth + 1)) return true;
  }
  return false;
}
// 去掉项目 .mcp.json 的批准记录（全局开关与各目录的已批准名单）。
function dropProjectMcpApprovals(body) {
  delete body.enableAllProjectMcpServers;
  delete body.enabledMcpjsonServers;
  if (body.projects && typeof body.projects === 'object' && !Array.isArray(body.projects)) {
    for (const p of Object.values(body.projects)) {
      if (p && typeof p === 'object' && !Array.isArray(p)) { delete p.enabledMcpjsonServers; delete p.enableAllProjectMcpServers; }
    }
  }
  return body;
}
// 所有权登记是不是本进程这一次运行写的。
function ownedHere(file, fsModule = fs) {
  try { const o = JSON.parse(fsModule.readFileSync(file, 'utf8')); return Number(o?.pid) === process.pid && Math.abs(Number(o.startedAt) - PROCESS_STARTED_AT) < 2000; } catch { return false; }
}
// 摘掉镜像目录：只处理第一层；链接（联接/硬链接）逐个摘，真实子目录与只有一个名字的文件原样留下并返回 false。
function clearMirror(dir, fsModule = fs) {
  try { fsModule.lstatSync(dir); } catch (error) { return error?.code === 'ENOENT'; }
  if (!isOwnMirrorRoot(dir, fsModule)) { console.warn('[member-card] 拒绝清理：不是 Hub 建的镜像目录（可能是联接）', dir); return false; }
  let entries = [];
  try { entries = fsModule.readdirSync(dir); } catch { return false; }
  let clean = true;
  const kept = [];
  for (const name of entries) {
    const p = path.join(dir, name);
    let st = null;
    try { st = fsModule.lstatSync(p); } catch { continue; }
    try {
      if (st.isSymbolicLink()) { try { fsModule.rmdirSync(p); } catch { fsModule.unlinkSync(p); } }
      else if (st.isFile() && (/^\.cac\.json(\..*)?$/i.test(name) || Number(st.nlink) > 1)) fsModule.unlinkSync(p);
      // CodeAgent 自己在镜像用户目录里建的运行目录（镜像时特意不链 .cac，见 MIRROR_SKIP_DIRS）：真实目录，里面没有联接才整体删，
      // 不当成「成员新建的内容」留存（复审 S3：否则每次冷起都留下一份 -kept-*）。
      else if (st.isDirectory() && name.toLowerCase() === '.cac' && !hasLinkInside(p, fsModule)) {
        try { fsModule.rmSync(p, { recursive: true, force: true }); }
        catch (error) { console.warn('[member-card] 镜像里的 .cac 运行目录删不掉，这次留着：', dir, error?.code || error?.message); throw error; }
      }
      else { clean = false; kept.push(name); }
    } catch { clean = false; }
  }
  if (kept.length) console.warn('[member-card] 镜像用户目录里有成员新建或替换过的内容，原样保留（可手动取回）：', dir, kept.slice(0, 20).join('、'));
  if (clean) { try { fsModule.rmdirSync(dir); } catch { clean = false; } }
  return clean;
}
// servers：调用方已选好的 MCP（对象，例如分身给空表）；给了就不需要成员 MCP 筛选模块，成员版、公开版都能建镜像；不给就按成员口径（与工作目录相关的 + read-KIA）选。
// noProjectMcp：连项目 .mcp.json 的批准记录（enabledMcpjsonServers、enableAllProjectMcpServers）一起去掉（分身：工作目录换到代码仓库时也不拉起仓库里的 MCP）。
// fullBody：调用方已写好的整份 .cac.json（工具按需网关，core/codeagent-lazy-mcp.js）；给了就不再读真实 .cac.json、不筛 MCP。
// linkAll：本人自己的共享后台用，除 Hub 数据目录外用户目录全部链进镜像（含 .cac、.claude 等），行为与直接用真实用户目录一致；
//   成员、分身、联动不用它（那些镜像特意不带本人的账号与别的 AI 工具配置）。
function prepareMemberHome({ dataDir, sid, cwd = '', addDirs = [], env = process.env, configDir = '', servers: presetServers = null, noProjectMcp = false, fullBody = null, linkAll = false, fsModule = fs }) {
  const realHome = env.USERPROFILE || env.HOME || os.homedir();
  if (!realHome) return { dir: '', issue: '找不到用户目录' };
  let state = {};
  let raw = null;
  const given = fullBody && typeof fullBody === 'object' && !Array.isArray(fullBody) ? fullBody : null;
  if (!given) { try { raw = fsModule.readFileSync(path.join(realHome, '.cac.json'), 'utf8'); } catch { raw = null; } }
  if (raw != null) {
    try { state = JSON.parse(raw.replace(/^﻿/, '')); } catch { return { dir: '', issue: '读不懂用户目录里的 .cac.json' }; }
    if (!state || typeof state !== 'object' || Array.isArray(state)) return { dir: '', issue: '读不懂用户目录里的 .cac.json' };
  }
  let servers = given ? {} : presetServers && typeof presetServers === 'object' && !Array.isArray(presetServers) ? presetServers : null;
  if (!servers) {
    // 调用方没给现成的 MCP：按成员口径筛。公开版没有成员 MCP 筛选模块（codeagent-member-mcp 只在成员版）：不建镜像，
    // 返回原因，调用方让这名成员改走终端（P2 同一路径）。调用方给了现成的（分身给空表）两版都照常建镜像。
    return { dir: '', issue: '公开版不带成员 MCP 筛选，这名成员改用终端方式运行' };
  }
  const body = given || { ...require('./codeagent-serve').stripMcpServers(state), mcpServers: servers || {} };
  if (noProjectMcp) dropProjectMcpApprovals(body);
  const dir = homePath(dataDir, sid);
  // 硬链接不能跨盘：数据目录和用户目录不在同一个盘时，普通文件会全部链不上，提前说明并回退（终审 4 建议）。
  if (process.platform === 'win32' && path.parse(path.resolve(dataDir)).root.toLowerCase() !== path.parse(path.resolve(realHome)).root.toLowerCase()) {
    return { dir: '', issue: 'Hub 数据目录和用户目录不在同一个盘，镜像用户目录建不了' };
  }
  // 另一个 Hub 窗口（共用数据目录、同一个镜像名）正在用这个镜像：不摘它的链接、不抢所有权，这次不用镜像。
  if (fsModule.existsSync(ownerPath(dataDir, sid)) && ownerAlive(ownerPath(dataDir, sid), fsModule) && !ownedHere(ownerPath(dataDir, sid), fsModule)) {
    return { dir: '', issue: '这个镜像目录正被另一个 Hub 窗口使用' };
  }
  // 上次留下的镜像清不干净（里面有成员新建或替换过的文件）：整个改名放到一边留着，再建新的。
  if (fsModule.existsSync(dir) && !clearMirror(dir, fsModule)) {
    if (!isOwnMirrorRoot(dir, fsModule)) return { dir: '', issue: '镜像目录位置被占用（不是 Hub 建的目录）' };
    const aside = dir + '-kept-' + Date.now();
    try { fsModule.renameSync(dir, aside); console.warn('[member-card] 上次的镜像目录有保留内容，已改名留存：', aside); }
    catch { return { dir: '', issue: '上次留下的镜像目录清不干净' }; }
  }
  try { fsModule.mkdirSync(dir, { recursive: true }); } catch (error) { return { dir: '', issue: '建不了镜像目录：' + error.message }; }
  // 先核对实际位置、登记所有权，都成了才往里放链接；任何一步不成就不用镜像（调用方提示一句并用真实用户目录）。
  if (!isOwnMirrorRoot(dir, fsModule)) return { dir: '', issue: '镜像目录的实际位置不在 Hub 数据目录里' };
  if (!writeOwner(ownerPath(dataDir, sid), fsModule)) { clearMirror(dir, fsModule); return { dir: '', issue: '登记不了镜像目录的所有权' }; }
  let entries = [];
  try { entries = fsModule.readdirSync(realHome, { withFileTypes: true }); } catch (error) { clearMirror(dir, fsModule); return { dir: '', issue: '读不了用户目录：' + error.message }; }
  const missed = [];
  // 不把 Hub 自己的数据目录链进镜像：否则镜像里会出现指回自身祖先的循环联接，成员经 ~ 绕过「不改 Hub 数据」与读密钥的规则（终审 4）。
  // 跳过 .ai-hub-community，以及数据目录在用户目录下时它所在的顶层目录。成员的 hub / hub-team 命令用的是绝对路径与环境变量，不经 ~。
  const skipTop = new Set(['.ai-hub-community', ...(linkAll ? [] : MIRROR_SKIP_DIRS)]);
  // 字面路径与真实路径（realpath：短名、junction、别名都解开）各算一次，取并集（AG P1-6①）。
  const realOr = p => { try { return fsModule.realpathSync.native(p); } catch { return path.resolve(p); } };
  for (const [h, d] of [[path.resolve(realHome), path.resolve(dataDir)], [realOr(realHome), realOr(dataDir)]]) {
    try {
      const rel = path.relative(h, d);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) skipTop.add(rel.split(/[\\/]/)[0].toLowerCase());
    } catch { /* 算不出就只跳过默认名 */ }
  }
  // 数据目录落在关键项里（如 %USERPROFILE%\\AppData\\...、隔离 Hub 的临时目录）：跳过它成员就没了 AppData，链进来又会把 Hub 数据目录带进镜像。
  // 两样都不行，不用镜像（调用方让这名成员走终端，AG 审查 3）。
  const criticalSkipped = [...skipTop].filter(n => MIRROR_CRITICAL.has(n) && !MIRROR_SKIP_DIRS.has(n));
  if (criticalSkipped.length) { clearMirror(dir, fsModule); try { fsModule.rmSync(ownerPath(dataDir, sid), { force: true }); } catch { /* 下次清 */ }
    return { dir: '', issue: 'Hub 数据目录在用户目录的 ' + criticalSkipped.join('、') + ' 里，镜像用户目录没法既带上它又避开 Hub 数据' }; }
  for (const e of entries) {
    if (MIRROR_SKIP.test(e.name) || skipTop.has(e.name.toLowerCase())) continue;
    const target = path.join(realHome, e.name), link = path.join(dir, e.name);
    try {
      let isDir = e.isDirectory();
      if (e.isSymbolicLink()) { try { isDir = fsModule.statSync(target).isDirectory(); } catch { isDir = false; } }
      if (isDir) fsModule.symlinkSync(target, link, 'junction');
      else fsModule.linkSync(target, link);
    } catch { missed.push(e.name); }
  }
  const dropOwner = () => { try { fsModule.rmSync(ownerPath(dataDir, sid), { force: true }); } catch { /* 下次清 */ } };
  const critical = missed.filter(n => MIRROR_CRITICAL.has(n.toLowerCase()));
  if (critical.length) { clearMirror(dir, fsModule); dropOwner(); return { dir: '', issue: '镜像用户目录链不上 ' + critical.join('、') }; }
  try { fsModule.writeFileSync(path.join(dir, '.cac.json'), JSON.stringify(body, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 }); }
  catch (error) { clearMirror(dir, fsModule); dropOwner(); return { dir: '', issue: '写不了镜像里的 .cac.json：' + error.message }; }
  return { dir, issue: '', missed: missed.length };
}
// 第一次建成员 serve 时清掉上次（崩溃、强退）留下的镜像目录；只清建它的 Hub 进程已不在的（多开时别的窗口的成员不动），
// 只摘链接，摘不干净的留着。
let sweptStale = false;
function sweepStaleHomes(dataDir, keepSid, fsModule = fs, isAlive) {
  if (sweptStale) return;
  sweptStale = true;
  const root = path.join(dataDir, SETTINGS_DIR);
  let names = [];
  try { names = fsModule.readdirSync(root); } catch { return; }
  const keep = path.basename(homePath(dataDir, keepSid));
  for (const name of names) {
    if (!/^home-/.test(name) || name === keep || name.endsWith('.owner')) continue;
    const dir = path.join(root, name), owner = dir + '.owner';
    if (ownerAlive(owner, fsModule, isAlive)) continue;
    if (clearMirror(dir, fsModule)) { try { fsModule.rmSync(owner, { force: true }); } catch {} }
  }
}

// env：本会话的启动环境（已带 CLAUDE_HUB_SESSION_ID / CLAUDE_HUB_PORT / 令牌 / hub 命令路径，session-manager _applyHubSessionEnv）。
// 返回的 serve 主机带 memberHomeIssue（非空 = 没用上镜像目录的原因，调用方在卡片上提示）。
function acquireMemberCardHost({ sid, config, env, dataDir, readOnly = false, cwd = '', addDirs = [], fullMcp = false, acquire = null }) {
  // 先建镜像目录、再写叠加设置：读密钥 deny 要拿到 home-<sid> 这一级的 8.3 短名（目录建好才有，AG P1-6②）。
  let serveEnv = env, issue = '';
  if (!fullMcp) {
    try { sweepStaleHomes(dataDir, sid); } catch { /* 只是清理 */ }
    let prepared = { dir: '', issue: '' };
    try { prepared = prepareMemberHome({ dataDir, sid, cwd, addDirs, env, configDir: config.configDir }); } catch (error) { prepared = { dir: '', issue: error.message }; }
    if (prepared.dir) serveEnv = require('./codeagent-serve').applyShadowHome({ ...env }, prepared.dir);
    else { issue = prepared.issue || '原因不明'; console.warn('[member-card] 镜像用户目录没准备好，这名成员改用终端方式运行：', String(sid).slice(0, 8), issue); }
  }
  const settingsFile = writeMemberSettings(dataDir, sid, { readOnly });
  const take = acquire || require('./codeagent-serve-host').acquireMemberHost;
  const host = take(sid, { command: config.command, configDir: config.configDir, configDirEnv: config.configDirEnv, cwd: config.configDir, env: serveEnv,
    settingsFile, settingsKey: readOnly ? 'read-only' : 'write', keepHubIdentity: true });
  try { if (host && typeof host === 'object') { host.memberHomeIssue = issue; host.memberServeEnv = serveEnv; } } catch { /* 只是附带信息 */ }
  return host;
}

module.exports = { KEY_DENY, READ_ONLY_DENY, gatewayReadDeny, memberSettings, settingsPath, writeMemberSettings, removeMemberSettings, homePath, ownerPath, ownerAlive, ownedHere, dropProjectMcpApprovals, clearMirror, prepareMemberHome, sweepStaleHomes, acquireMemberCardHost, _resetSweepForTest: () => { sweptStale = false; } };
