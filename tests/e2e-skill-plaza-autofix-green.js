'use strict';
// 技能市场 12-21 改版真机验收：已安装的 HUB-H 程序 + 本分支代码（经 tests/e2e-isolated-hub.js 当驱动用），无头、CDP 鼠标点选。
// 走主进程真实处理器，技能是临时 HOME 下自造的员工助手技能目录（不连模型、不借号、不联网）：
//   ① 卡片上的适用 Agent 是各家真实图标（不再是 CA / CC / D / CX 字母），悬停写「可用于 全名」，图标真的画出来；
//   ② 原来要「预览改写」的技能（用到 weclaw-cli / file 交付块）：卡片上直接点「导入」→ 后台自动转换并装好，
//      全程不出预览表、不出勾选框；装进 Claude 与 CodeAgent 两处，带 _origin.json，头字段已规范化并附迁移说明。
// 截图 1440×900，另存到 %USERPROFILE%\green-work\shots-20261221-skill-plaza（或 SKILL_PLAZA_SHOTS_DIR）。
//   node tests/e2e-skill-plaza-autofix-green.js --exe <AI Hub Community.exe> --entry <app dir> --port 19700 --root-file <f>
const fs = require('fs'), path = require('path'), os = require('os');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

delete process.env.ELECTRON_RUN_AS_NODE;
const argv = process.argv.slice(2);
const arg = (name, dflt = null) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const exe = arg('--exe'), port = Number(arg('--port', '19700'));
// 用户名超过 8 个字符时 TEMP 是短文件名写法（如 ABCDEF~1），安装器会因字面路径与真实路径不一致拒装。
// 测试根放在隔离启动器认可的 e2e 专用根 ~/.hub-e2e-tmp（用户目录是长名写法，字面与真实路径一致）
const e2eRoot = process.env.HUB_E2E_ROOT || path.join(os.homedir(), '.hub-e2e-tmp');
fs.mkdirSync(e2eRoot, { recursive: true });
const root = fs.mkdtempSync(path.join(e2eRoot, 'hubsess-skillfix-'));
if (arg('--root-file')) fs.writeFileSync(arg('--root-file'), root);
const out = path.join(root, 'out'), dataDir = path.join(root, 'data'), home = path.join(root, 'home');
const keep = process.env.SKILL_PLAZA_SHOTS_DIR || path.join(os.homedir(), 'green-work', 'shots-20261221-skill-plaza');
for (const d of [out, dataDir, home, keep]) fs.mkdirSync(d, { recursive: true });
const j = JSON.stringify, sleep = ms => new Promise(r => setTimeout(r, ms));
const report = { case: 'skill-plaza-autofix-green', startedAt: new Date().toISOString(), checks: [], screenshots: [], kept: [], pids: [], passed: false };
const save = () => { try { fs.writeFileSync(path.join(out, 'report.json'), j(report, null, 1)); } catch {} };
const check = (name, ok, detail) => { report.checks.push({ name, ok: !!ok, ...(detail !== undefined ? { detail } : {}) }); save(); return !!ok; };

