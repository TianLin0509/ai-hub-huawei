'use strict';
// 隔离 Hub 不许拿到真实 CodeAgent 目录（12-22 定）：main.js 启动段在隔离实例里只要 AI_HUB_CODEAGENT_CONFIG_DIR 非空，
// 就往那个目录装钩子脚本、改 settings.json、同步技能，会改写测试机上已登录账号的原目录。
// 绿区真机脚本一律走 tests/helpers/codeagent-login-dir.js：hubEnv() 把两个目录变量清空，Hub 自己解析到 ~/.cac 且不写它。
// 本检测：tests/ 与 scripts/ 下，凡把 AI_HUB_CODEAGENT_CONFIG_DIR / CODEAGENT3_CONFIG_DIR 设成（对象字面量键、env.X = …、
// env['X'] = …）一个来自真实用户目录的值即违规：
//   ① 值里有用户目录来源（os.homedir()、os.userInfo().homedir、USERPROFILE / HOME 环境变量）且拼了 '.cac'；
//   ② 直接透传 process.env.AI_HUB_CODEAGENT_CONFIG_DIR / CODEAGENT3_CONFIG_DIR（启动测试的会话自己的真实目录）；
//   以及经同文件变量赋值间接得到上面这些。
// 设成 ''、测试根下自造的假目录（path.join(root, 'codeagent') 之类）不算；单测在自己进程里「先存原值、测完还原」
// （const saved = { X: process.env.X } / const old = process.env.X; … process.env.X = old）也不算。先抹掉注释，字符串里只留 '.cac' 和两个变量名。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SCAN_DIRS = ['tests', 'scripts'];
const SELF = path.relative(ROOT, __filename).replace(/\\/g, '/');
// 共用入口与启动器本身（清空、核对、登记这两个变量是它们的本职）。
const ALLOW = new Set(['tests/helpers/codeagent-login-dir.js', 'tests/helpers/codeagent-real-login.js', 'tests/helpers/isolated-user-home.js', 'tests/helpers/hub-launcher.js']);
const KEYS = ['AI_HUB_CODEAGENT_CONFIG_DIR', 'CODEAGENT3_CONFIG_DIR'];
const KEY = KEYS.join('|');

const HOME_SRC = /os\.homedir\(\)|(?<![\w$.])homedir\(\)|os\.userInfo\(\)\.homedir|process\.env\.(?:USERPROFILE|HOME)\b|process\.env\[['"](?:USERPROFILE|HOME)['"]\]|(?<![\w$.])(?:realHome|REAL_HOME)(?![\w$])/;
const CAC = /['"`]\.cac['"`]/;
// '.cac' 紧跟用户目录（中间没有别的路径段）才算真实目录：path.join(home, '.cac')、home + '\\.cac'、`${home}\\.cac`；
// path.join(os.homedir(), '.hub-e2e-tmp', 'run', '.cac') 是测试根下的假目录，不算。
const cacAfterHome = (rhs, homeNames) => {
  const names = [...homeNames].map(n => n.replace(/\$/g, '\\$')).join('|');
  const head = `(?:${HOME_SRC.source}${names ? String.raw`|(?<![\w$.])(?:${names})(?![\w$])` : ''})`;
  return new RegExp(head + String.raw`\s*(?:,|\+|\})\s*['"\`]\.cac['"\`]`).test(rhs);
};
const PASSTHROUGH = new RegExp(String.raw`process\.env(?:\.(?:${KEY})\b|\[['"](?:${KEY})['"]\])`);
const SAVE_NAME = /(?:const|let|var)\s+(?:saved?|before|old|prev|orig|backup|snapshot|restore)\w*\s*=\s*$/i;

// 去掉注释（保留换行，行号不变）。
const stripComments = source => source.replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' ')).replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (m, p) => p + ' '.repeat(m.length - p.length));
// 字符串只留 '.cac'、两个变量名和 USERPROFILE / HOME，其余抹成空串（长度不变，行号不变）。
const HAS_CAC = text => /(?:^|[\\/])\.cac(?:[\\/]|$)/.test(text.replace(/\\\\/g, '/'));
const blankText = (q, text) => HAS_CAC(text) ? q + '.cac' + q + text.replace(/[^\n]/g, ' ').slice(Math.min(text.length, 6)) : q + text.replace(/[^\n]/g, ' ') + q;
function blankStrings(source) {
  return source.replace(/(['"])((?:\\.|(?!\1)[^\\\n])*)\1|`((?:\\[\s\S]|[^\\`])*)`/g, (m, q, body, tpl) => {
    if (tpl === undefined) {
      if (/^\.cac$/.test(body) || new RegExp(`^(?:${KEY}|USERPROFILE|HOME)$`).test(body)) return m;
      return blankText(q, body);
    }
    // 模板串：${…} 里的表达式照留，其余文字照字符串处理。
    const parts = tpl.split(/(\$\{[^}]*\})/);
    return '`' + parts.map(p => p.startsWith('${') ? p : (HAS_CAC(p) ? "'.cac'" : p.replace(/[^\n]/g, ' '))).join('') + '`';
  });
}
const mentions = (text, names) => [...names].some(name => new RegExp(String.raw`(?<![\w$])(?<!(?<!\.)\.)${name.replace(/\$/g, '\\$')}(?![\w$])`).test(text));

