'use strict';
// 往 CodeAgent 终端里打一条「/命令」之后，怎么知道它真的进了输入框、真的执行了。卡片代输和终端会话直接发共用。
// 依据是绿区真机 2026-12-25 的录屏：命令执行后 0.3 秒内对话区回显「┃  /about」；打开菜单时输入框消失、底部是操作说明。
const submit = () => require('./pty-prompt-submit');
const squash = text => String(text || '').replace(/\s+/g, '');

// 输入框里现在的字（去掉空白，折行也能比）：空框和占位提示是 ''，认不出输入框是 null。
function boxText(lines, raw = '') {
  const box = submit().codeAgentInputBox(lines);
  if (!box) return null;
  return submit().codeAgentInputState(lines, raw) === 'empty' ? '' : squash(submit().codeAgentInputRows(lines, box.at).join(''));
}
// 对话区里这条命令的回显：返回「有几条、最后一条在第几行」，没有是 ''。打字前先记一次，免得把上一次的同名命令当成这一次的。
function commandEcho(lines, raw) {
  const name = String(raw).trim().split(/\s+/)[0], at = [];
  (lines || []).forEach((line, i) => { const m = /^\s*┃\s+(\/\S+)/.exec(String(line || '')); if (m && m[1] === name) at.push(i); });
  return at.length ? `${at.length}@${at.at(-1)}` : '';
}
// 菜单底部的操作说明：「Open enter | Exit esc」「Navigate ↑↓ | Connect enter | Back esc」。
// 只看最后几行、要用「|」隔开且以键名收尾：对话里的「Please enter your API key」「Press esc to cancel」不算。
function menuShown(lines) {
  return (lines || []).map(line => String(line || '').trim()).filter(Boolean).slice(-6).some(line => {
    const parts = line.split('|').map(part => part.trim());
    return parts.length > 1 && parts.some(part => /^[A-Za-z][A-Za-z ]* (?:enter|esc)$/i.test(part));
  });
}
// 命令完整地在框里：后面跟着输入框自己的参数提示（灰字）也算；叠成两遍的不算。
function typedInBox(text, raw) {
  const want = squash(raw);
  return !!text && (text === want || text.startsWith(want) && !text.slice(want.length).startsWith('/'));
}
// 回车之后看一眼：'executed' 有结果或菜单，'pending' 还在框里，null 还看不出来。
function commandState(lines, raw, before = '') {
  const text = boxText(lines, raw);
  if (text?.startsWith(squash(raw))) return 'pending';
  const echo = commandEcho(lines, raw);
  return (echo && echo !== before) || (text === null && menuShown(lines)) ? 'executed' : null;
}
// 每 0.1 秒看一眼，最多 maxMs；alive() 变假就停。到点还没有依据返回 'pending' 或 'unknown'。
async function waitOutcome(readLines, raw, before, { maxMs = 8000, alive = () => true, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const until = Date.now() + maxMs;
  let state = null;
  while (alive()) {
    state = commandState(await readLines(), raw, before);
    if (state === 'executed') return state;
    if (Date.now() >= until) break;
    await sleep(100);
  }
  return alive() && state === 'pending' ? 'pending' : 'unknown';
}

module.exports = { boxText, commandEcho, menuShown, typedInBox, commandState, waitOutcome, squash };
