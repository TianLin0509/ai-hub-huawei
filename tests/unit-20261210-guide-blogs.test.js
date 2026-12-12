'use strict';
// 新手指引（2026-12-10）：攻略清单格式、链接白名单、功能映射、底栏按钮与弹窗渲染、点「去看看」调用 openExternal、接线位置。
// 弹窗在真实界面里的打开关闭、互斥、1440×900 不滚动、各页角落链接，见 tests/e2e-20261210-guide-blogs-cdp.js。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const guides = require('../core/guide-blogs.js');
const ui = require('../renderer/guide-blogs-ui.js');

const ROOT = path.resolve(__dirname, '..');
const DATA = guides.DATA;
const HOST = guides.allowedHost();
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('清单格式：E00–E24 各一篇、分组齐全、已发布的 postId 是 32 位十六进制、即将上线的不出链接', () => {
  const eps = DATA.items.map(item => item.ep);
  assert.deepEqual([...eps].sort(), Array.from({ length: 25 }, (_, i) => `E${String(i).padStart(2, '0')}`));
  const groupIds = DATA.groups.map(group => group.id);
  assert.deepEqual(DATA.groups.map(group => group.name), ['入门', '日常', '进阶', '办公助手']);
  for (const item of DATA.items) {
    assert.ok(groupIds.includes(item.group), `${item.ep} 分组 ${item.group} 不存在`);
    assert.ok(item.title.trim() && item.learn.trim(), `${item.ep} 缺标题或「学完能做」`);
    assert.ok(['published', 'coming'].includes(item.status), `${item.ep} 状态只能是 published / coming`);
    if (item.status === 'published') {
      assert.match(item.postId, guides.POST_ID_RE, `${item.ep} postId 不是 32 位十六进制`);
      assert.equal(guides.linkFor(item), guides.templateOf().replace('{postId}', item.postId));
    } else {
      assert.equal(guides.linkFor(item), '', `${item.ep} 还没发，不该有链接`);
    }
  }
  // 已发布的篇目带链接，其余「即将上线」（12-11 补发新篇 postId）
  assert.deepEqual(DATA.items.filter(item => item.status === 'published').map(item => item.ep).sort(), ["E00", "E01", "E02", "E03", "E04", "E05", "E06", "E07", "E08", "E09", "E10", "E11", "E12", "E13", "E14", "E15", "E16", "E17", "E18", "E19", "E20", "E21", "E22", "E23", "E24"]);
});

test('链接白名单：只放行清单里已发布帖子的规范详情地址；端口、跳转路径、反斜杠、空白、多余参数、别的站点一律不放行', () => {
  assert.ok(HOST && guides.templateOf().startsWith(`https://${HOST}/`) && guides.templateOf().includes('{postId}'));
  const id = DATA.items.find(item => item.status === 'published').postId;
  const good = guides.templateOf().replace('{postId}', id);
  assert.ok(guides.isAllowedUrl(good));
  assert.equal(guides.normalizeGuideUrl(good), new URL(good).href);
  const bad = {
    '非标准端口': good.replace(`${HOST}/`, `${HOST}:8443/`),
    '写了标准端口': good.replace(`${HOST}/`, `${HOST}:443/`),
    '前导零端口（解析后会被吞掉）': good.replace(`${HOST}/`, `${HOST}:0443/`),
    '主机名大小写变体': good.replace(HOST, HOST.toUpperCase()),
    '同站跳转路径': `https://${HOST}/redirect?url=https://evil.example.com`,
    '反斜杠': good.replace(`${HOST}/`, `${HOST}\\@evil.example.com/`),
    '首尾空白': `  ${good}  `,
    '中间空白': good.replace('postId=', 'postId= '),
    '清单外的 postId': good.replace(id, 'b'.repeat(32)),
    '还没发的篇目（空 postId）': guides.templateOf().replace('{postId}', ''),
    '多余参数': `${good}&x=1`,
    '重复 postId': `${good}&postId=${id}`,
    '改了固定参数': good.replace('noTop=true', 'noTop=false'),
    '带锚点': `${good}#x`,
    'http': good.replace('https:', 'http:'),
    '别的站点': good.replace(HOST, 'evil.example.com'),
    '后缀伪装': good.replace(HOST, `${HOST}.example.com`),
    '带账号': good.replace('https://', 'https://user:pw@'),
    'javascript': 'javascript:alert(1)',
  };
  for (const [name, url] of Object.entries(bad)) assert.equal(guides.normalizeGuideUrl(url), '', name);
  assert.equal(guides.normalizeGuideUrl(new URL(good)), '', '非字符串（URL 对象）不放行');
  assert.equal(guides.normalizeGuideUrl({ toString: () => good }), '', '非字符串（带 toString 的对象）不放行');
  // postId 不合格（大写、长度不对、带注入）当作没发
  for (const postId of ['A'.repeat(32), 'a'.repeat(31), `${'a'.repeat(32)}&x=1`]) assert.equal(guides.linkFor({ status: 'published', postId }), '');
  // 模板被改成别的协议时整份清单都不出链接
  assert.equal(guides.allowedHost({ linkTemplate: 'http://example.com/?p={postId}' }), '');
});

