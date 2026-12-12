'use strict';
// 纯文字批接口化冒烟（2026-12-05）：7 个功能各走一遍真实调用路径（Hub 拼提问 → core/interface-first → 地基 runInterface → 解析），
// 记录每项耗时、输入字数与 token。玩具数据，不读真实 WeLink / 会议 / 论坛数据。
//
// 用法：
//   node tests/smoke-interface-text.js                 本机假模型（OpenAI 兼容 SSE），验证接线与解析
//   node tests/smoke-interface-text.js --fail 503      假模型全部回 503：验证每项都降到原路径（原路径用桩，不起会话/进程）
//   node tests/smoke-interface-text.js --fail 401      假模型回 401：验证登录失效不降级
//   node tests/smoke-interface-text.js --real [--model GLM-5.2-WX]   走本机公司模型代理（需公司环境与 CodeAgent 登录）
//   --out <文件>  另存一行一条的 JSON 结果
// 只输出摘要（功能、是否走接口、耗时、字数、token、解析是否成功），不输出提问与回答原文。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? (process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : true) : d; };
const REAL = !!arg('real', false), FAIL = Number(arg('fail', 0)) || 0, MODEL = arg('model', ''), OUT = arg('out', '');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-if-text-'));
// 模拟模式用临时数据目录；--real 且没给 CLAUDE_HUB_DATA_DIR 时不设，由 Hub 按默认规则找本机数据目录（赋 undefined 会变成字符串 "undefined"）。
if (!REAL && !process.env.CLAUDE_HUB_DATA_DIR) process.env.CLAUDE_HUB_DATA_DIR = tmp;

// ---- 假模型：按提问内容回各功能能解析的答案 ----
const GOOD_STYLE = JSON.stringify({ tone: ['先给判断'], examples: [{ cat: 'chat', text: '周末去哪玩' }] });
function mockAnswer(body) {
  const sys = body.messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
  const user = String(body.messages.at(-1).content || ''), all = sys + '\n' + user;
  if (/今日看点/.test(all)) return JSON.stringify({ overview: [{ text: '大家在讨论新版调度方案的上线节奏', sources: ['P1'] }], items: [{ source: 'P1', summary: '调度方案二期上线计划与风险' }, { source: 'P2', summary: '食堂新菜单（据标题）' }] });
  if (/等你回复/.test(all)) return '```json\n' + JSON.stringify({ items: [{ c: 'c1', verdict: 'reply', reason: '确认周五评审时间' }] }) + '\n```';
  if (/页面类型/.test(all)) { const ids = [...user.matchAll(/### id=(\S+)/g)].map(m => m[1]); return JSON.stringify(ids.map(id => ({ id, pageType: '其他', topics: [], quote: '' }))); }
  if (/进展卡/.test(all)) return '正在跑第二轮仿真对齐，暂时没卡住';
  if (/tone|口吻|examples/.test(all)) return GOOD_STYLE;
  if (/接待助手/.test(all)) return '资料里写的是周五 15:00 评审，地点在 3 楼会议室。';
  return '整理好的文字：请把调度方案二期的评审材料周五前发我。';
}
function startMock() {
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    if (FAIL) { res.writeHead(FAIL, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'mock ' + FAIL } })); return; }
    const body = JSON.parse(raw || '{}'), text = mockAnswer(body);
    const inChars = body.messages.reduce((n, m) => n + String(m.content || '').length, 0);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = o => res.write(`data: ${JSON.stringify(o)}\n\n`);
    for (let i = 0; i < text.length; i += 40) send({ choices: [{ index: 0, delta: { content: text.slice(i, i + 40) } }] });
    send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: Math.ceil(inChars / 1.6), completion_tokens: Math.ceil(text.length / 1.6) } });
    res.end('data: [DONE]\n\n');
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r(server)));
}

