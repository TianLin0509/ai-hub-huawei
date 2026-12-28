'use strict';
// 2026-12-22 技能市场合树：首次打开的时序（重档第 2 轮 P0/P1、员工助手目录要等本机扫描）与员工助手技能自动适配接入安装路径。
// 页面用内存 DOM 真的跑 open()，不只匹配源码文本：上一版首次打开必报错，文本匹配的单测没拦住。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createSkillPlazaPage } = require('../renderer/skill-plaza-page');
const { SkillPlazaService } = require('../core/skill-plaza/service');
const { AgcInstaller } = require('../core/skill-plaza/agentcenter-cloud');
const source = require('../core/skill-plaza/weclaw-source');
const compat = require('../core/skill-plaza/compat-rewrite');

const tick = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };
const defer = () => { const d = {}; d.promise = new Promise((resolve, reject) => Object.assign(d, { resolve, reject })); return d; };

function fakeElement() {
  const kids = new Map(), on = {};
  return { on, hidden: false, innerHTML: '', textContent: '', value: '', title: '', className: '', style: {}, dataset: {}, clientWidth: 1200, clientHeight: 600,
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, setAttribute() {}, append() {}, focus() {}, closest: () => null,
    addEventListener(n, f) { (on[n] ||= []).push(f); }, insertAdjacentHTML(_w, h) { this.innerHTML = h + this.innerHTML; },
    querySelectorAll: () => [], querySelector(s) { if (!kids.has(s)) kids.set(s, fakeElement()); return kids.get(s); } };
}
function harness(t, { legacy = false, handlers = {} } = {}) {
  const calls = [], listeners = {};
  let root = null;
  const timers = new Set();
  const window = { localStorage: { getItem: () => (legacy ? 'legacy' : 'new'), setItem() {} }, crypto: globalThis.crypto,
    getComputedStyle: () => ({ display: 'none' }), setShellNavActive() {}, addEventListener() {},
    setTimeout: (...a) => { const x = setTimeout(...a); timers.add(x); return x; }, clearTimeout,
    setInterval: (...a) => { const x = setInterval(...a); timers.add(x); return x; }, clearInterval };
  const document = { readyState: 'complete', getElementById: () => null, querySelector: () => null, addEventListener() {},
    body: Object.assign(fakeElement(), { append(el) { root = el; } }), documentElement: fakeElement(), createElement: fakeElement };
  const ipcRenderer = {
    on: (n, f) => (listeners[n] ||= new Set()).add(f), removeListener: (n, f) => listeners[n]?.delete(f),
    invoke: async (channel, payload) => { calls.push([channel, payload]); return handlers[channel] ? handlers[channel](payload) : { ok: true, data: {} }; } };
  const saved = {};
  for (const [k, v] of Object.entries({ ResizeObserver: class { observe() {} disconnect() {} }, MutationObserver: class { observe() {} disconnect() {} } })) { saved[k] = globalThis[k]; globalThis[k] = v; window[k] = v; }
  t.after(() => { for (const x of timers) { clearTimeout(x); clearInterval(x); } for (const k of Object.keys(saved)) if (saved[k] === undefined) delete globalThis[k]; else globalThis[k] = saved[k]; });
  const page = createSkillPlazaPage({ document, window, ipcRenderer, companyMarket: true });
  const el = s => root.querySelector(s);
  const click = (spz, extra = {}, inDrawer = false) => { const b = { disabled: false, dataset: { spz, ...extra }, closest: s => (inDrawer && s === '.spz-drawer' ? {} : null), textContent: '' };
    const event = { target: { closest: s => (s === '[data-spz]' ? b : null) }, stopPropagation() {} }; for (const f of root.on.click) f(event); };
  const type = v => { for (const f of el('.spz-search').on.input) f({ target: { value: v } }); };
  return { page, calls, el, click, type, emit: (n, ...a) => { for (const f of [...(listeners[n] || [])]) f({}, ...a); },
    sources: () => calls.filter(([c, p]) => c === 'skill-plaza:catalog' && !p.stop).map(([, p]) => p.source), count: c => calls.filter(([x]) => x === c).length };
}
const TARGETS = [{ id: 'claude', label: 'Claude', present: true }];
const listOf = items => ({ ok: true, data: { items, targets: TARGETS, sources: { cloud: { enabled: true }, weclaw: { present: true } } } });
const cloudItem = (name, extra = {}) => ({ id: 'cloud:skill:' + name, source: 'cloud', kind: 'skill', cloudKind: 'skill', cloudId: name, name, displayName: name, description: name, use: 'ok', deps: [], installedIn: [], ...extra });

