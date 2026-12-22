'use strict';
// 员工助手技能导入改写（core/skill-plaza/compat-rewrite.js）。样例按员工助手命令行帮助和 file 卡片规范自拟，不含真实技能正文。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const c = require('../core/skill-plaza/compat-rewrite.js');

const INSTALL = 'C:\\Program Files (x86)\\UniAssistant\\WeClaw Desktop.exe';
const BUNDLED = 'C:\\Program Files (x86)\\UniAssistant\\resources\\bundled\\opencode';
const ENV_FULL = { weclawCli: `${BUNDLED}\\weclaw-cli.exe`, clouddocsCli: `${BUNDLED}\\clouddocs-cli.exe`, welinkCli: 'C:\\Users\\u\\AppData\\Roaming\\npm\\welink-cli.ps1', welinkOnPath: true };

const SKILL = [
  '# 群置顶卡片',
  '1. 查群：',
  '```bash',
  'weclaw-cli welink group-search --text "联调"',
  'weclaw-cli welink group-top-card-query --im-group-id 1',
  'welink-cli search group --text 联调',
  'clouddocs-cli page list',
  '```',
  '2. 有歧义时调用 `ask_user_question` 工具让用户选。',
  '3. 生成的表格用 file 卡片展示：',
  '```file',
  '{"name":"周报.xlsx","path":"D:/out/周报.xlsx"}',
  '```',
  '安装：npm i -g @welink/welink-cli；详见 welink-cli-tool 技能。',
].join('\n');

test('probeEnv：从员工助手安装位置推出自带命令行，welink-cli 先认 PATH', () => {
  const files = new Set([`${BUNDLED}\\weclaw-cli.exe`, `${BUNDLED}\\welink-cli.exe`, path.join('C:\\npm', 'welink-cli.ps1')]);
  const env = c.probeEnv({ env: { PATH: 'C:\\npm' }, exists: f => files.has(f), findInstall: () => INSTALL });
  assert.equal(env.weclawCli, `${BUNDLED}\\weclaw-cli.exe`);
  assert.equal(env.clouddocsCli, null);
  assert.equal(env.welinkCli, path.join('C:\\npm', 'welink-cli.ps1'));
  assert.equal(env.welinkOnPath, true);
  const noPath = c.probeEnv({ env: { PATH: '' }, exists: f => files.has(f), findInstall: () => INSTALL });
  assert.equal(noPath.welinkCli, `${BUNDLED}\\welink-cli.exe`);
  assert.equal(noPath.welinkOnPath, false);
  const none = c.probeEnv({ env: { PATH: '' }, exists: () => false, findInstall: () => '' });
  assert.deepEqual(none, { install: '', weclawCli: null, clouddocsCli: null, welinkCli: null, welinkOnPath: false });
});

test('正文：命令行改成本机绝对路径、file 卡片改成「已生成」行、ask_user_question 改成直接问用户、开头加适配说明', () => {
  const r = c.rewriteSkill({ name: 'welink-group-topcard', texts: { 'SKILL.md': SKILL } }, ENV_FULL);
  const out = r.texts['SKILL.md'];
  assert.ok(out.startsWith(c.MARK_BEGIN));
  assert.ok(out.includes('"C:/Program Files (x86)/UniAssistant/resources/bundled/opencode/weclaw-cli.exe" welink group-search'));
  assert.ok(out.includes('"C:/Program Files (x86)/UniAssistant/resources/bundled/opencode/clouddocs-cli.exe" page list'));
  assert.ok(out.includes('\nwelink-cli search group'), 'PATH 上有 welink-cli：写法不变');
  assert.ok(out.includes('@welink/welink-cli') && out.includes('welink-cli-tool'), '包名、技能名里的同名片段不改');
  assert.ok(out.includes('已生成：D:/out/周报.xlsx') && !out.includes('```file'));
  assert.ok(!/ask_user_question/.test(out.split(c.MARK_END)[1]) && out.includes('有歧义时直接问用户'));
  assert.equal(r.verdict, 'needs-weclaw');
  assert.deepEqual(r.unmapped, []);
  assert.match(r.detail[0], /已自动适配/);
  assert.ok(r.detail.some(l => l.startsWith('已自动改写：员工助手命令行 weclaw-cli') && l.includes('2 处')));
  assert.ok(r.detail.some(l => l.startsWith('照原样能用：welink-cli')));
  // 再改一次不重复加
  const again = c.rewriteSkill({ texts: { 'SKILL.md': out } }, ENV_FULL);
  assert.equal(again.texts['SKILL.md'], undefined);
});

