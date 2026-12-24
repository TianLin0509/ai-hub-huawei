'use strict';
// #3131：邮箱换成换算表里没有的子公司后缀后，门户被拼成不存在的 w3.<子公司域>，两种登录方式都失败。
// 夹具域名是虚构的，不对应真实子公司。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const D = require('../core/company-domain');
const SUB = 'subsidiary-example.com', opt = { skip: !D.DEFAULT_DOMAIN };
const tmp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-3131-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const put = (dir, rel, obj) => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(obj)); };
const mail = (dir, domain) => put(dir, 'company-assistant/settings.json', { email: 'someone@' + domain });
const nx = () => { throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' }); };
const onlyMain = async host => (host === 'w3.' + D.DEFAULT_DOMAIN ? {} : nx());
const now = dir => D.knownW3Domain(dir, { env: {} }).domain;

test('子公司后缀的门户解析不到：登录前自动改用主域名；换回主域名邮箱照常', opt, async t => {
  const dir = tmp(t); mail(dir, SUB);
  assert.equal(now(dir), SUB);
  await D.ensureW3Domain(dir, { env: {}, lookup: onlyMain });
  assert.equal(now(dir), D.DEFAULT_DOMAIN);
  mail(dir, D.DEFAULT_DOMAIN);
  await D.ensureW3Domain(dir, { env: {}, lookup: async () => assert.fail('主域名不查') });
  assert.equal(now(dir), D.DEFAULT_DOMAIN);
});
test('登录窗报解析不到子公司门户：也回退；别的主机名不算', opt, async t => {
  const dir = tmp(t); mail(dir, SUB);
  assert.equal(await D.fallbackOnUnresolved(dir, 'hr.' + SUB, { env: {}, lookup: onlyMain }), false);
  assert.equal(await D.fallbackOnUnresolved(dir, 'w3.' + SUB, { env: {}, lookup: onlyMain }), true);
  assert.equal(now(dir), D.DEFAULT_DOMAIN);
});
test('子公司真有自己的门户、没连内网、或用户手填了域名：都不改', opt, async t => {
  const own = tmp(t); mail(own, SUB);
  await D.ensureW3Domain(own, { env: {}, lookup: async () => ({}) }); assert.equal(now(own), SUB);
  const off = tmp(t); mail(off, SUB);
  await D.ensureW3Domain(off, { env: {}, lookup: async () => nx() }); assert.equal(now(off), SUB);
  await D.ensureW3Domain(off, { env: {}, lookup: onlyMain }); assert.equal(now(off), D.DEFAULT_DOMAIN, '连上内网后再查');
  const hand = tmp(t); mail(hand, SUB); put(hand, 'company-w3/settings.json', { domain: SUB });
  await D.ensureW3Domain(hand, { env: {}, lookup: async () => assert.fail('手填的不查') }); assert.equal(now(hand), SUB);
});
test('回退后换成合作方邮箱：重新检查，回到合作方门户', opt, async t => {
  const dir = tmp(t); mail(dir, SUB);
  await D.ensureW3Domain(dir, { env: {}, lookup: onlyMain });
  mail(dir, [...D.PARTNER_W3_MAIL][0]);
  await D.ensureW3Domain(dir, { env: {}, lookup: async () => ({}) });
  assert.equal(now(dir), D.PARTNER_W3_DOMAIN);
});
test('门户取数：子公司门户超时或连不上不改走主门户，设置不变；解析不到才换', opt, async t => {
  const { CompanyW3 } = require('../core/company-w3/service');
  const run = async netError => {
    const dir = tmp(t), urls = []; mail(dir, SUB);
    const svc = new CompanyW3({ dataDir: dir, edgeRun: async ({ url }) => {
      urls.push(url);
      return url.includes(SUB) ? { ok: false, error: '页面没有打开（停在 空白页）', netError } : { ok: false, needsLogin: true, error: '需要登录' };
    } });
    await svc.sync({ reason: 'manual' });
    return { main: urls.some(u => u.includes('w3.' + D.DEFAULT_DOMAIN)), domain: now(dir) };
  };
  for (const e of ['ERR_TIMED_OUT', 'ERR_CONNECTION_REFUSED']) assert.deepEqual(await run(e), { main: false, domain: SUB }, e);
  assert.deepEqual(await run('ERR_NAME_NOT_RESOLVED'), { main: true, domain: D.DEFAULT_DOMAIN });
});
