'use strict';
// 新人一道题真实界面（2026-12-09）：隔离数据目录 + 隐藏窗口 + 独立 CDP，1440×900 截图。
//   A 全新用户选「办公」：出题 → 精简准备 → 自动进入办公首页 → 左栏只留办公入口与「更多」→ 切到完整界面再撤销 → 重开不再出题
//   B 老用户（有会话、做过首启准备）：第三张卡标「推荐」，选它后不进精简准备、界面保持完整，主页右上角有「首页样式」
//   C 全新用户选「干活」：主页只留「新建会话」一张卡
//   D 三无用户在完整界面的主页上看到「w3 一键免费领取」；领 key 后主进程广播配置变化也不冲掉安装进度，装失败点「重试」只重装组件
//   E 选了办公、精简准备没跑完就关了窗：重开不出题，直接接着做办公的精简准备
// 审查返工（2026-12-09）逐项加了断言：蓝点不被盖成绿色、进度项数一致、「更多」不列被样式表藏起的入口、重开后会话栏照样收起、
// 不出「N 项准备未完成」。
// 领取免费模型、安装 Claude Code 要连公司网关和内源，这里在页面里换成模拟的成功结果（带真实格式的进度推送）；
// 出题、记答案、首页样式、精简准备的界面与写盘全部走真实代码。截图目录 HUB_E2E_ARTIFACT_DIR。
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const assert = require('node:assert/strict');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const out = path.resolve(process.env.HUB_E2E_ARTIFACT_DIR || path.join(os.tmpdir(), 'onboarding-shots'));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

