'use strict';
// #3053 官方市场技能「移除」与装前备份：隔离公司版 Hub + 独立 CDP，在技能广场真实界面里用鼠标点按钮。
//   主进程走真实 skill-plaza 处理器和真实 AgcInstaller；官方命令 agentcenter 换成 tests/fixtures/20261223-fake-agentcenter.js
//   （放在受限 PATH 最前面，按 -f 覆盖语义写 SKILL.md）。官方 / 内源目录用数据目录里的离线快照，不联网、不带任何账号。
// 四个场景：
//   S1 Claude 技能目录里已有用户自己的同名技能 → 点「一键安装」→ 用户那份原样挪进 <数据目录>/skill-plaza/backups/…/claude/<id>，界面写出备份位置，Hub 的那份装上
//   S2 点「移除」→ 只删 Hub 装进去的目录；备份不动；共享目录 ~/.agents/skills/<id> 里用户原有的同名技能不动
//   S3 备份失败（测试进程持有用户同名目录里 SKILL.md 的打开句柄，Windows 上目录改名会 EPERM）→ 不装、界面说原因、原文件还在
//   S4 旧版本装的（有同名目录、台账里没记录）→ 卡片和详情里没有「移除」；按按钮同一条 IPC 调移除 → 白话拒绝、什么都不删
// 用法：node tests/e2e-20261223-cloud-skill-remove-cdp.js   最后一行：CLOUD_REMOVE_DIGEST <json>；全过退出码 0。
const fs = require('node:fs'), os = require('node:os'), net = require('node:net'), path = require('node:path'), crypto = require('node:crypto');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const repo = path.resolve(__dirname, '..');
const shotsDir = path.join(repo, 'artifacts', '20261223-cloud-remove');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const leftWelink = dir => { try { return fs.readdirSync(dir, { recursive: true }).map(String).filter(p => /\.welink-cli[\\/]credentials\.json$/i.test(p)); } catch (e) { return ['扫描失败 ' + e.message]; } };

const S1 = 'mr-reviewer', S3 = 'code-tree-graph', S4 = 'codehub-mr-review'; // 都在 scenes.js 的官方精选里，不联网也有卡片

/** 目录树快照：相对路径 → 内容 sha256（比较「原样」用）。 */
function tree(dir) {
  const out = {};
  const walk = (abs, rel) => { for (const e of fs.readdirSync(abs, { withFileTypes: true })) { const a = path.join(abs, e.name), r = rel ? rel + '/' + e.name : e.name; if (e.isDirectory()) walk(a, r); else out[r] = crypto.createHash('sha256').update(fs.readFileSync(a)).digest('hex').slice(0, 16); } };
  try { walk(dir, ''); return out; } catch { return null; }
}
const same = (a, b) => !!a && !!b && JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

