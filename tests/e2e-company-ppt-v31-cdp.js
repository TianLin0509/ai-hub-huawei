'use strict';
// PPT v3.1 定版全链路 CDP 端到端与双分辨率明暗视觉巡检（1440×900 浅/深 + 1280×720 浅）：
// 真实隔离 Electron Hub 窗口（无头）+ CDP 鼠标键盘，全新数据目录，验证 4 大页签核心操作与全部 5 项实机根因修复 + 界面精修。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');

const j = JSON.stringify;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const port = () => new Promise(resolve => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
const out = process.env.PPT_UI_OUT || path.resolve(__dirname, '../artifacts', `ppt-v31-e2e-${Date.now()}`);

function run(exe, args, options = {}) {
  const r = spawnSync(exe, args, { windowsHide: true, encoding: 'utf8', timeout: 120000, ...options });
  assert.equal(r.status, 0, r.error?.message || r.stderr || r.stdout);
  return r.stdout;
}

const PY_FIXTURE = `
import sys, os, json
from pptx import Presentation
from pptx.util import Pt
from pptx.enum.shapes import MSO_SHAPE
from pptx.dml.color import RGBColor

kind, out_path = sys.argv[1], sys.argv[2]
if kind == 'search-deck':
    p = Presentation(); p.slide_width, p.slide_height = Pt(960), Pt(540)
    for i, (t, b) in enumerate([
        ('项目总览与背景', '无线网络优化汇报目录'),
        ('上行确定性调度增益分析', '实测外场数据显示上行确定性时延降低 35%，小区边缘速率提升 1.4X。'),
        ('后续工作安排', '下季度推进规模试点与版本验收。'),
    ]):
        s = p.slides.add_slide(p.slide_layouts[1])
        s.shapes.title.text = t
        s.placeholders[1].text = b
    p.save(out_path)
elif kind == 'extract-source':
    p = Presentation(); p.slide_width, p.slide_height = Pt(960), Pt(540)
    shapes = [MSO_SHAPE.CHEVRON, MSO_SHAPE.ROUNDED_RECTANGLE, MSO_SHAPE.RIGHT_ARROW, MSO_SHAPE.HEXAGON, MSO_SHAPE.PENTAGON, MSO_SHAPE.OVAL]
    colors = ['003F88', 'C7000B', '2E75B6', 'D97706', '15803D', '6D28D9']
    for pg in range(3):
        s = p.slides.add_slide(p.slide_layouts[6])
        for k in range(6):
            row, col = divmod(k, 3)
            sh = s.shapes.add_shape(shapes[(pg * 6 + k) % len(shapes)], Pt(60 + col * 290), Pt(70 + row * 210), Pt(240), Pt(140))
            sh.fill.solid(); sh.fill.fore_color.rgb = RGBColor.from_string(colors[(pg * 6 + k) % len(colors)])
            sh.text_frame.text = f'组件{pg + 1}-{k + 1}'
    p.save(out_path)
elif kind == 'map-decks':
    os.makedirs(out_path, exist_ok=True)
    specs = [
        ('20261201-小区关断节能方案.pptx', [('小区关断节能方案', '基站符号关断与功控节能增益'), ('能耗对比', '节能降耗 18%')]),
        ('20261202-SRS信道外推架构.pptx', [('SRS信道外推架构', '信道估计与感知测量开销优化'), ('架构链路', 'CSI 反馈链路')]),
        ('20261203-季度综合同步纪要.pptx', [('季度综合同步纪要', '跨团队对齐会记录'), ('行动项汇总', '排期与风险同步')]),
    ]
    for name, pages in specs:
        p = Presentation(); p.slide_width, p.slide_height = Pt(960), Pt(540)
        for i, (t, b) in enumerate(pages):
            s = p.slides.add_slide(p.slide_layouts[1] if i else p.slide_layouts[0])
            s.shapes.title.text = t
            s.placeholders[1].text = b
        p.save(os.path.join(out_path, name))
`;

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-v31-e2e-'));
  const dataDir = path.join(root, 'data');
  const assistantDir = path.join(dataDir, 'company-assistant');
  const doctorDir = path.join(root, 'doctor');
  const mapLibDir = path.join(root, 'map-lib');
  for (const d of [assistantDir, doctorDir, mapLibDir, out]) fs.mkdirSync(d, { recursive: true });

  const pyFile = path.join(root, 'gen.py');
  fs.writeFileSync(pyFile, PY_FIXTURE, 'utf8');
  const searchDeck = path.join(root, '20261204-上行确定性专题汇报.pptx');
  const extractSrc = path.join(root, '20261204-多图示拆素材样本.pptx');
  run('python', ['-I', pyFile, 'search-deck', searchDeck]);
  run('python', ['-I', pyFile, 'extract-source', extractSrc]);
  run('python', ['-I', pyFile, 'map-decks', mapLibDir]);

  const exe = path.join(doctorDir, 'PPT-Doctor.exe');
  const db = path.join(root, 'index.db');
  run(path.join(process.env.WINDIR, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'), ['/nologo', '/reference:System.Web.Extensions.dll', '/out:' + exe, path.join(__dirname, 'fixtures/ppt-doctor-ui.cs')]);
  fs.writeFileSync(db, 'synthetic Doctor index marker');
  const source = hash(path.resolve(db).toLowerCase()).slice(0, 16);
  const id = `${source}:1:2`;
  const ref = { source_id: source, index_id: source, file_id: 1, page: 2, path: searchDeck, name: path.basename(searchDeck), page_hash: 'p2', content_hash: hash(fs.readFileSync(searchDeck)) };
  const item = { id, ref, snippet: '实测外场数据显示上行确定性时延降低 35%，小区边缘速率提升 1.4X。', text_chars: 32, retrieval_score: 0.9, matched_queries: [{ query: '上行确定性', kind: 'body', rank: 1 }], duplicate_refs: [], thumbnail: null };
  const mapDecks = fs.readdirSync(mapLibDir).filter(n => n.endsWith('.pptx')).sort().map((name, idx) => ({
    file_id: 10 + idx,
    path: path.join(mapLibDir, name),
    name,
    page_count: 2,
    indexed_at: Date.now(),
  }));
  const fixture = {
    status: { available: true, indexPath: db, indexUpdatedAt: Date.now(), indexed_pages: 9, file_status_counts: [{ status: 'ok', files: 4 }], documents: [{ path: searchDeck, page_count: 3 }, ...mapDecks], scope: { index_id: source }, warnings: [] },
    search: { candidates: [item], queries: [{ query: '上行确定性' }], truncated: false, scope: { index_id: source } },
    read: {
      pages: [
        { ...item, text: '上行确定性调度增益分析\n实测外场数据显示上行确定性时延降低 35%，小区边缘速率提升 1.4X。', text_truncated: false, source_state: 'metadata_matches_index' },
        ...mapDecks.flatMap(d => [1, 2].map(pg => ({
          id: `${source}:${d.file_id}:${pg}`,
          ref: { source_id: source, index_id: source, file_id: d.file_id, page: pg, path: d.path, name: d.name },
          text: d.name.includes('节能') ? '小区关断节能方案 功率 能耗' : d.name.includes('SRS') ? 'SRS信道外推架构 CSI 测量' : '季度综合同步纪要 跨团队对齐会记录',
          text_truncated: false,
          source_state: 'metadata_matches_index',
        }))),
      ],
      missing: [],
      scope: { index_id: source },
      truncated: false,
    },
    catalog: { items: mapDecks, has_more: false },
  };
  fs.writeFileSync(path.join(doctorDir, 'fixture.json'), j(fixture));
  fs.writeFileSync(path.join(doctorDir, 'hub-api.json'), j({ apiVersion: 1, executable: 'PPT-Doctor.exe', exeSha256: hash(fs.readFileSync(exe)), capabilities: ['status', 'search', 'read', 'catalog'] }));
  fs.writeFileSync(path.join(assistantDir, 'settings.json'), j({ enabled: false, ppt: { doctorExe: exe, db, roots: [root, mapLibDir] } }));
  fs.writeFileSync(path.join(dataDir, 'optional-features.json'), j({ assistant: true, forum: false }));
  const welinkStub = path.join(root, 'welink-disabled.js');
  fs.writeFileSync(welinkStub, 'process.stdout.write(JSON.stringify({ authenticated: false, loggedIn: false }));');

  const result = { provenance: '真实隔离 Electron Hub / CDP 鼠标键盘，全新数据目录，1440×900 浅/深 + 1280×720 浅巡检', checks: [], shots: [] };
  let hub, c;
  const wait = async (expr, label, timeout = 30000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await c.eval(expr)) return;
      await sleep(200);
    }
    throw new Error('timeout: ' + label);
  };
  const click = async selector => {
    const r = await c.eval(`(()=>{const e=document.querySelector(${j(selector)});if(!e)throw new Error('missing selector '+${j(selector)});e.scrollIntoView({block:'center'});const b=e.getBoundingClientRect();return{x:b.x+b.width/2,y:b.y+b.height/2}})()`);
    await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...r, button: 'left', clickCount: 1 });
    await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...r, button: 'left', clickCount: 1 });
  };
  const shot = async name => {
    const image = await c.send('Page.captureScreenshot', { format: 'png' });
    const target = path.join(out, `${name}.png`);
    fs.writeFileSync(target, Buffer.from(image.data, 'base64'));
    result.shots.push(target);
  };
  const setViewport = async (w, h) => {
    await c.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    await sleep(300);
  };
  const setTheme = async theme => {
    await c.eval(`(()=>{document.documentElement.dataset.theme=${j(theme)};document.body.dataset.theme=${j(theme)};})()`);
    await sleep(250);
  };
  const assertNoHorizontalOverflow = async label => {
    const m = await c.eval(`(()=>{const p=document.querySelector('#company-ppt-page');const s=p?.querySelector('.pptw-scroll');return{pw:p?p.scrollWidth-p.clientWidth:0,sw:s?s.scrollWidth-s.clientWidth:0}})()`);
    assert.ok(m.pw <= 2 && m.sw <= 2, `${label} 出现横向溢出: ${j(m)}`);
  };

  try {
    hub = await launchIsolatedHub({
      dataDir,
      port: await port(),
      windowMode: 'hidden',
      label: 'ppt-v31',
      extraEnv: {
        CLAUDE_HUB_COMPANY_ASSISTANT: '1',
        HUB_SESSION_SEARCH_CLAUDE_ROOTS: path.join(root, 'none'),
        CLAUDE_HUB_WELINK_CLI: welinkStub,
        PPTX_FINDER_DATA_DIR: path.join(root, 'pptx-finder'),
      },
    });
    c = await connectFirstPage(hub);
    await setViewport(1440, 900);
    await wait('!!document.getElementById("btn-company-ppt")', 'PPT nav');
    await click('#btn-company-ppt');
    await wait('document.querySelector("[data-ppt-status]")?.dataset.state === "ready"', 'Doctor status');

    // 1) 页头与 4 大干净 Tab
    assert.equal(await c.eval('document.querySelector(".pptw-head h1")?.textContent?.trim()'), 'PPT');
    assert.equal(await c.eval('document.querySelector(".pptw-ver")'), null, '正式主干页头不带临时预览徽标');
    const tabTexts = await c.eval('[...document.querySelectorAll("[data-ppt-tab]")].map(e=>e.textContent.trim())');
    assert.deepEqual(tabTexts, ['找页', '库地图', '素材', '做页']);
    result.checks.push('页头「PPT」与 4 个主 Tab（找页/库地图/素材/做页）准确显示');

    // 2) 找页 Tab：关键词搜索 + 去除「这页转可编辑」+ 零工具误导守卫 + 统一折叠报告栏
    await click('[data-ppt-query]');
    await c.send('Input.insertText', { text: '上行确定性' });
    await click('[data-ppt="keyword"]');
    await wait('document.querySelectorAll("[data-ppt-result]").length===1', 'keyword result');
    await wait('!!document.querySelector("[data-ppt-detail] .pptw-preview svg")', 'detail svg', 20000);
    assert.equal(await c.eval('document.querySelector("[data-ppt=copy]")?.hidden'), false, '复制到当前 PPT 按钮已外显');
    assert.equal(await c.eval('!!document.querySelector("[data-ppt=to-make]")'), true, '以此页去做页按钮已存在');
    assert.equal(await c.eval('document.querySelector("[data-ppt=convert-page]")'), null, 'v3.2 找页详情已移除这页转可编辑');

    // 验证 AI 找页零工具调用守卫 + 仅顶部一个默认折叠的「查看 AI 核验报告与引用」
    await c.eval(`(()=>{const inv=ipcRenderer.invoke.bind(ipcRenderer);window.__r1=()=>{ipcRenderer.invoke=inv};ipcRenderer.invoke=async(ch,a)=>{if(ch==='company-assistant:ppt-ask')return{ok:true,item:{id:'zero-tool-1'}};const r=await inv(ch,a);if(ch==='company-assistant:ppt-page-state'&&a?.chatId==='zero-tool-1'){r.chat={id:'zero-tool-1',state:'done',a:'您没有提到具体要找什么内容',pptResults:[]};r.trace={startedAt:Date.now(),events:[]};}return r;}})()`);
    await click('[data-ppt-search]');
    await wait('document.querySelector("[data-ppt-ai]")?.dataset.state==="done"', 'zero-tool AI done');
    assert.equal(await c.eval('!!document.querySelector(".pptw-ai-warn")'), true, '0 次检索工具调用时显示告警徽标');
    assert.equal(await c.eval('!!document.querySelector(".pptw-ai-ok")'), false, '0 次检索工具调用时绝不显示绿色已核对');
    assert.equal(await c.eval('document.querySelector("[data-ppt=open-report]")'), null, 'v3.2 已去除 AI 面板重复报告按钮');
    assert.equal(await c.eval('document.querySelector("[data-ppt-report]")?.hidden'), false, 'v3.2 顶部报告折叠栏默认展示');
    assert.equal(await c.eval('document.querySelector("[data-ppt-report]")?.open'), false, 'v3.2 顶部报告折叠栏默认收起');
    assert.match(await c.eval('document.querySelector("[data-ppt-report] summary").textContent'), /查看 AI 核验报告与引用/);
    assert.match(await c.eval('document.querySelector("[data-ppt-ai]").textContent'), /本轮未完成检索[\s\S]*再让 AI 找一次/);
    await assertNoHorizontalOverflow('找页 1440 light');
    await shot('01-find-1440-light');
    await c.eval('window.__r1()');
    result.checks.push('找页 Tab：移除「这页转可编辑」与重复报告按钮，统一为顶部折叠栏「查看 AI 核验报告与引用」');

    // 3) 点「以此页去做页」→ 跳转做页并展示可视化参考原页卡片 + 放大对照
    await click('[data-ppt="to-make"]');
    await wait('!document.querySelector("[data-ppt-make-panel]").hidden && !document.querySelector("[data-pptk-ref]").hidden', 'visual ref card shown');
    assert.equal(await c.eval('!!document.querySelector("[data-pptk-ref] svg")'), true, '参考原页卡片展示 SVG 缩略图');
    assert.equal(await c.eval('document.querySelector("[data-pptk=mode]")'), null, '已清理做单页/同风格多页冗余模式条');
    await click('[data-pptk="ref-zoom"]');
    await wait('!!document.querySelector(".pptk-ref-modal .pptk-ref-big svg")', 'ref zoom modal');
    await click('[data-pptk="pop-close"]');
    await wait('document.querySelector("[data-pptk-pop]").hidden', 'ref zoom closed');

    // 4) 做页 Tab：AI 出 3 版 实时步骤 + 方案 A 先出立刻预览（边出边显横幅）
    const allSk = (await c.eval(`ipcRenderer.invoke('company-assistant:ppt-make-skeletons')`)).skeletons;
    const seeds = [];
    for (const sk of allSk.slice(0, 3)) seeds.push((await c.eval(`ipcRenderer.invoke('company-assistant:ppt-make-example',{skeletonId:${j(sk.id)}})`)).job);
    await c.eval(`(()=>{const inv=ipcRenderer.invoke.bind(ipcRenderer);const done=${j(seeds)}.map((s,i)=>({...s,kind:'make',groupId:'g31',variant:'方案 '+'ABC'[i],skeleton:'方案 '+'ABC'[i]+' · '+s.skeleton}));
      const tr={startedAt:Date.now(),events:[{kind:'make_skeleton',skeletonId:'s1'},{kind:'make_materials',query:'箭头'}]};
      const waitJob=d=>({id:d.id,kind:'make',groupId:'g31',variant:d.variant,skeleton:d.variant,state:'waiting_agent',startedAt:Date.now()-8000,rev:0,submits:0,sessionId:'sess-make-1',waiting:'助理正在挑选配套图形素材（箭头）…',trace:tr});
      window.__auto31={ready:0,restore:()=>{ipcRenderer.invoke=inv}};
      ipcRenderer.invoke=(ch,a)=>{const n=ch.replace('company-assistant:','');
        if(n==='ppt-make-auto')return Promise.resolve({ok:true,groupId:'g31',jobs:done.map(waitJob)});
        const i=done.findIndex(d=>d.id===a?.jobId);
        if(n==='ppt-make-status'&&i>=0)return Promise.resolve({ok:true,job:i<window.__auto31.ready?done[i]:waitJob(done[i])});
        return inv(ch,a);}})()`);
    await click('[data-pptk="auto"]');
    await wait('document.querySelectorAll(".pptk-steps li").length===3 && !!document.querySelector(".pptk-busy")', 'live make steps');
    await shot('02-make-waiting-1440-light');
    // v3.8：做页进行中切去「找页」点「以此页去做页」，必须拦截提示而不打断/覆写进行中的做页！
    await click('[data-ppt-tab="find"]');
    await wait('!document.querySelector("[data-ppt-search-panel]").hidden', 'back to find while make running');
    await click('[data-ppt="to-make"]');
    await sleep(200);
    assert.equal(await c.eval('document.querySelector("#company-ppt-page").dataset.tab'), 'find', 'v3.8 做页进行中点「以此页去做页」必须留在原页不打断');
    assert.match(await c.eval('document.querySelector("[data-ppt-notice]")?.textContent || ""'), /AI 做页正在进行中/);
    await click('[data-ppt-tab="make"]');
    await wait('!document.querySelector("[data-ppt-make-panel]").hidden', 'return to running make');
    // 让方案 A 率先出稿，方案 B/C 仍在生成 → 立即展示方案 A 幻灯片 + 顶部非阻塞进度条
    await c.eval('window.__auto31.ready=1');
    await wait('!!document.querySelector(".pptk-slide svg") && !document.querySelector(".pptk-busy") && !document.querySelector("[data-pptk-gbanner]").hidden', 'progressive variant A ready');
    assert.match(await c.eval('document.querySelector("[data-pptk-gbanner]").textContent'), /方案 A 已出稿可先看[\s\S]*方案 B、方案 C/);
    await assertNoHorizontalOverflow('做页 1440 light');
    await shot('03-make-progressive-1440-light');
    await c.eval('window.__auto31.ready=3');
    await wait('document.querySelector("[data-pptk-gbanner]").hidden', 'all 3 done');
    await c.eval('window.__auto31.restore()');
    // v3.8：验证「管理 Skill」弹窗干净无多余标签（无「已导入」「写作规范」、按钮为「查看 SKILL.md / 收起内容」、无「沉淀为 Skill」）+ 切换 Skill 不清空修改框文字
    const sampleSkillDir = path.join(root, 'defense-ppt-skill');
    fs.mkdirSync(sampleSkillDir, { recursive: true });
    const sampleSkillMd = path.join(sampleSkillDir, 'SKILL.md');
    fs.writeFileSync(sampleSkillMd, '---\nname: 毕业答辩 PPT 规范\ndescription: 适合学术答辩与开题汇报，蓝灰配色、无底部红条\ntags: [ppt, academic]\n---\n1. 每页结论先行，正文不超过 4 条。\n2. 优先使用蓝灰学术配色，不加底部通栏红条。\n', 'utf8');
    assert.equal(await c.eval('!!document.querySelector("[data-pptk=extract-pick]")'), true, 'v3.3 做页左栏应有 + 提取框架 按钮');
    assert.equal(await c.eval('!!document.querySelector("[data-pptk=skill-guide]")'), true, 'v3.6 做页工具条应有「管理 Skill」按钮');
    assert.equal(await c.eval('document.querySelector("[data-pptk=skill-learn]")'), null, 'v3.8 已移除「沉淀为 Skill」按钮');
    // 先在底部修改框输入文字，验证导入/切换 Skill 绝不清空！
    await c.eval(`(()=>{const i=document.querySelector('[data-pptk-instr]');i.value='保留这段修改要求';i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await c.eval(`(()=>{const inv=ipcRenderer.invoke.bind(ipcRenderer);window.__rsk=()=>{ipcRenderer.invoke=inv};ipcRenderer.invoke=(ch,a)=>ch==='company-assistant:ppt-make-skills-import'?inv(ch,{sourcePath:${j(sampleSkillMd)},activate:true}):inv(ch,a)})()`);
    await click('[data-pptk="skill-guide"]');
    await wait('!!document.querySelector(".pptk-skill-modal [data-pptk=skill-import-file]")', 'PPT Skill modal shown');
    assert.equal(await c.eval('!!document.querySelector("[data-pptk=skill-import-folder]") || !!document.querySelector("[data-pptk=skill-import-zip]")'), false, 'v3.7 管理 Skill 只保留导入 SKILL.md，不显示文件夹/zip 按钮');
    await click('[data-pptk="skill-import-file"]');
    await wait('document.querySelectorAll(".pptk-sg-card").length>=2 && !!document.querySelector(".pptk-sg-pre")', 'imported PPT Skill card & preview shown');
    const skillModalTxt = await c.eval('document.querySelector(".pptk-skill-modal")?.textContent || ""');
    assert.equal(/路径：|写作规范/.test(skillModalTxt), false, 'v3.8 技能卡片不再露出磁盘路径或写作规范标签');
    assert.equal(await c.eval('[...document.querySelectorAll(".pptk-sg-badge")].some(el=>el.textContent.trim()==="已导入")'), false, 'v3.8 导入卡片不再显示多余的「已导入」徽章');
    assert.match(await c.eval('document.querySelector("[data-pptk=skill-preview]")?.textContent || ""'), /收起内容|查看 SKILL\.md/);
    await shot('03a-make-skill-guide-1440-light');
    await click('[data-pptk="pop-close"]');
    await wait('document.querySelector("[data-pptk-pop]").hidden && /重写/.test(document.querySelector("[data-pptk=revise]")?.textContent || "")', 'imported skill activates rewrite button');
    assert.equal(await c.eval('document.querySelector("[data-pptk-instr]")?.value'), '保留这段修改要求', 'v3.8 切换 Skill 绝不能清空底部 AI 修改输入框文字');
    await click('[data-pptk="skill-guide"]');
    await wait('!!document.querySelector("[data-pptk=skill-delete]")', 'imported skill delete button');
    await click('[data-pptk="skill-delete"]');
    await wait('document.querySelector("[data-pptk-skill]")?.value==="default"', 'deleted imported skill falls back to default');
    await click('[data-pptk="pop-close"]');
    await wait('document.querySelector("[data-pptk-pop]").hidden', 'skill modal closed');
    assert.equal(await c.eval('document.querySelector("[data-pptk-instr]")?.value'), '保留这段修改要求', 'v3.8 切回默认 Skill 仍保留底部修改文字');
    await c.eval('window.__rsk()');
    // 验证「+ 提取框架」弹窗内可选已有分类或「+ 新建分类…」
    await c.eval(`(()=>{const inv=ipcRenderer.invoke.bind(ipcRenderer);window.__rext=()=>{ipcRenderer.invoke=inv};ipcRenderer.invoke=(ch,a)=>ch==='company-assistant:ppt-make-pick-pptx-pages'?inv(ch,{filePath:${j(extractSrc)}}):inv(ch,a)})()`);
    await click('[data-pptk="extract-pick"]');
    await wait('!!document.querySelector("[data-pptk-ext-cat]")', 'extract category selector');
    await c.eval(`(()=>{const sel=document.querySelector('[data-pptk-ext-cat]');sel.value='__new__';sel.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await wait('!!document.querySelector("[data-pptk-ext-cat-custom]")', 'extract custom category input');
    await shot('03b-make-extract-cat-1440-light');
    await click('[data-pptk="pop-close"]');
    await wait('document.querySelector("[data-pptk-pop]").hidden', 'extract modal closed');
    await c.eval('window.__rext()');
    result.checks.push('做页 Tab：PPT Skill 自动识别与导入弹窗、+ 提取框架指定/新建分类、边出边显 3 版均正常');

    // 5) 素材 Tab：开箱即用内置「现代图标」（160 个 Lucide 原生矢量）+ 统一「导入素材…」入口 + 拆素材滚动不复位 + 收藏置顶 + 紧凑滚动管理来源
    await click('[data-ppt-tab="materials"]');
    await wait('!document.querySelector("[data-ppt-materials-panel]").hidden && document.querySelectorAll(".pptm-card").length>=8', 'materials builtin modern icons ready');
    assert.equal(await c.eval('document.querySelectorAll(".pptm-bar [data-pptm=scan-pptx], .pptm-bar [data-pptm=import-images], .pptm-bar [data-pptm=scan-folder]").length'), 0, 'v3.8 顶部收口为单一「导入素材…」按钮');
    assert.equal(await c.eval('document.querySelector(".pptm-cat-drag .pptm-cat-label")?.textContent?.trim()'), '现代图标', '开箱即用内置「现代图标」默认排在第一位');
    await wait('[...document.querySelectorAll(".pptm-card .pptm-thumb.is-mono-icon")].every(t=>t.querySelector("svg path[stroke-linecap=round]"))', 'modern icons rendered with round stroke', 25000);
    await shot('03b-materials-lucide-1440-light');
    // 英文关键词检索验证（trending → 趋势上升）
    await click('[data-pptm-query]');
    await c.send('Input.insertText', { text: 'trending' });
    await wait('[...document.querySelectorAll(".pptm-card .pptm-name")].some(el=>el.textContent.trim()==="趋势上升")', 'lucide english keyword search');
    await c.eval('(()=>{const i=document.querySelector("[data-pptm-query]");i.value="";i.dispatchEvent(new Event("input",{bubbles:true}));})()');
    await wait('document.querySelectorAll(".pptm-card").length>=8', 'lucide search cleared');
    // 点顶栏统一「导入素材…」弹出三合一导入选择弹窗
    await click('.pptm-bar [data-pptm="import-menu"]');
    await wait('!!document.querySelector(".pptm-import-modal [data-pptm=scan-pptx]") && !!document.querySelector(".pptm-import-modal [data-pptm=import-images]") && !!document.querySelector(".pptm-import-modal [data-pptm=scan-folder]")', 'unified import chooser modal');
    await shot('03c-materials-import-hub-1440-light');
    // 走真实主进程拆素材扫描（只替换文件选择器对话框为直接传 extractSrc）
    await c.eval(`(()=>{const inv=ipcRenderer.invoke.bind(ipcRenderer);window.__rm=()=>{ipcRenderer.invoke=inv};ipcRenderer.invoke=(ch,a)=>ch==='company-assistant:ppt-material-scan-pptx'?inv(ch,{filePath:${j(extractSrc)}}):inv(ch,a)})()`);
    await click('.pptm-import-modal [data-pptm="scan-pptx"]');
    await wait('document.querySelectorAll(".pptm-scan-card").length>=12', 'scan modal items');
    // 向下滚动 scan grid 后勾选可见区域的卡片及点「取消勾选」「全选当前」，验证 scrollTop 绝不回弹到 0！
    const scrollCheck = await c.eval(`(()=>{const g=document.querySelector('.pptm-scan-grid');g.scrollTop=120;return{before:g.scrollTop,max:g.scrollHeight-g.clientHeight}})()`);
    const midPt = await c.eval(`(()=>{const g=document.querySelector('.pptm-scan-grid'),gb=g.getBoundingClientRect();const card=[...g.querySelectorAll('.pptm-scan-card')].find(el=>{const b=el.getBoundingClientRect();return b.top>=gb.top&&b.bottom<=gb.bottom})||g.querySelector('.pptm-scan-card:last-child');const b=card.getBoundingClientRect();return{x:b.x+b.width/2,y:b.y+b.height/2}})()`);
    await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...midPt, button: 'left', clickCount: 1 });
    await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...midPt, button: 'left', clickCount: 1 });
    await sleep(150);
    const afterToggle = await c.eval('document.querySelector(".pptm-scan-grid").scrollTop');
    if (scrollCheck.max > 20) assert.equal(afterToggle, scrollCheck.before, `拆素材勾选卡片不应重置滚动条 (${scrollCheck.before} -> ${afterToggle})`);
    await click('[data-pptm="scan-none"]');
    await click('[data-pptm="scan-all"]');
    await sleep(100);
    const afterAll = await c.eval('document.querySelector(".pptm-scan-grid").scrollTop');
    if (scrollCheck.max > 20) assert.equal(afterAll, scrollCheck.before, `全选/取消勾选不应重置滚动条 (${scrollCheck.before} -> ${afterAll})`);
    await click('[data-pptm="scan-import"]');
    await wait('document.querySelector("[data-pptm-pop]").hidden && document.querySelectorAll(".pptm-card").length>=6', 'extracted materials imported');
    await c.eval('window.__rm()');

    // 收藏置顶：收藏当前页最后一张卡片，验证立刻排到第一位 + 左侧「★ 已收藏」计数=1
    const lastId = await c.eval('[...document.querySelectorAll(".pptm-card")].pop().dataset.id');
    await c.eval(`document.querySelector('.pptm-card[data-id=${j(lastId)}] .pptm-fav').click()`);
    await wait(`document.querySelector(".pptm-card")?.dataset.id===${j(lastId)}`, 'favorite pinned first');
    assert.equal(await c.eval('document.querySelector(".pptm-cat-fav i")?.textContent'), '1', '左侧已收藏计数=1');
    // v3.3 & v3.5：验证分类居中对齐（已收藏与全部/普通类目文字中轴一致）、单条删除只删 1 条不连删同源素材、重命名、分类拖拽排序
    assert.equal(await c.eval('!!document.querySelector(".pptm-card .pptm-del")'), true, 'v3.3 用户导入素材卡片带删除按钮');
    assert.equal(await c.eval('!!document.querySelector(".pptm-cat-drag[draggable=true]")'), true, 'v3.3 素材分类支持拖拽排序');
    const catCenters = await c.eval(`[...document.querySelectorAll(".pptm-cat .pptm-cat-label")].map(el=>{const r=el.getBoundingClientRect();return Math.round(r.left+r.width/2)})`);
    assert.ok(catCenters.length >= 3 && Math.max(...catCenters) - Math.min(...catCenters) <= 2, `「已收藏」与全部/其他分类文字应居中对齐：${JSON.stringify(catCenters)}`);
    const countBeforeDel = await c.eval('Number((document.querySelector("[data-pptm-count]")?.textContent || "").match(/\\d+/)?.[0] || 0)');
    await c.eval('document.querySelectorAll(".pptm-card .pptm-del")[1].click()');
    await wait(`Number((document.querySelector("[data-pptm-count]")?.textContent || "").match(/\\d+/)?.[0] || 0) === ${countBeforeDel - 1}`, 'single delete removes exactly 1 item');
    await click('[data-pptm="rename-open"]');
    await wait('!!document.querySelector("[data-pptm-rename-in]")', 'rename input open');
    await c.eval(`(()=>{const i=document.querySelector('[data-pptm-rename-in]');i.value='自定义重命名素材';})()`);
    await click('[data-pptm="rename-save"]');
    await wait('document.querySelector(".pptm-title-row h2")?.textContent?.trim()==="自定义重命名素材"', 'material renamed');
    await assertNoHorizontalOverflow('素材 1440 light');
    await shot('04-materials-fav-1440-light');

    // v3.4：通过统一「导入素材…」再次扫描同一份 PPT，验证其余已在库中的图形标记「已在库中」（刚删掉的那 1 条允许重导！）
    await c.eval(`(()=>{const inv=ipcRenderer.invoke.bind(ipcRenderer);window.__rm2=()=>{ipcRenderer.invoke=inv};ipcRenderer.invoke=(ch,a)=>ch==='company-assistant:ppt-material-scan-pptx'?inv(ch,{filePath:${j(extractSrc)}}):inv(ch,a)})()`);
    await click('.pptm-bar [data-pptm="import-menu"]');
    await wait('!!document.querySelector(".pptm-import-modal [data-pptm=scan-pptx]")', 'reopen import hub');
    await click('.pptm-import-modal [data-pptm="scan-pptx"]');
    await wait('document.querySelectorAll(".pptm-scan-card .pptm-scan-dup").length>=6', 'duplicate scan badges');
    await click('[data-pptm="pop-close"]');
    await wait('document.querySelector("[data-pptm-pop]").hidden', 'dup scan closed');
    await c.eval('window.__rm2()');

    // 紧凑管理来源弹层（v3.5：同来源合并 + 干净可读命名 + 移除整组二次确认）
    await click('[data-pptm="packs"]');
    await wait('!!document.querySelector(".pptm-packs-modal .pptm-pk-list")', 'compact packs modal');
    assert.match(await c.eval('document.querySelector(".pptm-packs-modal")?.textContent || ""'), /内置现代图标（Lucide 开源）/, '管理来源弹窗应列出内置现代图标来源');
    assert.equal(await c.eval('document.querySelector(".pptm-packs-modal [data-pptm=scan-pptx]")'), null, 'v3.2 管理来源弹窗已移除从任意 PPT 拆素材按钮');
    assert.equal(await c.eval('!!document.querySelector(".pptm-bar [data-pptm=import-menu]")'), true, 'v3.8 素材顶部收口为单一导入素材入口');
    const packNameText = await c.eval('document.querySelector(".pptm-pk-name")?.textContent?.trim() || ""');
    assert.equal(/\.pptx$/i.test(packNameText), false, `v3.4 素材来源名称不应带 .pptx 乱码后缀，实际：${packNameText}`);
    const detailSrcText = await c.eval('document.querySelector("[data-pptm-detail] dd")?.textContent?.trim() || ""');
    assert.equal(/\.pptx$/i.test(detailSrcText), false, `v3.4 素材详情来源不应带 .pptx 乱码后缀，实际：${detailSrcText}`);
    await click('[data-pptm="pk-del-ask"]');
    await wait('!!document.querySelector(".pptm-pk-confirm")', 'remove source inline confirmation');
    await click('[data-pptm="pk-del-cancel"]');
    await wait('!document.querySelector(".pptm-pk-confirm")', 'remove source cancelled');
    await shot('05-materials-packs-1440-light');
    await click('[data-pptm="pop-close"]');
    result.checks.push('素材 Tab：分类居中对齐、单条删除不连坐、来源合并与二次确认、防重复导入均正常');

    // 6) 库地图 Tab：极速 2 层树 + 自定义主题编辑器 + 去掉右侧冗余归属主题下拉框 + 区分「已是最新」状态
    await click('[data-ppt-tab="map"]');
    await wait('!document.querySelector("[data-ppt-map-panel]").hidden', 'map tab');
    // 触发 mode='deck' 快速整理并等待规则全貌出现
    await wait('document.querySelectorAll(".pptg-node").length>=2 && !document.querySelector("[data-pptg-overview]").hidden', 'fast map tree ready', 25000);
    assert.equal(await c.eval('document.querySelector("[data-pptg=scope]")'), null, 'v3.2 库地图已移除在这个文件夹里 AI 找页');
    assert.equal(await c.eval('document.querySelector("[data-pptg-move]")'), null, 'v3.6 库地图右侧已移除冗余的单独分类下拉框');
    await click('[data-pptg="taxonomy"]');
    await wait('!!document.querySelector(".pptg-tx-preview")', 'taxonomy modal open');
    await click('[data-pptg="tx-preview"][data-id="custom"]');
    await wait('document.querySelectorAll("[data-pptg-tx-row]").length>=1', 'custom taxonomy rows');
    await click('[data-pptg="tx-seed"][data-id="wireless"]');
    await wait('document.querySelectorAll("[data-pptg-tx-row]").length>=5', 'wireless sample populated');
    await shot('06b-map-custom-taxonomy-1440-light');
    await click('[data-pptg="pop-close"]');
    await assertNoHorizontalOverflow('库地图 1440 light');
    const mapPin1440 = await c.eval('(()=>{const d=document.querySelector("[data-pptg-detail]")?.getBoundingClientRect(),a=document.querySelector("[data-pptg-detail] .pptw-detail-actions")?.getBoundingClientRect();return d&&a?{gap:Math.abs(d.bottom-a.bottom),dh:d.height,ab:a.bottom,db:d.bottom}:null})()');
    assert.ok(mapPin1440 && mapPin1440.gap <= 2, `库地图右栏按钮应贴底（与找页/素材一致），实际：${JSON.stringify(mapPin1440)}`);
    await shot('06-map-1440-light');
    result.checks.push('库地图 Tab：已支持自定义主题与一键填入无线通信示例；已移除文件夹内 AI 找页按钮');

    // 7) 深色主题（1440×900 Dark）+ 窄屏（1280×720 Light）巡检 4 个页签
    await setTheme('dark');
    await click('[data-ppt-tab="find"]'); await sleep(200); await assertNoHorizontalOverflow('找页 1440 dark'); await shot('07-find-1440-dark');
    await click('[data-ppt-tab="make"]'); await sleep(250); await assertNoHorizontalOverflow('做页 1440 dark');
    assert.ok(await c.eval('document.querySelectorAll(".pptk-sk").length >= 6'), '切回做页 Tab 后左栏框架列表应自动铺满');
    await shot('08-make-1440-dark');
    await click('[data-ppt-tab="materials"]'); await sleep(200); await assertNoHorizontalOverflow('素材 1440 dark'); await shot('09-materials-1440-dark');
    await click('.pptm-cat[data-cat="现代图标"]');
    await wait('[...document.querySelectorAll(".pptm-card .pptm-thumb.is-mono-icon")].length>=8 && [...document.querySelectorAll(".pptm-card .pptm-thumb.is-mono-icon")].every(t=>t.querySelector("svg path"))', 'dark mode lucide icons rendered', 20000);
    const darkStrokeRgb = await c.eval('(()=>{const p=document.querySelector(".pptm-thumb.is-mono-icon svg path");return p?getComputedStyle(p).stroke:"";})()');
    const dm = darkStrokeRgb.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
    assert.ok(dm && (Number(dm[1]) + Number(dm[2]) + Number(dm[3])) / 3 >= 160, `深色模式下现代图标线条必须自动反色保持清晰，实际：${darkStrokeRgb}`);
    await shot('09b-materials-lucide-1440-dark');
    await click('.pptm-cat[data-cat=""]'); await sleep(150);
    await click('[data-ppt-tab="map"]'); await sleep(200); await assertNoHorizontalOverflow('库地图 1440 dark'); await shot('10-map-1440-dark');

    await setTheme('light');
    await setViewport(1280, 720);
    await click('[data-ppt-tab="make"]'); await sleep(300); await assertNoHorizontalOverflow('做页 1280x720 light');
    const makeBtnVis = await c.eval('(()=>{const b=document.querySelector("[data-pptk=start]")?.getBoundingClientRect();return !!b&&b.bottom<=720&&b.width>40})()');
    assert.equal(makeBtnVis, true, '1280×720 下做页主按钮不被裁切');
    await shot('11-make-1280x720-light');
    await click('[data-ppt-tab="materials"]'); await sleep(350); await assertNoHorizontalOverflow('素材 1280x720 light');
    const matCut = await c.eval('(()=>{const g=document.querySelector("[data-pptm-grid]"),gb=g.getBoundingClientRect();return[...g.querySelectorAll(".pptm-card")].filter(c=>c.getBoundingClientRect().bottom>gb.bottom+1).length})()');
    assert.equal(matCut, 0, '1280×720 下素材网格卡片不得被底部裁半行');
    await shot('12-materials-1280x720-light');
    await click('[data-ppt-tab="map"]'); await sleep(300); await assertNoHorizontalOverflow('库地图 1280x720 light');
    const mapPin720 = await c.eval('(()=>{const d=document.querySelector("[data-pptg-detail]")?.getBoundingClientRect(),f=document.querySelector("[data-pptg-detail] [data-pptg=folder]")?.getBoundingClientRect();return d&&f?{ok:f.bottom<=d.bottom+1&&f.bottom<=720,fb:f.bottom,db:d.bottom}:null})()');
    assert.ok(mapPin720 && mapPin720.ok, `1280×720 下库地图底栏按钮应完整可见不被裁切，实际：${JSON.stringify(mapPin720)}`);
    await shot('13-map-1280x720-light');
    await click('[data-ppt-tab="find"]'); await sleep(300); await assertNoHorizontalOverflow('找页 1280x720 light'); await shot('14-find-1280x720-light');
    result.checks.push('双分辨率明暗视觉巡检：1440×900 浅/深与 1280×720 浅下 4 个 Tab 均无横向溢出、主按钮不被裁切');
    result.ok = true;
  } catch (error) {
    result.error = error.message;
    if (c) { try { await shot('99-failed'); } catch {} }
    throw error;
  } finally {
    if (c) await c.close();
    if (hub) await gracefulQuit(hub).catch(() => {});
    fs.writeFileSync(path.join(out, 'v31-e2e-report.json'), JSON.stringify(result, null, 2));
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
  console.log(JSON.stringify({ ok: result.ok, out, checks: result.checks, shotsCount: result.shots.length }, null, 2));
}

main().catch(err => { console.error(err.stack); process.exitCode = 1; });
