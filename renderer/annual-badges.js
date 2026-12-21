'use strict';
const styles = `:host{all:initial}
*{box-sizing:border-box;margin:0;padding:0}
/* 外框和操作区跟随主题，徽章插画、成绩单和印刷海报共用固定配色。 */
dialog{--paper:#fff;--life:#f0b35a;--v2track:#cfe3da;--warn-ink:#b45309;--warn-bg:#fdf3e7;--navy:#172e4b;--rose:#d26054;--blue:#315d8e;--ribbon:#e88055;--medal:#ffdd8b;--rim:#a97739;--cream:#fff6dc;--coral:#ef8b60;--gold:#ffdb8c;--ivory:#fffbec;--pine:#143c34;--vanilla:#fff1cf;--butter:#ffe8af;--caption:#6e7474;--selected:#e1f1e9;--track:#edf1ee;--bar:#448671;--lemon:#fff4d9;--green:#185143;--hover:#246855;}
dialog{--ink2:var(--fg-default);--acc:var(--brand);--acc-ink:var(--brand-text);--acc-bg:var(--brand-tint);--line:var(--border-mid);--line2:var(--border-subtle);--main:var(--surface-card);background:var(--surface-raised);--font-num:"Segoe UI","Microsoft YaHei UI",sans-serif;--shadow:0 1px 2px #0001;font:14.5px/1.65 "Microsoft YaHei UI","Microsoft YaHei",sans-serif;user-select:text}
button{background:none;border:0;cursor:pointer;font:inherit;color:inherit}button:disabled{cursor:default;opacity:.6}
.btn{padding:6px 12px;border-radius:8px;border:1px solid var(--line);background:var(--surface-raised);font-size:14px;white-space:nowrap}
.btn:hover{border-color:var(--acc)}.btn.p{background:var(--acc);color:var(--brand-ink)}
#badges{padding:0;max-width:97vw;width:1220px;max-height:96vh;background:var(--surface-canvas)}
.mini{width:30px;height:30px;flex:none}
#stage{min-height:0}#badges:has(.deleted){width:min(620px,95vw)}#stage:has(.deleted){min-width:0}
.deleted p{line-height:1.9}.deleted small{color:var(--fg-muted);display:block;margin:14px 0 24px}.deleted progress{width:100%;accent-color:var(--brand);margin:0 0 18px}.foot span{font-size:13px}.foot button{margin-left:10px}.wrap{max-width:1220px;margin:auto;padding:0 24px;}
.toolbar,.flexr,.between,.foot,.arrows{display:flex;align-items:center;gap:12px}
.toolbar,.between,.foot{justify-content:space-between}
.toolbar{height:78px}.toolbar strong{font-size:19px}.toolbar small,.foot{font-size:13px;color:var(--fg-muted)}
.toolbar b{font-size:12px;color:var(--acc-ink);background:var(--acc-bg);padding:4px 8px;border-radius:6px}
.frame{height:clamp(525px,calc(100vh - 250px),670px);border-radius:19px;overflow:hidden;position:relative;background:var(--paper);color:var(--navy)}
.foot{height:48px}.foot button:hover,.link{color:var(--acc-ink)}
.wrap button:focus-visible,dialog button:focus-visible{outline:3px solid var(--brand);outline-offset:-3px}
.wrap svg{display:block}.art{width:100%;height:100%}.frame h2,.frame h3{margin:0;color:inherit;letter-spacing:-.03em}
.frame h2{font-size:36px;line-height:1.3}.frame h3{font-size:22px}.ey{letter-spacing:.12em;font-size:13px;font-weight:700}
.digit{font-family:var(--font-num);font-variant-numeric:tabular-nums;line-height:1.08;letter-spacing:-.045em;font-weight:700}
.frame button{transition:background .18s,transform .18s}.frame button:hover{transform:translateY(-2px)}
.letter p{font-size:17px;max-width:465px;margin:12px 0 20px}.plainpill{display:inline-flex;align-items:center;gap:14px;border-radius:30px;background:var(--navy);color:var(--brand-ink);padding:9px 20px;font-size:14px}
.C{display:grid;grid-template-columns:34% 66%;border:1px solid var(--line)}
.prize{background:var(--pine);color:var(--vanilla);text-align:center;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:28px}
.prize svg{height:38%;max-height:230px}.prize .digit{font-size:36px}.prize p{font-size:15px}.prize button{background:var(--butter);color:var(--pine);margin-top:10px}
.ranking{padding:20px 28px;display:grid;grid-template-rows:46px 32px repeat(10,1fr);min-height:0}
.rrow{display:grid;grid-template-columns:6% 23% 24% 14% 14% 19%;align-items:center;text-align:right;padding:0 12px;border-radius:7px;font:15px var(--font-num)}
.rrow span:first-child,.rrow span:nth-child(2),.rrow span:nth-child(3){text-align:left}
.rrow .flexr{gap:9px}.rrow:first-of-type{color:var(--caption);font-size:13px}
.rrow[aria-pressed=true],.rrow:hover{background:var(--selected);color:var(--pine)}.rrow .mini{width:28px;height:28px}
.rankbar{width:94%;border-radius:4px;height:10px;background:var(--track)}.rankbar i{display:block;background:var(--bar);border-radius:4px;height:100%}
dialog{border:0;border-radius:16px;margin:auto;padding:26px;width:min(520px,94vw);max-height:94vh;color:var(--ink2)}dialog::backdrop{background:rgba(var(--rgb-overlay),.49)}
dialog h2{font-size:21px;margin:0}.drow{display:flex;justify-content:space-between;gap:16px;padding:12px 0;border-bottom:1px solid var(--line2)}.drow span{color:var(--fg-muted)}
dialog p{margin:12px 0}.share{width:820px}.proof{display:grid;grid-template-columns:48% 1fr;gap:25px;margin-top:16px}
#poster{width:100%;max-height:calc(94vh - 125px);object-fit:contain;align-self:center;cursor:zoom-in}#poster.zoom{max-height:none;cursor:zoom-out}
.names{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:16px 0}.names button{padding:8px 4px;border-radius:6px;background:var(--main);font-size:13px}.names button.on{background:var(--acc-bg);color:var(--acc-ink)}.names button:hover{outline:1px solid var(--acc)}
.deleted{display:block;background:var(--surface-raised);text-align:left;color:var(--fg-strong)}
.deleted h2{font-size:23px;color:var(--fg-strong)}.deleted h2+p{font-weight:600}
.deleted .btn.p{color:var(--paper);background:var(--green);border-color:var(--green)}.deleted .btn.p:hover{background:var(--hover)}
.deleted .actions{display:flex;gap:10px;align-items:center}.actions #exit{margin-left:auto}
.switcher{display:flex;gap:3px;padding:3px;border-radius:10px;background:var(--surface-active)}.switcher button{padding:6px 14px;border-radius:7px;color:var(--fg-muted);font-size:14px;white-space:nowrap}.switcher [aria-pressed=true]{color:var(--acc-ink);background:var(--surface-raised);font-weight:600;box-shadow:var(--shadow)}
.frame.self{display:grid;grid-template-columns:44% 1fr;grid-template-rows:1fr;gap:0;padding:0;--ko:#182e4c;--sub:#555965;--glow:#ffe3bb;--base:#fff7ea;--t:#934426;--stripe:#f4d6b3;color:var(--ko);background:var(--base)}
.self.C{--base:#fff;--glow:var(--pine);--ko:var(--pine);--t:#26725a;--stripe:#cce0d4}
.mirror{display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;background:var(--glow);padding:18px 26px;position:relative;min-height:0}
.mirror .ey,.work .ey{color:var(--t)}.mirror svg{height:43%;width:100%;margin:9px 0}.mirror h2{font-weight:700;letter-spacing:.01em;font-size:clamp(29px,3.85vh,38px)}
.mirror p{font-size:16px;line-height:1.8;margin-top:13px;max-width:370px}.self.A .mirror h2,.self.E h2{font-family:STZhongsong,SimSun,serif}
.work{display:grid;grid-template-rows:auto 1fr 1.25fr auto;padding:clamp(22px,4.5vh,44px) 46px;gap:14px;min-height:0}
.work article{display:flex;flex-direction:column;justify-content:center;gap:7px;border-bottom:1px solid var(--stripe);padding:4px 0 15px}
.work article h3{font-size:24px}.work article p{font-size:16px}.work q{font-weight:bold;color:var(--t);font-size:17px;quotes:'“' '”'}.work header{display:flex;justify-content:space-between;align-items:center;gap:10px}.work small{color:var(--sub);font-size:13px}.work button{padding:6px 13px;border:1px solid var(--stripe);border-radius:20px;font-size:14px}.work .between{gap:6px}
@media(max-width:1250px){.toolbar small{display:none}.switcher button{padding:6px 10px}.work{padding:22px 25px}.work article h3{font-size:21px}}
.C .mirror{color:var(--lemon)}.C .mirror .ey{color:var(--gold)}.work header strong{font-size:18px}
.rrow .flexr{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.prize h3{overflow-wrap:anywhere}
.frame{height:clamp(510px,calc(96vh - 140px),650px)}
#stage{min-width:910px}.deleted{padding:30px}.rrow{font-family:var(--font-num);font-variant-numeric:tabular-nums}
.toolbar{gap:7px}.toolbar .flexr{gap:8px}.toolbar strong{white-space:nowrap}
@media(max-width:1150px){.ranking{padding:14px}.switcher button{padding:6px}.prize{padding:14px}.wrap{padding:0 12px}.toolbar strong{font-size:16px}}
@media(max-height:810px){.toolbar{height:60px}.foot{height:38px}.work{padding:20px;gap:8px}.work article{gap:5px}.mirror svg{height:36%;margin:4px 0}.work article h3{font-size:21px}.frame{height:clamp(510px,calc(96vh - 110px),650px)}}
`;
const v2css = `
.prize .rel{font-size:17px;font-weight:600;max-width:300px}.facts{display:flex;flex-wrap:wrap;justify-content:center;gap:6px 14px;font-size:13px;opacity:.92}.facts b{color:var(--gold);margin:0 2px}
.rankbar>i{position:relative;overflow:hidden}.split{position:absolute;inset:0;display:flex}.split i{display:block;height:100%;background:var(--bar)}.split i.lf{background:var(--life)}.rankbar.v2>i{background:var(--v2track)}
.key{display:inline-block;width:10px;height:10px;border-radius:2px;background:var(--bar);margin:0 4px 0 8px;vertical-align:-1px}.key.lf{background:var(--life)}
.warnchip{color:var(--warn-ink);background:var(--warn-bg);padding:2px 7px;border-radius:6px;white-space:nowrap}
.mfacts{display:flex;gap:34px;margin-top:14px;font-size:14px}.mfacts span{display:flex;flex-direction:column;gap:2px}.mfacts b{color:var(--gold);font-size:20px;font-family:var(--font-num)}.mfacts small{opacity:.75;font-size:12px}
.work.v2{grid-template-rows:auto 1.3fr 1fr auto auto;gap:10px}.work.v2 ol{margin:0;padding-left:20px;display:flex;flex-direction:column;gap:5px}.work.v2 li b{display:block;font-size:17px}.work.v2 li span{font-size:13.5px;color:var(--sub)}
.work.v2 article{padding:2px 0 10px}.work.v2 q{font-size:15px}.modes{display:flex;gap:8px;flex-wrap:wrap}.modes span{background:var(--selected);border-radius:16px;padding:4px 12px;font-size:13px}.modes b{margin-right:6px}
.frame.self.dense .work.v2 li span{-webkit-line-clamp:1}.frame.self.dense .mirror svg{height:34%;margin:4px 0}.frame.self.dense .work.v2{gap:6px}
.frame.self.denser .work.v2 q{-webkit-line-clamp:1}.frame.self.denser .modes span{font-size:12px;padding:2px 10px}.frame.self.denser .work.v2{overflow-y:auto}.frame.self.denser .work.v2 .between{position:sticky;bottom:calc(-1 * clamp(18px,3vh,30px));background:var(--base);padding:4px 0}.frame.self.denser .mirror p{line-height:1.6;margin-top:8px}.frame.self.denser .mirror svg{height:28%}
dialog .quote{background:var(--main);border-left:4px solid var(--hover);padding:8px 12px;border-radius:4px}
.frame.self{grid-template-columns:44% minmax(0,1fr)}.work.v2{padding:clamp(18px,3vh,30px) 40px;gap:8px;min-width:0}.work.v2>*{min-width:0}.work.v2 li b{font-size:16px}.work.v2 li span{font-size:13px;line-height:1.45;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}.work.v2 article{gap:4px;padding:0 0 8px}
.work.v2 q{font-size:14px;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}.modes{flex-direction:column;gap:4px}.modes span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding:3px 12px;max-width:100%;box-sizing:border-box}.work.v2 .between small{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}.work.v2 .between button{flex:none;white-space:nowrap}
`;
const num = n => n.toLocaleString('en-US'), pad = n => String(n).padStart(2, '0');
const tone=['#fd986e','#91d9cc','#ffcf5c','#afaff0','#f7afad','#82bde7','#f5cf8b','#a6d59b','#bdacf5','#ffae61','#fff6df'];
const icon=(i=10,open=false)=>`<g fill="${tone[i]}" stroke="var(--navy)" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round">
${i%3===1?'<circle cx="26" cy="27" r="16"/><circle cx="74" cy="27" r="16"/>':i%3===2?'<path d="M12 48L15 9 44 23H58L85 9 89 49Z"/>':'<path d="M50 24Q30 -3 55 9L58 17Q82 4 69 24"/>'}
<path d="M6 60C6 29 28 19 50 19S94 31 94 60Q94 90 50 90T6 60Z"/>
<g fill="var(--navy)" stroke="none"><ellipse cx="35" cy="52" rx="3.6" ry="5.4"/><ellipse cx="65" cy="52" rx="3.6" ry="5.4"/></g>
<path d="M44 60Q50 67 56 60${open?'Q50 79 44 60':''}" fill="${open?'var(--navy)':'none'}"/>
<path d="M21 62h6M73 62h6" stroke="var(--rose)" stroke-width="5"/>
${i===10?'<path d="M11 39Q22 7 54 12Q81 11 90 39Z" fill="var(--blue)"/><path d="M42 39H97" stroke-width="6"/>':''}</g>`;
const svg=(x,y,body,cls='art')=>`<svg class="${cls}" viewBox="0 0 ${x} ${y}" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">${body}</svg>`;
const face=i=>svg(100,100,icon(i),'mini'), at=(i,x,y,s,a=0)=>`<g transform="translate(${x} ${y}) scale(${s}) rotate(${a} 50 50)">${icon(i,true)}</g>`;
const detailBtn=`<button class="plainpill" data-detail>看两个人的故事　↗</button>`;

