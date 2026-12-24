'use strict';
// 内源 398（用户 12-24）：设置 →「功能使用的 Agent」，第二格是「默认（当前：接口）」时第三格能直接选来源和模型；选完真问一句「问问 Hub」，请求要到选的那个来源。
// 隔离目录、两个本机假网关、假 CodeAgent、WeLink 替身，不领 key。用法：node tests/e2e-20261224-iface-pick-cdp.js [--out 目录]
const fs = require('fs'), os = require('os'), net = require('net'), path = require('path');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher'), { connectFirstPage } = require('./helpers/cdp-client'), { startFakeAscend } = require('./helpers/fake-ascend-gateway');
const out = path.resolve(process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : 'artifacts/iface-pick'), sleep = ms => new Promise(r => setTimeout(r, ms)), J = JSON.stringify; fs.mkdirSync(out, { recursive: true });
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-iface-')), home = path.join(root, 'home'), data = path.join(root, 'data'), ca = path.join(root, 'personal');
  for (const d of [data, ca, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(ca, 'settings.json'), J({ model: 'GLM-5.2-WX-Auto' }));
  // 假的 Claude Code：没装它的电脑上，第二格那一项是灰的、真人点不到，「选过外壳」这条路就走不到。只答版本号，不联网。
  const claude = path.join(root, 'claude.cmd'); fs.writeFileSync(claude, '@echo off\r\necho 2.1.0 (Claude Code)\r\n');
  require('../core/codeagent-model-probe').writeProbed(path.join(ca, 'hub-models.json'), { models: ['GLM-5.2-WX-Auto'], defaultModel: 'GLM-5.2-WX-Auto', source: 'test-fixture' });
  const a = await startFakeAscend(), b = await startFakeAscend({ key: 'fake-mine-key-0002', keyModels: ['deepseek-v4.1-flash', 'glm-5.3-flash'] });
  let hub, c, bad = 0; const say = (ok, n, d) => { if (!ok) bad += 1; console.log((ok ? 'PASS ' : 'FAIL ') + n + ' ' + J(d ?? null).slice(0, 700)); }, ev = x => c.eval(x), ipc = (ch, p) => ev(`require('electron').ipcRenderer.invoke(${J(ch)},${J(p ?? null)})`);
  const until = async (x, ms = 30000) => { for (const e = Date.now() + ms; Date.now() < e; await sleep(150)) { const v = await ev(x).catch(() => 0); if (v) return v; } return null; };
  const shot = async n => { await sleep(300); fs.writeFileSync(path.join(out, n + '.jpg'), Buffer.from((await c.send('Page.captureScreenshot', { format: 'jpeg', quality: 70 })).data, 'base64')); };
  const row = id => `#cfg-feature-agents [data-fa-row="${id}"]`;
  const look = id => ev(`(()=>{const r=document.querySelector(${J(row(id))}),t=s=>s?.selectedOptions[0]?.textContent||'',q=s=>r.querySelector(s),m=q('[data-fa-model]');return{方式:t(q('[data-fa-mode]')),第二格:t(q('[data-fa-backend]')),第三格:t(m),灰:!!m.disabled,实际:q('[data-fa-actual]')?.textContent||'',悬停:q('[data-fa-actual]')?.title||'',恢复默认:!!q('[data-fa-reset]'),分组:[...m.querySelectorAll('optgroup')].map(g=>g.label+':'+[...g.children].filter(o=>!o.disabled).length+'/'+g.children.length)}})()`);
  const choose = async (id, sel, value) => { await ev(`(()=>{const s=document.querySelector(${J(row(id))}).querySelector(${J(sel)});if(s.disabled)return 0;s.value=${J(value)};s.dispatchEvent(new Event('change',{bubbles:true}));return 1})()`); await sleep(1500); };
  try {
    hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label: 'iface', windowMode: 'background', extraEnv: { USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1', CLAUDE_HUB_E2E: '1',
      AI_HUB_CODEAGENT_COMMAND: path.join(__dirname, 'fixtures', 'help-ask-fake', 'codeagent.cmd'), AI_HUB_CODEAGENT_CONFIG_DIR: ca, AI_HUB_CLAUDE_PATH: claude, AI_HUB_CODEAGENT_POOL_SCAN_ROOT: path.join(root, 'scan'), AI_HUB_WORKSPACE_ROOT: path.join(root, 'ws'), AI_HUB_TEST_FREE_CLAIM_GATEWAY: 'http://127.0.0.1:9/', AI_HUB_ONBOARDING: '0',
      CLAUDE_HUB_W3_TIMER: '0', CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_WELINK_CLI: path.join(__dirname, 'fixtures', 'welink-cli-standin.js'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CODEX_HOME: path.join(root, 'codex') } });
    c = await connectFirstPage(hub); await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(`typeof window.__hubOpenConfigModal==='function'&&!!window.__featureAgents&&document.readyState==='complete'`, 60000);
    const s1 = await ipc('api-gateway:save', { baseURL: a.baseURL, apiKey: a.key, useFor: [] });
    await ev(`document.querySelectorAll('dialog[open]').forEach(d=>d.close());window.__hubOpenConfigModal();1`); await sleep(1200);
    const seen = `(()=>{const e=document.querySelector('#cfg-feature-agents [data-fa-row="help"]');return !!e&&e.getClientRects().length>0})()`;
    await ev(`document.querySelector('#cfg-tab-agents').click();1`); say(await until(seen, 15000), '「功能使用的 Agent」这一页真的显示出来'); await until(`document.querySelectorAll('#cfg-feature-agents [data-fa-row]').length>5`);
    await until(`!/正在检测/.test(document.querySelector('#cfg-feature-agents').innerText)`, 30000);
    // 这一页开着时再加一个来源：不关不重开，第三格就该列出来
    const s2 = await ipc('api-sources:add', { label: '组里的接口', baseURL: b.baseURL, apiKey: b.key });
    say(s1?.ok !== false && s2?.ok, '两个来源都加上了', { s1: s1?.ok, s2: s2?.ok, e: s1?.error || s2?.error });
    const mine = (s2?.sources || (await ipc('api-sources:list'))?.sources || []).find(x => x.id !== 'default')?.id;
    say(await until(`/组里的接口/.test([...document.querySelectorAll('#cfg-feature-agents [data-fa-row="help"] optgroup')].map(g=>g.label).join())`, 15000), '页面开着时新加的来源当场列出来');
    const before = await look('help'), forum = await look('forum'); await shot('1-默认');
    say(/接口/.test(before.第二格) && !before.灰 && before.分组.length >= 3, '问问 Hub：第二格是接口时第三格能选、按来源分组', before); say(!forum.灰, '论坛热帖汇总：第三格也能选', forum);
    await ev(`(()=>{const s=document.querySelector(${J(row('help'))}).querySelector('[data-fa-model]');s.size=Math.min(16,s.options.length+4);s.style.cssText='height:auto;position:relative;z-index:9';return 1})()`); await shot('2-展开'); await ev(`window.__featureAgents.refresh?.();1`); await sleep(500);
    for (const [who, gw, other, value, name] of [['另加的来源', b, a, `src:gateway@${mine}:glm-5.3-flash`, '组里的接口'], ['部门 API key', a, b, 'src:gateway:deepseek-v4.1-flash', '部门 API key']]) {
      await choose('help', '[data-fa-model]', value); const x = await look('help'); await shot('3-选了' + who);
      say(x.第二格 === '接口' && x.方式 === '自动' && x.恢复默认 && x.实际.includes(name) && /失败时改用/.test(x.悬停), `选${who}后：方式不变、第二格写接口、实际写对、兜底写全`, x);
      a.seen.length = b.seen.length = 0; const r = await ipc('help-ask:ask', { question: '怎么改主题', history: [] }); const want = value.split(':').pop();
      say(gw.seen.length > 0 && gw.seen.every(q => q.model === want) && !other.seen.length, `真问一句：请求到了${who}、用的是 ${want}`, { 到这边: gw.seen.map(q => q.model), 到另一边: other.seen.length, 回答: String(r?.answer || r?.error || '').slice(0, 80) });
    }
    await ev(`document.querySelector(${J(row('help'))}).querySelector('[data-fa-reset]')?.click();1`); await sleep(1500); const back = await look('help'); say(/^默认/.test(back.第二格) && !back.恢复默认 && back.第三格 === before.第三格, '恢复默认照旧', back);
    // 老用户：选过 Claude Code 外壳 + 部门 key，实际走接口
    say(await ev(`(()=>{const o=document.querySelector(${J(row('help'))}).querySelector('[data-fa-backend] option[value="claude"]');return !!o&&!o.disabled})()`), '第二格的 Claude Code 点得到'); await choose('help', '[data-fa-backend]', 'claude'); const old = await look('help'); await shot('4-老用户'); say(/^接口（失败时改用/.test(old.第二格) && !old.灰 && /部门 API key/.test(old.实际), '选过 Claude Code 外壳、实际走接口：第二格写接口和兜底', old);
    const meet = await look('meeting'); say(meet.灰 && /会议功能/.test(meet.第三格), '会议：不可选，写清去哪改', meet);
    const fit = await ev(`(()=>{const p=document.querySelector('#config-main-view');return{h:p.clientHeight,sh:p.scrollHeight}})()`); say(await ev(seen) && fit.sh <= fit.h + 2, '1440×900 一屏不滚动', fit);
  } catch (e) { say(false, '中断', String(e.stack || e).slice(0, 500)); try { await shot('中断'); } catch { /* 没连上 */ } }
  try { await c?.close?.(); } catch { /* 已断 */ } if (hub) await gracefulQuit(hub).catch(() => {}); await a.close(); await b.close(); try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 占用时留着 */ }
  console.log(bad ? 'ALL FAIL ' + bad : 'ALL PASS'); process.exit(bad ? 1 : 0);
})();
