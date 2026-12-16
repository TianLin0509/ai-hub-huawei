'use strict';

const { t } = require('../core/i18n');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function createStickers(invoke, notify) {
  let catalog;
  try { catalog = require('./assets/welink-stickers/catalog.json'); }
  catch { return {html:()=>'<div class="wbb-emptybox">本版本尚未附带表情图片。已有 WeLink 功能不受影响。</div>', click:()=>{}, change:()=>{} }; }
  const pick = new Set();
  const byId = new Map(catalog.map(item=>[item.id,item]));
  const featureIds = [
    '22-04','23-04','24-04','22-01','23-05','24-01',
    '22-05','23-09','24-06','22-06','23-12','24-09',
    '22-08','23-14','24-07','22-20','23-18','24-15',
    '22-13','23-17','24-22','22-22','23-24','24-23'
  ];
  const featured = featureIds.map(id=>byId.get(id)).filter(Boolean);
  const heroes = [...new Set(featured.map(item=>item.pack))];
  const classic = [...new Set(catalog.map(item=>item.pack))].filter(p=>!heroes.includes(p));
  const sets = [...heroes,...classic];
  const number = 12;
  // A selection spans packs. The featured list points at the original records.
  let active = featured.length ? '' : sets[0], page = 0, selectedOnly = false, status = '', busy = false, launching = false, failed = false, location = '', epoch = 0;
  let progressText = '', exporting = false, cancellable = false, cancelling = false;
  // One-click add: idle → prepare → waiting (user clicks 😊 ♥ + in WeLink) → filling → done | timeout | fail.
  let add = null, ticker = null;
  const targets = () => pick.size ? [...pick] : current().map(x=>x.id);
  const current = () => selectedOnly ? catalog.filter(x=>pick.has(x.id)) : active ? catalog.filter(x=>x.pack===active) : featured;
  function choices() {
    const shortcut = (pack,inner) => '<button type="button" class="wbst-cover" data-wbst-feature="'+esc(pack)+'" aria-pressed="'+(!selectedOnly&&active===pack)+'"'+(busy?' disabled':'')+'>'+inner+'</button>';
    const portraits = ['22','23','24'].map(id=>'<img src="./assets/welink-stickers/hero-'+id+'.webp" alt="">').join('');
    const cards = heroes.map(pack=>{
      const key=featured.find(item=>item.pack===pack).id.slice(0,2);
      const [model,name]=pack.split(' · ');
      return shortcut(pack,'<img class="wbst-art" src="./assets/welink-stickers/hero-'+key+'.webp" alt="">'+
        '<span class="wbst-identity"><small>'+esc(model)+'</small><b>'+esc(name)+'</b></span>');
    }).join('');
    return '<div class="wbst-feature">'+shortcut('','<span class="wbst-identity"><small><span aria-hidden="true">✦ </span><span>推荐</span></small><b>日常精选</b></span><span class="wbst-fan" aria-hidden="true">'+portraits+'</span>')+cards+'</div>';
  }
  function html() {
    const list = current(), total = Math.max(1,Math.ceil(list.length/number));
    page = Math.min(Math.max(0,page),total-1);
    const rows = list.slice(page*number, (page+1)*number);
    const chosen = list.length>0 && list.every(x=>pick.has(x.id));
    const btn = (id,word,off=false,css='') => '<button type="button" class="wbb-btn '+css+'" data-wbst-'+id+(off||busy?' disabled':'')+'>'+word+'</button>';
    const options = names=>names.map(p=>'<option '+(!selectedOnly&&active===p?'selected ':'')+'value="'+esc(p)+'">'+esc(p)+'</option>').join('');
    const preview = [...pick].slice(-3).map(id=>'<img alt="" src="./assets/welink-stickers/'+esc(id)+'.webp">').join('');
    return '<section class="wbb-stickers">'+choices()+
      '<div class="wbst-line wbst-tools"><b>表情小队</b><small>v2.0</small>'+
      '<select aria-label="角色套装" data-wbst-set'+(busy?' disabled':'')+'>'+
        '<option value="" '+(!selectedOnly&&!active?'selected ':'')+'>日常精选</option>'+
        '<optgroup label="'+esc(t('开场搭档'))+'">'+options(heroes)+'</optgroup><optgroup label="'+esc(t('经典套装'))+'">'+options(classic)+'</optgroup>'+
        (selectedOnly?'<option value="picked" selected disabled>全部已选</option>':'')+'</select>'+
      '<span class="wbst-size">'+list.length+' 张表情</span>'+
      (selectedOnly?btn('back','返回选图'):btn('all',chosen?(active?'取消整套':'取消精选'):active?'整套选中':'选中精选'))+
      '<span class="wbst-gap"></span>'+btn('prev','上一页',page===0)+'<span>'+(page+1)+' / '+total+'</span>'+btn('next','下一页',page+1>=total)+'</div>'+
      '<div class="wbst-grid">'+rows.map(x=>'<button type="button" data-wbst-item="'+esc(x.id)+'" aria-pressed="'+pick.has(x.id)+'" '+(busy?'disabled':'')+' title="'+esc(x.pack)+' · '+esc(x.text)+'"><img src="./assets/welink-stickers/'+esc(x.id)+'.webp" alt=""><span>'+esc(x.text)+'</span><i aria-hidden="true">'+(pick.has(x.id)?'✓':'+')+'</i></button>').join('')+
      (!rows.length?'<p>还没选图，返回后点喜欢的表情。</p>':'')+'</div>'+
      footer(preview)+'</section>';
  }
  function footer(preview) {
    const btn = (id,word,off=false,css='') => '<button type="button" class="wbb-btn '+css+'" data-wbst-'+id+(off||busy?' disabled':'')+'>'+word+'</button>';
    const ids = targets(), n = ids.length;
    if (add && (add.phase==='waiting'||add.phase==='filling')) {
      const left = Math.max(0,Math.ceil((add.until-Date.now())/1000));
      const steps = add.phase==='filling' ? '<b>正在选好 '+add.count+' 张…</b>' :
        '<span class="wbst-k">1</span><span>WeLink 聊天框点 😊</span><span class="wbst-arr" aria-hidden="true">›</span><span class="wbst-k">2</span><span>点 ♥ 收藏</span><span class="wbst-arr" aria-hidden="true">›</span><span class="wbst-k">3</span><span>点 ＋</span><span class="wbst-arr" aria-hidden="true">›</span><span class="wbst-k ok">✓</span><span>HUB-H 自动选好 '+add.count+' 张</span>';
      return '<div class="wbst-line wbst-footer"><div class="wbst-wait" role="status"><div class="wbst-steps">'+steps+'</div>'+
        (add.phase==='filling'?'':'<div>'+(add.launched?'已打开 WeLink，':'请打开 WeLink，')+add.count+' 张已备好。<span class="wbst-cd">还会等 '+left+' 秒</span></div>')+'</div>'+
        '<button type="button" class="wbb-btn" data-wbst-cancel'+(cancelling?' disabled':'')+'>'+(cancelling?'正在取消…':'取消')+'</button></div>';
    }
    let text, extra = '', actions = '';
    if (add?.phase==='done') {
      text = '<strong class="wbst-ok" data-wbst-status role="status">✓ 已把 '+add.count+' 张交给 WeLink（'+add.sec+' 秒）。在 WeLink 表情面板的 ♥ 收藏里就能用。</strong>';
      actions = btn('again','再加一套',false,'p');
    } else if (add?.phase==='timeout' || add?.phase==='fail') {
      text = '<strong class="wbst-warn" data-wbst-status role="status">'+esc(add.error)+'</strong>';
      if (add.dir) extra = '<div class="wbst-path" title="'+esc(add.dir)+'">图片已存好：'+esc(add.dir)+'</div>';
      actions = (add.dir?btn('folder','打开文件夹'):'')+btn('add','再试一次',!n,'p');
    } else {
      const hint = pick.size?'已选 '+n+' 张。点「添加到 WeLink」，再到 WeLink 点 😊 → ♥ → ＋，自动选好这 '+n+' 张。':'这套 '+n+' 张。点「添加到 WeLink」，再到 WeLink 点 😊 → ♥ → ＋，整套自动选好。';
      text = '<strong data-wbst-status role="status">'+esc(status||hint)+'</strong>';
      if (location) extra = '<div class="wbst-path" title="'+esc(location)+'">'+esc(location)+'</div>';
      actions = (pick.size?btn('review','已选 '+pick.size+' 张',selectedOnly):'')+
        (location ? btn('launch',launching?'正在打开…':'打开 WeLink') : '')+
        (busy&&cancellable?'<button type="button" class="wbb-btn" data-wbst-cancel '+(cancelling?'disabled':'')+'>'+(cancelling?'正在取消…':'取消下载')+'</button>':'')+
        btn('export',exporting&&!add?'正在准备…':failed?'重试保存':'只保存到文件夹',!n,'ghost')+
        btn('add',add?.phase==='prepare'?'正在准备…':(pick.size?'添加已选 '+n+' 张到 WeLink':'添加这套 '+n+' 张到 WeLink'),!n,'p wbst-add');
    }
    return '<div class="wbst-line wbst-footer"><div class="wbst-text">'+text+extra+'</div>'+
      (busy||location||add?'':'<span class="wbst-preview" aria-hidden="true">'+preview+'</span>')+actions+'</div>';
  }
  function reset(){status='';failed=false;location=''}
  function showPack(pack) {
    if (pack!==''&&!sets.includes(pack)) return;
    active=pack;selectedOnly=false;page=0;notify();
  }
  function change(e){
    const el=e.target;
    if(el?.matches?.('[data-wbst-set]')&&!busy){if(add){add=null;reset()}showPack(el.value)}
  }
  function click(e) {
    const el=e.target.closest('.wbb-stickers button');
    if(!el||el.disabled)return;
    if('wbstCancel' in el.dataset){void cancel();return}
    if('wbstAgain' in el.dataset){add=null;reset();notify();return}
    if('wbstFolder' in el.dataset){void invoke('open-sticker-folder',{}).catch(()=>{});return}
    if(busy)return;
    const a=el.dataset;
    // Any browsing after a finished add returns the footer to normal.
    if(add&&!('wbstAdd' in a)&&!('wbstFolder' in a)){add=null;reset()}
    if('wbstFeature' in a){showPack(a.wbstFeature);return}
    if(a.wbstItem){const id=a.wbstItem;pick.has(id)?pick.delete(id):pick.add(id);reset()}
    else if('wbstPrev' in a)page--;
    else if('wbstNext' in a)page++;
    else if('wbstReview' in a){selectedOnly=true;page=0}
    else if('wbstBack' in a){selectedOnly=false;page=0}
    else if('wbstAll' in a){const list=current(),remove=list.every(x=>pick.has(x.id));for(const x of list)remove?pick.delete(x.id):pick.add(x.id);reset()}
    else if('wbstLaunch' in a){void openClient();return}
    else if('wbstExport' in a){add=null;void prepare();return}
    else if('wbstAdd' in a){void addToWelink();return}
    notify()
  }
  async function openClient(){
    if(launching || busy)return;
    launching=true;busy=true;status='正在打开 WeLink…';notify();
    let timeout;
    try {
      const r = await Promise.race([invoke('open-sticker-client',{}),new Promise((_,reject)=>{timeout=setTimeout(()=>reject(new Error('timeout')),12000)})]);
      status = r?.ok ? '已请求打开 WeLink，请在自定义表情中选择图片。' : (r?.error || '请从开始菜单打开 WeLink。');
    } catch { status='暂时无法打开 WeLink，请从开始菜单打开。'; }
    finally {clearTimeout(timeout);launching=false;busy=false;notify()}
  }
  function progress(value){
    if(!value)return;
    if(value.waiting||value.filling){
      // Only the running add flow may move forward; late events after a final state are ignored.
      if(value.waiting&&add?.phase==='prepare'){add={...add,phase:'waiting',count:value.count,launched:value.launched,until:value.deadline||Date.now()+60000};startTicker();notify()}
      else if(value.filling&&add?.phase==='waiting'){add={...add,phase:'filling'};notify()}
      return;
    }
    if(!exporting)return;
    const mb=n=>(n/1048576).toFixed(1);
    if(value.saving){progressText='正在保存图片…';cancellable=false;cancelling=false}
    else {
      const prefix=value.index+' / '+value.groups+' · '+value.pack+' · ';
      const eta=Number.isFinite(value.etaSec)?' · 约余 '+value.etaSec+' 秒':'';
      progressText=prefix+(value.received==null?'正在获取图包…':
        Math.floor(100*value.received/value.total)+'% · '+mb(value.received)+' / '+mb(value.total)+' MB'+eta);
    }
    if(!cancelling){status=progressText;notify()}
  }
  function startTicker(){
    clearInterval(ticker);
    ticker=setInterval(()=>{if(add?.phase==='waiting')notify();else{clearInterval(ticker);ticker=null}},1000);
  }
  async function cancel(){
    if(add&&(add.phase==='waiting'||add.phase==='filling')){
      if(cancelling)return;
      cancelling=true;notify();
      let ok=false;
      try{ok=await invoke('cancel-stickers',{})}catch{}
      if(!ok&&add&&(add.phase==='waiting'||add.phase==='filling')){cancelling=false;notify()}
      return;
    }
    if(!exporting||!cancellable||cancelling)return;
    const run=epoch;
    cancelling=true;status='正在取消下载…';notify();
    try {
      const accepted=await invoke('cancel-stickers',{});
      if(!accepted&&exporting&&run===epoch){cancelling=false;status=progressText||'正在检查本机图包…';notify()}
    }catch{
      if(exporting&&run===epoch){cancelling=false;status='取消失败，仍在准备图片。';notify()}
    }
  }
  async function prepare(){
    const ids=targets();
    if(!ids.length || busy)return;
    reset();busy=true;exporting=true;cancellable=true;cancelling=false;progressText='';status='正在检查本机图包…';notify();
    const start=Date.now(),run=++epoch;let timeout;
    const tick=setInterval(()=>{if(run===epoch&&!cancelling){status=(progressText||'正在检查本机图包…')+' · '+Math.floor((Date.now()-start)/1000)+' 秒';notify()}},2000);
    try {
      const r=await Promise.race([invoke('prepare-stickers',{ids}),new Promise((_,reject)=>{timeout=setTimeout(()=>reject(new Error('timeout')),310000)})]);
      const result=r?.result||r;
      if(!result?.ok){failed=!result?.cancelled;status=result?.error||'没有保存成功，请重试。'}
      else status='已保存 '+result.count+' 张'+(result.opened?'，请到 WeLink 里添加。':'，请按下方路径打开文件夹。');
      location=result?.dir||'';
    } catch(e){failed=true;status=e.message==='timeout'?'等待超时，先查看图片目录是否已写入，再决定是否重试。':'保存未完成，请检查目录后重试。'}
    finally {clearTimeout(timeout);clearInterval(tick);busy=false;exporting=false;cancellable=false;cancelling=false;notify()}
  }
  async function addToWelink(){
    const ids=targets();
    if(!ids.length || busy)return;
    reset();busy=true;exporting=true;cancellable=true;cancelling=false;progressText='';
    add={phase:'prepare',count:ids.length};status='正在检查本机图包…';notify();
    const run=++epoch;let timeout;
    try {
      const r=await Promise.race([invoke('add-stickers',{ids}),new Promise((_,reject)=>{timeout=setTimeout(()=>reject(new Error('timeout')),420000)})]);
      const fill=r?.fill;
      if(!r?.ok){add=r?.cancelled?null:{phase:'fail',error:r?.error||'没有保存成功，请重试。'};status=r?.cancelled?(r.error||''):''}
      else if(fill?.e==='filled'&&fill.sent!==false&&fill.closed)add={phase:'done',count:fill.count||r.count,sec:Math.max(0.1,Math.round((fill.ms||0)/100)/10)};
      else if(fill?.e==='filled')add={phase:'fail',dir:r.dir,error:'WeLink 没有接受这些图片，请在弹出的窗口里手动选择，或再试一次。'};
      else if(fill?.e==='aborted')add={phase:'fail',dir:r.dir,error:fill.open?'WeLink 没有接受这些图片，请在弹出的窗口里手动选择，或再试一次。':'选图窗口被关掉了，没有添加。可以再试一次。'};
      else if(fill?.e==='timeout')add={phase:'timeout',dir:r.dir,error:'60 秒内没看到 WeLink 的选图窗口，已停止，没有改动任何东西。'};
      else if(fill?.e==='cancelled'){add=null;status='已取消，图片已存好：'+r.dir}
      else add={phase:'fail',dir:r.dir,error:'这台电脑暂时无法自动添加，请打开文件夹，在 WeLink 里手动选择。'};
    } catch(e){add={phase:'fail',error:e.message==='timeout'?'等待超时，请重试。':'添加未完成，请重试。'}}
    finally {
      clearTimeout(timeout);clearInterval(ticker);ticker=null;
      if(run===epoch){busy=false;exporting=false;cancellable=false;cancelling=false}
      notify();
    }
  }
  return {html,click,change,progress};
}
module.exports={createStickers};