function workSummary(w) {
  const enough = w.count >= 5 && w.peers >= 2;
  const goal = w.goal * 2 >= w.count;
  const heading = !enough ? '再积累一些对话' : goal ? '我习惯先问清目标' : w.action * 2 >= w.count ? '我常主动接下任务' : '我的沟通记录';
  const hasAction = enough && w.action * 2 >= w.count;
  const goalText = `抽样 ${w.count} 段工作对话，其中 ${w.goal} 段我先问过目标。`;
  const actionText = `${w.count} 段对话里，有 ${w.action} 段我写清了下一步做什么、由谁来做。`;
  const obs = w.count ? (!goal && hasAction ? '抽样的 ' + actionText : goalText) : '当前没有足够明确的需求与回复。';
  const strength = hasAction ? '我会把讨论落到下一步' : enough && goal ? '我会先确认目标' : '暂时只看统计';
  const basis = !enough ? '至少需要两位伙伴、五段可判断的工作对话，才能总结沟通习惯。'
    : goal && !hasAction ? goalText : actionText;
  const time = hasAction && w.missing > 0;
  return { enough, heading, obs, strength, basis, time };
}

const SLOT = ['凌晨','凌晨','凌晨','凌晨','凌晨','凌晨','早上','早上','上午','上午','上午','上午','中午','中午','下午','下午','下午','下午','傍晚','晚上','晚上','晚上','深夜','深夜'];
function peakOf(hours, k = 1) {
  const by = new Map();
  (hours || []).forEach((n, h) => by.set(SLOT[h], (by.get(SLOT[h]) || 0) + n));
  return [...by].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).slice(0, k).map(([x]) => x).join('、');
}
const escapeHtml = s => String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
// 放进属性值（如 title）的文字还要转引号：模型文案可能带 " 或 '。
const escapeAttr = s => escapeHtml(s).replaceAll('"','&quot;').replaceAll("'",'&#39;');
function openBadges({ document, ipcRenderer }) {
  const host = document.createElement('div');
  host.id = 'annual-badges-host';
  document.body.append(host);
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = '<style>' + styles + v2css + '</style><dialog id="badges" aria-label="我的 WeLink 年度社交画像"><div id="stage"></div></dialog><dialog id="popup"></dialog>';
  const $ = id => root.getElementById(id);
  const main = $('badges'), modal = $('popup'), stage = $('stage');
  const fitWatch = typeof ResizeObserver === 'function' ? new ResizeObserver(() => { if (selfView && !disposed) fitSelf(); }) : null;
  fitWatch?.observe(stage);
  const visible = new Set();
  let ticket, result, people = [], total = 0, active, idx = 0, selfView = false, disposed = false;
  const call = (action, extra) => ipcRenderer.invoke('company-assistant:annual-badges', { action, ticket, ...extra });
  let timer, started, useModel;
  // 伙伴部门与级别开关（默认显示，一个开关管两样）。记在本机，下次打开沿用。
  const DEPT_KEY = 'hubAnnualBadges.showDept';
  const store = (() => { try { return document.defaultView?.localStorage || null; } catch { return null; } })();
  let showDept = (() => { try { return store?.getItem(DEPT_KEY) !== '0'; } catch { return true; } })();
  const deptOf = p => showDept && p.dept ? p.dept : '';
  // 级别包一层 .lv：真机验收截图前把它遮住，级别不进任何图片文件（第 5 轮审查）。
  const levelOf = p => showDept && p.level ? '<span class="lv">' + p.level + '级</span>' : '';
  // 卡片标题上部门和级别并列（12-21 定 C：都显示，沿用同一个开关）。
  const orgOf = p => [deptOf(p), levelOf(p)].filter(Boolean).join('　');
  const steps = { local:'在本机统计收发和抽取样本', connecting:'连接个人 CodeAgent', model:'分析互动和工作习惯', writing:'整理徽章和建议' };
  function close() {
    clearInterval(timer);
    if (disposed) return;
    disposed = true;
    fitWatch?.disconnect();
    ipcRenderer.removeListener('company-assistant:changed', check);
    document.removeEventListener('visibilitychange', check);
    if (ticket) void call('clear').catch(() => {});
    visible.clear(); people = []; result = null;
    modal.close(); main.close(); root.replaceChildren(); host.remove();
  }
  async function check() {
    if (!ticket || disposed) return;
    const id = ticket;
    try {
      const state = await call('check');
      if (disposed || id !== ticket) return;
      if (!state.ok) return close();
      if ($('progress') && steps[state.step])
        $('progress').textContent = (useModel ? steps[state.step] + (state.step === 'model' && state.count ? `（${state.count[0]} / ${state.count[1]}）` : '') : '在本机统计收发') + '　·　已用 ' + Math.floor((Date.now()-started)/1000) + ' 秒';
    } catch { if (id === ticket) close(); }
  }
  function status(message, retry = false) {
    stage.innerHTML = '<div class="deleted"><h2>WeLink 年度徽章</h2><p role="status"></p><div>' +
      (retry ? '<button class="btn p" id="retry">重试</button>　' : '') + '<button class="btn" id="exit">关闭</button></div></div>';
    stage.querySelector('p').textContent = message;
  }
  function intro() {
    stage.innerHTML = `<section class="deleted"><h2>我的 WeLink 年度徽章</h2>
      <p>将用你的 CodeAgent 模型逐位分析，预计 3–5 分钟。</p>
      <p>本机先统计最常聊的十位伙伴，再把每位的姓名、收发统计和按对话段抽取的私聊原文（每人最多约 1.5 万字；不过滤工作、薪酬、健康等话题，员工自己判断；只把密码、口令等凭据值打码，对 AI 下指令的消息不送）交给你的个人 CodeAgent。条数、比例和称呼次数都由本机统计。</p>
      <small>一次分析预计消耗约 15–22 万个 token，实际以模型计量为准。结果只在本机显示，关闭即清除。取消无法撤回已发出的样本。</small>
      <div class="actions"><button class="btn p" id="start">用 CodeAgent 分析</button><button class="btn" id="local">只看本机统计</button><button class="btn" id="exit">关闭</button></div></section>`;
  }
  async function generate(model) {
    useModel = model;
    started = Date.now();
    people = []; result = null; selfView = false; idx = 0; ticket = null;
    stage.innerHTML = '<section class="deleted"><h2>生成年度徽章</h2><p role="status" id="progress">正在本机统计今年的私聊…</p><progress></progress><div><button class="btn" id="exit">取消分析</button></div></section>';
    try {
      const ready = await call('open');
      ticket = ready.ticket;
      if (disposed) { if (ticket) await call('clear'); return; }
      if (!ready.ok) return status(ready.error, true);
      timer = setInterval(check, 1000);
      const reply = await call('generate', { codeAgent: model, showDept });
      if (disposed) return;
      if (!reply.ok) return status(reply.error, true);
      result = reply.result;
      if (result.empty) return status('今年还没有可统计的私聊。请检查本机长期档案和忽略设置。', true);
      // 只允许已清理的中文姓名用于本机展示，其余始终用匿名编号。
      people = result.people.map(p => ({ ...p, tag: escapeHtml(p.tag), story: escapeHtml(p.story), relation: p.relation && escapeHtml(p.relation), pattern: p.pattern && escapeHtml(p.pattern), moment: p.moment && { retell: escapeHtml(p.moment.retell) }, topics: (p.topics || []).map(t => escapeHtml(t.t)), callMe: (p.callMe || []).map(c => ({ word: escapeHtml(c.word), n: c.n })), callThem: (p.callThem || []).map(c => ({ word: escapeHtml(c.word), n: c.n })), dept: p.dept ? escapeHtml(String(p.dept)) : '', level: /^\d{1,2}(?:-\d{1,2})?$/.test(p.level) ? p.level : '', name: typeof p.name === 'string' && p.name.length <= 16 ? escapeHtml(p.name) : '', label: '伙伴 ' + pad(p.i + 1) }));
      total = people.reduce((s, p) => s + p.n, 0);
      render();
    } catch { if (!disposed) status('本机统计失败，请稍后重试。', true); }
    finally { clearInterval(timer); }
  }
  const pct = (a, b) => b ? Math.round(a * 100 / b) : 0;
  const md = d => d ? Number(d.slice(5, 7)) + '.' + d.slice(8) : '';
  // 统计范围常驻一行：和「统计范围」弹窗、本机统计逐项一致。
  function scopeLine() {
    const sc = result.scope;
    if (!sc) return `${result.first} — ${result.last}`;
    return `${md(sc.from)}—${md(sc.to)} · ${num(sc.convs)} 个私聊 · ${num(sc.messages)} 条${sc.failing ? ` <span class="warnchip">同步停在 ${md(sc.lastOk) || '—'}</span>` : ''}`;
  }
  // 分类覆盖不到八成就不给比例（未分类不能当 0 算）。
  const known = z => !!z.split?.sampled && (z.split.work + z.split.life + z.split.mixed) >= z.split.sampled * 0.8;
  const splitBar = z => known(z) ? `<span class="split" title="抽样 ${z.split.sampled} 条：工作 ${z.split.work} · 生活 ${z.split.life} · 混合 ${z.split.mixed}"><i style="width:${pct(z.split.work, z.split.sampled)}%"></i><i class="lf" style="width:${pct(z.split.life, z.split.sampled)}%"></i></span>` : '';
  function render() {
    const incomplete = result.partial || result.skipped;
    const local = selfView ? !result.self : people[idx].local;
    const source = result.fallback ? escapeHtml(result.fallback)+'，已显示本机统计。<button class="link" id="retry">重新分析</button>'
      : result.mixed && local ? '本页模型回复不完整或含密码、指令类内容，已改用本机统计' : result.self || result.mixed ? '个人 CodeAgent 分析' : '本机统计';
    const usage = result.tokens ? ' · '+num(result.tokens)+' 个 token' : '';
    stage.innerHTML = `<div class="wrap"><div class="toolbar"><div class="flexr"><strong>我的 WeLink 年度社交画像</strong><small>${scopeLine()}</small></div>
      <div class="flexr"><div class="switcher"><button id="peers" aria-pressed="${!selfView}">${people.length===10?'十位伙伴':'聊天伙伴'}</button><button id="myself" aria-pressed="${selfView}">我的画像与工作建议</button></div>
      <button class="btn" id="scope">${incomplete?'统计范围 · 部分记录':'统计范围'}</button><button class="btn p" id="share">伙伴分享长图</button><button class="btn" id="exit">关闭</button></div></div>
      <section class="frame C ${selfView?'self':''}">${selfView ? selfPortrait(result.work) : podium(people[idx])}</section>
      <div class="foot"><span>${source}${usage}　·　仅供参考，关闭即清除</span><button id="clear">删除本次画像</button></div></div>`;
    if (selfView) fitSelf();
  }
  // 自画像要一屏放下（12-21 绿区第 3 轮：长文案溢出）：放不下就逐级收紧，完整文字留在悬停提示里。
  // 窗口缩放后重新量（第 4 轮审查 P1）：先清掉旧档位再逐级加；最紧一档右栏可滚动，统计依据按钮总能点到。
  function fitSelf() {
    const f = stage.querySelector('.frame.self');
    if (!f) return;
    f.classList.remove('dense', 'denser');
    for (const k of ['dense', 'denser']) { if (f.scrollHeight <= f.clientHeight + 2) return; f.classList.add(k); }
  }
function podium(p){return `<div class="prize"><div class="ey">${result.last.slice(0,4)}　/　年度徽章</div>${svg(220,240,`<path d="M64 109L24 228 68 214 86 239 111 154 136 239 154 214 197 228 155 110" fill="var(--ribbon)"/><circle cx="110" cy="102" r="94" fill="var(--medal)"/><circle cx="110" cy="102" r="84" fill="none" stroke="var(--rim)" stroke-width="2" stroke-dasharray="3 5"/><circle cx="110" cy="102" r="72" fill="var(--cream)"/>${at(p.i,44,36,1.32)}`)}<h2>${p.tag}</h2><h3>${p.name || p.label}${orgOf(p) ? '　·　' + orgOf(p) : ''}　·　${p.d} 天</h3><p class="rel">${p.story}</p>${p.split?.sampled ? `<div class="facts">${known(p) ? `<span>工作 <b>${pct(p.split.work, p.split.sampled)}%</b> · 生活 <b>${pct(p.split.life, p.split.sampled)}%</b></span>` : ''}${p.callMe[0] ? `<span>叫你「${p.callMe[0].word}」<b>${num(p.callMe[0].n)}</b> 次</span>` : ''}${peakOf(p.hours) ? `<span>最常聊在<b>${peakOf(p.hours)}</b></span>` : ''}</div>` : ''}${detailBtn}</div>
<div class="ranking" style="grid-template-rows:46px 32px repeat(${people.length},minmax(38px,1fr))"><div class="between"><h3>${people.length===10?"私聊最多的十位伙伴":"本机收录的聊天伙伴"}</h3><span class="sm">${people.some(known) ? '<i class="key"></i>工作 <i class="key lf"></i>生活　·　' : ''}合计 ${num(total)} 条</span></div>
<section class="rrow"><span>排名</span><span>伙伴</span><span>${people.some(known) ? '私聊条数 · 工作/生活' : '私聊条数对比'}</span><span>我发</span><span>对方发</span><span>合计（条）</span></section>
${people.map(z=>`<button class="rrow" data-i="${z.i}" aria-pressed="${z===p}"><span>${pad(z.i+1)}</span><span class="flexr">${face(z.i)}${z.name || z.label}</span><span class="rankbar ${known(z) ? 'v2' : ''}"><i style="width:${100*z.n/people[0].n}%">${splitBar(z)}</i></span><span>${num(z.m)}</span><span>${num(z.r)}</span><b>${num(z.n)}</b></button>`).join('')}</div>`}

  function selfPortrait(w) {
    const art = svg(260,252,`<path d="M84 148L32 244 86 225 102 251 132 170 162 251 180 225 232 244 178 146" fill="var(--coral)"/><circle cx="130" cy="107" r="102" fill="var(--gold)"/><circle cx="130" cy="107" r="92" stroke="var(--rim)" stroke-dasharray="3 6" stroke-width="3" fill="none"/><circle cx="130" cy="107" r="78" fill="var(--ivory)"/>${at(10,59,34,1.43)}`);
    const ai = result.self;
    if (ai?.strengths?.length) return selfV2(ai, art);
    const { enough, heading, obs, strength, basis, time } = ai ? Object.fromEntries(Object.entries(ai).map(([k,v])=>[k,escapeHtml(v)])) : workSummary(w);
    return `<div class="mirror"><div class="ey">我是什么样的人</div>${art}<h2>${heading}</h2><p>${obs}</p></div>
      <div class="work"><header><strong>我的工作习惯</strong><small>仅基于这 ${people.length} 位伙伴的私聊</small></header>
      <article><div class="ey">工作优势</div><h3>${strength}</h3><p>${basis}</p></article>
      <article><div class="ey">可以更好</div><h3>${ai ? escapeHtml(ai.better) : !enough?'等有更多依据再给建议':time?'约好分工时，也说清何时反馈':'把下一步和预期结果说在一起'}</h3>
      ${ai ? `<q>${escapeHtml(ai.advice)}</q>` : enough ? `<p>${time ? `这 ${w.action} 段里，有 ${w.missing} 段未识别到反馈时间。` : ''}下次可以加一句。</p><q>${time?'我来整理，明天下午三点前发你第一版。':'我来核对数据，整理成一页对照表发你确认。'}</q>` : ''}</article>
      <div class="between"><small>只描述沟通习惯，不进入分享图</small><button id="evidence">查看统计依据　↗</button></div></div>`;
  }
  function selfV2(ai, art) {
    const e = escapeHtml, a = escapeAttr, kn = people.filter(known), S = kn.reduce((t, p) => t + p.split.sampled, 0);
    const W = kn.reduce((t, p) => t + p.split.work, 0), L = kn.reduce((t, p) => t + p.split.life, 0);
    const hours = Array(24).fill(0); people.forEach(p => (p.hours || []).forEach((n, h) => { hours[h] += n; }));
    const all = hours.reduce((a, b) => a + b, 0), late = [22, 23, 0, 1, 2, 3, 4, 5].reduce((t, h) => t + hours[h], 0);
    const ref = r => (Array.isArray(r) ? r : []).filter(x => typeof x === 'string').map(x => { const [i, seg] = x.split(':'); return pad(Number(i)) + ':' + seg; }).join('、');
    const list = items => `<ol>${items.map(x => `<li><b>${e(x.t)}</b><span title="${a(x.basis)}（${a(ref(x.ref))}）">${e(x.basis)}（${e(ref(x.ref))}）</span></li>`).join('')}</ol>`;
    return `<div class="mirror"><div class="ey">我是什么样的人</div>${art}<h2>${e(ai.heading)}</h2><p>${e(ai.portrait)}</p>
      <div class="mfacts">${S ? `<span><small>工作 / 生活</small><b>${pct(W, S)}% / ${pct(L, S)}%</b><small>抽样 ${num(S)} 条</small></span>` : ''}${all ? `<span><small>最活跃</small><b>${peakOf(hours)}</b><small>深夜消息 ${pct(late, all)}%</small></span>` : ''}</div></div>
      <div class="work v2"><header><strong>我的工作画像</strong><small>仅基于这 ${people.length} 位伙伴的私聊</small></header>
      <article><div class="ey">工作优势</div>${list(ai.strengths)}</article>
      <article><div class="ey">盲区</div>${list(ai.blindspots)}${ai.advice ? `<q title="${a(ai.advice)}">${e(ai.advice)}</q>` : ''}</article>
      <div class="modes">${(ai.modes || []).map(m => `<span title="${a(m.type)}：${a(m.text)}"><b>${e(m.type)}</b>${e(m.text)}</span>`).join('')}</div>
      <div class="between"><small title="${ai.rhythm ? escapeAttr(ai.rhythm) : ''}">${ai.rhythm ? e(ai.rhythm) : '只描述沟通习惯，不进入分享图'}</small><button id="evidence">查看统计依据　↗</button></div></div>`;
  }
  const row = (key, value) => `<div class="drow"><span>${key}</span><b>${value}</b></div>`;
  function evidence() {
    const w = result.work;
    show('这张画像是怎么来的？', `${result.self ? '<p>CodeAgent 结合分时段抽样的私聊和下方统计生成建议。样本可能遗漏上下文，解读仅供参考。</p>' : ''}<p>按明确的工作请求和我的文字回复分段。出现新请求或间隔超过半小时就另起一段。每人最多均匀取 4 段，本次共 ${w.peers} 人、${w.count} 段。</p>
      ${row('承诺行动前问过目标', w.goal+' 段')}${row('主动说明下一步动作', w.action+' 段')}
      ${row('其中识别到时间',w.timed+' 段')}${row('其中未识别到时间',w.missing+' 段')}
      <p>前两项可以重叠。本机按关键词估计，可能漏看上下文或把其他时间当成反馈时间。没写时间不代表工作延误。建议里的句子是示例。</p>`);
  }
  function detail(p) {
    if (p.split?.sampled || p.relation) {
      const call = [p.callMe?.[0] ? `对方叫你「${p.callMe[0].word}」${num(p.callMe[0].n)} 次` : '', p.callThem?.[0] ? `你叫对方「${p.callThem[0].word}」${num(p.callThem[0].n)} 次` : ''].filter(Boolean).join('；');
      return show((p.name || p.label) + '　·　' + p.tag, `<p><b>${p.story}</b>${p.pattern ? '<br>' + p.pattern : ''}</p>${deptOf(p) ? row('部门', deptOf(p)) : ''}${levelOf(p) ? row('级别', levelOf(p)) : ''}${row('私聊总计', `${num(p.n)} 条（我发 ${num(p.m)} / 对方发 ${num(p.r)}，我占 ${(p.m / p.n * 100).toFixed(1)}%）`)}${p.split?.sampled ? row('工作 / 生活 / 混合', `${num(p.split.work)} / ${num(p.split.life)} / ${num(p.split.mixed)} 条（抽样 ${num(p.split.sampled)} 条${p.split.unclassified ? '，未分类 ' + num(p.split.unclassified) : ''}）`) : ''}${p.topics?.length ? row('主要话题', p.topics.join('、')) : ''}${row('称呼', call || '没有固定称呼')}${peakOf(p.hours) ? row('最活跃时段', peakOf(p.hours, 2)) : ''}${row('谁先开口', `你 ${num(p.openMe || 0)} 次 · 对方 ${num(p.openThem || 0)} 次`)}${row('聊过天的日期', p.d + ' 天')}${p.lunch ? row('午间有消息', p.lunch + ' 天') : ''}${p.thanks ? row('我的致谢用语', p.thanks + ' 条') : ''}${p.name && p.mentions ? row('我提到对方全名', p.mentions + ' 条') : ''}${p.moment ? `<p class="quote">${p.moment.retell}</p>` : ''}<p class="sm">工作/生活按抽样的对话段由模型分类、本机数条数；称呼次数由本机在聊天记录里数；开口指一天第一条或隔 2 小时后的第一条。</p>`);
    }
    show((p.name || p.label)+'　·　'+p.tag,`<p>${p.story}</p>${row('有消息的日期',p.d+' 天')}${deptOf(p) ? row('部门', deptOf(p)) : ''}${levelOf(p) ? row('级别', levelOf(p)) : ''}${row('私聊总计',num(p.n)+' 条')}${row('我发 / 对方发',num(p.m)+' 条 / '+num(p.r)+' 条')}${row('我的消息占比',(p.m/p.n*100).toFixed(1)+'%')}${row('午间有消息',p.lunch+' 天')}${row('我的致谢用语',p.thanks+' 条')}${p.name?row('我提到对方全名',p.mentions+' 条'):''}<p>午间按北京时间 11 点至 14 点统计。致谢按“谢谢、辛苦、感谢”匹配，每条最多计一次。</p>`);
  }
function show(title,html,cls=''){
modal.className=cls;modal.innerHTML=`<div class="between"><h2>${title}</h2><button class="btn" id="cancel">关闭</button></div>${html}`;modal.showModal()}
  // close 事件下一帧才到。用户已打开新内容时，不能把它当作上一个弹窗清空。
  modal.addEventListener('close', () => {
    if (modal.open) return;
    visible.clear(); modal.replaceChildren(); active = null;
  });
  // 分享长图跟随同一个部门与级别开关（12-21 定：开关开着就带上）。画布写纯文字，先还原转义。
  const plain = t => String(t).replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
  function drawPoster() {
    const c = $('poster'), g = c.getContext('2d');
    const [bg,fg,a,tint] = ['#133c34','#fff6d8','#ffdb8c','#285449'];
function rect(x,y,w,h,color){g.fillStyle=color;g.fillRect(x,y,w,h)}
function ball(x,y,r,color){g.beginPath();g.arc(x,y,r,0,2*Math.PI);g.fillStyle=color;g.fill()}
function label(s,x,y,n,col=fg,bold=false,align='left'){g.textAlign=align;g.fillStyle=col;g.font=(bold?'bold ':'')+n+'px "Segoe UI","Microsoft YaHei"';g.fillText(s,x,y,x===162 ? 210 : 940)}
rect(0,0,1080,1920,bg);rect(56,58,968,480,tint);
{[152,137,129].forEach((r,k)=>ball(815,296,r,[a,bg,a][k]));label(String(people.length),815,340,122,bg,true,'center')}
    label('WeLink     /     '+result.last.slice(0,4),100,143,35,fg,true);
    label('年度伙伴榜',100,242,65,fg,true);label(num(total),94,381,112,a,true);
    label('与 '+people.length+' 位伙伴的私聊总条数',100,451,32);
    label(result.first.slice(5)+' — '+result.last.slice(5)+'   /   本机已收录',67,633,32);
    label('私聊消息（条）',1006,633,31,fg,false,'right');
people.forEach((p,i)=>{const y=735+Math.min(185,1050/people.length)*i;rect(69,y-62,942,2,tint);label(pad(i+1),70,y,32,a,true);label(visible.has(i)?plain(p.name):'伙伴 '+pad(i+1),162,y,38,fg,true);rect(385,y-27,434,23,tint);rect(385,y-27,p.n/people[0].n*434,23,i===0?a:fg);label(num(p.n),1005,y,40,fg,true,'right');const org=[deptOf(p),showDept&&p.level?p.level+'级':''].filter(Boolean).join('　');if(org)label(plain(org),385,y+34,24,a)});
    rect(69,1730,942,3,fg);label('我的 WeLink 年度社交画像',69,1822,35,fg,true);
$('mask').textContent=visible.size?'已允许显示 '+visible.size+' 位伙伴的姓名':'已隐藏全部姓名';
$('names').innerHTML=people.filter(p=>p.name).map(p=>`<button data-person="${p.i}" class="${visible.has(p.i)?'on':''}">${pad(p.i+1)} ${p.name}　${visible.has(p.i)?'隐藏':'显示'}</button>`).join('');
    $('saved').textContent = '';
  }
function share(){visible.clear();show('分享长图　·　年度徽章',`<div class="proof"><canvas id="poster" width="1080" height="1920" aria-label="长图预览"></canvas><div><h3 id="mask"></h3><p class="sm">下方名单仅供你确认，不会进入图片。即使打码，熟人仍可能从条数认出彼此。</p><div class="names" id="names"></div><div id="allow"></div><button class="btn" id="resetMask">全部隐藏</button><hr style="border:0;border-top:1px solid var(--line);margin:20px 0"><button class="btn p" id="download">保存 PNG 到本机</button><p id="saved" role="status"></p><p class="sm">1080 × 1920 像素　·　关闭即恢复匿名<br>已保存的图片由你保管，不会自动发送。</p></div></div>`,'share');drawPoster()}
  root.addEventListener('click', async e => {
    const b = e.target.closest('button');
    if (e.target.id === 'poster') e.target.classList.toggle('zoom');
    if (!b || disposed) return;
    if (b.id === 'exit' || b.id === 'remove') return close();
    if (b.id === 'start' || b.id === 'local') return generate(b.id === 'start');
    if (b.id === 'retry') return generate(useModel);
    if (b.id === 'cancel') return modal.close();
    if (!people.length) return;
    if (b.id === 'scope') {
      const sc = result.scope || {}, ex = sc.excluded || {};
      const exText = [ex.name ? ex.name + ' 个（机器人、助手、服务号等不是人的会话）' : '', ex.ignored ? ex.ignored + ' 个（你设置了忽略）' : ''].filter(Boolean).join('；') || '无';
      show('统计范围', `<p>数据来自这台电脑上的 WeLink 长期档案：每晚自动存新消息，第一次开启时往回补到服务器还留着的最早一天（约 100 天）${sc.archiveFrom ? '，所以从 ' + sc.archiveFrom + ' 前后算起' : ''}。</p>${row('日期', `${sc.from || result.first} 至 ${sc.to || result.last}（北京时间）`)}${row('私聊会话', `${num(sc.convs ?? result.eligible)} 个${sc.backfill ? `，回填完成 ${num(sc.backfill[0])} / ${num(sc.backfill[1])}` : ''}`)}${row('消息', `${num(sc.messages ?? total)} 条，双方都算，含图片和文件`)}${row('排除的会话', exText)}${row('密码与指令', '密码、口令等打码后交给模型；对 AI 下指令的消息不交给模型；都照常计数')}${sc.failing ? row('同步', `最新消息停在 ${sc.lastOk || '—'}，之后同步失败`) : ''}${result.skipped ? row('未纳入的记录', num(result.skipped) + ' 条（系统消息、撤回、自动回复等）') : ''}<p class="sm">${useModel ? '使用模型时，每人按对话段抽样，最多约 1.5 万字，连同姓名与统计仅交给个人 CodeAgent。' : '只在本机统计，未调用模型。'}部门和级别来自 WeLink 通讯录，开关打开时显示在卡片和分享长图上，不交给模型。</p>${row('伙伴部门与级别', `${showDept ? '显示' : '不显示'}　<button class="link" id="dept">${showDept ? '改为不显示' : '改为显示'}</button>`)}${showDept && !result.deptAsked ? '<p class="sm">重新生成后显示部门和级别。</p>' : ''}`);
    }
    if (b.id === 'clear') show('删除本次画像？','<p>清除本次统计与建议。原始聊天和已保存的图片不受影响。</p><button class="btn p" id="remove">确认删除</button>');
if(b.hasAttribute('data-i')){idx=Number(b.dataset.i);render()}
if(b.hasAttribute('data-detail'))detail(people[idx]);
    if (b.id === 'share') share();
if(b.id==='myself'||b.id==='peers'){selfView=b.id==='myself';render()}
if(b.id==='evidence')evidence();
    if (b.id === 'dept') { showDept = !showDept; try { store?.setItem(DEPT_KEY, showDept ? '1' : '0'); } catch { /* 记不住只影响本次 */ } modal.close(); render(); root.getElementById('scope')?.click(); }
if(b.hasAttribute('data-person')){active=Number(b.dataset.person);$('allow').innerHTML='';if(visible.has(active)){visible.delete(active);drawPoster()}else $('allow').innerHTML=`<p>仅这次在图片里显示「${people[active].name}」？</p><div class="flexr" style="margin-bottom:14px"><button class="btn p" id="yes">确认显示</button><button class="btn" id="no">取消</button></div>`}
if(['yes','no','resetMask'].includes(b.id)){if(b.id==='yes')visible.add(active);if(b.id==='resetMask')visible.clear();$('allow').innerHTML='';drawPoster()}
    if (b.id === 'download') {
      b.disabled = true;
      const notice = $('saved');
      notice.textContent = '正在选择保存位置…';
      try {
        const r = await call('save', { png: $('poster').toDataURL('image/png') });
        notice.textContent = r.canceled ? '已取消' : r.ok ? '已保存到本机' : r.error;
      } catch { notice.textContent = '保存失败，请重试。'; }
      finally { b.disabled = false; }
    }
  });
  main.addEventListener('close', close);
  ipcRenderer.on('company-assistant:changed', check);
  document.addEventListener('visibilitychange', check);
  main.showModal();
  intro();
  return { close };
}
module.exports = { openBadges, workSummary, peakOf, escapeAttr };