async function main() {
  const FR = require('../core/feature-runtime');
  const IF = require('../core/interface-first');
  let server = null;
  if (!REAL) {
    server = await startMock();
    const baseURL = `http://127.0.0.1:${server.address().port}/v1`;
    FR.configure({ route: () => ({ baseURL, key: 'mock', model: MODEL || 'mock-model' }), ensureProxy: async () => {}, detect: () => ({ company: true, gateway: false }), dataDir: () => tmp });
  }
  const runtime = () => FR;
  const rows = [];
  const record = async (feature, fn) => {
    const before = IF.recent().length, t0 = Date.now();
    let ok = false, detail = '', error = '';
    try { const r = await fn(); ok = !!r.ok; detail = r.detail || ''; } catch (e) { error = String(e.message || e).slice(0, 120); }
    const m = IF.recent().slice(before).find(x => x.feature === feature) || null;
    const row = { feature, via: m?.ok ? "interface" : m ? (["auth", "aborted"].includes(m.kind) ? `stopped(${m.kind})` : `fallback(${m.kind})`) : "legacy", ms: Date.now() - t0, interfaceMs: m?.ms ?? null,
      inTokens: m?.usage?.prompt_tokens ?? null, outTokens: m?.usage?.completion_tokens ?? null, model: m?.model || '', parsed: ok, detail, error };
    rows.push(row); console.log(JSON.stringify(row));
  };
  const legacyStub = label => () => { throw Object.assign(new Error(`已降到原路径（${label}，冒烟用桩）`), { legacy: true }); };

  const { CompanyAiTasks } = require('../core/company-ai-tasks');
  const tasks = new CompanyAiTasks({ dataDir: tmp, runtime, pollMs: 5,
    createSession: async () => ({ ok: false, message: '已降到原路径（CodeAgent 会话，冒烟用桩）' }), sendPrompt: async () => ({ ok: true }), lastFinal: () => null, closeSession: async () => {} });
  const polish = require('../core/prompt-polish').SYSTEM_PROMPT;
  await record('text', async () => { const r = await tasks.run({ system: polish, text: '那个调度二期的评审材料 周五前给我 顺便看下风险', label: '整理草稿' }); return { ok: r.via === 'interface' && !!r.text, detail: `chars=${polish.length + 30}` }; });
  tasks.close();

  // 2. 论坛热帖：真实的挑帖、拼提问、解析
  const M = require('../core/company-forum/summary');
  const { CompanyForum, INSTRUCTIONS } = require('../core/company-forum/service');
  const snap = { sites: [{ id: 'jx', name: '稼先社区', ok: true, lists: [{ label: '热榜', posts: [
    { title: '调度方案二期上线计划', excerpt: '二期计划在 Q1 上线，风险在于多小区协同的时延预算……'.repeat(20), views: 3200, replies: 41 },
    { title: '食堂新菜单', views: 900, replies: 12 }] }] }] };
  const picked = M.pickForSummary(snap, 10), prompt = M.summaryPrompt(picked, { day: '2026-12-05' });
  await record('forum', async () => {
    let got = null;
    const fake = { deps: { runtime }, now: () => Date.now(), changed() {}, finishSummary: (job, text, err) => { got = { text, err }; } };
    const handled = await CompanyForum.prototype.tryInterface.call(fake, { prompt });
    const parsed = got && !got.err ? M.parseSummary(got.text, picked) : null;
    return { ok: handled && !!parsed && Object.keys(parsed.items).length === 2, detail: `chars=${INSTRUCTIONS.length + prompt.length} items=${parsed ? Object.keys(parsed.items).length : 0}${got?.err ? ' err=' + got.err.slice(0, 40) : ''}` };
  });

  // 3. 待回复复核：真实拼提问与解析（候选用玩具会话）
  const RR = require('../core/company-assistant/reply-review');
  const { CompanyAssistant } = require('../core/company-assistant/service');
  const cands = [{ c: 'c1', conv: 'u1', convName: '张三', group: false, lastKey: 'k1', lines: ['12-05 10:01 张三: 周五下午评审可以吗？', '12-05 10:02 张三: 材料我今晚发你'] },
    { c: 'c2', conv: 'g1', convName: '调度二期', group: true, lastKey: 'k2', lines: ['12-05 09:30 李四（@我）: 收到，谢谢'] }];
  const rrPrompt = RR.prompt(cands, { now: Date.now() });
  await record('replyReview', async () => {
    let got = null, enq = false;
    const fake = { deps: { runtime }, closed: false, replyReviewInterface: null, changed() {}, enqueue: () => { enq = true; }, finishReplyReview: (job, text, err) => { got = { text, err }; },
      // 2026-12-12：复核只走接口，走不了就记「跳过」而不是排进助理会话
      quietReviewRuntime: CompanyAssistant.prototype.quietReviewRuntime, skipReplyReview: (job, reason) => { got = { text: '', err: '跳过：' + (reason || '没有可用的模型接口') }; } };
    await CompanyAssistant.prototype.reviewViaInterface.call(fake, { type: 'reply-review', prompt: rrPrompt });
    const items = got && !got.err ? RR.parse(got.text, cands) : null;
    return { ok: !!items, detail: `chars=${rrPrompt.length}${enq ? ' fell-back-to-lane' : ''}${got?.err ? ' err=' + got.err.slice(0, 40) : ''}` };
  });

  // 4. 进展卡摘要：真实提问模板与整理
  const PC = require('../main/progress-card-service');
  const card = '## 进展\n- 这件活：示例任务\n- 状态：顺利\n' + '- 细节：第 1 步已完成，正在做第 2 步\n'.repeat(30);
  const dialogue = '用户：继续\nAI：第 2 步已开始，预计 20 分钟\n'.repeat(40);
  await record('progress', async () => { const t = PC.tidyGhost(await PC.haikuSummarizer({ runtime })(PC.GHOST_PROMPT(card, dialogue))); return { ok: !!t, detail: `chars=${PC.GHOST_PROMPT(card, dialogue).length}` }; });

  // 5. 团队来信作答
  const { interfaceRunModel } = require('../main/community-crew-service');
  const crewPrompt = '你是「甲」的接待助手，替他回答团队同事的 agent 发来的问题。只依据下面【可外答资料】作答。\n\n【提问人】乙\n【问题】二期评审什么时候？\n\n【可外答资料】二期评审定在周五 15:00，3 楼会议室。';
  await record('crewAnswer', async () => { const t = await interfaceRunModel({ interfaceRuntime: runtime, legacy: legacyStub('一问一答'), logger: { warn() {} } })(crewPrompt); return { ok: !!t, detail: `chars=${crewPrompt.length}` }; });

  // 6. 蒸馏自己：完整服务（玩具档案），真实拼规则与样本、解析画像
  const { createSelfDistillService } = require('../main/self-distill-service');
  const NOW = Date.now(), MINE = ['行', '好嘞', '我看下', '仿真结果出来了吗', '这个调度方案再对一下', '这周把仿真的结果整理成一页发给大家'];
  const arch = []; for (let i = 0; i < 60; i += 1) { const t = NOW - (i + 1) * 3 * 3600000; arch.push({ id: 'a' + i, at: t, a: 'u1', t: '别人的话' + i }); arch.push({ id: 'b' + i, at: t + 120000, a: 'me', m: 1, t: MINE[i % MINE.length], ct: 'TEXT' }); }
  const sdDir = fs.mkdtempSync(path.join(tmp, 'sd-'));
  const sd = createSelfDistillService({ dataDir: sdDir, now: () => NOW, sendToRenderer() {}, companyOnly: true, interfaceRuntime: runtime, findCommand: () => '',
    resolveBackend: () => ({ kind: 'codeagent', model: '' }), runFeature: legacyStub('一问一答'), logger: { warn() {} },
    getAssistant: () => ({ dir: sdDir, snapshot: () => ({ login: { ok: true, uid: 'me' }, conversations: [], messages: {} }),
      archive: { owner: () => 'me', status: () => ({ available: true, messages: 120 }), loadIndex: () => ({ convs: { u1: { name: '张三' } }, names: { u1: '张三' } }), read: () => arch.slice() } }) });
  await record('distill', async () => { sd.run({}); await sd.lastJob; const p = sd.status().portrait; return { ok: !!p?.speak?.tone?.length, detail: `note=${p?.noteCode || ''}` }; });

  // 7. PPT 库地图：真实拼一批 10 页、解析
  const PM = require('../core/company-assistant/ppt-map');
  const tax = PM.compile ? PM.compile(PM.DEFAULT_TAXONOMY) : null;
  const batch = Array.from({ length: 10 }, (_, i) => ({ id: 'p' + i, name: '调度二期汇报.pptx', page: i + 1, text: '多小区协同调度的时延预算与上线计划，第 ' + (i + 1) + ' 页。'.repeat(20) }));
  const mapPrompt = PM.buildClassifyPrompt(batch, tax);
  const ch = require('../core/company-assistant/ppt-map-model').createCodeAgentChannel({ dataDir: tmp, runtime, findCommand: () => null });
  await record('pptMap', async () => { const t = await ch.run(mapPrompt); const rows = PM.parseModelJson(t); return { ok: Array.isArray(rows) && rows.length === 10, detail: `chars=${mapPrompt.length}` }; });

  if (server) server.close();
  if (OUT) fs.writeFileSync(OUT, rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  const pass = rows.filter(r => FAIL ? (FAIL === 401 ? /auth|登录/.test(r.via + r.error) : r.via.startsWith('fallback')) : r.via === 'interface' && r.parsed).length;
  console.log(`SUMMARY ${pass}/${rows.length} ${FAIL ? 'fail=' + FAIL : REAL ? 'real' : 'mock'}`);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exitCode = pass === rows.length ? 0 : 1;
}
main().catch(e => { console.error(e); process.exitCode = 1; });
