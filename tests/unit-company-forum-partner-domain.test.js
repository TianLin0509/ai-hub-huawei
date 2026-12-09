'use strict';
// 帖子栏站点域名：合作方 / 子公司邮箱（含旧版设置页存下的合作方域名）换成公司主域名（2026-12-09，合作伙伴账号反馈与审查返工）；员工邮箱与其它手填域名不变。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CompanyForum } = require('../core/company-forum/service');
const { DEFAULT_DOMAIN, PARTNER_MAIL } = require('../core/company-domain');

function forumFor(email, settings) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forum-dom-'));
  const forum = new CompanyForum({ dataDir, accountEmail: () => email, noTimer: true, noCollect: true });
  if (settings) { fs.mkdirSync(forum.dir, { recursive: true }); fs.writeFileSync(path.join(forum.dir, 'settings.json'), JSON.stringify(settings)); }
  return { forum, cleanup: () => fs.rmSync(dataDir, { recursive: true, force: true }) };
}

test('合作方邮箱 → 公司主域名（与考勤、门户一致），来源仍记为邮箱', () => {
  for (const partner of PARTNER_MAIL) {
    const { forum, cleanup } = forumFor(`someone@${partner}`);
    try { assert.deepStrictEqual(forum.domain(), { domain: DEFAULT_DOMAIN, from: 'email' }, partner); } finally { cleanup(); }
  }
});

test('员工 / 其它公司邮箱不变', () => {
  const a = forumFor('user@corp.example');
  try { assert.deepStrictEqual(a.forum.domain(), { domain: 'corp.example', from: 'email' }); } finally { a.cleanup(); }
});

test('审查 P1 方案 A：设置里存着合作方域名（旧版设置页静默写入）也自动换成公司主域名；其它手填域名照用', () => {
  const partner = [...PARTNER_MAIL][0];
  const a = forumFor(`someone@${partner}`, { domain: partner });
  try { assert.deepStrictEqual(a.forum.domain(), { domain: DEFAULT_DOMAIN, from: 'settings' }); } finally { a.cleanup(); }
  const b = forumFor('user@corp.example', { domain: 'other.example' });
  try { assert.deepStrictEqual(b.forum.domain(), { domain: 'other.example', from: 'settings' }); } finally { b.cleanup(); }
});

test('审查 P2-1：个人邮箱不当公司域名，回落到已知域名（同考勤）；大写合作方邮箱同样换主域', () => {
  const a = forumFor(['someone', 'qq.com'].join(String.fromCharCode(64)));
  try { assert.notStrictEqual(a.forum.domain().domain, 'qq.com'); assert.notStrictEqual(a.forum.domain().from, 'email'); } finally { a.cleanup(); }
  const partner = [...PARTNER_MAIL][0];
  const b = forumFor(`Someone@${partner.toUpperCase()}`);
  try { assert.deepStrictEqual(b.forum.domain(), { domain: DEFAULT_DOMAIN, from: 'email' }); } finally { b.cleanup(); }
});

test('审查 P2-2：当天快照按旧域名抓的（失败已满 6 次）→ 定时器立刻按新域名重抓；界面提示需刷新', async () => {
  const partner = [...PARTNER_MAIL][0];
  const { forum, cleanup } = forumFor(`someone@${partner}`);
  try {
    const now = new Date(2026, 11, 9, 10, 0).getTime(); // 周三 10:00，过了默认同步时间
    forum.now = () => now;
    const day = require('../core/company-forum/service').dayKey(now);
    fs.mkdirSync(forum.dir, { recursive: true });
    fs.writeFileSync(path.join(forum.dir, `forum-${day}.json`), JSON.stringify({ day, at: now - 60000, attempts: 6, extractionVersion: require('../core/company-forum/extract').EXTRACTION_VERSION,
      domain: { domain: partner, from: 'email' }, sites: [{ id: 'jx', ok: false }] }));
    assert.strictEqual(forum.status().needsRefresh, true);
    let syncs = 0;
    forum.sync = async () => { syncs += 1; };
    await forum.tick();
    assert.strictEqual(syncs, 1, '域名变了就重抓，不受 6 次上限');
  } finally { cleanup(); }
});

test('审查 P1 方案 A：设置页域名框只预填显式手填值，自动推出的域名只作提示（保存不再静默写死）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'company-forum-page.js'), 'utf8');
  assert.ok(src.includes('<input data-f="domain" value="${esc(s.domain || \'\')}"'), '只用 s.domain 预填');
  assert.ok(!src.includes('value="${esc(s.domain || data.domain'), '不再用自动推出的域名预填');
  assert.ok(src.includes('留空自动使用'), '提示留空即自动');
});
