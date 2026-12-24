'use strict';
// 绿区真机脚本共用入口：用绿区电脑上原本就登录着的公司 CodeAgent 账号（12-22 定），配置目录就是本机用户目录下的 .cac，
// 不复制、不新登录。隔离 Hub 不传 AI_HUB_CODEAGENT_CONFIG_DIR、不改 USERPROFILE/HOME（由 hubEnv 登记给启动器）：默认就解析到已登录的 ~/.cac，
// 启动时往目录里装钩子脚本、同步 company-team 技能、起默认模型看护这三处都不跑（main.js 启动段 allowed 判断）。
// 启动前三道检查，任一不过就退出 2（不起 Hub、不建临时目录）：
//   ① 显式给了 --codeagent-config <目录>（或 --codeagent-config=<目录>）；
//   ② 它和 <USERPROFILE>\.cac 是同一个目录（Hub 不传目录变量时只会用这个）；
//   ③ 显式确认在绿区测试机上跑（--on-test-machine）：非绿区电脑误跑直接拒绝（非绿区的隔离测试照规定不借号）。
// 前后核对与收尾只用 tests/helpers/codeagent-real-login.js（与进展卡、黑板的绿区驱动同一份）：设置文件哈希只报告不写回，
// 目录清单分级（Hub 部署类变化或别的会话记录被删判失败，其余只列出），只按本次会话编号删记录。Claude 账号一律不用。
const fs = require('node:fs');
const path = require('node:path');
const login = require('./codeagent-real-login');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// 判失败的设置文件；同级 .cac.json、.claude.json 常被 CLI 自己改（信任项目、计数、模型清单缓存），只列出。
const FATAL_SETTINGS = new Set(['settings.json', 'settings.local.json']);
// 各家按量 Key 与模型出口变量：隔离 Hub 里一律清空。
const CLEARED_KEYS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY', 'OPENAI_BASE_URL',
  'DEEPSEEK_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'DASHSCOPE_API_KEY', 'MOONSHOT_API_KEY', 'KIMI_API_KEY', 'ZHIPU_API_KEY', 'AI_HUB_API_GATEWAY_KEY'];

function argValue(argv, flag) {
  const at = argv.indexOf(flag);
  if (at >= 0) return argv[at + 1] || '';
  const inline = argv.find(a => a.startsWith(flag + '='));
  return inline ? inline.slice(flag.length + 1) : '';
}
const realDir = p => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
const sameDir = (a, b) => realDir(a).toLowerCase() === realDir(b).toLowerCase();

function refuse(name, why) {
  console.error(`[未运行] ${name}：${why}`
    + '\n  本脚本只在公司绿区测试机上跑，直接用那台电脑上已登录的公司 CodeAgent 账号（用户目录下的 .cac，不复制凭据）：'
    + `\n  node tests/${name} --codeagent-config <用户目录>\\.cac --on-test-machine …`
    + '\n  非绿区请用 tests/fixtures 下的替身，不借号。');
  process.exit(2);
}

function sessionIdsFromHubData(dataDir) {
  const ids = new Set();
  for (const name of ['state.json', 'state.json.bak']) {
    try {
      const state = JSON.parse(fs.readFileSync(path.join(dataDir, name), 'utf8'));
      for (const s of state.sessions || []) for (const key of ['ccSessionId', 'codeagentSessionId']) if (UUID.test(String(s?.[key] || ''))) ids.add(String(s[key]));
    } catch { /* 没有就算了 */ }
  }
  return ids;
}

