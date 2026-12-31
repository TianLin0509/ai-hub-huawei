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
    ? `<p role="status"><i class="ab-spin"></i> ${st.imports?.historyStep==='model'?'AI 正在逐项找依据和反例':'正在按月整理你的发言'} · 可以切换页签</p>${action('mbti-cancel','停止分析','ab-btn ghost')}`
    : !token ? action('import-manual','导入 WeLink 聊天记录','ab-btn gold')
    : action('mbti-start',r?'重新分析':'分析我的职场 MBTI','ab-btn gold')+(r?action('mbti-remove','删除这份分析','ab-btn ghost'):'');
  const cards=axes.map(([axis,title,a,b,question],i)=>{
    const d=r?.dimensions[i], pick=d?.pick;
    const mark=(k,v)=>`<span class="${pick===k?'chosen':''}">${k} · ${v}</span>`;
    const when=list=>list.map(t=>t.replace(/^0/,'').replace(/-0?/,' 月 ')+' 日').join('、');
    return `<article><header><strong>${title}</strong><div>${mark(axis[0],a)}${mark(axis[1],b)}</div></header>
      <p>${pick==='?'?'<b>待定　</b>':''}${d?esc(d.why):question}</p>
      ${d?.refs.length?'<small>来自 '+esc(when(d.refs))+' 的发言</small>':''}
      ${d?.against?'<p class="ab-counter">也有例外　'+esc(d.against)+' <small>（'+esc(when(d.counter))+'）</small></p>':''}</article>`;
  }).join('');
  let sample='';
  if(token&&!busy&&!reading) {
    if (info?.busy) sample='<p role="status">正在本机统计… '+action('outline-stop','停止')+'</p>';
    else if(info?.cues) {
      const labels=['问号或提问词','我们、咱们或一起','我来、我负责或交给我','谢谢、辛苦或感谢'];
      const counts=info.cues.map((v,i)=>v?`<span>${labels[i]} <b>${num(v)} 句</b></span>`:'').join('');
      sample=`<div class="ab-mbti-sample"><p>本机按月抽取了 ${num(info.used)} 句 · 只数常用表达，不据此定型</p><div>${counts}</div></div>`;
    } else sample=(info?.error?esc(info.error)+' ':'')+action('letter-outline','先看看我的常用表达');
  }
  return `<section class="ab-person ab-self ab-mbti"><div class="ab-person-left">
    <p class="ab-kicker">${st.season.year}　/　职场 MBTI</p>
    <h2>${r?esc(r.type):'工作时的你，<br>更像哪一型？'}</h2>
    <p class="ab-org">${r?esc(r.portrait):'从你在 WeLink 私聊中说过的话，找出常见的做法，也看看哪次你做了相反的选择。'}</p>
    ${r?`<p class="ab-org">可以试试　${esc(r.tip)}</p>`:''}
    <div class="ab-cta">${controls}</div>
    ${issue?'<p class="ab-org" role="alert">'+esc(issue)+'</p>':''}
    <p class="ab-org">${r?esc(r.agent)+' · '+num(r.used)+' 句，分布在 '+r.days+' 天'+(r.partial?' · 仅限已有记录':''):'可选「古法撰写」，只在本机分析本人发言。'}</p></div>
    <div class="ab-person-right">${switcher('mbti')}<div class="ab-axis-grid">${cards}</div>${sample}
    <p class="ab-hint">只作工作沟通趣味参考。证据不足用「?」表示，不用于人员评价或正式测评。</p></div></section>`;
}
module.exports={view};
