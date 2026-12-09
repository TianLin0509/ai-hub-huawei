'use strict';
// 超级技能与办公插件广场真实界面验收（2026-12-09）：隔离公司版 Hub + 独立 CDP，鼠标键盘操作。
//   主进程走真实 skill-plaza 处理器（临时 HOME 下自造员工助手技能 + Claude 目录，CodeAgent 不装）；
//   全公司官方市场的三个接口（概览 / 搜索 / 安装）在界面层用固定假数据接管——真实连通在绿区真机冒烟里单独验。
// 覆盖：首屏 6 大场景与新人必装包、切「行政与日常办公」「写代码与审代码」、搜索长尾技能 + 搜全公司 + 一键安装进行中反馈。
// 用法：node tests/e2e-super-skill-plaza-cdp.js [输出目录]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const repo = path.resolve(__dirname, '..');
const out = path.resolve(process.argv.slice(2).find(a => !a.startsWith('--')) || 'artifacts/super-skill-plaza-cdp');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });

const CLOUD_OVERVIEW = { enabled: true, stats: { assetCount: 42841, userCount: 157495, downloadCount: 22654792, statDate: '2026-12-08' }, items: [
  { id: 'cloud:skill:sophiex-code-reviewer', source: 'cloud', kind: 'skill', cloudKind: 'skill', cloudId: 'sophiex-code-reviewer', name: 'sophiex-code-reviewer', description: '5 步系统化风险检视', use: 'ok', downloads: 166142, scene: 'dev', deps: [], installedIn: [] },
] };
const CLOUD_SEARCH = { enabled: true, total: 122, items: [
  { id: 'cloud:skill:3ms-blog-ops', source: 'cloud', kind: 'skill', cloudKind: 'skill', cloudId: '3ms-blog-ops', name: '3ms-blog-ops', description: '3MS 博客与文档库完整操作工具集（纯 API，无浏览器依赖）', use: 'ok', downloads: 571, scene: 'knowledge', deps: [], installedIn: [] },
  { id: 'cloud:skill:3ms-zero-reply-answer', source: 'cloud', kind: 'skill', cloudKind: 'skill', cloudId: '3ms-zero-reply-answer', name: '3ms-zero-reply-answer', description: '帮你找出 3MS 上零回复的提问并起草回答', use: 'ok', scene: 'knowledge', deps: [], installedIn: [] },
] };

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-super-plaza-')), dataDir = path.join(root, 'data'), home = path.join(root, 'home');
  fs.mkdirSync(dataDir); fs.mkdirSync(path.join(home, '.claude', 'skills'), { recursive: true });
  const skill = (dir, name, description, body = '') => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`); };
  const wc = path.join(home, '.config', 'weclaw', 'opencode', 'skills');
  skill(path.join(wc, 'ppt'), 'ppt', '端到端生成演示文稿', '按提纲出 PPT。');
  skill(path.join(wc, 'docx'), 'docx', 'Word 文档读写与生成');
  skill(path.join(wc, 'etravel'), 'etravel', '差旅预订');
  skill(path.join(wc, 'weclaw-meeting-wenote'), 'weclaw-meeting-wenote', '会议纪要整理', '运行 weclaw-cli meeting list 取会议。');
  skill(path.join(home, '.claude', 'skills', 'xlsx'), 'xlsx', 'Excel 表格处理');
  const result = { passed: false, testRoot: root, checks: [], shots: [] };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'super-skill-plaza', extraEnv: {
      CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_SKILL_PLAZA_WECLAW: '1', AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'no-codeagent'),
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0',
      ...(process.env.NODE_PATH ? { NODE_PATH: process.env.NODE_PATH } : {}),
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
    } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, ms = 40000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await c.eval(`(()=>{try{return !!(${expr})}catch{return false}})()`).catch(() => false)) return; await _waitMs(150); } throw Error('Timeout: ' + expr); };
    const click = async selector => {
      const point = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      if (!point) throw Error('找不到 ' + selector);
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
    };
    const shot = async name => { await _waitMs(350); const s = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(out, name + '.png'); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); result.shots.push(f); };
    const text = sel => c.eval(`(document.querySelector(${JSON.stringify(sel)})||{}).textContent||''`);
    await until(`document.getElementById('btn-community')`);
    // 官方市场三个接口用固定假数据接管（安装模拟 3 秒，看进行中反馈）；社区统计接口给最小可用数据
    await c.eval(`(()=>{const { ipcRenderer } = require('electron');const orig=ipcRenderer.invoke.bind(ipcRenderer);
      const OV=${JSON.stringify(CLOUD_OVERVIEW)}, SR=${JSON.stringify(CLOUD_SEARCH)};
      window.__cloudCalls=[];
      ipcRenderer.invoke=(ch,...a)=>{
        if(ch==='skill-plaza:cloud-overview'){window.__cloudCalls.push(ch);return new Promise(r=>setTimeout(()=>r({ok:true,data:OV}),600));}
        if(ch==='skill-plaza:cloud-search'){window.__cloudCalls.push(ch+':'+(a[0]&&a[0].query));return new Promise(r=>setTimeout(()=>r({ok:true,data:SR}),1200));}
        if(ch==='skill-plaza:cloud-install'){window.__cloudCalls.push(ch+':'+JSON.stringify(a[0]));return new Promise(r=>setTimeout(()=>r({ok:true,data:{installed:[{target:'claude'}],skipped:[]}}),6000));}
        if(String(ch).startsWith('skill-plaza:')||String(ch).startsWith('community-plaza:'))window.__plazaCalls=(window.__plazaCalls||[]).concat([ch]);
        if(ch==='community:get-settings')return Promise.resolve({ok:true,enabled:true});
        return orig(ch,...a);};return true;})()`);
    await c.eval(`document.getElementById('btn-community').click()`);
    await until(`document.querySelector('#community-page [data-cmy-sub="square"]')`);
    await click('#community-page [data-cmy-sub="square"]');
    await until(`document.querySelector('#community-page [data-sq-act="toggletips"]')`);
    await _waitMs(2500);
    const idle = await c.eval('({ plaza: window.__plazaCalls || [], cloud: window.__cloudCalls })');
    assert.deepEqual(idle.plaza, [], '进广场、没点 Skill 角时不读技能、不连官方市场');
    result.checks.push('怠速：进入广场 2.5 秒、未点开 Skill 角，技能与官方市场接口调用 0 次');
    await click('#community-page [data-sq-act="toggletips"]');
    await until(`document.querySelector('.sq-tips-pop .sq-sk-rail .sq-sk-scene')`);
    await until(`/4\\.2 万\\+/.test(document.querySelector('.sq-tips-pop .sq-sk-headline')?.textContent||'')`);
    const scenes = await c.eval(`[...document.querySelectorAll('.sq-tips-pop .sq-sk-scene .sq-sk-scene-lb')].map(e=>e.textContent)`);
    assert.deepEqual(scenes, ['新人必装', '行政与日常办公', '写代码与审代码', '查内网知识与排障', '无线与专业领域', '官方连接器与工具', '我已装的']);
    const cards = await c.eval(`document.querySelectorAll('.sq-tips-pop .sq-sk-card').length`);
    assert.ok(cards >= 6 && cards <= 12, `新人必装 ${cards} 张`);
    const pack = await text('.sq-tips-pop .sq-sk-pack');
    assert.match(pack, /一键装齐新人必装（\d+ 款）/);
    // 同名多源合并：员工助手的 ppt 只出现一张卡
    const pptCards = await c.eval(`[...document.querySelectorAll('.sq-tips-pop .sq-sk-card')].filter(e=>/PPT 速读与生成/.test(e.textContent)).length`);
    assert.equal(pptCards, 1);
    result.checks.push(`首屏 6 大场景 + 我已装的；新人必装 ${cards} 张卡、「${pack.trim().slice(0, 30)}」；ppt 多源合并为 1 张`);
    await shot('20261209-m33-plaza-1-newcomer');
    await click('.sq-tips-pop [data-sq-skscene="office"]');
    await until(`/行政与日常办公/.test(document.querySelector('.sq-tips-pop .sq-sk-scene-hd')?.textContent||'')`);
    const officeCards = await c.eval(`document.querySelectorAll('.sq-tips-pop .sq-sk-card').length`);
    assert.ok(officeCards > 0 && officeCards <= 12);
    const more = await c.eval(`document.querySelector('.sq-tips-pop [data-sq-act="skmore"]')?.textContent||''`);
    result.checks.push(`行政与日常办公：首屏 ${officeCards} 张${more ? `，${more}` : ''}`);
    await shot('20261209-m33-plaza-2-office');
    await click('.sq-tips-pop [data-sq-skscene="dev"]');
    await until(`/写代码与审代码/.test(document.querySelector('.sq-tips-pop .sq-sk-scene-hd')?.textContent||'')`);
    const devHot = await text('.sq-tips-pop .sq-sk-pane');
    assert.match(devHot, /🔥 [\d.]+w 下载/);
    assert.match(devHot, /公司认证/);
    result.checks.push('写代码与审代码：带真实下载量与公司认证标签');
    await shot('20261209-m33-plaza-3-dev');
    // 搜长尾：本地没有 → 回车搜全公司 → 一键安装进行中反馈
    await click('.sq-tips-pop .sq-sk-search');
    await c.send('Input.insertText', { text: '3ms' });
    await until(`document.querySelector('.sq-tips-pop .sq-sk-pane [data-sq-act="skcloudsearch"]') || /本机与精选/.test(document.querySelector('.sq-tips-pop .sq-sk-pane')?.textContent||'')`);
    await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await until(`/正在搜全公司官方市场/.test(document.querySelector('.sq-tips-pop .sq-sk-pane')?.textContent||'')`, 5000);
    await until(`/全公司官方市场.*找到约/.test(document.querySelector('.sq-tips-pop .sq-sk-pane')?.textContent||'')`);
    assert.ok((await c.eval('window.__cloudCalls')).includes('skill-plaza:cloud-search:3ms'));
    await click('.sq-tips-pop [data-sq-skillid="cloud:skill:3ms-zero-reply-answer"][data-sq-skillact="install"]');
    await until(`/安装中… \\d+s/.test(document.querySelector('.sq-tips-pop [data-sq-skcard="cloud:skill:3ms-zero-reply-answer"]')?.textContent||'')`, 3000);
    await shot('20261209-m33-plaza-4-search-installing');
    await _waitMs(1000);
    const busyTxt = await text('.sq-tips-pop [data-sq-skcard="cloud:skill:3ms-zero-reply-answer"] [data-sq-busytxt]');
    assert.match(busyTxt, /安装中… [1-9]s/, '进行中按钮每秒走字');
    result.checks.push(`搜索「3ms」→ 回车搜全公司 → 点一键安装，按钮立即变「${busyTxt}」`);
    await until(`!document.querySelector('.sq-tips-pop [data-sq-busytxt]')`, 15000);
    const call = (await c.eval('window.__cloudCalls')).find(x => x.startsWith('skill-plaza:cloud-install:'));
    assert.match(call, /"kind":"skill","id":"3ms-zero-reply-answer"/);
    result.checks.push('安装请求只带白名单字段（kind/id），完成后按钮恢复');
    // 技能广场整页视图：场景分类
    await c.eval(`window.__skillPlazaShow && window.__skillPlazaShow()`);
    await until(`document.querySelector('#skill-plaza-page .spz-card')`);
    const spzCats = await c.eval(`[...document.querySelectorAll('#skill-plaza-page .spz-cat span')].map(e=>e.textContent)`);
    assert.ok(spzCats.includes('🌟 新人必装') && spzCats.includes('🔌 官方连接器与工具'));
    result.checks.push('技能广场整页：左侧分类已换成 6 大用户场景');
    await shot('20261209-m33-plaza-5-page-view');
    result.passed = true;
  } catch (error) {
    result.error = String(error && error.stack || error);
    try { if (c) { const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, '20261209-m33-plaza-fail.png'), Buffer.from(s.data, 'base64')); } } catch { /* 截图失败不影响报错 */ }
  } finally {
    if (hub) result.teardown = await gracefulQuit(hub);
    if (c) await c.close().catch(() => {});
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 临时目录清理失败不影响结论 */ }
    fs.writeFileSync(path.join(out, '20261209-m33-plaza-e2e-result.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify({ passed: result.passed, checks: result.checks, error: result.error, shots: result.shots }, null, 2));
    process.exit(result.passed ? 0 : 1);
  }
})();
