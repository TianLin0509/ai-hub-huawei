'use strict';
// 帖子页「今日看点」头版第 2 期（2026-12-12）：跟帖。
//   取数：在已登录的站点页面里串行调站点自己的跟帖接口（复用页面登录态，间隔 0.5–1 秒），脱敏在页面里就做完——
//         只按白名单留正文、赞数、楼层、时间，人名、马甲、头像、账号字段一个都不带出页面，正文里的「@某某」「回复某某：」也去掉。
//   计算：神评、吵架现场的归派计数、发文与帖子按标题对上、情绪占比，全是程序算；模型只给每条跟帖归派、打情绪类别、改写头条标题、
//         从发文里挑一句原句（逐字核对，对不上就丢）。占比一律由程序按归派结果数，并写样本数。
// 跟帖另存 replies-YYYY-MM-DD.json（按帖子归档），不塞进当天快照，头版的期号索引仍只读快照。

const short = (s, n) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };
const num = v => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : 0);

// ---------- 页面里跑的脱敏（同一份源码在单测里直接测） ----------
// 引用检测（返工 5 定稿）：分两套口径。
// 一、跟帖类引用 isQuotable —— 跟帖、楼中楼、发文原句、模型输出（标题、派名）都用它，在落盘、进模型、上屏、复制前检，旧存档读出时再检：
//   1. 原文含 < & @ ＠ 就丢；
//   2. 字符只能来自白名单：基本区汉字、中文标点（，。！？；：、“”‘’（）《》—…·「」）、ASCII 数字、ASCII 空格和 ,.!?;:()-%、换行回车；
//      一个英文字母都不许有（大小写都不行，AI、GPU 也不放行）；
//   3. 整条里数字字符加起来不超过 5 个（不看连不连续）；
//   4. 删掉所有非汉字字符后不能出现「回复 / 回覆 / 回復」（「回，复」「回 复」「回·复」都拦）；
//   5. 不超过 200 字。存下来、显示的是通过检测的原文。
// 二、标题规则 titleSafe —— 帖子标题、发文标题是站点公开展示的，旧页签本来就原样显示，不套跟帖白名单；
//   只在命中 @、「回复」类、工号形状（字母加 5 位以上数字，或单段 6 位以上数字）时，不当头条、不进复制文字（页面照常显示）。
const QUOTE_CHARS = /^[\u4e00-\u9fff，。！？；：、“”‘’（）《》—…·「」0-9 ,.!?;:()\-%\n\r]+$/;
function isQuotable(raw) {
  const s = String(raw == null ? '' : raw);
  if (/[<&@＠]/.test(s)) return false;
  const t = s.trim();
  if (!t || t.length > 200 || !QUOTE_CHARS.test(t)) return false;
  if ((t.match(/[0-9]/g) || []).length > 5) return false;
  if (/回[复覆復]/.test(t.replace(/[^\u4e00-\u9fff]/g, ''))) return false;
  return true;
}
function titleSafe(raw) {
  let t = String(raw == null ? '' : raw);
  try { t = t.normalize('NFKC'); } catch (e) { /* 跳过 */ }
  if (/[@＠]/.test(t)) return false;
  if (/回[复覆復]/.test(t.replace(/[^\u4e00-\u9fff]/g, ''))) return false;
  if (/^\s*re\s*[:：]/i.test(t)) return false;
  if (/[A-Za-z][\s\-_:.·()（）]*\d{5,}/.test(t) || /\d{6,}/.test(t)) return false;
  return true;
}
// 稼先跟帖的正文是 HTML：只拆最外层一个不带属性的 <p>…</p>（站点固定的包法），里面再有任何标签或实体就丢。
function unwrapP(raw) { const m = /^\s*<p>([^<>]*)<\/p>\s*$/i.exec(String(raw == null ? '' : raw)); return m ? m[1] : String(raw == null ? '' : raw); }
// 一段正文 → 能引用的原文；不能引用返回 ''。
function safeText(raw) { const s = String(raw == null ? '' : raw); return isQuotable(s) ? s.trim().replace(/[\r\n]+/g, ' ') : ''; }
const cleanText = safeText;
// 发文正文转纯文本（只用于给模型挑原句和逐字核对；原句本身还要过 isQuotable）。
function htmlToText(s) {
  let t = String(s == null ? '' : s);
  t = t.replace(/<!--[\s\S]*?(?:-->|$)/g, ' ').replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ' ');
  t = t.replace(/<br\s*\/?>|<\/(?:p|div|li|tr|h\d)\s*>/gi, '\n').replace(/<\/?[A-Za-z][^>"']*(?:(?:"[^"]*"|'[^']*')[^>"']*)*>/g, '').replace(/<[!?\/][^>]*>/g, '');
  const named = { nbsp: ' ', lt: '<', gt: '>', quot: '"', apos: "'", amp: '&', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', mdash: '—', ndash: '–', hellip: '…', middot: '·', ensp: ' ', emsp: ' ', times: '×' };
  t = t.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, k) => {
    if (k[0] === '#') { const n = k[1] === 'x' || k[1] === 'X' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10); try { return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ' '; } catch (e) { return ' '; } }
    const v = named[k.toLowerCase()];
    return v !== undefined ? v : ' ';
  });
  return t.replace(/[ \t\f\v\u00a0\u3000]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
}
// 心声一条跟帖 → { f 楼层, l 赞, t 时间, x 原文, s 楼中楼, d 不能引用而略过的楼中楼条数, e 没有文字的（纯图）条数 }。
// 正文不能引用返回 { drop: 1 }，没有文字返回 { empty: 1 }（纯图不算「略过」）。
function slimXs(c) {
  const raw = String(c && c.content == null ? '' : c && c.content);
  if (!raw.trim()) return { empty: 1 };
  const x = safeText(raw);
  if (!x) return { drop: 1 };
  const sub = c && c.commentReplyList && Array.isArray(c.commentReplyList.list) ? c.commentReplyList.list.slice(0, 10) : [];
  let d = 0;
  const s = [];
  for (const r of sub) { const y = safeText(r && r.content); if (y) s.push({ l: Number(r && r.likeCount) || 0, t: Number(r && r.createTime) || 0, x: y }); else if (String(r && r.content || '').trim()) d += 1; }
  return { f: Number(c && c.floor) || 0, l: Number(c && c.likeCount) || 0, t: Number(c && c.createTime) || 0, x, s, d };
}
// 稼先一条跟帖（正文是 HTML，时间是「YYYY-MM-DD HH:mm:ss」）。隐藏的返回 null。
function slimJx(c) {
  if (!c || c.isHidden) return null;
  const raw = unwrapP(c.content);
  if (!raw.trim()) return { empty: 1 };
  const x = safeText(raw);
  if (!x) return { drop: 1 };
  const tm = v => { const n = Date.parse(String(v || '').replace(' ', 'T')); return Number.isFinite(n) ? n : 0; };
  const sub = (Array.isArray(c.replys) ? c.replys : []).filter(r => r && !r.isHidden).slice(0, 10);
  let d = 0;
  const s = [];
  for (const r of sub) { const y = safeText(unwrapP(r.content)); if (y) s.push({ l: Number(r.upvoteCount) || 0, t: tm(r.createTime), x: y }); else if (unwrapP(r.content).trim()) d += 1; }
  return { f: Number(c.floor) || 0, l: Number(c.upvoteCount) || 0, t: tm(c.createTime), x, s, d };
}