for (const legacy of [false, true]) test(`首次打开不报错：扫描没回时先出市场缓存，员工助手目录等扫描完才读（${legacy ? '旧' : '新'}版布局）`, async t => {
  const scan = defer();
  const h = harness(t, { legacy, handlers: { 'skill-plaza:list': () => scan.promise, 'community-plaza:catalog': () => ({ ok: true, items: [] }),
    'skill-plaza:catalog': p => (p.source === 'official' ? { ok: true, items: [cloudItem('demo-market-skill', { newcomer: true, scene: 'newcomer' })] } : { ok: true, items: [] }) } });
  h.page.open(); await tick();
  assert.deepEqual(h.sources(), ['official', 'inner'], '官方、内源立即读；员工助手还没有安装位置，先不读');
  h.click('cat', { cat: 'all' });
  assert.match(h.el('.spz-grid').innerHTML, /demo-market-skill/, '本机扫描没回也先看到市场卡');
  scan.resolve(listOf([])); await tick();
  assert.deepEqual(h.sources(), ['official', 'inner', 'weclaw'], '扫描完只补读员工助手一路，不重发另两路');
});

test('扫描没回时关掉页面：不再读员工助手目录', async t => {
  const scan = defer();
  const h = harness(t, { handlers: { 'skill-plaza:list': () => scan.promise, 'skill-plaza:catalog': () => ({ ok: true, items: [] }) } });
  h.page.open(); await tick(); h.page.close();
  scan.resolve(listOf([])); await tick();
  assert.ok(!h.sources().includes('weclaw'));
});

test('本机扫描没完成时点安装：先不发请求、说明在等什么，扫完自动接着装（不用再点）', async t => {
  const scan = defer();
  const h = harness(t, { handlers: { 'skill-plaza:list': () => scan.promise, 'skill-plaza:cloud-install': () => ({ ok: true, data: { installed: [{ target: 'claude' }], skipped: [] } }),
    'skill-plaza:catalog': p => ({ ok: true, items: p.source === 'official' ? [cloudItem('demo-market-skill')] : [] }) } });
  h.page.open(); await tick();
  h.click('import', { id: 'cloud:skill:demo-market-skill' }); h.click('pack'); await tick();
  assert.equal(h.count('skill-plaza:cloud-install'), 0);
  assert.match(h.el('.spz-note').innerHTML, /正在核对本机已装的技能/);
  scan.resolve(listOf([])); await tick(20);
  assert.equal(h.count('skill-plaza:cloud-install'), 1, '扫完自动装，只装一次');
});

test('浏览过官方目录再切到「新人必装」：一键装齐按钮还在', async t => {
  const pack = { id: 'weclaw:demo', source: 'weclaw', kind: 'skill', name: 'meeting-minutes-demo', displayName: '纪要', description: 'x', use: 'ok', newcomer: true, scene: 'newcomer', deps: [], installedIn: [] };
  const scenes = require('../core/skill-plaza/scenes');
  const curated = scenes.CURATED.find(c => c.scene === 'newcomer' || c.newcomer) || scenes.CURATED[0];
  pack.name = curated.name;
  const h = harness(t, { handlers: { 'skill-plaza:list': () => listOf([pack]), 'skill-plaza:catalog': () => ({ ok: true, items: [] }),
    'skill-plaza:cloud-search': () => ({ ok: true, data: { items: [cloudItem('browse-hit')], pages: 1 } }) } });
  h.page.open(); await tick();
  h.click('cloud-search'); await tick();
  h.click('cat', { cat: 'newcomer' }); await tick();
  assert.match(h.el('.spz-bar').innerHTML, /一键装齐新人必装/);
});

