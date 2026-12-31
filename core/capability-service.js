'use strict';
const path = require('node:path');
const os = require('node:os');
const { Worker } = require('node:worker_threads');
const fs = require('node:fs');
const {randomUUID,createHash} = require('node:crypto');
const {planSharing,applySharing} = require('../scripts/share-agent-skills');
const {validateNote,saveNote}=require('./capability-notes');
class CapabilityService {
  constructor({sessionManager, dataDir, homeDir = process.env.CLAUDE_HUB_HOME_DIR || os.homedir()}) {
    Object.assign(this,{sessionManager,dataDir,homeDir});
    this.cache=null; this.pending=null; this.catalogGeneration=0;
    const { CodeAgentMarket } = require('./codeagent-market');
    const config = () => ({ ...require('./codeagent-config').resolveCodeAgentConfig(), configDir: this.codeagentConfigDir() });
    this.market = new CodeAgentMarket({ config,
      available: () => {
        const edition = require('./distribution');
        return (!edition.community || edition.target === 'company') && edition.kindAllowed('codeagent')
          && !!require('./codeagent-config').commandFile(config().command);
      },
      catalog: () => this.catalog(true),
      invalidate: () => { this.cache = null; this.catalogGeneration++; },
    });
  }
  // CodeAgent 的配置目录跟启动 CLI 用的同一个（AI_HUB_CODEAGENT_CONFIG_DIR 或 Hub 设置；Hub 继承来的 CODEAGENT3_CONFIG_DIR 只在注册表里也这样设且不在号池时才用；默认 ~/.cac）。
  // 没有另外指定时跟着本服务的 home 走（隔离实例和测试用 CLAUDE_HUB_HOME_DIR，不读真实 ~/.cac）。
  codeagentConfigDir() {
    const fallback=path.join(this.homeDir,'.cac');
    try {
      const env=process.env, dir=require('./codeagent-config').resolveCodeAgentConfig(env).configDir;
      const implicit=path.join(env.USERPROFILE || env.HOME || os.homedir(),'.cac');
      return path.resolve(dir).toLowerCase()===path.resolve(implicit).toLowerCase() ? fallback : dir;
    } catch { return fallback; }
  }
  sessions() {
    return this.sessionManager.getAllSessions().map(s=>({id:s.id,title:s.title || s.name || s.id,kind:s.kind,
      backend:s.runtimeBackend || 'pty',profile:s.mcpProfile || '未记录',cwd:s.cwd}));
  }
  async updateNote(input){
    const note=validateNote(input);
    const catalog=await this.catalog();
    if(!catalog.rows.some(r=>r.id===input.id))throw Error('条目已不在能力库，请刷新后重试');
    await saveNote(this.dataDir,input.id,note);
    this.cache=null;this.catalogGeneration++;
    return {id:input.id};
  }
  sharingFingerprint(plan) {
    return createHash('sha256').update(JSON.stringify({operations:plan.operations,existing:plan.existing,
      bodies:plan.operations.map(o=>createHash('sha256').update(fs.readFileSync(path.join(o.source,'SKILL.md'))).digest('hex'))})).digest('hex');
  }
  sharingPlan() {
    if(this.sharingBusy)throw Error('补齐正在进行，请等待结果');
    const plan=planSharing(this.homeDir), token=randomUUID();
    this.sharePreview={token,at:Date.now(),fingerprint:this.sharingFingerprint(plan)};
    return {token,operations:plan.operations,preserved:plan.existing.length,
      variants:plan.existing.filter(e=>e.disposition==='existing-preserved').length};
  }
  async shareSkills(token) {
    if(this.sharingBusy)throw Error('补齐正在进行，请等待结果');
    const preview=this.sharePreview;this.sharePreview=null;
    if(!preview || token!==preview.token || Date.now()-preview.at>300000)throw Error('补齐预览已过期，请重新预览');
    const plan=planSharing(this.homeDir);
    if(this.sharingFingerprint(plan)!==preview.fingerprint)throw Error('技能目录已变化，请重新预览后补齐');
    const manifest=path.join(this.dataDir,'capability-sharing',Date.now()+'-'+randomUUID()+'.json');
    this.sharingBusy=true;this.catalogGeneration++;
    try{
      const report=await applySharing(plan,manifest);this.cache=null;
      return {created:report.created.length,errors:report.errors.map(e=>({name:e.name,error:e.error})),manifest};
    }finally{this.sharingBusy=false;this.cache=null;this.catalogGeneration++;}
  }
  async catalog(refresh=false) {
    const projects=this.sessionManager.getAllSessions().map(s=>({cwd:s.cwd,kind:s.kind?.replace(/-resume$/,''),
      profileHome:s.codexRuntimeHome || (s.codexSessionsRoot ? path.dirname(s.codexSessionsRoot) : null),
      // CodeAgent 会话实际用的配置目录（号池号各有一份），资源页按它列这个会话生效的 MCP。
      ...(s.codeagentConfigDir ? {configDir:s.codeagentConfigDir} : {})}));
    const key=JSON.stringify(projects);
    if(this.pending) {
      const pendingKey=this.pendingKey,generation=this.pendingGeneration,data=await this.pending;
      return pendingKey===key && generation===this.catalogGeneration ? this.withHubState(data) : this.catalog(refresh);
    }
    if(!refresh && this.cache?.key===key && Date.now()-this.cache.at<30000)return this.withHubState(this.cache.data);
    this.pendingKey=key;
    const generation=this.catalogGeneration;this.pendingGeneration=generation;
    this.pending=new Promise((resolve,reject)=>{
      const worker=new Worker(path.join(__dirname,'capability-catalog.js'),{workerData:{homeDir:this.homeDir,dataDir:this.dataDir,projects,codeagentConfigDir:this.codeagentConfigDir()}});
      const timer=setTimeout(()=>{void worker.terminate();reject(Error('能力目录扫描超时，请刷新重试'));},15000);
      let settled=false;
      const done=(err,data)=>{if(settled)return;settled=true;clearTimeout(timer);err?reject(err):resolve(data);};
      worker.once('message',r=>done(r.ok?null:Error(r.error),r.data));
      worker.once('error',e=>done(e));
      worker.once('exit',code=>{if(!settled)done(Error(`能力扫描提前退出 (${code})`));});
    });
    let data;
    try {data=await this.pending;if(generation===this.catalogGeneration)this.cache={key,at:Date.now(),data};}
    finally {this.pending=null;}
    if(generation!==this.catalogGeneration)return this.catalog(true);
    return this.withHubState(data);
  }
  // AI 市场 MCP 的 Hub 开关不进扫描缓存：切换后立即可见，不用重扫磁盘。
  withHubState(data) {
    const market=require('./codeagent-market-mcp');
    const hasMarket=(data.rows||[]).some(r=>r.type==='mcp'&&r.sources?.some(s=>s.market==='aimarket'));
    const flagSupported=hasMarket?this.marketFlagSupport():null;
    const rows=market.decorateCatalogRows(data.rows,this.dataDir,{flagSupported});
    const error=hasMarket?market.loadSettings(this.dataDir).error:'';
    return {...data,rows,warnings:error?[error,...(data.warnings||[])]:data.warnings,...(error?{marketMcpError:error}:{}),sessions:this.sessions()};
  }
  // 本机 CodeAgent 认不认 --disabled-mcp-servers（读 --help 缓存）；还没读到时后台读，读到前不置灰。
  marketFlagSupport() {
    try {
      const command=this.market.config().command;
      const supported=require('./codeagent-market-mcp').disableFlagSupport(command);
      if(supported===null)void require('./codeagent-capabilities').prepare(command);
      return supported;
    } catch { return null; }
  }
  // 只写 Hub 自己的设置；下次新开或重启 CodeAgent 会话时生效，不改 CodeAgent 的配置文件。
  unifiedToolsEnabled() {
    const config=this.sessionManager?.config || require('./hub-config').getConfig();
    if(require('./distribution').target!=='company' && !config.companyCli)
      throw Error('当前版本未启用统一工具入口');
    return config.unifiedTools!==false;
  }
  setUnifiedToolsEnabled(enabled) {
    this.unifiedToolsEnabled();
    const config=require('./hub-config');
    if(typeof enabled!=='boolean'||path.resolve(this.dataDir)!==path.dirname(config.getConfigPath()))
      throw Error('无法保存设置，请刷新页面后重试');
    try {config.saveConfig({...config.readConfigJsonForUpdate(),unifiedTools:enabled});}
    catch {throw Error('保存失败，请检查设置目录的写入权限');}
    return {enabled};
  }
  unifiedMcpContext() {
    if(!this.unifiedToolsEnabled())throw Error('统一工具入口已关闭');
    const roots=require('./unified-mcp').sourceRoots(this.homeDir);
    if(!path.isAbsolute(roots.home))throw Error('DSH 配置目录无效');
    return {...roots,dataDir:this.dataDir};
  }
  unifiedMcpPreview() {
    return require('./unified-mcp').preview(this.unifiedMcpContext());
  }
  fillMcpCredential(request) {
    return require('./unified-mcp').fillCredential(this.unifiedMcpContext(),request);
  }
  assignDshMcp({changes,agent='dsh'}={}) {
    return require('./unified-mcp').assignTools(this.unifiedMcpContext(),changes,agent);
  }
  async setMarketMcpEnabled({name,enabled}={}) {
    const catalog=await this.catalog();
    const row=catalog.rows.find(r=>r.type==='mcp'&&r.name===name&&r.market==='aimarket');
    if(!row)throw Error('这个 MCP 不在 AI 市场的安装登记里，请刷新后重试');
    if(row.hubToggle&&!row.hubToggle.supported)throw Error(row.hubToggle.reason);
    return require('./codeagent-market-mcp').setMarketMcpEnabled(this.dataDir,name,enabled);
  }
  async runtime(sessionId) {
    const manager=this.sessionManager, session=manager.getSession(sessionId);
    if(!session)throw Error('会话已关闭，请重新选择');
    const native=manager.getNativeCodex?.(sessionId) || manager.getNativeClaude?.(sessionId) || manager.getNativeSession?.(sessionId);
    const out={sessionId,observedAt:Date.now(),backend:session.runtimeBackend || 'pty',profile:session.mcpProfile || '未记录',rows:[],warnings:[]};
    if(!native || native.runtime?.connection!=='connected')return {...out,unknown:'当前会话未提供已连接的原生能力回执。磁盘目录可在“能力目录”查看。'};
    const epoch=native.runtime.epoch, identity=native.threadId || native.sessionId;
    out.epoch=epoch;out.nativeId=identity;
    const valid=()=>manager.getSession(sessionId) && (manager.getNativeCodex?.(sessionId) || manager.getNativeClaude?.(sessionId) || manager.getNativeSession?.(sessionId))===native
      && native.runtime.epoch===epoch && (native.threadId || native.sessionId)===identity && native.runtime.connection==='connected';
    const add=(type,name,status,description='')=>{if(typeof name==='string' && name)out.rows.push({id:`${type}:${name}`,type,name:name.slice(0,250),status,description:String(description).slice(0,1200)});};
    if(session.runtimeBackend==='codex-app-server') {
      const client=native.entry?.client;
      if(!client || !identity)return {...out,unknown:'原生连接尚未就绪'};
      const request=(method,params)=>native.requestNative(client,method,params,8000,{beforeWrite:()=>{if(!valid())throw Error('会话连接已变化，请重新刷新');}});
      const results=await Promise.allSettled([
        request('skills/list',{cwds:[session.cwd],forceReload:false}),
        (async()=>{const servers=[],seen=new Set();let cursor;do {
          const r=await request('mcpServerStatus/list',{threadId:identity,limit:100,...(cursor?{cursor}:{})});
          servers.push(...(r.data || []));cursor=r.nextCursor;
          if(cursor && seen.has(cursor))throw Error('MCP 分页游标重复，结果不完整');
          if(cursor)seen.add(cursor);
          if(seen.size>50)throw Error('MCP 列表过大，结果不完整');
        }while(cursor);return servers;})()
      ]);
      if(!valid())throw Error('会话身份或连接已变化，旧结果已丢弃');
      if(results[0].status==='fulfilled')for(const group of results[0].value.data || []) {
        for(const s of group.skills || [])add('skill',s.name,s.enabled===false?'原生已禁用':'原生已发现',s.description);
        for(const e of group.errors || [])out.warnings.push(String(e.message || '部分技能发现失败'));
      } else out.warnings.push('技能发现失败：'+results[0].reason.message);
      const mcpStatus={notStarted:'原生未启动',starting:'原生连接中',connected:'原生已连接',authenticationRequired:'原生需要授权',failed:'原生连接失败',cancelled:'原生已取消',disabled:'原生已禁用'};
      const authStatus={unknown:'未知',unsupported:'不适用',notLoggedIn:'无登录记录',bearerToken:'令牌授权',oAuth:'OAuth'};
      if(results[1].status==='fulfilled')for(const s of results[1].value)add('mcp',s.name,mcpStatus[s.runtimeStatus] || '连接状态未确认',`${Object.keys(s.tools || {}).length} 个工具条目；授权：${authStatus[s.authStatus] || '未知'}`);
      else out.warnings.push('MCP 状态读取失败：'+results[1].reason.message);
      out.note='来自当前原生连接；技能“已发现”不代表正文已读。插件会话状态未确认：官方插件查询接口仍在开发中，本页不调用；本地插件登记请查看能力库。';
    } else if(session.runtimeBackend==='claude-stream-json') {
      const c=native.runtime.capabilities;
      if(!c || c.epoch!==epoch || c.sessionId!==identity)return {...out,unknown:'当前连接尚无能力初始化回执。未用磁盘文件推断加载状态。'};
      const states={connected:'原生已连接',failed:'原生连接失败',pending:'原生连接中',disabled:'原生已禁用','needs-auth':'原生需要授权'};
      for(const s of c.mcpServers || [])add('mcp',s.name,states[s.status] || '连接状态未确认');
      for(const s of c.skills || [])add('skill',typeof s==='string'?s:s.name,'原生已报告');
      for(const s of c.plugins || [])add('plugin',typeof s==='string'?s:s.name,'原生已报告');
      for(const s of c.commands || [])add('command',typeof s==='string'?s:s.name,'原生命令');
      for(const s of c.tools || [])add('tool',typeof s==='string'?s:s.name,'原生已暴露工具');
      out.observedAt=c.observedAt;out.note='来自本连接初始化回执；命令与技能分开列出，未报告的插件/技能状态仍未知。';
    } else out.unknown='此客户端暂未提供逐项技能 / 插件 / MCP 的加载回执，请查看能力目录；状态未确认。';
    return out;
  }
}
module.exports={CapabilityService};
