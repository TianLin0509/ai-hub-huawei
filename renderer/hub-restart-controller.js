'use strict';

// 重启并续作的进度（2026-12-07）：
// 右下角只有一行——「正在恢复 8 个会话 · 已恢复 5」，全部恢复好就自己消失；
// 只有失败或要你核对的会话才逐条列在这一行下面，每条带「重试」或「打开」。一个 ×（焦点在里面时 ESC 同效），不遮罩、不抢焦点。
// 不可恢复的会话（unsupported，如 PowerShell）不算「要你看一眼」：重启细条照常在恢复完后自己消失（2026-12-07 复审）。
const NEEDS_LOOK = ['error', 'uncertain', 'waiting', 'failed'];
const DONE_OK = ['restored', 'continued', 'completed', 'waiting', 'uncertain'];

function createHubRestartController({document,ipcRenderer,flush,getView,restoreView,openSession=null}) {
  const button=document.getElementById('btn-hub-restart');
  const panel=document.createElement('section');panel.id='hub-restart-panel';panel.className='hub-restart-strip';panel.hidden=true;
  panel.setAttribute('aria-live','polite');panel.setAttribute('role','status');
  const row=document.createElement('div');row.className='hub-restart-row';
  const dot=document.createElement('span');dot.className='hub-restart-dot';dot.setAttribute('aria-hidden','true');
  const summary=document.createElement('span');summary.className='hub-restart-text';
  // 不对其它界面设 inert 全屏锁；右下角非阻塞，任何阶段都能 × 关掉。
  const dismiss=document.createElement('button');dismiss.type='button';dismiss.className='hub-restart-x';dismiss.textContent='×';
  dismiss.title='关闭';dismiss.setAttribute('aria-label','关闭重启进度');
  const list=document.createElement('ul');list.className='hub-restart-failures';list.hidden=true;
  row.append(dot,summary,dismiss);panel.append(row,list);document.body.append(panel);
  let busy=false, current=null, autoHideTimer=null;
  let dismissedPlan=null;
  const planKey=plan=>plan?(plan.id||plan.createdAt||plan.startedAt||'current'):null;
  const hide=()=>{panel.hidden=true;dismissedPlan=planKey(current);if(autoHideTimer){clearTimeout(autoHideTimer);autoHideTimer=null;}};
  dismiss.onclick=hide;
  panel.addEventListener('keydown',event=>{if(event.key==='Escape'&&!event.isComposing){event.stopPropagation();hide();}});
  function render(plan) {
    if (!plan) return;
    current=plan;list.replaceChildren();
    // 审查 P2-8：× 过的这次重启，后续进度推送不再把它顶出来；有失败/待核对时仍可从重启按钮再看。
    const wasDismissed=dismissedPlan!=null && dismissedPlan===planKey(plan);
    panel.hidden=wasDismissed;
    if(autoHideTimer){clearTimeout(autoHideTimer);autoHideTimer=null;}
    const sessions=plan.sessions || [];
    const rows=[...sessions.map(s=>({...s,isSession:true})),...(plan.groups || []).map(g=>({...g,title:g.title || '群聊 '+String(g.id||'').slice(0,8)}))];
    const restored=sessions.filter(s=>DONE_OK.includes(s.status)).length;
    const continued=rows.filter(s=>s.status==='continued').length;
    const failures=rows.filter(r=>NEEDS_LOOK.includes(r.status));
    const done=plan.phase==='done';
    let text;
    if (plan.error) text=(plan.phase==='failed'?'重启没有完成：':'')+plan.error;
    else if (plan.phase==='preparing' || plan.phase==='ready') text='正在保存工作现场，新版启动后自动继续';
    // 整句模板（英文界面按整句匹配词典，第 3 轮复核）。
    else if (!done) text=continued?`正在恢复 ${sessions.length} 个会话 · 已恢复 ${restored} · 已续作 ${continued}`:`正在恢复 ${sessions.length} 个会话 · 已恢复 ${restored}`;
    else if (failures.length) text=`恢复完成 · ${failures.length} 项需要你看一眼`;
    else text=continued?`已恢复 ${sessions.length} 个会话 · ${continued} 项已续作`:`已恢复 ${sessions.length} 个会话`;
    summary.textContent=text;summary.title=text;
    panel.dataset.tone=plan.error || (done && failures.length) ? 'warn' : done ? 'ok' : 'busy';
    // 只列失败或要你核对的：名字 · 原因 · 「重试」（恢复出错）或「打开」（会话已在，去核对）。
    for (const item of failures) {
      const li=document.createElement('li'),label=document.createElement('span');
      label.className='hub-restart-fail-text';
      label.textContent=(item.title || item.id)+' · '+(item.message || '待核对');label.title=label.textContent;li.append(label);
      if (item.status==='error') {
        const retry=document.createElement('button');retry.textContent='重试';retry.type='button';
        // 主进程拒绝（另一项正在重试、该项已不是失败）回 {ok:false,message}，不是进度计划：
        // 原样保留摘要和失败列表，只在这一行写原因（Issue #1077）。
        retry.onclick=async()=>{retry.disabled=true;retry.textContent='重试中…';try {const result=await ipcRenderer.invoke('hub-restart:retry',item.id);
            if(result && result.ok===false){label.textContent=(item.title || item.id)+' · '+(result.message || '重试没有开始');label.title=label.textContent;}
            else render(result);}
          catch(error){summary.textContent=error.message;}finally{retry.disabled=false;retry.textContent='重试';}};
        li.append(retry);
      } else if (item.isSession && typeof openSession==='function') {
        const open=document.createElement('button');open.textContent='打开';open.type='button';
        // 还没加载进内存的会话也能打开（renderer 的 openSessionById 会回查）；打不开就在这一行写原因。
        open.onclick=async()=>{open.disabled=true;try{await openSession(item.id);}catch(error){label.textContent=(item.title || item.id)+' · 打不开：'+(error && error.message || '原因未知');label.title=label.textContent;}finally{open.disabled=false;}};
        li.append(open);
      }
      list.append(li);
    }
    list.hidden=!failures.length;
    // 恢复完成且没有需要处理的：一会儿自己消失。
    const needsLook=!!plan.error || failures.length>0;
    if(done && !needsLook)autoHideTimer=setTimeout(hide,4000);
    // 审查复核：× 过之后不再弹回；恢复结束仍有待核对项时，只给一张可关的角落提示，点「查看」再展开。
    if(done && needsLook && wasDismissed){
      try{require('./ui-feedback').showHubNotice({document,key:'hub-restart-review',timeoutMs:0,
        text:`重启恢复有 ${failures.length || 1} 项需要你看一眼`,
        actions:[{label:'查看',onClick:()=>{dismissedPlan=null;panel.hidden=false;}}]});}catch{}
    }
  }
  ipcRenderer.on('hub-restart:progress',(_e,plan)=>render(plan));
  button?.addEventListener('click',async()=>{
    if(busy)return;
    busy=true;button.disabled=true;
    render({id:'local-'+Date.now(),phase:'preparing'});
    try {
      const view=getView();await flush();
      const result=await ipcRenderer.invoke('hub-restart:request',view);
      if(!result?.ok)throw new Error(result?.message || '重启失败');
    } catch(error) {render({phase:'failed',error:error.message});}
    finally {busy=false;button.disabled=false;}
  });
  return {async restore(){
    try {
      const plan=await ipcRenderer.invoke('hub-restart:restore');
      if(plan){render(plan);if(plan.phase==='done' && plan.view)await restoreView(plan.view);}
    }catch(error){render({phase:'failed',error:error.message});}
  },get current(){return current;}};
}
module.exports={createHubRestartController};
