'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {snapshot,killFromSnapshot,killTree}=require('../core/channel/process-tree');
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const ticks=async(n=4)=>{for(let i=0;i<n;i++)await tick();};

test('protected subtree is never touched while unforeseen descendants of an authorized root are captured and ended', async () => {
  const rows = [
    { pid: 81, ppid: 1, birth: 100 },
    { pid: 82, ppid: 81, birth: 110 },
    { pid: 83, ppid: 82, birth: 120 },
    { pid: 84, ppid: 81, birth: 130 },
    { pid: 85, ppid: 81, birth: 140 },
  ];
  const killed = [], probed = [];
  const options = {
    killablePids: [81, 82, 84],
    protectedPids: new Set([82]),
    listProcesses: async () => rows,
    readBirth: pid => { probed.push(pid); return rows.find(row => row.pid === pid).birth; },
    killPid: pid => { killed.push(pid); return true; },
  };
  const captured = await snapshot(81, options);
  // 82 受保护：它和它的子进程 83 一起剪掉；85 不在名单里，但它是授权根 81 的子进程，按树关系授权。
  assert.deepEqual(captured.map(row => row.pid), [81, 84, 85]);
  assert.ok(captured.every(row => row.root === 81));
  assert.deepEqual(await snapshot(82, options), []);
  assert.equal(await killTree(82, { ...options, rootBirth: 110 }), false);
  const stale = rows.map(({ pid, birth }) => ({ pid, birth }));
  const result = await killFromSnapshot(stale, { ...options, rootPid: 81 });
  assert.deepEqual(result.killed, [85, 84, 81]);
  assert.deepEqual(probed, [85, 84, 81]);
  assert.deepEqual(killed, [85, 84, 81]);
  assert.ok(!killed.includes(82) && !killed.includes(83), '保护子树一个都不结束');
});

test('bare PID and stale snapshots without an explicit allowlist cannot operate', async () => {
  const calls = [];
  const options = { listProcesses: () => { calls.push('list'); return []; }, readBirth: () => { calls.push('birth'); return 100; },
    killPid: () => { calls.push('kill'); return true; } };
  assert.deepEqual(await snapshot(81, options), []);
  assert.equal(await killTree(81, { ...options, rootBirth: 100 }), false);
  const r = await killFromSnapshot([{ pid: 81, birth: 100 }], options);
  assert.deepEqual(r.killed, []); assert.deepEqual(r.failed, []);
  // 伪造 root 字段也不行：root 本身必须在授权名单里。
  assert.deepEqual((await killFromSnapshot([{ pid: 82, birth: 110, root: 81 }], options)).killed, []);
  await ticks();
  assert.deepEqual(calls, [], '没有名单时不得列进程、读出生时间或结束');
});

test('killTree requires a captured root identity and only ends authorized identities', async () => {
  const rows = [{ pid: 81, ppid: 1, birth: 100 }, { pid: 82, ppid: 81, birth: 110 }];
  const killed = [];
  const options = {
    killablePids: [81],
    listProcesses: async () => rows,
    isAlive: pid => !killed.includes(pid),
    readBirth: pid => rows.find(row => row.pid === pid).birth,
    killPid: pid => { killed.push(pid); return true; },
  };
  assert.equal(await killTree(81, options), false);
  assert.equal(await killTree(81, { ...options, rootBirth: 99, timeoutMs: 0 }), false);
  assert.deepEqual(killed, []);
  assert.equal(await killTree(81, { ...options, rootBirth: 100 }), true);
  assert.deepEqual(killed, [82, 81], '根的子进程按树关系一并结束');
});

test('a PID newly protected before a background retry is not terminated', async () => {
  const protectedPids = new Set();
  const retried = [], logs = [];
  const result = await killFromSnapshot([{ pid: 91, birth: 100 }], {
    killablePids: [91], protectedPids, readBirth: () => 100,
    killPid: () => false, retryPid: row => { retried.push(row.pid); return true; }, log: (...a) => logs.push(a),
  });
  protectedPids.add(91);
  await ticks();
  assert.equal(result.ok, false);
  assert.deepEqual(retried, [], '后台重试前已进保护名单的 PID 不得重试结束');
  assert.ok(!logs.some(l => l[0] === 'retry-failed'), JSON.stringify(logs));
});