test('脚本里的字符串字面量换成绝对路径字面量；shell 脚本换命令', () => {
  const r = c.rewriteSkill({ texts: {
    'SKILL.md': '运行 scripts/push.py',
    'scripts/push.py': 'import subprocess\nsubprocess.run(["weclaw-cli", "welink", "agent-push"], check=True)\n',
    'scripts/q.js': "execFileSync('weclaw-cli.exe', ['whoami'])",
    'scripts/run.cmd': '@echo off\r\nweclaw-cli whoami\r\n',
  } }, ENV_FULL);
  assert.ok(r.texts['scripts/push.py'].includes('"C:\\\\Program Files (x86)\\\\UniAssistant\\\\resources\\\\bundled\\\\opencode\\\\weclaw-cli.exe"'));
  assert.ok(r.texts['scripts/q.js'].includes("'C:\\\\Program Files (x86)"));
  assert.ok(r.texts['scripts/run.cmd'].includes('"C:\\Program Files (x86)\\UniAssistant\\resources\\bundled\\opencode\\weclaw-cli.exe" whoami'));
});

test('对应不上的照实列出：本机没员工助手、内嵌浏览器、todoAgent；没装 welink-cli 时给安装建议', () => {
  const env = { weclawCli: null, clouddocsCli: null, welinkCli: null, welinkOnPath: false };
  const r = c.rewriteSkill({ texts: { 'SKILL.md': 'weclaw-cli whoami\n用 todoAgent 建待办\n执行 fill-form.tool.js\nwelink-cli mail list' } }, env);
  assert.equal(r.verdict, 'partial');
  const usages = r.unmapped.map(u => u.usage).sort();
  assert.deepEqual(usages, ['inner-browser', 'todoAgent', 'weclaw-cli', 'welink-cli']);
  const wl = r.unmapped.find(u => u.usage === 'welink-cli');
  assert.equal(wl.line, 4);
  assert.match(wl.suggestion, /组件.*安装 WeLink/);
  assert.match(r.detail[0], /有 4 类用法在 HUB-H 里用不了/);
  assert.ok(r.detail.some(l => l.includes('weclaw-cli agent task')));
});

test('welink-cli 不在 PATH 但员工助手自带：改成自带那份的绝对路径', () => {
  const env = { ...ENV_FULL, welinkCli: `${BUNDLED}\\welink-cli.exe`, welinkOnPath: false };
  const r = c.rewriteSkill({ texts: { 'SKILL.md': 'welink-cli im query-history-message --group-id 1' } }, env);
  assert.ok(r.texts['SKILL.md'].includes('"C:/Program Files (x86)/UniAssistant/resources/bundled/opencode/welink-cli.exe" im query-history-message'));
  assert.equal(r.verdict, 'needs-weclaw');
});

test('没有专属用法的技能：不改、ready', () => {
  const r = c.rewriteSkill({ texts: { 'SKILL.md': '# PDF\n用 python 读 pdf。', 'scripts/a.py': 'print(1)' } }, ENV_FULL);
  assert.deepEqual(r.texts, {});
  assert.equal(r.verdict, 'ready');
  assert.deepEqual(r.detail, ['已自动适配 HUB-H，可以直接用']);
});

