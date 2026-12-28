'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const policy = require('../core/w3-reader/policy');
const { W3Reader } = require('../core/w3-reader/service');
const { main } = require('../scripts/hub');
const { writeTeamCommand } = require('../main/team/command-shim');
const { search, parseQuery } = require('../core/skill-plaza/discovery');

const domain = 'example.com';
const portal = 'https://w3.example.com/viewDoc.do?did=1&cata=2';
const post = 'https://xinsheng.example.com/next/detail/#/index?uuid=987-abc&uniqueType=homeRanking';
const term = 'https://3ms.example.com/terminology/#/main/termDetail?id=1';
const links = [portal, post, term];

test('心声和 3MS 搜索、正文链接及后续读取均指向原文章，普通页内锚点照旧省略', async () => {
  const refs = links.map((url, i) => ({ title: '资料' + i, source: 'w3', url }));
  assert.deepEqual(policy.sanitizeSearchItems(refs, domain, 8).map(x => x.url), links);
  assert.deepEqual(policy.companyLinks(refs.map(x => ({ text: x.title, href: x.url })), domain).map(x => x.href), links);
  assert.equal(policy.checkUrl(portal + '#top', domain).url, portal);
  for (const url of links) {
    const seen = [];
    const reader = new W3Reader({ domain: () => domain, logger: { log() {} },
      center: { withPage: (_, use) => use({}) }, runInEdge: async opts => {
        seen.push(opts.url);
        return { ok: true, value: { href: opts.url, text: '内容', title: '资料' } };
      } });
    const r = await reader.read({ url });
    assert.equal(r.ok, true);
    assert.deepEqual(seen, [url]);
    assert.equal(r.url, url);
  }
});

test('路由缺失不把首页当成帖子，取页服务无法确认定位时按原地址交给浏览器', async () => {
  const reads = [];
  let wrong = true;
  const reader = new W3Reader({ domain: () => domain, logger: { log() {} },
    weclaw: { usable: () => true, succeed() {}, fail() {},
      fetchPage: async url => ({ ok: true, finalUrl: url.split('#')[0], content: '<div>站点首页</div>' }) },
    center: { withPage: (_, visit) => visit({}) },
    runInEdge: async opts => {
      reads.push(opts.url);
      return { ok: true, value: { href: wrong ? opts.url.split('#')[0] : opts.url, text: wrong ? '站点首页' : '指定文章' } };
    } });
  const r = await reader.read({ url: post });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'route-lost');
  assert(!r.text && !r.links && !r.url);
  wrong = false;
  assert.equal((await reader.read({ url: post })).text, '指定文章');
  assert.deepEqual(reads, [post, post]);
});

test('鉴权、操作、其它站点和未识别的站内跳转不冒充可读正文', async () => {
  const denied = [post + '&ticket=private', post + '&approve=1', post + '&to=delete',
    post.replace('987-abc', 'a%26ticket%3Db'), term + '&access_token=private',
    term.replace('id=1', 'id=2%2526ticket%253Dkey'), term.replace('3ms.', 'other.'),
    ...['#/logout', '#!/login', '#/go?to=approve', '#/detail?returnUrl=https://outside.invalid', '#//outside.invalid', '#access_token=x'].map(hash => portal + hash)];
  for (const url of denied) {
    assert.equal(policy.checkUrl(url, domain).ok, false, url);
    assert.equal(policy.cleanSearchUrl(url, domain).ok, false);
    assert.deepEqual(policy.companyLinks([{ text: '链接', href: url }], domain), []);
  }
  assert.equal(policy.checkUrl('https://w3.example.com/help#section', domain).ok, true);
});

test('PowerShell、其他管道与 OneBox 可把含标点的地址当数据送达，空值或多行拒绝', async () => {
  async function via(input, group = 'w3') {
    let args;
    await main([group, 'read', '-'], { env: {}, out() {}, stdin: Readable.from([Buffer.from(input)]),
      post: async req => { args = req.args; return {}; } });
    return args;
  }
  for (const group of ['w3', 'onebox']) {
    for (const url of links) assert.equal((await via('\ufeff' + url + '\r\n', group)).arguments.url, url);
  }
  for (const bad of ['', '\n', post + '\n' + term, portal + 'x'.repeat(65536)]) await assert.rejects(via(bad));
});

