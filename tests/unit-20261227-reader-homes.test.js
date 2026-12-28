'use strict';
// 同一登录中，W3 的站点根和登记的门户首页可能走不同的跳转，3MS 首页也可能降至明文。
const test = require('node:test');
const assert = require('node:assert/strict');
const { W3Reader, readyPattern } = require('../core/w3-reader/service');
const { guardW3Session } = require('../main/w3-builtin-browser');
const domain = 'corp.example';
const portal = 'https://w3.' + domain + '/';
const home = 'https://3ms.' + domain + '/';
const plain = 'http://3ms.' + domain + '/';
const body = '内网阅读'.repeat(350);

function fixture(visit, other = {}) {
  let choose = null;
  const ses = { webRequest: { onBeforeRequest: (_filter, handle) => { choose = handle; } } };
  const check = (url, opts = {}) => {
    let count = 0, result;
    choose({ url, method: 'GET', resourceType: 'mainFrame', ...opts }, r => { ++count; result = r; });
    assert.equal(count, 1);
    return result;
  };
  const attach = opts => guardW3Session(ses, { portalUrl: () => portal, ...opts });
  const opened = [];
  const reader = new W3Reader({
    logger: { log() {} }, domain: () => domain,
    center: () => ({
      withPage: (opts, run) => {
        assert.equal(opts.feature, 'w3-reader');
        attach({ readerHome: opts.readerHome });
        return run({ signal: new AbortController().signal });
      },
    }),
    runInEdge: async opts => {
      opened.push(opts.url);
      if (visit) return visit(check, opts);
      return { ok: true, value: { href: opts.url, text: body } };
    },
    ...other,
  });
  return { reader, opened, check, attach };
}

test('裸 W3 根地址直达同域 HTTPS 门户，首段、续读各只打开一次', async () => {
  const { reader, opened } = fixture();
  const first = await reader.read({ url: portal, maxChars: 600 });
  const next = await reader.read({ url: portal, maxChars: 600, offset: first.nextOffset });
  const expected = portal + 'next/indexa.html';
  assert.deepEqual(opened, [expected, expected]);
  assert.equal(first.url, expected);
  assert.equal(next.url, expected);
  assert.equal(first.text.length, 600);
  assert.equal(next.offset, 600);
  assert.equal(next.text.length, 600);
  assert.equal(readyPattern(domain).test(expected.replace('https:', 'http:')), false);
});

test('用户提供的深链、查询、其他站点保持原地址，明文输入和外站仍在访问前拒绝', async () => {
  const { reader, opened } = fixture((check, opts) => {
    assert.deepEqual(check(plain + 'index.html'), { cancel: false });
    return { ok: true, value: { href: opts.url, text: body } };
  });
  const list = [portal+'?doc=12', portal+'news/view/22', home+'doc3ms/index.html', home+'?doc=33', 'https://forum.corp.example/'];
  for (const url of list) assert.equal((await reader.read({ url })).url, url);
  for (const url of [plain, 'http://w3.corp.example/', 'https://3ms.corp.example.invalid/']) {
    assert.equal((await reader.read({ url })).ok, false);
  }
  assert.deepEqual(opened, list);
});

test('3MS 同站首页仅升级主框，不读明文。登录校验、子资源和其他临时页不变', async () => {
  const { reader, check, attach, opened } = fixture((route, opts) => {
    assert.equal(opts.readyUrl.test(plain + 'start/'), false);
    assert.deepEqual(route(plain + 'a.png', { resourceType: 'image' }), { cancel: false });
    assert.deepEqual(route(plain + 'a.html', { resourceType: 'subFrame' }), { cancel: false });
    assert.deepEqual(route('http://127.0.0.1:18080/'), { cancel: false });
    assert.deepEqual(route('http://127.0.0.1:8888/'), { cancel: true });
    assert.deepEqual(route('https://login.corp.example/'), { cancel: false });
    const go = route(plain + 'start/');
    return { ok: !!go.redirectURL, value: { href: go.redirectURL, text: body } };
  });
  const got = await reader.read({ url: home });
  assert.equal(got.url, home + 'start/');
  assert.equal(got.text, body);
  assert.deepEqual(opened, [home]);
  attach({});
  assert.deepEqual(check(plain + 'start/'), { cancel: false });
});

