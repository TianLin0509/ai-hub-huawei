'use strict';
// 企业助理真机脚本不碰任何真实账号（12-22 定，做法照 tests/smoke-meeting-card-pkg.js）：
//   用户目录（USERPROFILE / HOME / APPDATA / LOCALAPPDATA）指到本次临时空目录，里面没有 .welink-cli、.cac、.claude、.codex；
//   助理照开（定时器关），WeLink 用本次生成的替身脚本；CodeAgent 用仓库假 CLI 回放：serve → tests/fixtures/codeagent-serve-fake，
//   其余 → tests/fixtures/codeagent-pool-fake；-p 一次性调用不调模型，立即失败退出。配置目录是本次临时目录里的空目录。
// 数据根放 ~/.hub-e2e-tmp/<前缀>-xxx（不放 AppData：助理卡片的镜像用户目录要求数据目录不在 AppData，见 tests/helpers/hub-launcher.js）。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const j = JSON.stringify;
const userHomeDir = () => { try { return os.userInfo().homedir; } catch { return os.homedir(); } };
const e2eBase = () => path.join(userHomeDir(), '.hub-e2e-tmp');

function makeRoot(prefix) {
  fs.mkdirSync(e2eBase(), { recursive: true });
  return fs.mkdtempSync(path.join(e2eBase(), prefix));
}

// WeLink 登录副本（welink-home\.welink-cli\credentials.json）：只看在不在，不打开。读不了目录（不是「不存在」）就抛错，调用方判失败，不当成「没有副本」。
function welinkCopies() {
  const out = [];
  const scan = (dir, depth) => {
    if (depth > 8) return;
    let es = []; try { es = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { if (e.code === 'ENOENT' && depth > 0) return; if (e.code === 'ENOENT' && depth === 0) return; throw new Error('WeLink 副本自查读不了目录 ' + dir + '：' + e.code); }
    for (const e of es) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (!['node_modules', '.git'].includes(e.name)) scan(p, depth + 1); }
      else if (e.name === 'credentials.json' && /[\\/]welink-home[\\/]\.welink-cli$/i.test(dir)) out.push(p);
    }
  };
  scan(e2eBase(), 0);
  return out;
}