// 给启动器登记「这个数据目录的隔离 Hub 可以用本机原来登录的 CodeAgent」。只有显式给了 --codeagent-config、且就是用户目录下已登录的 .cac 才登记。
// 自己做核对收尾、不用下面整套入口的驱动，在 launchIsolatedHub 之前调一次：allowLogin(dataDir)。
function allowLogin(dataDir, { argv = process.argv, env = process.env } = {}) {
  const raw = argValue(argv, '--codeagent-config'), home = env.USERPROFILE || env.HOME || '';
  if (!raw) throw Error('没有用 --codeagent-config 给出已登录的 CodeAgent 配置目录');
  if (!home || !sameDir(path.resolve(raw), path.join(home, '.cac'))) throw Error('--codeagent-config 必须是本机用户目录下的 .cac');
  login.requireLogin(path.resolve(raw));
  require('./isolated-user-home').grantCodeAgentLogin(dataDir, home);
}

// 哪些会话要靠模型菜单才能用上点名的模型、因此没选（产品记在隔离数据目录的 codeagent-model.log）：驱动据此跳过该组并注明。
// 菜单被拦后改走会话自己的设置文件换成了的（switch-settings-only），不算跳过。
function skippedModelPicks(dataDir) {
  const rows = [];
  for (const name of ['codeagent-model.log.1', 'codeagent-model.log']) {
    let text = ''; try { text = fs.readFileSync(path.join(dataDir, 'logs', name), 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) { const m = /event=pick-forbidden session=(\S+) model=(.+)$/.exec(line); if (m && m[2] !== 'first') rows.push({ session: m[1], model: m[2].trim() });
      const done = /event=switch-settings-only session=(\S+) model=(\S+)/.exec(line); if (done) { const i = rows.findLastIndex(x => x.session === done[1] && x.model === done[2]); if (i >= 0) rows.splice(i, 1); } }
  }
  return rows;
}
// 收尾证据（删了哪些、目录差在哪：只有文件名和时间）：写在测试根下，外壳 e2e-isolated-hub 删测试根之前收进报告；绿区执行器下另存一份在运行目录。
function writeEvidence(dataDir, evidence, env = process.env) {
  const dirs = [dataDir && path.dirname(path.resolve(dataDir)), env.GREEN_NODE_REPORT && path.dirname(env.GREEN_NODE_REPORT)].filter(Boolean);
  for (const d of dirs) try { fs.writeFileSync(path.join(d, 'login-evidence.json'), JSON.stringify(evidence)); } catch { /* 目录没了就只在返回值里 */ }
}

// 直接运行时做三道检查（不过就退出 2）；被别的测试当模块 require 时返回 null，不拦。
function codeAgentLoginDir(mod, { argv = process.argv, env = process.env } = {}) {
  if (mod && require.main && mod !== require.main) return null;
  const name = path.basename(String(mod?.filename || 'script'));
  const raw = argValue(argv, '--codeagent-config');
  if (!raw) refuse(name, '没有用 --codeagent-config 给出已登录的 CodeAgent 配置目录');
  const dir = path.resolve(raw);
  const home = env.USERPROFILE || env.HOME || '';
  if (!home || !sameDir(dir, path.join(home, '.cac'))) refuse(name, `--codeagent-config 必须是本机用户目录下的 .cac（${home ? path.join(home, '.cac') : '没有 USERPROFILE'}）：隔离 Hub 不传目录变量时只会用它`);
  if (!argv.includes('--on-test-machine')) refuse(name, '没有加 --on-test-machine 确认是在绿区测试机上跑');
  try { login.requireLogin(dir); } catch (error) { refuse(name, error.message); }
  const settings = login.snapshotSettings(dir);
  const before = login.manifest(dir), startedAt = Date.now();
  return {
    dir,
    // 并进隔离 Hub 的 extraEnv：两个目录变量清空（启动不往原目录写东西），Claude / Codex / Hub 家目录指到测试根下的空目录，按量 Key 清空，企业助理与真 WeLink 关掉。
    hubEnv(dataDir) {
      allowLogin(dataDir, { argv, env }); // 启动器默认会换掉用户目录：为这个数据目录登记放行
      const empty = path.join(path.dirname(path.resolve(dataDir)), 'isolated-empty');
      const dirs = { CLAUDE_CONFIG_DIR: path.join(empty, 'claude'), CODEX_HOME: path.join(empty, 'codex'), CLAUDE_HUB_HOME_DIR: path.join(empty, 'hub-home') };
      for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
      // 用户目录是真的，WeLink 登录也是真的：助理关、助理定时器关、welink-cli 用仓库替身（启动器 applyUserHome 还会强制一遍，调用方覆盖不了）。
      const welink = { CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_WELINK_CLI: require('./isolated-user-home').WELINK_STANDIN };
      return { AI_HUB_CODEAGENT_CONFIG_DIR: '', CODEAGENT3_CONFIG_DIR: '', ...dirs, ...welink, ...Object.fromEntries(CLEARED_KEYS.map(k => [k, ''])) };
    },
    // 收尾：只删本次会话编号的记录，再核对；settingsUnchanged 为 false 即判失败（settings*.json 被改，或 Hub 部署类路径有变化、别的会话记录被删）。
    // 会话编号只认隔离 Hub 状态里本次建的（或调用方明确拿到的）；跑前就有记录的编号一律不删、清单对比也不豁免。
    // quitOk=false（隔离 Hub 没确认退出）：只核对、不删，并判失败——进程可能还在写。
    finish({ dataDir = '', sessionIds = [], quitOk = true } = {}) {
      const preexisting = id => Object.keys(before).some(rel => rel.includes('/' + id + '.jsonl') || rel.includes('/' + id + '/'));
      const ids = [...new Set([...sessionIds, ...(dataDir ? sessionIdsFromHubData(dataDir) : [])])].filter(id => UUID.test(String(id || '')) && !preexisting(id));
      const removed = quitOk ? login.removeOwnTranscripts(dir, ids, before) : [];
      const verify = login.verifySettings(settings);
      const changed = [...verify.changed, ...verify.appeared].filter(n => FATAL_SETTINGS.has(n));
      const after = login.manifest(dir), diff = login.diffManifest(before, after, ids);
      const fatal = [...new Set([...changed, ...diff.fail, ...(quitOk ? [] : ['隔离 Hub 没确认退出：本次会话记录未删，需人工核对'])])];
      const noted = [...new Set([...verify.changed, ...verify.appeared].filter(n => !FATAL_SETTINGS.has(n)).concat(diff.info))];
      if (fatal.length) console.error('[失败] 原登录目录里会改变账号行为的地方有变化：\n  ' + fatal.slice(0, 40).join('\n  ') + (fatal.length > 40 ? `\n  …共 ${fatal.length} 项` : ''));
      if (noted.length) console.error('[留意] 原登录目录里的其他变化（可能是 CLI 自己或别的测试在写，只列出）：\n  ' + noted.slice(0, 20).join('\n  ') + (noted.length > 20 ? `\n  …共 ${noted.length} 项` : ''));
      const stamp = rel => ({ file: rel, before: before[rel]?.mtimeMs ?? null, after: after[rel]?.mtimeMs ?? null });
      const settingsTime = n => { try { return Math.round(fs.statSync(path.join(n === '.cac.json' ? path.dirname(dir) : dir, n)).mtimeMs); } catch { return null; } };
      const skippedModels = dataDir ? skippedModelPicks(dataDir) : [];
      if (skippedModels.length) console.error(`[跳过] ${skippedModels.length} 个会话要开模型菜单才能用上点名的模型，没有选：` + [...new Set(skippedModels.map(x => x.model))].join('、'));
      const evidence = { startedAt, endedAt: Date.now(), removed, added: diff.added.map(stamp), changed: diff.changed.map(stamp), gone: diff.removed.map(stamp), fatal,
        settings: [...verify.changed, ...verify.appeared].map(n => ({ file: n, after: settingsTime(n) })), skippedModels };
      writeEvidence(dataDir, evidence, env);
      return { evidence, skippedModels, removed, settingsUnchanged: fatal.length === 0, changed, fatal, noted };
    },
  };
}

module.exports = { allowLogin, codeAgentLoginDir, sessionIdsFromHubData, skippedModelPicks };