test('登录 w3 期间关页或改了没提交的搜索词：登录成功后不代用户搜索；词没变才接着搜', async t => {
  const run = async (between) => {
    const h = harness(t, { handlers: { 'skill-plaza:list': () => listOf([]), 'skill-plaza:catalog': () => ({ ok: true, items: [] }),
      'w3-login:login': () => ({ ok: true, state: 'logging-in' }), 'skill-plaza:cloud-search': () => ({ ok: true, data: { items: [], pages: 1 } }) } });
    h.page.open(); await tick(); h.type('ppt'); h.click('w3-login'); await tick();
    between(h); h.emit('w3-login:state', { state: 'ok' }); await tick();
    return h.count('skill-plaza:cloud-search');
  };
  assert.equal(await run(h => { h.type('docx'); h.page.close(); }), 0, '关页');
  assert.equal(await run(h => h.type('docx')), 0, '改了词没提交');
  assert.equal(await run(h => { h.page.close(); h.page.open(); }), 0, '关过再开');
  assert.equal(await run(() => {}), 1, '词没变');
});

// ---- 自动适配接入安装路径
const NONE = { install: '', weclawCli: null, clouddocsCli: null, welinkCli: null, welinkOnPath: false };
const FULL = { install: 'C:\\Apps\\UniAssistant\\UniAssistant.exe', weclawCli: 'C:\\Apps\\UniAssistant\\weclaw-cli.exe', clouddocsCli: null, welinkCli: 'x', welinkOnPath: true };
function box(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-merge-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const d of ['.claude', '.agents', '.cac']) fs.mkdirSync(path.join(home, d));
  const root = source.weclawRoots(home)[0];
  const skill = (name, files) => { for (const [rel, text] of Object.entries(files)) { const f = path.join(root, name, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); } };
  const service = env => new SkillPlazaService({ dataDir: path.join(home, 'data'), homeDir: home, findInstall: () => 'C:/fake/a.exe', locateInstall: async () => ({ file: '' }), log: () => {}, compatEnv: env });
  return { home, skill, service };
}
const head = name => `---\nname: ${name}\ndescription: d\n---\n`;

test('员工助手技能：全能对应上的直接当「直接用」，导入落盘的正文和脚本都已改写，来源记录带规则版本', async t => {
  const b = box(t);
  b.skill('who', { 'SKILL.md': head('who') + '运行：\n```bash\nweclaw-cli whoami\n```\n', 'scripts/a.sh': 'weclaw-cli todo list\n' });
  const svc = b.service(FULL);
  const item = (await svc.list()).items.find(i => i.id === 'weclaw:who');
  assert.equal(item.use, 'ok'); assert.equal(item.compat.verdict, 'needs-weclaw'); assert.match(item.compat.detail[0], /已自动适配 HUB-H/);
  const r = await svc.import({ id: 'weclaw:who', targets: ['claude'] }); // 不带转换许可也能装
  assert.equal(r.installed.length, 1);
  const dir = path.join(b.home, '.claude', 'skills', 'weclaw-who');
  assert.match(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'), /^---\nname: weclaw-who[\s\S]*"C:\/Apps\/UniAssistant\/weclaw-cli\.exe" whoami/);
  assert.match(fs.readFileSync(path.join(dir, 'scripts', 'a.sh'), 'utf8'), /^"C:\/Apps\/UniAssistant\/weclaw-cli\.exe" todo list/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, '_origin.json'), 'utf8')).compat.rulesVersion, compat.RULES_VERSION);
});

test('对应不上的、只在 json 里出现的、短写认不出的：都不冒充「直接用」，迁移说明逐条列出', async t => {
  const b = box(t);
  b.skill('cli', { 'SKILL.md': head('cli') + 'weclaw-cli whoami\n' });
  b.skill('json', { 'SKILL.md': head('json') + '看配置\n', 'conf.json': '{"u":"http://localhost:3008/x"}' });
  b.skill('short', { 'SKILL.md': head('short') + '先 weclaw whoami 看身份\n' });
  const none = (await b.service(NONE).list()).items, full = (await b.service(FULL).list()).items;
  assert.equal(none.find(i => i.id === 'weclaw:cli').use, 'fix', '本机没有员工助手命令行');
  for (const id of ['weclaw:json', 'weclaw:short']) { const it = full.find(i => i.id === id); assert.equal(it.use, 'fix', id); assert.equal(it.compat.verdict, 'partial', id); }
  await b.service(FULL).import({ id: 'weclaw:json', targets: ['claude'], acknowledgeRewrite: true });
  assert.match(fs.readFileSync(path.join(b.home, '.claude', 'skills', 'weclaw-json', 'MIGRATION.md'), 'utf8'), /conf\.json/);
});

