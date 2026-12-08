'use strict';
// 「一键领取免费 key」的界面公共部分（2026-12-08）：首页卡片和启动中心就地配置共用。
// 点下去立刻进入「领取中」，每秒刷新已用时间，主进程推来的阶段原样显示；必有终态：成功、或一句原因 + 重试 / 打开网站。
// 网关地址取自 core/api-gateway.js 的默认网关（已获准随包发布），不另写地址。
const SITE_URL = (() => {
  try { return new URL(require('../core/api-gateway').DEFAULT_BASE_URL).origin.replace(/^http:/i, 'https:') + '/'; } catch { return ''; }
})();
const EXPECT_TEXT = '通常 15–40 秒';

// 只有公司版才有这个入口（网关只在公司内网可达）。
function claimAvailable() {
  try { return !!SITE_URL && require('../core/distribution').target === 'company'; } catch { return false; }
}

// 跑一趟领取。onTick({ text, seconds }) 每秒和每次阶段变化都会调；返回主进程的结果（ok / code / error / gateway …）。
async function runClaim({ ipcRenderer, useFor = [], onTick = () => {} }) {
  const started = Date.now();
  let text = '正在启动后台浏览器…';
  const tick = () => { try { onTick({ text, seconds: Math.floor((Date.now() - started) / 1000) }); } catch { /* 界面已关 */ } };
  const onProgress = (_event, p) => { if (p && p.text) { text = p.text; tick(); } };
  ipcRenderer.on('api-gateway:claim-progress', onProgress);
  const timer = setInterval(tick, 1000);
  tick();
  try { return await ipcRenderer.invoke('api-gateway:claim-free', { useFor }); }
  catch (error) { return { ok: false, code: 'failed', error: '没领到 key：' + error.message }; }
  finally { clearInterval(timer); ipcRenderer.removeListener('api-gateway:claim-progress', onProgress); }
}

// 进行中的一行字：「正在…（已用 12 秒，通常 15–40 秒）」。
function busyLine(progress) {
  const p = progress || {};
  return `${p.text || '正在领取…'}（已用 ${p.seconds || 0} 秒，${EXPECT_TEXT}）`;
}

// 领到的 key 存在哪：默认源看 result.gateway，另存的源按 sourceId 从 result.sources 里取（模型数、默认模型都用它自己的，不拿默认源充数）。
function savedView(result) {
  if (result?.target === 'source') {
    const s = (result.sources || []).find(x => x && x.id === result.sourceId) || null;
    return { target: 'source', sourceId: result.sourceId || '', label: s?.label || '免费模型（W3 领取）', models: s?.models || [], model: s?.model || '' };
  }
  const g = result?.gateway || {};
  return { target: 'default', sourceId: 'default', label: '', models: g.models || [], model: g.model || '' };
}

// 成功后的一句补充说明。
function successNote(result) {
  const parts = [];
  if (result?.target === 'source') {
    const v = savedView(result);
    parts.push(`你原来的 key 保持不变，免费 key 另存为 API 源「${v.label}」（${v.models.length} 个模型），新建会话时在模型卡里选它`);
  }
  if (result?.checkin?.done) parts.push(result.checkin.already ? '今天已签到' : '已自动签到补充额度');
  return parts.join('；');
}

function openSite() {
  try { require('electron').shell.openExternal(SITE_URL); } catch { /* 打不开就算了 */ }
}

module.exports = { claimAvailable, runClaim, busyLine, successNote, savedView, openSite, SITE_URL, EXPECT_TEXT };