// ---------- 页面脚本 ----------
// jobs：[{ key, id }]；返回 { posts: { key: { total, list } }, requests, ms, bytes, errors }。
const COMMON = `const sleep=ms=>new Promise(r=>setTimeout(r,ms));const gap=()=>sleep(500+Math.floor(Math.random()*500));
const cookie=re=>{try{for(const kv of String(document.cookie||'').split(';')){const i=kv.indexOf('=');if(i<0)continue;const k=kv.slice(0,i).trim();if(re.test(k)){let v=kv.slice(i+1).trim();try{v=decodeURIComponent(v)}catch(e){}if(v)return v}}}catch(e){}return ''};
const get=async(url,init)=>{const ac=typeof AbortController==='function'?new AbortController():null;const tm=ac?setTimeout(()=>ac.abort(),15000):null;try{const res=await fetch(url,{...(init||{}),credentials:'include',...(ac?{signal:ac.signal}:{})});const raw=await res.text();if(res.ok===false)throw new Error('HTTP '+res.status);return {raw,json:JSON.parse(raw)}}finally{if(tm)clearTimeout(tm)}};
const QUOTE_CHARS=${QUOTE_CHARS.toString()};\n${isQuotable.toString()}\n${titleSafe.toString()}\n${unwrapP.toString()}\n${safeText.toString()}\n${htmlToText.toString()}\n${slimXs.toString()}\n${slimJx.toString()}`;
function xsScript(jobs) {
  return `(async()=>{${COMMON}
const t0=Date.now(),out={posts:{},requests:0,ms:0,bytes:0,errors:[]};window.__hubPart=out;const tok=cookie(/xsrf/i);
for(const j of ${JSON.stringify(jobs)}){
  try{out.requests++;const g=await get('/xsapi/user/v1/posts/'+encodeURIComponent(j.id)+'/comments/list',{method:'POST',headers:{'Content-Type':'application/json','X-XSRF-TOKEN':tok,'XS-XSRF-TOKEN':tok},body:JSON.stringify({uuid:j.id,pageParam:{curPage:1,pageSize:100},sortBy:3,commentId:null,isSpam:1,maskIds:[]})});
    out.bytes+=g.raw.length;const r=g.json;if(r&&r.status!=null&&String(r.status)!=='0')throw new Error('status'+(/^\\d{1,5}$/.test(String(r.status))?' '+r.status:''));const d=r&&r.data||{};
    const raw=Array.isArray(d.list)?d.list:[];const all=raw.map(slimXs);const list=all.filter(c=>c&&c.x);
    const skipped=all.filter(c=>c&&c.drop).length+list.reduce((n,c)=>n+(c.d||0),0);
    out.posts[j.key]={total:Number(d.page&&d.page.totalRows)||list.length,list,skipped};
  }catch(e){out.errors.push(String(e&&e.message||e).slice(0,80));if(/HTTP 40[13]/.test(String(e&&e.message))){out.stopped=true;break}}
  await gap();
}
out.ms=Date.now()-t0;return out})()`;
}
// jobs 里每帖带 pages：只有头条候选（回复最多的那一帖）翻到 6 页，其余 1 页（200 条），控制请求数。
function jxScript(jobs) {
  return `(async()=>{${COMMON}
const t0=Date.now(),out={posts:{},requests:0,ms:0,bytes:0,errors:[]};window.__hubPart=out;const tok=cookie(/csrf/i);
for(const j of ${JSON.stringify(jobs)}){
  if(out.stopped)break;
  const list=[];let total=0,skipped=0;
  for(let page=1;page<=(j.pages||1);page++){
    try{out.requests++;const g=await get('/jxService/v1/comment/root',{method:'POST',headers:{'Content-Type':'application/json','x-Csrf-Token':tok,language:'cn'},body:JSON.stringify({destId:j.id,rootId:j.id,commentType:0,type:'free_post',sort:'recScore',isAsc:false,pagination:{pageNo:page,pageSize:200}})});
      out.bytes+=g.raw.length;const r=g.json;if(r&&r.status!=null&&String(r.status)!=='success')throw new Error('status'+(/^\\d{1,5}$/.test(String(r.status))?' '+r.status:''));const d=r&&r.result||{};
      const got=Array.isArray(d.comments)?d.comments:[];total=Number(d.totalCount)||total;
      for(const c of got){const s=slimJx(c);if(s&&s.x){list.push(s);skipped+=s.d||0}else if(s&&s.drop)skipped++}
      await gap();
      if(got.length<200||page*200>=total)break;
    }catch(e){out.errors.push(String(e&&e.message||e).slice(0,80));if(/HTTP 40[13]/.test(String(e&&e.message)))out.stopped=true;break}
  }
  list.sort((a,b)=>b.l-a.l||a.t-b.t);
  out.posts[j.key]={total:total||list.length,list:list.slice(0,100),skipped};
}
out.ms=Date.now()-t0;return out})()`;
}
// 发文正文（讲话、制度类）：只要纯文字，限 4000 字；w3 自带评论区带实名，不取。
function w3Script(jobs) {
  return `(async()=>{${COMMON}
const t0=Date.now(),out={docs:{},requests:0,ms:0,bytes:0,errors:[]};window.__hubPart=out;
for(const j of ${JSON.stringify(jobs)}){
  try{out.requests++;const g=await get('/w3info/docDetail/auth/'+encodeURIComponent(j.id)+'?lang=cn');
    out.bytes+=g.raw.length;const r=g.json;const html=r&&r.data&&r.data.docAttribute&&r.data.docAttribute.content||'';
    const x=htmlToText(String(html)).replace(/[ \\t]+/g,' ').slice(0,4000);
    if(x)out.docs[j.key]=x;
  }catch(e){out.errors.push(String(e&&e.message||e).slice(0,80));if(/HTTP 40[13]/.test(String(e&&e.message))){out.stopped=true;break}}
  await gap();
}
out.ms=Date.now()-t0;return out})()`;
}