test('官方安装：Claude 与共享目录各适配一次；同版重装不误报「不同版本」，新版重装仍照实拦下', async t => {
  const b = box(t), id = 'demo-official';
  const dirs = { claude: path.join(b.home, '.claude', 'skills'), agents: path.join(b.home, '.agents', 'skills') };
  const targets = Object.entries(dirs).map(([k, dir]) => ({ id: k, label: k, dir, present: true }));
  let body = 'weclaw-cli whoami\n';
  const agc = new AgcInstaller({ homeDir: b.home, findAgc: () => 'agentcenter', nodeDir: () => '', compatEnv: () => FULL,
    run: async () => { fs.mkdirSync(path.join(dirs.claude, id), { recursive: true }); fs.writeFileSync(path.join(dirs.claude, id, 'SKILL.md'), head(id) + body); return { code: 0, out: '', err: '' }; } });
  const install = () => agc.install({ kind: 'skill', id, targets });
  const first = await install();
  assert.deepEqual(first.installed.map(x => x.target), ['claude', 'agents']);
  assert.equal(first.compat.verdict, 'needs-weclaw');
  for (const d of Object.values(dirs)) {
    assert.match(fs.readFileSync(path.join(d, id, 'SKILL.md'), 'utf8'), /UniAssistant\/weclaw-cli\.exe" whoami/);
    assert.equal(fs.readFileSync(path.join(d, id, 'SKILL.md.weclaw-orig'), 'utf8'), head(id) + body);
  }
  assert.deepEqual((await install()).skipped, [], '同一版重装');
  body = 'weclaw-cli whoami\n第二版\n';
  const next = await install();
  assert.match(next.skipped[0].reason, /不同版本/);
  assert.equal(fs.readFileSync(path.join(dirs.claude, id, 'SKILL.md.weclaw-orig'), 'utf8'), head(id) + body, '备份跟着换成新版原件');
});

test('社区安装：落盘后适配一次；没用到员工助手专属用法的一字不动、不留备份、不带提示', t => {
  const b = box(t), { installSkill } = require('../core/community-plaza/installer');
  const item = (slug, content) => ({ id: 'skill:' + slug, kind: 'skill', slug, title: slug, summary: 's', category: 'dev', safety: 'doc-only', files: [{ rel: 'SKILL.md', content }] });
  const opt = { dataDir: path.join(b.home, 'data'), homeDir: b.home, targets: ['claude'], compatEnv: NONE };
  const plain = installSkill(item('plain-demo', head('plain-demo') + '正文\n'), opt);
  assert.equal(plain.compat, undefined);
  assert.equal(fs.readFileSync(path.join(plain.installed[0].dir, 'SKILL.md'), 'utf8'), head('plain-demo') + '正文\n');
  assert.ok(!fs.existsSync(path.join(plain.installed[0].dir, 'SKILL.md.weclaw-orig')));
  const used = installSkill(item('cli-demo', head('cli-demo') + 'weclaw-cli whoami\n'), opt);
  assert.equal(used.compat.verdict, 'partial');
});

// ---- 第 3 轮核对（Codex）
test('登录 w3 期间用户自己搜了别的：登录完成后那份结果还在，不重搜旧词', async t => {
  const h = harness(t, { handlers: { 'skill-plaza:list': () => listOf([]), 'skill-plaza:catalog': () => ({ ok: true, items: [] }), 'w3-login:login': () => ({ ok: true, state: 'logging-in' }),
    'skill-plaza:cloud-search': p => ({ ok: true, data: { items: [cloudItem(p.query + '-hit')], pages: 1 } }) } });
  h.page.open(); await tick(); h.type('ppt'); h.click('w3-login'); await tick();
  h.type('docx'); h.click('cloud-search'); await tick();
  assert.match(h.el('.spz-grid').innerHTML, /docx-hit/);
  h.emit('w3-login:state', { state: 'ok' }); await tick();
  assert.match(h.el('.spz-grid').innerHTML, /docx-hit/);
  assert.equal(h.count('skill-plaza:cloud-search'), 1);
});

test('重新扫描没回时也不给装，扫完提示自动消失；本机清单没读到时拦批量装、不拦点名单装', async t => {
  let scan = null, error = '';
  const curated = require('../core/skill-plaza/scenes').CURATED.find(c => c.scene === 'newcomer');
  const pack = { id: 'weclaw:demo', source: 'weclaw', kind: 'skill', name: curated.name, displayName: curated.name, description: 'x', use: 'ok', newcomer: true, scene: 'newcomer', deps: [], installedIn: [] };
  const list = () => { const r = listOf([pack]); if (error) r.data.sources.local = { count: 0, error }; return r; };
  const h = harness(t, { handlers: { 'skill-plaza:list': () => (scan ? scan.promise : list()), 'skill-plaza:catalog': p => ({ ok: true, items: p.source === 'official' ? [cloudItem('demo-market-skill')] : [] }),
    'skill-plaza:cloud-install': () => ({ ok: true, data: { installed: [{ target: 'claude' }], skipped: [] } }), 'skill-plaza:import': () => ({ ok: true, data: { installed: [{ target: 'claude' }], skipped: [] } }) } });
  h.page.open(); await tick();
  scan = defer(); h.click('rescan'); await tick();
  h.click('pack'); await tick();
  assert.equal(h.count('skill-plaza:cloud-install') + h.count('skill-plaza:import'), 0);
  assert.match(h.el('.spz-note').innerHTML, /正在核对本机已装/);
  error = '读取超时'; scan.resolve(list()); scan = null; await tick(20);
  assert.equal(h.count('skill-plaza:import'), 0, '扫完发现本机清单没读到：批量装不接着装');
  assert.match(h.el('.spz-note').innerHTML, /没读到本机技能清单/);
  h.click('import', { id: 'cloud:skill:demo-market-skill' }); await tick();
  assert.equal(h.count('skill-plaza:cloud-install'), 1, '点名单装照旧放行');
});

test('员工助手装在自选目录、技能目录已在：读插件目录前补查安装位置，查到后通知页面重扫一次', async t => {
  const b = box(t), exe = path.join(b.home, 'apps', 'UniAssistant.exe');
  b.skill('who', { 'SKILL.md': head('who') + '正文\n' });
  const conf = path.join(b.home, 'apps', 'resources', 'opencode-config', 'official_configs');
  fs.mkdirSync(conf, { recursive: true }); fs.writeFileSync(path.join(conf, 'opencode.json'), '{"mcp":{"bundled-mcp":{"enabled":true}}}');
  const changed = []; let looked = 0;
  const svc = new SkillPlazaService({ dataDir: path.join(b.home, 'data'), homeDir: b.home, findInstall: () => '', locateInstall: async () => { looked++; return { file: exe }; }, log: () => {}, compatEnv: NONE, onChanged: x => changed.push(x.op) });
  await svc.list();
  assert.equal(looked, 0, '扫描本身不等查安装位置');
  const { weclawCatalog } = require('../core/skill-plaza/weclaw-catalog');
  assert.ok((await weclawCatalog(svc)).items.some(i => i.name === 'bundled-mcp'));
  await weclawCatalog(svc);
  assert.equal(looked, 1); assert.deepEqual(changed, ['locate']);
});

test('同一技能里改成了一处、另一处认不出：仍列为没检查，不当「直接用」', async t => {
  const b = box(t);
  b.skill('mix1', { 'SKILL.md': head('mix1') + '先 weclaw whoami，再调用 ask_user_question 工具确认\n' });
  b.skill('mix2', { 'SKILL.md': head('mix2') + '先 weclaw whoami\n```bash\nwelink-cli auth login\n```\n' });
  b.skill('mix3', { 'SKILL.md': head('mix3') + '调用 ask_user_question 工具确认\n', 'a.py': 'call("x", ask_user_question)\n' });
  b.skill('good', { 'SKILL.md': head('good') + '调用 ask_user_question 工具确认\n' });
  const items = (await b.service(FULL).list()).items;
  for (const n of ['mix1', 'mix2', 'mix3']) { const it = items.find(i => i.id === 'weclaw:' + n); assert.equal(it.use, 'fix', n); assert.equal(it.compat.verdict, 'partial', n); }
  assert.equal(items.find(i => i.id === 'weclaw:good').use, 'ok');
});

test('旧版导入、没适配过的已装技能：详情照实说要重新导入，不显示「已自动适配」；重新导入后按实际记录显示', async t => {
  const b = box(t);
  b.skill('who', { 'SKILL.md': head('who') + 'weclaw-cli whoami\n' });
  const svc = b.service(FULL), get = async () => (await svc.list({ refresh: true })).items.find(i => i.id === 'weclaw:who');
  await svc.import({ id: 'weclaw:who', targets: ['claude'] });
  assert.match((await get()).compat.detail[0], /已自动适配/);
  const file = path.join(b.home, '.claude', 'skills', 'weclaw-who', '_origin.json'), o = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete o.compat; fs.writeFileSync(file, JSON.stringify(o));
  const old = await get();
  assert.equal(old.use, 'installed'); assert.match(old.compat.detail[0], /旧版导入的，还没适配/);
});

test('官方技能只更新了附件：共享目录照实报「不同版本」，旧附件一字不动', async t => {
  const b = box(t), id = 'demo-att', claude = path.join(b.home, '.claude', 'skills'), agents = path.join(b.home, '.agents', 'skills');
  let script = 'weclaw-cli whoami\n';
  const agc = new AgcInstaller({ homeDir: b.home, findAgc: () => 'agentcenter', nodeDir: () => '', compatEnv: () => NONE, run: async () => {
    fs.mkdirSync(path.join(claude, id), { recursive: true }); fs.writeFileSync(path.join(claude, id, 'SKILL.md'), head(id) + '正文\n'); fs.writeFileSync(path.join(claude, id, 'a.sh'), script); return { code: 0, out: '', err: '' }; } });
  const install = () => agc.install({ kind: 'skill', id, targets: [{ id: 'claude', label: 'c', dir: claude, present: true }, { id: 'agents', label: 'a', dir: agents, present: true }] });
  assert.equal((await install()).installed.length, 2);
  assert.deepEqual((await install()).skipped, [], '同一版');
  script = 'weclaw-cli todo list\n'; agc.compatEnv = () => FULL;
  assert.match((await install()).skipped[0].reason, /不同版本/);
  assert.equal(fs.readFileSync(path.join(agents, id, 'a.sh'), 'utf8'), 'weclaw-cli whoami\n');
});

// ---- 第 4 轮核对（Codex）
test('装完后整次重扫失败：再点「一键装齐」不重复装刚装好的', async t => {
  let fail = false;
  const curated = require('../core/skill-plaza/scenes').CURATED.find(c => c.scene === 'newcomer');
  const it = cloudItem(curated.name, { newcomer: true, scene: 'newcomer' });
  const h = harness(t, { handlers: { 'skill-plaza:list': () => (fail ? { ok: false, error: '读取失败' } : listOf([])), 'skill-plaza:catalog': p => ({ ok: true, items: p.source === 'official' ? [it] : [] }),
    'skill-plaza:cloud-install': () => { fail = true; return { ok: true, data: { installed: [{ target: 'claude' }], skipped: [] } }; } } });
  h.page.open(); await tick();
  h.click('import', { id: it.id }); await tick();
  assert.equal(h.count('skill-plaza:cloud-install'), 1);
  h.click('pack'); await tick();
  assert.equal(h.count('skill-plaza:cloud-install'), 1);
});

test('句子里的完整命令也改成本机路径；标题里的提及不动；改不了的不冒充能用', async t => {
  const b = box(t);
  b.skill('prose', { 'SKILL.md': head('prose') + '# weclaw-cli whoami 用法\n请先执行 weclaw-cli whoami 检查身份，再调用 ask_user_question 工具确认。\n' });
  b.skill('odd', { 'SKILL.md': head('odd') + '```yaml\nrun: weclaw-cli whoami\n```\n' });
  const svc = b.service(FULL), items = (await svc.list()).items;
  assert.equal(items.find(i => i.id === 'weclaw:prose').use, 'ok');
  assert.equal(items.find(i => i.id === 'weclaw:odd').compat.verdict, 'partial');
  await svc.import({ id: 'weclaw:prose', targets: ['claude'] });
  const md = fs.readFileSync(path.join(b.home, '.claude', 'skills', 'weclaw-prose', 'SKILL.md'), 'utf8');
  assert.match(md, /# weclaw-cli whoami 用法\n请先执行 "C:\/Apps\/UniAssistant\/weclaw-cli\.exe" whoami 检查身份/);
});

test('已装技能的来源记录读不到：说没法确认，不拿预期效果冒充', async t => {
  const b = box(t);
  b.skill('who', { 'SKILL.md': head('who') + 'weclaw-cli whoami\n' });
  const svc = b.service(FULL);
  await svc.import({ id: 'weclaw:who', targets: ['claude'] });
  fs.writeFileSync(path.join(b.home, '.claude', 'skills', 'weclaw-who', '_origin.json'), '{坏');
  const it = (await svc.list({ refresh: true })).items.find(i => i.id === 'weclaw:who');
  assert.equal(it.use, 'installed'); assert.match(it.compat.detail[0], /没法确认/);
});

test('官方新版删了附件：共享目录里多出的旧附件照实报「不同版本」；只多出备份和缓存目录仍算同版', async t => {
  const b = box(t), a = path.join(b.home, 'a'), c = path.join(b.home, 'c');
  const w = (d, f, s) => { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), s); };
  for (const d of [a, c]) w(d, 'SKILL.md', 'x');
  w(c, 'SKILL.md.weclaw-orig', 'x'); w(c, '__pycache__/x.pyc', 'x');
  assert.equal(compat.sameOriginal(a, c), true);
  w(c, 'a.sh', 'old');
  assert.equal(compat.sameOriginal(a, c), false);
});