test('功能映射：每个入口都是功能索引里真实存在的入口，且只对应一篇攻略；有链接的页面至少 4 个', () => {
  const index = require('../core/help-ask/feature-index.json').items;
  const known = new Set(index.map(item => item.steps && item.steps[0] && item.steps[0].click).filter(Boolean));
  const seen = new Map();
  for (const item of DATA.items) {
    for (const entry of item.entries) {
      assert.ok(known.has(entry), `${item.ep} 的入口 ${entry} 不在 core/help-ask/feature-index.json`);
      assert.ok(!seen.has(entry), `${entry} 同时对应 ${seen.get(entry)} 和 ${item.ep}`);
      seen.set(entry, item.ep);
    }
  }
  // 设置菜单里的弹窗都要有挂链接的位置
  for (const entry of seen.keys()) if (!entry.startsWith('#btn-') || entry === '#btn-theme') assert.ok(ui.DIALOG_HEADS[entry], `${entry} 没有登记弹窗标题行`);
  const live = guides.entryGuides();
  // 已发布篇目的入口都挂上「使用指南」，未发布的不挂
  const expectLive = DATA.items.filter(item => item.status === 'published').flatMap(item => item.entries).sort();
  assert.deepEqual([...live.keys()].sort(), expectLive);
  assert.ok(live.size >= 4);
  assert.equal(live.get('#btn-company-ppt').ep, 'E11');
});

test('底栏按钮：与「问问 Hub」同一套胶囊，带展开状态和悬停说明；清单为空时不出按钮', () => {
  const html = ui.guideButtonHtml({ open: false });
  assert.match(html, /^<button type="button" class="strip-guide" data-hub-guide aria-haspopup="dialog" aria-controls="hub-guide-panel" aria-expanded="false"/);
  assert.match(html, /<span class="strip-guide-label">新手指引<\/span><\/button>$/);
  assert.ok(html.includes(`title="${ui.BUTTON_TITLE}"`));
  assert.match(ui.guideButtonHtml({ open: true }), /aria-expanded="true"/);
  assert.equal(ui.guideButtonHtml({ groups: [] }), '');
});

