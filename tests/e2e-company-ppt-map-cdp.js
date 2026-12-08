'use strict';
// PPT 页「库地图」Tab 端到端（r28g，2026-11-17）：真实隔离 Hub 窗口（无头）+ CDP 鼠标键盘。
// 虚构素材库：python-pptx 合成 12 份稿；索引走 Hub 自带的 Python 索引（legacyPython），分类的低档模型是 codeagent.cmd 替身（node 脚本按页面文字回 JSON）。
// 场景：全新无索引 → 就地「先建索引」→ 建好自动分类 → 树/页/原页预览一屏不滚动 → 改名 → 「移到」 → 按页面类型分组 → 抽查 50 页出准确率 → 模型不通时只用规则并说原因。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const assert = require('node:assert/strict'), { spawnSync } = require('node:child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const j = JSON.stringify, sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const port = () => new Promise(resolve => { const server = net.createServer(); server.listen(0, '127.0.0.1', () => { const p = server.address().port; server.close(() => resolve(p)); }); });
const out = process.env.PPT_UI_OUT || path.resolve(__dirname, '../artifacts', `ppt-map-${Date.now()}`);
function run(exe, args, options = {}) { const r = spawnSync(exe, args, { windowsHide: true, encoding: 'utf8', timeout: 180000, ...options }); assert.equal(r.status, 0, r.error?.message || r.stderr || r.stdout); return r.stdout; }

