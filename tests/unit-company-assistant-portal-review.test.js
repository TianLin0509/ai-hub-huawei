'use strict';
// 助理页门户组 2026-12-10 审查返工：缺域名校验、一键反馈带门户日志、门户组一直显示、计时器清理、briefView 门户栏顺序。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const PT = require('../renderer/company-assistant-portal');
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const st = (lastResult, extra = {}) => ({ ok: true, url: 'https://w3.corp.example/', lastResult, lastSuccessAt: null, todo: [], ...extra });
const pageSrc = () => fs.readFileSync(path.join(__dirname, '..', 'renderer', 'company-assistant-page.js'), 'utf8');

test('缺域名就地填：不合法、公共邮箱、多带 w3. 的值就地拦下；公司邮箱或域名通过', () => {
  assert.match(PT.checkDomain('abc').error, /格式不对，例如 corp\.com/);
  assert.match(PT.checkDomain('').error, /先填/);
  assert.match(PT.checkDomain('someone' + '@' + 'qq.com').error, /公共邮箱/);
  assert.match(PT.checkDomain('163.com').error, /公共邮箱/);
  assert.match(PT.checkDomain('gmail.com').error, /公共邮箱/);
  for (const sub of ['vip.qq.com', 'mail.qq.com', 'vip.163.com']) assert.match(PT.checkDomain('someone' + '@' + sub).error, /公共邮箱/, sub);
  assert.deepEqual(PT.checkDomain('notqq.com'), { domain: 'notqq.com' }, '只按整段后缀匹配');
  assert.match(PT.checkDomain('w3.corp.example').error, /不用带「w3\.」/);
  assert.match(PT.checkDomain('https://w3.corp.example/').error, /不用带「w3\.」/);
  assert.deepEqual(PT.checkDomain(' Someone@Corp.Example '), { domain: 'corp.example' });
  assert.deepEqual(PT.checkDomain('corp.example'), { domain: 'corp.example' });
  const { line } = PT.portalStatus({ st: st({ ok: false, kind: 'domain', needsDomain: true, at: new Date().toISOString() }), domainErr: '格式不对，例如 corp.com' }, esc);
  assert.match(line, /data-w3-domain-err[^>]*>格式不对，例如 corp\.com</, '错误就地显示在输入框旁');
  assert.match(line, /aria-invalid="true"/);
});

test('助理页存域名：先校验，不合法不调后台、不重读、草稿保留', () => {
  const src = pageSrc();
  const body = src.slice(src.indexOf("if (what === 'save-domain')"), src.indexOf("if (what !== 'sync' && what !== 'relogin')"));
  assert.ok(body.indexOf('PT.checkDomain') >= 0 && body.indexOf('PT.checkDomain') < body.indexOf('company-w3:set-settings'), '先校验再存');
  assert.match(body, /if \(chk\.error\) \{ w3ui\.draft = v; w3ui\.domainErr = chk\.error; render\(\);[^}]*return; \}/);
  assert.match(body, /\{ domain: chk\.domain \}/, '存校验后的域名');
  assert.match(body, /!r\.settings\.domain/, '后台存成空时也就地报错');
  assert.match(src, /w3ui\.draft = e\.target\.value; if \(w3ui\.domainErr\) \{ w3ui\.domainErr = '';/, '打字时清掉就地错误');
});

