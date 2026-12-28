'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const bundle = require('../core/codeagent-bundled-skills');
const { skillGuideFor } = require('../core/skill-plaza/guide');
const { search } = require('../core/skill-plaza/discovery');
const { W3Reader } = require('../core/w3-reader/service');
const { createToolInvoker } = require('../core/hub-tools-mcp/on-demand');
const company = { target: 'company', featureEnabled: key => key === 'w3Reader' };
const disabled = { ...company, featureEnabled: () => false };
const logger = { log() {}, warn() {} };
const entry = base => path.join(base, 'skills', 'read-intranet', 'SKILL.md');
function root(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-read-intranet-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}
test('公司入口按读取能力部署，独立于组队开关，本机与账号目录各自保留自建和改过的说明', t => {
  const dir = root(t);
  const team = path.join(dir, 'pool');
  const user = path.join(dir, 'person');
  const setup = (where, options) => bundle.syncAccountSkills(where, { distribution: company, logger, ...options });
  setup(user);
  assert(fs.existsSync(entry(user)));
  assert(fs.existsSync(path.join(user, 'skills', 'find-skill', 'SKILL.md')));
  assert(!fs.existsSync(path.join(user, 'skills', 'company-team')));
  assert(bundle.managesSkill('read-intranet', company));
  const doc = fs.readFileSync(entry(user), 'utf8');
  setup(team, { personalDir: user });
  assert.equal(fs.readFileSync(entry(team), 'utf8'), doc);
  fs.writeFileSync(entry(user), '我的本机说明');
  setup(user);
  setup(team, { personalDir: user });
  assert.equal(fs.readFileSync(entry(team), 'utf8'), '我的本机说明');
  fs.writeFileSync(entry(team), '这个账号单独修改');
  setup(team, { personalDir: user });
  assert.equal(fs.readFileSync(entry(team), 'utf8'), '这个账号单独修改');
  const own = path.join(dir, 'custom');
  fs.mkdirSync(path.dirname(entry(own)), { recursive: true });
  fs.writeFileSync(entry(own), '自建内容');
  setup(own);
  assert.equal(fs.readFileSync(entry(own), 'utf8'), '自建内容');
  for (const distribution of [disabled, { ...company, target: 'personal' }]) {
    const other = path.join(dir, distribution.target);
    setup(other, { distribution });
    assert(!bundle.managesSkill('read-intranet', distribution));
    assert(!fs.existsSync(entry(other)));
  }
});

test('用户要读网页与找技能时分别给出可用入口，不能用命令的会话不指向 CLI', () => {
  for (const kind of ['codeagent', 'codeagent-resume', 'claude', 'codex']) {
    const rule = skillGuideFor({ kind }, company);
    assert.match(rule.text, /hub w3 read/);
    assert.match(rule.text, /hub w3 search/);
    if (kind.startsWith('codeagent')) assert.match(rule.text, /read-intranet/);
    assert.match(rule.text, /hub skill find/);
  }
  for (const extra of [{ purpose: 'teammate-visitor' }, { meetingId: 'a' }, { autonomous: true },
    { visitorAccess: true }, { codeagentRemote: true }, { hiddenFromSidebar: true },
    { kind: 'codex', nativeCodex: true }, { kind: 'deepseek-acp' }]) {
    assert.equal(skillGuideFor({ kind: 'codeagent', ...extra }, company), null);
  }
  assert.doesNotMatch(skillGuideFor({ kind: 'codeagent' }, disabled).text, /read-intranet|hub w3/);
});

test('技能页可按 W3 免密、内网网页用途找入口，指定员工助手时不混入本机技能', () => {
  const local = { id: 'local:read-intranet', name: 'read-intranet', source: 'local', installedIn: ['codeagent'] };
  const employee = { id: 'weclaw:x', name: 'weclaw-search', source: 'weclaw', description: '内网搜索' };
  for (const q of ['W3 免密', '访问内部网站', '帮我找个读内网网页的技能', '打开内网链接', '3MS 文档', 'read-intranet']) {
    assert.equal(search([employee, local], q)[0]?.name, local.name, q);
  }
  assert.deepEqual(search([employee, local], '查内网资料，只看员工助手。'), [employee]);
});

