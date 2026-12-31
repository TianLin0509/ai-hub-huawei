'use strict';
const { switcher } = require('./annual-badges-merits');
const axes = [
  ['EI','交流方式','外向','内向','习惯边聊边想，还是想清楚再开口？'],
  ['SN','接收信息','实感','直觉','更关注具体事实，还是背后的联系和可能性？'],
  ['TF','做出决定','思考','情感','做选择时，更常从逻辑标准还是人的感受出发？'],
  ['JP','推进工作','判断','感知','更喜欢先定计划，还是给调整留出余地？']
];
function view(st,info,busy,issue,{esc,num}) {
  const r=st.mbti, token=st.letter?.welink, reading=st.imports?.historyBusy==='mbti';
  const action=(a,label,cls='ab-link')=>`<button type="button" class="${cls}" data-ab="${a}">${label}</button>`;
  const controls=busy || reading
    ? `<p role="status"><i class="ab-spin"></i> ${st.imports?.historyStep==='model'?'AI 正在分析你的沟通方式':'正在按月整理你的发言'} · 可以切换页签</p>${action('mbti-cancel','停止分析','ab-btn ghost')}`
    : !token ? action('import-manual','导入 WeLink 聊天记录','ab-btn gold')
    : action('mbti-start',r?'重新分析':'分析我的职场 MBTI','ab-btn gold')+(r?action('mbti-remove','删除这份分析','ab-btn ghost'):'');
  const cards=axes.map(([axis,title,a,b,question],i)=>{
    const d=r?.dimensions[i], pick=d?.pick;
    const mark=(k,v)=>`<span class="${pick===k?'chosen':''}">${k} · ${v}</span>`;
    const when=list=>list.map(t=>t.replace(/^0/,'').replace(/-0?/,' 月 ')+' 日').join('、');
    return `<article><header><strong>${title}</strong><div>${mark(axis[0],a)}${mark(axis[1],b)}</div></header>
      ${d?.why ? '<p>'+esc(d.why)+'</p>' : !r || (!r.prose && pick==='?') ? '<p>'+question+'</p>' : ''}
      ${d?.refs.length?'<small>来自 '+esc(when(d.refs))+' 的发言</small>':''}
      ${d?.against?'<p class="ab-counter">也有例外　'+esc(d.against)+(d.counter.length?' <small>（'+esc(when(d.counter))+'）</small>':'')+'</p>':''}</article>`;
  }).join('');
  let sample='';
  if(token&&!busy&&!reading) {
    if (info?.busy) sample='<p role="status">正在本机统计… '+action('outline-stop','停止')+'</p>';
    else if(info?.cues) {
      const labels=['问号或提问词','我们、咱们或一起','我来、我负责或交给我','谢谢、辛苦或感谢'];
      const counts=info.cues.map((v,i)=>v?`<span>${labels[i]} <b>${num(v)} 句</b></span>`:'').join('');
      sample=`<div class="ab-mbti-sample"><p>本机按月抽取了 ${num(info.used)} 句</p><div>${counts}</div></div>`;
    } else sample=(info?.error?esc(info.error)+' ':'')+action('letter-outline','先看看我的常用表达');
  }
  const picks=r?.type.replace(/\?/g,'');
  const title=!r?'工作时的你，<br>更像哪一型？':picks.length===4?esc(picks):picks?'偏向 '+esc([...picks].join('、')):'你的沟通方式';
  const portrait=r?r.portrait:'从你在 WeLink 私聊中说过的话，看看你怎么想办法、做决定、推着事情往前走。';
  return `<section class="ab-person ab-self ab-mbti"><div class="ab-person-left">
    <p class="ab-kicker">${st.season.year}　/　职场 MBTI</p>
    <h2>${title}</h2>
    ${portrait?`<p class="ab-org">${esc(portrait)}</p>`:''}
    ${r?.tip?`<p class="ab-org">可以试试　${esc(r.tip)}</p>`:''}
    <div class="ab-cta">${controls}</div>
    ${issue?'<p class="ab-org" role="alert">'+esc(issue)+'</p>':''}
    ${r?`<p class="ab-org">${esc(r.agent)} · ${num(r.used)} 句，分布在 ${r.days} 天${r.partial?' · 仅限已有记录':''}</p>`:''}</div>
    <div class="ab-person-right">${switcher('mbti')}
    ${r?.prose?`<p class="ab-mbti-prose">${esc(r.prose)}</p>`:''}
    ${!r?.prose || picks || r.dimensions.some(d=>d.why || d.against)?`<div class="ab-axis-grid">${cards}</div>`:''}${sample}</div></section>`;
}
module.exports={view};
