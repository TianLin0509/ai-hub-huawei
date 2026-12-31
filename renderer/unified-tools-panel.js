'use strict';

const platforms=[['codeagent','CodeAgent'],['claude','Claude'],['codex','Codex'],['dsh','DSH']];
const labels=Object.fromEntries(platforms);
const key=name=>name.trim().toLowerCase();

function grouped(preview,catalog){
  const byName=new Map();
  for(const item of preview?.rows||[]){
    const id=key(item.name);
    if(!byName.has(id))byName.set(id,[]);
    byName.get(id).push(item);
  }
  const rows=[];
  for(const options of byName.values()){
    const item=options.find(r=>!r.conflict&&r.agents.length)||options.find(r=>!r.conflict&&!r.reason)||options[0];
    rows.push({...item,options,type:'工具'});
  }
  for(const row of catalog?.rows||[]){
    if(row.type!=='skill' || !row.agents?.length)continue;
    rows.push({name:row.name,type:'技能',description:row.summary||row.description,
      agents:row.agents.map(a=>a==='deepseek-acp'?'dsh':a),id:row.id});
  }
  return rows.sort((a,b)=>Number(!!b.reason)-Number(!!a.reason));
}

function createUnifiedPanel({esc,ipcRenderer,render,active,openMarket,openSkill}){
  let preview=null,rows=[],busy=false,error='',category='全部',query='',page=0,generation=0;
  let pendingImport=null,enabled=true,repair=null,selectedCredential=null,target='dsh';
  const choose=new Map();
  async function load(){
    const id=++generation;
    preview=null;pendingImport=null;
    const state=await ipcRenderer.invoke('capabilities:unified-status');
    if(id!==generation)return;
    if(!state?.ok)throw Error(state?.error||'读取设置失败');
    enabled=state.data.enabled!==false;
    if(!enabled){error='';return;}
    const result=await ipcRenderer.invoke('capabilities:unified-mcp-preview');
    if(id!==generation)return;
    if(!result?.ok){preview=null;throw Error(result?.error||'读取工具失败');}
    preview=result.data;
    error='';
  }
  async function toggle(){
    if(busy)return;
    busy=true;error='';render();
    try{
      const result=await ipcRenderer.invoke('capabilities:unified-toggle',{enabled:!enabled});
      if(!result?.ok)throw Error(result?.error||'保存失败，请重试');
      enabled=result.data.enabled;
      await load();
    }catch(e){error=e.message;}
    finally{busy=false;if(active())render();}
  }
  function candidates(source,agent=target){
    return rows.filter(r=>r.type==='工具'&&r.options.length===1&&r.source===source&&!r.reason&&!r.assigned&&!r.agents.includes(agent));
  }
  async function save(agent,changes){
    if(busy||!changes.length)return;
    busy=true;error='';
    const id=++generation;
    render();
    try{
      const result=await ipcRenderer.invoke('capabilities:unified-mcp-dsh',{agent,changes});
      if(id!==generation)return;
      if(!result?.ok)throw Error(result?.error||'保存失败，请重试');
      preview=result.data;
    }catch(e){if(id===generation)error=e.message;}
    finally{busy=false;if(active())render();}
  }
  async function fill(row,field,clearButton){
    if(busy||!field)return;
    const selected=field.closest?.('.ut-repair')?.querySelector('[data-ut-credential]')?.value||row?.missing?.id||row?.credentials?.[0]?.id;
    if(!selected)return;
    if(clearButton){
      if(!row.credentials?.some(f=>f.id===selected&&f.saved))return;
      if(clearButton.dataset.confirmId!==selected){
        clearButton.dataset.confirmId=selected;
        clearButton.textContent='确认清除本机凭据';
        return;
      }
    }else if(!field.value.trim()){field.focus();return;}
    const request={source:row.source,name:row.name,id:selected,...(clearButton?{clear:true}:{value:field.value})};
    const fallback=clearButton?'清除失败，请刷新后重试':'保存失败，请刷新后重试';
    field.value='';
    busy=true;error='';
    const id=++generation;
    render();
    try{
      const result=await ipcRenderer.invoke('capabilities:unified-mcp-credential',request);
      if(id!==generation)return;
      if(!result?.ok){
        const safe=['工具配置已变化，请刷新后重试','无法清除凭据，请检查本机文件权限','无法加密保存，请检查输入和系统密钥存储'];
        error=safe.includes(result?.error)?result.error:fallback;
        return;
      }
      preview=result.data;
      selectedCredential=null;
      if(!preview.rows.some(r=>r.source===row.source&&r.name===row.name&&r.missing))repair=null;
    }catch{if(id===generation)error=fallback;}
    finally{request.value='';busy=false;if(active())render();}
  }
  function view(catalog,height,loading,embedded=false){
    const refresh=embedded?'<button class="cp-button" data-cp-action="refresh" '+(busy||loading?'disabled':'')+'>刷新</button>':'';
    const switchButton='<button class="cp-button" data-ut-toggle role="switch" aria-checked="'+enabled+
      '" title="新建会话时生效" '+(busy||loading?'disabled':'')+'>统一入口 '+(enabled?'开':'关')+'</button>';
    if(!enabled)return '<section class="ut-panel"><div class="ut-head"><h2>我装的</h2>'+refresh+switchButton+
      '<span role="status">'+esc(error||(busy?'正在保存…':'新会话使用各自的原有配置'))+'</span></div></section>';
    rows=grouped(preview,catalog).map(r=>{
      const selected=r.options?.find(o=>o.source===choose.get(key(r.name))&&!o.conflict);
      return selected?{...selected,options:r.options,type:r.type}:r;
    });
    const filtered=rows.filter(r=>(category==='全部'||r.type===category) &&
      (r.name+' '+(r.description||'')+' '+(labels[r.source]||'')).toLowerCase().includes(query.trim().toLowerCase()));
    const size=Math.max(1,Math.floor((height-260-(pendingImport?42:0))/60));
    const pages=Math.max(1,Math.ceil(filtered.length/size));
    page=Math.max(0,Math.min(page,pages-1));
    const locked=busy||loading;
    const sources=['dsh','claude','codex'];
    const destinations=['dsh','codex','claude'].filter(id=>sources.some(s=>candidates(s,id).length));
    if(!destinations.includes(target))target=destinations[0]||'dsh';
    const imports=sources.filter(id=>candidates(id).length);
    const body=filtered.slice(page*size,(page+1)*size).map(row=>{
      const i=rows.indexOf(row);
      const options=row.options||[];
      const source=options.length>1?
        '<select aria-label="选择来源" data-ut-source="'+i+'" '+(locked?'disabled':'')+'>'+options.map(o=>
          '<option value="'+o.source+'" '+(o.source===row.source?'selected ':'')+(o.conflict?'disabled':'')+'>'+labels[o.source]+'</option>').join('')+'</select>':
        esc(row.description||labels[row.source]||'');
      const buttons=platforms.map(([id,label])=>{
        const on=row.agents.includes(id) && !row.reason;
        const supported=row.type==='工具'&&['dsh','codex','claude'].includes(id);
        const help=row.reason||(!supported?(row.type==='技能'?'在技能详情查看安装范围':'暂不支持在此处修改'):
          '下一条消息生效');
        return '<button class="cp-button '+(on?'selected':'')+'" aria-label="'+esc(row.name+' · '+label)+'" title="'+esc(help)+'" aria-pressed="'+!!on+
          '" data-ut-agent="'+id+'" data-ut-row="'+i+'" '+(!supported||locked||!!row.reason?'disabled':'')+'>'+label+'</button>';
      }).join('');
      const hint=row.reason==='原配置已停用'?'请在 '+labels[row.source]+' 中启用此工具，再点刷新。':
        '请检查 '+labels[row.source]+' 中的连接方式和工具限制。支持本地命令和 Streamable HTTP。';
      const fields=row.credentials||(row.missing?[row.missing]:[]);
      const current=fields.find(f=>f.id===selectedCredential)||fields.find(f=>f.id===row.missing?.id)||fields[0];
      const fieldLabel=fields.length>1?'<select data-ut-credential aria-label="选择凭据" '+(locked?'disabled':'')+'>'+fields.map(f=>
        '<option value="'+esc(f.id)+'" '+(f===current?'selected':'')+'>'+esc(f.label)+'</option>').join('')+'</select>':esc(fields[0]?.label||'');
      const repairBody=fields.length?
        '<label>'+fieldLabel+' <input type="password" data-ut-secret maxlength="8192" autocomplete="off" spellcheck="false" placeholder="仅加密保存在本机"></label>'+
        '<button class="cp-button" data-ut-fill="'+i+'" '+(locked||row.conflict?'disabled':'')+'>保存凭据</button>'+
        (fields.some(f=>f.saved)?'<button class="cp-button" data-ut-clear="'+i+'" '+(locked||row.conflict||!current?.saved?'disabled':'')+'>清除凭据</button>':''):
        esc(hint)+'<button class="cp-button" data-cp-action="refresh">刷新</button>';
      const warning=row.reason||row.notice;
      const detail=(row.notice&&!row.reason&&options.length>1?'<small>'+source+'</small>':'')+(warning?'<small class="ut-warning" title="'+esc(warning)+'">'+esc(warning)+'</small>':
        '<small>'+source+'</small>');
      return '<div class="ut-row"><div><b title="'+esc(row.name)+'">'+esc(row.name)+'</b>'+detail+'</div><span>'+row.type+
        '</span><div class="ut-agents">'+buttons+'</div><span class="ut-end">'+(row.reason?
          '<button class="cp-button selected" data-ut-repair="'+i+'" aria-expanded="'+(repair===row.name)+'">'+(repair===row.name?'收起':'修复')+'</button>':
          fields.length?'<button class="cp-button" data-ut-repair="'+i+'" aria-expanded="'+(repair===row.name)+'">'+(repair===row.name?'收起':'更换凭据')+'</button>':
          row.id?'<button class="cp-button" data-ut-detail="'+i+'">详情</button>':'')+'</span></div>'+
        ((row.reason||fields.length)&&repair===row.name?'<div class="ut-repair">'+(options.length>1&&row.reason?source:'')+repairBody+'</div>':'');
    }).join('');
    return '<section class="ut-panel"><div class="ut-head"><h2>我装的</h2><input type="search" id="ut-search" placeholder="搜名称、用途" value="'+esc(query)+'">'+
      '<span role="status">'+esc(error||(busy?'正在保存…':loading?'正在读取…':preview?.issues?.length?'部分配置无法读取，请检查原配置':''))+'</span>'+
      refresh+(imports.length?'<button class="cp-button" data-ut-import '+(locked?'disabled':'')+'>从已有配置导入</button>':'')+
      switchButton+'<button class="cp-button" data-ut-market>去市场添加</button></div>'+
      (pendingImport&&imports.length?'<div class="ut-head"><label>导入到 <select data-ut-target>'+
        destinations.map(id=>'<option value="'+id+'" '+(id===target?'selected':'')+'>'+labels[id]+'</option>').join('')+
        '</select></label>'+imports.map(id=>'<button class="cp-button" data-ut-batch="'+id+'" '+(locked?'disabled':'')+'>'+
        '从 '+labels[id]+' 导入 '+candidates(id).length+' 个</button>').join('')+
        (rows.some(r=>r.options?.length>1)?'<small>同名工具请逐个选择来源</small>':'')+'</div>':'')+
      '<div class="ut-main"><nav>'+
      ['全部','工具','技能'].map(k=>'<button class="cp-button '+(category===k?'selected':'')+'" aria-pressed="'+(category===k)+'" data-ut-kind="'+k+'">'+k+' <span>'+
        rows.filter(r=>k==='全部'||r.type===k).length+'</span></button>').join('')+
      '</nav><div class="ut-table"><div class="ut-row ut-label"><span>名称</span><span>类型</span><span>给谁用</span><span></span></div>'+
      (body||(!loading?'<p>没有找到，换个词试试</p>':''))+'</div></div>'+
      (pages>1?'<footer class="cp-list-pager"><button class="cp-button" data-ut-step="-1" '+(!page?'disabled':'')+'>上一页</button>第 '+(page+1)+' / '+pages+' 页<button class="cp-button" data-ut-step="1" '+(page+1>=pages?'disabled':'')+'>下一页</button></footer>':'')+'</section>';
  }
  function click(b){
    const d=b.dataset;
    if(d.utFill!==undefined)void fill(rows[d.utFill],b.closest('.ut-repair')?.querySelector('[data-ut-secret]'));
    else if(d.utClear!==undefined)void fill(rows[d.utClear],b.closest('.ut-repair')?.querySelector('[data-ut-secret]'),b);
    else if(d.utToggle!==undefined)void toggle();
    else if(d.utKind){category=d.utKind;page=0;render();}
    else if(d.utStep){page+=Number(d.utStep);render();}
    else if(d.utImport!==undefined){pendingImport=!pendingImport;render();}
    else if(d.utBatch){
      pendingImport=false;
      void save(target,candidates(d.utBatch).map(({source,name})=>({source,name,enabled:true})));
    }
    else if(d.utMarket!==undefined)openMarket();
    else if(d.utRepair!==undefined){
      const row=rows[d.utRepair];
      selectedCredential=null;
      repair=repair===row.name?null:row.name;render();
    }
    else if(d.utDetail!==undefined)openSkill(rows[d.utDetail].id);
    else if(d.utAgent){
      const row=rows[d.utRow];
      void save(d.utAgent,[{name:row.name,source:row.source,enabled:!row.agents.includes(d.utAgent)}]);
    }else return false;
    return true;
  }
  function input(el){
    if(el.dataset?.utCredential!==undefined){
      selectedCredential=el.value;
      const field=el.closest('.ut-repair')?.querySelector('[data-ut-secret]');
      if(field)field.value='';
      const clear=el.closest('.ut-repair')?.querySelector('[data-ut-clear]');
      if(clear){
        delete clear.dataset.confirmId;
        clear.textContent='清除凭据';
        const row=rows[clear.dataset.utClear];
        clear.disabled=busy||!!row?.conflict||!row?.credentials?.some(f=>f.id===el.value&&f.saved);
      }
    }
    if(el.id==='ut-search'){
      const pos=el.selectionStart;
      query=el.value;page=0;render();
      const field=el.ownerDocument.getElementById('ut-search');
      field?.focus({preventScroll:true});field?.setSelectionRange(pos,pos);
    }else if(el.dataset.utTarget!==undefined){
      target=el.value;render();
    }else if(el.dataset.utSource!==undefined){
      choose.set(key(rows[el.dataset.utSource].name),el.value);render();
    }
  }
  return {load,view,click,input};
}
module.exports={createUnifiedPanel,grouped};
