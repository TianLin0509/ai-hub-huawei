'use strict';
// 保留真实用户目录启动隔离 Hub 只许走共用入口 tests/helpers/codeagent-login-dir.js（12-22 定）。
// 起因：用户目录是真的，WeLink、Claude、Kimi 等都会顺着它找到真登录；共用入口过了三道检查才登记，并关掉企业助理、换上 WeLink 替身。
// 新启动器下保留真实用户目录只有两条路，本检测都报：
//   ① 调了 allowLogin 或 grantCodeAgentLogin（登记放行），文件里却没有 codeAgentLoginDir(（三道检查）；
//   ② 调了 launchIsolatedHub( / buildIsolatedHubEnv(，extraEnv 里把 USERPROFILE / HOME 设成用户目录本身
//      （os.homedir()、os.userInfo().homedir、process.env.USERPROFILE / HOME，或同文件里直接取这些的变量）。启动器运行时也会拒绝，这里提前报。
// 测试根里的假 home（path.join(root, 'home')、~/.hub-e2e-tmp 下的目录）不算；tests/helpers 与已停用（开头 refuseRealCredentialRun）的脚本不查。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SELF = path.relative(ROOT, __filename).replace(/\\/g, '/');
const HOME_SRC = /os\.homedir\(\)|(?<![\w$.])homedir\(\)|os\.userInfo\(\)\.homedir|process\.env\.(?:USERPROFILE|HOME)\b|process\.env\[['"](?:USERPROFILE|HOME)['"]\]/;

// 去掉注释（保留换行）。
const stripComments = source => source.replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' ')).replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (m, p) => p + ' '.repeat(m.length - p.length));
// 从 at 开始取一个值表达式：到同层的 , ; } ) ] 或换行为止（括号内可跨行）。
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
// 同文件里「名字 = 右边」的右边（可跨行的对象字面量也取全）。
function rhsOf(source, name) {
  const out = [];
  for (const m of source.matchAll(new RegExp(String.raw`(?<![\w$.])${name}\s*=(?![=>])\s*`, 'g'))) out.push(valueAt(source, m.index + m[0].length));
  return out;
}
// 用户目录本身：取自 HOME_SRC，且没再拼路径段、没建临时目录。
// process.env['USERPROFILE'] 里的键名不算「拼了路径段」，先抹掉再看有没有别的字符串。
const isHomeExpr = rhs => !/^\s*[{[]/.test(rhs) && HOME_SRC.test(rhs)
  && !/path\.(?:join|resolve)\s*\(|mkdtemp|['"`][^'"`\s]+['"`]/.test(rhs.replace(/process\.env\[\s*['"](?:USERPROFILE|HOME)['"]\s*\]/g, 'process.env.HOME'));
// extraEnv 里引用、展开（...name）的变量名；对象键和 a.b 的 b 不算。
const idents = text => [...new Set([...text.matchAll(/(?<![\w$'"`])(?<!(?<!\.)\.)([A-Za-z_$][\w$]*)(?![\w$]*\s*:)/g)].map(m => m[1]))];

