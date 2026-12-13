'use strict';
const { weekKey, shiftWeek, parseBrief, composeWeekly, createNotebook } = require('./teammates-weekly');
const { createRounds } = require('./teammates-rounds');
const { dateKey, pad, addDay, periodDays, numberLabel, readUsage, totals, dailyTotals, isBlocker } = require('./teammates-metrics');

const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const shapes = {
  team:'M16 20v-1a6 6 0 0 0-12 0v1M10 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M17 4a4 4 0 0 1 0 7.5M18 14a6 6 0 0 1 3 5v1',
  home:'M3 4h7v7H3zM14 4h7v4h-7zM3 15h7v5H3zM14 12h7v8h-7z',
  chat:'M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-8l-6 3v-3a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2M8 9h8M8 13h5',
  usage:'M3 3v17h18M8 16v-5M13 16V5M18 16V8',
  weekly:'M5 3h10l4 4v14H5zM14 3v5h5M9 12h6M9 16h4',
  share:'M12 3l8 3v6c0 4-4 7-8 9-4-2-8-5-8-9V6zM8.5 12l2.5 2.5 4.5-5',
  plus:'M12 5v14M5 12h14', back:'M14 6l-6 6 6 6', next:'M10 6l6 6-6 6', close:'M6 6l12 12M6 18L18 6',
  refresh:'M20 10a8 8 0 1 0-2 7M20 4v6h-6', ask:'M3 4l18 8-18 8 3-8zM6 12h15', note:'M5 18l1-4L17 3l4 4-11 11-5 1zM14 6l4 4M4 21h16',
  search:'M17 10a7 7 0 1 0-14 0 7 7 0 1 0 14 0M15 15l6 6', copy:'M9 9h12v12H9zM5 15H3V3h12v2',
  calendar:'M4 6h16v15H4zM8 3v6M16 3v6M4 11h16',
  meet:'M3 4h18v12H3zM12 16v5M7 21h10M7 12l3-3 3 2 4-4'
};
const icon = k => `<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${shapes[k]}"/></svg>`;
const btn = (act,label,cls='',extra='') => `<button type="button" class="to-btn ${cls}" data-do="${act}" ${extra}>${label}</button>`;
const attr = (key,value) => `data-${key}="${esc(value)}"`;
const sq = (act,key,label,disabled=false) => btn(act,icon(key),'square',`title="${label}" aria-label="${label}" ${disabled?'disabled':''}`);
const asTime = at => {
  if (!at) return '';
  const d = new Date(at);
  return (dateKey(d) === dateKey(new Date()) ? '今天' : `${d.getMonth()+1} 月 ${d.getDate()} 日`) + ` ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const md = key => `${Number(key.slice(5,7))} 月 ${Number(key.slice(8))} 日`;
const datesLabel = week => `${md(week)} — ${md(addDay(week,6))}`;
const clean = str => String(str || '').replace(/[*#\x60]/g,'').replace(/\s+/g,' ').trim();
const allowed = m => !m.self && m.supported !== false && !m.rejectedMe;
const avatar = r => `<span class="to-avatar" aria-hidden="true">${esc(Array.from(r.name)[0])}</span>`;
const person = r => `<span class="to-person">${avatar(r)}<span>${esc(r.name)}${r.self?'<small>我</small>':''}</span></span>`;
const groups = [['home','本周进展'],['usage','Token 用量'],['weekly','小组周报'],['share','共享设置']];
const sourceText = r => r.source === 'agent' ? '分身草稿 · 本人未确认' : r.source === 'edited' ? '代整理 · 本人未确认' : r.source === 'self' ? '本人填写' : '暂无小结';
function promptFor(week,focus) {
  return `请根据你能查到的本人工作记录，整理 ${week} 至 ${addDay(week,6)} 的团队小结。只写可分享的工作结论，缺少依据的项目留空。内容简短，每项单独一行。\n本周进展：完成了什么，有哪些可验证的结果\n下周计划：下一步做什么\n需要协助：希望队友帮忙决定或解决什么（如有）${focus ? '\n重点关注：' + focus.trim() : ''}`;
}
function withDeadline(promise, ms, hint) {
  let id;
  return Promise.race([promise,new Promise((_,reject) => { id=setTimeout(()=>reject(new Error(hint)),ms); })]).finally(()=>clearTimeout(id));
}
function createOverview({host,storage,call,syncTokens,goChat,copy,now=()=>new Date(),demo=false}) {
  let data,owner,book,rounds,usage,usageError='',epoch=0,busy='',notice='',issue='',timer;
  let usageVersion=0, trackingScan=false, scanStarted=0, scanClock=null;
  let drafting='';
  let tab='home', week=weekKey(now()), period='week', filter='all', query='', offset=0, id='', open=false;
  let pop=null, edit=null, previous=null, activePull=false, pendingPull=false, focusBefore=null;
  const doc = host.ownerDocument;
  const offlineNotice='纯离线模式下可编辑和复制本机周报，团队收发已暂停。';
  const actualWeek=()=>weekKey(now());
  const whenWeek=()=>tab==='weekly'?week:actualWeek();
  const people=()=>[{...data.me,self:true,name:data.me.nick||'我',online:true},...(data.mates || []).map(m=>({...m,name:m.name||m.nick||'队友'}))];
  const qs=s=>host.querySelector(s);
  const put=(key,value)=>{try{storage.setItem('teammates.overview.'+owner+'.'+key,value);}catch(e){issue='本机未能保存设置，'+e.message;}};
  function message(text,err=false) {
    if(err) {issue=text; notice='';} else {notice=text;issue='';}
    announce();
  }
  function announce() {
    const el=qs('.to-status');
    if(!el) return;
    const progress=busy||(!notice&&!issue&&!usageError&&drafting);
    el.hidden=!(progress||notice||issue||usageError);
    el.classList.toggle('bad',!!(issue||usageError));
    el.innerHTML=(progress?'<i class="to-spin"></i>':'')+esc(progress||issue||usageError||notice)+(!progress&&!data.localOnly&&(issue||usageError)?btn('reload','重新读取','link'):'')+(!progress?sq('dismiss','close','关闭提示'):'');
  }
  function readRow(m,key,dates) {
    let stored=null,lastPlan='',round=null;
    try {
      stored=book.read(key,m.id);
      const lastWeek=shiftWeek(key,-1);
      const last=book.read(lastWeek,m.id);
      lastPlan=last?.plan||'';
      if(!last) {
        const past=rounds.read(lastWeek,m.id);
        if(past?.state==='replied'&&past.answer){
          const plan=parseBrief(past.answer).plan;
          if(plan)lastPlan=plan+'（分身草稿，本人未确认）';
        }
      } else if(lastPlan&&last.source!=='self')lastPlan+='（本人未确认）';
      round=rounds.read(key,m.id);
    } catch(e){ issue='本机记录读取失败，'+e.message; }
    const draft=round?.state==='replied' && round.answer ? {...parseBrief(round.answer),source:'agent',updatedAt:round.at,replyId:round.mid} : null;
    const selected=stored||draft||{source:'empty',progress:'',plan:'',blocker:''};
    const record=m.self?usage?.self:usage?.mates?.[m.id];
    const use=readUsage(record,dates);
    const waiting=round?.state==='waiting';
    const fresh=!!(stored && draft && stored.replyId!==round.mid);
    const failed=round && ['failed','unknown'].includes(round.state);
    const help=isBlocker(selected.blocker);
    const done=!!(selected.progress?.trim()||selected.plan?.trim()||help);
    const state=failed?(round.state==='unknown'?'待核对':'提问失败'):waiting?(round.detail || '等回复'):fresh?'有新回复':help?'需协助':done?'已更新':m.self?'待填写':m.online?'待更新':'离线';
    return {...m,...selected,stored,lastPlan,round,draft,fresh,usage:use,waiting,failed,help,done,state};
  }
  function allRows(){
    const dates=periodDays(tab==='usage'?period:'week',now());
    return people().map(m=>readRow(m,whenWeek(),dates));
  }
  function visibleRows(rows){
    return rows.filter(r=>r.name.toLowerCase().includes(query.toLowerCase()) && (
      tab!=='home'||filter==='all'||(filter==='help'? r.help : filter==='missing'? !r.done:r.done)));
  }

  const one=(r,act,label,cls='')=>btn(act,label,cls,attr('id',r.id));
  const labelFor=(r)=>r.waiting||r.failed ? (r.round?.error||r.round?.detail||r.state) : r.self?'填写本周进展和下周计划':allowed(r)?'还没有收到本周小结':'请先检查队友连接';
  function nav(rows){
    const menu=(k,l)=>btn('tab',icon(k)+l,'navbtn'+(tab===k?' on':''),`role="tab" aria-selected="${tab===k}" data-tab="${k}"`);
    if(data.localOnly)return `<aside class="to-nav">
      <div class="to-brand"><span>${icon('team')}</span><div><b>团队</b><small>纯离线 · 仅存本机</small></div></div>
      <div class="to-tabs" role="tablist" aria-label="本机周报">${menu('weekly','小组周报')}</div>
      <div class="to-navline"></div>${btn('chat',icon('back')+'返回团队','navbtn')}</aside>`;
    return `<aside class="to-nav">
      <div class="to-brand"><span>${icon('team')}</span><div><b>团队</b><small>${rows.length} 人 · ${rows.filter(r=>r.online).length} 人在线</small></div></div>
      <div class="to-tabs" role="tablist" aria-label="团队总览" aria-orientation="vertical">${groups.map(g=>menu(...g)).join('')}</div>
      <div class="to-navline"></div>
      ${btn('chat',icon('chat')+'队友对话'+(data.unread?`<em>${Number(data.unread)}</em>`:''),'navbtn')}
      ${btn('me',icon('team')+'我的分身','navbtn')}
      <div class="to-navbottom">${rows.length>1||tab!=='home'?btn('invite',icon('plus')+'邀请队友','navbtn'):''}</div></aside>`;
  }
  function header(title,sub,buttons){
    return `<header class="to-head"><div><h1>${title}</h1><span>${sub}</span></div><div class="to-actions">${buttons}</div></header>`;
  }
  function summary(rows) {
    const t=totals(rows),done=rows.filter(r=>r.done).length,help=rows.filter(r=>r.help).length;
    const metric=(key,title,n,hint)=>btn('metric',`<span>${title}</span><strong>${n}</strong><small>${hint}</small>`,'metric',attr('key',key));
    return `<div class="to-metrics">
      ${metric('done','已更新',`${done}<small> / ${rows.length} 人</small>`,done===rows.length?'全部收到':`还有 ${rows.length-done} 人待更新`)}
      ${metric('help','需要协助',`${help}<small> 人</small>`,help?'查看待协调事项':'暂无待协调事项')}
      ${metric('usage','本周 Token',numberLabel(t.total),`已统计 ${t.count} / ${rows.length} 人${t.partial&&t.count?' · 部分数据':''}`)}
    </div>`;
  }
  function search(){
    return `<label class="to-search">${icon('search')}<input data-field="search" placeholder="查找成员" value="${esc(query)}" aria-label="查找成员"></label>`;
  }
  function segments(key,options,active){
    return `<div class="to-segments">${options.map(([v,l])=>btn(key,l,active===v?'picked':'',attr('key',v)+` aria-pressed="${active===v}"`)).join('')}</div>`;
  }
  function pageSize() {
    const height=host.clientHeight||760;
    const room=height-(height<730?(tab==='home'?267:tab==='usage'?324:202):(tab==='home'?332:tab==='usage'?376:228));
    return Math.min(12,Math.max(3,Math.floor(room/(height<730?45:53))));
  }
  function paged(rows,render,head='') {
    const size=pageSize();
    if(!rows.length) return `<div class="to-empty">当前没有符合条件的成员${btn('clear','查看全部','link')}</div>`;
    if(offset>=rows.length)offset=0;
    return `<div class="to-list">${head}${rows.slice(offset,offset+size).map(render).join('')}</div>`+
      (rows.length>size?`<div class="to-pagination">${offset+1}–${Math.min(rows.length,offset+size)} / ${rows.length} 人${sq('prev','back','上一页',offset===0)}${sq('next','next','下一页',offset+size>=rows.length)}</div>`:'');
  }
  function row(r){
    return one(r,'pick',`${person(r)}<span class="to-snippet"><span>${esc(clean(r.progress)||labelFor(r))}</span>${r.help?`<small>${esc(clean(r.blocker))}</small>`:''}</span>
      <span class="to-state ${r.help||r.fresh?'accent':''}">${esc(r.state)}</span><span class="to-num" title="${esc(r.usage.label)}">${numberLabel(r.usage.total)}</span>`,'to-row'+(r.id===id?' selected':''));
  }
  function section(label,text,cls='') {
    return `<div class="to-block ${cls}"><h3>${label}</h3><p>${esc(text)}</p></div>`;
  }
  function inspector(r) {
    if(!r)return '';
    return `<section class="to-inspect">
      <div class="to-who">${person(r)}<small>${r.online?'在线':'离线'}</small></div>
      <div class="to-caption">${sourceText(r)}${r.updatedAt?' · '+asTime(r.updatedAt):''}</div>
      <div class="to-notes">
      ${r.waiting||r.failed?section('最近一次提问',labelFor(r),'focus'):''}
      ${r.fresh?section('新回复','已保留手改稿，可在周报中对照。','focus'):''}
      ${r.help?section('需要协助',r.blocker,'focus'):''}
      ${section('本周进展',r.progress||'尚未填写')}
      ${section('下周计划',r.plan||'尚未填写')}
      ${r.lastPlan?section('上周计划',r.lastPlan):''}
      </div>
      <div class="to-actions">
        ${!r.self && allowed(r)?one(r,'follow',icon('chat')+(r.round?.conv?'接着问':'发起对话'),'soft'):''}
        ${one(r,'edit',icon('note')+(r.self?'写我的周报':'整理周报'))}
      </div></section>`;
  }
  function home(rows,list,selected) {
    const askable=rows.some(allowed);
    return `<main class="to-main">
      ${header('本周进展',datesLabel(actualWeek()),sq('reload','refresh','刷新进展')+btn('report','生成周报')+(askable?btn('ask',icon('ask')+'问一圈','primary'):btn('invite',icon('plus')+'邀请队友','primary')))}
      ${summary(rows)}
      <div class="to-tools">${segments('filter',[['all','全部'],['help','需协助'],['missing','待更新'],['done','已更新']],filter)}${search()}</div>
      ${paged(list,row,'<div class="to-cols"><span>成员</span><span>进展与待协调事项</span><span>状态</span><span>本周 Token</span></div>')}
      ${rows.length===1?`<div class="to-empty"><b>${rows[0].done?'本周小结已保存':'从自己的周报开始'}</b><span>邀请队友后，可以向分身问进展。用量共享由双方开启。</span><div class="to-actions">${btn('mine',icon('note')+(rows[0].done?'修改我的周报':'写我的周报'),'soft')+btn('join','使用邀请加入','link')}</div></div>`:''}
    </main>${inspector(selected)}`;
  }

  function chart(points) {
    const max=Math.max(1,...points.map(p=>p.value||0));
    const days=points.length;
    return `<div class="to-chart" aria-label="每日 Token 合计">${points.map(({day,count,value},i)=>{
      const hint=`${md(day)} · ${numberLabel(value)} Token · ${count} 人`;
      const show=days<11||i===0||i===days-1||((i+1)%5===0 && i<days-3);
      return `<span title="${esc(hint)}" aria-label="${esc(hint)}"><small>${days<=8?numberLabel(value):''}</small><span><i class="${value==null?'missing':''}" style="height:${value==null||value===0?2:Math.max(3,Math.round(100*value/max))}%"></i></span><small>${show?day.slice(5).replace('-','/'):' '}</small></span>`;
    }).join('')}</div>`;
  }
  function usagePanel(rows,list){
    const t=totals(rows),dates=periodDays(period,now()),points=dailyTotals(rows,dates);
    const sorted=list.slice().sort((a,b)=>(b.usage.total??-1)-(a.usage.total??-1));
    const max=Math.max(1,...rows.map(r=>r.usage.total||0));
    const render=r=>one(r,'usage-detail',`${person(r)}<span class="to-bar"><i style="width:${100*(r.usage.total||0)/max}%"></i></span>
      <span class="to-num">${numberLabel(r.usage.total)}</span><span>${esc(r.usage.label)}</span><span>${esc(asTime(r.usage.syncedAt)||'—')}</span>${icon('next')}`,'to-row usage-row');
    return `<main class="to-main wide">
      ${header('Token 用量',md(dates[0])+' 至今',segments('period',[['day','今天'],['week','本周'],['month','本月']],period)+btn('sync',icon('refresh')+(usage?.self?.running?'统计中':'更新本机'),'',usage?.self?.running?'disabled':''))}
      <div class="to-usage-top"><div><span>已统计 ${t.count} / ${rows.length} 人</span><strong>${numberLabel(t.total)}</strong><small>${t.partial?'仅合计已知数据，缺失日期不计入':'已覆盖所选日期'}</small>
      ${btn('sharing',usage?.enabled?'管理共享':'开启用量互享','link')}</div>${chart(points)}</div>
      <div class="to-tools"><h2>成员用量</h2>${search()}</div>
      ${paged(sorted,render,'<div class="to-cols usage-row"><span>成员</span><span>用量对比</span><span>Token</span><span>统计范围</span><span>数据时间</span><span></span></div>')}
    </main>`;
  }
  function privacy(rows){
    const on=usage?.enabled,count=rows.filter(r=>!r.self&&r.usage.total!=null).length;
    return `<main class="to-main wide">
      ${header('共享设置','仅在已配对的队友之间生效',sq('reload','refresh','重新读取'))}
      <div class="to-settings">
       <div><div><h2>互相分享每日 Token 合计</h2><p>${on?`已开启，当前看到 ${count} 位队友本周的用量。`:'默认关闭。目前只有你能看到自己的用量。'}</p></div>
        ${btn('toggle',on?'关闭互享':'开启互享',on?'':'primary',!usage||busy?'disabled':'')}</div>
       ${usage?.self?.state==='empty'?'首次开启互享时会在本机统计用量，可能需要几分钟。':''}
       ${section('分享的内容','近 62 天每天的 Token 合计和统计时间。双方都开启后，连接时才会交换。不附带会话标题、正文、文件、模型或账号。')}
       ${section('分享对象',rows.length>1?'已配对且开启互享的队友。当前队友有 '+rows.slice(1).map(r=>r.name).join('、')+'。':'目前还没有队友。邀请并配对后，对方也要开启互享。')}
       ${section('关闭后会怎样','本机清空收到的队友用量，停止后续共享。已收到你用量的队友下次连接后清空缓存。')}
       ${section('进展与周报','点「问一圈」并确认收件人后才会提问。回复保留在队友对话里。周报和整理稿保存在这台电脑上，由你决定是否复制。')}
       ${btn('me','查看分身和接待权限 '+icon('next'),'link')}
      </div></main>`;
  }
  function weekly(rows,list){
    const render=r=>one(r,'edit',`${person(r)}<span class="to-snippet"><span>${esc(clean(r.progress)||'—')}</span><small>${esc(sourceText(r))}${r.fresh?' · 有新回复':''}</small></span><span class="to-clip">${esc(clean(r.plan)||'—')}</span><span class="to-clip">${esc(clean(r.lastPlan)||'—')}</span>${icon('note')}`,'to-row weekly-row');
    return `<main class="to-main wide">
      ${header('小组周报',`${sq('earlier','back','上一周')}${datesLabel(week)}${sq('later','next','下一周',week>=actualWeek())}`,btn('meeting',icon('meet')+'组会模式')+btn('report',icon('weekly')+'生成周报','primary'))}
      <div class="to-tools"><div class="to-actions">${btn('mine',icon('note')+'我的周报','soft')}<span>已有 ${rows.filter(r=>r.done).length} / ${rows.length} 份小结 · 仅存本机</span></div>${search()}</div>
      ${paged(list,render,'<div class="to-cols weekly-row"><span>成员</span><span>本周进展</span><span>下周计划</span><span>上周计划</span><span></span></div>')}
      <p class="to-footnote">点成员行可对照原稿。分身回复会标明来源，手动整理的内容优先保留。</p></main>`;
  }
  function field(name,title,value,rows=4) {
    return `<label class="to-field">${title}<textarea rows="${rows}" data-field="${name}" placeholder="尚未填写">${esc(value)}</textarea></label>`;
  }
  function dialog(rows) {
    if(!pop)return '';
    const r=rows.find(m=>m.id===pop.id);
    let body='',actions='',title='',cls='';
    if(pop.id&&!r){title='队友列表有变化';body='这位成员已不在当前列表中，请重新选择。';}
    else if(pop.kind==='ask'){
      title='问一圈';
      body=`<p>分别询问所选队友的分身，回复会回到各自的对话。离线的队友上线后收到。</p>
      <div class="to-choices">${rows.filter(allowed).map(m=>`<label><input type="checkbox" data-choice="${esc(m.id)}" ${pop.chosen.has(m.id)?'checked':''} ${m.waiting||data.localOnly?'disabled':''}>${esc(m.name)}<small>${m.waiting?'等待回复':m.online?'在线':'离线'}</small></label>`).join('')}</div>
      ${field('question','提问内容',pop.text,6)}
      <small>${data.localOnly?'已保留提问草稿。关闭纯离线模式后，核对收件人再发送。':demo?'离线演示，仅模拟回复。':'发送后会在对方电脑上启动分身会话，记录双方可见。'}</small>`;
      actions=btn('close','取消')+btn('send',`${demo?'模拟发送':'发给'} ${pop.chosen.size} 人`,'primary',data.localOnly||!pop.chosen.size||busy?'disabled':'');
    } else if(pop.kind==='edit'){
      title=r.self?'我的周报':r.name+' · 整理周报'; cls='large';
      const diff=edit.preview;
      body=`<div class="to-subline">${datesLabel(pop.week)} · ${r.self?'仅存本机':sourceText(r)}</div>
       ${r.lastPlan?section('上周计划',r.lastPlan,'focus'):''}
       <div class="to-fields">${field('progress','本周进展',edit.progress,6)}${field('plan','下周计划',edit.plan,6)}</div>
       ${r.help||edit.blocker?field('blocker','需要协助（可选）',edit.blocker,2):''}
       ${diff?`<div class="to-diff"><h3>分身草稿 · 采用后仍需保存</h3>
         <div class="to-fields">${section('本周进展',diff.progress||'—')}${section('下周计划',diff.plan||'—')}</div>
         ${isBlocker(diff.blocker)?section('需要协助',diff.blocker):''}
         ${btn('adopt','采用草稿','soft')} ${btn('skip','保留原文','link')}</div>`:''}`;
      actions=`${r.self&&!data.localOnly&&pop.week===actualWeek()?btn('generate',drafting?'起草中':'让我的分身起草','',drafting?'disabled':''):''}
        ${r.fresh&&!diff?btn('compare','对照新回复','soft'):''}
        ${edit.undo?btn('revert','撤销采用','link'):''}
        ${previous?.id===r.id&&previous.week===pop.week?btn('undo','撤销上次保存','link'):''}
        <span class="to-spacer"></span>${btn('close','关闭')+btn('save','保存到本机','primary')}`;
    } else if(pop.kind==='report'){
      title='小组周报预览';cls='large';
      body=`<p>根据本机小结生成，可直接修改。未确认的内容已标注，复制前请核对。</p>
        ${field('report','邮件正文',pop.text,15)}`;
      actions=btn('close','关闭')+btn('copy',icon('copy')+'复制正文','primary');
    } else if(pop.kind==='meeting'){
      title='组会 · '+datesLabel(week);cls='large meeting';
      const n=rows.findIndex(x=>x.id===r.id);
      body=`<div class="to-hero">${person(r)}<small>${sourceText(r)}</small></div>
        ${section('上周计划',r.lastPlan||'—','focus')}
        <div class="to-fields">${section('本周进展',r.progress||'尚未填写')+section('下周计划',r.plan||'尚未填写')}</div>
        ${r.help?section('需要协助',r.blocker,'focus'):''}`;
      actions=btn('meet-prev',icon('back')+'上一位','',n===0?'disabled':'')+`<span>${n+1} / ${rows.length}</span>`+(n===rows.length-1?btn('close','结束组会','primary'):btn('meet-next','下一位'+icon('next'),'primary'));
    } else if(pop.kind==='usage'){
      const dates=periodDays(period,now());
      title=r.name+' · 每日 Token';
      body=`<p>${r.usage.label} · ${r.usage.known} / ${dates.length} 天有记录。${r.usage.syncedAt?'数据时间 '+asTime(r.usage.syncedAt):''}</p>
       <div class="to-days">${dates.map((d,i)=>`<div><span>${md(d)}</span><b>${r.usage.values[i]?.toLocaleString('zh-CN')??'—'}</b></div>`).join('')}</div><p>「—」表示没有数据，0 表示当天已统计且没有用量。</p>`;
      actions=btn('close','完成','primary');
    }
    return `<div class="to-mask"><section class="to-dialog ${cls}" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <header><h2>${esc(title)}</h2>${sq('close','close','关闭')}</header><div class="to-body">${body}</div><footer>${actions}</footer>
    </section></div>`;
  }

  function paint({preserve=false}={}){
    if(!open)return;
    if(preserve && (pop || qs('input:focus') || host.contains(doc.getSelection?.()?.anchorNode || null) && !doc.getSelection()?.isCollapsed)){
      announce();return;
    }
    const focus=doc.activeElement;
    const field=host.contains(focus)?focus.dataset?.field:null;
    const selection=field?[focus.selectionStart,focus.selectionEnd]:null;
    const rows=allRows(),list=visibleRows(rows);
    if(tab==='home' && !list.some(r=>r.id===id)) id=(list.find(r=>r.help)||list[0])?.id || '';
    const selected=list.find(r=>r.id===id);
    const view=tab==='usage'?usagePanel(rows,list):tab==='weekly'?weekly(rows,list):tab==='share'?privacy(rows):home(rows,list,selected);
    const main=`<div class="to-space ${tab==='home'&&selected?'split':''}" ${pop?'inert':''}>${nav(rows)}${view}</div>`;
    const modal=dialog(rows);
    const html=main+modal;
    if(preserve&&html===host.__last){announce();return;}
    const scroll=qs('.to-body')?.scrollTop;
    host.innerHTML=html+'<div class="to-status" role="status" aria-live="polite" hidden></div>';
    host.__last=html;
    announce();
    const input=field&&qs('[data-field="'+field+'"]');
    if(input){input.focus({preventScroll:true});input.setSelectionRange(...selection);}
    else if(pop)qs('.to-dialog header button')?.focus({preventScroll:true});
    else if(focusBefore){qs('[data-do="'+focusBefore+'"]')?.focus({preventScroll:true});focusBefore=null;}
    if(scroll&&qs('.to-body'))qs('.to-body').scrollTop=scroll;
  }
  function readUsageData(){
    const token=epoch,version=++usageVersion;
    return withDeadline(call('usage'),12000,'读取用量超时，请重新读取。').then(value=>{
      if(token===epoch&&usageVersion===version){usage=value;usageError='';}
    },e=>{if(token===epoch&&usageVersion===version){usage=null;usageError='未能读取用量，'+e.message;}});
  }
  function trackScan(state) {
    clearInterval(scanClock);
    trackingScan=!!state?.running;
    if(!trackingScan){
      scanStarted=0;
      message(state?.error?'本机统计失败，请在用量页重试。'+state.error:'本机用量已更新。',!!state?.error);
      return;
    }
    if(!scanStarted)scanStarted=Date.now();
    const hint=()=>{
      const elapsed=Math.floor((Date.now()-scanStarted)/1000);
      if(elapsed>=300) {
        clearInterval(scanClock);
        message('本机统计已超过 5 分钟，可切到 Token 用量页查看最新结果。',true);
      } else message(`正在统计本机用量 · 已用 ${elapsed} 秒 · 可切换页面`);
    };
    hint();
    if(open)scanClock=setInterval(hint,1000);
  }
  async function startScan() {
    const value=await withDeadline(syncTokens(),15000,'未收到本机统计状态，请先重新读取。');
    if(!value||value.ok===false)throw new Error(value?.error||'未能启动本机统计，请重试。');
    trackScan(value);
    await readUsageData();
  }
  async function pull(){
    if(!open||data.localOnly)return;
    if(activePull){pendingPull=true;return;}
    activePull=true;
    const token=epoch;
    try{
      const keys=new Set([actualWeek(),whenWeek()]);
      const ids=people().filter(r=>!r.self).map(r=>r.id);
      await Promise.all([readUsageData(),...[...keys].map(k=>rounds.refresh(k,ids))]);
    }catch(e){if(token===epoch)issue='回复未能更新，'+e.message;}
    finally{
      activePull=false;
      if(token===epoch)paint({preserve:true});
      if(pendingPull){pendingPull=false;void pull();}
    }
  }
  function setData(value) {
    const wasLocal=!!data?.localOnly;
    data=value;
    if(owner===data.me.id){
      if(wasLocal!==!!data.localOnly){
        if(data.localOnly)enterLocal();
        else if(notice===offlineNotice)notice='';
        paint();
      }
      return;
    }
    owner=data.me.id;epoch++;id='';query='';filter='all';offset=0;usage=null;pop=null;edit=null;previous=null;
    week=actualWeek();notice='';issue='';usageError='';busy='';drafting='';
    book=createNotebook(storage,owner);
    const currentOwner=owner;
    rounds=createRounds(storage,owner,call,(key,error)=>{
      if(owner!==currentOwner||!open||key!==whenWeek())return;
      if(error)message('回执未能补收，请核对原对话。'+error.message,true);
      else {
        message('已收到延迟回执，请查看对应成员的状态。');
        if(data.localOnly)paint({preserve:true});else void pull();
      }
    });
    tab='home';
    try{const saved=storage.getItem('teammates.overview.'+owner+'.tab');
      if(groups.some(([k])=>k===saved))tab=saved;
    }catch(e){issue='未能读取本机设置，'+e.message;}
    if(data.localOnly)enterLocal();
  }
  function enterLocal(){
    clearInterval(scanClock);trackingScan=false;usage=null;usageVersion++;usageError='';
    tab='weekly';query='';filter='all';offset=0;
    if(pop?.kind==='usage'||(pop?.kind==='ask'&&!pop.dirty))pop=null;
    if(pop?.kind==='ask')pop.discard=false;
    message(offlineNotice);
  }
  function selectTab(next){
    tab=next;put('tab',next);filter='all';query='';offset=0;pop=null;notice='';issue='';
    if(tab==='weekly')week=actualWeek();
    paint();
  }
  function modalFor(kind,fields={}) {
    focusBefore=doc.activeElement?.dataset?.do;
    pop={kind,...fields};paint();
  }
  function beginEdit(r) {
    edit={progress:r.progress||'',plan:r.plan||'',blocker:r.help?r.blocker:'',replyId:r.replyId||''};
    if (personalPreview?.owner===owner&&personalPreview.id===r.id&&personalPreview.week===whenWeek())edit.preview=personalPreview.preview;
    modalFor('edit',{week:whenWeek(),id:r.id});
  }
  function beginAsk(){
    const ready=allRows().filter(r=>allowed(r)&&!r.waiting);
    const missing=ready.filter(r=>!r.done&&!r.failed);
    modalFor('ask',{week:actualWeek(),text:promptFor(actualWeek(),''),chosen:new Set((missing.length?missing:ready.filter(r=>!r.failed)).map(r=>r.id))});
  }
  function closeDialog(){
    if((pop?.kind==='edit'&&edit.dirty)||pop?.dirty){
      if(!pop.discard){pop.discard=true;message('有未保存的修改。再次关闭将放弃这些修改。');return;}
    }
    pop=null;edit=null;notice='';paint();
  }
  async function work(label,fn) {
    if(busy){announce();return;}
    const start=Date.now(),key=epoch;
    let step=label;
    const tick=()=>{if(key===epoch){busy=step+' · 已用 '+Math.floor((Date.now()-start)/1000)+' 秒';announce();}};
    notice='';issue='';busy=step;announce();
    const interval=setInterval(tick,1000);
    try{await fn(text=>{step=text;tick();});}
    catch(e){if(epoch===key)message(e.message||'操作未完成，请重试。',true);}
    finally{clearInterval(interval);if(epoch===key){busy='';paint();}}
  }
  async function act(b) {
    const {do:action,key,id:target,tab:to}=b.dataset;
    const rows=allRows(),r=rows.find(m=>m.id===(target||pop?.id||id));
    if(action==='dismiss'){issue='';usageError='';notice='';announce();return;}
    if(action==='close')return closeDialog();
    if(data.localOnly&&['reload','sync','toggle','ask','send','generate','join','invite','me','follow','sharing'].includes(action)){
      return message('纯离线模式下已暂停收发。');
    }
    if(action==='tab'){selectTab(to);qs('[data-tab="'+to+'"]')?.focus();return;}
    if(['chat','me','invite','join'].includes(action))return goChat(action);
    if(action==='follow'&&r)return goChat('follow',r.id,r.round?.conv);
    if(action==='sharing')return selectTab('share');
    if(action==='metric'&&key==='usage')return selectTab('usage');
    if(action==='reload'){
      return work('正在刷新队友状态',async()=>{
        const updated=await withDeadline(call('poll-now'),20000,'连接超时，请稍后重新读取。');
        if(updated.me&&updated.me.id===owner)setData(updated);
        await pull();
        if(!issue&&!usageError)message('已刷新');
      });
    }
    if(action==='sync')return work('正在更新本机用量，首次统计可能需要几分钟',startScan);
    if(action==='toggle'&&usage)return work('正在保存共享设置',async()=>{
      const enabled=!usage.enabled;
      const result=await withDeadline(call('usage-share',{enabled}),15000,'保存超时，请重新读取共享设置后核对。');
      if(result?.enabled!==enabled)throw new Error('共享设置没有生效，请重新读取。');
      usageVersion++;
      usage=result;
      message(enabled?'已开启互享，下次连接后同步。':'已关闭互享，已清空本机的队友用量。');
      if(enabled&&usage.self?.state==='empty')await startScan();
      else await readUsageData();
    });
    if(action==='ask')return beginAsk();
    if(action==='send'&&pop?.kind==='ask'){
      const text=pop.text.trim();
      const targets=rows.filter(m=>allowed(m)&&!m.waiting&&pop.chosen.has(m.id)).map(m=>({mateId:m.id,avatarId:(m.avatars||[]).find(a=>a.isDefault)?.id||m.avatars?.[0]?.id||''}));
      if(!text||!targets.length)return message('请选择队友并填写问题。',true);
      if(targets.length!==pop.chosen.size)return message('队友状态有变化，请重新选择。',true);
      const key=pop.week;
      return work('正在分别提问',async progress=>{
        pop=null;filter='all';query='';offset=0;id=targets[0].mateId;paint();
        await rounds.send(key,targets,text,(n,total)=>progress(`已处理 ${n} / ${total} 人`));
        await pull();
        const trouble=targets.filter(t=>['failed','unknown'].includes(rounds.read(key,t.mateId)?.state)).length;
        message(trouble?`${targets.length} 人中有 ${trouble} 人未确认送达，请查看成员状态和原对话。`:`已向 ${targets.length} 位队友提问，回复将自动更新。`,!!trouble);
      });
    }
    if(action==='edit'&&r)return beginEdit(r);
    if(action==='mine')return beginEdit(rows[0]);
    if(action==='generate'&&r?.self&&!drafting) {
      const cur=pop,key=epoch,start=Date.now();
      const tick=()=>{if(epoch===key){drafting='我的分身正在起草，可关闭窗口 · 已用 '+Math.floor((Date.now()-start)/1000)+' 秒';announce();}};
      notice='';issue='';tick();paint();
      const interval=setInterval(tick,1000);
      try{
        const res=await withDeadline(call('avatar-self-test',{id:data.me.avatars?.find(a=>a.isDefault)?.id||'',text:promptFor(cur.week,'仅阅读与本周工作有关的资料并生成草稿。')}),180000,'分身起草超时，请在我的分身中核对运行状态。');
        if(epoch!==key)return;
        if(!res.answer?.trim())throw new Error('分身没有返回草稿，可以重试或手动填写。');
        const preview=parseBrief(res.answer);
        if(pop?.kind==='edit'&&pop.id===r.id&&pop.week===cur.week)edit.preview=preview;
        else {personalPreview={owner,id:r.id,week:cur.week,preview};message('分身已起草，请在我的周报中预览。');}
      }catch(e){if(epoch===key)message(e.message||'起草失败，可重新起草。',true);}
      finally{clearInterval(interval);if(epoch===key){drafting='';paint();}}
      return;
    }
    if(action==='compare'&&r?.draft){edit.preview=r.draft;}
    if(action==='adopt'&&edit.preview){
      const x=edit.preview;
      edit={progress:x.progress||edit.progress,plan:x.plan||edit.plan,blocker:isBlocker(x.blocker)?x.blocker:'',replyId:x.replyId||edit.replyId,undo:{...edit,preview:null},dirty:true};pop.discard=false;
    }
    if(action==='skip'){
      if(edit.preview?.replyId&&r?.stored){
        edit.replyId=edit.preview.replyId;
        book.save(pop.week,r.id,{...r.stored,replyId:edit.replyId});
      }
      if(r?.self)personalPreview=null;
      edit.preview=null;
    }
    if(action==='revert'&&edit.undo)edit=edit.undo;
    if(action==='save'&&pop?.kind==='edit'&&r){
      if(![edit.progress,edit.plan,edit.blocker].some(x=>x.trim()))return message('填写进展或计划后再保存。',true);
      const old=book.read(pop.week,r.id);
      book.save(pop.week,r.id,{...edit,updatedAt:Date.now(),source:r.self?'self':'edited'});
      previous={id:r.id,week:pop.week,old};pop=null;edit=null;
      if(r.self)personalPreview=null;
      message('已保存在本机，再次打开可撤销上次保存。');
    }
    if(action==='undo'&&previous?.id===r?.id&&previous.week===pop.week){
      if(previous.old)book.save(previous.week,r.id,previous.old);else book.remove(previous.week,r.id);
      previous=null;pop=null;edit=null;message('已撤销上次保存。');
    }
    if(action==='report')return modalFor('report',{text:composeWeekly(whenWeek(),rows.map(m=>({...m,blocker:m.help?m.blocker:''})))});
    if(action==='copy'&&pop?.kind==='report'){
      const cur=pop,body=pop.text;
      try{await copy(body);if(pop===cur&&pop.text===body)pop.dirty=false;message('正文已复制。');}
      catch{qs('[data-field="report"]')?.select();message('无法自动复制。正文已选中，请按 Ctrl+C。',true);}
      return;
    }
    if(action==='meeting')return modalFor('meeting',{id:rows[0].id});
    if(action==='meet-prev'||action==='meet-next'){
      const pos=rows.findIndex(x=>x.id===pop.id)+(action==='meet-prev'?-1:1);
      if(rows[pos])pop.id=rows[pos].id;
      qs('.to-body')?.scrollTo(0,0);
    }
    if(action==='usage-detail'&&r)return modalFor('usage',{id:r.id});
    if(action==='earlier'||action==='later'){week=shiftWeek(week,action==='earlier'?-1:1);offset=0;void pull();}
    if(action==='clear'){query='';filter='all';offset=0;}
    if(action==='period'){period=key;offset=0;}
    if(action==='pick')id=target;
    if(action==='filter'||action==='metric'){filter=key;offset=0;id='';}
    if(action==='next'||action==='prev'){offset=Math.max(0,offset+(action==='next'?1:-1)*pageSize());id=visibleRows(rows)[offset]?.id||'';}
    paint();
  }
  let personalPreview=null;
  host.addEventListener('click',event=>{
    const btn=event.target.closest('button[data-do]');
    if(btn&&!btn.disabled)void act(btn).catch(e=>message(e.message||'操作未完成。',true));
  });
  function applySearch(value){
    if(query===value)return;
    query=value;offset=0;id='';paint();
  }
  host.addEventListener('compositionend',event=>{
    if(event.target.dataset.field==='search')applySearch(event.target.value);
  });
  host.addEventListener('input',event=>{
    const f=event.target.dataset.field,v=event.target.value;
    if(f==='search'&&!event.isComposing)applySearch(v);
    if(f==='question'||f==='report'){pop.text=v;pop.dirty=true;pop.discard=false;}
    if(edit&&['progress','plan','blocker'].includes(f)){edit[f]=v;edit.dirty=true;pop.discard=false;}
  });
  host.addEventListener('change',event=>{
    const input=event.target;
    if(input.dataset.choice&&pop?.kind==='ask'&&!data.localOnly){
      if(input.checked)pop.chosen.add(input.dataset.choice);else pop.chosen.delete(input.dataset.choice);
      const send=qs('[data-do="send"]');
      send.disabled=!pop.chosen.size||!!busy;
      send.textContent=`${demo?'模拟发送':'发给'} ${pop.chosen.size} 人`;
    }
  });
  host.addEventListener('keydown',event=>{
    if(event.isComposing)return;
    const tabs=[...host.querySelectorAll('[role="tab"]')],at=tabs.indexOf(event.target);
    if(at>=0&&['ArrowUp','ArrowDown'].includes(event.key)){
      event.preventDefault();tabs[(at+tabs.length+(event.key==='ArrowUp'?-1:1))%tabs.length].click();
    }
    if(!pop)return;
    if(event.key==='Escape'){event.preventDefault();event.stopPropagation();closeDialog();}
    if(pop?.kind==='meeting'&&['ArrowRight','ArrowLeft'].includes(event.key)){
      qs('[data-do="'+(event.key==='ArrowRight'?'meet-next':'meet-prev')+'"]')?.click();
    }
    if(event.key==='Tab'){
      const controls=[...host.querySelectorAll('.to-dialog :is(button,input,textarea):not(:disabled)')];
      if(event.shiftKey&&event.target===controls[0]){event.preventDefault();controls.at(-1)?.focus();}
      else if(!event.shiftKey&&event.target===controls.at(-1)){event.preventDefault();controls[0]?.focus();}
    }
  });
  if(doc.defaultView?.ResizeObserver)new doc.defaultView.ResizeObserver(()=>{
    clearTimeout(timer);timer=setTimeout(()=>{if(open&&!pop){offset=0;paint();}},80);
  }).observe(host);
  return {
    show(value){setData(value);open=true;host.hidden=false;paint();void pull().then(()=>{if(open&&trackingScan)trackScan(usage?.self);});},
    update(value){if(!open)return;setData(value);void pull();},
    hide(){open=false;host.hidden=true;clearTimeout(timer);clearInterval(scanClock);},
    active:()=>open,
    onTokens(value){
      if(!open||data.localOnly)return;
      if(trackingScan&&value)trackScan(value);
      if(!value?.running)void readUsageData().then(()=>paint({preserve:true}));
    }
  };
}
module.exports={ createOverview, promptFor };