test('snapshot follows only descendants with valid birth ordering',async()=>{
  const rows=[{pid:81,ppid:1,birth:100},{pid:82,ppid:81,birth:110},{pid:83,ppid:82,birth:120},
    {pid:84,ppid:81,birth:50},{pid:85,ppid:1,birth:150},{pid:86,ppid:81,birth:900}];
  // 只把根 81 列为授权根：未预知的子孙 82、83 按树授权；84 早于根出生（PID 复用替身）、86 晚于快照时刻，都不收。
  assert.deepEqual(await snapshot(81,{killablePids:[81],listProcesses:async()=>rows,now:()=>500}),[
    {pid:81,birth:100,root:81},{pid:82,birth:110,root:81},{pid:83,birth:120,root:81}]);
  assert.deepEqual(await snapshot(99,{killablePids:[99],listProcesses:async()=>rows}),[]);
});

test('unreadable birth skips only that subtree instead of failing the whole snapshot',async()=>{
  const rows=[{pid:81,ppid:1,birth:100},{pid:82,ppid:81,birth:null},{pid:83,ppid:82,birth:120},{pid:84,ppid:81,birth:130}];
  assert.deepEqual((await snapshot(81,{killablePids:[81],listProcesses:async()=>rows})).map(r=>r.pid),[81,84]);
});

test('registered root identity: a PID-reuse substitute and its children are never captured or ended',async()=>{
  const rows=[{pid:81,ppid:1,birth:200},{pid:82,ppid:81,birth:210}];
  const calls=[];
  const options={killablePids:[{pid:81,birth:100}],listProcesses:async()=>rows,readBirth:pid=>{calls.push(pid);return 200;},killPid:pid=>{calls.push('kill:'+pid);return true;}};
  assert.deepEqual(await snapshot(81,options),[],'登记出生 100、当前 81 出生 200：是复用替身');
  assert.deepEqual((await killFromSnapshot(await snapshot(81,options),{...options,rootPid:81})).killed,[]);
  assert.ok(!calls.some(c=>String(c).startsWith('kill:')));
});

test('root already exited: only orphans recorded by an earlier snapshot are found, then their live subtree',async()=>{
  // 85：根的 PID 被复用、复用者又退出后留下的孩子，父 PID 也是 81、出生也晚于根——没被快照记录过，不认。
  const rows=[{pid:82,ppid:81,birth:110},{pid:83,ppid:82,birth:120},{pid:84,ppid:81,birth:90},{pid:85,ppid:81,birth:130},{pid:90,ppid:1,birth:115}];
  const opts={killablePids:[{pid:81,birth:100}],listProcesses:async()=>rows,now:()=>1000};
  assert.deepEqual(await snapshot(81,opts),[],'没有快照记录：根已退出时不凭父 PID 猜孤儿');
  const snap=await snapshot(81,{...opts,known:[{pid:82,birth:110,root:81}]});
  assert.deepEqual(snap.map(r=>r.pid),[82,83],'只认记录过的 82，再沿存活的 82 往下找到 83；不含根本身，不含 85');
  const killed=[];
  const r=await killFromSnapshot(snap,{killablePids:[81],readBirth:pid=>({82:110,83:120})[pid],killPid:pid=>{killed.push(pid);return true;}});
  assert.deepEqual(killed,[83,82]);assert.equal(r.ok,true);
});

test('recycled PID is never terminated or sent to background cleanup',async()=>{
  const calls=[];
  const result=await killFromSnapshot([{pid:91,birth:100}],{killablePids:[91],readBirth:()=>200,
    killPid:()=>calls.push('kill'),retryPid:()=>calls.push('retry')});
  assert.equal(result.ok,true);assert.deepEqual(result.killed,[]);
  assert.deepEqual(result.skipped,[{pid:91,reason:'birth-mismatch'}]);await ticks();
  assert.deepEqual(calls,[]);
});

test('background re-capture unions new descendants with startup orphans',async()=>{
  const killed=[];
  const result=await killFromSnapshot([{pid:81,birth:100},{pid:82,birth:110}],{killablePids:[81,82],rootPid:81,
    listProcesses:async()=>[{pid:81,ppid:1,birth:100},{pid:83,ppid:81,birth:120}],
    readBirth:pid=>({81:100,82:110,83:120})[pid],killPid:pid=>{killed.push(pid);return true;}});
  assert.equal(result.ok,true);assert.deepEqual(killed,[82,83,81]);
});

test('a reused root does not authorize its new descendants during background re-capture',async()=>{
  const killed=[];
  const result=await killFromSnapshot([{pid:81,birth:100},{pid:82,birth:110}],{killablePids:[81,82],rootPid:81,
    listProcesses:async()=>[{pid:81,ppid:1,birth:200},{pid:83,ppid:81,birth:210}],
    readBirth:pid=>({81:200,82:110,83:210})[pid],killPid:pid=>{killed.push(pid);return true;}});
  assert.deepEqual(killed,[82]);assert.deepEqual(result.skipped,[{pid:81,reason:'birth-mismatch'}]);
});