test('Windows PowerShell 通过随包 hub.cmd 把真实格式的多参数链接完整传给单个读取请求', { skip: process.platform !== 'win32' }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-w3-argv-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  const script = path.join(dir, 'cli.cjs');
  const receipt = path.join(dir, 'request.json');
  fs.writeFileSync(script, [
    "const {main}=require(" + JSON.stringify(require.resolve('../scripts/hub')) + ");",
    "const fs=require('node:fs');",
    "main(process.argv.slice(2), {env:{},post:async req=>{",
    "  const url=req.args.arguments.url;",
    "  fs.writeFileSync(process.env.RECEIPT, JSON.stringify(url));",
    "  return {ok:true,url};",
    "}}).catch(e=>{console.error(e.message);process.exitCode=1});",
  ].join('\n'));
  const shim = writeTeamCommand(path.join(dir, 'hub.cmd'), { nodeExecutable: process.execPath, runAsNode: false, script });
  const root = process.env.SystemRoot;
  const shell = path.join(root, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  // 在空白主目录内保留 Windows 的命令扩展名规则，防止 PowerShell 把 .cmd 当成文档打开。
  const call = (url, command) => spawnSync(shell,
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', command + '; exit $LASTEXITCODE'], {
      env: { SystemRoot: root, WINDIR: root, TEMP: dir, TMP: dir, HOME: dir, USERPROFILE: dir,
        ComSpec: path.join(root, 'System32/cmd.exe'), PATHEXT: '.COM;.EXE;.BAT;.CMD', PATH: path.join(root, 'System32'),
        RECEIPT: receipt, CHECK_CLI: shim, SAMPLE_URL: url },
      cwd: dir, shell: false, windowsHide: true, timeout: 30000, encoding: 'utf8' });
  // 只拿本地测试域和普通文档参数做对照。记录旧写法实际收到的值，不假设所有终端都表现相同。
  const before = call(portal, '& $env:CHECK_CLI w3 read $env:SAMPLE_URL');
  const original = fs.existsSync(receipt) ? JSON.parse(fs.readFileSync(receipt, 'utf8')) : null;
  t.diagnostic('direct-url ' + JSON.stringify({ code: before.status, complete: original === portal,
    cutAtSeparator: original === portal.split('&')[0] }));
  for (const url of [...links, portal + '&name=' + encodeURIComponent('流程')]) {
    fs.rmSync(receipt, { force: true });
    const res = call(url, '([uri]$env:SAMPLE_URL).AbsoluteUri | & $env:CHECK_CLI w3 read -');
    const detail = JSON.stringify({ status: res.status, error: res.error?.code, err: res.stderr?.length,
      gotReceipt: fs.existsSync(receipt), outputLength: res.stdout?.length });
    assert.equal(res.status, 0, detail);
    assert(fs.existsSync(receipt) && res.stdout?.trim(), detail);
    assert.equal(JSON.parse(fs.readFileSync(receipt, 'utf8')), url);
    assert.deepEqual(JSON.parse(res.stdout), { ok: true, url });
  }
});

test('加载占位不让后续网页失去员工助手通道', async () => {
  let failures = 0, attempts = 0;
  const reader = new W3Reader({ domain: () => domain, logger: { log() {} },
    weclaw: { usable: () => failures < 2, succeed() {}, fail() { failures++; },
      fetchPage: async url => ({ ok: true, finalUrl: url, content: ++attempts > 2 ? '<div>正文</div>' : '<div>正在加载...</div>' }) } });
  for (let i = 0; i < 2; i++) assert.equal((await reader.read({ url: portal })).ok, false);
  const r = await reader.read({ url: portal });
  assert.equal(failures, 0);
  assert.equal(r.via, 'weclaw');
});

test('不附关键词也能列本机已装，包含其他来源已装项，不能把普通安装请求判成只查本机', () => {
  const items = [
    { name: 'work-sheet', source: 'weclaw', installedIn: ['claude'] },
    { name: 'read-intranet', source: 'local', installedIn: ['codeagent'] },
    { name: 'not-yet', source: 'cloud', installedIn: [] },
  ];
  for (const words of ['本机已装', '我装了哪些技能', '本机已经安装了哪些技能？', '查看我已安装的技能']) {
    assert.equal(parseQuery(words).source, 'local', words);
    assert.deepEqual(search(items, words).map(i => i.name).sort(), ['read-intranet', 'work-sheet'], words);
  }
  assert.notEqual(parseQuery('给我装一个填工时的技能').source, 'local');
});

test('3MS 首页单独要求登录时讲清用途和下一步，保留认证结果，不主动换页或重试', async () => {
  const home = 'https://3ms.' + domain + '/';
  const seen = [];
  let paused = false;
  const reader = new W3Reader({ domain: () => domain, logger: { log() {} },
    center: () => ({ withPage: (_, visit) => visit({}), isPaused: () => paused }),
    runInEdge: async ({ url }) => { seen.push(url); return { ok: false, needsLogin: true }; } });
  const blocked = await reader.read({ url: home });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'need-login');
  assert(blocked.needsLogin && !blocked.text);
  assert.match(blocked.message, /3MS 首页/);
  assert.match(blocked.message, /w3_search.*3ms/);
  assert.doesNotMatch(blocked.message, /登录已过期/);
  assert.deepEqual(seen, [home]);
  for (const url of [portal, home + 'article/1', home + '?doc=2']) {
    assert.doesNotMatch((await reader.read({ url })).message, /w3_search/);
  }
  paused = true;
  const stopped = await reader.read({ url: home });
  assert(stopped.paused && stopped.needsLogin);
  assert.doesNotMatch(stopped.message, /w3_search/);
});