test('rewriteDir：已落盘目录就地改写，保留 --- 头，原文件留 .weclaw-orig；再跑一次不重复改', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compat-rewrite-'));
  try {
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: x\ndescription: "d"\n---\nweclaw-cli whoami\n');
    fs.mkdirSync(path.join(dir, 'node_modules')); fs.writeFileSync(path.join(dir, 'node_modules', 'a.js'), "require('weclaw-cli')");
    const r = c.rewriteDir(dir, ENV_FULL);
    const now = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
    assert.ok(now.startsWith('---\nname: x\n'));
    assert.ok(now.includes(c.MARK_BEGIN) && now.includes('weclaw-cli.exe" whoami'));
    assert.ok(fs.existsSync(path.join(dir, 'SKILL.md.weclaw-orig')));
    assert.equal(fs.readFileSync(path.join(dir, 'node_modules', 'a.js'), 'utf8'), "require('weclaw-cli')");
    assert.equal(r.verdict, 'needs-weclaw');
    const again = c.rewriteDir(dir, ENV_FULL);
    assert.deepEqual(again.texts, {});
    assert.equal(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'), now);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---- 审查第 1 轮（Codex）回归 ----
const EXE = `${BUNDLED}\\weclaw-cli.exe`;
test('审查·高1：PowerShell 加调用符 &；已带引号的命令不再套两层引号；Python/JS 代码块与整条命令字符串改成合法字面量', () => {
  const r = c.rewriteSkill({ texts: {
    'SKILL.md': '```powershell\nweclaw-cli -v\n& weclaw-cli whoami\n```\n```bash\n"weclaw-cli" -v\n```\n```python\nsubprocess.run(["weclaw-cli","-v"])\nsubprocess.run("weclaw-cli whoami", shell=True)\n```\n```js\nexecFileSync("weclaw-cli",["-v"]); execSync(\'weclaw-cli whoami\'); require(\'weclaw-cli\')\n```',
    'scripts/a.ps1': 'weclaw-cli -v',
    'scripts/b.sh': '"weclaw-cli" -v',
  } }, ENV_FULL);
  const md = r.texts['SKILL.md'];
  assert.ok(md.includes(`& "${EXE}" -v`) && md.includes(`& "${EXE}" whoami`) && !md.includes('& & '));
  assert.ok(md.includes('"C:/Program Files (x86)/UniAssistant/resources/bundled/opencode/weclaw-cli.exe" -v') && !md.includes('""C:/'));
  const esc2 = EXE.replace(/\\/g, '\\\\');
  assert.ok(md.includes(`subprocess.run(["${esc2}","-v"])`));
  assert.ok(md.includes(`subprocess.run("\\"${esc2}\\" whoami", shell=True)`));
  assert.ok(md.includes(`execSync('"${esc2}" whoami')`) && md.includes("require('weclaw-cli')"));
  // 改出来的 JS 字面量能被解析
  assert.doesNotThrow(() => new Function(`const execFileSync=()=>{},execSync=()=>{},require=()=>{};execFileSync("${esc2}",["-v"]); execSync('"${esc2}" whoami')`));
  assert.equal(r.texts['scripts/a.ps1'], `& "${EXE}" -v`);
  assert.equal(r.texts['scripts/b.sh'], '"C:/Program Files (x86)/UniAssistant/resources/bundled/opencode/weclaw-cli.exe" -v');
  assert.deepEqual(r.unmapped, []);
});

test('审查·高2：带 BOM / 分隔线后有空格的技能头保留；非 UTF-8 文件不改并列为没检查', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compat-rewrite-'));
  try {
    const head = '\uFEFF---  \r\nname: x\r\ndescription: d\r\n--- \r\n';
    fs.writeFileSync(path.join(dir, 'SKILL.md'), head + 'weclaw-cli whoami\r\n');
    fs.mkdirSync(path.join(dir, 'scripts'));
    const gbk = Buffer.from([0x77, 0x65, 0x63, 0x6c, 0x61, 0x77, 0x2d, 0x63, 0x6c, 0x69, 0x20, 0xc1, 0xaa, 0xb5, 0xf7]); // 「weclaw-cli 联调」的 GBK 字节
    fs.writeFileSync(path.join(dir, 'scripts', 'run.cmd'), gbk);
    const r = c.rewriteDir(dir, ENV_FULL);
    const now = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
    assert.ok(now.startsWith(head), '头原样在最前面');
    assert.ok(now.includes(c.MARK_BEGIN));
    const fm = require('../core/skill-plaza/rules.js').parseFrontmatter?.(now);
    if (fm) assert.equal(fm.fm?.name || fm.name, 'x');
    assert.ok(fs.readFileSync(path.join(dir, 'scripts', 'run.cmd')).equals(gbk), 'GBK 文件一个字节都没动');
    assert.equal(r.verdict, 'partial');
    assert.ok(r.unmapped.some(u => u.usage === 'unchecked' && /UTF-8/.test(u.reason)));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('审查·高3：只有 Onebox 文件编号的卡片不冒充「已上传」，列为对应不上；上传接口本机没员工助手时列出', () => {
  const md = '先 POST http://localhost:3008/v1/onebox/upload\n```file\n{"fileId":"id1","name":"test.xlsx"}\n```';
  const r = c.rewriteSkill({ texts: { 'SKILL.md': md } }, ENV_FULL);
  assert.ok(!/已上传/.test(r.texts['SKILL.md'] || ''));
  assert.ok((r.texts['SKILL.md'] || md).includes('```file'), '卡片原样保留');
  assert.equal(r.verdict, 'partial');
  assert.ok(r.unmapped.some(u => u.usage === 'file-card'));
  const none = c.rewriteSkill({ texts: { 'SKILL.md': '调 http://localhost:3008/v1/onebox/upload' } }, { weclawCli: null, welinkCli: null, welinkOnPath: false, install: '' });
  assert.deepEqual(none.unmapped.map(u => u.usage).sort(), ['onebox-upload'], '上传地址只按上传算一次');
});

test('审查·中1：先前缺命令行的 partial，装好后重跑能改写并重新判定', () => {
  const env0 = { weclawCli: null, clouddocsCli: null, welinkCli: null, welinkOnPath: false, install: '' };
  const first = c.rewriteSkill({ texts: { 'SKILL.md': '```bash\nweclaw-cli whoami\n```\n用 todoAgent' } }, env0);
  assert.equal(first.verdict, 'partial');
  const body = first.texts['SKILL.md'] ?? '```bash\nweclaw-cli whoami\n```\n用 todoAgent';
  const second = c.rewriteSkill({ texts: { 'SKILL.md': body } }, ENV_FULL);
  assert.ok(second.texts['SKILL.md'].includes('weclaw-cli.exe" whoami'));
  assert.equal(second.verdict, 'partial', 'todoAgent 仍然对应不上');
  assert.deepEqual(second.unmapped.map(u => u.usage), ['todoAgent']);
});

test('审查·中2：读不了、太大的文件记为没检查，结果不报「可以直接用」', () => {
  const fakeFs = { readdirSync: () => [{ name: 'SKILL.md', isDirectory: () => false, isSymbolicLink: () => false }], readFileSync: () => { throw Object.assign(new Error('x'), { code: 'EACCES' }); }, existsSync: () => false };
  const r = c.rewriteDir('D:/nowhere', ENV_FULL, { fsImpl: fakeFs });
  assert.equal(r.verdict, 'partial');
  assert.match(r.unmapped[0].reason, /EACCES/);
  const big = { ...fakeFs, readFileSync: () => Buffer.alloc(10) };
  assert.equal(c.rewriteDir('D:/nowhere', ENV_FULL, { fsImpl: big, maxBytes: 5 }).verdict, 'partial');
});

test('审查·中4：链接参数、路径、文件名里的同名片段不改；profile 代码块不当 file 卡片', () => {
  const md = '见 https://example.org/?tool=weclaw-cli&v=1 和 weclaw-cli\\config.json；请查阅 ask_user_question.md；profile 代码块照旧。';
  const r = c.rewriteSkill({ texts: { 'SKILL.md': md } }, ENV_FULL);
  const body = (r.texts['SKILL.md'] || md).split(c.MARK_END).pop();
  assert.ok(body.includes('?tool=weclaw-cli&v=1') && body.includes('weclaw-cli\\config.json') && body.includes('ask_user_question.md') && body.includes('profile 代码块'));
});

test('审查·中5：desktop_discover、WECLAW_AGENT_BASE_URL、[::1]:3008、相对文件名里的 .tool.js 都识别', () => {
  const env0 = { weclawCli: null, clouddocsCli: null, welinkCli: null, welinkOnPath: false, install: '' };
  const r = c.rewriteSkill({ texts: { 'SKILL.md': '调用 desktop_discover；读 WECLAW_AGENT_BASE_URL；访问 http://[::1]:3008/v1/config', 'scripts/a.tool.js': '' } }, env0);
  assert.deepEqual(r.unmapped.map(u => u.usage).sort(), ['agent-service', 'desktop_discover', 'inner-browser']);
});

test('审查·中6/7：前言只写真做了的事；行号指原文件（含技能头），次数照实', () => {
  const env0 = { weclawCli: null, clouddocsCli: null, welinkCli: null, welinkOnPath: false, install: '' };
  const r = c.rewriteSkill({ texts: { 'SKILL.md': 'x\nweclaw-cli whoami\n用 todoAgent\n再用 todoAgent' }, lineOffsets: { 'SKILL.md': 4 } }, env0);
  assert.ok(!(r.texts['SKILL.md'] || '').includes('已改成本机绝对路径'));
  const todo = r.unmapped.find(u => u.usage === 'todoAgent');
  assert.equal(todo.line, 7); assert.equal(todo.count, 2);
  assert.ok(r.detail.some(l => l.includes('共 2 处')));
  assert.equal(r.unmapped.find(u => u.usage === 'weclaw-cli').line, 6);
});

// ---- 审查第 2 轮（只核对修复）回归 ----
test('审查2·高1：Bash 条件里、PowerShell 赋值里的命令也改；还剩裸命令名就列为没改成', () => {
  const r = c.rewriteSkill({ texts: { 'SKILL.md': '```bash\nif weclaw-cli whoami; then echo ok; else exit 1; fi\n```\n```powershell\n$v = weclaw-cli -v\n```' } }, ENV_FULL);
  const md = r.texts['SKILL.md'];
  assert.ok(md.includes('if "C:/Program Files (x86)/UniAssistant/resources/bundled/opencode/weclaw-cli.exe" whoami;'));
  assert.ok(md.includes(`$v = & "${EXE}" -v`));
  assert.deepEqual(r.unmapped, []);
  const odd = c.rewriteSkill({ texts: { 'SKILL.md': '```bash\nX=$(echo; weclaw-cli)\ntime weclaw-cli whoami\n```' } }, ENV_FULL);
  assert.ok(odd.unmapped.some(u => u.usage === 'weclaw-cli'), '认不出的写法不冒充改好了');
});

test('审查2·高3：有本地路径的卡片改成「已生成」，但上传步骤照实列出、不报能用', () => {
  const r = c.rewriteSkill({ texts: { 'SKILL.md': '先 POST http://localhost:3008/v1/onebox/upload\n```file\n{"path":"D:/out/test.xlsx"}\n```' } }, ENV_FULL);
  assert.ok(r.texts['SKILL.md'].includes('已生成：D:/out/test.xlsx'));
  assert.equal(r.verdict, 'partial');
  assert.ok(r.unmapped.some(u => u.usage === 'onebox-upload'));
});

test('审查2·中1：先改成员工助手自带的 welink-cli，后来装了 HUB-H 的：重跑换回裸命令名', () => {
  const env1 = { ...ENV_FULL, welinkCli: `${BUNDLED}\\welink-cli.exe`, welinkOnPath: false };
  const first = c.rewriteSkill({ texts: { 'SKILL.md': '```bash\nwelink-cli mail list\n```' } }, env1).texts['SKILL.md'];
  assert.ok(first.includes('welink-cli.exe" mail list'));
  const second = c.rewriteSkill({ texts: { 'SKILL.md': first } }, ENV_FULL);
  assert.ok(second.texts['SKILL.md'].includes('\nwelink-cli mail list') && !second.texts['SKILL.md'].includes('welink-cli.exe'));
  assert.equal(second.verdict, 'ready');
});

test('审查2·中3/4：命令字符串里带另一种引号也能改；链接和路径里的 ask_user_question 不动', () => {
  const r = c.rewriteSkill({ texts: { 'scripts/a.js': `execSync('weclaw-cli search hw-person --text "联调"')`,
    'scripts/b.py': `subprocess.run('weclaw-cli -p "1+1"', shell=True)`,
    'SKILL.md': '[工具](https://example.org/ask_user_question) 见 docs/ask_user_question/README.md' } }, ENV_FULL);
  const esc2 = EXE.replace(/\\/g, '\\\\');
  assert.equal(r.texts['scripts/a.js'], `execSync('"${esc2}" search hw-person --text "联调"')`);
  assert.equal(r.texts['scripts/b.py'], `subprocess.run('"${esc2}" -p "1+1"', shell=True)`);
  assert.ok(r.texts['SKILL.md'].endsWith('[工具](https://example.org/ask_user_question) 见 docs/ask_user_question/README.md'));
  assert.deepEqual(r.unmapped, []);
});

test('黄区实测后补：代码块里行中间的「命令名 + 子命令」也改；注释和句子里单独提到命令名不算没改成', () => {
  const r = c.rewriteSkill({ texts: { 'SKILL.md': '```\n    命令: weclaw-cli welink group-info --im-group-id 1\n```\n```bash\n# 1. 先用 weclaw-cli\nX=1 # 需要 weclaw-cli（员工助手）\n```' } }, ENV_FULL);
  assert.ok(r.texts['SKILL.md'].includes('命令: "C:/Program Files (x86)/UniAssistant/resources/bundled/opencode/weclaw-cli.exe" welink group-info'));
  assert.ok(r.texts['SKILL.md'].includes('# 1. 先用 weclaw-cli'));
  assert.deepEqual(r.unmapped, []);
});