// 帖子在站点上的编号：心声链接里的 uuid（没有就用 id），稼先用 id；发文用链接里的 did。
function postIdOf(site, p) {
  const url = String(p && p.url || '');
  if (site === 'xinsheng') { const m = /[?&#]uuid=([\w-]+)/.exec(url) || /\/detail\/([\w-]{8,})/.exec(url); return m ? m[1] : String(p.id || ''); }
  if (site === 'jx') { const m = /[?&]postId=(\w+)/.exec(url) || /\/(?:detail|post)\/(\w{6,})/.exec(url); return String(p.id || (m ? m[1] : '')); }
  if (site === 'w3') { const m = /[?&]did=([\w-]+)/.exec(url); return m ? m[1] : String(p.id || ''); }
  return '';
}
const postKey = p => String(p && (p.url || p.id || p.title) || '').replace(/\s+/g, ' ').trim();

// 发文正文：按段落和句末标点切句，只留能引用的句子，用换行拼（不粘连，免得拼出新的工号或「回复」）。
function quotableSentences(text) {
  return String(text || '').split(/\n|(?<=[。！？；])/).map(x => x.trim()).filter(x => x && isQuotable(x)).join('\n');
}
// ---------- 程序算的栏目 ----------
// 头条帖交给模型归派的跟帖：按赞从高到低、同赞按时间，最多 100 条。归派结果按这个顺序对回，取数和出版面必须用同一个函数。
function leadListOf(file, key) {
  const post = file && file.posts && file.posts[key];
  // 从存档读出来的再检一次（旧版存的可能没过新规则）；帖子标题不能引用的整帖不用。
  if (!post || !titleSafe(post.title)) return [];
  return (post.list || []).filter(c => isQuotable(c.x)).map(c => ({ ...c, s: (c.s || []).filter(r => isQuotable(r.x)) })).sort((a, b) => num(b.l) - num(a.l) || num(a.t) - num(b.t) || num(a.f) - num(b.f)).slice(0, 100);
}
// 今日神评：两站所有跟帖（含楼中楼）里赞最高的，同赞取更早；返回冠军和亚军。
function topComments(file, titleOf, n = 2, skip = () => false) {
  const all = [];
  for (const [key, post] of Object.entries(file && file.posts || {})) {
    if (skip(key, post) || !titleSafe(titleOf(key) || post.title)) continue;
    for (const c of leadListOf(file, key)) {
      all.push({ text: c.x, likes: num(c.l), at: num(c.t), floor: c.f || 0, key, site: post.site, title: titleOf(key) || post.title || '', url: post.url || '' });
      for (const r of c.s || []) all.push({ text: r.x, likes: num(r.l), at: num(r.t), floor: c.f || 0, sub: true, key, site: post.site, title: titleOf(key) || post.title || '', url: post.url || '' });
    }
  }
  return all.filter(c => c.text && c.likes > 0).sort((a, b) => b.likes - a.likes || a.at - b.at).slice(0, n);
}
// 吵架现场：模型只给每条跟帖一个派别编号（0 = 围观），这里按楼层数和按赞加权（赞 + 1，零赞也算一票）两种口径算占比。
function tallyFactions(list, pick, names) {
  const groups = [...names.map((name, i) => ({ id: i + 1, name })), { id: 0, name: '围观' }].map(g => ({ ...g, n: 0, w: 0, quotes: [] }));
  let total = 0, wt = 0;
  list.forEach((c, i) => {
    const id = Number.isInteger(pick[i]) && pick[i] >= 0 && pick[i] <= names.length ? pick[i] : null;
    if (id === null) return;
    const g = groups.find(x => x.id === id);
    g.n += 1; g.w += num(c.l) + 1; total += 1; wt += num(c.l) + 1;
    g.quotes.push({ text: c.x, likes: num(c.l), floor: c.f || 0 });
  });
  if (!total) return null;
  for (const g of groups) {
    g.share = Math.round(g.n / total * 100);
    g.wshare = Math.round(g.w / wt * 100);
    g.quotes = g.quotes.sort((a, b) => b.likes - a.likes || a.floor - b.floor).slice(0, 3);
  }
  return { total, groups: groups.filter(g => g.n) };
}
// 发文与论坛帖子按标题对上：去掉「关于、的通知、讲话」这类套话和标点后，最长公共片段 ≥ 6 字，或占较短标题 60% 以上（至少 4 字）。
const normTitle = s => String(s || '').replace(/【[^】]*】|\[[^\]]*\]|（[^）]*号）/g, '').replace(/关于|的通知|通知|的讲话|讲话|的决定|决定|印发|转发|——.*$/g, '').replace(/[\s\p{P}\p{S}]/gu, '');
function lcs(a, b) {
  let best = 0;
  const prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    let diag = 0;
    for (let j = 1; j <= b.length; j++) { const keep = prev[j]; prev[j] = a[i - 1] === b[j - 1] ? diag + 1 : 0; if (prev[j] > best) best = prev[j]; diag = keep; }
  }
  return best;
}
function matchDoc(docTitle, posts) {
  const d = normTitle(docTitle);
  if (d.length < 4) return null;
  let best = null;
  for (const p of posts) {
    const t = normTitle(p.title);
    if (t.length < 4) continue;
    const n = lcs(d, t), ok = n >= 6 || n >= Math.max(4, Math.ceil(Math.min(d.length, t.length) * 0.6));
    if (ok && (!best || n > best.n)) best = { n, post: p };
  }
  return best ? best.post : null;
}
// 情绪天气：模型给每条跟帖 1 吐槽 2 求助 3 晒 4 正经，程序数占比，按最大类套固定模板。
const MOODS = [null, '吐槽', '求助', '晒', '正经'];
const SKY = { 1: '多云转吐槽', 2: '有雾，求助多', 3: '晴，晒得多', 4: '阴，正经为主' };
function moodOf(labels) {
  const n = [0, 0, 0, 0, 0];
  for (const x of labels || []) if (Number.isInteger(x) && x >= 1 && x <= 4) n[x] += 1;
  const total = n[1] + n[2] + n[3] + n[4];
  if (total < 10) return null; // 样本太少不出
  const rows = [1, 2, 3, 4].map(k => ({ k, name: MOODS[k], n: n[k], share: Math.round(n[k] / total * 100) })).sort((a, b) => b.n - a.n || a.k - b.k);
  const second = rows[1] && rows[1].share >= 20 ? `，局部${rows[1].name}` : '';
  return { total, top: rows[0].k, sky: SKY[rows[0].k] + second, rows };
}