// 在 root 下备好空用户目录、WeLink 替身、假 CodeAgent，返回给 launchIsolatedHub 的 extraEnv 片段与提示日志读取器。
// silentMatch：提示文字匹配这个正则时假 serve 不回答、一直显示在跑，直到被中断（模拟公司模型要好几分钟）。
function fakeCompanyHome(root, { silentMatch = '' } = {}) {
  const home = path.join(root, 'home');
  for (const d of [home, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local'), path.join(root, 'codeagent'), path.join(root, 'empty')]) fs.mkdirSync(d, { recursive: true });
  const welinkStub = path.join(root, 'welink-disabled.js');
  fs.writeFileSync(welinkStub, 'process.stdout.write(JSON.stringify({ authenticated: false, loggedIn: false }));');
  const promptLog = path.join(root, 'prompts.jsonl'), standinLog = path.join(root, 'codeagent-standin.log');
  const standin = path.join(root, 'codeagent-standin.js'), providers = path.join(root, 'providers.json');
  // 假 serve 的模型清单（空清单时 Hub 判 serve 不可用、改走终端）
  fs.writeFileSync(providers, j({ providers: [{ id: 'w3', status: 'available', models: { 'GLM-5.2-WX-Auto': { id: 'GLM-5.2-WX-Auto', display_name: 'GLM-5.2-WX-Auto', max_context_tokens: 202752 } } }] }));
  fs.writeFileSync(standin, `'use strict';
try { require('fs').appendFileSync(${j(standinLog)}, JSON.stringify(process.argv.slice(2)) + String.fromCharCode(10)); } catch {}
if (process.argv[2] === 'serve') {
  // 假 serve 只认 --host/--port/--token/--config-dir；卡片成员会多带 --settings 等，替身里去掉（假 serve 不用它们）
  const keep = ['--host', '--port', '--token', '--config-dir'], rest = process.argv.slice(3), args = [];
  for (let i = 0; i < rest.length; i++) { if (keep.includes(rest[i])) { args.push(rest[i], rest[i + 1]); i++; } else if (String(rest[i + 1] || '').slice(0, 2) !== '--' && rest[i].startsWith('--')) i++; }
  process.argv = [process.argv[0], process.argv[1], 'serve', ...args];
  process.env.SERVE_FAKE_PROVIDERS = ${j(providers)};
  process.env.SERVE_FAKE_SESSION = '1';
  process.env.SERVE_FAKE_PROMPT_LOG = ${j(promptLog)};
  ${silentMatch ? `process.env.SERVE_FAKE_SILENT_MATCH = ${j(silentMatch)};` : ''}
  require(${j(path.join(__dirname, '..', 'fixtures', 'codeagent-serve-fake', 'codeagent-serve-fake.js'))});
} else if (process.argv.slice(2).includes('-p')) {
  // 一次性调用（如库地图的模型分类）：不调模型，读完输入立即失败退出，让 Hub 按「模型不可用」走规则结果
  process.stdin.on('data', () => {}); process.stdin.on('end', () => { process.stderr.write('fake CodeAgent: -p not supported' + String.fromCharCode(10)); process.exit(1); });
  setTimeout(() => process.exit(1), 3000);
} else {
  require(${j(path.join(__dirname, '..', 'fixtures', 'codeagent-pool-fake', 'codeagent-fake.js'))});
}
`);
  const standinCmd = path.join(root, 'codeagent.cmd');
  fs.writeFileSync(standinCmd, `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${process.execPath}" "${standin}" %*\r\n`);
  const env = {
    USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1',
    CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_WELINK_CLI: welinkStub,
    AI_HUB_CODEAGENT_COMMAND: standinCmd, AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent'), CODEAGENT3_CONFIG_DIR: '',
    CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'), AI_HUB_WORKSPACE_ROOT: path.join(root, 'workspaces'),
    DEEPSEEK_API_KEY: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '', AI_HUB_API_GATEWAY_KEY: '' };
  for (const name of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${name}_ROOTS`] = path.join(root, 'empty');
  // 启动测试的终端里带的各类密钥、令牌、凭据文件变量一律清空，不带进隔离实例（如 CLAUDE_API_KEY、BAILIAN_API_KEY、CODEHUB_TOKEN、E2E_GATEWAY_KEY_FILE）。
  const SECRET = /(?:API_?KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?|KEY)(?:_FILE|_PATH)?$/i;
  for (const k of Object.keys(process.env)) if (SECRET.test(k) && !(k in env)) env[k] = '';
  for (const k of ['CLAUDE_API_KEY', 'BAILIAN_API_KEY', 'CODEHUB_TOKEN', 'CODEHUB_X_AUTH_TOKEN', 'CODEHUB_TOKEN_FILE', 'E2E_GATEWAY_KEY_FILE', 'GOOGLE_APPLICATION_CREDENTIALS', 'CLAUDE_CODE_OAUTH_TOKEN', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'DASHSCOPE_API_KEY', 'MOONSHOT_API_KEY', 'KIMI_API_KEY', 'ZHIPU_API_KEY']) env[k] = '';
  // 假 serve 收到的每条提示（JSONL，一行一条；中断也记一行 {abort}）
  const prompts = () => { try { return fs.readFileSync(promptLog, 'utf8').split(/\r?\n/).filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return {}; } }).filter(x => typeof x.text === 'string'); } catch { return []; } };
  return { home, env, promptLog, standinLog, prompts };
}

// 用完删本次数据目录与 home；out 在 root 外时整个 root 删掉（前缀核对，防删错）。
function cleanupRoot(root, { out, dataDir, prefix }) {
  for (const d of [dataDir, path.join(root, 'home')]) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 }); } catch {} }
  const inside = (path.resolve(out).toLowerCase() + path.sep).startsWith(path.resolve(root).toLowerCase() + path.sep);
  if (!inside && path.basename(root).startsWith(prefix) && path.dirname(path.resolve(root)).toLowerCase() === path.resolve(e2eBase()).toLowerCase()) {
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 }); } catch {}
  }
}

module.exports = { makeRoot, welinkCopies, fakeCompanyHome, cleanupRoot, userHomeDir };