function findRealHomeWithoutEntry(raw) {
  const source = stripComments(raw);
  const hits = [];
  if (/(?<![\w$])(?:allowLogin|grantCodeAgentLogin)\s*\(/.test(source) && !/codeAgentLoginDir\s*\(/.test(source)) hits.push('调了 allowLogin / grantCodeAgentLogin 却没走 codeAgentLoginDir(module)');
  if (!/(?:launchIsolatedHub|buildIsolatedHubEnv)\s*\(/.test(source)) return hits;
  // 同名变量在文件里每处赋值都是用户目录本身才算（不分作用域：别处同名的 home = path.join(root, 'home') 就不算，宁可漏报）。
  const homeVars = new Set(), otherVars = new Set();
  for (const m of source.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*=(?![=>])\s*/g)) (isHomeExpr(valueAt(source, m.index + m[0].length)) ? homeVars : otherVars).add(m[1]);
  for (const name of otherVars) homeVars.delete(name);
  const isReal = value => { const v = value.trim(); const first = v.split('||')[0].trim(); return isHomeExpr(first) || homeVars.has(first) || (homeVars.has(v)); };
  // 给隔离 Hub 的环境：extraEnv: 的值、buildIsolatedHubEnv( 的第二个参数；再加上它们直接引用、展开的变量（一层）。
  const envValues = [...source.matchAll(/extraEnv\s*:\s*/g)].map(m => valueAt(source, m.index + m[0].length));
  for (const m of source.matchAll(/buildIsolatedHubEnv\s*\(\s*/g)) {
    // 单测里断言启动器会拒绝的写法（assert.throws(() => buildIsolatedHubEnv(…))）不算。
    if (/assert\.(?:throws|rejects)\s*\([^\n]*$/.test(source.slice(source.lastIndexOf('\n', m.index) + 1, m.index))) continue;
    const at = m.index + m[0].length, first = valueAt(source, at);
    if (source[at + first.length] === ',') envValues.push(valueAt(source, at + first.length + 1).trim());
  }
  const texts = [];
  for (const value of envValues) {
    texts.push(value);
    for (const name of idents(value)) if (!homeVars.has(name)) texts.push(...rhsOf(source, name).filter(r => /^\s*\{/.test(r)), ...[...source.matchAll(new RegExp(String.raw`(?<![\w$.])${name}(?:\.(?:USERPROFILE|HOME)|\[\s*['"](?:USERPROFILE|HOME)['"]\s*\])\s*=(?![=>])\s*`, 'g'))].map(x => 'USERPROFILE: ' + valueAt(source, x.index + x[0].length)));
  }
  for (const text of texts) {
    for (const k of text.matchAll(/(?<![\w$.])['"]?(USERPROFILE|HOME)['"]?\s*:(?!:)\s*/g)) {
      const value = valueAt(text, k.index + k[0].length);
      if (isReal(value)) hits.push(`extraEnv 把 ${k[1]} 设成真实用户目录：${value.replace(/\s+/g, ' ').trim().slice(0, 80)}`);
    }
  }
  return [...new Set(hits)];
}

function listFiles(dir) {
  const out = [], stack = [path.join(ROOT, dir)];
  while (stack.length) {
    const current = stack.pop();
    let entries; try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (['node_modules', 'fixtures', 'helpers'].includes(e.name) || e.name.startsWith('.')) continue;
      const full = path.join(current, e.name);
      if (e.isDirectory()) stack.push(full); else if (/\.(?:c|m)?js$/.test(e.name)) out.push(full);
    }
  }
  return out;
}
const disabled = source => source.split('\n').slice(0, 12).some(line => /refuseRealCredentialRun\(/.test(line) && /no-real-credentials/.test(line));
function scanRepo() {
  const report = [];
  for (const dir of ['tests', 'scripts']) for (const file of listFiles(dir)) {
    const rel = path.relative(ROOT, file).replace(/\\/g, '/');
    if (rel === SELF) continue;
    const source = fs.readFileSync(file, 'utf8');
    if (disabled(source)) continue;
    const hits = findRealHomeWithoutEntry(source);
    if (hits.length) report.push({ file: rel, hits });
  }
  return report;
}

test('检测器：自己登记放行、extraEnv 直接给真实用户目录（直接写、经变量、env.X = 再传入）都报', () => {
  const bad = [
    `const { allowLogin } = require('./helpers/codeagent-login-dir');\nallowLogin(dataDir);\nawait launchIsolatedHub({ dataDir });`,
    `require('./helpers/isolated-user-home').${'grantCodeAgentLogin'}(dataDir, os.homedir());`, // 拆开写：launcher 单测按字面认「只有两个 helper 调它」
    `await launchIsolatedHub({ dataDir, extraEnv: { USERPROFILE: os.homedir(), HOME: os.homedir() } });`,
    `const realHome = (() => { try { return os.userInfo().homedir; } catch { return os.homedir(); } })();\nawait launchIsolatedHub({ dataDir, extraEnv: { X: '1', USERPROFILE: realHome } });`,
    `const env = { A: '1' };\nenv.USERPROFILE = process.env.USERPROFILE;\nhub = await launchIsolatedHub({ dataDir, extraEnv: env });`,
    `const base = {\n  HOME: process.env.HOME || os.homedir(),\n};\nbuildIsolatedHubEnv(dataDir, base);\nlaunchIsolatedHub({ extraEnv: { ...base } });`,
    `await launchIsolatedHub({ dataDir, extraEnv: { USERPROFILE: process.env['USERPROFILE'], HOME: process.env["HOME"] } });`,
    `const env = {};\nenv['HOME'] = process.env["HOME"];\nawait launchIsolatedHub({ dataDir, extraEnv: env });`,
    `const { buildIsolatedHubEnv } = require('./helpers/hub-launcher');\nconst env = buildIsolatedHubEnv(dataDir, { X: '1', HOME: os.homedir() }, process.env, {});`,
    `const env = buildIsolatedHubEnv(path.join(root, 'data'), {\n  USERPROFILE: process.env['USERPROFILE'],\n});`,
  ];
  const ok = [
    `const codeAgentLogin = require('./helpers/codeagent-login-dir').codeAgentLoginDir(module);\nawait launchIsolatedHub({ dataDir, extraEnv: { ...codeAgentLogin.hubEnv(dataDir) } });`,
    `const login = require('./helpers/codeagent-login-dir').codeAgentLoginDir(null, { argv });\nrequire('./helpers/codeagent-login-dir').allowLogin(dataDir);`,
    `const home = path.join(root, 'home');\nawait launchIsolatedHub({ dataDir, extraEnv: { USERPROFILE: home, HOME: home } });`,
    `const realHome = os.homedir();\nconst e2eRoot = path.join(realHome, '.hub-e2e-tmp');\nconst home = path.join(e2eRoot, 'run', 'home');\nawait launchIsolatedHub({ dataDir, extraEnv: { USERPROFILE: home } });`,
    `const realEnv = { ...process.env, USERPROFILE: os.homedir() };\nspawn(cli, [], { env: realEnv });\nawait launchIsolatedHub({ dataDir, extraEnv: { X: '1' } });`,
    `const env = buildIsolatedHubEnv(dataDir, { USERPROFILE: path.join(root, 'home'), HOME: process.env.HUB_E2E_ROOT }, process.env, {});`,
    `assert.throws(() => buildIsolatedHubEnv(data, { USERPROFILE: os.homedir() }), /inside the test root/);`,
    `// allowLogin(dataDir) 旧写法\nawait launchIsolatedHub({ dataDir, extraEnv: { USERPROFILE: path.join(os.homedir(), '.hub-e2e-tmp', 'x') } });`,
  ];
  for (const s of bad) assert.ok(findRealHomeWithoutEntry(s).length > 0, s);
  for (const s of ok) assert.deepEqual(findRealHomeWithoutEntry(s), [], s);
});

test('仓库里保留真实用户目录启动隔离 Hub 的脚本都走共用入口', () => {
  const report = scanRepo();
  assert.deepEqual(report, [], '下列文件保留真实用户目录却没走 tests/helpers/codeagent-login-dir.js 的 codeAgentLoginDir(module)：\n'
    + report.map(r => `${r.file}: ${r.hits.join('；')}`).join('\n'));
});

module.exports = { findRealHomeWithoutEntry, scanRepo };