// ---------- 模型输入与解析（并进每天那一次摘要调用） ----------
// 交给模型的：头条帖跟帖（最多 100 条，每条 120 字）、心声赞最高的跟帖（最多 200 条，每条 80 字）、当天讲话 / 制度发文（最多 3 篇，每篇 2600 字）。
function frontInput({ lead, leadList = [], moodList = [], docs = [] }) {
  return {
    lead: lead ? { title: lead.title, facts: lead.facts || [] } : null,
    leadList: leadList.slice(0, 100).map(c => short(c.x, 120)),
    moodList: moodList.slice(0, 200).map(c => short(c.x, 80)),
    docs: docs.slice(0, 3).map((d, i) => ({ id: 'D' + (i + 1), key: d.key, title: d.title, text: String(d.text || '').slice(0, 2600) })),
  };
}
function frontPrompt(f) {
  if (!f || (!f.lead && !f.moodList.length && !f.docs.length)) return '';
  const out = ['', '---', '另外请给「今日看点」头版做下面几件事，结果放进同一段 JSON 的 "front" 键里。只归纳观点、不评判对错，不出现任何人名或身份：'];
  const want = [];
  if (f.lead) {
    out.push(`A. 头条帖「${f.lead.title}」（事实：${f.lead.facts.join('，')}）。按「结论 + 数字」改写一个 30 字以内的标题，数字只能用上面事实里出现的。`);
    want.push('"title":"改写的标题"');
  }
  if (f.leadList.length) {
    out.push(`B. 下面是头条帖的 ${f.leadList.length} 条跟帖（L1、L2……）。归成最多 3 派观点，派名 4 字以内；和争论无关的归「围观」记 0。按顺序给每条一个派别编号（1、2、3 或 0）。`);
    f.leadList.forEach((x, i) => out.push(`L${i + 1}. ${x}`));
    want.push('"factions":["派名1","派名2"],"pick":[1,0,2,…]');
  }
  if (f.moodList.length) {
    out.push(`C. 下面是心声今天的 ${f.moodList.length} 条跟帖（M1、M2……）。按顺序给每条打一个类别：1 吐槽、2 求助、3 晒、4 正经。`);
    f.moodList.forEach((x, i) => out.push(`M${i + 1}. ${x}`));
    want.push('"mood":[1,4,2,…]');
  }
  if (f.docs.length) {
    out.push('D. 下面是今天的发文正文。每篇挑一句最能代表它的原句，必须逐字照抄原文，不改一个字，50 字以内。');
    for (const d of f.docs) out.push(`[${d.id}] ${d.title}`, d.text);
    want.push('"quotes":[{"doc":"D1","text":"原句"}]');
  }
  out.push(`front 的格式：{${want.join(',')}}`);
  return out.join('\n');
}
const squash = s => String(s || '').replace(/\s+/g, '');
function parseFront(data, f) {
  const fr = data && typeof data === 'object' ? data.front : null;
  if (!fr || typeof fr !== 'object' || !f) return null;
  const res = {};
  // 标题：不能等于原标题；里面的数字必须都在原标题或事实里出现过（模型不许编数字）。
  const title = typeof fr.title === 'string' && isQuotable(fr.title) ? short(fr.title, 40) : '';
  if (f.lead && title && title !== f.lead.title) {
    const nums = x => { let t = String(x); try { t = t.normalize('NFKC'); } catch (e) { /* 跳过 */ } return t.replace(/(\d),(?=\d{3}(?!\d))/g, '$1').match(/\d+(?:\.\d+)?/g) || []; };
    const known = new Set(nums([f.lead.title, ...(f.lead.facts || [])].join(' ')));
    if (nums(title).every(d => known.has(d)) && !/[%％﹪]/.test(title.normalize ? title.normalize('NFKC') : title) && !/[%％﹪]/.test(title)) res.title = title;
  }
  // 派别编号、情绪类别只认真正的整数（null、""、true 之类不算）；派名有一个空的就整组作废，免得编号错位。
  const int = v => (typeof v === 'number' && Number.isInteger(v) ? v : null);
  if (f.leadList.length && Array.isArray(fr.factions) && Array.isArray(fr.pick) && fr.factions.length >= 1 && fr.factions.length <= 3) {
    // 先检原文再截断（同标题）：原文不能引用就整组作废，不靠截断把违规部分切掉。
    const names = fr.factions.map(x => (typeof x === 'string' && isQuotable(x) ? x.trim().slice(0, 4) : ''));
    if (names.every(x => x && isQuotable(x)) && new Set(names).size === names.length && !names.includes('围观')) {
      const pick = f.leadList.map((_, i) => { const v = int(fr.pick[i]); return v !== null && v >= 0 && v <= names.length ? v : null; });
      if (pick.filter(v => v !== null).length >= Math.min(10, f.leadList.length)) res.factions = { names, pick };
    }
  }
  if (f.moodList.length && Array.isArray(fr.mood)) {
    const mood = f.moodList.map((_, i) => { const v = int(fr.mood[i]); return v !== null && v >= 1 && v <= 4 ? v : 0; });
    if (mood.filter(Boolean).length >= 10) res.mood = mood; // 有效类别不到 10 条不算（moodOf 也不会出）
  }
  if (f.docs.length && Array.isArray(fr.quotes)) {
    res.quotes = {};
    for (const q of fr.quotes) {
      const d = f.docs.find(x => x.id === String(q && q.doc || '').trim().toUpperCase());
      const text = String(q && q.text || '').trim().replace(/^[「“"]|[」”"]$/g, '');
      // 逐字核对：去掉空白后必须是原文的一段，否则丢掉（模型不许改写发文）。
      if (d && text && isQuotable(text) && squash(text).length >= 8 && text.length <= 80 && squash(d.text).includes(squash(text))) res.quotes[d.key] = text;
    }
    if (!Object.keys(res.quotes).length) delete res.quotes;
  }
  return Object.keys(res).length ? res : null;
}

module.exports = { SKY, quotableSentences, leadListOf, htmlToText, isQuotable, titleSafe, unwrapP, safeText, cleanText, slimXs, slimJx, xsScript, jxScript, w3Script, postIdOf, postKey, topComments, tallyFactions, matchDoc, normTitle, moodOf, MOODS, frontInput, frontPrompt, parseFront };