test('弹窗渲染：标题、一句话提示、四个分组页签；已发布的有「去看看」，没发的写「即将上线」；文字转义', () => {
  const groups = guides.guideGroups();
  const html = ui.panelHtml(groups, 'start');
  assert.ok(html.includes('<strong>新手指引</strong>') && html.includes('第一次用？按顺序看这几篇就能上手'));
  assert.equal((html.match(/data-hg-tab="/g) || []).length, 4);
  assert.equal((html.match(/class="hg-row"/g) || []).length, DATA.items.length);
  const nPublished = DATA.items.filter(item => item.status === 'published').length;
  assert.equal((html.match(/data-hg-open="/g) || []).length, nPublished);
  assert.equal((html.match(/即将上线/g) || []).length, DATA.items.length - nPublished);
  assert.equal((html.match(/data-hg-list="[a-z]+" hidden/g) || []).length, 3, '只显示当前分组');
  const evil = ui.panelHtml([{ id: 'x', name: '<b>', hint: '', items: [{ ep: 'E99', title: '<img src=x>', learn: '"', href: '' }] }], 'x');
  assert.ok(!evil.includes('<img src=x>') && evil.includes('&lt;img src=x&gt;'));
});

test('点「去看看」：只把白名单链接交给 openExternal；不在白名单不调用；打不开给原因', async () => {
  const opened = [];
  const shell = { openExternal: async url => { opened.push(url); } };
  const href = guides.entryGuides().get('#btn-company-ppt').href;
  assert.deepEqual(await ui.openGuide(href, shell), { ok: true });
  assert.deepEqual(opened, [href]);
  const bad = await ui.openGuide('https://example.com/x', shell);
  assert.equal(bad.ok, false); assert.equal(opened.length, 1);
  assert.equal((await ui.openGuide(`${href}#x`, shell)).ok, false);
  assert.equal((await ui.openGuide(href.replace('https://', 'https://user@'), shell)).ok, false);
  assert.equal(opened.length, 1, '不合格的链接一律不交给系统浏览器');
  // 交给 openExternal 的是规范化后的地址（URL 解析器的 href），不是调用方给的原串
  const original = ui.openGuide.toString();
  assert.match(original, /const url = guides\.normalizeGuideUrl\(href\);[\s\S]*shell\.openExternal\(url\)/);
  const failed = await ui.openGuide(href, { openExternal: async () => { throw new Error('没有默认浏览器'); } });
  assert.deepEqual(failed, { ok: false, error: '没有默认浏览器' });
  assert.equal((await ui.openGuide(href, null)).ok, false);
});

test('接线：底栏「新手指引」在「问问 Hub」左边；最窄档与公司版保留图标；与问问 Hub、用户群、分享、释放面板互斥', () => {
  assert.match(read('renderer/session-list-renderer.js'), /\$\{guideBlogsUi\.guideButtonHtml\(\)\}\$\{helpAskUi\.helpAskButtonHtml\(\)\}/);
  assert.match(read('renderer/status-footer-layout.js'), /:is\(\.strip-update,\.strip-guide,\.strip-help-ask,/);
  assert.match(read('renderer/styles/hw-float.css'), /\[data-density='minimal'\] #sidebar-strip :is\(\.strip-guide, \.strip-help-ask,/);
  assert.match(read('renderer/styles/footer-b.css'), /:is\(\.strip-guide-label, \.strip-help-ask-label,/);
  const renderer = read('renderer/renderer.js');
  assert.match(renderer, /window\.__hubGuide = require\('\.\/guide-blogs-ui\.js'\)\.attachGuideBlogs\(\{ document, shell,/);
  assert.match(renderer, /window\.__hubGuide = [\s\S]{0,200}window\.__hubUserGroupsPanel\?\.close\?\.\(\); window\.__hubShare\?\.close\?\.\(\); window\.__hubHelpAsk\?\.close\?\.\(\);/);
  // 用户群、分享、问问 Hub、磁盘释放面板打开时都收起新手指引
  assert.equal((renderer.match(/window\.__hubGuide\?\.close\?\.\(\)/g) || []).length, 4);
  assert.match(renderer, /attachHelpAsk\(\{ document, ipcRenderer, onOpen: \(\) => window\.__hubGuide\?\.close\?\.\(\) \}\)/);
  assert.match(read('renderer/help-ask-ui.js'), /function open\(\) \{\r?\n[^\n]*\n\s+if \(!state\.open\) \{ try \{ onOpen\?\.\(\); \} catch \{\} \}/);
});

test('统一包：公开版也带新手指引三件（公开版泄露规则的检查在 unit-20261210-guide-blogs-public-rules，只在完整仓库跑）', () => {
  for (const file of ['core/guide-blogs.json', 'core/guide-blogs.js', 'renderer/guide-blogs-ui.js']) assert.ok(fs.existsSync(path.join(ROOT, file)), file);
});