function isolatedEnv(home) {
  const system = path.join(process.env.SystemRoot || 'C:/Windows', 'System32');
  return { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData/Roaming'), LOCALAPPDATA: path.join(home, 'AppData/Local'),
    PATH: `${system};${path.dirname(process.execPath)}`, AI_HUB_FIRST_RUN_PREP: '1', AI_HUB_ONBOARDING: '1' };
}
async function open(data, home, label) {
  const hub = await launchIsolatedHub({ dataDir: data, port: await freePort(), label, windowMode: 'hidden', extraEnv: isolatedEnv(home) });
  const cdp = await connectFirstPage(hub, target => /renderer[\\/]index\.html/.test(target.url));
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  const until = async (expr, what, ms = 60000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await cdp.eval(expr).catch(() => false)) return; await sleep(150); }
    throw new Error('等待超时：' + what);
  };
  return { hub, cdp, until };
}
async function shot(cdp, name, settle = 500) {
  await sleep(settle);
  const r = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, name), Buffer.from((r.result || r).data, 'base64'));
  console.log('shot', name);
}
const click = (cdp, selector) => cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`);
const visibleRail = `JSON.stringify([...document.querySelectorAll('#scene-rail .rail-navigation > *')].filter(e => e.id && getComputedStyle(e).display !== 'none' && e.getClientRects().length).map(e => e.id))`;
const scrollFree = `(() => { const c = document.querySelector('#onboarding .ob-card, #onboarding .fr-card'); if (!c) return true; return c.scrollHeight <= c.clientHeight + 1 && c.getBoundingClientRect().bottom <= innerHeight; })()`;

// 领取与安装换成模拟成功：进度按真实接口的格式推送；成功后网关和工具检测也按「已配好」返回。
const STUB = `(() => {
  const { ipcRenderer } = require('electron');
  if (ipcRenderer.__onboardingStub) return true;
  ipcRenderer.__onboardingStub = true;
  const orig = ipcRenderer.invoke.bind(ipcRenderer);
  const wait = ms => new Promise(r => setTimeout(r, ms));
  let claimed = false, installed = false;
  const calls = ipcRenderer.__onboardingCalls = { claim: 0, install: 0 };
  const times = ipcRenderer.__onboardingTimes = {};
  const failFirstInstall = !!window.__obFailFirstInstall;
  ipcRenderer.invoke = async (channel, ...args) => {
    if (channel === 'api-gateway:claim-free') {
      calls.claim += 1; times.claimStart = times.claimStart || Date.now();
      for (const [ms, text] of [[700, '正在打开 w3 单点登录…'], [900, '正在创建本机专用的免费令牌…'], [700, '正在签到补充额度…']]) { await wait(ms); ipcRenderer.emit('api-gateway:claim-progress', {}, { text }); }
      claimed = true; times.claimEnd = Date.now();
      // 真实主进程保存 key 后会广播配置变化（main/ipc/config-handlers.js），在结果返回之前。
      ipcRenderer.emit('company-api:changed', {}, {});
      return { ok: true, target: 'default', gateway: { keySet: true, models: ['deepseek-v4.1-flash', 'glm-5.3-flash', 'qwen3.8-flash-next', 'qwen4-35b-a3b'], model: 'deepseek-v4.1-flash' } };
    }
    if (channel === 'cli-tools:state') return { available: true, tools: {} };
    if (channel === 'cli-tools:install') {
      calls.install += 1; times.installStart = times.installStart || Date.now();
      const total = 62 * 1048576;
      for (let i = 1; i <= 6; i++) { await wait(450); ipcRenderer.emit('cli-tools:state', {}, { tools: { claude: { phase: 'downloading', received: total * i / 6, total, etaSec: (6 - i) * 0.45 } } }); ipcRenderer.emit('company-api:changed', {}, {}); }
      if (failFirstInstall && calls.install === 1) return { ok: false, error: '下载中断（模拟）' };
      ipcRenderer.emit('cli-tools:state', {}, { tools: { claude: { phase: 'installing' } } }); await wait(400);
      ipcRenderer.emit('cli-tools:state', {}, { tools: { claude: { phase: 'probing' } } }); await wait(400);
      installed = true;
      return { ok: true };
    }
    if (channel === 'api-gateway:get' && claimed) { const r = await orig(channel, ...args); return { ...r, gateway: { ...(r && r.gateway), keySet: true, models: ['deepseek-v4.1-flash'], model: 'deepseek-v4.1-flash' } }; }
    if (channel === 'community:setup' && installed) { const r = await orig(channel, ...args); return { ...r, providers: [...((r && r.providers) || []).filter(p => p.id !== 'claude'), { id: 'claude', name: 'Claude Code', installed: true }] }; }
    return orig(channel, ...args);
  };
  return true;
})()`;

function base(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)), data = path.join(dir, 'data'), home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  return { dir, data, home };
}

async function scenarioOffice() {
  const { dir, data, home } = base('ob-office-');
  let s = await open(data, home, 'ob-office');
  await s.until('!!document.querySelector("#onboarding .ob-tile")', '出题');
  await s.until('![...document.querySelectorAll("#onboarding .ob-st .fr-dot")].some(d => d.classList.contains("run"))', '检测完成', 20000).catch(() => {});
  assert.equal(await s.cdp.eval(scrollFree), true, '题目页一屏放下');
  await shot(s.cdp, '01-一道题-全新用户.png');
  // 审查 P2-5：「领免费模型」的圆点是品牌蓝，不被首启准备页的绿色盖掉。
  const dot = JSON.parse(await s.cdp.eval(`(() => { const d = document.querySelector('#onboarding .ob-st .fr-dot.ob-go'); const probe = document.createElement('i'); probe.style.background = 'var(--hw-brand)'; document.body.append(probe);
    const brand = getComputedStyle(probe).backgroundColor; probe.remove(); return JSON.stringify({ has: !!d, color: d && getComputedStyle(d).backgroundColor, brand }); })()`));
  console.log('免费领取圆点：', JSON.stringify(dot));
  assert.ok(dot.has, '三无用户的卡片上有蓝点');
  assert.equal(dot.color, dot.brand, '蓝点是品牌色');
  await s.cdp.eval(`document.documentElement.setAttribute('data-theme','dark')`);
  await shot(s.cdp, '01b-一道题-深色.png');
  await s.cdp.eval(`document.documentElement.setAttribute('data-theme','codex')`);
  assert.equal(await s.cdp.eval(STUB), true);
  await click(s.cdp, '[data-ob-pick="office"]');
  await s.until('!!document.querySelector("#onboarding .ob-prep")', '进入精简准备', 15000);
  // 审查 P2-5：副标题的项数和底部「第几/几项」一致（PPT 组件不算）。领取和装组件同时进行，一进准备页就读，免得两项都已做完。
  await s.until(`(document.querySelector('#onboarding .fr-sum')?.textContent || '').includes('/3 项')`, '底部项数', 15000);
  const counts = JSON.parse(await s.cdp.eval(`JSON.stringify([document.querySelector('#onboarding .fr-hint')?.textContent || '', document.querySelector('#onboarding .fr-sum')?.textContent || ''])`));
  console.log('项数：', counts.join(' | '));
  assert.match(counts[0], /3 项/); assert.match(counts[1], /\/3 项/);
  // 两行同时在走：一行领取进度、一行下载进度。
  await s.until(`/单点登录|令牌/.test(document.querySelector('#onboarding')?.textContent || '') && /正在下载 Claude Code：已下 [1-9]/.test(document.querySelector('#onboarding')?.textContent || '')`, '领取与下载同时有进度', 15000);
  assert.equal(await s.cdp.eval(scrollFree), true, '准备页一屏放下');
  await shot(s.cdp, '02-精简准备-领取与下载同时进行.png', 0);
  // 全部就绪后 2 秒自动进入：机器忙时可能已经进去了，两种都算通过。
  await s.until(`!document.querySelector('#onboarding') || /全部就绪/.test(document.querySelector('#onboarding .fr-sum')?.textContent || '')`, '全部就绪', 30000);
  if (await s.cdp.eval(`!!document.querySelector('#onboarding')`)) await shot(s.cdp, '04-精简准备-全部就绪.png', 50);
  await s.until('!document.querySelector("#onboarding")', '自动进入', 8000);
  await s.until('document.documentElement.dataset.hubLayout === "office"', '办公首页样式', 8000);
  await sleep(1500);
  await shot(s.cdp, '05-办公首页.png');
  assert.equal(await s.cdp.eval("!!document.querySelector('.sidebar-collapsed')"), true, '办公首页没有会话时收起会话栏');
  const rail = JSON.parse(await s.cdp.eval(visibleRail));
  console.log('办公左栏可见：', rail.join(','));
  assert.ok(rail.includes('btn-home') && rail.includes('btn-hub-more'), '主页与更多在');
  assert.ok(!rail.includes('btn-progress') && !rail.includes('btn-assistant'), '其他入口收起');
  const ob = JSON.parse(fs.readFileSync(path.join(data, 'onboarding.json'), 'utf8'));
  assert.equal(ob.choice, 'office'); assert.equal(ob.layout, 'office');
  const prep = JSON.parse(fs.readFileSync(path.join(data, 'first-run-prep.json'), 'utf8'));
  assert.equal(prep.route, 'office');
  const features = JSON.parse(fs.readFileSync(path.join(data, 'optional-features.json'), 'utf8'));
  console.log('可选功能：assistant=%s attendance=%s', features.assistant ?? features.features?.assistant, features.attendance ?? features.features?.attendance);
  await click(s.cdp, '#btn-hub-more');
  await s.until('!!document.querySelector(".hub-more-pop")', '更多弹层');
  await shot(s.cdp, '06-更多弹层.png');
  // 审查 P1-5：被样式表常藏的「进展」、当前版本关掉的「整理」不进「更多」；角标数 = 弹层里的条目数。
  const more = JSON.parse(await s.cdp.eval(`JSON.stringify({ items: [...document.querySelectorAll('.hub-more-pop .hub-more-label')].map(x => x.textContent.trim()), badge: document.querySelector('#btn-hub-more .hub-more-n')?.textContent || '' })`));
  console.log('更多：', more.badge, more.items.join('、'));
  assert.ok(!more.items.includes('进展') && !more.items.includes('整理'), '不列已隐藏的入口');
  assert.equal(String(more.items.length), more.badge, '角标与条目数一致');
  await click(s.cdp, '#btn-hub-more');
  await click(s.cdp, '#hub-layout-switch');
  await s.until('document.documentElement.dataset.hubLayout === "full"', '切到完整界面');
  await s.until(`[...document.querySelectorAll('#hub-notice-stack button')].some(x => x.textContent.trim() === '撤销')`, '撤销提示出现', 5000);
  // 鼠标停在提示卡上它就不会自己消失（ui-feedback 的行为），机器忙时截图慢也点得到「撤销」。
  await s.cdp.eval(`document.querySelector('#hub-notice-stack .hub-notice')?.dispatchEvent(new MouseEvent('mouseenter'))`);
  await shot(s.cdp, '07-切到完整界面-可撤销.png', 50);
  const undone = await s.cdp.eval(`(() => { const b = [...document.querySelectorAll('#hub-notice-stack button')].find(x => x.textContent.trim() === '撤销'); if (!b) return false; b.click(); return true; })()`);
  assert.equal(undone, true, '有撤销按钮');
  await s.until('document.documentElement.dataset.hubLayout === "office"', '撤销回办公');
  await gracefulQuit(s.hub);
  // 模拟升级：把记录里的版本改成旧版本，再打开同一个数据目录
  const saved = JSON.parse(fs.readFileSync(path.join(data, 'onboarding.json'), 'utf8'));
  fs.writeFileSync(path.join(data, 'onboarding.json'), JSON.stringify({ ...saved, answeredInVersion: '5.6.270' }, null, 2));
  s = await open(data, home, 'ob-office-2');
  await s.until('document.documentElement.dataset.hubLayout === "office"', '重开沿用办公首页', 30000);
  await sleep(5000);
  assert.equal(await s.cdp.eval('!!document.querySelector("#onboarding")'), false, '重开不再出题');
  assert.equal(await s.cdp.eval('!!document.querySelector("#first-run-prep")'), false, '重开不再弹完整准备页');
  // 审查 P1-3：重开后办公首页照样收起会话栏；审查 P1-4：精简准备的结果不变成「N 项准备未完成」。
  assert.equal(await s.cdp.eval("!!document.querySelector('.sidebar-collapsed')"), true, '重开后会话栏收起');
  assert.equal(await s.cdp.eval("/准备未完成/.test(document.body.innerText)"), false, '没有「准备未完成」提醒');
  await shot(s.cdp, '08-升级后重开-直接进办公首页.png');
  await gracefulQuit(s.hub);
  fs.rmSync(dir, { recursive: true, force: true });
}

async function scenarioOldUser() {
  const { dir, data, home } = base('ob-old-');
  fs.mkdirSync(path.join(data, 'sessions'), { recursive: true });
  for (let i = 0; i < 3; i++) fs.writeFileSync(path.join(data, 'sessions', `old-${i}.json`), '{}');
  fs.writeFileSync(path.join(data, 'first-run-prep.json'), JSON.stringify({ schema: 1, at: Date.now() - 30 * 86400000, fingerprint: null, rows: {}, problems: [] }));
  const s = await open(data, home, 'ob-old');
  await s.until('!!document.querySelector("#onboarding .ob-tile.ob-rec")', '老用户卡标推荐');
  await shot(s.cdp, '09-一道题-老用户.png');
  await click(s.cdp, '[data-ob-pick="full"]');
  await s.until('!document.querySelector("#onboarding")', '选完关闭');
  await sleep(1500);
  assert.equal(await s.cdp.eval('!!document.querySelector("#first-run-prep.fr-mask")'), false, '老用户不弹准备页');
  assert.equal(await s.cdp.eval('document.documentElement.dataset.hubLayout'), 'full');
  await s.until('!!document.querySelector("#hub-home-style")', '首页样式按钮', 8000);
  await shot(s.cdp, '10-老用户完整界面.png');
  // D：什么都没配的完整界面主页，三无用户看到「w3 一键免费领取」
  await s.until('!!document.querySelector("#home-connect-hint .home-connect-claim")', '三无用户的免费领取按钮', 20000);
  await shot(s.cdp, '11-三无用户-免费领取主按钮.png');
  // 审查 P1-2：领到 key 时主进程广播配置变化，安装进度照常显示；装失败有原因和「重试」，重试只重装组件、不再领 key。
  await s.cdp.eval('window.__obFailFirstInstall = true');
  assert.equal(await s.cdp.eval(STUB), true);
  await click(s.cdp, '#home-connect-hint .home-connect-claim');
  const hintText = `document.querySelector('#home-connect-hint')?.textContent || ''`;
  await s.until(`/正在下载 Claude Code：已下 [1-9]/.test(${hintText})`, '主页安装进度', 20000);
  assert.match(await s.cdp.eval(hintText), /已用 \d+ 秒/);
  await shot(s.cdp, '11b-主页领取-安装进度.png', 50);
  await s.until(`/没装上/.test(${hintText}) && [...document.querySelectorAll('#home-connect-hint button')].some(b => b.textContent.trim() === '重试')`, '安装失败有原因和重试', 20000);
  assert.equal(await s.cdp.eval(`[...document.querySelectorAll('#home-connect-hint button')].some(b => /去处理/.test(b.textContent))`), true, 'key 已领到：第二个按钮去账号页');
  await shot(s.cdp, '11c-主页领取-安装失败可重试.png', 50);
  await click(s.cdp, '#home-connect-hint .home-connect-claim');
  await s.until(`!document.querySelector('#home-connect-hint')`, '重试装好后提示消失', 20000);
  const calls = JSON.parse(await s.cdp.eval(`JSON.stringify(require('electron').ipcRenderer.__onboardingCalls)`));
  console.log('主页领取调用次数：', JSON.stringify(calls));
  assert.deepEqual(calls, { claim: 1, install: 2 }, '重试只重装组件');
  await gracefulQuit(s.hub);
  fs.rmSync(dir, { recursive: true, force: true });
}

async function scenarioAgent() {
  const { dir, data, home } = base('ob-agent-');
  const s = await open(data, home, 'ob-agent');
  await s.until('!!document.querySelector("#onboarding .ob-tile")', '出题');
  assert.equal(await s.cdp.eval(STUB), true);
  await click(s.cdp, '[data-ob-pick="agent"]');
  await s.until('!document.querySelector("#onboarding")', '准备完自动进入', 40000);
  await s.until('document.documentElement.dataset.hubLayout === "agent"', '干活首页样式', 8000);
  await sleep(1500);
  const cards = await s.cdp.eval(`[...document.querySelectorAll('#empty-state .home-entry')].filter(e => getComputedStyle(e).display !== 'none').map(e => e.id || e.className).join(',')`);
  console.log('干活首页入口卡：', cards);
  assert.equal(cards, 'home-create-session', '只留新建会话');
  await shot(s.cdp, '12-干活首页.png');
  await gracefulQuit(s.hub);
  fs.rmSync(dir, { recursive: true, force: true });
}

async function scenarioResume() {
  const { dir, data, home } = base('ob-resume-');
  fs.mkdirSync(path.join(data, 'api-gateway'), { recursive: true });
  fs.writeFileSync(path.join(data, 'onboarding.json'), JSON.stringify({ answered: true, choice: 'office', layout: 'office', answeredAt: Date.now() - 60000, answeredInVersion: '5.6.281', installDay: '2026-12-09' }));
  fs.writeFileSync(path.join(data, 'api-gateway', 'gateway.json'), JSON.stringify({ encryptedKey: 'e2e-placeholder', models: ['deepseek-v4.1-flash'], model: 'deepseek-v4.1-flash' }));
  const s = await open(data, home, 'ob-resume');
  await s.until('!!document.querySelector("#onboarding .ob-prep")', '直接接着做精简准备', 30000);
  assert.equal(await s.cdp.eval('!!document.querySelector("#onboarding .ob-tile")'), false, '不再出题');
  assert.match(await s.cdp.eval(`document.querySelector('#onboarding h3')?.textContent || ''`), /办公/);
  await s.until(`/已配好 API key/.test(document.querySelector('#onboarding')?.textContent || '')`, '已有 key 直接过', 15000);
  await shot(s.cdp, '13-关窗后重开-接着精简准备.png', 100);
  await gracefulQuit(s.hub);
  fs.rmSync(dir, { recursive: true, force: true });
}

// F：三无用户选「干活」：领免费模型和装运行组件互不依赖，要同时开始，不让新人先等领完再等 160 MB 下载
async function scenarioParallel() {
  const { dir, data, home } = base('ob-par-');
  const s = await open(data, home, 'ob-par');
  await s.until('!!document.querySelector("#onboarding .ob-tile")', '出题');
  assert.equal(await s.cdp.eval(STUB), true);
  const t0 = Date.now();
  await click(s.cdp, '[data-ob-pick="agent"]');
  await s.until('!document.querySelector("#onboarding")', '准备完自动进入', 40000);
  const times = await s.cdp.eval('JSON.stringify(require("electron").ipcRenderer.__onboardingTimes)').then(JSON.parse);
  console.log('并行：领取', times.claimStart - t0, '→', times.claimEnd - t0, 'ms；装组件开始', times.installStart - t0, 'ms；总共', Date.now() - t0, 'ms');
  assert.ok(times.installStart && times.claimEnd && times.installStart < times.claimEnd, '装运行组件在领完免费模型之前就开始了');
  // 走免费模型这条线进来的新人：启动中心默认 Claude Code（免费模型靠它作答，刚装好），不落到 CodeAgent（绿区 5.6.292 冒烟：默认成 CodeAgent + 网关卡，首问超时）。
  const lastKind = await s.cdp.eval(`localStorage.getItem('hub:lastSessionKind')`);
  console.log('启动中心默认类型：', lastKind);
  assert.equal(lastKind, 'claude', '领了免费模型的新人默认用 Claude Code 开会话');
  // 审查 P1-2：记默认类型不能把全新用户误判成老用户（hub:lastSessionKind 是老用户迁移信号），权限仍按最保守的一档、不跳过风险确认。
  const perm = JSON.parse(await s.cdp.eval(`JSON.stringify({ mig: localStorage.getItem('hub.launch.permissionDefaults.v2'), ack: localStorage.getItem('hub.launch.permissionBypassAck.v1'), modes: localStorage.getItem('hub.launch.lastPermissionMode.v1') })`));
  console.log('权限迁移：', JSON.stringify(perm));
  assert.equal(perm.mig, 'fresh', '仍是新用户');
  assert.equal(perm.ack, null, '没有跳过完全放行的风险确认');
  assert.equal(perm.modes, null, '没有被补写成完全放行');
  await gracefulQuit(s.hub);
  fs.rmSync(dir, { recursive: true, force: true });
}

// 真实准备页，组件清单和网络结果可控。独立的 IPC 对象不会改动主窗口的处理器。
async function scenarioFirstUse() {
  const { dir, data, home } = base('ob-first-');
  const s = await open(data, home, 'ob-first');
  try {
    await s.until('!!document.querySelector("#onboarding .ob-tile")', '首访选择');
    await click(s.cdp, '[data-ob-pick="full"]');
    await s.until('!document.querySelector("#onboarding")', '退出原引导');
    await sleep(1200);
    // 决策 2-A（2026-12-21）：选第 3 张「老用户 / 全部功能」后不再弹出 21 行全屏准备页，改为后台静默检查并落盘。
    assert.equal(await s.cdp.eval('!!document.querySelector("#first-run-prep")'), false, '老用户入口不再弹全屏准备页');
    const prepFile = path.join(data, 'first-run-prep.json');
    const prepEnd = Date.now() + 30000;
    while (Date.now() < prepEnd && !fs.existsSync(prepFile)) await sleep(300);
    assert.equal(fs.existsSync(prepFile), true, '后台静默准备写出 first-run-prep.json');
    assert.equal(JSON.parse(fs.readFileSync(prepFile, 'utf8')).schema, 1, '后台静默准备结果 schema 有效');
    // 真主进程契约。只记录结构是否匹配，不读回具体账号、路径和模型值。
    const ipcShape = await s.cdp.eval(`(async () => {
      const invoke = (name, body) => require('electron').ipcRenderer.invoke(name, body);
      const [gw, peek, dsh] = await Promise.all([invoke('api-gateway:get'), invoke('harness:peek-all'), invoke('harness:locate', {id:'dsh'})]);
      return !!(gw?.gateway && gw.providers?.codex && Object.hasOwn(peek, 'dsh') && dsh?.verdict);
    })()`, { timeoutMs: 40000 });
    assert.equal(ipcShape, true, '实际网关、定位中心缓存和冷启动补查均能读取');
    console.log('PASS real IPC shape');
    const start = async mode => {
      await s.cdp.eval(`(() => {
        window.obTest?.ui.close();
        const mode = ${JSON.stringify(mode)};
        const ipc = new (require('events').EventEmitter)();
        const log = { scans: 0, installs: 0, claims: 0, completed: 0, features: 0, located: 0 };
        ipc.invoke = async (ch, arg) => {
          if (ch === 'community:setup') {
            log.scans++;
            if (['missing','officeFail','back'].includes(mode) && log.scans === 1) throw new Error('暂时读不到工具清单');
            if (mode === 'back') await new Promise(r=>setTimeout(r,500));
            const id = mode === 'change' ? 'codeagent' : mode.startsWith('codex') ? 'codex' : '';
            return { providers: id ? [{ id, installed: true }] : [] };
          }
          if (ch === 'api-gateway:get') return { gateway: { keySet: mode !== 'change' && (mode !== 'missing' || log.scans > 1) },
            providers: mode === 'codexRouted' ? { codex:{backend:'proxy',upstream:'gateway'} } : {} };
          if (ch === 'codeagent-pool:list') return { personal: {} };
          if (ch === 'harness:peek-all') return mode==='cold' ? {claude:null,dsh:null} :
            {claude:{verdict:'not-found'},dsh:{verdict:['dsh','missing'].includes(mode)?'ok':'not-found'}};
          if (ch === 'harness:locate') { log.located++; return {verdict:arg.id==='dsh'?'ok':'not-found'}; }
          if (ch === 'cli-tools:state') return mode==='change' && log.scans===1 ? null : { available: true, installed: {} };
          if (ch === 'optional-features:set') log.features++;
          if (ch === 'onboarding:prep-done') log.completed++;
          if (ch === 'cli-tools:install') { log.installs++; return { ok: false, error: '下载中断' }; }
          if (ch === 'api-gateway:claim-free') { log.claims++; return { ok: false, error: '模拟领取失败' }; }
          return { ok: true };
        };
        const store = new Map();
        const win = {localStorage: {getItem: k => store.get(k), setItem: (k,v) => store.set(k,v)}};
        const ui = require('../renderer/onboarding').createUi({doc: document, win, ipcRenderer: ipc, isCompany: true, claim: true, prepMode: 'full'});
        window.obTest = {ui, log, store};
        void ui.resume(mode === 'officeFail' ? 'office' : 'agent');
        return true;
      })()`);
      await s.until('!!document.querySelector("#onboarding [data-ob-fix], #onboarding .ob-ok")', '出现结论或处理按钮');
    };
    const read = async () => JSON.parse(await s.cdp.eval(`JSON.stringify({...obTest.log, kind: obTest.store.get('hub:lastSessionKind') || '', summary: document.querySelector('#onboarding .fr-sum')?.textContent || '', tool: document.querySelector('[data-ob-row="tool"] .fr-d')?.textContent || ''})`));
    const results = {};
    for (const mode of ['codex','dsh','missing','skip','codexRouted','cold','change','officeFail','back']) {
      await start(mode);
      if (mode === 'change') {
        assert.equal(await click(s.cdp, '[data-ob-fix="use-free"]'), true);
        await s.until('!!document.querySelector("[data-ob-fix=recheck]")','换免费模型检查未完成');
        await click(s.cdp, '[data-ob-fix="recheck"]');
        await s.until('obTest.log.claims === 1', '重查保留免费模型选择');
      }
      if (mode === 'back') {
        await click(s.cdp, '[data-ob-fix="recheck"]');
        await click(s.cdp, '[data-ob="back"]');
        await s.until('!!document.querySelector("#onboarding .ob-tile") && !document.querySelector("#onboarding .ob-st .run")','返回选择页后检查结束');
        await s.cdp.eval('obTest.ui.close()');
        continue;
      }
      if (mode === 'skip') await click(s.cdp, '[data-ob-for="tool"][data-ob-fix="skip"]');
      assert.equal(await s.cdp.eval(scrollFree), true, mode + ' 一屏可见');
      results[mode] = await read();
      if (mode === 'missing') {
        await shot(s.cdp, '20261212-firstuse-detect.png', 0);
        if (await click(s.cdp, '[data-ob-fix="recheck"]')) {
          await s.until('!!document.querySelector("#onboarding .ob-ok")', '重新检查复用已安装的组件');
          results.recovered = await read();
        }
      }
      if (mode === 'skip') await shot(s.cdp, '20261212-firstuse-skip.png', 0);
      await click(s.cdp, '[data-ob="enter"]');
      results[mode].kind = (await read()).kind;
      if (mode === 'officeFail') {
        await s.until('obTest.log.features === 2','仅先进入仍启用办公功能');
        assert.equal((await read()).completed,0,'检测失败不写成准备完成，下次自动续跑');
      }
    }
    console.log(JSON.stringify(results));
    assert.equal(results.dsh.installs, 0);
    assert.match(results.dsh.tool, /DSH/);
    assert.equal(results.dsh.kind, 'deepseek-acp');
    assert.equal(results.missing.claims + results.missing.installs, 0);
    assert.equal(results.recovered.scans, 2);
    assert.equal(results.recovered.claims + results.recovered.installs, 0);
    assert.doesNotMatch(results.skip.summary, /全部就绪|自动进入/);
    assert.doesNotMatch(results.codex.summary, /全部就绪/);
    assert.equal(results.codexRouted.kind, 'codex');
    assert.equal(results.codexRouted.installs, 0);
    assert.equal(results.cold.kind, 'deepseek-acp');
    assert.equal(results.cold.installs, 0);
    assert.equal(results.cold.located, 2);
  } finally {
    await gracefulQuit(s.hub);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

(async () => {
  if (process.argv.includes('--only-first-use')) return scenarioFirstUse();
  if (process.argv.includes('--only-parallel')) return scenarioParallel();
  await scenarioFirstUse();
  await scenarioParallel();
  await scenarioResume();
  await scenarioOffice();
  await scenarioOldUser();
  await scenarioAgent();
})().then(() => { console.log('PASS 截图：' + out); process.exit(0); }, error => { console.error('FAIL', error); process.exit(1); });
