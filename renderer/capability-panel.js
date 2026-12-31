'use strict';
// 只保留部分 AI 的发行版（公司纯净版）只按这些 AI 筛选和对比。
const {getKindLabel}=require('../core/ai-kinds');
const distribution=require('../core/distribution');
const ALL_AI_KINDS=require('../core/ai-kinds').ALL_AI_KINDS.filter(distribution.kindAllowed);
const {coverage,related,isActive}=require('../core/capability-view-model');
const {presentation,mcpSharing,ORIGINS}=require('../core/capability-presentation');
const { SERVICES } = require('../core/tool-account-catalog');
const { iconHintHtml } = require('./launch-field-hint');
const { OFFICIAL_INSTALL_URL } = require('./codeagent-setup');
const { rowFit, repage, clampPage, positionStore } = require('./screen-pager');
const TYPE_LABEL={skill:'技能',mcp:'MCP 连接',plugin:'插件',agent:'Agent',command:'命令',tool:'工具'};
function marketSourceHint(rows = []) {
  return !rows.length||rows.every(row=>row.installed)?'本机市场副本只有已装条目；去 AgentCenter 找，按 ID 安装':'';
}
const ICON={skill:'<path d="m12 3 2.7 5.5 6.1.9-4.4 4.3 1 6.1-5.4-2.9-5.4 2.9 1-6.1L3.2 9.4l6.1-.9Z"/>',
  mcp:'<rect x="7" y="7" width="10" height="10" rx="3"/><path d="M9 3v4m6-4v4M9 17v4m6-4v4M3 9h4m-4 6h4m10-6h4m-4 6h4"/>',
  plugin:'<path d="M9 3H4v6h2a3 3 0 1 1 0 6H4v6h5v-2a3 3 0 1 1 6 0v2h5v-6h-2a3 3 0 1 1 0-6h2V3h-5v2a3 3 0 1 1-6 0Z"/>',
  command:'<path d="m5 6 6 6-6 6m8 0h6"/>',tool:'<path d="m4 20 9-9m-2-7a6 6 0 0 0 9 9l-4-2-1-3 2-4a6 6 0 0 0-6 0Z"/>'};
