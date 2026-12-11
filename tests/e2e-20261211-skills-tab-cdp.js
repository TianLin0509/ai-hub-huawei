'use strict';
// 左栏「技能」Tab 真实界面验收（B15，2026-12-11）：隔离公司版 Hub + 独立 CDP，鼠标点击。
//   主进程走真实 skill-plaza / community-plaza 处理器（临时 HOME 下自造员工助手技能 + Claude 目录 + CodeAgent 专家清单）；
//   全公司官方市场三个接口在界面层用固定假数据接管（真实连通在绿区真机冒烟里单独验），安装第一次故意失败看「重试」。
// 覆盖：左栏位置（规则下方、Beta 上方）、首屏一屏、点下去立即有反馈、详情抽屉、安装失败→重试→成功、CodeAgent 专家来源、社区 Skill 角照常在。
// 用法：node tests/e2e-20261211-skills-tab-cdp.js [输出目录] [--probe-only]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const repo = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const out = path.resolve(args.find(a => !a.startsWith('--')) || 'artifacts/skills-tab-cdp');
const probeOnly = args.includes('--probe-only');
const W = Number((args.find(a => a.startsWith('--w=')) || '').slice(4)) || 1440;
const H = Number((args.find(a => a.startsWith('--h=')) || '').slice(4)) || 900;
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });

const CLOUD_OVERVIEW = { enabled: true, stats: { assetCount: 42841, userCount: 157495, downloadCount: 22654792, statDate: '2026-12-08' }, items: [
  { id: 'cloud:skill:sophiex-code-reviewer', source: 'cloud', kind: 'skill', cloudKind: 'skill', cloudId: 'sophiex-code-reviewer', name: 'sophiex-code-reviewer', description: '5 步系统化风险检视', use: 'ok', downloads: 166142, scene: 'dev', deps: [], installedIn: [] },
] };
const CLOUD_SEARCH = { enabled: true, total: 122, items: [
  { id: 'cloud:skill:3ms-blog-ops', source: 'cloud', kind: 'skill', cloudKind: 'skill', cloudId: '3ms-blog-ops', name: '3ms-blog-ops', description: '3MS 博客与文档库完整操作工具集（纯 API，无浏览器依赖）', use: 'ok', downloads: 571, scene: 'knowledge', deps: [], installedIn: [] },
] };

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-skills-tab-')), dataDir = path.join(root, 'data'), home = path.join(root, 'home');
  fs.mkdirSync(dataDir); fs.mkdirSync(path.join(home, '.claude', 'skills'), { recursive: true });
  const skill = (dir, name, description, body = '') => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`); };
  const wc = path.join(home, '.config', 'weclaw', 'opencode', 'skills');
  skill(path.join(wc, 'ppt'), 'ppt', '端到端生成演示文稿', '按提纲出 PPT。');
  skill(path.join(wc, 'docx'), 'docx', 'Word 文档读写与生成');
  skill(path.join(wc, 'weclaw-meeting-wenote'), 'weclaw-meeting-wenote', '会议纪要整理', '运行 weclaw-cli meeting list 取会议。');
  skill(path.join(home, '.claude', 'skills', 'xlsx'), 'xlsx', 'Excel 表格处理');
  // CodeAgent 专家夹具：~/.cac/agents/*.md（格式按 Claude Code 子 Agent，自造内容）
  const cac = path.join(root, 'cac');
  const expert = (id, description, body) => { fs.mkdirSync(path.join(cac, 'agents'), { recursive: true }); fs.writeFileSync(path.join(cac, 'agents', id + '.md'), `---
