'use strict';
// node tests/e2e-home-mid-composer-cdp.js --paper-compat
// 隔离桌面，回放麦克风转写和剪贴板保存的返回值，不写系统剪贴板、不录音、不访问模型。
const fs = require('node:fs');
const path = require('node:path');
module.exports = async function compatibility({ c, wait, click, type, sleep, check, out }) {
  const failures = [];
  async function verify(label, expr) {
    const value = await c.eval(expr);
    if (value === true) check(label, true);
    else { console.error('FAIL', label, JSON.stringify(value)); failures.push(label); }
  }
  const shot = async name => fs.writeFileSync(path.join(out, name + '.png'),
    Buffer.from((await c.send('Page.captureScreenshot', { format:'png' })).data, 'base64'));
  const home = async () => {
    await c.eval("LaunchCenter.close();document.getElementById('btn-home').click()");
    await sleep(460);
  };
  await wait("document.documentElement.dataset.paperPage==='home' && window.LaunchF1 && !!window.__hubRailMode", 'home');
  await sleep(900);
  await shot('home');
  await c.eval(`{
    window.qa = { q: s => document.querySelector(s), root: document.documentElement, input: document.querySelector('#paper-input'),
      click: id => document.getElementById(id).click(), send:0, group:0, cancel:0, voice:'' };
    qa.clear = () => { qa.input.replaceChildren(); qa.input.dispatchEvent(new Event('input',{bubbles:true})); };
    qa.open = () => getComputedStyle(qa.q('#new-session-menu')).display !== 'none';
    const invoke = ipcRenderer.invoke.bind(ipcRenderer);
    ipcRenderer.invoke = async (ch, p, ...args) => {
      if (ch === 'save-clipboard-image') return { path: ${JSON.stringify(path.join(out,'home.png'))} };
      if (ch === 'voice:config') return { keySet:true, engine:'local', prefs:{voiceSend:true} };
      if (ch === 'voice:start') { qa.voice = p.id; return {}; }
      if (ch === 'voice:cancel') { qa.cancel++; return {}; }
      if (ch.startsWith('voice:')) throw Error(ch);
      return invoke(ch,p,...args);
    };
    navigator.mediaDevices.getUserMedia = async () => ({ getTracks: () => [] });
    window.AudioContext = class {
      audioWorklet = {addModule: async () => {}}; sampleRate = 48000;
      async resume() {} async close() {} createMediaStreamSource() {return {connect(){},disconnect(){}};}
    };
    window.AudioWorkletNode = class { port = {}; connect() {} disconnect() {} };
    qa.q('#paper-send').addEventListener('click', () => qa.send++);
    qa.q('#mr-send-btn')?.addEventListener('click', () => qa.group++);
  }`);
  await click('.paper-tools .voice-mic');
  await wait('!!qa.voice','voice start',4500);
  await c.eval(`ipcRenderer.emit('voice:event',{}, {id:qa.voice,type:'done',text:'整理评审材料，发送'})`);
  await sleep(550);
  await verify('语音发送只交给主页', "qa.send===1 && qa.group===0 && qa.open() && qa.q('#lc-f1-prompt').value==='整理评审材料'");
  await home();
  await c.eval("qa.voice=''");
  await click('.paper-tools .voice-mic');
  await wait('!!qa.voice', 'voice restart',4500);
  await click('#paper-send'); await sleep(300);
  await verify('手动提交结束语音输入', "qa.cancel===1");
  await home();
  await c.eval(`qa.clear();localStorage.setItem('hub.composerEnterKey','newline')`);
  await type('#paper-input','第一行');
  const enter = async modifiers => {
    for (const type of ['keyDown','keyUp']) await c.send('Input.dispatchKeyEvent', {type, key:'Enter', code:'Enter', windowsVirtualKeyCode:13, modifiers});
  };
  await enter(0); await sleep(310);
  await verify('回车换行不误发', "!qa.open() && !__sent.length && /\\n/.test(qa.input.innerText)");
  await home();
  await c.eval('qa.clear()');
  await type('#paper-input','整理会议材料');
  await enter(2); await sleep(330);
  await verify('Ctrl+Enter 提交完整提问', "qa.open() && qa.q('#lc-f1-prompt').value==='整理会议材料'");
  await home();
  await c.eval(`{
    localStorage.removeItem('hub.composerEnterKey'); qa.clear(); qa.input.focus();
    const dt = new DataTransfer(); dt.items.add(new File(['png'], 'review.png', {type:'image/png'}));
    qa.input.dispatchEvent(new ClipboardEvent('paste', {bubbles:true,cancelable:true,clipboardData:dt}));
  }`);
  await sleep(350);
  await verify('粘贴图片显示标签，不暴露内部标记', `(()=>{
    const chip=qa.q('#paper-input .fi-paste-chip');
    if (!chip) return false;
    chip.dispatchEvent(new MouseEvent('mouseover',{bubbles:true}));
    return chip.dataset.kind==='image' && getComputedStyle(chip).fontSize==='0px' &&
      getComputedStyle(chip,'::before').content.includes(chip.dataset.label) && readContenteditablePlainText(qa.input).includes('home.png');
  })()`);
  await sleep(730);
  await verify('图片预览和移除', `(()=>{
    const chip=qa.q('#paper-input .fi-paste-chip');
    if (!chip || !qa.q('.fi-paste-preview')?.offsetWidth) return false;
    chip.dispatchEvent(new MouseEvent('click',{bubbles:true,clientX:chip.getBoundingClientRect().right-3}));
    return !chip.isConnected;
  })()`);
  await c.eval("qa.clear(); qa.q('#cp-view-toggle [data-card-style-pick=clean]').click()");
  await sleep(600); await shot('clean');
  await verify('清爽模式保留菜单和可见的会话栏', `!qa.q('#scene-rail').offsetWidth &&
    qa.q('#session-sidebar').offsetWidth>=200 && getComputedStyle(qa.q('#session-sidebar')).visibility==='visible' &&
    qa.input.offsetWidth>200 && qa.q('#sidebar-quick-launch').getBoundingClientRect().bottom<=qa.q('#session-list').getBoundingClientRect().top+1`);
  await c.eval("qa.q('#cp-view-toggle [data-card-style-pick=classic]').click()");
  await home();
  await c.eval("__hubRailMode.setMode('groups')");
  await sleep(600);
  await click('#rail-cats [data-key="chat"]'); await sleep(450); await shot('groups');
  await verify('6 大类的会话按钮打开常驻列表，主页仍可返回',
    `qa.q('#session-sidebar').offsetWidth>=200 && !!qa.q('#cat-tabs [data-key="btn-home"]')?.offsetWidth &&
      !!qa.q('#cat-tabs [data-key="paper-sessions"]')?.offsetWidth`);
  await c.eval("__hubRailMode.setMode('compact')");
  await home();
  await c.eval("qa.root.dataset.hwRailPref='wide'"); await sleep(530);
  await verify('加宽后全屏页左边界和导航栏对齐', `(()=>{
    const w=qa.q('#scene-rail').getBoundingClientRect().width;
    const slot=parseFloat(getComputedStyle(qa.root).getPropertyValue('--hub-rail-slot'));
    return w>200 && Math.abs(w-slot)<1 || {w,slot};
  })()`);
  await c.eval("delete qa.root.dataset.hwRailPref");
  await home();
  // 覆盖全屏页共同使用的导航状态。团队协作另走真正的打开、返回操作。
  await c.eval(`window.__teammatesShow();void 0`);
  await wait("!!qa.q('#teammates-page')?.offsetWidth", 'teammates');
  await sleep(380);
  await verify('团队协作打开时禁用主页快捷键', "qa.root.dataset.paperPage==='other' && !window.__paperLayout.locate()");
  await click('#paper-sessions'); await sleep(520);
  await verify('团队协作能直接切回会话列表', "!qa.q('#teammates-page').offsetWidth && qa.q('#session-sidebar').offsetWidth>=200");
  await home();
  for (const name of ['company-assistant','company-meeting','company-ppt','company-attendance','company-forum','filelib','profile','community','annual-badges']) {
    const signal = JSON.stringify(name+'-page-open');
    await c.eval(`document.body.classList.add(${signal})`); await sleep(180);
    await verify(name+' 不穿透到主页', "qa.root.dataset.paperPage==='other' && !window.__paperLayout.locate() && !qa.q('#paper-sessions').hasAttribute('aria-current')");
    await c.eval(`document.body.classList.remove(${signal})`); await sleep(160);
  }
  await c.eval(`{
    const el=document.createElement('div');el.id='codeagent-accounts-page';
    qa.account=qa.q('#codeagent-accounts-page')||el;
    if(!qa.account.isConnected)document.body.append(el);
    qa.account.hidden=false;qa.account.style.setProperty('display','block','important');
  }`); await sleep(300);
  await verify('账号页不穿透到主页', "qa.root.dataset.paperPage==='other' && !window.__paperLayout.locate()");
  await c.eval('qa.account.hidden=true;qa.account.style.display="none"');
  await home();
  await c.eval(`{
    qa.clear();qa.accepted=0;qa.restore=WorkspaceController.applyLaunchRecord;
    WorkspaceController.applyLaunchRecord=async()=>({ok:false,needZone:true});
  }`);
  await c.eval(`LaunchF1.quickStart('codeagent',{homeTask:{kind:'codeagent',text:'复核调度日志',accepted(){qa.accepted++}}})`);
  await sleep(350);
  await verify('快速启动配置失败后保留提问', "qa.open() && qa.q('#lc-f1-prompt').value==='复核调度日志' && !qa.accepted && !__sent.length");
  // 模拟改选另一款 AI 后收到确定的发送回执，不向真实会话发送。
  await c.eval(`{
    WorkspaceController.applyLaunchRecord=qa.restore;
    LaunchF1.useHomeTask({kind:'codeagent',text:'整理日志',accepted(){qa.accepted++}},true);
    const invoke=ipcRenderer.invoke.bind(ipcRenderer);
    ipcRenderer.invoke=(ch,...a)=>ch==='session:send-prompt'?Promise.resolve({ok:true}):invoke(ch,...a);
    window.dispatchEvent(new CustomEvent('launch-center:created',{detail:{session:{kind:'codex',id:'fixture-confirm'},record:{kind:'codex'}}}));
  }`);
  await sleep(230);
  await verify('改选 AI 后同一条提问确认收到才清稿', 'qa.accepted===1');
  if (failures.length) throw Error('回归未通过 ' + failures.join('、'));
};