// 12 份虚构稿，每份 6 页：封面 + 5 页正文；有的标题规则能判，有的（「整体情况」「补充说明」）规则拿不准、交给模型。
const PY = `
import sys, os, json
from pptx import Presentation
from pptx.util import Pt
root = sys.argv[1]
DECKS = json.loads(open(sys.argv[2], encoding='utf-8').read())
for d in DECKS:
    p = Presentation(); p.slide_width, p.slide_height = Pt(960), Pt(540)
    for i, (title, body) in enumerate(d['pages']):
        s = p.slides.add_slide(p.slide_layouts[1] if i else p.slide_layouts[0])
        s.shapes.title.text = title
        s.placeholders[1].text = body
    target = os.path.join(root, d['folder'], d['name'])
    os.makedirs(os.path.dirname(target), exist_ok=True); p.save(target)
`;
const TOPICS = [['节能', '小区关断与功控节能', '关断 功率 能耗'], ['调度', 'MU-MIMO 配对调度', '调度 PRB 配对 QoS'], ['信道', 'SRS 信道外推', '信道 SRS CSI 测量'], ['AI', '大模型数据标注', 'AI 数据 样本 训练']];
const KINDS = [['评审', 'TR4 评审材料'], ['周报', 'W45 双周例会'], ['分享', 'TechTalk 培训分享']];
function decks() {
  const list = [];
  for (const [ti, [short, topic, words]] of TOPICS.entries()) for (const [ki, [kind, deckName]] of KINDS.entries()) {
    const n = ti * 3 + ki + 1;
    list.push({ folder: `项目${short}`, name: `202610${String(10 + n).padStart(2, '0')}-${topic}-${deckName}.pptx`, pages: [
      [`${topic} ${deckName}`, `虚构课题组 · 2026 年 10 月 · ${kind}`],
      [`${topic}的问题与挑战`, `现状痛点：${words} 指标波动较大，瓶颈在于测量开销`],
      [`${topic}方案架构`, `整体方案设计：${words}，框架分三层，算法流程见下`],
      [`${topic}仿真增益`, `仿真结果：${words} 性能增益 8%，外场验证中`],
      ['整体情况', `这一页讲了很多关于${short}的${words}，还有 ${n} 个课题的整体情况与安排`],
      [`补充说明 ${n}`, `这一页讲了很多补充内容，涉及${words}以及后续安排`],
    ] });
  }
  return list;
}
// 模型替身：按 prompt 里每页文字给类别；quote 取页内一段原文（真模型也必须逐字引用，过不了核对就记「待人工」）。
// down.flag 存在时模拟「CodeAgent 调不通」（退出码 3 + 报错原因）。
const STUB = `
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log('Usage: -p --model --output-format --effort --max-turns --disable-update'); process.exit(0); }
if (fs.existsSync(path.join(__dirname, 'down.flag'))) { console.error('\\x1b[90m┌──┐\\x1b[0m │ 模型权限未开通（替身模拟）\\x1b[0m [90m'); process.exit(3); }
let input = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', d => input += d); process.stdin.on('end', () => {
  fs.appendFileSync(path.join(__dirname, 'calls.log'), args[args.indexOf('--model') + 1] + '\\n');
  const rows = [];
  for (const part of input.split('\\n### id=').slice(1)) {
    const nl = part.indexOf('\\n'), head = part.slice(0, nl), text = part.slice(nl + 1).trim();
    const id = head.split(/\\s+/)[0];
    const topics = [['节能', '节能'], ['调度', '调度与资源分配'], ['信道', '信道与感知'], ['AI', 'AI 模型与数据']].filter(([w]) => text.includes(w)).map(([, t]) => t);
    rows.push({ id, pageType: /整体情况/.test(text) ? '进展与计划' : '结论摘要', topics, quote: text.replace(/\\s+/g, ' ').slice(0, 7) });
  }
  console.log(JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify(rows) }));
});`;

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-map-e2e-')), dataDir = path.join(root, 'data'), assistantDir = path.join(dataDir, 'company-assistant');
  const library = path.join(root, '20261117-虚构素材库'), bin = path.join(root, 'codeagent-bin');
  for (const dir of [assistantDir, library, bin, out]) fs.mkdirSync(dir, { recursive: true });
  const pyFile = path.join(root, 'make_decks.py'), spec = path.join(root, 'decks.json');
  fs.writeFileSync(pyFile, PY, 'utf8'); fs.writeFileSync(spec, j(decks()), 'utf8');
  run('python', ['-I', pyFile, library, spec]);
  fs.writeFileSync(path.join(bin, 'stub.js'), STUB, 'utf8');
  const codeagent = path.join(bin, 'codeagent.cmd');
  fs.writeFileSync(codeagent, `@"${process.execPath}" "%~dp0stub.js" %*\r\n`);
  // 全新用户：没选素材文件夹、没索引、没装 PPT Doctor（legacyPython 走 Hub 自带的 Python 索引）
  const settingsFile = path.join(assistantDir, 'settings.json');
  fs.writeFileSync(settingsFile, j({ enabled: false, ppt: { legacyPython: true, roots: [] } }));
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), j({ assistant: true, forum: false }));
  const welinkStub = path.join(root, 'welink-disabled.js');
  fs.writeFileSync(welinkStub, 'process.stdout.write(JSON.stringify({ authenticated: false, loggedIn: false }));');
  const result = { provenance: '真实隔离Hub/CDP鼠标键盘 + 真实Python索引 + 合成虚构pptx + codeagent.cmd 替身（真子进程、隐藏窗口）', root, checks: [], shots: [] };
  let hub, c;
  const wait = async (expr, label, timeout = 30000) => { const end = Date.now() + timeout; while (Date.now() < end) { if (await c.eval(expr)) return; await sleep(250); } throw new Error('timeout: ' + label + ' · status=' + await c.eval('document.querySelector("[data-pptg-status]")?.textContent||""')); };
  const point = async selector => c.eval(`(()=>{const e=document.querySelector(${j(selector)});if(!e)throw new Error('missing selector '+${j(selector)});e.scrollIntoView({block:'nearest'});const b=e.getBoundingClientRect();return{x:b.x+b.width/2,y:b.y+b.height/2}})()`);
  const click = async (selector, clickCount = 1) => { const r = await point(selector); for (let i = 1; i <= clickCount; i++) { await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...r, button: 'left', clickCount: i }); await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...r, button: 'left', clickCount: i }); } };
  const key = async k => { await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, text: k.length === 1 ? k : undefined, code: k.length === 1 ? 'Digit' + k : k }); await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k }); };
  const expand = async node => { if (await c.eval(`document.querySelector(${j(node)}).getAttribute('aria-expanded')!=='true'`)) await click(node + ' [data-pptg="toggle"]'); };
  const shot = async name => { const image = await c.send('Page.captureScreenshot', { format: 'png' }); const target = path.join(out, `20261117-ppt-map-${name}-m81.png`); fs.writeFileSync(target, Buffer.from(image.data, 'base64')); result.shots.push(target); };
  const invoke = (action, payload = {}) => c.eval(`ipcRenderer.invoke(${j('company-assistant:' + action)},${j(payload)})`);
  const status = () => c.eval('document.querySelector("[data-pptg-status]").textContent');
  // 一屏：PPT 页内容区不出现纵向滚动；树节点、页列表都在各自可见区域内。
  const oneScreen = async label => {
    const m = await c.eval(`(()=>{const s=document.querySelector('#company-ppt-page .pptw-scroll');const inside=(box,sel)=>{const b=document.querySelector(box);if(!b)return{n:0,out:0};const r=b.getBoundingClientRect(),xs=[...b.querySelectorAll(sel)];return{n:xs.length,out:xs.filter(x=>x.getBoundingClientRect().bottom>r.bottom+1).length}};
      return{scroll:s.scrollHeight-s.clientHeight,doc:document.documentElement.scrollHeight-innerHeight,tree:inside('[data-pptg-tree]','.pptg-node'),list:inside('[data-pptg-list]','.pptg-item')}})()`);
    assert.ok(m.scroll <= 1 && m.doc <= 1, `${label}：页面出现纵向滚动 ${m.scroll}/${m.doc}px`);
    assert.equal(m.tree.out, 0, `${label}：有树节点超出一屏`);
    assert.equal(m.list.out, 0, `${label}：有页超出一屏`);
    return m;
  };
  const idle = () => wait(`(()=>{const s=document.querySelector("[data-pptg-status]");return s&&s.dataset.state!=="busy"&&/已整理：/.test(s.textContent)})()`, 'map idle', 240000);
  try {
    hub = await launchIsolatedHub({ dataDir, port: await port(), windowMode: 'hidden', label: 'ppt-map', extraEnv: { CLAUDE_HUB_COMPANY_ASSISTANT: '1', HUB_SESSION_SEARCH_CLAUDE_ROOTS: path.join(root, 'none'), CLAUDE_HUB_WELINK_CLI: welinkStub, PPTX_FINDER_DATA_DIR: path.join(root, 'pptx-finder'), AI_HUB_CODEAGENT_COMMAND: codeagent } });
    c = await connectFirstPage(hub); await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await wait('!!document.getElementById("btn-company-ppt")', 'PPT nav'); await click('#btn-company-ppt');

    // 1) 全新用户：没有索引 → 库地图 Tab 就地「先建索引」
    await wait('!!document.querySelector(\'[data-ppt-tab="map"]\')', 'map tab');
    await click('[data-ppt-tab="map"]');
    await wait('!document.querySelector("[data-ppt-map-panel]").hidden && !document.querySelector("[data-pptg-guide]").hidden', 'need-index guide');
    assert.equal(await c.eval('document.querySelector("[data-ppt-search-panel]").hidden'), true, '库地图 Tab 不显示找页面板');
    assert.match(await c.eval('document.querySelector("[data-pptg-guide]").textContent'), /先建索引/);
    await shot('01-need-index');
    result.checks.push('全新用户：库地图 Tab 就地显示「库地图要先有素材索引」和「先建索引」按钮');

    // 用户在文件夹对话框里选了虚构素材库（对话框本身无法自动化：直接写入它保存的同一设置），再点「先建索引」
    fs.writeFileSync(settingsFile, j({ enabled: false, ppt: { legacyPython: true, roots: [library] } }));
    const t0 = Date.now();
    await click('[data-pptg="build-index"]');
    await idle();
    const firstSeconds = ((Date.now() - t0) / 1000).toFixed(1);
    const st1 = (await invoke('ppt-map-state'));
    assert.equal(st1.files, 12, '12 份稿都进了库地图'); assert.equal(st1.pages, 72);
    assert.ok(st1.counts.rule > 0, '本地规则快速归类生效');
    const s1 = await status();
    assert.match(s1, /12 份文稿、72 页/);
    result.checks.push(`先建索引 → 自动分类：${firstSeconds} 秒后 12 份 72 页全部归类（规则 ${st1.counts.rule} 页、模型 ${st1.counts.model} 页）；状态行：「${s1}」`);

    // 2) 树 / 页 / 原页预览：一屏不滚动（v3.x 扁平化为 2 级：主题 → 文件）
    await wait('document.querySelectorAll(".pptg-node").length>=4', 'tree nodes');
    const topLabels = await c.eval('[...document.querySelectorAll(".pptg-node .pptg-label")].map(x=>x.textContent.trim())');
    for (const t of ['节能', '调度与资源分配', '信道与感知', 'AI 模型与数据']) assert.ok(topLabels.some(x => x.startsWith(t)), `树里有主题「${t}」：${topLabels.join('|')}`);
    await expand('.pptg-node[data-id="t:节能"]');
    await wait('!!document.querySelector(\'.pptg-node.file[data-id^="f:"]\')', 'expand topic');
    await click('.pptg-node[data-id="t:节能"]');
    await wait('document.querySelectorAll(".pptg-item").length>0', 'pages of topic');
    const firstItems = await c.eval('document.querySelectorAll(".pptg-item").length');
    await click('.pptg-item');
    await wait('!!document.querySelector("[data-pptg-detail] [data-pptg=open]")', 'detail open button');
    await wait('!document.querySelector("[data-pptg-detail] .pptw-pv-loading")&&!!document.querySelector("[data-pptg-detail] svg,[data-pptg-detail] img")', 'detail preview', 30000);
    const m1 = await oneScreen('主题节点');
    await shot('02-topic-pages');
    result.checks.push(`树：主题 → 文件；点「节能」中间列出 ${firstItems} 页（封面目录页不列），选中一页右边画出原页大图和「打开原页」；1440×900 页面无纵向滚动（树 ${m1.tree.n} 个节点、列表 ${m1.list.n} 页都在一屏内）`);

    // 页多时翻页：选一个文件节点后到上一级主题看 pager
    const pager = await c.eval('!!document.querySelector("[data-pptg-pager] [data-pptg=next]")');
    if (pager) { const before = await c.eval('document.querySelector(".pptg-item").dataset.id'); await click('[data-pptg-pager] [data-pptg=next]'); await wait(`document.querySelector(".pptg-item")?.dataset.id!==${j(before)}`, 'next page'); await oneScreen('翻到第二页'); result.checks.push('页列表按高度分页，翻页后仍一屏'); }

    // 3) 改名：主题「节能」→「节能降耗」，强制重分类后仍在
    await c.eval('(()=>{const n=document.querySelector(\'.pptg-node[data-id="t:节能"] [data-pptg=rename]\');n.style.opacity=1})()');
    await click('.pptg-node[data-id="t:节能"] [data-pptg=rename]');
    await wait('!!document.querySelector("[data-pptg-rename]")', 'rename input');
    await c.eval('(()=>{const i=document.querySelector("[data-pptg-rename]");i.select()})()');
    await c.send('Input.insertText', { text: '节能降耗' }); await key('Enter');
    await wait('[...document.querySelectorAll(".pptg-node .pptg-label")].some(x=>x.textContent.trim().startsWith("节能降耗"))', 'renamed');
    result.checks.push('改名：主题「节能」就地改成「节能降耗」（回车保存）');

    // 4) 左侧拖拽调整主题：把一份调度稿拖到「节能降耗」主题下（v3.6 去掉右侧重复下拉框，保留左侧拖拽）
    await expand('.pptg-node[data-id="t:调度与资源分配"]');
    await wait('[...document.querySelectorAll(".pptg-node.file")].some(n=>/MU-MIMO/.test(n.dataset.path||""))', 'schedule file node');
    const filePath = await c.eval('[...document.querySelectorAll(".pptg-node.file")].find(n=>/MU-MIMO/.test(n.dataset.path||"")).dataset.path');
    assert.equal(await c.eval('!!document.querySelector("[data-pptg-move]")'), false, '右侧不再显示重复的单独分类下拉框');
    await c.eval(`(()=>{
      const src=[...document.querySelectorAll('.pptg-node.file')].find(n=>n.dataset.path===${j(filePath)});
      const dst=document.querySelector('.pptg-node[data-id="t:节能"]');
      const dt=new DataTransfer();
      dt.setData('text/x-ppt-map-file', src.dataset.path);
      src.dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer:dt}));
      dst.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:dt}));
      dst.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:dt}));
      src.dispatchEvent(new DragEvent('dragend',{bubbles:true,dataTransfer:dt}));
    })()`);
    await wait(`(async()=>{const t=(await ipcRenderer.invoke('company-assistant:ppt-map-tree',{group:'topic'}));const find=(ns)=>ns.some(n=>n.path===${j(filePath)}&&n.moved||find(n.children||[]));const top=t.nodes.find(n=>n.id==='t:节能');return !!top&&find(top.children||[])})()`, 'moved under 节能', 15000);
    await shot('03-renamed-moved');
    result.checks.push(`左侧拖拽：把「${path.basename(filePath)}」从调度拖到「节能降耗」，树里带「已调整」标记且右侧无冗余下拉框`);

    // 强制全量重分类：改名和移动都还在
    await invoke('ppt-map-start', { mode: 'deck', restart: true });
    await sleep(800); await idle();
    const tree2 = (await invoke('ppt-map-tree', { group: 'topic' }));
    const top2 = tree2.nodes.find(n => n.id === 't:节能');
    assert.equal(top2?.label, '节能降耗', '改名在重分类后保留');
    const has = ns => ns.some(n => n.path === filePath || has(n.children || []));
    assert.ok(has(top2.children || []), '移动在重分类后保留');
    result.checks.push('重分类后，改名和移动都没被覆盖');

    // 4b) 展开分类超过单页容量时：第 2 页顶部自动置顶父分类行，且可直接点「收起」缩回（不必翻回第 1 页）
    await expand('.pptg-node[data-id="t:节能"]');
    await expand('.pptg-node[data-id="t:调度与资源分配"]');
    await expand('.pptg-node[data-id="t:信道与感知"]');
    await expand('.pptg-node[data-id="t:AI 模型与数据"]');
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 640, deviceScaleFactor: 1, mobile: false });
    await sleep(300);
    await wait('!!document.querySelector("[data-pptg=tree-next]:not([disabled])")', 'tree has page 2');
    await click('[data-pptg="tree-next"]');
    await sleep(150);
    // 如果刚好整页落在主题首行（非子文件续页），回第 1 页收起最后一个展开主题，使第 2 页首行必然落入跨页展开主题内
    if (!await c.eval('!!document.querySelector(".pptg-node.is-pinned")')) {
      await click('[data-pptg="tree-prev"]');
      await sleep(120);
      await c.eval('(()=>{const xs=[...document.querySelectorAll(".pptg-node[aria-expanded=true] [data-pptg=toggle]")]; xs[xs.length-1]?.click();})()');
      await sleep(120);
      await click('[data-pptg="tree-next"]');
      await sleep(150);
    }
    const pinnedInfo = await c.eval(`(()=>{
      const nodes=[...document.querySelectorAll('[data-pptg-tree] .pptg-node')];
      const first=nodes[0], second=nodes[1];
      return {
        count: nodes.length,
        pinned: first?.classList.contains('is-pinned') && first?.dataset.pinned === '1',
        id: first?.dataset.id || '',
        label: first?.querySelector('.pptg-name')?.textContent?.trim() || '',
        hasCollapseBtn: !!first?.querySelector('.pptg-pin-collapse'),
        secondIsFile: !!second?.classList.contains('file'),
      };
    })()`);
    assert.equal(pinnedInfo.pinned, true, '跨页展开时第 2 页首行必须置顶所属分类行：' + JSON.stringify(pinnedInfo));
    assert.equal(pinnedInfo.hasCollapseBtn, true, '置顶分类行必须提供就地「收起」按钮');
    assert.equal(pinnedInfo.secondIsFile, true, '置顶分类行紧接该分类的跨页子文稿');
    await oneScreen('跨页置顶第2页');
    await shot('04b-pinned-tree-page2');
    // 直接在第 2 页点置顶行的「收起」按钮：立即收起并自动定位回该主题，无需手动翻回第 1 页
    await click('.pptg-node.is-pinned .pptg-pin-collapse');
    await wait(`(()=>{const el=document.querySelector('.pptg-node[data-id=${j(pinnedInfo.id)}]');return !!el && !el.classList.contains('is-pinned') && el.getAttribute('aria-expanded')==='false'})()`, 'collapsed from page 2');
    await oneScreen('跨页就地收起后');
    result.checks.push(`跨页置顶收起：第 2 页顶部自动置顶「${pinnedInfo.label}」及「收起」按钮（一屏无溢出），直接点「收起」即折叠并回到该主题`);
    await c.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(300);

    // 5) 顶部全貌主题概览条 + 分类主题设置弹窗 + 保存新分类后给出「快速更新」与「全部交 AI 重判」双入口
    await wait('!document.querySelector("[data-pptg-overview]").hidden && document.querySelectorAll(".pptg-ov-pill").length>=4', 'overview pills');
    await click('[data-pptg="taxonomy"]');
    await wait('!document.querySelector("[data-pptg-pop]").hidden && !!document.querySelector(".pptg-tx-preview")', 'taxonomy modal');
    await shot('04-taxonomy-modal');
    // 切到自定义主题新增 L2G 并保存 → 校验双入口重分类确认弹窗
    await click('[data-pptg="tx-customize"]');
    await wait('!!document.querySelector("[data-pptg=tx-row-add]")', 'custom taxonomy editor');
    await click('[data-pptg="tx-row-add"]');
    await c.eval(`(()=>{const ls=[...document.querySelectorAll('[data-pptg-tx-label]')];const ks=[...document.querySelectorAll('[data-pptg-tx-kw]')];ls[ls.length-1].value='L2G';ks[ks.length-1].value='L2G, L2S';})()`);
    await click('[data-pptg="tx-save-custom"]');
    await wait('!!document.querySelector("[data-pptg=tx-rebuild]") && !!document.querySelector("[data-pptg=tx-rebuild-ai]")', 'tx-done rebuild modal');
    await shot('04c-taxonomy-rebuild-modal');
    await click('[data-pptg="pop-close"]');
    await wait('document.querySelector("[data-pptg-pop]").hidden', 'tx-done closed');
    // 恢复回默认无线预设，保持后续回归测试基线一致
    await invoke('ppt-map-taxonomy-save', { presetId: 'wireless' });
    await oneScreen('主题概览与分类弹窗');
    result.checks.push('全貌主题概览条与分类主题设置弹窗正常打开/关闭，新增主题保存后弹出「按新分类快速更新」与「全部交 AI 按新主题重判」双入口，一屏不滚动');

    // 6) 搜索节点名
    await click('[data-pptg-query]'); await c.send('Input.insertText', { text: '信道' });
    await wait('(()=>{const xs=[...document.querySelectorAll(".pptg-node .pptg-label")].map(x=>x.textContent);return xs.length>0&&xs.some(x=>/信道/.test(x))&&!xs.some(x=>/^AI 模型/.test(x))})()', 'node search');
    result.checks.push('顶部搜「信道」：树只剩名字匹配的节点');
    await c.eval('(()=>{const i=document.querySelector("[data-pptg-query]");i.value="";i.dispatchEvent(new Event("input",{bubbles:true}))})()');

    // 7) CodeAgent 调不通：新增一份无规则关键词的未归类稿触发 AI 补判，失败后用规则兜底并说清原因（不含终端控制码）
    fs.writeFileSync(path.join(bin, 'down.flag'), '1');
    const extraDir = path.join(library, '项目补充');
    fs.mkdirSync(extraDir, { recursive: true });
    run('python', ['-c', 'from pptx import Presentation; import sys; p=Presentation(); c=p.slides.add_slide(p.slide_layouts[0]); c.shapes.title.text="季度工作备忘"; s=p.slides.add_slide(p.slide_layouts[1]); s.shapes.title.text="常规事项"; s.placeholders[1].text="日常行政协调与会议纪要汇总"; p.save(sys.argv[1])', path.join(extraDir, '20261116-季度工作备忘.pptx')]);
    await invoke('ppt-index');
    await wait('(async()=>{const s=(await ipcRenderer.invoke("company-assistant:ppt-status")).ppt;return s.indexing?.state==="done"&&s.indexing.completedAt>' + Date.now() + '})()', 'reindex', 120000);
    await wait('!document.querySelector("[data-pptg=update]")?.disabled', 'update ready', 15000);
    await click('[data-pptg="update"]');
    await sleep(800); await idle();
    const s3 = await c.eval('document.querySelector("[data-pptg-warn]").hidden ? "" : document.querySelector("[data-pptg-warn]").textContent');
    assert.match(s3, /未连通 AI 模型|本地规则/); assert.match(s3, /权限未开通/);
    // Issue #132：替身的报错里故意带了终端颜色码、失去 ESC 的残码和边框字符，界面上一个都不能露出来
    assert.doesNotMatch(s3, /\[\d+m|[┌─┐│]|\x1b/, '原因里不带终端乱码：' + s3);
    assert.equal(await c.eval('document.querySelector("[data-pptg-status]").dataset.state'), 'warn');
    await sleep(400);
    const st3 = (await invoke('ppt-map-state'));
    assert.equal(st3.files, 13, '新稿增量加入');
    await oneScreen('只用规则');
    await shot('05-rule-only');
    result.checks.push(`CodeAgent 调不通：新增未归类稿触发 AI 补判失败后用本地规则兜底，顶部提示行说明原因且无乱码——「${s3}」`);
    result.ok = true;
  } finally {
    fs.writeFileSync(path.join(out, '20261117-ppt-map-e2e-m81.json'), JSON.stringify(result, null, 2));
    if (c) c.close?.();
    if (hub) await gracefulQuit(hub).catch(() => {});
  }
  console.log(JSON.stringify({ ok: result.ok, checks: result.checks, shots: result.shots }, null, 2));
}

main().catch(error => { console.error(error); process.exitCode = 1; });
