'use strict';
// 年度徽章「补到年初」整机验收（2026-12-23）：隔离实例 + 示例档案 + 假 WeLink 命令行 + 隔离的「文档」目录，不登录、不联网、不调模型。
// 走一遍：封面提示补到年初 → 打开说明 → 允许自动认领 → 文档\HistoryRecord 里的导出自动补进 → 本机统计含导出补的条数
// → 回到窗口时认领新导出 → 撤销（原档案逐字节不变）→ 停止自动认领。每步按真实鼠标点击。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { launchIsolatedHub, gracefulQuit, _waitMs } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const repo = path.resolve(__dirname, '..'), out = path.resolve(process.argv[2] || 'artifacts/annual-badges-import');
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
const ZONE = 8 * 3600000;
const stamp = at => { const d = new Date(at + ZONE), p = n => String(n).padStart(2, '0'); return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`; };
const txt = msgs => msgs.map(([name, acc, at, body]) => `${name}(${acc})\t${stamp(at)}\r\n${body}`).join('\r\n\r\n') + '\r\n';
const sha = f => createHash('sha256').update(fs.readFileSync(f)).digest('hex');
(async () => {
  fs.mkdirSync(out, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-badges-import-')), dataDir = path.join(root, 'data'), dir = path.join(dataDir, 'company-assistant'), docs = path.join(root, 'Documents');
  fs.mkdirSync(dataDir); fs.mkdirSync(path.join(docs, 'HistoryRecord'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), JSON.stringify({ assistant: true, forum: false }));
  const now = Date.now();
  const { settings, archive, owner } = require('./fixtures/annual-badges').fixture(dir, now);
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings));
  const groupId='18880005200000007', gIndex=archive.loadIndex(owner);
  archive.append(owner,{id:groupId,name:'跑步团',group:true},[
    {id:'800001',at:now-60000,a:owner,m:1,ct:'TEXT_MSG',t:'今天一起出发'},
    {id:'800002',at:now-30000,a:'peer3',ct:'TEXT_MSG',t:'哈哈哈'}
  ]);
  gIndex.convs[groupId]={name:'跑步团',group:true,count:2,backfill:'done'};archive.saveIndex(owner,gIndex);
  // 不伪造刚补过档，验证打开年度徽章本身不会触发近期同步。
  const y = new Date(now + ZONE).getUTCFullYear(), jan = d => Date.UTC(y, 0, d, 1, 30) - ZONE;
  // 档案最早的一条之前，和本来排第 11、进不了十佳的南瓜灯（peer9，728 条）在 1 月聊了 40 天，每天 20 条：补进来后应进十佳、共 1,528 条
  const early = [];
  // 只有「收到，我来」会被去重成一句，保留相同条数与时间，模拟 20 个不同主题。
  const topics = '插画 排版 海报 照片 文案 画册 短片 调色 字体 页面 片头 字幕 封面 问卷 报名 日程 场地 通知 茶歇 交通'.split(' ');
  for (let d = 1; d <= 40; d++) for (let k = 0; k < 10; k++) {
    early.push(['南瓜灯', 'peer9', jan(d) + k * 60000, '一月的工作']);
    early.push(['我', owner, jan(d) + k * 60000 + 20000, k ? '收到，我来' : '我来整理' + topics[(d-1)%topics.length] + '的方案，咱们一起讨论吧。']);
  }
  const msgFile = archive.file(owner, 'peer9'), before = sha(msgFile);
  const result = { passed: false, checks: [] };
  let hub, c;
  const ok = (name, v = true) => { assert.ok(v, name); result.checks.push(name); };
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir, port: await freePort(), windowMode: 'hidden', label: 'annual-badges-import', extraEnv: {
      APPDATA: path.join(root, 'appdata'), // 桌面端 WeLink 的登录文件在这下面，隔离测试不读真的
      AI_HUB_CODEAGENT_COMMAND: path.join(repo, 'tests/fixtures/codeagent-pool-fake/codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: path.join(root, 'personal'), AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'),
      CLAUDE_CONFIG_DIR: path.join(root, 'unused-claude'), CODEX_HOME: path.join(root, 'unused-codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE: '1', CLAUDE_HUB_BADGE_SEASON: '1',
      CLAUDE_HUB_COMPANY_ASSISTANT: '1', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_DOCUMENTS_DIR: docs,
      CLAUDE_HUB_WELINK_CLI: path.join(repo, 'tests/fixtures/welink-cli-standin.js'), WELINK_STANDIN_LOG: path.join(root, 'welink.jsonl'), WELINK_STANDIN_PAD: '0', WELINK_STANDIN_GROUPS: '22',
      CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }) } });
    c = await connectFirstPage(hub);
    await c.send('Network.enable'); await c.send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const until = async (expr, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await c.eval(expr)) return; await _waitMs(150); } throw Error('Timeout: ' + expr); };
    const click = async s => {
      await until(`!!document.querySelector(${JSON.stringify(s)})&&!document.querySelector(${JSON.stringify(s)}).disabled`);
      const p = await c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(s)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...p });
    };
    const text = s => c.eval(`document.querySelector(${JSON.stringify(s)})?.innerText||''`);
    const state = () => c.eval("require('electron').ipcRenderer.invoke('annual-badges',{action:'state'})");
    const shot = async n => { await _waitMs(500); const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, `20261223-${n}.png`), Buffer.from(s.data, 'base64')); };
    const { railClick } = require('./helpers/rail-nav');
    const inScreen = sel => c.eval(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return false;const r=e.getBoundingClientRect();return r.top>=0&&r.left>=0&&r.bottom<=innerHeight&&r.right<=innerWidth})()`);
    await until("document.getElementById('btn-annual-badges')&&!document.getElementById('btn-annual-badges').hidden", 60000);
    await railClick(c, click, 'btn-annual-badges'); await until("!!document.querySelector('.abr-stage')", 60000);
    await until("!!document.querySelector('.abr-stage [data-abr-short] [data-ab=import]')", 30000); ok('报告第一页就能去补全年');
    ok('没授权前不读文档目录', !(await state()).imports.rows);
    // 只替代会触碰用户桌面的两次 IPC，实际打开页面、状态与后续目录浏览仍用真实模块。
    await c.eval(`(()=>{const ipc=require('electron').ipcRenderer, invoke=ipc.invoke.bind(ipc);window.annualActions=[];
      ipc.invoke=(channel,req,...rest)=>{
        if(channel==='annual-badges'){
          window.annualActions.push(req.action);
          if(req.action==='history-export') return Promise.resolve({ok:false,error:'没有识别出 WeLink 窗口'});
          if(req.action==='history-folder') return Promise.resolve({ok:true,canceled:true});
        }
        return invoke(channel,req,...rest);
      };return true})()`);
    ok('打开页签不会自己补近期记录', !(await state()).cover.job && !/welink-cli/.test(await text('.ab-cli-strip')));
    await click('.abr-stage [data-ab="import"]'); await until("!!document.querySelector('[data-ab-import]:not([hidden]) .ab-walk')");
    ok('一键只试一次，未识别时展示三幅图与原因，命令行入口折叠', await c.eval("window.annualActions.filter(v=>v==='history-export').length===1 && document.querySelectorAll('.ab-walk .ab-wl-shot').length===3 && !document.querySelector('.ab-cli-fallback').open") && /没有识别/.test(await text('.ab-im')));
    await click('.ab-im [data-ab="history-folder"]');
    await until("window.annualActions.includes('history-folder')&&!!document.querySelector('.ab-walk')");
    ok('取消选择文件夹仍停在手动导出页，未触发近期同步', await c.eval("!window.annualActions.includes('backfill')&&document.querySelector('.ab-im [data-ab=history-folder]').offsetWidth>0"));
    ok('整批导入、文件夹、旧版按人和单份入口均可达', await inScreen('.ab-im') && await c.eval("['history-export','history-folder','im-back','import-pick'].every(a=>document.querySelector('.ab-im [data-ab='+a+']'))"));
    await click('.ab-im [data-ab="history-list"]');
    await until("!!document.querySelector('.ab-directory [data-ab=history-open]')");
    ok('本机目录按人查看，不动客户端', !(await state()).imports.auto && await inScreen('.ab-im'));
    await c.eval("(()=>{const s=document.querySelector('[data-history-sort]');s.value='streak';s.dispatchEvent(new Event('input',{bubbles:true}))})()");
    ok('按连续互聊排序，翻页后仍保留顺序', /连续 \d+ 天/.test(await text('.ab-items')) && await inScreen('.ab-im'));
    await click('.ab-directory [data-ab="history-next"]');
    ok('第二页仍显示连续互聊天数', /连续 \d+ 天/.test(await text('.ab-items')));
    await click('.ab-directory [data-ab="history-prev"]');
    await click('[data-ab="history-back"]');
    await click('[data-ab="im-back"]');
    ok('默认选前 10 位，说明自动操作与未读影响', /AI HUB-H.*WeLink.*耐心等待/.test(await text('.ab-im')) && /未读会变成已读/.test(await text('.ab-im')) && await c.eval("document.querySelectorAll('.ab-im [data-ab=im-off]').length===10"));
    ok('单个自动导出主按钮，开始页一屏放下', await inScreen('.ab-im') && await c.eval("document.querySelectorAll('.ab-im .gold').length===1 && document.querySelector('.ab-im .gold[data-ab=export-start]')?.textContent==='开始自动导出（约 2 分钟）'"));
    await click('[data-ab="im-all"]');
    for (const [width, height] of [[1280, 720], [1440, 900]]) {
      await c.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      ok(width + ' 宽名单展开后无溢出', await inScreen('.ab-im') && await c.eval("(()=>{const e=document.querySelector('.ab-im');return e.scrollWidth<=e.clientWidth && e.scrollHeight<=e.clientHeight})()"));
    }
    await click('[data-ab="im-ten"]');
    ok('没点就不会自动获取', !(await state()).imports.auto);
    await shot('0开始页');
    ok('保留自动导出和自选名单', await c.eval("!!document.querySelector('.ab-im [data-ab=export-start]')&&!document.querySelector('.ab-im [data-ab=im-size]')&&document.querySelectorAll('.ab-im [data-ab=im-off]').length>0"));
    await click('[data-ab="im-manual"]');
    ok('说明写清三步和开始日期', /左上角头像[\s\S]*聊天记录[\s\S]*导出/.test(await text('.ab-im')) && /HistoryRecord/.test(await text('.ab-im')) && new RegExp(`${y} 年 1 月 1 日`).test(await text('.ab-im')));
    await click('.ab-im details.ab-privacy summary');
    ok('展开可见单个会话的高级搜索和 TXT 步骤', /高级搜索.*TXT/.test(await text('.ab-im')));
    await click('.ab-im details.ab-privacy summary');
    ok('说明框一屏放下', await inScreen('.ab-im'));
    await shot('1补到年初');
    await click('[data-ab="import-allow"]');
    await until("require('electron').ipcRenderer.invoke('annual-badges',{action:'state'}).then(s=>s.imports.auth)");
    // 允许之后才在 WeLink 里导出（授权前的旧文件不自动收）；回到 Hub 窗口时认领
    fs.writeFileSync(path.join(docs, 'HistoryRecord', '南瓜灯.txt'), txt(early));
    await _waitMs(300); await c.eval("window.dispatchEvent(new Event('focus'))");
    await until("require('electron').ipcRenderer.invoke('annual-badges',{action:'state'}).then(s=>s.imports.rows===800)", 30000);
    ok('允许后在 WeLink 导出的文件，回到窗口自动补进 800 条', true);
    await until("/已补\\s*800\\s*条/.test(document.querySelector('.ab-im')?.innerText||'')");
    ok('说明框里显示已补条数和最早日期', /最早到 1 月 1 日/.test(await text('.ab-im')));
    ok('原档案逐字节不变', sha(msgFile) === before);
    await shot('2已补');
    await click('[data-ab="import-close"]'); await until("!document.querySelector('[data-ab-import]:not([hidden])')");
    await click('[data-tab="top"]'); await until("document.querySelectorAll('.ab-card').length===10", 60000);
    await until("require('electron').ipcRenderer.invoke('annual-badges',{action:'state'}).then(s=>s.top?.result.scope.from.endsWith('-01-01'))", 60000); ok('补进新记录后报告自动重新统计', true);
    const s1 = await state();
    const pumpkin = s1.top.result.people.find(p => p.name === '南瓜灯');
    ok('补进来的私聊算进统计：南瓜灯进了十佳，条数含导出补的', !!pumpkin && pumpkin.n === 728 + 800);
    ok('十佳页头只数榜上这几位，不夹全部私聊的数', /这 \d+ 位共 [\d,]+ 条私聊/.test(await text('.ab-wall-head')) && !/导出补的/.test(await text('.ab-wall-head')));
    ok('统计从 1 月 1 日起', s1.top.result.scope.from.endsWith('-01-01'));
    await shot('3徽章墙');
    await click('.ab-card[data-i="0"]');await click('[data-ab="story-outline"]');
    await until("document.querySelector('.ab-person-right')?.innerText.includes('可取材的私聊覆盖')");
    ok('双人故事本机预览只给数字',!/下次用|我来整理/.test(await text('.ab-pair-intro + .ab-hint')));
    await click('[data-ab="back"]');
    await click('[data-ab="rank-groups"]');
    await until("!!document.querySelector('.ab-rank-card')");
    ok('年度十佳切到群聊，五个排序入口一屏可见',await inScreen('.ab-group-ranks') && await c.eval("document.querySelectorAll('[data-ab=rank-sort]').length===5"));
    await click('[data-ab="rank-sort"][data-id="laughs"]');
    ok('按笑声看群，不含私聊', /跑步团/.test(await text('.ab-rank-grid')) && /条含哈哈/.test(await text('.ab-rank-grid')) && !/南瓜灯/.test(await text('.ab-rank-grid')));
    await click('[data-ab="rank-people"]');await until("document.querySelectorAll('.ab-card').length===10");
    await click('[data-tab="letter"]');await click('[data-ab="letter-outline"]');
    await until("!!document.querySelector('.ab-voice')",60000);
    ok('查看本人发言的月度分布，不显示聊天正文',await inScreen('.ab-voice') && !/我来整理/.test(await text('.ab-voice')));
    await click('[data-ab="letter-combined"]');
    ok('没配 Agent，古法和不消耗 Token 的提示首屏可见',await inScreen('[data-ab=modal-local]') && /非 Agent 模式/.test(await text('.ab-md-local')));
    await click('[data-ab="modal-local"]');
    await until("!!document.querySelector('.ab-letter-sheet,.ab-failed')",60000);
    assert.ok((await state()).letter.letter, (await state()).letter.job?.error);
    ok('本人私聊写信落盘并标注本机来源，保留 Token 配置入口', (await state()).letter.letter?.agent==='古法撰写' &&
      /非 Agent 模式/.test(await text('.ab-letter-note')) && await c.eval("!!document.querySelector('[data-ab=configure-models]')"));
    await click('[data-ab="menu"]');await click('[data-ab="letter-combined"]');
    await until("!!document.querySelector('[data-ab=modal-local]')");
    ok('重写年度来信也能用古法，取消不覆盖',/重写年度来信/.test(await text('#ab-modal-title')));
    await click('[data-ab="modal-cancel"]');
    await click('[data-tab="self"]');await click('[data-view="mbti"]');
    ok('职场 MBTI 在我的画像，四项解释与常用表达可见，未调模型',await inScreen('.ab-axis-grid') && await c.eval("document.querySelectorAll('.ab-axis-grid article').length===4 && !!document.querySelector('.ab-mbti-sample') && !!document.querySelector('[data-ab=mbti-start]')"));
    ok('分析前没有重复的古法引导或证据提醒',!/可选「古法撰写」|证据不足/.test(await text('.ab-mbti')));
    await click('[data-ab="mbti-start"]');await click('[data-ab="modal-local"]');
    await until("!!document.querySelector('[data-ab=mbti-remove],.ab-mbti [role=alert]')",60000);
    assert.equal((await state()).mbti?.agent,'古法撰写',await text('.ab-mbti [role=alert]'));
    ok('本机分析职场 MBTI 并记录四个维度的依据', (await state()).mbti.dimensions.length===4);
    await click('[data-view="profile"]');ok('可切回原来的沟通画像', !await c.eval("!!document.querySelector('.ab-axis-grid')"));
    await click('[data-tab="top"]');await until("document.querySelectorAll('.ab-card').length===10");
    // 回到窗口时认领新导出（同一个人另存一份重叠的：不重复）
    fs.writeFileSync(path.join(docs, 'HistoryRecord', '南瓜灯(1).txt'), txt(early.slice(0, 100)) + '\r\n');
    await c.eval("require('electron').ipcRenderer.invoke('annual-badges',{action:'scan'})");
    await until("require('electron').ipcRenderer.invoke('annual-badges',{action:'state'}).then(s=>s.imports.files===2)", 20000);
    ok('回到窗口认领新导出，重叠部分不重复', (await state()).imports.rows === 800);
    // 撤销
    await click('[data-ab="menu"]'); await click('[data-ab-menu] [data-ab="import-manual"]'); await until("!!document.querySelector('[data-ab-import]:not([hidden]) [data-ab=import-undo]')");
    await click('[data-ab="import-undo"]');
    ok('撤销前仍保留补档，等待本人确认', (await state()).imports.rows === 800);
    await click('[data-ab="modal-confirm"]');
    await until("require('electron').ipcRenderer.invoke('annual-badges',{action:'state'}).then(s=>!s.imports.rows&&!s.imports.auth)", 20000);
    ok('撤销后导出补的记录和授权都清掉', true);
    ok('撤销后原档案逐字节不变', sha(msgFile) === before);
    await c.eval("window.dispatchEvent(new Event('focus'))"); await _waitMs(1500);
    ok('撤销后回到窗口不再自动认领', !(await state()).imports.rows);
    // 只检查选择，不触发客户端操作。
    await click('[data-ab="im-back"]');
    await click('[data-ab="im-all"]');
    const ids = await c.eval("[...document.querySelectorAll('.ab-im [data-ab=im-off]')].map(e=>e.dataset.id)");
    ok('展开后能选默认范围外的同事', ids.length > 10 && ids.includes('peer9'));
    for (const id of ids) if (id !== 'peer9') await click(`.ab-im [data-ab="im-off"][data-id="${id}"]`);
    ok('仅留下选中的一位', await c.eval("document.querySelectorAll('.ab-im [data-ab=im-off][aria-pressed=true]').length===1 && document.querySelector('.ab-im [data-ab=im-off][aria-pressed=true]').dataset.id==='peer9'"));
    await click('.ab-im [data-ab="im-off"][data-id="peer9"]');
    ok('全部去掉不能开始导出', await c.eval("document.querySelector('.ab-im [data-ab=export-start]').disabled"));
    await click('.ab-im [data-ab="im-on"]');
    ok('全部恢复不触发导出或更改授权', !(await state()).imports.auto && !(await state()).imports.auth && await c.eval("!document.querySelector('.ab-im [data-ab=im-off][aria-pressed=false]')"));
    await shot('4重新选人');
    await click('[data-ab="import-close"]');
    result.passed = true;
  } catch (e) { result.error = e.stack; result.startup = e.logTail; process.exitCode = 1; try { const s = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, '20261223-失败.png'), Buffer.from(s.data, 'base64')); } catch { /* 窗口没起来 */ } }
  finally {
    if (hub) result.teardown = await gracefulQuit(hub); if (c) await c.close();
    fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 进程刚退，下次清 */ }
  }
})();