// ---- 第 6 轮快核（Codex）
test('扫描没完时点安装，扫完发现本机已有同名（主卡编号变了）：不重复装', async t => {
  const scan = defer();
  const h = harness(t, { handlers: { 'skill-plaza:list': () => scan.promise, 'skill-plaza:catalog': p => ({ ok: true, items: p.source === 'official' ? [cloudItem('demo-market-skill')] : [] }),
    'skill-plaza:cloud-install': () => ({ ok: true, data: { installed: [{ target: 'claude' }], skipped: [] } }) } });
  h.page.open(); await tick();
  h.click('import', { id: 'cloud:skill:demo-market-skill' }); await tick();
  scan.resolve(listOf([{ id: 'local:demo-market-skill', source: 'local', kind: 'skill', name: 'demo-market-skill', displayName: 'demo-market-skill', description: 'x', use: 'installed', deps: [], installedIn: ['claude'] }])); await tick(20);
  assert.equal(h.count('skill-plaza:cloud-install'), 0);
  assert.match(h.el('.spz-note').innerHTML, /已经装好了/);
});

test('等扫描期间关了详情：仍只装点击时勾的那几家', async t => {
  let scan = null;
  const two = [{ id: 'claude', label: 'Claude', present: true }, { id: 'codeagent', label: 'CodeAgent', present: true }];
  const w = { id: 'weclaw:demo', source: 'weclaw', kind: 'skill', name: 'demo-only-claude', displayName: 'demo-only-claude', description: 'x', use: 'ok', deps: [], installedIn: [] };
  const list = () => { const r = listOf([w]); r.data.targets = two; return r; };
  const sent = [];
  const h = harness(t, { handlers: { 'skill-plaza:list': () => (scan ? scan.promise : list()), 'skill-plaza:catalog': () => ({ ok: true, items: [] }),
    'skill-plaza:import': p => { sent.push(p.targets); return { ok: true, data: { installed: [{ target: 'claude' }], skipped: [] } }; } } });
  h.page.open(); await tick(); h.type('demo-only'); await tick();
  h.click('detail', { id: w.id }); await tick();
  h.click('target', { target: 'codeagent' }); // 抽屉里取消 CodeAgent
  scan = defer(); h.click('rescan'); await tick();
  h.click('import', { id: w.id }, true); await tick();
  h.click('close-detail'); await tick();
  scan.resolve(list()); scan = null; await tick(20);
  assert.deepEqual(sent, [['claude']]);
});