name: ${id}
description: ${description}
---
${body}
`); };
  expert('presentation-expert', '按提纲做汇报胶片，排版、配图、讲稿一起出', '你是演示文稿专家。');
  expert('code-refactor', '找出坏味道并给出分步重构方案', '你是代码重构专家。');
  const result = { passed: false, testRoot: root, checks: [], shots: [], probe: {} };
  let hub, c;
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'skills-tab', extraEnv: {
      CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_SKILL_PLAZA_WECLAW: '1', AI_HUB_CODEAGENT_CONFIG_DIR: cac,
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
      CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0',
      ...(process.env.NODE_PATH ? { NODE_PATH: process.env.NODE_PATH } : {}),
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
    } });
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, ms = 40000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await c.eval(`(()=>{try{return !!(${expr})}catch{return false}})()`).catch(() => false)) return; await _waitMs(150); } throw Error('Timeout: ' + expr); };
    const click = async selector => {
      const point = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      if (!point) throw Error('找不到 ' + selector);
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
    };
    const shot = async name => { await _waitMs(350); const s = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(out, name + '.png'); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); result.shots.push(f); };
    const check = (cond, text) => { assert.ok(cond, text); result.checks.push(text); };
    await until(`document.getElementById('btn-community') && document.querySelector('#scene-rail .rail-navigation')`);
    await _waitMs(1500);
    // 官方市场三个接口用固定假数据接管；第一次安装故意失败，看「重试」
    await c.eval(`(()=>{const { ipcRenderer } = require('electron');const orig=ipcRenderer.invoke.bind(ipcRenderer);
      const OV=${JSON.stringify(CLOUD_OVERVIEW)}, SR=${JSON.stringify(CLOUD_SEARCH)};
      window.__cloudCalls=[]; let installs=0;
      ipcRenderer.invoke=(ch,...a)=>{
        if(ch==='skill-plaza:cloud-overview'){window.__cloudCalls.push(ch);return new Promise(r=>setTimeout(()=>r({ok:true,data:OV}),600));}
        if(ch==='skill-plaza:cloud-search'){window.__cloudCalls.push(ch+':'+(a[0]&&a[0].query));return new Promise(r=>setTimeout(()=>r({ok:true,data:SR}),1200));}
        if(ch==='skill-plaza:cloud-install'){installs++;window.__cloudCalls.push(ch+':'+JSON.stringify(a[0]));
          if(installs===1)return new Promise(r=>setTimeout(()=>r({ok:false,error:'官方市场这次没连上（测试注入的失败）'}),2500));
          return new Promise(r=>setTimeout(()=>r({ok:true,data:{installed:[{target:'claude'}],skipped:[]}}),2500));}
        if(ch==='community:get-settings')return Promise.resolve({ok:true,enabled:true});
        return orig(ch,...a);};return true;})()`);
    // 左栏各入口的可见次序（屏幕上从上到下）
    const railOrder = () => c.eval(`(()=>{const list=document.querySelector('#scene-rail .rail-navigation');
      return [...list.children].filter(e=>{const r=e.getBoundingClientRect();return r.height>0&&getComputedStyle(e).display!=='none'&&!e.hidden;})
        .map(e=>({id:e.id||e.className,label:(e.querySelector('.btn-label')||e).textContent.trim().slice(0,12),y:Math.round(e.getBoundingClientRect().top)}))
        .sort((a,b)=>a.y-b.y);})()`);
    result.probe.railBefore = await railOrder();
    await shot('01-rail');
    if (probeOnly) {
      // 现状探查：直接调出现有技能广场页与社区 Skill 角
      await c.eval(`document.getElementById('btn-skill-plaza').click()`);
      await until(`document.querySelector('#skill-plaza-page .spz-card')`, 30000);
      await _waitMs(1500);
      await shot('02-plaza-now');
      result.probe.plazaSide = await c.eval(`[...document.querySelectorAll('#skill-plaza-page .spz-cat, #skill-plaza-page .spz-src')].map(e=>e.textContent.trim())`);
      result.probe.plazaScroll = await c.eval(`(()=>{const p=document.getElementById('skill-plaza-page');return {sh:p.scrollHeight,ch:p.clientHeight,rect:p.getBoundingClientRect().toJSON()}})()`);
      await click('#skill-plaza-page .spz-card');
      await _waitMs(1200);
      await shot('03-plaza-detail-now');
      await c.eval(`document.getElementById('btn-community').click()`);
      await until(`document.querySelector('#community-page [data-cmy-sub="square"]')`);
      await click('#community-page [data-cmy-sub="square"]');
      await until(`document.querySelector('#community-page [data-sq-act="toggletips"]')`);
      await click('#community-page [data-sq-act="toggletips"]');
      await until(`document.querySelector('.sq-tips-pop .sq-sk-card')`, 30000);
      await _waitMs(1500);
      await shot('04-corner-now');
      result.passed = true;
      return;
    }
    // ---- 1. 左栏位置：规则下方、Beta 上方
    const rail = await railOrder();
    result.probe.rail = rail;
    const ids = rail.map(r => r.id);
    const iSkill = ids.indexOf('btn-skill-plaza'), iRules = ids.indexOf('rail-group-rules');
    const iBeta = ids.findIndex(id => /rail-beta-label/.test(id));
    check(iSkill > -1, '左栏有「技能」一级入口');
    check(iRules > -1 && iSkill === iRules + 1, `「技能」紧跟在「规则」下方（规则第 ${iRules + 1} 个，技能第 ${iSkill + 1} 个）`);
    check(iBeta === -1 || iSkill < iBeta, '「技能」在 Beta 区上方');
    const label = await c.eval(`document.querySelector('#btn-skill-plaza .btn-label').textContent.trim()`);
    check(label === '技能', '入口文字是「技能」');
    // ---- 2. 点下去立即有反馈，首屏就有技能（不用先配置）
    await click('#btn-skill-plaza');
    await until(`document.getElementById('skill-plaza-page') && !document.getElementById('skill-plaza-page').hidden`, 3000);
    const firstFrame = await c.eval(`(()=>{const p=document.getElementById('skill-plaza-page');return {cards:p.querySelectorAll('.spz-card').length, loading:/扫描/.test(p.textContent), active:document.getElementById('btn-skill-plaza').classList.contains('cw-current')||document.getElementById('btn-skill-plaza').classList.contains('active')}})()`);
    check(firstFrame.cards > 0 || firstFrame.loading, '点「技能」立即出页面：有卡片或「正在扫描」，不空白');
    await until(`document.querySelectorAll('#skill-plaza-page .spz-card').length >= 3`, 30000);
    await _waitMs(1500);
    check(await c.eval(`document.getElementById('btn-skill-plaza').classList.contains('cw-current')`), '左栏「技能」高亮为当前页');
    const geo = await c.eval(`(()=>{const p=document.getElementById('skill-plaza-page');const r=p.getBoundingClientRect();
      const inner=[...p.querySelectorAll('*')].filter(e=>e.scrollHeight>e.clientHeight+2&&/(auto|scroll)/.test(getComputedStyle(e).overflowY)).map(e=>e.className);
      return {w:r.width,h:r.height,sh:p.scrollHeight,ch:p.clientHeight,inner}})()`);
    result.probe.geo = geo;
    check(geo.sh <= geo.ch + 1, `技能页整页不出纵向滚动（${geo.sh}/${geo.ch}）`);
    await shot('02-skills-first-screen');
    // ---- 3. 来源里有 CodeAgent 专家（临时 HOME 下没装 CodeAgent：来源说明一行，不报错）
    const srcs = await c.eval(`[...document.querySelectorAll('#skill-plaza-page .spz-src span')].map(e=>e.textContent)`);
    result.probe.sources = srcs;
    check(srcs.includes('CodeAgent 专家'), '来源里有「CodeAgent 专家」');
    const typeSearch = text => c.eval(`(()=>{const s=document.querySelector('#skill-plaza-page .spz-search');s.value=${JSON.stringify(text)};s.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await c.eval(`document.querySelector('#skill-plaza-page [data-cat="all"]').click()`);
    await typeSearch('演示文稿');
    await until(`document.querySelector('#skill-plaza-page .spz-card[data-id="cae:presentation-expert"]')`, 5000);
    await click('#skill-plaza-page .spz-card[data-id="cae:presentation-expert"]');
    await until(`/演示文稿专家/.test(document.querySelector('#skill-plaza-page .spz-drawer')?.textContent||'')`, 3000);
    const expertDrawer = await c.eval(`document.querySelector('#skill-plaza-page .spz-drawer').textContent`);
    check(/CodeAgent 自带/.test(expertDrawer) && /子 Agent/.test(expertDrawer), 'CodeAgent 专家详情：说明自带、装到别家的去向');
    await shot('03b-expert-detail');
    await c.eval(`document.querySelector('#skill-plaza-page [data-spz="close-detail"]').click()`);
    await typeSearch('');
    await c.eval(`document.querySelector('#skill-plaza-page [data-cat="newcomer"]').click()`);
    // ---- 4. 详情抽屉
    await click('#skill-plaza-page .spz-card');
    await until(`!document.querySelector('#skill-plaza-page .spz-drawer').hidden`, 3000);
    await _waitMs(800);
    await shot('03-skills-detail');
    check(true, '点卡片从右侧滑出详情');
    await c.eval(`document.querySelector('#skill-plaza-page [data-spz="close-detail"]').click()`);
    // ---- 5. 搜全公司官方市场 + 安装失败→重试→成功
    await c.eval(`(()=>{const s=document.querySelector('#skill-plaza-page .spz-search');s.value='3ms';s.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await until(`document.querySelector('#skill-plaza-page [data-spz="cloud-search"]')`, 5000);
    await click('#skill-plaza-page [data-spz="cloud-search"]');
    await until(`/已用 \\d+ 秒|正在搜/.test(document.querySelector('#skill-plaza-page').textContent)`, 2000);
    check(true, '点「搜全公司」立即显示「正在搜…已用 X 秒」');
    await until(`document.querySelector('#skill-plaza-page .spz-card[data-id="cloud:skill:3ms-blog-ops"]')`, 10000);
    await click('#skill-plaza-page .spz-card[data-id="cloud:skill:3ms-blog-ops"] [data-spz="import"]');
    await until(`/安装中|请稍候/.test(document.querySelector('#skill-plaza-page .spz-card[data-id="cloud:skill:3ms-blog-ops"] [data-spz]').textContent)`, 1500);
    check(true, '点「一键安装」按钮立即变「安装中…」');
    await _waitMs(900);
    await shot('04-install-busy');
    await until(`/重试/.test(document.querySelector('#skill-plaza-page').textContent)`, 8000);
    await shot('05-install-failed-retry');
    check(true, '安装失败：就地一行原因 + 「重试」按钮');
    await click('#skill-plaza-page [data-spz="retry"]');
    await until(`/已安装|已导入|已完成/.test(document.querySelector('#skill-plaza-page').textContent) || /已安装/.test(document.body.textContent)`, 10000);
    await shot('06-install-retry-ok');
    check(true, '点「重试」后安装成功');
    // ---- 6. 「分享技能」直达社区 Skill 角的分享面板；Skill 角照常在
    check(await c.eval(`!document.querySelector('#skill-plaza-page [data-spz="share"]').hidden`), '技能页有「分享技能」');
    await click('#skill-plaza-page [data-spz="share"]');
    await until(`document.querySelector('#community-page [data-sq-act="closeshare"]')`, 15000);
    check(await c.eval(`document.getElementById('skill-plaza-page').hidden`), '切到社区时技能页自己收起');
    await shot('07-share-in-skill-corner');
    check(true, '点「分享技能」直达社区 Skill 角的分享面板');
    check(await c.eval(`!!document.querySelector('#community-page [data-sq-act="toggletips"]')`), '社区广场的「公司 Skill 角」入口照常保留');
    result.passed = true;
  } catch (error) {
    result.error = String(error && error.stack || error);
    try { const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, 'zz-fail.png'), Buffer.from(s.data, 'base64')); } catch {}
  } finally {
    try { if (hub) await gracefulQuit(hub); } catch {}
    fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify({ passed: result.passed, checks: result.checks.length, error: result.error ? result.error.split('\n')[0] : undefined, out }, null, 0));
    process.exitCode = result.passed ? 0 : 1;
  }
})();