test('一键反馈点名两份门户日志，并按门户场景打开', () => {
  const t = PT.feedbackText({ kind: 'login', needsLogin: true, at: new Date().toISOString() });
  assert.match(t, /company-w3\.log/);
  assert.match(t, /w3-login\.log/);
  assert.equal(PT.FEEDBACK_VIEW, '门户');
  assert.match(pageSrc(), /__hubFeedback\?\.open\?\.\(\{ view: PT\.FEEDBACK_VIEW, description: PT\.feedbackText/);
  const HF = require('../core/hub-feedback');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b10-fb-'));
  try {
    for (let i = 0; i < 12; i += 1) fs.writeFileSync(path.join(dir, `noise-${i}.log`), 'x\n');
    fs.writeFileSync(path.join(dir, 'company-w3.log'), 'a\n'); fs.writeFileSync(path.join(dir, 'w3-login.log'), 'b\n');
    const past = new Date(Date.now() - 86400000);
    fs.utimesSync(path.join(dir, 'company-w3.log'), past, past); fs.utimesSync(path.join(dir, 'w3-login.log'), past, past);
    const names = HF.recentLogs(dir, fs, { mention: t }).map(l => path.basename(l.file));
    assert.ok(names.slice(0, 2).includes('company-w3.log') && names.slice(0, 2).includes('w3-login.log'), names.join(','));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('门户组一直在：功能开着、0 条或今天还没简报时显示「暂无门户待办」并保留「刷新」', () => {
  const src = pageSrc();
  assert.match(src, /w3ui\.st && !rows\.length && !line \? '<div class="ca-w3-line" data-w3-state="empty">暂无门户待办<\/div>'/);
  assert.match(src, /d5Sec\('portal', '门户待办', rows, line \? 1 : 2, head, line \|\| empty\)/);
  const r = PT.portalStatus({ st: st({ ok: true, at: new Date().toISOString() }, { lastSuccessAt: new Date().toISOString() }) }, esc);
  assert.match(r.head, /w3p:sync/, '0 条时也有「刷新」');
  const TD = require('../renderer/company-assistant-today');
  const now = Date.now();
  const m = TD.buildToday({ brief: null, portalItems: [{ source: 'w3:brief:0', text: '门户待办 2 条', sourceLabel: '门户' }], notices: [], todos: null }, now, { clock: () => now, day: '2026-12-10', meetingWhen: () => '' });
  assert.ok(m.open.some(x => x.src === 'portal' && x.title === '门户待办 2 条'), '没有简报时门户条目从状态接口的 portalItems 来');
});

test('门户读取计时器：页面关了就清掉，重开时按状态重开', async () => {
  const src = pageSrc();
  const at = src.indexOf('  function close() {');
  const close = src.slice(at, src.indexOf('  nav();', at));
  assert.match(close, /clearInterval\(w3Ticker\); w3Ticker = null;/);
  assert.match(src, /const busy = !!\(page && !page\.hidden && \(w3ui\.busy \|\| w3ui\.st\?\.syncing\)\);/);
  // 登录确认可能稍后补简报。每次 load 仍应先刷新门户，再渲染并同步计时器。
  const body = src.match(/^  async function load\(\) \{[\s\S]*?^  \}/m)?.[0];
  assert.ok(body);
  const calls = [];
  const env = { initialBrief: null, data: null, page: { hidden: false }, document: { visibilityState: 'visible' },
    call: async () => ({}), loadW3: async () => { await Promise.resolve(); calls.push('portal'); },
    render: () => calls.push('render'), syncW3Ticker: () => calls.push('timer') };
  await require('node:vm').runInNewContext(body + '\nload()', env);
  assert.deepEqual(calls, ['portal', 'render', 'timer']);
});

test('briefView：补齐人名换掉简报后门户栏仍在（门户栏在补名之后加）', async () => {
  const { CompanyAssistant } = require('../core/company-assistant/service');
  const Identity = require('../core/company-assistant/identity');
  const D = require('../core/company-assistant/data');
  const Brief = require('../core/company-assistant/brief');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b10-bv-'));
  const now = Date.now(), day = D.dayKey(now);
  try {
    const a = new CompanyAssistant({ dataDir: dir, noTools: true, noTimer: true, now: () => now, resolveCli: () => null });
    const snap = { at: now, day, login: { ok: true, uid: 'm00999999' }, conversations: [{ id: 'a00100001', group: false, name: 'a00100001' }],
      messages: { a00100001: [{ sourceId: 'msg:a00100001:1', conv: 'a00100001', convName: 'a00100001', group: false, key: '1', at: now - 60_000, sender: 'a00100001', account: 'a00100001', mine: false, text: '需要确认方案吗？', preview: '需要确认方案吗？' }] },
      meetings: [], calendar: [], mails: [], errors: [] };
    a.write(`raw-${day}.json`, snap);
    a.write(`brief-${day}.json`, Brief.fallbackBrief(snap, { day, now }));
    await Identity.saveResolvedNames({ cacheDir: a.dir, identity: 'm00999999', updates: { a00100001: '张三' }, now });
    a.portalLines = () => ['门户待办 3 条，最久一条挂了 5 天'];
    assert.equal(a.applyCachedNames(a.read(`raw-${day}.json`, null)).patched, true, '走到补名分支');
    const bv = a.briefView(day);
    assert.ok(JSON.stringify(bv).includes('张三'), '补名生效');
    const portal = bv.sections.find(s => s.key === 'portal');
    assert.equal(portal?.items?.[0]?.text, '门户待办 3 条，最久一条挂了 5 天', '门户栏没被补名覆盖');
    assert.deepEqual(a.portalItems().map(i => i.text), ['门户待办 3 条，最久一条挂了 5 天']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