// ---- 394：源技能目录以短文件名路径传入时不再误拒（绿区真机定因：用户名 9 个字符，TEMP 是 8.3 短名）
test('源技能目录是短文件名写法：按扫描时的真实位置比，不误拒；位置真变了照样拒装', () => {
  const { checkSource } = require('../core/skill-plaza/installer');
  const home = 'C:\\' + 'Users\\', short = home + 'ABCDEF~1\\skills\\demo', long = home + 'abcdefghi\\skills\\demo';
  let real = long;
  const io = { lstatSync: p => ({ isSymbolicLink: () => false, isDirectory: () => !/SKILL\.md$/.test(p), isFile: () => /SKILL\.md$/.test(p), size: 3 }),
    realpathSync: Object.assign(p => p.replace(short, real), { native: p => p.replace(short, real) }) };
  const x = { skillRoot: short, skillRootReal: long };
  assert.equal(checkSource(io, x, { rel: 'SKILL.md', size: 3 }), path.join(short, 'SKILL.md'));
  real = 'D:\\elsewhere\\demo';
  assert.throws(() => checkSource(io, x, { rel: 'SKILL.md', size: 3 }), /真实位置变了/);
  // 扫描前路径上就藏着联接（扫描时已解析到别处）：真实位置与字面差在非短名段上，照样拒装
  real = 'D:\\junction-target\\demo';
  assert.throws(() => checkSource(io, { skillRoot: short, skillRootReal: real }, { rel: 'SKILL.md', size: 3 }), /真实位置变了/);
});

