'use strict';
// 隔离测试不借号：测试脚本不许把本机真实账号的凭据复制进测试 Hub / 临时配置目录（12-21 定；12-22 起绿区可直接指向已登录的原目录，那不是复制，不算）。
// 做法：按赋值追踪「来自家目录」的变量（os.homedir()、os.userInfo().homedir、USERPROFILE/HOME），
// 再追踪其中指向账号目录或凭据的（.cac / .claude / .codex / .codeagent / .ai-hub-community、codeagent-pool、w3-login，
// 或 .credentials.json / .cac.json / auth.json）；这些变量或表达式出现在复制调用（copyFileSync、cpSync、copyFile、cp、copyXxx(…)）
// 或「读出再写入」（writeFileSync(…, readFileSync(…))）的参数里，就算复制真实凭据。
// 测试自己造的假凭据、从 tests/fixtures 复制替身、临时假家目录都不来自家目录，不算。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SCAN_DIRS = ['tests', 'scripts'];
const SELF = path.relative(ROOT, __filename).replace(/\\/g, '/');
// 家目录来源；名叫 realHome / REAL_HOME 的变量（常由 --real-home 参数给出）也按真实家目录算。
const HOME_SRC = /os\.homedir\(\)|\bhomedir\(\)|os\.userInfo\(\)\.homedir|process\.env\.(?:USERPROFILE|HOME)\b|(?<![\w$.])(?:realHome|REAL_HOME)(?![\w$])|['"]--real-home['"]/;
const SECRET_PART = /['"`]\.(?:cac|claude|codex|codeagent)['"`\\/]|['"`](?:codeagent-pool|w3-login|company-w3|api-gateway)['"`]|\.credentials\.json|\.cac\.json|(?:^|[\\/'"`])auth\.json/;
// Hub 数据根目录本身（整份复制会带上号池凭据与登录态）；它下面的 tools 等子目录不算。
const HUB_ROOT_END = /['"`]\.ai-hub-community['"`]\s*\)\s*$/;
const SINK = /\b(?:copyFileSync|cpSync|copyFile|cp|copy[A-Z]\w*|copy)\s*\(|\bwriteFileSync\s*\(/g;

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

// 调用的参数文本（到配对的右括号为止）。
function sinkCalls(source) {
  const calls = [];
  for (const match of source.matchAll(SINK)) {
    let depth = 0, end = match.index + match[0].length - 1;
    for (; end < source.length; end += 1) {
      const ch = source[end];
      if (ch === '(') depth += 1;
      else if (ch === ')' && --depth === 0) break;
    }
    calls.push({ at: match.index, name: match[0].replace(/\s*\($/, ''), args: source.slice(match.index + match[0].length, end) });
  }
  return calls;
}

const lineOf = (source, at) => source.slice(0, at).split('\n').length;
// 变量出现在文本里（不算 obj.name 这样的属性名；展开写法 ...name 算）。
const blankStrings = text => text.replace(/(['"])(?:\\.|(?!\1)[^\\\n])*\1/g, '""');
const mentions = (text, names) => { const code = blankStrings(text); return [...names].some(name => new RegExp(String.raw`(?<![\w$])(?<!(?<!\.)\.)${name.replace(/\$/g, '\\$')}(?![\w$])`).test(code)); };

// 赋值表：name = 右边（到分号、换行或下一个「, 名字 =」为止）；for (const x of readdirSync(dir)) 记成 x 来自 dir。
function assignments(source) {
  const out = [];
  for (const m of source.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*=(?![=>])\s*([^;\n]*)/g)) {
    out.push([m[1], m[2].split(/,\s*[A-Za-z_$][\w$]*\s*=(?![=>])/)[0]]);
  }
  for (const m of source.matchAll(/for\s*\(\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s+of\s+[^)]*?readdirSync\(\s*([^,)]+)/g)) out.push([m[1], m[2]]);
  return out;
}

// 去掉注释（保留换行，行号不变）。
const stripComments = source => source.replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' ')).replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (m, p) => p + ' '.repeat(m.length - p.length));

function findRealCredentialCopies(raw) {
  const source = stripComments(raw);
  const pairs = assignments(source);
  const home = new Set(), secret = new Set(), hubRoot = new Set(), content = new Set();
  for (let changed = true; changed;) {
    changed = false;
    for (const [name, rhs] of pairs) {
      const fromHome = HOME_SRC.test(rhs) || mentions(rhs, home);
      if (fromHome && !home.has(name)) { home.add(name); changed = true; }
      const isSecret = mentions(rhs, secret) || (fromHome && SECRET_PART.test(rhs));
      if (isSecret && !secret.has(name)) { secret.add(name); changed = true; }
      if (fromHome && HUB_ROOT_END.test(rhs.trim()) && !hubRoot.has(name)) { hubRoot.add(name); changed = true; }
      // 读出来的凭据内容（及由它算出的值）：之后写进别处就是搬运凭据。
      const isContent = mentions(rhs, content) || (/readFileSync\s*\(/.test(rhs) && (mentions(rhs, secret) || ((HOME_SRC.test(rhs) || mentions(rhs, home)) && SECRET_PART.test(rhs))));
      if (isContent && !content.has(name)) { content.add(name); changed = true; }
    }
  }
  const hits = [];
  const lines = source.split('\n');
  for (const call of sinkCalls(source)) {
    const args = call.args;
    const line = lineOf(source, call.at);
    // 复制前几行就调用了停用（如只在某个选项下才复制的函数开头）：直接运行会先退出，不算。
    if (lines.slice(Math.max(0, line - 6), line - 1).some(l => /refuseRealCredentialRun\(/.test(l))) continue;
    let depth = 0, cut = args.length;
    for (let i = 0; i < args.length; i += 1) { const ch = args[i]; if ('([{'.includes(ch)) depth += 1; else if (')]}'.includes(ch)) depth -= 1; else if (ch === ',' && depth === 0) { cut = i; break; } }
    const firstArg = args.slice(0, cut).trim();
    if (/^(?:cpSync|cp)$/.test(call.name) && (mentions(firstArg, hubRoot)
        || ((HOME_SRC.test(firstArg) || mentions(firstArg, home)) && /['"`]\.ai-hub-community['"`]\s*\)$/.test(firstArg)))) {
      hits.push({ line, why: '整份复制家目录里的 Hub 数据目录（含号池凭据与登录态）' });
      continue;
    }
    const direct = (HOME_SRC.test(args) || mentions(args, home)) && SECRET_PART.test(args);
    const viaVar = mentions(args, secret);
    if (call.name === 'writeFileSync') {
      // 写回原目录本身（原地改，不是搬到别处）不在这条规则管：改没改设置文件由 tests/helpers/codeagent-login-dir.js 收尾核对。
      if (mentions(firstArg, secret) || mentions(firstArg, home)) continue;
      if ((/readFileSync\s*\(/.test(args) && (direct || viaVar)) || mentions(args, content)) hits.push({ line, why: '读出真实凭据再写入别处' });
      continue;
    }
    if (direct || viaVar) hits.push({ line, why: `复制家目录里的账号目录或凭据（${call.name}）` });
  }
  return hits;
}

// 已停用：文件开头几行里就调用 refuseRealCredentialRun(…)（tests/helpers/no-real-credentials.js），直接运行即报错退出。
const disabled = source => source.split('\n').slice(0, 12).some(line => /^\s*(?:require\(['"](?:\.\.?\/)+(?:tests\/)?helpers\/no-real-credentials(?:\.js)?['"]\)|__nrc\(import\.meta\.url\)\(['"][^'"]+no-real-credentials\.js['"]\))\.refuseRealCredentialRun\(/.test(line));
const PENDING_OTHER_OWNER = new Set();

function scanRepo({ includeDisabled = false } = {}) {
  const report = [];
  for (const dir of SCAN_DIRS) {
    for (const file of listFiles(dir)) {
      const rel = path.relative(ROOT, file).replace(/\\/g, '/');
      if (rel === SELF || (!includeDisabled && PENDING_OTHER_OWNER.has(rel))) continue;
      const source = fs.readFileSync(file, 'utf8');
      if (!includeDisabled && disabled(source)) continue;
      const hits = findRealCredentialCopies(source);
      if (hits.length) report.push({ file: rel, hits });
    }
  }
  return report;
}

test('检测器：从家目录复制账号目录或凭据（含间接变量、封装函数、读出再写入）都能抓到；指向原目录、自造假凭据、复制替身不算', () => {
  const bad = [
    `const src = process.env.X || path.join(os.homedir(), '.claude');\nfs.copyFileSync(path.join(src, '.credentials.json'), path.join(cfg, '.credentials.json'));`,
    `const real = path.join(os.homedir(), '.cac');\nfor (const name of fs.readdirSync(real)) { const src = path.join(real, name); fs.copyFileSync(src, path.join(cac, name)); }`,
    `const realHome = os.userInfo().homedir;\ntry { fs.copyFileSync(path.join(realHome, '.cac.json'), path.join(dir, '.cac.json')); } catch {}`,
    `fs.cpSync(path.join(os.homedir(), '.codex', 'auth.json'), dst);`,
    `const home = os.homedir();\ncopyDir(path.join(home, '.cac'), path.join(root, '.cac'));`,
    `const home = os.homedir();\nawait fs.promises.cp(path.join(home, '.ai-hub-community'), dest, { recursive: true });`,
    `fs.writeFileSync(path.join(dir, '.cac.json'), fs.readFileSync(path.join(os.homedir(), '.cac.json')));`,
    `let state = {};\ntry { state = JSON.parse(fs.readFileSync(path.join(realHome, '.cac.json'), 'utf8')); } catch {}\nconst body = { ...state, mcpServers };\nfs.writeFileSync(path.join(dir, '.cac.json'), JSON.stringify(body));`,
    `const realHome = argOf('--real-home');\ncopyDir(path.join(realHome, '.cac'), cac, { skip });`,
  ];
  const ok = [
    `fs.writeFileSync(path.join(cfg, '.credentials.json'), JSON.stringify({ fake: true }));`,
    `fs.copyFileSync(path.join(__dirname, 'fixtures', 'codeagent-standin', 'codeagent.cmd'), path.join(bin, 'codeagent.cmd'));`,
    `const home = path.join(root, 'home');\nfs.copyFileSync(path.join(home, '.claude', '.credentials.json'), path.join(backup, 'c.json'));`,
    `const cac = codeAgentLogin.dir;\nlaunch({ AI_HUB_CODEAGENT_CONFIG_DIR: cac });`,
  ];
  for (const s of bad) assert.ok(findRealCredentialCopies(s).length > 0, s);
  for (const s of ok) assert.deepEqual(findRealCredentialCopies(s), [], s);
});

test('仓库里的测试与脚本不复制本机真实账号凭据（隔离测试不借号）', () => {
  const report = scanRepo();
  assert.deepEqual(report, [], '下列文件复制了真实凭据，改成假 CLI 回放，或停用（启动即报错退出并写明原因）：\n'
    + report.map(r => `${r.file}: ` + r.hits.map(h => `第 ${h.line} 行 ${h.why}`).join('；')).join('\n'));
});

test('已停用的脚本直接运行即退出、不碰凭据', () => {
  const { spawnSync } = require('node:child_process');
  const guarded = scanRepo({ includeDisabled: true }).map(r => r.file).filter(f => disabled(fs.readFileSync(path.join(ROOT, f), 'utf8')));
  assert.ok(guarded.length > 0);
  const run = spawnSync(process.execPath, [path.join(ROOT, guarded[0])], { encoding: 'utf8', windowsHide: true, timeout: 30000, env: { ...process.env, USERPROFILE: path.join(ROOT, 'no-such-home'), HOME: path.join(ROOT, 'no-such-home') } });
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /已停用/);
});

module.exports = { findRealCredentialCopies, scanRepo };