test('站外、跨站、换端口、非查看请求、鉴权、操作和带参数的明文跳转均不升级，不返回正文或敏感片段', async () => {
  const list = [
    ['http://other.corp.example/'], ['http://3ms.corp.example.invalid/'], ['http://3ms.corp.example:8080/'],
    [plain + 'start/', { method: 'POST' }], [plain + 'start/', { uploadData: [{ bytes: Buffer.from('data') }] }],
    [plain+'login/'], [plain+'logout/'], [plain+'delete/'], [plain+'api/test/'],
    [plain+'home/?ticket=do-not-expose'], [plain+'start/?x=1'], [plain+'start/#more'],
    ['http://do-not-expose@3ms.corp.example/'], [plain+'%2Fhome/'],
  ];
  for (const [url, settings] of list) {
    let decision;
    const { reader } = fixture(route => {
      decision = route(url, settings);
      return { ok: false, error: 'do-not-expose', aborted: true };
    });
    const got = await reader.read({ url: home });
    assert.deepEqual(decision, { cancel: true }, url);
    assert.equal(got.code, 'insecure-redirect');
    assert.match(got.message, /3MS 首页.*HTTPS.*w3_search/);
    assert(!got.text && !got.url && !got.needsLogin && !JSON.stringify(got).includes('do-not-expose'));
  }
});

test('只升级一次。再次降级立即停，下一次命令独立；认证页面仍需登录', async () => {
  const steps = [];
  const { reader } = fixture(route => {
    steps.push(route(plain + 'start/'));
    if (steps.length === 1) {
      steps.push(route(plain + 'second/'));
      return { ok: false, aborted: true };
    }
    return { ok: false, needsLogin: true };
  });
  const loop = await reader.read({ url: home });
  assert.equal(loop.code, 'insecure-redirect');
  assert.equal((await reader.read({ url: home })).code, 'need-login');
  assert.deepEqual(steps, [{ redirectURL: home + 'start/' }, { cancel: true }, { redirectURL: home + 'start/' }]);
});

test('原有员工助手能读时沿用原入口，不额外请求网页', async () => {
  const seen = [];
  const { reader, opened } = fixture(null, { weclaw: {
    usable: async () => true, fail() {}, succeed() {},
    fetchPage: async url => { seen.push(url); return { ok: true, finalUrl: url, content: '<main>' + body + '</main>' }; },
  } });
  const got = await reader.read({ url: portal });
  assert(got.ok && got.text.includes('内网阅读'));
  assert.deepEqual(seen, [portal]);
  assert.deepEqual(opened, []);
});

test('登记的完整门户首页与根地址共用 HTTPS 保护，续读页不会落到明文', async () => {
  const canonical = portal + 'next/indexa.html';
  const choices = [];
  const { reader, opened } = fixture((route, opts) => {
    choices.push(route(canonical.replace('https:', 'http:')));
    return { ok: true, value: { href: opts.url, text: body } };
  });
  const first = await reader.read({ url: portal, maxChars: 600 });
  const second = await reader.read({ url: first.url, maxChars: 600, offset: first.nextOffset });
  assert.equal(second.offset, 600);
  assert.deepEqual(opened, [canonical, canonical]);
  assert.deepEqual(choices, [{ redirectURL: canonical }, { redirectURL: canonical }]);
});

test('员工助手落到同站明文时丢弃结果，只用最初的 HTTPS 首页交给登录中心', async () => {
  const answers = [];
  const { reader, opened } = fixture(null, { weclaw: {
    usable: async () => true, fail() {}, succeed() { assert.fail('不能采用明文结果'); },
    fetchPage: async url => {
      answers.push(url);
      return { ok: true, finalUrl: url.replace('https:', 'http:') + '?ticket=do-not-expose', content: '<div>do-not-expose</div>' };
    },
  } });
  const canonical = portal + 'next/indexa.html';
  const list = [portal, canonical, home];
  for (const url of list) {
    const r = await reader.read({ url });
    assert(r.ok && r.via === 'center' && r.text === body);
    assert(!JSON.stringify(r).includes('do-not-expose'));
  }
  assert.deepEqual(answers, list);
  assert.deepEqual(opened, [canonical, canonical, home]);
});

test('员工助手返回外站、不同主机、改端口、带认证信息或原请求是具体文档时不转读首页', async () => {
  const seen = [];
  for (const [url, finalUrl] of [
    [home, 'http://3ms.corp.example.invalid/'], [home, 'http://w3.corp.example/'],
    [home, 'http://3ms.corp.example:8080/'], [home, 'http://private@3ms.corp.example/'],
    [portal + 'viewDoc.do?did=123', 'http://w3.corp.example/next/indexa.html'],
    [home + '?doc=1', plain], [home, 'https://outside.invalid/'],
  ]) {
    const { reader } = fixture(() => { seen.push(url); }, { weclaw: {
      usable: async () => true, fetchPage: async () => ({ ok: true, finalUrl, content: '<p>do-not-expose</p>' }),
    } });
    const r = await reader.read({ url });
    assert.equal(r.code, 'left-company');
    assert(!JSON.stringify(r).includes('do-not-expose'));
  }
  assert.deepEqual(seen, []);
});