async function main() {
  fs.mkdirSync(shotsDir, { recursive: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-cloud-rm-')), home = path.join(root, 'home'), data = path.join(root, 'data'), bin = path.join(root, 'bin');
  const rel = p => String(p || '').split(root).join('<root>').replace(/\\/g, '/');
  const relText = t => String(t || '').split(root).join('<root>').split(root.replace(/\\/g, '/')).join('<root>');
  for (const d of [home, data, bin, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local'), path.join(root, 'empty'), path.join(root, 'work'),
    path.join(home, '.claude', 'skills'), path.join(home, '.cac', 'skills'), path.join(home, '.agents', 'skills')]) fs.mkdirSync(d, { recursive: true });
  const skill = (dir, name, body, extra = {}) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${body}\n---\n${body}\n`);
    for (const [f, t] of Object.entries(extra)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), t); }
  };
  const claudeDir = id => path.join(home, '.claude', 'skills', id), cacDir = id => path.join(home, '.cac', 'skills', id), agentsDir = id => path.join(home, '.agents', 'skills', id);
  // 用户自己的同名技能：SKILL.md 里的名字和目录名不同（自己改过名的常见情形），所以官方卡仍显示「一键安装」
  skill(claudeDir(S1), 'my-mr-notes', '我自己的 MR 检视笔记 v7', { 'notes/checklist.txt': '自己的检查单\n第 2 行\n' });
  skill(agentsDir(S1), 'my-shared-mr', '共享目录里我自己的 MR 版本');
  skill(claudeDir(S3), 'my-tree-notes', '我自己的调用链笔记');
  // 旧版本 Hub 装的：目录名、技能名都和官方一致，但台账里没有记录
  skill(claudeDir(S4), S4, '旧版本 Hub 装的官方正文');
  const before = { s1Claude: tree(claudeDir(S1)), s1Agents: tree(agentsDir(S1)), s3Claude: tree(claudeDir(S3)), s4Claude: tree(claudeDir(S4)) };

  // 官方 / 内源目录离线快照（< 1 天视为新鲜，full-catalog.js 直接用，不开 w3 页面）
  const { marketOrigin, toItem } = require('../core/skill-plaza/agentcenter-cloud');
  const origin = marketOrigin(require('../core/company-domain').knownDomain(data).domain);
  const items = [S1, S3, S4].map(id => toItem({ skillId: id, displayName: id, latestDescription: '官方市场技能 ' + id, downloadCount: 1000 }, 'skill'));
  const at = Date.now() - 60000;
  fs.writeFileSync(path.join(data, 'skill-plaza-official-v1.json'), JSON.stringify({ ok: true, items, stats: null, counts: {}, totals: {}, origin, length: items.length, at }));
  fs.writeFileSync(path.join(data, 'skill-plaza-inner-v1.json'), JSON.stringify({ ok: true, items: [], origin, length: 0, at }));

  // 假官方命令放在受限 PATH 第一位（AgcInstaller.find → findAgc 先查 PATH）
  const agcLog = path.join(root, 'fake-agc.log');
  fs.writeFileSync(path.join(bin, 'agentcenter.cmd'), `@echo off\r\nset "FAKE_AGC_LOG=${agcLog}"\r\n"${process.execPath}" "${path.join(__dirname, 'fixtures', '20261223-fake-agentcenter.js')}" %*\r\n`);
  const agcCalls = () => { try { return fs.readFileSync(agcLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
  const ledger = () => { try { return JSON.parse(fs.readFileSync(path.join(data, 'skill-plaza', 'imports.json'), 'utf8')); } catch { return {}; } };
  const ledgerKey = id => { const e = ledger()['cloud:skill:' + id]; return e ? { targets: (e.targets || []).map(t => ({ target: t.target, dir: rel(t.dir) })) } : null; };
  const backupsOf = (id, target) => { const b = path.join(data, 'skill-plaza', 'backups'); try { return fs.readdirSync(b).filter(n => n.endsWith('-' + id)).map(n => path.join(b, n, target, id)).filter(p => fs.existsSync(p)); } catch { return []; } };

  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32'), pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = { USERPROFILE: home, HOME: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), CLAUDE_HUB_HOME_DIR: home, CLAUDE_HUB_E2E_FAKE_HOME: '1',
    AI_HUB_WORKSPACE_ROOT: path.join(root, 'work'), [pathKey]: [bin, path.dirname(process.execPath), system].join(';'), CLAUDE_HUB_WELINK_CLI: path.resolve(__dirname, 'fixtures/welink-cli-standin.js'),
    AI_HUB_CODEAGENT_CONFIG_DIR: path.join(home, '.cac'), AI_HUB_PLAZA_CATALOG_URL: '0', HUB_SESSION_SEARCH_DISABLE_NATIVE: '1',
    CLAUDE_HUB_ASSISTANT_TIMER: '0', CLAUDE_HUB_COMPANY_ASSISTANT: '0', CLAUDE_HUB_FORUM_TIMER: '0', CLAUDE_HUB_ATTENDANCE_TIMER: '0', CLAUDE_HUB_W3_TIMER: '0', CLAUDE_HUB_BRIDGE_TIMER: '0',
    CLAUDE_HUB_EGRESS_FIXTURE: JSON.stringify({ domestic: { ok: false, error: 'offline test' }, foreign: { ok: false, error: 'offline test' } }),
    CODEX_HOME: '', CLAUDE_CONFIG_DIR: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '', DEEPSEEK_API_KEY: '' };
  for (const p of ['CODEX', 'CLAUDE', 'KIMI', 'GEMINI']) env[`HUB_SESSION_SEARCH_${p}_ROOTS`] = path.join(root, 'empty');

  const digest = { scenarios: {}, shots: [], failures: [] };
  const record = (key, pass, evidence) => { digest.scenarios[key] = { pass, ...evidence }; if (!pass) digest.failures.push(key + '：' + (evidence.error || '检查未通过')); console.log(key, pass ? 'PASS' : 'FAIL', JSON.stringify(evidence)); };
  let hub, c, lock = null;
  const t0 = Date.now();
  try {
    hub = await launchIsolatedHub({ entryPath: repo, cwd: repo, dataDir: data, port: await freePort(), windowMode: 'hidden', label: 'cloud-skill-remove', extraEnv: env });
    c = await connectFirstPage(hub, t => /index\.html/.test(t.url), { waitMainMs: 60000 });
    const ev = e => c.eval(e);
    const until = async (e, what, ms = 60000) => { for (const end = Date.now() + ms; Date.now() < end;) { try { const v = await ev(e); if (v) return v; } catch { /* 载入中 */ } await sleep(120); } throw new Error('等待超时：' + what); };
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const P = '#skill-plaza-page';
    // 真实鼠标点：先滚进视口，确认点中的就是这个元素（没被遮住）再按下松开
    const click = async sel => {
      const p = await ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return null;e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,h=document.elementFromPoint(x,y);return h&&(h===e||e.contains(h))?{x,y}:{blocked:String(h&&(h.id||h.className))}})()`);
      if (!p) throw new Error('找不到 ' + sel);
      if (p.blocked !== undefined) throw new Error(`${sel} 被 ${p.blocked} 挡住`);
      for (const type of ['mousePressed', 'mouseReleased']) await c.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, x: p.x, y: p.y });
    };
    const shot = async name => { await sleep(400); const s = await c.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(shotsDir, `20261223-cloud-remove-${name}.png`); fs.writeFileSync(f, Buffer.from(s.data, 'base64')); digest.shots.push(path.relative(repo, f).replace(/\\/g, '/')); };
    // 在广场搜索框里输入（只触发本地筛选；不按回车，不去搜全公司官方市场）
    const search = async q => {
      await click(`${P} .spz-search`);
      await ev(`(()=>{const i=document.querySelector('${P} .spz-search');i.select();return true})()`);
      await c.send('Input.insertText', { text: q });
      await sleep(400);
    };
    // 卡片：按卡片上的编号或合并编号认（同名多源会合成一张卡）
    const cardsFor = id => ev(`[...document.querySelectorAll('${P} .spz-card')].map(e=>({id:e.dataset.id,use:e.dataset.use,source:e.dataset.source,text:e.innerText.replace(/\\s+/g,' ').trim(),buttons:[...e.querySelectorAll('[data-spz]')].map(b=>b.dataset.spz+':'+b.textContent.trim())})).filter(x=>x.id===${JSON.stringify('cloud:skill:' + id)}||x.id.endsWith(':'+${JSON.stringify(id)})||x.text.includes(${JSON.stringify(id)}))`);
    const cardSel = id => `${P} .spz-card[data-id=${JSON.stringify('cloud:skill:' + id)}]`;
    const noteText = () => ev(`(()=>{const n=document.querySelector('${P} .spz-note');return n&&!n.hidden?n.textContent.replace(/\\s+/g,' ').trim():''})()`);
    const settledNote = what => until(`(()=>{const n=document.querySelector('${P} .spz-note');return n&&!n.hidden&&!n.classList.contains('running')&&n.textContent.trim()?n.textContent.replace(/\\s+/g,' ').trim():''})()`, what, 90000);
    const idle = () => until(`!document.querySelector('${P} .spz-note.running') && ![...document.querySelectorAll('${P} .spz-btn')].some(b=>/中…|中\\.\\.\\./.test(b.textContent))`, '广场空闲', 60000);

    // 像用户一样打开技能广场：点左栏「广场」按钮；按钮被收起时退回同一个打开函数
    await until(`window.__hubEarlyClicks?.ready ? window.__hubEarlyClicks.ready() : true`, '启动收尾', 60000).catch(() => {});
    await until(`typeof window.__skillPlazaShow==='function'`, '技能广场入口');
    let openedBy = 'rail-button';
    try { await click('#btn-skill-plaza'); } catch (e) { openedBy = 'window.__skillPlazaShow（' + e.message + '）'; await ev('window.__skillPlazaShow(), true'); }
    await until(`(()=>{const p=document.querySelector('${P}');return p&&!p.hidden})()`, '广场页打开', 20000);
    await until(`document.querySelectorAll('${P} .spz-card').length>0 && !document.querySelector('${P} .spz-empty')`, '广场卡片出现', 60000);
    await sleep(1500); // 本机扫描 + 官方快照 + 员工助手插件三路都回来
    digest.openedBy = openedBy;

    // ---------- S4：旧版本装的（没有台账记录）→ 没有「移除」，IPC 也拒绝 ----------
    try {
      await search(S4);
      const cards = await cardsFor(S4);
      const target = cards.find(x => x.use === 'installed');
      await click(`${P} .spz-card[data-id=${JSON.stringify(target ? target.id : 'none')}] .spz-ct`).catch(() => {});
      const drawer = await until(`(()=>{const d=document.querySelector('${P} .spz-drawer:not([hidden])');return d?{text:d.innerText.replace(/\\s+/g,' ').slice(0,300),buttons:[...d.querySelectorAll('[data-spz]')].map(b=>b.dataset.spz+':'+b.textContent.trim())}:null})()`, 'S4 详情抽屉', 10000).catch(() => null);
      await shot('s4-old-version-no-remove');
      const r = await ev(`require('electron').ipcRenderer.invoke('skill-plaza:remove',{id:${JSON.stringify('cloud:skill:' + S4)}})`);
      const after = tree(claudeDir(S4));
      const noRemove = !!target && !target.buttons.some(b => b.startsWith('remove')) && !!drawer && !drawer.buttons.some(b => b.startsWith('remove'));
      const refused = r && r.ok === false && /不是由当前版本的 Hub 记录安装的/.test(r.error || '');
      record('S4_old_version', noRemove && refused && same(before.s4Claude, after) && !ledgerKey(S4), {
        card: target ? { id: target.id, use: target.use, source: target.source, buttons: target.buttons } : null, drawerButtons: drawer && drawer.buttons,
        ipcRemove: r, dirAfter: { path: rel(claudeDir(S4)), unchanged: same(before.s4Claude, after) }, ledger: ledgerKey(S4) });
      await ev(`document.querySelector('${P} .spz-drawer [data-spz="close-detail"]')?.click(), true`);
    } catch (e) { record('S4_old_version', false, { error: e.message }); }

    // ---------- S1：用户已有同名技能 → 点「一键安装」→ 先备份再装 ----------
    let s1Backup = null;
    try {
      await search(S1);
      const cards = await cardsFor(S1);
      const official = cards.find(x => x.id === 'cloud:skill:' + S1);
      if (!official || !official.buttons.some(b => b.startsWith('import'))) throw new Error('官方卡没有「一键安装」：' + JSON.stringify(cards));
      await shot('s1-before-install');
      await click(`${cardSel(S1)} [data-spz="import"]`);
      const text = await settledNote('S1 安装结果');
      await idle();
      await shot('s1-installed-backup-note');
      const backups = backupsOf(S1, 'claude');
      s1Backup = backups[0] || null;
      const hubCopy = fs.existsSync(path.join(claudeDir(S1), 'SKILL.md')) ? fs.readFileSync(path.join(claudeDir(S1), 'SKILL.md'), 'utf8') : '';
      const backupIdentical = same(before.s1Claude, tree(s1Backup));
      const mentions = !!s1Backup && (text.includes(s1Backup) || relText(text).includes(rel(s1Backup)));
      const calls = agcCalls().filter(x => x.argv[2] === S1).map(x => ({ client: x.argv[4], f: x.argv.includes('-f'), code: x.code, dir: rel(x.dir) }));
      const lk = ledgerKey(S1);
      record('S1_backup_then_install', backups.length === 1 && backupIdentical && mentions && /官方正文（假官方命令写入）/.test(hubCopy) && /name: mr-reviewer/.test(hubCopy)
        && !!lk && lk.targets.some(t => t.target === 'claude'), {
        uiText: relText(text), backup: rel(s1Backup), backupIdentical, backupFiles: tree(s1Backup), hubCopyHead: hubCopy.split('\n').slice(0, 4).join(' | '),
        agcCalls: calls, ledger: lk, sharedUserCopyUnchanged: same(before.s1Agents, tree(agentsDir(S1))) });
    } catch (e) { record('S1_backup_then_install', false, { error: e.message, ui: relText(await noteText().catch(() => '')) }); }

    // ---------- S2：点「移除」→ 只删 Hub 装的；备份、共享目录里用户的同名技能不动 ----------
    try {
      if (!ledgerKey(S1)) throw new Error('S1 没留下安装记录，无法验证移除');
      const owned = ledgerKey(S1).targets.map(t => t.target);
      await search(S1);
      // 这次是「部分安装」（共享目录保留了用户自己的版本）：卡片底部「移除」和「重试」并排，不用点进详情（#3053）
      const cards = await cardsFor(S1);
      const card = cards.find(x => x.id === 'cloud:skill:' + S1) || cards.find(x => /MR 风险分析/.test(x.text));
      if (!card) throw new Error('找不到装好的卡片：' + JSON.stringify(cards));
      const found = card.id;
      if (!card.buttons.some(b => b.startsWith('remove'))) throw new Error('部分安装的卡片上没有「移除」：' + JSON.stringify(card.buttons));
      const where = 'card';
      const drawerButtons = where === 'drawer' ? await ev(`[...document.querySelectorAll('${P} .spz-drawer:not([hidden]) [data-spz]')].map(b=>b.dataset.spz+':'+b.textContent.trim())`) : null;
      await shot('s2-remove-button');
      const backupBefore = tree(s1Backup);
      const openConfirmation = () => click(where === 'drawer' ? `${P} .spz-drawer:not([hidden]) [data-spz="remove"]` : `${P} .spz-card[data-id=${JSON.stringify(found)}] [data-spz="remove"]`);
      const verifyPrompt = async () => {
        const copy = await until("document.querySelector('dialog.spz-remove[open] p')?.textContent", '移除范围');
        if (!owned.length || (owned.includes('claude') && !/Claude/.test(copy))
          || (owned.includes('codeagent') && !/CodeAgent/.test(copy)) || /Codex|共享目录/.test(copy)) throw Error('移除位置与登记不一致');
      };
      const original = [tree(claudeDir(S1)), tree(cacDir(S1)), tree(agentsDir(S1))];
      await openConfirmation();
      await verifyPrompt();
      await click('.spz-remove[open] button:first-child');
      await until("!document.querySelector('dialog.spz-remove')", '取消移除');
      digest.cancelled = [tree(claudeDir(S1)), tree(cacDir(S1)), tree(agentsDir(S1))]
        .every((after, i) => after ? same(original[i], after) : !original[i])
        && same(backupBefore, tree(s1Backup)) && ledgerKey(S1)?.targets.length === owned.length;
      if (!digest.cancelled) throw Error('取消后原件、安装记录或备份发生变化');
      await openConfirmation();
      await verifyPrompt();
      await click('.spz-remove[open] [data-confirm-remove]');
      // 成功时界面弹一句提示（toast），没删干净时在提示条里说原因
      const ui = await until(`(()=>{const t=document.body.innerText;const m=t.match(/[^\\n]*(已移除|没删干净|没移除)[^\\n]*/);return m?m[0].trim():''})()`, 'S2 移除结果', 30000);
      await idle();
      await shot('s2-after-remove');
      const gone = { claude: !fs.existsSync(claudeDir(S1)), codeagent: !fs.existsSync(cacDir(S1)) };
      const backupUntouched = same(backupBefore, tree(s1Backup)) && same(before.s1Claude, tree(s1Backup));
      const sharedUntouched = same(before.s1Agents, tree(agentsDir(S1)));
      const lk = ledgerKey(S1);
      const removeBtnLeft = (await cardsFor(S1)).some(x => x.buttons.some(b => b.startsWith('remove')));
      record('S2_remove_only_hub_dirs', owned.every(t => gone[t]) && backupUntouched && sharedUntouched && !lk && !owned.includes('agents'), {
        clickedCard: found, removeButtonIn: where, drawerButtons, cardButtonsBefore: cards.map(x => ({ id: x.id, buttons: x.buttons })), uiText: relText(ui), ledgerTargetsBefore: owned,
        deleted: Object.fromEntries(owned.map(t => [t, t === 'claude' ? rel(claudeDir(S1)) : t === 'codeagent' ? rel(cacDir(S1)) : t])), gone,
        backup: { path: rel(s1Backup), untouched: backupUntouched }, sharedUserCopy: { path: rel(agentsDir(S1)), untouched: sharedUntouched, head: fs.readFileSync(path.join(agentsDir(S1), 'SKILL.md'), 'utf8').split('\n')[1] },
        ledgerAfter: lk, removeButtonStillShown: removeBtnLeft });
    } catch (e) { record('S2_remove_only_hub_dirs', false, { error: e.message }); }

    // ---------- S3：备份失败（持有用户同名目录里文件的打开句柄）→ 不装、说原因、原文件在 ----------
    try {
      // 方法：本测试进程 fs.openSync 打开 ~/.claude/skills/<id>/SKILL.md 不关。Windows 上目录里有打开的文件时，目录改名（fs.renameSync）报 EPERM，
      // Hub 的备份第一步就是同盘 rename，于是备份失败。只读打开，不挡 Hub 读技能清单；测完关闭句柄。
      lock = fs.openSync(path.join(claudeDir(S3), 'SKILL.md'), 'r');
      const callsBefore = agcCalls().length;
      await search(S3);
      const cards = await cardsFor(S3);
      if (!cards.some(x => x.id === 'cloud:skill:' + S3 && x.buttons.some(b => b.startsWith('import')))) throw new Error('官方卡没有「一键安装」：' + JSON.stringify(cards));
      await click(`${cardSel(S3)} [data-spz="import"]`);
      const text = await settledNote('S3 安装结果');
      await idle();
      await shot('s3-backup-failed');
      const callsS3 = agcCalls().slice(callsBefore).filter(x => x.argv[2] === S3);
      const original = same(before.s3Claude, tree(claudeDir(S3)));
      const noHubCopy = !fs.existsSync(cacDir(S3));
      record('S3_backup_fails_no_install', /备份失败/.test(text) && /没有安装/.test(text) && original && noHubCopy && callsS3.length === 0 && !ledgerKey(S3) && backupsOf(S3, 'claude').length === 0, {
        method: 'test process holds fs.openSync(<id>/SKILL.md) -> rename of the dir fails with EPERM', uiText: relText(text), originalUnchanged: original,
        originalHead: fs.readFileSync(path.join(claudeDir(S3), 'SKILL.md'), 'utf8').split('\n')[1], agcCallsForId: callsS3.length, codeagentCopy: noHubCopy ? 'none' : rel(cacDir(S3)),
        ledger: ledgerKey(S3), backups: backupsOf(S3, 'claude').map(rel) });
    } catch (e) { record('S3_backup_fails_no_install', false, { error: e.message, ui: relText(await noteText().catch(() => '')) }); }
    finally { if (lock !== null) { try { fs.closeSync(lock); } catch { /* 已关 */ } lock = null; } }
  } catch (e) { digest.failures.push('fatal：' + e.message); }
  finally {
    if (lock !== null) try { fs.closeSync(lock); } catch { /* 已关 */ }
    try { await c?.close(); } catch { /* 已断 */ }
    if (hub) digest.exit = await gracefulQuit(hub).catch(e => ({ error: e.message }));
  }
  digest.welinkCopies = leftWelink(root); if (digest.welinkCopies.length) digest.failures.push('测试目录里有 WeLink 登录文件');
  for (const k of ['S1_backup_then_install', 'S2_remove_only_hub_dirs', 'S3_backup_fails_no_install', 'S4_old_version']) if (!digest.scenarios[k]) digest.failures.push(k + '：没跑到');
  digest.seconds = Math.round((Date.now() - t0) / 1000);
  try { fs.rmSync(root, { recursive: true, force: true }); digest.tempCleaned = true; } catch (e) { digest.tempCleaned = false; digest.failures.push('临时目录没删掉：' + e.code); }
  digest.pass = digest.failures.length === 0;
  if (process.argv.includes('--brief')) {
    // 跨机只需回传场景、失败类型与清理结果。完整截图和临时路径不离开测试目录。
    const reasons = ['等待超时', '移除位置', '取消后', '没有', '找不到', '挡住', '备份失败', 'EPERM', 'EACCES', 'ENOENT', 'TypeError'];
    const scenarios = Object.entries(digest.scenarios).map(([key, s]) => [key, !!s.pass, reasons.filter(tag => s.error?.includes(tag))]);
    console.log(JSON.stringify({ scenarios, pass: digest.pass, cancelled: digest.cancelled, clean: digest.tempCleaned,
      loginFiles: digest.welinkCopies.length, failures: digest.failures.length, seconds: digest.seconds }));
  } else console.log('CLOUD_REMOVE_DIGEST ' + JSON.stringify(digest));
  process.exitCode = digest.pass ? 0 : 1;
}
main().catch(e => { console.error(e); process.exitCode = 1; });