// 赋值表：name = 右边（到分号、换行或下一个「, 名字 =」为止）。
function assignments(source) {
  const out = [];
  // 用前瞻取右边，不吞掉同一行后面的「, 名字 =」（let a = '', b = …）。
  for (const m of source.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*=(?![=>])(?=\s*([^;\n]*))/g)) out.push([m[1], m[2].split(/,\s*[A-Za-z_$][\w$]*\s*=(?![=>])/)[0]]);
  return out;
}

// 从 at 开始取一个值表达式：到同层的 , ; } ) ] 或换行为止。
function valueAt(source, at) {
  let depth = 0, i = at;
  for (; i < source.length; i += 1) {
    const ch = source[i];
    if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch)) { if (depth === 0) break; depth -= 1; }
    else if (depth === 0 && (ch === ',' || ch === ';' || ch === '\n')) break;
  }
  return source.slice(at, i);
}

// at 所在对象字面量的左花括号位置。
function openBrace(source, at) {
  let depth = 0;
  for (let i = at - 1; i >= 0; i -= 1) {
    const ch = source[i];
    if ('}])'.includes(ch)) depth += 1;
    else if ('{[('.includes(ch)) { if (depth === 0) return ch === '{' ? i : -1; depth -= 1; }
  }
  return -1;
}

