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
      '<div class="wbst-line wbst-footer"><div class="wbst-text"><strong data-wbst-status role="status">'+esc(status||'首次保存按套从内源下载原图，再次使用可离线保存。')+'</strong>'+
      (location?'<div class="wbst-path" title="'+esc(location)+'">'+esc(location)+'</div>':'')+
      '<div>在 WeLink 自定义表情中选取 PNG。保存不会发消息，也不会改动已有收藏。</div></div>'+
      (busy||location?'':'<span class="wbst-preview" aria-hidden="true">'+preview+'</span>')+
      btn('review','已选 '+pick.size+' 张',selectedOnly||!pick.size)+
      (location ? btn('launch',launching?'正在打开…':'打开 WeLink') : '')+
      (busy&&cancellable?'<button type="button" class="wbb-btn" data-wbst-cancel '+(cancelling?'disabled':'')+'>'+(cancelling?'正在取消…':'取消下载')+'</button>':'')+btn('export',exporting?'正在准备…':failed?'重试':'保存并打开文件夹',pick.size===0,'p')+'</div></section>';
  }
  function reset(){status='';failed=false;location=''}
  function showPack(pack) {
    if (pack!==''&&!sets.includes(pack)) return;
    active=pack;selectedOnly=false;page=0;notify();
  }
  function change(e){
    const el=e.target;
    if(el?.matches?.('[data-wbst-set]')&&!busy)showPack(el.value);
  }
  function click(e) {
    const el=e.target.closest('.wbb-stickers button');
    if(!el||el.disabled)return;
    if('wbstCancel' in el.dataset){void cancel();return}
    if(busy)return;
    const a=el.dataset;
    if('wbstFeature' in a){showPack(a.wbstFeature);return}
    if(a.wbstItem){const id=a.wbstItem;pick.has(id)?pick.delete(id):pick.add(id);reset()}
    else if('wbstPrev' in a)page--;
    else if('wbstNext' in a)page++;
    else if('wbstReview' in a){selectedOnly=true;page=0}
    else if('wbstBack' in a){selectedOnly=false;page=0}
    else if('wbstAll' in a){const list=current(),remove=list.every(x=>pick.has(x.id));for(const x of list)remove?pick.delete(x.id):pick.add(x.id);reset()}
    else if('wbstLaunch' in a){void openClient();return}
    else if('wbstExport' in a){void prepare();return}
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
    if(!exporting || !value)return;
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
  async function cancel(){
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
    if(!pick.size || busy)return;
    reset();busy=true;exporting=true;cancellable=true;cancelling=false;progressText='';status='正在检查本机图包…';notify();
    const start=Date.now(),run=++epoch;let timeout;
    const tick=setInterval(()=>{if(run===epoch&&!cancelling){status=(progressText||'正在检查本机图包…')+' · '+Math.floor((Date.now()-start)/1000)+' 秒';notify()}},2000);
    try {
      const r=await Promise.race([invoke('prepare-stickers',{ids:[...pick]}),new Promise((_,reject)=>{timeout=setTimeout(()=>reject(new Error('timeout')),310000)})]);
      const result=r?.result||r;
      if(!result?.ok){failed=!result?.cancelled;status=result?.error||'没有保存成功，请重试。'}
      else status='已保存 '+result.count+' 张'+(result.opened?'，请到 WeLink 里添加。':'，请按下方路径打开文件夹。');
      location=result?.dir||'';
    } catch(e){failed=true;status=e.message==='timeout'?'等待超时，先查看图片目录是否已写入，再决定是否重试。':'保存未完成，请检查目录后重试。'}
    finally {clearTimeout(timeout);clearInterval(tick);busy=false;exporting=false;cancellable=false;cancelling=false;notify()}
  }
  return {html,click,change,progress};
}
module.exports={createStickers};