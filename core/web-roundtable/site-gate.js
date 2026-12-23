'use strict';
const {randomUUID} = require('node:crypto');
const {isProxyWarning} = require('../../main/web-session-load-error');

const AUTO_PASS_GATE = null; // Only an explicit local choice enables automatic clicks.
const SITES = new Set(['chatgpt','gemini','deepseek','qwen','kimi','doubao']);
function portalTarget(u) {
  const sources = u.searchParams.getAll('ori_url');
  if (sources.length !== 1) return null;
  try { return new URL(Buffer.from(sources[0].replace(/ /g,'+'),'base64').toString('utf8')); }
  catch { return null; }
}
function allowedGate(url, site, home) {
  if (!SITES.has(site) || !isProxyWarning(url)) return false;
  try {
    const u = new URL(url);
    if (u.host !== '114.114.114.114:9421' || u.username || u.password ||
        !/^\/proxycontrolwarn\/[^/]+\.html$/i.test(u.pathname)) return false;
    if (!u.searchParams.has('ori_url')) return true;
    const target = portalTarget(u);
    return target?.origin === new URL(home).origin && !target.username && !target.password &&
      !/(?:^|\/)(?:login|sign_?in|log_?in|auth|oauth|sso|captcha|verify)(?:\/|$)/i.test(target.pathname);
  } catch { return false; }
}

// The capture belongs to one button in one top-level document. A reload, even
// at the same URL, must never turn a missing receipt into another click.
function strictGateButton(expected, phase, key) {
  let receipt;
  if (phase === 'fallback') {
    receipt = document[key];
    if (!receipt) return 'reject';
    receipt.dispose();
    if (receipt.received) return 'clicked';
  }
  const matchesPage = () => window === top && location.href === expected && document.title.trim() === 'HIS Proxy Notification';
  if (document.readyState !== 'complete') return 'wait';
  if (!matchesPage()) return 'reject';
  const eligible = el => {
    if ((el.innerText || el.value || '').trim() !== '接受风险并访问' ||
        el.matches(':disabled') || el.closest('[inert],[hidden],[aria-disabled="true"],[aria-hidden="true"]')) return false;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height || getComputedStyle(el).pointerEvents === 'none') return false;
    for (let p=el; p; p=p.parentElement) {
      const s=getComputedStyle(p);
      if (s.visibility !== 'visible' || s.display === 'none' || Number(s.opacity) === 0) return false;
    }
    return true;
  };
  const buttons = () => [...document.querySelectorAll('button,input[type="button"],input[type="submit"],[role="button"],a')].filter(eligible);
  const list = buttons();
  if (list.length !== 1) return list.length ? 'reject' : 'wait';
  const el = list[0];
  if (typeof el.onclick !== 'function' &&
      !(typeof getEventListeners === 'function' && getEventListeners(el).click?.length)) return 'wait';
  if (phase === 'probe') return 'ready';
  if (phase === 'hover') {
    const armed = document[key];
    if (armed?.el !== el || armed.received) return 'reject';
    // CDP coordinates may be scaled. Never press a neighbouring action.
    return el.matches(':hover') ? 'hover' : 'miss';
  }
  el.scrollIntoView({block:'center',inline:'center',behavior:'instant'});
  const r=el.getBoundingClientRect(), hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
  const again=buttons();
  if (!matchesPage() || !el.contains(hit) || again.length !== 1 || again[0] !== el) return 'reject';
  if (phase === 'arm') {
    const mark = () => { receipt.received = true; };
    const dispose = () => {
      clearTimeout(timer);
      el.removeEventListener('click',mark,true);
      delete document[key];
    };
    const timer = setTimeout(dispose,5000);
    document[key] = receipt = {el, received:false, dispose};
    el.addEventListener('click',mark,{capture:true,once:true});
    return {x:r.x+r.width/2, y:r.y+r.height/2};
  }
  if (phase !== 'fallback' || receipt.el !== el) return 'reject';
  el.click();
  return 'clicked';
}
function gateScript(url, phase='probe', key='') {
  return '(' + strictGateButton.toString() + ')(...' + JSON.stringify([url,phase,key]) + ')';
}

async function dispatchGateMouse(send, {x,y}, stillHere, checkHover) {
  await send({type:'mouseMoved',x,y,button:'none'});
  if (!stillHere()) return 'reject';
  const hit = await checkHover();
  if (hit !== 'hover' || !stillHere()) return hit === 'miss' ? 'miss' : 'reject';
  await send({type:'mousePressed',x,y,button:'left',buttons:1,clickCount:1});
  if (!stillHere()) return;
  await send({type:'mouseReleased',x,y,button:'left',buttons:0,clickCount:1});
}

async function runGate({state, site, home, active, current, evaluate, dispatchMouse, prepare = async () => () => {}, notify = () => {}, one = false,
  budget = null, now = Date.now, wait = ms => new Promise(r=>setTimeout(r,ms))}) {
  const url = state.url;
  // 点击额度由主进程传入（和其他放行共用一份）；没有它就不点。
  if (!budget || !allowedGate(url,site,home)) return;
  const stillHere = () => active() && current() === url;
  while (state.tries < 3 && stillHere()) {
    // Wait outside the shared queue. Recheck the page and the preference while
    // waiting, then start a fresh readiness window before any mouse action.
    while (stillHere()) {
      const quota = budget.check();
      if (quota.ok) break;
      // 一分钟额度等一下就有；半小时额度用完要等很久，交给用户手动放行，不让界面一直显示「正在自动放行」。
      if (quota.until - now() > 60000) return;
      await wait(Math.max(1, Math.min(1000, quota.until - now())));
    }
    if (!stillHere()) return;
    const deadline = now() + 12000;
    let ready = false;
    while (stillHere() && now() < deadline) {
      const result = await evaluate(gateScript(url));
      if (result === 'ready') { ready=true; break; }
      if (result !== 'wait') return;
      await wait(250);
    }
    if (!ready || !stillHere()) return;
    const clicked = await budget.exclusive(async () => {
      if (!stillHere()) return false;
      if (!budget.check().ok) return 'defer';
      // 后台网页先临时给正常尺寸和焦点，点完撤掉；准备不成就不点、不占额度。
      const restore = await prepare();
      try {
        const key = '__gate_' + randomUUID();
        const point = await evaluate(gateScript(url,'arm',key));
        if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y) || !stillHere()) return false;
        if (!budget.check().ok) return 'defer';
        // Debit once before input. A lost protocol reply can mean navigation, so
        // never replay a mouse command or issue a script click after that error.
        budget.take();
        state.tries++;
        try {
          const result = await dispatchMouse(point,stillHere,()=>evaluate(gateScript(url,'hover',key)));
          if (result === 'reject' || !stillHere()) return false;
          if (result !== 'miss') await wait(500);
          if (!stillHere()) return false;
          return await evaluate(gateScript(url,'fallback',key)) === 'clicked';
        } catch { return false; }
        finally { notify(); }
      } finally { await restore(); }
    }, state);
    if (clicked === 'defer') continue;
    if (!clicked) return;
    const until = now() + 30000;
    while (stillHere() && now() < until) await wait(500);
    if (one) return;
  }
}

module.exports = {AUTO_PASS_GATE, portalTarget, allowedGate, gateScript, dispatchGateMouse, runGate};
