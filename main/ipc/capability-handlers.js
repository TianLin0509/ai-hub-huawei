'use strict';
function registerCapabilityIpc(ipcMain,service) {
  const handle=(name,fn)=>ipcMain.handle('capabilities:'+name,async(_event,request={})=>{
    try {return {ok:true,data:await fn(request || {})};}
    catch(error){return {ok:false,error:error.message};}
  });
  handle('catalog',r=>service.catalog(r.refresh===true));
  handle('market-status',()=>service.market.status());
  handle('market',()=>service.market.list());
  handle('market-install',r=>service.market.install(r.id));
  handle('market-install-by-id',r=>service.market.installById(r));
  handle('update-note',r=>service.updateNote(r));
  handle('market-mcp-toggle',r=>service.setMarketMcpEnabled(r));
  handle('unified-mcp-preview',()=>service.unifiedMcpPreview());
  handle('unified-mcp-credential',r=>service.fillMcpCredential(r));
  handle('unified-status',()=>({enabled:service.unifiedToolsEnabled()}));
  handle('unified-toggle',r=>service.setUnifiedToolsEnabled(r.enabled));
  handle('unified-mcp-dsh',r=>service.assignDshMcp(r));
  handle('sharing-plan',()=>service.sharingPlan());
  handle('share-skills',r=>{if(typeof r.token!=='string')throw Error('请先预览补齐计划');return service.shareSkills(r.token);});
  handle('runtime',r=>{if(typeof r.sessionId!=='string')throw Error('请选择会话');return service.runtime(r.sessionId);});
}
module.exports={registerCapabilityIpc};