const svg=(type)=>`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[type] || ICON.plugin}</svg>`;
function createCapabilityPanel({document,ipcRenderer,escapeHtml:esc,getActiveSessionId}) {
  let page,catalog=null,runtime=null,tab='catalog',agent='all',type='all',query='',scope='active',selected='',sessionId='',busy=false,error='',epoch=0;
  let sharing=null,shareBusy=false,notice='',origin='all',noteEdit=null,noteBusy=false;
  let market=null,marketPage=0,marketQuery='',marketType='all',marketPageSize=1,marketAvailable=false;
  let byIdOpen=false,byIdType='skill',byIdValue='',byIdBusy=false,byIdResult=null;
  let mcpToggleBusy='';
  // 一个 Tab 一屏（2026-12-05）：能力列表按实际高度分页，页码连同当时的筛选条件记在本机，条件没变就回到原页。
  const listStore=positionStore(typeof localStorage==='undefined'?null:localStorage,'hub.capabilities.listPage');
  const listPos=listStore.read();
  let listPage=Number(listPos.page)||0,listSig=String(listPos.sig||''),listPageSize=6,revealSelected=false,fitDepth=0;
  const listFit=rowFit();
  let openFolds=null,foldOwner='';
  const marketStates=new Map();
  const label=id=>getKindLabel(id) || id;
  const button=(text,attrs,cls='')=>`<button type="button" class="cp-button ${cls}" ${attrs}>${text}</button>`;
  const badge=(text,cls='')=>`<span class="cp-badge ${cls}">${esc(text)}</span>`;
  // R2-2 方案 A（2026-12-25）：主导航已有独立「技能」页（#btn-skill-plaza）时，资源页不再重复出「AI 市场」分身（hub.r2.keepDupSkillEntries='1' 可一键回退）。
  const hasTopSkillPlaza=()=>!!document.getElementById?.('btn-skill-plaza') && (typeof localStorage==='undefined' || localStorage?.getItem?.('hub.r2.keepDupSkillEntries')!=='1');
  const unified=distribution.target==='company' ? require('./unified-tools-panel').createUnifiedPanel({
    esc,ipcRenderer,render,active:()=>tab==='unified'&&page&&!page.hidden,
    openMarket:()=>{
      const entry=document.getElementById('btn-skill-plaza');
      if(entry){close();entry.click();}
      else if(marketAvailable){tab='market';void refresh();}
      else {error='当前市场不可用，请先检查市场连接';render();}
    },
    openSkill:id=>{tab='catalog';type='skill';scope='all';agent='all';query='';selected=id;revealSelected=true;render();}
  }) : null;
  const tabs=()=>`<nav class="cp-tabs" aria-label="能力视图">${[['catalog','能力库'],...(unified?[['unified','我装的']]:[]),['coverage','AI 覆盖对比'],['runtime','当前会话'],...(marketAvailable && !hasTopSkillPlaza()?[['market','AI 市场']]:[])].map(([id,name])=>button(name,`data-cp-tab="${id}" aria-pressed="${tab===id}"`,tab===id?'selected':'')).join('')}</nav>`;
  function marketView(){
    const rows=(market?.rows || []).filter(row=>(marketType==='all'||marketType===row.type)&&(!marketQuery||`${row.name} ${row.description} ${row.author}`.toLowerCase().includes(marketQuery.toLowerCase())));
    // 分页容量由渲染后的列表实际高度确定，不再估算整页要扣掉多少空间。
    const pageSize=marketPageSize;
    const pages=Math.max(1,Math.ceil(rows.length/pageSize));marketPage=Math.min(marketPage,pages-1);
    const installing=byIdBusy||[...marketStates.values()].some(state=>state.busy);
    const sourceHint=!busy&&market?marketSourceHint(market.rows):'';
    return `<div class="cp-market-heading"><h2>AgentCenter ${iconHintHtml('公司 AI 市场\n读取 CodeAgent 的本机 aimarket 副本，安装由 CodeAgent 在后台完成。\n安装到个人 CodeAgent 配置目录；新开个人 CodeAgent 会话使用，号池会话需在对应账号另行安装。\n本机副本不代表市场全量，条目与版本以 CodeAgent 同步结果为准。')}</h2></div>
      <div class="cp-toolbar"><label class="cp-search"><span aria-hidden="true">⌕</span><input id="cp-market-search" type="search" placeholder="搜索本机市场副本…" aria-label="搜索 AI 市场" value="${esc(marketQuery)}"></label>${button('按 ID 安装',`data-cp-action="market-by-id" aria-expanded="${byIdOpen}"`)}<span class="cp-market-browse">${button('打开 AgentCenter','data-cp-action="market-browse"')}${iconHintHtml('在网页里找到条目，复制它的 ID 回来按 ID 安装')}</span><select id="cp-market-type" aria-label="市场类型">${[['all','全部类型'],['skill','技能'],['plugin','插件'],['mcp','MCP']].map(([id,name])=>`<option value="${id}" ${marketType===id?'selected':''}>${name}</option>`).join('')}</select><span>${rows.length} 项</span></div>
      ${byIdOpen?`<form id="cp-market-id-form" class="cp-market-id-form"><label for="cp-market-id">按 ID 安装 ${iconHintHtml('从 AgentCenter 复制条目的 ID，支持 ID@版本。安装到个人 CodeAgent 配置，新开个人会话核对。')}</label><select id="cp-market-id-type" aria-label="按 ID 安装类型" ${installing?'disabled':''}>${[['skill','技能'],['mcp','MCP'],['plugin','插件'],['agent','Agent'],['command','命令']].map(([id,name])=>`<option value="${id}" ${byIdType===id?'selected':''}>${name}</option>`).join('')}</select><input id="cp-market-id" type="text" maxlength="250" required aria-label="市场条目 ID" placeholder="ID 或 ID@版本" value="${esc(byIdValue)}" ${installing?'disabled':''}><button type="submit" class="cp-button selected" ${installing?'disabled':''}>${byIdBusy?'安装中…':byIdResult?.error?'重试':'安装'}</button>${byIdResult?`<span class="cp-market-id-result ${byIdResult.error?'cp-market-error':''}" role="status" title="${esc(byIdResult.error||byIdResult.message)}">${esc(byIdResult.error||byIdResult.message)}</span>`:''}</form>`:''}
      ${busy?'<p class="cp-progress" role="status">正在读取本机 AI 市场…</p>':''}${error?`<p class="cp-notice warn" role="alert">${esc(error)}</p>`:''}${market?.reason?`<p class="cp-notice" role="status">${esc(market.reason)}</p>`:''}
      ${sourceHint?`<p class="cp-market-source-hint" role="status">${esc(sourceHint)}</p>`:''}<div class="cp-market-list" aria-label="AI 市场条目">${rows.slice(marketPage*pageSize,(marketPage+1)*pageSize).map(row=>{
        const state=marketStates.get(row.id),installed=row.installed;
        const hint=installed?(state?.message || '已安装，新开 CodeAgent 会话即可使用'):'';
        return `<article class="cp-market-row"><span class="cp-glyph ${row.type}">${svg(row.type)}</span><div class="cp-market-copy"><div class="cp-market-title"><strong>${esc(row.name)}</strong><small>${esc(TYPE_LABEL[row.type])} · ${esc(row.version || '版本未提供')} · ${esc(row.author || '作者未提供')}</small></div><p title="${esc(row.description)}">${esc(row.description || '暂无简介')}</p></div><div class="cp-market-action">${button(installed?'已安装':state?.busy?'安装中…':state?.error?'重试':'安装',`data-cp-install="${esc(row.id)}" ${installed?`aria-disabled="true" data-hub-tip-focus="1" title="${esc(hint)}"`:installing?'disabled':''}`,installed?'':'selected')}${!installed&&(state?.error||state?.message)?`<small role="status" ${state.error?'class="cp-market-error"':''} title="${esc(state.error||state.message)}">${esc(state.error||state.message)}</small>`:''}</div></article>`;
      }).join('')}${!rows.length&&!busy&&!market?.reason&&!error&&!sourceHint?'<p class="cp-empty">没有匹配的市场条目，请换个关键词。</p>':''}</div>
      <footer class="cp-market-pagination">${button('上一页',`data-cp-market-page="-1" ${marketPage===0?'disabled':''}`)}<span>第 ${marketPage+1} / ${pages} 页</span>${button('下一页',`data-cp-market-page="1" ${marketPage>=pages-1?'disabled':''}`)}</footer>`;
  }
  async function installMarket(id){
    if(byIdBusy)return;
    if(market?.rows.find(row=>row.id===id)?.installed)return;
    if([...marketStates.values()].some(state=>state.busy))return;
    marketStates.set(id,{busy:true});render();
    try{
      const response=await ipcRenderer.invoke('capabilities:market-install',{id});
      if(!response?.ok)throw Error(response?.error || '安装失败，请重试');
      marketStates.set(id,{message:response.data.message || '已安装，新开 CodeAgent 会话即可使用'});
      if(response.data.installed){const row=market?.rows.find(row=>row.id===id);if(row)row.installed=true;}
      // 更新能力库缓存，切回能力库就能看到刚装好的条目。
      const updated=await ipcRenderer.invoke('capabilities:catalog',{refresh:true});
      if(updated?.ok)catalog=updated.data;
    }catch(e){marketStates.set(id,{error:e.message});}
    finally{if(!page.hidden)render();}
  }
  async function installByIdMarket(){
    if(byIdBusy||[...marketStates.values()].some(state=>state.busy))return;
    byIdBusy=true;byIdResult=null;render();
    try{
      const response=await ipcRenderer.invoke('capabilities:market-install-by-id',{type:byIdType,id:byIdValue.trim()});
      if(!response?.ok)throw Error(response?.error || '安装失败，请重试');
      byIdResult={message:response.data.message || '已安装，新开 CodeAgent 会话即可使用'};
      const updated=await ipcRenderer.invoke('capabilities:catalog',{refresh:true});
      if(updated?.ok)catalog=updated.data;
      const local=await ipcRenderer.invoke('capabilities:market');
      if(local?.ok)market=local.data;
    }catch(e){byIdResult={error:e.message};}
    finally{byIdBusy=false;if(!page.hidden)render();}
  }
  async function browseMarket(){
    try{
      const response=await ipcRenderer.invoke('open-external-url',new URL(OFFICIAL_INSTALL_URL).origin);
      if(!response?.success)throw Error('系统浏览器没有打开，请稍后重试');
    }catch(e){error='无法打开 AgentCenter：'+e.message;if(!page.hidden)render();}
  }
  function position(){const rail=document.getElementById('scene-rail')?.getBoundingClientRect();if(page&&rail){const sessionEdge=document.getElementById('session-sidebar')?.getBoundingClientRect().left;page.style.left=(sessionEdge??rail.right)+'px';page.style.top=rail.top+'px';}}
  const inScope=r=>scope==='all'||scope==='active'&&isActive(r)||scope==='shared'&&r.shared||scope==='conflict'&&r.conflict||scope==='disabled'&&(r.hubEnabled===false||r.sources.some(s=>s.enabled===false||s.missing));
  function rows(){
    let result=tab==='runtime'?(runtime?.rows || []):(catalog?.rows || []);
    if(tab==='runtime')result=result.map(r=>{
      const known=catalog?.rows.find(c=>c.id===r.id);
      const display=known||presentation(r);
      return {...r,displayName:display.displayName,summary:display.summary,summarySource:display.summarySource,origin:display.origin};
    });
    if(tab!=='runtime')result=result.filter(r=>(agent==='all'||tab==='coverage'||r.agents.includes(agent)) && inScope(r));
    return result.filter(r=>(type==='all'||r.type===type)&&(tab==='runtime'||origin==='all'||r.origin?.kind===origin)&&(!query||`${r.name} ${r.description} ${r.summary}`.toLowerCase().includes(query.toLowerCase())));
  }
  const originBadge=r=>badge(r.origin?.label||'来源待确认','cp-origin-'+(r.origin?.kind||'unknown'));
  function noteForm(r){
    if(noteEdit?.id!==r.id)return button('编辑简述与来源','data-cp-action="note-edit" '+(noteBusy?'disabled':''),'cp-note-edit');
    return `<form class="cp-note-form" id="cp-note-form"><label for="cp-note-summary">一句话说明用途</label><textarea id="cp-note-summary" maxlength="180" placeholder="留空则使用默认说明" ${noteBusy?'disabled':''}>${esc(noteEdit.summary)}</textarea><label for="cp-note-origin">来源类别</label><select id="cp-note-origin" ${noteBusy?'disabled':''}>${[['auto','自动识别'],['self','自建'],['external','外部导入'],['unknown','来源待确认']].map(([k,v])=>`<option value="${k}" ${noteEdit.origin===k?'selected':''}>${v}</option>`).join('')}</select><p class="cp-fine">只保存 Hub 展示信息，不改技能正文、MCP 连接或插件开关。</p><div class="cp-actions"><button type="submit" class="cp-button selected" ${noteBusy?'disabled':''}>${noteBusy?'保存中…':'保存'}</button>${button('取消','data-cp-action="note-cancel" '+(noteBusy?'disabled':''))}</div></form>`;
  }
  const marketBadge=r=>r.market==='aimarket'?badge('AI 市场','shared'):'';
  // AI 市场下载的 MCP：开关只存 Hub 设置，新开或重启会话时临时注入。
  function marketMcpToggle(r){
    if(r.market!=='aimarket')return '';
    const on=r.hubEnabled!==false;
    const off=r.hubToggle&&!r.hubToggle.supported;
    return `<div class="cp-market-mcp-toggle"><span>在 Hub 会话中启用</span>${button(mcpToggleBusy===r.name?'保存中…':on?'已开启':'已关闭',`role="switch" aria-checked="${on}" data-cp-mcp-toggle="${esc(r.name)}" ${mcpToggleBusy||off?'disabled':''}`,on?'selected':'')}${iconHintHtml('下次新开或重启会话生效。\n开关只存在 Hub 自己的设置里，不改 CodeAgent 的配置文件；关掉后 Hub 启动 CodeAgent 时不带这个 MCP。')}${off?`<small class="cp-market-mcp-off" role="status">${esc(r.hubToggle.reason)}</small>`:''}</div>`;
  }
  async function toggleMarketMcp(name,enabled){
    if(mcpToggleBusy)return;
    mcpToggleBusy=name;error='';notice='';render();
    try{
      const response=await ipcRenderer.invoke('capabilities:market-mcp-toggle',{name,enabled});
      if(!response?.ok)throw Error(response?.error||'开关保存失败');
      for(const row of catalog?.rows||[])if(row.type==='mcp'&&row.name===name&&row.market==='aimarket')row.hubEnabled=enabled;
      notice=`已${enabled?'开启':'关闭'} ${name}，下次新开或重启会话生效。`;
    }catch(e){error=e.message;}
    finally{mcpToggleBusy='';if(!page.hidden)render();}
  }
  function status(r){
    if(tab==='runtime')return badge(r.status,/失败|禁用|未知|未启动|需要授权|未确认|取消/.test(r.status)?'warn':'native');
    if(r.market==='aimarket'&&r.hubEnabled===false)return badge('Hub 已关闭','muted');
    if(agent!=='all'&&tab==='catalog'){const c=coverage(r,agent);return badge(c.label,c.tone);}
    const src=r.sources.filter(s=>agent==='all'||s.agent===agent);
    if(src.some(s=>s.missing))return badge('安装待核对','warn');
    if(src.every(s=>s.enabled===false))return badge('已禁用','muted');
    return badge(r.shared?'公共目录':'本地登记',r.shared?'shared':'');
  }
  function connections(r){
    const items=related(catalog?.rows || [],r);
    if(!items.length)return r.type==='plugin'?'<p class="cp-fine">未发现可展示的 Skill / MCP 组件。可能包含账号连接器或其他扩展，请在原生客户端核对。</p>':'';
    return `<h4>${r.type==='plugin'?'包含的技能与连接':'来自插件'}</h4><div class="cp-components">${items.map(x=>button(`${svg(x.type)}<span>${esc(x.name)}<small>${esc(TYPE_LABEL[x.type])}</small></span>`,`data-cp-related="${esc(x.id)}"`)).join('')}</div><p class="cp-fine">依据本地安装目录；组件可用性仍取决于启用范围、授权与客户端支持。</p>`;
  }
  function matrix(visible){
    const agents=ALL_AI_KINDS;
    return `<div class="cp-legend">${badge('共享入口','shared')}${badge('独立入口')}${badge('配置禁用','muted')}${badge('多份正文','warn')}${iconHintHtml('“未发现”只表示扫描范围内未找到；不代表客户端不支持。')}</div><div class="cp-matrix-wrap" tabindex="0" aria-label="各 AI 能力覆盖表，可横向滚动"><table class="cp-matrix"><thead><tr><th scope="col">能力 / 类型</th>${agents.map(a=>`<th scope="col">${esc(label(a))}</th>`).join('')}</tr></thead><tbody>${visible.map(r=>`<tr class="${r.id===selected?'selected':''}"><th scope="row"><button data-cp-row="${esc(r.id)}"><strong>${esc(r.displayName||r.name)}</strong><small>${esc(r.summary)}</small>${originBadge(r)}<small>${esc(TYPE_LABEL[r.type])}${r.conflict?' · 同名差异':''}</small></button></th>${agents.map(a=>{const c=coverage(r,a);return `<td>${badge(c.label,c.tone)}</td>`;}).join('')}</tr>`).join('')}</tbody></table>${!visible.length?'<p class="cp-empty">没有符合筛选条件的能力</p>':''}</div>`;
  }
  function sharingView(){
    if(!sharing)return '';
    return `<section class="cp-share" aria-label="补齐共享技能预览"><div><h3>补齐共享技能</h3><p>新增 ${sharing.operations.length} 个入口 · 保留 ${sharing.preserved} 个现有入口${sharing.variants?' · '+sharing.variants+' 个既有差异':''}</p></div><p class="cp-fine">只补本机普通技能，关联完整目录；已有文件和同名版本保留。专用工具、MCP 授权和 App 账号技能需要分别配置。完成后在新会话核对。</p><div class="cp-share-list">${sharing.operations.map(o=>`<div><strong>${esc(o.name)}</strong><code>${esc(o.source)} → ${esc(o.target)}</code></div>`).join('')||'<p>共享目录已补齐，没有需要新增的入口。</p>'}</div><div class="cp-actions">${sharing.operations.length?button(shareBusy?'正在补齐…':'确认补齐 '+sharing.operations.length+' 个入口','data-cp-action="share-apply" '+(shareBusy?'disabled':''),'selected'):''}${button('收起','data-cp-action="share-close" '+(shareBusy?'disabled':''))}</div></section>`;
  }
  function detail(r){
    if(!r)return '<div class="cp-placeholder">'+svg('plugin')+'<h3>探索你的 AI 能力</h3><p>选择左侧条目，查看来源、覆盖范围和状态。</p></div>';
    const sources=r.sources || [];
    const deps = r.accountDependency;
    const accountInfo = deps ? `<div class="cp-sharing-hint"><h4>账号与登录</h4><p>${esc(deps.services.map(id => SERVICES[id]?.name || id).join('、') || (deps.state === 'unknown' ? '账号依赖待核对' : '此工具本身无需额外登录'))}</p>${(deps.services.length || deps.state === 'unknown') && require('../core/distribution').featureEnabled('accounts') ? button('在账号页查看接入状态', 'data-cp-action="accounts"') : ''}<small>本机登记不等于授权有效；共享登录状态在账号页核对。</small></div>` : '';
    return `<div class="cp-detail-head"><span class="cp-glyph ${r.type}">${svg(r.type)}</span>${badge(TYPE_LABEL[r.type] || r.type)}${status(r)}${originBadge(r)}${tab!=='runtime'?marketBadge(r):''}</div><h2>${esc(r.displayName||r.name)}</h2><p class="cp-description">${esc(r.summary || '尚无用途说明')}</p><p class="cp-caption">${esc(r.summarySource||'')}</p>
      ${tab!=='runtime'?marketMcpToggle(r):''}${tab!=='runtime'?`<div class="cp-origin-detail"><strong>${esc(r.origin?.label||'来源待确认')}</strong><p>${esc(r.origin?.evidence||'未提供来源信息')}</p>${noteForm(r)}</div><details class="cp-original"><summary>原始名称与说明</summary><code>${esc(r.name)}</code><p>${esc(r.description||'原条目未提供说明')}</p></details>${r.type==='mcp'?`<div class="cp-sharing-hint"><h4>${esc(mcpSharing(r).title)}</h4><p>${esc(mcpSharing(r).text)}</p><small>此处为共享建议，未向其他 AI 写入连接配置。</small></div>`:''}`:''}
      ${accountInfo}${r.conflict?'<div class="cp-notice warn">同名入口的正文不同。可能是专用适配，请核对后再统一。</div>':''}
      ${tab!=='runtime'?`<h4>AI 覆盖</h4><div class="cp-chips">${r.agents.map(a=>{const c=coverage(r,a);return badge(label(a)+' · '+c.label,c.tone);}).join('')}</div><p class="cp-fine">按本地目录和配置发现；不代表正在运行的会话已加载。</p>${connections(r)}<details class="cp-sources"><summary>来源与配置 · ${sources.length} 处</summary>${sources.map(s=>`<div class="cp-source"><div><strong>${esc(label(s.agent))}</strong>${badge(s.enabled===false?'已禁用':s.missing?'未找到安装记录':'已登记',s.missing?'warn':'')}</div><small>${esc(s.scope==='shared'?'公共技能目录':s.scope==='user'?'用户目录':s.scope==='system'?'系统技能':s.scope==='plugin'?'插件提供':String(s.scope).startsWith('profile:')?'会话账号的配置目录':String(s.scope).startsWith('project:')?'项目级 · '+String(s.scope).slice(8):s.scope)}</small><code>${esc(s.path)}</code>${s.realPath&&s.realPath!==s.path?`<small>指向</small><code>${esc(s.realPath)}</code>`:''}${s.version?`<small>版本 ${esc(s.version)}</small>`:''}${s.transport?`<small>连接方式 ${esc(s.transport)}</small>`:''}</div>`).join('')}</details><div class="cp-next"><h4>如何使用</h4><p>${r.type==='skill'?'在支持此入口的 AI 中描述任务，或明确点名技能。技能正文通常按需读取。':r.type==='mcp'?'在对应客户端完成连接和授权，再到“当前会话”核对连接状态。':'在对应客户端的插件管理中启用；安装与授权分别生效。'}</p>${r.type==='mcp'&&require('../core/distribution').featureEnabled('accounts')?button('查看账号与权限','data-cp-action="accounts"'):''}</div>`:`<div class="cp-notice">${esc(runtime?.note || '当前原生连接报告的能力。')}</div><h4>确认时间</h4><p>${esc(new Date(runtime?.observedAt || Date.now()).toLocaleString())}</p>`}`;
  }
  function render(){
    if(!page)return;
    page.classList.toggle('cp-market-mode',tab==='market');
    if(unified && tab==='unified'){
      page.classList.remove('cp-fit-mode');
      const embedded=page.classList.contains('hw-embedded');
      const header=embedded?'':`<header class="cp-header">${tabs()}<div class="cp-actions">${button('刷新','data-cp-action="refresh" '+(busy?'disabled':''))}${button('返回','data-cp-action="close"')}</div></header>`;
      page.innerHTML=header+(error?'<p role="alert">'+esc(error)+'</p>':'')+unified.view(catalog,page.clientHeight,busy,embedded);
      position();
      return;
    }
    if(tab==='market'){
      page.innerHTML=`<header class="cp-header">${tabs()}<div class="cp-actions">${button(busy?'读取中…':'刷新','data-cp-action="refresh" '+(busy?'disabled':''))}${button('返回','data-cp-action="close"')}</div></header><div class="cp-scroll">${marketView()}</div>`;
      position();
      const list=page.querySelector('.cp-market-list'),row=page.querySelector('.cp-market-row');
      const size=Math.max(1,Math.floor(list.getBoundingClientRect().height/(row?.getBoundingClientRect().height || 56)));
      if(size!==marketPageSize){marketPageSize=size;render();}
      return;
    }
    const visible=rows(),all=catalog?.rows || [],active=visible.find(r=>r.id===selected) || visible[0];
    if(active)selected=active.id;
    const fit=tab!=='coverage';
    page.classList.toggle('cp-fit-mode',fit);
    // 筛选条件变了回到第 1 页；跳转到某条（相关能力）时翻到它所在的页。
    const sig=[tab,type,agent,scope,origin,query,tab==='runtime'?sessionId:''].join('|');
    if(sig!==listSig){listSig=sig;listPage=0;}
    const listPages=Math.max(1,Math.ceil(visible.length/listPageSize));
    if(revealSelected&&active){listPage=Math.floor(visible.indexOf(active)/listPageSize);revealSelected=false;}
    // 还没读到数据（列表暂时为空）时不收页码、不写回本机，读完后回到原页
    const listLoaded=tab==='runtime'?!!runtime:!!catalog;
    if(listLoaded){listPage=clampPage(listPage,listPages);listStore.write({sig:listSig,page:listPage});}
    const pageRows=visible.slice(listPage*listPageSize,(listPage+1)*listPageSize);
    const listPager=`<footer class="cp-list-pager" ${listPages<=1?'data-single="true"':''}>${button('上一页',`data-cp-list-page="-1" ${listPage===0?'disabled':''}`)}<span>第 ${listPage+1} / ${listPages} 页</span>${button('下一页',`data-cp-list-page="1" ${listPage>=listPages-1?'disabled':''}`)}</footer>`;
    const counts=t=>(tab==='runtime'?(runtime?.rows || []):all.filter(isActive)).filter(r=>r.type===t).length;
    const inactiveCounts=new Map();
    if(tab!=='runtime')for(const r of all)if(!isActive(r))inactiveCounts.set(r.type,(inactiveCounts.get(r.type)||0)+1);
    const inactive=t=>inactiveCounts.get(t)||0;
    const oldScroll=page.querySelector('.cp-scroll')?.scrollTop || 0;
    const oldMatrixScroll=page.querySelector('.cp-matrix-wrap')?.scrollLeft || 0;
    const filtersOpen=page.querySelector('.cp-filter-disclosure')?.open || false;
    const foldsOpen=['cp-warnings','cp-help'].filter(c=>page.querySelector('details.'+c)?.open);
    if(page.querySelector('.cp-detail'))openFolds={id:foldOwner,titles:[...page.querySelectorAll('.cp-detail details[open]>summary')].map(s=>s.textContent)};
    page.innerHTML=`<header class="cp-header"><div><div class="cp-eyebrow">AI HUB / CAPABILITIES</div><h1>技能与工具 <span>找到能力，看清每个 AI 的准备情况</span></h1></div><div class="cp-actions">${button('补齐共享技能','data-cp-action="share-preview" '+(shareBusy?'disabled':''))}${button(busy?'读取中…':'刷新','data-cp-action="refresh" '+(busy?'disabled':''))}${button('返回','data-cp-action="close"')}</div></header>
      <div class="cp-scroll"><div class="cp-summary"><div class="cp-summary-intro"><span class="cp-summary-symbol">${svg('plugin')}</span><div><strong>能力中心</strong><p>公共资源，各有专长。<br>从安装来源到会话回执，都有据可查。</p></div></div>${[['skill',counts('skill'),'工作流与专业知识'],['mcp',counts('mcp'),'连接工具与外部服务'],['plugin',counts('plugin'),'成套扩展与集成']].map(([t,n,sub])=>`<button type="button" class="cp-stat" data-cp-type="${t}"><span>${svg(t)}${TYPE_LABEL[t]}</span><strong>${n}</strong><small>${inactive(t)?`${sub} · 另有 ${inactive(t)} 项已停用`:sub}</small></button>`).join('')}</div>
      ${tabs()}
      ${sharingView()}${notice?`<div class="cp-notice" role="status">${esc(notice)}</div>`:''}
      <div class="cp-types" aria-label="能力类型">${[['all','全部'],...Object.entries(TYPE_LABEL).filter(([k])=>tab==='runtime'||['skill','mcp','plugin'].includes(k)||['agent','command'].includes(k)&&all.some(r=>r.type===k))].map(([id,name])=>button(`${id==='all'?'':svg(id)}${esc(name)}`,`data-cp-type="${id}" aria-pressed="${type===id}"`,type===id?'selected':'')).join('')}</div>
      ${tab==='catalog'?`<div class="cp-agents" aria-label="按 AI 筛选">${[['all','全部 AI'],...ALL_AI_KINDS.map(a=>[a,label(a)])].map(([id,name])=>button(`<span class="cp-agent-dot ${id}">${id==='all'?'◈':esc(name.slice(0,1))}</span>${esc(name)}<small>${all.filter(r=>inScope(r)&&(id==='all'||r.agents.includes(id))).length}</small>`,`data-cp-agent="${id}" aria-pressed="${agent===id}"`,agent===id?'selected':'')).join('')}</div>`:
      tab==='runtime'?`<div class="cp-session"><label for="cp-session">查看会话</label><select id="cp-session"><option value="">选择一个已打开的会话</option>${(catalog?.sessions || []).map(s=>`<option value="${esc(s.id)}" ${sessionId===s.id?'selected':''}>${esc(label(s.kind)+' · '+s.title)}</option>`).join('')}</select><span>MCP 档位 <b>${esc(runtime?.profile || '未确认')}</b></span></div>`:''}
      <div class="cp-toolbar"><label class="cp-search"><span aria-hidden="true">⌕</span><input id="cp-search" type="search" placeholder="搜索名称或功能…" aria-label="搜索能力" value="${esc(query)}"></label>${tab!=='runtime'?`<select id="cp-scope" aria-label="范围">${[['active','已启用'],['all','全部（含停用）'],['shared','公共技能'],['conflict','同名差异'],['disabled','禁用 / 待核对']].map(([k,v])=>`<option value="${k}" ${scope===k?'selected':''}>${v}</option>`).join('')}</select>`:''}<span>${visible.length} 项</span></div>
      ${tab!=='runtime'?`<nav class="cp-origins" aria-label="按创建来源筛选">${[['all','全部来源'],...Object.entries(ORIGINS)].map(([id,name])=>button(esc(name),`data-cp-origin="${id}" aria-pressed="${origin===id}"`,origin===id?'selected':'')).join('')}${iconHintHtml('自建与外部导入按来源区分，和是否共享无关')}</nav>`:''}
      ${error?`<div class="cp-notice warn" role="alert">${esc(error)}</div>`:''}${tab!=='runtime'&&catalog?.marketMcpError?`<div class="cp-notice warn" role="alert">${esc(catalog.marketMcpError)}</div>`:''}${busy?'<div class="cp-progress" role="status">正在读取能力信息…</div>':''}
      ${tab==='runtime' && (!sessionId||runtime?.unknown)?`<div class="cp-notice">${esc(runtime?.unknown || '选择已打开的会话查看确认回执。此操作不会创建会话或启动 AI。')}</div>`:''}
      ${tab==='runtime'&&runtime?.note?`<p class="cp-runtime-note">${esc(runtime.note)}</p>`:''}
      ${(tab==='runtime'?runtime?.warnings:catalog?.warnings)?.length?`<details class="cp-warnings"><summary>部分信息未能读取 · ${(tab==='runtime'?runtime.warnings:catalog.warnings).length} 项</summary>${(tab==='runtime'?runtime.warnings:catalog.warnings).map(w=>`<p>${esc(w)}</p>`).join('')}</details>`:''}
      ${tab==='coverage'?matrix(visible):''}<div class="cp-content ${tab==='coverage'?'cp-coverage-detail':''}">${tab==='coverage'?'':`<div class="cp-list" aria-label="能力列表"><div class="cp-list-rows">${visible.length?pageRows.map(r=>`<button type="button" class="cp-row ${r.id===active?.id?'selected':''}" data-cp-row="${esc(r.id)}" aria-pressed="${r.id===active?.id}"><span class="cp-glyph ${r.type}">${svg(r.type)}</span><span class="cp-row-copy"><span class="cp-row-title"><strong>${esc(r.displayName||r.name)}</strong>${originBadge(r)}${tab!=='runtime'?marketBadge(r):''}</span><small class="cp-row-summary">${esc(r.summary || '尚无用途说明')}</small></span><span class="cp-row-meta">${status(r)}${r.conflict?badge('同名差异','warn'):''}<small>${tab==='runtime'?esc(TYPE_LABEL[r.type]):r.agents.map(a=>esc(label(a))).join(' · ')}</small></span></button>`).join(''):`<div class="cp-empty">${svg('skill')}<h3>${busy?'正在发现能力':'这里还没有匹配的能力'}</h3><p>${query?'试试更短的关键词，或切换筛选条件。':tab==='runtime'?'本地登记请在能力库查看；本类会话状态可能未报告。':'此客户端暂未发现对应入口；加载状态仍以会话回执为准。'}</p></div>`}</div>${listPager}</div>`}<aside class="cp-detail" aria-label="能力详情">${detail(active)}</aside></div>
      <details class="cp-help"><summary>技能、连接和插件有什么区别？</summary><p>技能是完成任务的方法和辅助文件；MCP 是 AI 调用工具和服务的连接；插件把相关技能和连接打包在一起。</p><p>能力库展示本机配置，AI 覆盖对比展示入口差异，当前会话展示原生客户端的回执。App 账号技能、云端连接器与本机 CLI 配置不一定同步。安装、启用、连接成功和实际使用是不同状态。</p></details><footer class="cp-footer">本机目录与已打开项目的配置 · 不包含完整云端市场 · 已登记不等于当前会话可用</footer></div>`;
    const advanced=[page.querySelector('.cp-agents'),page.querySelector('.cp-origins')].filter(Boolean);
    if(advanced.length){
      const filters=document.createElement('details');filters.className='cp-filter-disclosure';filters.open=filtersOpen;
      const summary=document.createElement('summary');
      summary.textContent=`筛选 · ${agent==='all'?'全部 AI':label(agent)} · ${origin==='all'?'全部来源':ORIGINS[origin] || origin}`;
      filters.append(summary,...advanced);page.querySelector('.cp-toolbar').after(filters);
    }
    for(const c of foldsOpen){const d=page.querySelector('details.'+c);if(d)d.open=true;}
    if(fit||page.closest?.('#hub-workspace'))compactChrome(inactive);
    page.querySelector('.cp-scroll').scrollTop=oldScroll;
    if(page.querySelector('.cp-matrix-wrap'))page.querySelector('.cp-matrix-wrap').scrollLeft=oldMatrixScroll;
    position();
    if(fit)foldDetail();
    if(tab==='coverage'&&!active)page.querySelector('.cp-coverage-detail').hidden=true;
    restoreDetailOpen();
    fitList();
  }
  // 合并同一筛选动作的统计和按钮，保留来源、停用数量和原有键盘操作。
  function compactChrome(inactive){
    const toolbar=page.querySelector('.cp-toolbar'),types=page.querySelector('.cp-types');
    if(toolbar&&types)toolbar.prepend(types);
    const folds=[page.querySelector('.cp-filter-disclosure'),page.querySelector('.cp-warnings'),page.querySelector('.cp-help')].filter(Boolean);
    if(folds.length){
      const row=document.createElement('div');row.className='cp-fold-row';folds[0].before(row);row.append(...folds);
      const foot=page.querySelector('.cp-footer');if(foot)row.append(foot);
    }
    const head=page.querySelector('.cp-header'),actions=head?.querySelector('.cp-actions'),summary=page.querySelector('.cp-summary');
    if(page.closest?.('#hub-workspace') && actions && summary){
      const nav=page.querySelector('.cp-tabs');
      if((tab==='catalog'||tab==='coverage') && nav && types){
        const disabled=[];
        for(const stat of summary.querySelectorAll('.cp-stat')){
          const target=types.querySelector('[data-cp-type="'+stat.dataset.cpType+'"]');
          if(!target)continue;
          const n=inactive(stat.dataset.cpType);
          if(n)disabled.push(TYPE_LABEL[stat.dataset.cpType]+' '+n+' 项');
          const note=stat.querySelector('small').textContent;
          target.title=note;
          target.setAttribute('aria-description',note);
          target.append(stat.querySelector('strong'));
        }
        if(disabled.length){
          const note=document.createElement('p');
          note.textContent='已停用的项目有'+disabled.join('、')+'。范围选「全部（含停用）」可查看。';
          page.querySelector('.cp-help')?.append(note);
        }
      }
      // R2-2 拍平：外层 #hub-workspace 已直接承载「本机已装能力 / AI 覆盖对比 / 记忆 / 当前会话回执」单层页签，内层不再叠第二层 .cp-tabs 横条；
      // 刷新与补齐共享技能直接并入筛选工具栏右侧，底部常驻机制长说明收进 ⓘ 提示。
      if(nav)nav.hidden=true;
      summary.hidden=true;
      if(toolbar){
        const helpEl=page.querySelector('.cp-help'),footEl=page.querySelector('.cp-footer');
        const tipParts=['技能是完成任务的方法和辅助文件；MCP 是 AI 调用工具和服务的连接；插件把相关技能和连接打包在一起。','本机目录与已打开项目的配置 · 已登记不等于当前会话已加载。'];
        if(helpEl)helpEl.hidden=true;
        if(footEl)footEl.hidden=true;
        const hintWrap=document.createElement('span');
        hintWrap.className='cp-embedded-hint';
        hintWrap.innerHTML=iconHintHtml(tipParts.join('\n'));
        toolbar.append(hintWrap,actions);
      } else {
        summary.hidden=false;
        summary.replaceChildren(actions);
      }
      head.classList.add('cp-header-merged');
    }
  }
  // 右栏详情比栏高时，把带小标题的段落收成点开再看（标题沿用原文），一屏内先看到名称、用途和来源。
  function restoreDetailOpen(){
    const d=page.querySelector('.cp-detail');
    if(d&&openFolds&&openFolds.id===selected)for(const x of d.querySelectorAll('details'))if(openFolds.titles.includes(x.querySelector(':scope>summary')?.textContent))x.open=true;
    foldOwner=selected;
  }
  function foldDetail(){
    const d=page.querySelector('.cp-detail');if(!d||d.scrollHeight<=d.clientHeight+2)return;
    const id=selected;
    const fold=title=>{const box=document.createElement('details');box.className='cp-fold';const sum=document.createElement('summary');sum.textContent=title;box.append(sum);return box;};
    for(const h4 of [...d.querySelectorAll(':scope > h4')]){
      const box=fold(h4.textContent);let n=h4.nextSibling;
      while(n&&!(n.nodeType===1&&(n.tagName==='H4'||n.tagName==='DETAILS'||n.classList?.contains('cp-next')))){const next=n.nextSibling;box.append(n);n=next;}
      h4.replaceWith(box);
    }
    for(const h4 of [...d.querySelectorAll(':scope > div > h4:first-child')]){
      const host=h4.parentElement,box=fold(h4.textContent);h4.remove();box.append(...host.childNodes);host.append(box);
    }
    // 正在编辑（含表单、输入框）的段落和用户刚点开过的段落保持展开，点「编辑」不会看起来没反应。
    for(const box of d.querySelectorAll('details.cp-fold'))if(box.querySelector('form,input,textarea,select'))box.open=true;
  }
  // 量列表区实际高度和最高一行，算每页条数；变了才重绘（窗口变矮、筛选条展开都会触发）。
  let fitQueued=false;
  function fitListSoon(){
    if(fitQueued)return;fitQueued=true;
    (typeof requestAnimationFrame==='function'?requestAnimationFrame:fn=>setTimeout(fn,16))(()=>{fitQueued=false;fitList();});
  }
  function fitList(){
    // 读取中上方多一行进度提示、列表区暂时变矮，不据此改每页条数（否则读完后页码会漂到别的页）
    if(!page||page.hidden||busy||tab==='market'||tab==='coverage')return;
    const box=page.querySelector('.cp-list-rows');if(!box||!box.clientHeight)return;
    const rowsEls=[...box.querySelectorAll('.cp-row')];if(!rowsEls.length)return;
    const size=listFit.next(box.clientHeight,rowsEls.map(el=>el.getBoundingClientRect().height),listSig+'|'+box.clientWidth);
    if(size===listPageSize||fitDepth>=2)return;
    listPage=repage(listPage,listPageSize,size);listPageSize=size;fitDepth++;
    try{render();}finally{fitDepth--;}
  }
  async function refresh(force=false){
    const ticket=++epoch;busy=true;error='';if(tab==='runtime')runtime=null;render();
    try {
      // 非公司公开版不探测公司市场；主导航已有独立「技能」页时资源页也不再重复探测市场分身。
      marketAvailable=false;
      if((!distribution.community||distribution.target==='company') && !hasTopSkillPlaza()){
        const status=await ipcRenderer.invoke('capabilities:market-status').catch(()=>null);
        if(ticket!==epoch||page.hidden)return;
        marketAvailable=status?.ok===true&&status.data?.available===true;
      }
      if(tab==='market'&&!marketAvailable)tab='catalog';
      if(tab==='market'){
        const response=await ipcRenderer.invoke('capabilities:market');
        if(ticket!==epoch||page.hidden)return;
        if(!response?.ok)throw Error(response?.error || '市场读取失败');
        market=response.data;
        if(market?.available!==true){marketAvailable=false;tab='catalog';return refresh(force);}
        return;
      }
      const response=await ipcRenderer.invoke('capabilities:catalog',{refresh:force});
      if(ticket!==epoch||page.hidden)return;
      if(!response?.ok)throw Error(response?.error || '能力目录读取失败');
      catalog=response.data;
      if(tab==='unified'&&unified)await unified.load();
      if(tab==='runtime'&&sessionId){
        const r=await ipcRenderer.invoke('capabilities:runtime',{sessionId});
        if(ticket!==epoch||page.hidden)return;
        if(!r?.ok)throw Error(r?.error || '会话能力读取失败');
        runtime=r.data;
      }
    }catch(e){if(ticket===epoch){error=e.message;runtime=null;}}
    finally {if(ticket===epoch&&!page.hidden){busy=false;render();}}
  }
  async function saveNote(){
    if(!noteEdit||noteBusy)return;
    const input={...noteEdit};noteBusy=true;error='';render();
    try{
      const response=await ipcRenderer.invoke('capabilities:update-note',input);
      if(!response?.ok)throw Error(response?.error||'展示信息保存失败');
      noteEdit=null;notice='简述与来源已保存；原生配置保持不变。';
      if(!page.hidden)await refresh(true);
    }catch(e){error=e.message;}
    finally{noteBusy=false;if(!page.hidden)render();}
  }
  async function share(action){
    if(shareBusy)return;
    shareBusy=true;error='';notice='';render();
    try{
      const r=await ipcRenderer.invoke('capabilities:'+action,action==='share-skills'?{token:sharing?.token}:{});
      if(!r?.ok)throw Error(r?.error || '共享技能操作失败');
      if(action==='sharing-plan')sharing=r.data;
      else {
        sharing=null;
        notice=`已新增 ${r.data.created} 个共享入口。已有入口保持原样，请在新会话核对。记录：${r.data.manifest}`;
        if(r.data.errors.length)notice+=' 部分未完成：'+r.data.errors.map(e=>e.name+'：'+e.error).join('；');
        if(!page.hidden)await refresh(true);
      }
    }catch(e){error=e.message;sharing=null;}
    finally{shareBusy=false;if(!page.hidden)render();}
  }
  function close(){if(!page)return;page.hidden=true;epoch++;busy=false;document.body.classList.remove('capabilities-open');document.getElementById('btn-rail-capabilities')?.setAttribute('aria-expanded','false');window.hubWorkspaces?.panelClosed('capabilities');}
  async function open(options = {}){
    marketAvailable=false;
    if(tab==='market')tab='catalog';
    if (['runtime','catalog','coverage','market'].includes(options.tab) || (unified && options.tab==='unified')) {
      tab = options.tab; runtime = null; sessionId = getActiveSessionId() || ''; selected = '';
    } else if (tab === 'runtime') { tab = 'catalog'; runtime = null; }
    if(!page){
      page=document.createElement('section');page.id='capability-page';page.className='cp-page';page.setAttribute('aria-label','技能与工具');document.body.appendChild(page);
      // 嵌入资源页和调整窗口都会改变列表高度，按真实容器重新分页。
      if(window.ResizeObserver)new window.ResizeObserver(()=>{if((tab==='market'||tab==='unified')&&!page.hidden)render();else fitListSoon();}).observe(page);
      if(unified)page.addEventListener('input',e=>{if(tab==='unified')unified.input(e.target);});
      // 展开筛选、说明等折叠条会挤占列表区，重算每页条数。
      page.addEventListener('toggle',()=>fitListSoon(),true);
      page.addEventListener('click',e=>{
        const b=e.target.closest('button');if(!b)return;
        if(tab==='unified'&&unified?.click(b))return;
        if(b.dataset.cpInstall){void installMarket(b.dataset.cpInstall);return;}
        if(b.dataset.cpMcpToggle){void toggleMarketMcp(b.dataset.cpMcpToggle,b.getAttribute('aria-checked')!=='true');return;}
        if(b.dataset.cpAction==='market-by-id'){byIdOpen=!byIdOpen;render();if(byIdOpen)page.querySelector('#cp-market-id')?.focus();return;}
        if(b.dataset.cpAction==='market-browse'){void browseMarket();return;}
        if(b.dataset.cpMarketPage){marketPage+=Number(b.dataset.cpMarketPage);render();return;}
        if(b.dataset.cpListPage){listPage+=Number(b.dataset.cpListPage);render();return;}
        if(b.dataset.cpAction==='close'){close();document.getElementById('btn-rail-capabilities')?.focus();return;}
        if(b.dataset.cpAction==='refresh'){runtime=null;void refresh(true);return;}
        if(b.dataset.cpAction==='share-preview'){void share('sharing-plan');return;}
        if(b.dataset.cpAction==='share-apply'){void share('share-skills');return;}
        if(b.dataset.cpAction==='share-close'){sharing=null;render();return;}
        if(b.dataset.cpAction==='accounts'){close();document.getElementById('btn-rail-accounts')?.click();return;}
        if(b.dataset.cpRelated){tab='catalog';type='all';agent='all';scope='all';origin='all';noteEdit=null;query='';selected=b.dataset.cpRelated;revealSelected=true;render();return;}
        if(b.dataset.cpTab){tab=b.dataset.cpTab;origin='all';noteEdit=null;type='all';query='';scope='active';selected='';runtime=null;sessionId=getActiveSessionId() || catalog?.sessions[0]?.id || '';void refresh();return;}
        if(b.dataset.cpAction==='note-edit'){const r=rows().find(r=>r.id===selected);if(r)noteEdit={id:r.id,summary:r.note?.summary||'',origin:r.note?.origin||'auto'};render();return;}
        if(b.dataset.cpAction==='note-cancel'){noteEdit=null;render();return;}
        if(b.dataset.cpOrigin){origin=b.dataset.cpOrigin;selected='';noteEdit=null;render();return;}
        if(b.dataset.cpAgent){agent=b.dataset.cpAgent;selected='';render();return;}
        if(b.dataset.cpType){type=b.dataset.cpType;selected='';render();return;}
        if(b.dataset.cpRow){noteEdit=null;selected=b.dataset.cpRow;const scroll=page.querySelector('.cp-scroll').scrollTop;render();page.querySelector('.cp-scroll').scrollTop=scroll;page.querySelector(`[data-cp-row="${CSS.escape(selected)}"]`)?.focus({preventScroll:true});}
      });
      page.addEventListener('submit',e=>{if(e.target.id==='cp-market-id-form'){e.preventDefault();void installByIdMarket();return;}if(e.target.id==='cp-note-form'){e.preventDefault();void saveNote();}});
      page.addEventListener('input',e=>{if(e.target.id==='cp-market-id'){byIdValue=e.target.value;byIdResult=null;return;}if(e.target.id==='cp-market-search'){marketQuery=e.target.value;marketPage=0;render();page.querySelector('#cp-market-search').focus({preventScroll:true});return;}if(e.target.id==='cp-note-summary'&&noteEdit){noteEdit.summary=e.target.value;return;}if(e.target.id==='cp-search'){const pos=e.target.selectionStart;query=e.target.value;render();const input=page.querySelector('#cp-search');input.focus({preventScroll:true});input.setSelectionRange(pos,pos);}});
      page.addEventListener('change',e=>{if(e.target.id==='cp-market-id-type'){byIdType=e.target.value;byIdResult=null;return;}if(e.target.id==='cp-market-type'){marketType=e.target.value;marketPage=0;render();return;}if(e.target.id==='cp-note-origin'&&noteEdit){noteEdit.origin=e.target.value;return;}if(e.target.id==='cp-type')type=e.target.value;else if(e.target.id==='cp-scope')scope=e.target.value;else if(e.target.id==='cp-session'){sessionId=e.target.value;runtime=null;void refresh();return;}else return;selected='';render();});
    }
    page.hidden=false;document.body.classList.add('capabilities-open');document.getElementById('btn-rail-capabilities')?.setAttribute('aria-expanded','true');
    await refresh();
  }
  document.addEventListener('click',e=>{if(e.target.closest('[data-action="open-capabilities"]')){if(page&&!page.hidden)close();else void open();}else if(e.target.closest('#scene-rail button')&&page&&!page.hidden&&!page.classList.contains('hw-embedded'))close();}); // 嵌在「资源」页里时换不换页由 hub-workspaces.js 决定（#2987）
  const layerTookEscape=require('./escape-layer').watchEscapeLayers(document); // 关设置、主题浮层的那一下 Esc 不顺带关本页
  document.addEventListener('keydown',e=>{if(e.key==='Escape'&&page&&!page.hidden&&!layerTookEscape()){close();document.getElementById('btn-rail-capabilities')?.focus();}});
  window.addEventListener('resize',()=>{position();if(tab==='market'&&page&&!page.hidden)render();else fitListSoon();});
  ipcRenderer.on('session-closed',(_event,event)=>{if(page&&!page.hidden&&event?.sessionId===sessionId){runtime=null;epoch++;busy=false;error='会话已关闭，原生加载回执已失效。';render();}});
  ipcRenderer.on('session-updated',(_event,{session}={})=>{
    if(!page||page.hidden||!runtime||session?.id!==sessionId)return;
    const state=session.nativeRuntime;
    if(state&&(state.epoch!==runtime.epoch||state.connection!=='connected')){
      runtime=null;epoch++;busy=false;error='会话连接已变化，请刷新以读取当前回执。';render();
    }
  });
  return {open,close,hasUnifiedTools:!!unified};
}
module.exports={createCapabilityPanel,marketSourceHint};