function findRealCacToHub(raw) {
  const source = blankStrings(stripComments(raw));
  const pairs = assignments(source);
  const home = new Set(), real = new Set();
  const isReal = rhs => PASSTHROUGH.test(rhs) || mentions(rhs, real) || cacAfterHome(rhs, home);
  for (let changed = true; changed;) {
    changed = false;
    for (const [name, rhs] of pairs) {
      if (KEYS.includes(name)) continue;
      // 用户目录本身（不再拼别的路径段）才算；拼了 '.hub-e2e-tmp' 之类的是测试根，不是账号目录。
      if ((HOME_SRC.test(rhs) || mentions(rhs, home)) && !/(['"`]) +\1/.test(rhs) && !CAC.test(rhs) && !home.has(name)) { home.add(name); changed = true; }
      if (isReal(rhs) && !real.has(name)) { real.add(name); changed = true; }
    }
  }
  const hits = [];
  // 对象键 X: …；赋值 .X = … / ['X'] = …（不算 ===、=>）。
  const SINK = new RegExp(String.raw`(?:(?<![\w$.])['"]?(?:${KEY})['"]?\s*:(?!:)|(?:\.(?:${KEY})|\[\s*['"](?:${KEY})['"]\s*\])\s*=(?![=>]))\s*`, 'g');
  for (const m of source.matchAll(SINK)) {
    // 三元表达式里的 「? X : …」不是对象键：键前面必须是 { , 或行首。
    if (/:\s*$/.test(m[0]) && !/[{,(]\s*$|^\s*$/.test(source.slice(source.lastIndexOf('\n', m.index) + 1, m.index))) continue;
    const value = valueAt(source, m.index + m[0].length).trim();
    const key = KEYS.find(k => m[0].includes(k));
    const identity = new RegExp(String.raw`^process\.env(?:\.${key}|\[['"]${key}['"]\])$`);
    // 存原值：键与值是同一个变量，且这个对象赋给 saved / before / old… 这类名字。
    if (/:\s*$/.test(m[0]) && identity.test(value) && SAVE_NAME.test(source.slice(0, openBrace(source, m.index)))) continue;
    // 还原：process.env.X = old，而 old 当初就是 process.env.X 原样存下来的。
    if (/process\.env$/.test(source.slice(Math.max(0, m.index - 11), m.index)) && pairs.some(([n, rhs]) => n === value && identity.test(rhs.trim()))) continue;
    if (value && isReal(value)) hits.push({ line: source.slice(0, m.index).split('\n').length, value: value.replace(/\s+/g, ' ').slice(0, 120) });
  }
  return hits;
}

function listFiles(dir) {
  const out = [];
  const stack = [path.join(ROOT, dir)];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === 'fixtures' || entry.name.startsWith('.')) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (/\.(?:c|m)?js$/.test(entry.name)) out.push(full);
    }
  }
  return out;
}
// 已停用（文件开头就 refuseRealCredentialRun，直接运行即退出）的不算。
const disabled = source => source.split('\n').slice(0, 12).some(line => /refuseRealCredentialRun\(/.test(line) && /no-real-credentials/.test(line));

function scanRepo() {
  const report = [];
  for (const dir of SCAN_DIRS) {
    for (const file of listFiles(dir)) {
      const rel = path.relative(ROOT, file).replace(/\\/g, '/');
      if (rel === SELF || ALLOW.has(rel)) continue;
      const source = fs.readFileSync(file, 'utf8');
      if (disabled(source)) continue;
      const hits = findRealCacToHub(source);
      if (hits.length) report.push({ file: rel, hits });
    }
  }
  return report;
}

test('检测器：对象键、env.X =、process.env.X = 三种写法把真实 .cac 交给 Hub 都能抓到（含透传、间接变量）', () => {
  const bad = [
    // 对象字面量键 + 用户目录拼 .cac
    `launchIsolatedHub({ extraEnv: { AI_HUB_CODEAGENT_CONFIG_DIR: path.join(os.homedir(), '.cac'), X: 1 } });`,
    // env.X = 透传启动会话自己的目录变量
    `const env = {};\nenv.AI_HUB_CODEAGENT_CONFIG_DIR = process.env.AI_HUB_CODEAGENT_CONFIG_DIR || process.env.CODEAGENT3_CONFIG_DIR || path.join(os.homedir(), '.cac');`,
    // process.env.X = 经变量间接得到
    `const home = process.env.USERPROFILE || os.homedir();\nconst configDir = path.resolve(path.join(home, '.cac'));\nprocess.env.CODEAGENT3_CONFIG_DIR = configDir;`,
    // 变量透传 + 对象键（旧真机脚本的写法）
    `const profile = process.env.AI_HUB_CODEAGENT_CONFIG_DIR || process.env.CODEAGENT3_CONFIG_DIR || path.join(os.homedir(), '.cac');\nhub = await launch({ extraEnv: { AI_HUB_CODEAGENT_CONFIG_DIR: profile, CLAUDE_HUB_HOME_DIR: home } });`,
    // 带引号的键、env['X'] =、模板串里的 .cac
    `const env = { 'CODEAGENT3_CONFIG_DIR': \`\${process.env.USERPROFILE}\\\\.cac\` };`,
    `env['AI_HUB_CODEAGENT_CONFIG_DIR'] = process.env['CODEAGENT3_CONFIG_DIR'];`,
    `launch({ extraEnv: { AI_HUB_CODEAGENT_CONFIG_DIR: process.env.AI_HUB_CODEAGENT_CONFIG_DIR } });`,
    `let standinCmd = '', profile = path.resolve(process.env.CODEAGENT3_CONFIG_DIR || path.join(os.homedir(), '.cac'));\nlaunch({ extraEnv: { AI_HUB_CODEAGENT_CONFIG_DIR: profile } });`,
  ];
  const ok = [
    `launch({ extraEnv: { ...codeAgentLogin.hubEnv(dataDir), AI_HUB_WORKSPACE_ROOT: work } });`,
    `launch({ extraEnv: { AI_HUB_CODEAGENT_CONFIG_DIR: '', CODEAGENT3_CONFIG_DIR: '' } });`,
    `const root = path.join(os.homedir(), '.hub-e2e-tmp', 'run1');\nconst env = { AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'codeagent') };`,
    `const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'x-'));\nenv.AI_HUB_CODEAGENT_CONFIG_DIR = path.join(tmp, 'cac');`,
    `delete env.AI_HUB_CODEAGENT_CONFIG_DIR;\nif (env.AI_HUB_CODEAGENT_CONFIG_DIR === process.env.AI_HUB_CODEAGENT_CONFIG_DIR) throw Error('x');`,
    `// 旧写法 AI_HUB_CODEAGENT_CONFIG_DIR: path.join(os.homedir(), '.cac')\nconst note = 'AI_HUB_CODEAGENT_CONFIG_DIR: ~/.cac';`,
    `const cac = codeAgentLogin.dir;\nconst state = path.join(cac, '.cac.json');`,
    `const saved = { CLAUDE_HUB_DATA_DIR: process.env.CLAUDE_HUB_DATA_DIR, AI_HUB_CODEAGENT_CONFIG_DIR: process.env.AI_HUB_CODEAGENT_CONFIG_DIR };`,
    `const oldConfigDir = process.env.AI_HUB_CODEAGENT_CONFIG_DIR;\nprocess.env.AI_HUB_CODEAGENT_CONFIG_DIR = path.join(dir, 'x');\nif (oldConfigDir === undefined) delete process.env.AI_HUB_CODEAGENT_CONFIG_DIR;\nelse process.env.AI_HUB_CODEAGENT_CONFIG_DIR = oldConfigDir;`,
    `launch({ extraEnv: { AI_HUB_CODEAGENT_CONFIG_DIR: path.join(os.homedir(), '.hub-e2e-tmp', 'run', '.cac') } });`,
    `const realHome = os.homedir();\nconst fakeCac = path.join(realHome, '.hub-e2e-tmp', 'run', '.cac');\nlaunch({ extraEnv: { CODEAGENT3_CONFIG_DIR: fakeCac } });`,
    `const e2eRoot = path.resolve(process.env.HUB_E2E_ROOT || path.join(os.homedir(), '.hub-e2e-tmp'));\nconst root = fs.mkdtempSync(path.join(e2eRoot, 'x-')), home = path.join(root, 'home');\nlaunch({ extraEnv: { AI_HUB_CODEAGENT_CONFIG_DIR: path.join(home, '.cac') } });`,
    `const CAC = codeAgentLogin ? codeAgentLogin.dir : path.join(TEMP_ROOT, 'cac-home', '.cac');\nlaunch({ extraEnv: { ...(codeAgentLogin ? codeAgentLogin.hubEnv(DATA_DIR) : { AI_HUB_CODEAGENT_CONFIG_DIR: CAC }) } });`,
  ];
  for (const s of bad) assert.ok(findRealCacToHub(s).length > 0, s);
  for (const s of ok) assert.deepEqual(findRealCacToHub(s), [], s);
});

test('仓库里的测试与脚本不把真实 CodeAgent 目录交给隔离 Hub（走 tests/helpers/codeagent-login-dir.js 的 hubEnv）', () => {
  const report = scanRepo();
  assert.deepEqual(report, [], '下列文件把真实 .cac 传进了 AI_HUB_CODEAGENT_CONFIG_DIR / CODEAGENT3_CONFIG_DIR，改走共用入口或停用：\n'
    + report.map(r => `${r.file}: ` + r.hits.map(h => `第 ${h.line} 行 = ${h.value}`).join('；')).join('\n'));
});

module.exports = { findRealCacToHub, scanRepo };