test('安装中卡片上的「取消」点得动；点了以后卡片马上写「取消中」、按钮变灰，并真的发出取消（399 验收）', async t => {
  const h = harness(t, { handlers: { 'skill-plaza:list': () => listOf([]), 'skill-plaza:cloud-install': () => new Promise(() => {}),
    'skill-plaza:catalog': p => ({ ok: true, items: p.source === 'official' ? [cloudItem('demo-market-skill')] : [] }) } });
  h.page.open(); await tick(20);
  h.click('import', { id: 'cloud:skill:demo-market-skill' }); await tick(20);
  const cancel = () => /<button[^>]*data-spz="cancel"[^>]*>/.exec(h.el('.spz-grid').innerHTML)?.[0] || '';
  assert.ok(cancel(), '安装中的卡片上有取消按钮');
  assert.doesNotMatch(cancel(), /disabled/, '还没点过取消，按钮不能是灰的');
  h.click('cancel', { id: 'cloud:skill:demo-market-skill' }); await tick();
  assert.equal(h.count('skill-plaza:cancel'), 1);
  assert.match(h.el('.spz-grid').innerHTML, /取消中，正在等待本步结束/);
  assert.match(cancel(), /disabled/, '已经在取消了，不能重复点');
});

test('全部工具装过一处，点另一处应显示安装入口，抽屉也不冒充已装', async t => {
  const name = 'agentcenter-skill-finder', card = cloudItem(name);
  const h = harness(t, { handlers: {
    'skill-plaza:list': () => {
      const record = listOf([]);
      record.data.targets = [...TARGETS, { id: 'codeagent', label: 'CodeAgent', present: true }];
      return record;
    },
    'skill-plaza:catalog': p => ({ ok: true, items: p.source === 'official' ? [card] : [] }),
    'skill-plaza:cloud-install': () => ({ ok: true, data: { installed: [{ target: 'codeagent' }], skipped: [] } }),
  } });
  h.page.open(); await tick();
  h.type(name); h.click('import', { id: card.id }); await tick(25);
  assert.equal(h.count('skill-plaza:cloud-install'), 1);
  assert.match(h.el('.spz-grid').innerHTML, /在会话里试用/);
  h.type('给 Claude Code 安装 ' + name); await tick();
  assert.doesNotMatch(h.el('.spz-grid').innerHTML, /在会话里试用/);
  assert.match(h.el('.spz-grid').innerHTML, /data-spz="import"/);
  h.click('detail', { id: card.id }); await tick();
  assert.doesNotMatch(h.el('.spz-drawer').innerHTML, /在会话里试用/);
  assert.match(h.el('.spz-drawer').innerHTML, /data-spz="import"/);
  h.type('给 DSH 找会议纪要插件'); await tick();
  assert.doesNotMatch(h.el('.spz-bar').innerHTML, /搜全公司官方市场/);
});