test('a root gone before the final snapshot retains the old orphan identities',async()=>{
  const killed=[];
  await killFromSnapshot([{pid:81,birth:100},{pid:82,birth:110,root:81}],{killablePids:[81],rootPid:81,
    listProcesses:async()=>[{pid:82,ppid:1,birth:110}],
    readBirth:pid=>pid===81?null:110,killPid:pid=>{killed.push(pid);return true;}});
  assert.deepEqual(killed,[82]);
  assert.deepEqual(await snapshot(81,{killablePids:[81],rootBirth:99,listProcesses:async()=>[{pid:81,birth:100}]}),[]);
});

test('failed background re-capture still cleans startup identities and logs the failure',async()=>{
  const logs=[],killed=[];
  await killFromSnapshot([{pid:81,birth:100}],{killablePids:[81],rootPid:81,listProcesses:async()=>{throw Error('CIM unavailable');},
    log:(...args)=>logs.push(args),readBirth:()=>100,killPid:pid=>{killed.push(pid);return true;}});
  assert.deepEqual(killed,[81]);assert.equal(logs[0][0],'snapshot-failed');
});

test('known descendants are still cleaned when the old root already exited',async()=>{
  const killed=[];
  const result=await killFromSnapshot([{pid:91,birth:100,root:91},{pid:92,birth:110,root:91}],{
    killablePids:[91],readBirth:pid=>pid===91?null:110,killPid:pid=>{killed.push(pid);return true;}});
  assert.deepEqual(killed,[92]);assert.deepEqual(result.skipped,[{pid:91,reason:'exited'}]);assert.equal(result.ok,true);
});

test('empty capture returns without any probing or fallback work',async()=>{
  const calls=[];
  assert.deepEqual(await killFromSnapshot([],{readBirth:()=>calls.push('birth'),killPid:()=>calls.push('kill'),retryPid:()=>calls.push('retry')}),
    {ok:true,killed:[],skipped:[],failed:[]});
  await ticks();assert.deepEqual(calls,[]);
});

test('children are terminated before their own root and duplicate records are ignored',async()=>{
  const killed=[];
  await killFromSnapshot([{pid:91,birth:100},{pid:92,birth:110,root:91},{pid:92,birth:110,root:91}],{
    killablePids:[91],readBirth:pid=>pid===91?100:110,killPid:pid=>{killed.push(pid);return true;}});
  assert.deepEqual(killed,[92,91]);
});

test('slow background per-PID retry never delays the foreground result',async()=>{
  let finishSweep,called=false;const logs=[];
  const pending=new Promise(resolve=>{finishSweep=resolve;});
  const result=await killFromSnapshot([{pid:91,birth:100}],{killablePids:[91],readBirth:()=>100,
    killPid:()=>{throw Error('direct termination refused');},retryPid:()=>{called=true;return pending;},log:(...args)=>logs.push(args)});
  // 前台结果先于后台重试返回（按事件顺序判，不看墙钟）：此刻重试还没开始。
  assert.equal(called,false);assert.equal(result.ok,false);assert.equal(result.failed.length,1);
  await ticks();assert.equal(called,true);assert.equal(logs.length,0);
  finishSweep(true);await ticks();assert.equal(logs[0][0],'retry-done');
});

test('fallback rechecks birth again after a failed foreground attempt',async()=>{
  let birth=100;const retried=[],logs=[];
  const result=await killFromSnapshot([{pid:91,birth:100}],{killablePids:[91],readBirth:()=>birth,
    killPid:()=>{throw Error('busy');},retryPid:row=>{retried.push(row.pid);return true;},log:(...a)=>logs.push(a)});
  birth=200;await ticks();assert.equal(result.ok,false);
  assert.deepEqual(retried,[],'PID 在后台重试前被复用：不得重试结束');
  assert.ok(logs.some(l=>l[0]==='retry-skipped'),JSON.stringify(logs));
});

test('invalid identity and the Hub process itself cannot be killed',async()=>{
  const calls=[];
  const r=await killFromSnapshot([{pid:0,birth:2},{pid:91},{pid:process.pid,birth:100}],{killablePids:[0,91,process.pid],
    readBirth:()=>calls.push('birth'),killPid:()=>calls.push('kill')});
  assert.deepEqual(r.killed,[]);assert.deepEqual(r.failed,[]);assert.deepEqual(calls,[]);
  assert.deepEqual(await snapshot(process.pid),[]);
});

