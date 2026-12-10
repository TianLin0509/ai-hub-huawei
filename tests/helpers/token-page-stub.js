// Token 页 E2E 用的页面内 IPC 桩（2026-12-09）：token-channels:* / api-gateway:claim-free / token-usage:state / 号池列表按场景返回，其余照走隔离 Hub 的真实主进程。
// 场景：new（全新）/ slow（全新，领取慢，便于截「配齐中」）/ partial（部分失败）/ full（已配满）。
function pageScript(scenario) {
  return `(()=>{
  const SC=${JSON.stringify(scenario)};
  const ipc=require('electron').ipcRenderer;
  if(!window.__tkRealInvoke){window.__tkRealInvoke=ipc.invoke.bind(ipc);}
  const real=window.__tkRealInvoke;
  const sleep=ms=>new Promise(r=>setTimeout(r,ms));
  const today=(()=>{const d=new Date();return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0')})();
  const M=(ids,group,caps)=>ids.map(id=>({id,group,caps:caps||['text']}));
  const S={ free:false, def:false, ckToday:false, auto:true, wc:null, ca:null, wb:null, bal:null };
  if(SC==='full'||SC==='partial'){Object.assign(S,{free:true,def:SC==='full',ckToday:true,bal:SC==='full'?106.42:12.30});}
  if(SC==='full'){S.wc='ready';S.ca='ready';S.wb='hidden';}
  if(SC==='partial'){S.wc='bad';S.wb='hidden';}
  const ascend=()=>({id:'ascend',title:'免费模型网关',state:S.free||S.def?'ready':'none',code:'',message:'',balanceUsd:S.bal,
    checkin:{auto:S.auto,today:S.ckToday,awardedUsd:S.ckToday?6.42:null,lastDate:S.ckToday?today:'',lastTryAt:0,balanceAt:Date.now()},
    sources:[...(S.free?[{sourceId:'src-free',group:'free',label:'免费模型（W3 领取）'}]:[]),...(S.def?[{sourceId:'src-def',group:'default',label:'免费模型 · 主力/生图（W3 领取）'}]:[])],
    models:[...(S.free?M(['DeepSeek-V4.1-Flash','GLM-5.3-Flash','Qwen-V3.5-27B','MiniMax-H3'],'free'):[]),...(S.def?M(['DeepSeek-V4.1','Qwen-Image-2.1','Platform-TTS','BGE-M4','Kimi-K3'],'default',['text']):[])],
    hasDefaultGroup:S.def,claiming:''});
  const ch=(id,title,st,models,msg)=>({id,title,state:st,code:st==='bad'?'unreachable':'',message:msg||'',sources:[],models:M(models,'')});
  const snap=()=>({ok:true,updatedAt:Date.now(),channels:[ascend(),
    ...(S.wc?[ch('weclaw','员工助手模型通道',S.wc,S.wc==='ready'?['Qwen-V3.5-27B-128K','Qwen-V3.6-27B-64K','GLM-5.3-Flash']:[],S.wc==='bad'?'员工助手网关响应超时（15 秒）':'')]:[]),
    ...(S.ca?[ch('codeagent-extra','CodeAgent 扩展模型',S.ca,S.ca==='ready'?['GLM-5.4','Qwen4-Max','Kimi-K3.1-Pro','DeepSeek-R3','MiniMax-M3']:[],'')]:[]),
    ...(S.wb?[ch('webotclaw','WeBotClaw',S.wb,[],'当前账号不在 GDE MaaS 白名单')]:[])]});
  const usage=()=>{const days={};const now=Date.now();for(let i=0;i<30;i++){const d=new Date(now-i*86400000);const k=d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
     const f=1+((i*7)%5);days[k]=[['codeagent','GLM-5.2','p'+(i%14),2e5*f,3e6*f,4e4*f,0],['claude','claude-opus','default',1e5*f,2e6*f,3e4,0],['codex','gpt-5.5','default',5e4*f,5e5,1e4,0],['dsh','deepseek-v4','default',3e4*f,1e5,5e3,0],
       ['codeagent','model-'+(i%12),'p'+((i+3)%14),1e4*f,1e5,1e3,0]];}
     return {days,syncedAt:now-3600e3,running:false,now,accountLabels:{}}};
  const emit=(name,p)=>{try{ipc.emit(name,{},p)}catch(e){}};
  const H={
    'token-channels:status':async()=>snap(),
    'token-channels:checkin':async()=>{await sleep(700);S.ckToday=true;S.bal=(S.bal||100)+6.42;return {ok:true,awardedUsd:6.42,balanceUsd:S.bal,channels:snap().channels}},
    'token-channels:refresh-balance':async()=>{await sleep(1500);S.bal=(S.bal||100);return {ok:true,balanceUsd:S.bal,balanceAt:Date.now(),channels:snap().channels}},
    'token-channels:set-auto-checkin':async(r)=>{await sleep(150);S.auto=!(r&&r.enabled===false);return {ok:true,enabled:S.auto}},
    'token-channels:claim-default':async()=>{for(const t of ['正在启动后台浏览器…','正在创建 default 分组令牌…']){emit('token-channels:progress',{text:t});await sleep(SC==='slow'?1500:500);}
      if(SC==='partial'&&!window.__tkDefRetry){window.__tkDefRetry=1;return {ok:false,code:'rate_limited',message:'限流',channels:snap().channels}}
      S.def=true;return {ok:true,sourceId:'src-def',channels:snap().channels}},
    'token-channels:probe':async(r)=>{await sleep(600);const id=r&&r.id;
      if(id==='weclaw'){if(SC==='partial'&&!window.__tkWcRetry){window.__tkWcRetry=1;S.wc='bad'}else S.wc='ready'}
      if(id==='codeagent-extra')S.ca=SC==='new'||SC==='slow'?null:'ready';
      if(id==='webotclaw')S.wb='hidden';
      if(id==='codeagent-extra'&&!S.ca)return {ok:false,code:'unsupported',message:'',channels:snap().channels};
      return {ok:true,channels:snap().channels}},
    'api-gateway:claim-free':async()=>{const st=[['launching-edge','正在启动后台浏览器…'],['navigating','正在打开模型网关…'],['checking-login','正在用 W3 登录并领取免费 key…']];
      for(const [stage,text] of st){emit('api-gateway:claim-progress',{stage,text});await sleep(SC==='slow'?2500:500);}
      S.free=true;S.ckToday=true;S.bal=100;return {ok:true,target:'source',sourceId:'src-free',checkin:{done:true}}},
    'token-usage:state':async()=>usage(),
    ...(SC==='full'||SC==='partial'?{'codeagent-pool:list':async()=>({ok:true,personal:{present:true,state:'ready',activeSessions:1,models:['GLM-5.2'],modelsProbedAt:Date.now()},
      accounts:Array.from({length:SC==='full'?9:2},(_,i)=>({id:'acc'+i,note:['张工','李工','王工','赵工','钱工','孙工','周工','吴工','郑工'][i],accountLabel:'z0'+(1000+i),method:i%2?'idaas':'devuc',state:i===3?'login-required':'ready',avoid:i===2?{until:Date.now()+3600e3,reason:'quota'}:null,activeSessions:i%3,
        credit:{pct:80-i*7,remaining:400-i*30,at:Date.now()},models:['GLM-5.2','DeepSeek-V4'],modelsProbedAt:Date.now()})),quotaRules:null})}:{}),
    'token-usage:sync':async()=>{await sleep(400);return usage()},
  };
  window.__tkStubState=S;
  // 会真的装软件、弹登录窗、开外部浏览器的调用一律挡住：点测只验证界面反应，不碰本机环境。
  const RISKY=/install|upgrade|login|:add$|open-path|open-external|openExternal|claim|personal-login|create-session/i;
  try{require('electron').shell.openExternal=()=>Promise.resolve()}catch(e){}
  window.open=()=>null;
  ipc.invoke=(name,...args)=>H[name]?H[name](...args):(RISKY.test(name)&&!window.__tkAllowRisky)?sleep(300).then(()=>({ok:false,error:'（测试桩：未执行 '+name+'）'})):real(name,...args);
  return 'stub:'+SC;
})()`;
}
module.exports = { pageScript };