// 自造夹具：员工助手技能三个（直接用 / 原来要「预览改写」/ 交员工助手执行）；Claude、CodeAgent 两个目标在（只有空目录，没有任何账号文件）。
const skill = (dir, name, description, body = '') => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`); };
const wc = path.join(home, '.config', 'weclaw', 'opencode', 'skills');
skill(path.join(wc, 'demo-doc-proof'), 'demo-doc-proof', 'Word 文档校对，检查错别字并输出报告', '按段落检查。');
skill(path.join(wc, 'demo-meeting-notes'), 'demo-meeting-notes', '会议纪要与逐字稿整理',
  '运行 weclaw-cli meeting list 取会议，再用 welink-cli 发到群里。\n\n整理完输出：\n\n```file\n纪要.docx\n```');
skill(path.join(wc, 'demo-ask-user'), 'demo-ask-user', '填表前逐项确认', '缺信息时调用 ask_user_question 工具确认。');
skill(path.join(wc, 'skill-todo-worker'), 'skill-todo-worker', '待办执行助手', '在员工助手里执行待办。');
fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
fs.mkdirSync(path.join(home, '.cac'), { recursive: true });

let hub = null, c = null;
(async () => {
  try {
    hub = await launchIsolatedHub({ dataDir, port, windowMode: 'hidden', label: 'skill-autofix-green', executablePath: exe,
      entryPath: arg('--entry') || path.resolve(__dirname, '..'), cwd: path.dirname(exe), extraEnv: {
        CLAUDE_HUB_HOME_DIR: home, AI_HUB_CODEAGENT_CONFIG_DIR: path.join(home, '.cac'), AI_HUB_CODEAGENT_SERVE: '0',
        CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
        AI_HUB_UPDATE_SOURCES: j([{ id: 'none', name: '测试不更新', manifest: 'http://127.0.0.1:9/latest.json', files: 'http://127.0.0.1:9/v{version}/' }]),
        DEEPSEEK_API_KEY: '', CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0',
        CLAUDE_HUB_EGRESS_FIXTURE: j({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }) } });
    report.pids.push(hub.pid); save();
    for (let i = 0; !c; i++) {
      try { c = await connectFirstPage(hub, t => /index\.html/.test(t.url), { waitMainMs: 15000 }); } catch (e) { if (i >= 8) throw e; await sleep(3000); }
    }
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await c.eval(`(()=>{try{return !!(${expr})}catch{return false}})()`).catch(() => false)) return true; await sleep(200); } throw Error('等待超时：' + expr.slice(0, 160)); };
    const click = async selector => {
      const point = await c.eval(`(()=>{const e=document.querySelector(${j(selector)});if(!e)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      if (!point) throw Error('找不到 ' + selector);
      report.lastClick = await c.eval(`(()=>{const e=document.elementFromPoint(${point.x},${point.y});return e?(e.tagName+'.'+e.className+' '+(e.dataset&&e.dataset.spz||'')+' '+e.textContent.trim().slice(0,30)):'none'})()`).catch(() => 'n/a');
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
    };
    const shot = async name => {
      await sleep(300);
      const file = path.join(out, '20261221-skill-plaza-' + name + '.png');
      const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(file, Buffer.from(s.data, 'base64')); report.screenshots.push(file);
      const k = path.join(keep, path.basename(file)); fs.copyFileSync(file, k); report.kept.push(k);
      const jp = await c.send('Page.captureScreenshot', { format: 'jpeg', quality: 82 }); fs.writeFileSync(k.replace(/\.png$/, '.jpg'), Buffer.from(jp.data, 'base64')); report.kept.push(k.replace(/\.png$/, '.jpg'));
      save();
    };
    const W = 'weclaw:', card = n => `#skill-plaza-page .spz-card[data-id="${n}"]`;
    // 打开技能页（「广场」在规则组里，悬停展开后再点）
    await until(`!!document.getElementById('btn-skill-plaza') && typeof window.__skillPlazaShow==='function'`, 60000);
    await c.eval(`document.getElementById('btn-rail-group-rules')?.dispatchEvent(new MouseEvent('mouseenter',{bubbles:true}))`);
    await sleep(300);
    const visible = await c.eval(`(()=>{const b=document.getElementById('btn-skill-plaza');return b.offsetWidth>0&&!b.closest('[hidden]')})()`);
    if (visible) await click('#btn-skill-plaza'); else await c.eval(`document.getElementById('btn-skill-plaza').click()`);
    // 新版布局一页 9 张、按热度排，自造的员工助手技能不一定在第一页：分档从主进程清单读，卡片用搜索框找出来
    const uses = await c.eval(`require('electron').ipcRenderer.invoke('skill-plaza:list',{}).then(r=>Object.fromEntries(((r&&r.data&&r.data.items)||[]).map(i=>[i.id,i.use])))`);
    await c.eval(`(()=>{const s=document.querySelector('#skill-plaza-page .spz-search');s.value='demo';s.dispatchEvent(new Event('input',{bubbles:true}))})()`);
    await until(`!!document.querySelector('${card(W + 'demo-meeting-notes')}')`, 60000);
    report.hubVersion = await c.eval('document.title').catch(() => null);
    report.uses = uses;
    check('真实扫描：员工助手三档都列出（原需改写的那个仍判为需转换）', uses[W + 'demo-doc-proof'] === 'ok' && uses[W + 'demo-meeting-notes'] === 'fix' && uses[W + 'skill-todo-worker'] === 'delegate', uses);

    check('全部能自动对应上的员工助手技能直接是「直接用」', uses[W + 'demo-ask-user'] === 'ok', uses[W + 'demo-ask-user']);

    // ① 适用 Agent 图标
    const badges = await c.eval(`[...document.querySelectorAll('${card(W + 'demo-meeting-notes')} .spz-tool')].map(e=>({cls:e.className,title:e.getAttribute('title'),text:e.textContent.trim(),bg:getComputedStyle(e).backgroundImage}))`);
    report.badges = badges;
    check('卡片的适用 Agent 是图标、不是字母（CodeAgent、Claude Code 至少两枚）', badges.length >= 2 && badges.every(b => /ai-logo logo-/.test(b.cls) && !b.text && /ai-logos\//.test(b.bg)), badges);
    check('悬停提示写全名：可用于 CodeAgent / 可用于 Claude Code', ['可用于 CodeAgent', '可用于 Claude Code'].every(t => badges.some(b => b.title && b.title.startsWith(t))), badges.map(b => b.title));
    const drawn = await c.eval(`(async()=>{const out=[];for(const e of document.querySelectorAll('${card(W + 'demo-meeting-notes')} .spz-tool')){const u=/url\\("?([^")]+)"?\\)/.exec(getComputedStyle(e).backgroundImage)?.[1];const im=new Image();im.src=u;try{await im.decode()}catch{out.push('fail '+u);continue}out.push(im.naturalWidth>0?'ok '+u.split('/').pop():'empty')}return out})()`);
    report.drawn = drawn;
    check('图标真的画出来（CodeAgent 是新的彩色「A」）', drawn.length >= 2 && drawn.every(x => /^ok /.test(x)) && drawn.includes('ok codeagent.svg'), drawn);
    check('整页没有「预览改写」「需改写」「我知道导入后需要改写」字样', await c.eval(`!/预览改写|需改写|我知道导入后需要改写/.test(document.getElementById('skill-plaza-page').innerText)`));
    const btn = await c.eval(`(()=>{const b=document.querySelector('${card(W + 'demo-meeting-notes')} button[data-spz]');return b?{op:b.dataset.spz,text:b.textContent.trim()}:null})()`);
    check('原需改写的技能：卡片按钮直接是「导入」', btn?.op === 'import' && btn.text === '导入', btn);
    await shot('1-skill-page');

    // ② 卡片上直接点「导入」：不弹预览、不要确认，后台转换并装好
    let sawPreview = false;
    const watch = setInterval(() => { c.eval(`!!document.querySelector('#skill-plaza-page .spz-map, #skill-plaza-page [data-spz-ack]')`).then(v => { if (v) sawPreview = true; }).catch(() => {}); }, 150);
    // 诊断：记下页面发给主进程的导入与清单请求（发出、返回、耗时），看导入有没有收到、当时有没有重扫在跑
    await c.eval(`(()=>{const ipc=require('electron').ipcRenderer;if(ipc.__spzLog)return;const orig=ipc.invoke.bind(ipc),t0=Date.now();ipc.__spzLog=[];
      ipc.invoke=(ch,...a)=>{if(!/^skill-plaza:(import|list|cloud-install)$/.test(ch))return orig(ch,...a);const e={ch,at:Date.now()-t0};ipc.__spzLog.push(e);
        return orig(ch,...a).then(r=>{e.ms=Date.now()-t0-e.at;e.ret=JSON.stringify(r&&r.ok===false?r:{ok:r&&r.ok,installed:r&&r.data&&r.data.installed,skipped:r&&r.data&&r.data.skipped,pending:r&&r.data&&r.data.pending}).slice(0,160);return r},
          x=>{e.ms=Date.now()-t0-e.at;e.err=String(x&&x.message||x).slice(0,160);throw x})};})()`);
    report.beforeClick = await c.eval(`(()=>{const b=document.querySelector('${card(W + 'demo-meeting-notes')} button[data-spz="import"]');return b?{disabled:b.disabled,text:b.textContent.trim()}:null})()`);
    const t0 = Date.now();
    await click(`${card(W + 'demo-meeting-notes')} button[data-spz="import"]`);
    try { await until(`document.querySelector('${card(W + 'demo-meeting-notes')}')?.dataset.use==='installed'`, 60000); }
    catch (e) {
      // 报告里只有报错原文会带回来：把现场写进报错
      const page = await c.eval(`(()=>{const q=s=>document.querySelector(s);const cd=q('${card(W + 'demo-meeting-notes')}');return JSON.stringify({note:[...document.querySelectorAll('#skill-plaza-page .spz-note, #skill-plaza-page .spz-line, #skill-plaza-page .spz-bar')].map(e=>e.textContent.trim()).filter(Boolean).join(' | ').slice(0,300),card:cd?(cd.className+' use='+cd.dataset.use+' btn='+((cd.querySelector('button')||{}).textContent||'')):'gone',query:(q('#skill-plaza-page .spz-search')||{}).value})})()`).catch(x => 'eval failed ' + x.message);
      const disk = ['.claude/skills', '.cac/skills'].map(d => fs.existsSync(path.join(home, d, 'weclaw-demo-meeting-notes', 'SKILL.md')));
      const ipcLog = await c.eval(`JSON.stringify(require('electron').ipcRenderer.__spzLog||[])`).catch(x => 'n/a ' + x.message);
      throw new Error('点导入后 60 秒没变成已装；点前按钮：' + JSON.stringify(report.beforeClick) + '；点到：' + report.lastClick + '；页面：' + page
        + '；已写出 Claude/CodeAgent：' + disk.join('/') + '；请求记录：' + String(ipcLog).slice(0, 900)
        + '；主进程日志：' + (typeof hub.log === 'function' ? hub.log().filter(l => /skill-plaza|技能广场|导入|Worker|worker|Error|错误|uncaught/i.test(l)).slice(-12).join(' ‖ ').replace(/[A-Z]:\\Users\\[^\\\s]+/gi, '<home>').slice(0, 1200) : 'n/a'));
    }
    finally { clearInterval(watch); }
    report.installMs = Date.now() - t0;
    check('点「导入」后自动转换并装好，全程没出预览表和勾选框', !sawPreview, { installMs: report.installMs });
    const dirs = ['.claude/skills', '.cac/skills'].map(d => path.join(home, d, 'weclaw-demo-meeting-notes'));
    const files = dirs.map(d => ({ d: path.relative(home, d), skill: fs.existsSync(path.join(d, 'SKILL.md')), origin: fs.existsSync(path.join(d, '_origin.json')) }));
    report.files = files;
    check('装进 Claude Code 与 CodeAgent 两处，带 SKILL.md 和 _origin.json', files.every(f => f.skill && f.origin), files);
    const body = fs.existsSync(path.join(dirs[0], 'SKILL.md')) ? fs.readFileSync(path.join(dirs[0], 'SKILL.md'), 'utf8') : '';
    report.converted = { name: (/^name:\s*(.+)$/m.exec(body) || [])[1] || '', files: fs.readdirSync(dirs[0]).sort() };
    check('格式已自动转换：头字段改成 HUB-H 规范（名字 weclaw-demo-meeting-notes），并生成迁移说明 MIGRATION.md', report.converted.name.trim() === 'weclaw-demo-meeting-notes' && report.converted.files.includes('MIGRATION.md'), report.converted);
    report.importLine = await c.eval(`(document.querySelector('#skill-plaza-page .spz-note, #skill-plaza-page .spz-line')||{}).textContent||''`);
    await shot('2-imported');
    // ③ 详情：第一层一句话，逐条收进折叠（默认不展开）
    await click(`${card(W + 'demo-meeting-notes')} .spz-cn`);
    await until(`!!document.querySelector('#skill-plaza-page .spz-drawer .spz-compat')`, 15000);
    report.compat = await c.eval(`(()=>{const d=document.querySelector('#skill-plaza-page .spz-compat');return{open:d.open,rows:d.querySelectorAll('li').length,head:d.previousElementSibling?.textContent||''}})()`);
    check('详情里适配结果第一层一句话，逐条默认收起', report.compat.open === false && report.compat.rows > 0 && /HUB-H/.test(report.compat.head), report.compat);
    await shot('3-detail');
    report.passed = report.checks.every(x => x.ok);
  } catch (e) {
    report.error = String(e && e.stack || e).slice(0, 3500); if (e && e.logTail) report.logTail = String(e.logTail).slice(-2000);
    try { if (c) { const s = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(out, '20261221-skill-plaza-failure.png'); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); report.screenshots.push(f); } } catch {}
  } finally {
    if (c) await c.close().catch(() => {});
    if (hub) await gracefulQuit(hub).catch(() => {});
    save();
    console.log('REPORT ' + path.join(out, 'report.json'));
    process.exitCode = report.passed ? 0 : 1;
  }
})();