test('Windows cleanup validates known identities in one hidden call without /T enumeration',async()=>{
  let calls=0;
  const result=await killFromSnapshot([{pid:91,birth:100}],{killablePids:[91],platform:'win32',exec:(command,args,opts,done)=>{
    calls++;assert.equal(command,'powershell.exe');assert.equal(opts.windowsHide,true);
    const script=Buffer.from(args.at(-1),'base64').toString('utf16le');
    assert.match(script,/Get-Process -Id/);assert.match(script,/StartTime/);assert.match(script,/\$p\.Kill\(\)/);
    // StartTime 读不到时只对这一个 PID 回落 CIM CreationDate（按 ProcessId 过滤），不整机枚举、不用 /T。
    assert.match(script,/Get-CimInstance Win32_Process -Filter \('ProcessId='/);
    assert.doesNotMatch(script,/taskkill|CommandLine|-Property ProcessId/);
    done(null,JSON.stringify({killed:[91],skipped:[],failed:[]}));
  }});
  assert.equal(calls,1);assert.equal(result.ok,true);assert.deepEqual(result.killed,[91]);
});

test('real held root returns immediately while background cleanup removes captured orphans',async t=>{
 for(let index=0;index<3;index++){
  const childEnv={...process.env};delete childEnv.NODE_TEST_CONTEXT;
  const childScript="const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true,stdio:'ignore'});c.on('spawn',()=>console.log(JSON.stringify({descendant:c.pid})));c.on('error',e=>console.log(JSON.stringify({error:e.message})));process.on('message',()=>{c.kill();process.exit(0)});setInterval(()=>{},1000);";
  const child=spawn(process.execPath,['-e',childScript],{env:childEnv,windowsHide:true,stdio:['ignore','pipe','ignore','ipc']});
  const exited=new Promise(resolve=>child.once('exit',resolve));
  let snap, ownership, descendant=null;
  t.after(async()=>{
    try{if(child.connected)child.send('cleanup');}catch{}
    if(child.exitCode===null&&child.signalCode===null)await Promise.race([exited,new Promise(resolve=>setTimeout(resolve,500))]);
    try{if(child.exitCode===null&&child.signalCode===null)child.kill();}catch{}
    if(snap)await killFromSnapshot(snap, ownership);
    // 兜底按 PID 结束，不留残留子进程
    for(const pid of [child.pid,descendant])if(pid){try{process.kill(pid);}catch{}}
  });
  await new Promise((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject);});
  const payload=await new Promise((resolve,reject)=>{
    let buffer='';const timer=setTimeout(()=>{child.stdout.off('data',onData);reject(Error('owned fixture did not announce its descendant'));},10000);
    const onData=data=>{buffer+=String(data);if(!buffer.includes('\n'))return;clearTimeout(timer);child.stdout.off('data',onData);
      try{resolve(JSON.parse(buffer.split('\n')[0]));}catch(error){reject(error);}};
    child.stdout.on('data',onData);
  });
  assert.ok(payload.descendant,JSON.stringify(payload));descendant=payload.descendant;
  ownership = { killablePids: [child.pid] }; // 只列根：子进程按树关系授权
  snap=await snapshot(child.pid, ownership);assert.ok(snap.some(row=>row.pid===child.pid));
  assert.ok(snap.some(row=>row.pid===descendant),JSON.stringify({root:child.pid,descendant,snap}));
  if(index===0){
    const birth=snap.find(row=>row.pid===child.pid).birth;
    assert.ok((await snapshot(child.pid,{...ownership,rootBirth:birth})).some(row=>row.pid===descendant));
    assert.deepEqual(await snapshot(child.pid,{...ownership,rootBirth:birth+1}),[]);
  }
  const start=performance.now();child.kill();const foregroundMs=performance.now()-start;
  const cleanupStart=performance.now(),result=await killFromSnapshot(snap,{...ownership,rootPid:child.pid}),backgroundMs=performance.now()-cleanupStart;
  assert.equal(result.ok,true);
  assert.ok(result.killed.includes(descendant)||result.skipped.some(row=>row.pid===descendant&&row.reason==='exited'),
    JSON.stringify({descendant,result}));
  await Promise.race([exited,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error('owned child did not exit')),5000);timer.unref();})]);
  const alive=require('../core/channel/process-tree').alive;
  const deadline=Date.now()+2000;while(snap.some(row=>alive(row.pid))&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,20));
  const remaining=snap.filter(row=>alive(row.pid)).map(row=>row.pid);assert.deepEqual(remaining,[]);
  t.diagnostic(JSON.stringify({index,platform:process.platform,knownPids:snap.length,foregroundMs:Math.round(foregroundMs),
    backgroundMs:Math.round(backgroundMs),remaining:remaining.length}));
 }
});