const url = 'https://3ms.example.com/articles/notes';
function fixture(value, employeeHtml) {
  let visits = 0, wc = 0;
  const center = { withPage: (_options, fn) => { visits++; return fn({}); } };
  const weclaw = employeeHtml == null ? null : { usable: () => true, succeed() {}, fail() {},
    fetchPage: async () => { wc++; return { ok: true, content: employeeHtml, finalUrl: url }; } };
  const r = new W3Reader({ domain: () => 'example.com', center, logger, weclaw,
    runInEdge: async () => ({ ok: true, value: { title: '3MS', href: url, links: [], ...value } }) });
  return { read: (extra = {}) => r.invoke({ name: 'w3_read_page', arguments: { url, ...extra }, callerSessionId: 'site' }),
    calls: () => [wc, visits], service: r };
}
test('员工助手只返回加载提示时改读已登录浏览器，取得正文后按 nextOffset 翻页', async () => {
  const text = '页面正文'.repeat(300);
  const f = fixture({ text }, '<div>正在加载中，请稍候…</div>');
  const r = await f.read({ max_chars: 600 });
  assert.equal(r.via, 'center');
  assert.equal(r.text, text.slice(0, 600));
  assert.equal(r.truncated, true);
  assert.equal(r.nextOffset, 600);
  const next = await f.read({ max_chars: 600, offset: r.nextOffset });
  assert.equal(next.text, text.slice(600));
  assert.equal(next.truncated, false);
  assert.deepEqual(f.calls(), [2, 2]);
});
test('网页打开了，仍要区分未登录、明确拒绝和没有正文，不把提示页交给模型当资料', async () => {
  for (const [value, code] of [
    [{ title: '登录', text: '账号登录\n忘记密码' }, 'need-login'],
    [{ text: '暂无权限访问该页面\n申请权限' }, 'no-access'],
    [{ text: 'Access denied' }, 'no-access'],
    [{ text: '正在加载...' }, 'empty-page'],
    [{ text: '   ' }, 'empty-page'],
  ]) {
    const r = await fixture(value).read();
    assert.equal(r.ok, false, code);
    assert.equal(r.code, code);
    assert(!r.text && !r.links && !r.title && !r.url);
    assert.equal(!!r.needsLogin, code === 'need-login');
  }
  const denied = fixture({ text: '未应读取的内容' }, '<p>暂无权限访问该页面</p>');
  assert.equal((await denied.read()).code, 'no-access');
  assert.deepEqual(denied.calls(), [1, 0]);
});
test('有效短页面、讲登录与权限的正常文章仍可读，跨域和登录跳转不返回内容', async () => {
  for (const text of ['已完成', '忘记密码怎么办？点击账号登录后按指引操作。', 'Access denied 是本文说明的错误提示。', '正在加载... 是页面可能短暂出现的状态。']) {
    const result = await fixture({ title: '常见问题', text }).read();
    assert.equal(result.ok, true);
    assert.equal(result.text, text);
  }
  const jump = await fixture({ href: 'https://external.invalid/about', text: '内容' }).read();
  assert.equal(jump.code, 'left-company');
  const auth = await fixture({ href: 'https://login.example.com/', text: '内容' }).read();
  assert.equal(auth.code, 'need-login');
  assert(!jump.text && !auth.text);
});
test('可读时优先复用现有入口，借助工具从搜索结果再读正文，显式拒绝外站', async () => {
  const f = fixture({ text: '内部说明' }, '<p>员工助手返回的正文</p>');
  const invoke = createToolInvoker({ w3: () => f.service });
  const calls = [];
  f.service.weclawCli = { cliPath: 'C:\\Tools\\weclaw.exe', exists: () => true, platform: 'win32',
    execFile: (_file, args, opts, cb) => {
      calls.push({ args, opts });
      cb(null, JSON.stringify({ data: [{ title: '使用指南', url, summary: '帮助' }] }), '');
    } };
  const found = await invoke('site', 'w3_search', { query: '使用指南', scope: '3ms', limit: 3 });
  assert.equal(found.ok, true);
  assert.equal(found.scope, '3ms');
  assert.equal(found.items[0].url, url);
  assert(calls.length && calls.every(c => c.opts.shell === false && c.opts.windowsHide === true));
  const r = await invoke('site', 'w3_read_page', { url: found.items[0].url });
  assert.equal(r.via, 'weclaw');
  assert.equal(r.text, '员工助手返回的正文');
  assert.deepEqual(f.calls(), [1, 0]);
  const invalid = await invoke('site', 'w3_read_page', { url: 'https://external.invalid/page' });
  assert.equal(invalid.ok, false);
  assert.deepEqual(f.calls(), [1, 0]);
});
