'use strict';
// 做法同 answer-bench：先 --help 看支持哪些参数；低档模型按顺序试，第一个调通的留下；全部不通就退回只用规则，并把原因告诉界面。
// 进程全部隐藏窗口（windowsHide）；超时或取消时结束整个进程树。只发页文字的前 600 字，结果只留本机。
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { withDeadline, waitForProcess } = require('../help-ask/request-lifecycle');

const DEFAULT_MODELS = ['deepseek-v4.1-flash-1017', 'GLM-5.2-WX-Auto'];
const BATCH_TIMEOUT_MS = 4 * 60000;

// 起一次 codeagent：cmd 的 call 让 .cmd/.bat 包装设好证书与代理（同 codeagent-serve）。返回 { code, stdout, stderr, timedOut, aborted }。
// lifecycle：给了用途名（如 'help-ask'）就把这个子进程登记到生命周期管家的 codeagent-print 类（core/child-lifecycle.js）：
// 超时没收掉的按 PID 结束整棵树，Hub 崩了下次启动按 PID + 启动时间清遗留。只登记、不排名额（答疑等是用户在等的事）。
function runOnce({ command, args, input = '', cwd, env, timeoutMs, signal, onActivity = () => {}, spawnImpl = spawn, lifecycle = '', childLifecycle = null }) {
  let stdout = '', stderr = '', regId = '', registry = null, childPid = 0;
  // 进程还活着（超时收尾没收掉）就留着登记，交给生命周期管家的看门狗到点强收；已退出才注销。
  const unregister = () => {
    if (!regId || !registry) return;
    if (childPid && require('../child-lifecycle').pidAlive(childPid)) return;
    try { registry.unregister(regId); } catch { /* 登记表写不了不影响结果 */ }
    regId = '';
  };
  return withDeadline(({ signal: requestSignal }) => new Promise(resolve => {
    const head = /^[A-Za-z0-9_.-]+$/.test(command) ? command : `"${path.normalize(String(command).replace(/"/g, ''))}"`;
    const line = [head, ...args.map(a => /^[A-Za-z0-9_.=:,-]+$/.test(a) ? a : `"${String(a).replace(/"/g, '')}"`)].join(' ');
    let child;
    try {
      child = process.platform === 'win32'
        ? spawnImpl('cmd.exe', ['/d', '/s', '/c', `"call ${line}"`], { cwd, env, windowsHide: true, windowsVerbatimArguments: true })
        : spawnImpl('/bin/sh', ['-c', line], { cwd, env, windowsHide: true });
    } catch (error) { resolve({ code: -1, stdout: '', stderr: error.message }); return; }
    if (lifecycle && child && child.pid) {
      try {
        registry = childLifecycle || require('../child-lifecycle').getChildLifecycle();
        childPid = child.pid;
        regId = registry.register({ pid: child.pid, kind: 'codeagent-print', purpose: String(lifecycle), maxLifeMs: (Number(timeoutMs) || 60000) + 15000 });
      } catch { registry = null; regId = ''; }
    }
    const completion = waitForProcess(child, { signal: requestSignal, onActivity });
    child.stdout?.on('data', d => { stdout += d; });
    child.stderr?.on('data', d => { stderr += d; });
    completion.then(code => resolve({ code, stdout, stderr, timedOut: false, aborted: false }),
      error => resolve({ code: null, stdout, stderr: stderr + error.message, timedOut: !!error.timedOut, aborted: !!signal?.aborted }));
    child.stdin?.on?.('error', () => { /* EPIPE 以退出结果为准 */ });
    try { child.stdin?.end(input); } catch { /* 进程已退出 */ }
  }), { signal, timeoutMs }).catch(error => ({ code: null, stdout, stderr: stderr + error.message, timedOut: !!error.timedOut, aborted: !!signal?.aborted }))
    .finally(unregister);
}

// 回复取正文：--output-format json 时是一个 result 事件；不认这个参数的旧版直接是正文。
function replyText(stdout) {
  const text = String(stdout || '').trim();
  for (const line of text.split(/\r?\n/).reverse()) {
    const t = line.trim(); if (!t.startsWith('{')) continue;
    let ev; try { ev = JSON.parse(t); } catch { continue; }
    if (ev?.type !== 'result') continue;
    if (ev.is_error) throw new Error(String(ev.result || '模型返回错误'));
    return String(ev.result || '');
  }
  return text;
}

// 先去掉终端控制码、边框字符再截断（Issue #132 返工：先截后清会把报错正文截没，只剩一串控制码）。
const short = (s, n = 160) => require('../ansi-utils').cleanReason(s, n + 1);

// runtime：接口优先（2026-12-05，core/interface-first.js）。每批页面正文已在提问里拼好，先经本机公司模型接口单轮判一批
// （批量任务按低优先级排队，让字幕、对话先走）；没注入运行时、「方式」不是接口或接口不可用时走下面的 codeagent -p。
function createCodeAgentChannel({ dataDir, choiceDataDir = dataDir, cwdRoot = dataDir, models = [], env = process.env, timeoutMs = BATCH_TIMEOUT_MS, spawnImpl = spawn, findCommand = null, resolveConfig = null, runtime = null } = {}) {
  const IF = require('../interface-first');
  let interfaceModel = '';
  const wanted = [...new Set([...models.filter(Boolean), ...DEFAULT_MODELS])];
  let selectedFailure = null;
  let help = null, picked = '', tried = new Set(), lastReason = '';
  const cwd = path.join(cwdRoot, 'ppt-map', 'agent-cwd');
  function launch() {
    const found = (findCommand || (c => require('../community-setup').findCommand(c, env)))('codeagent');
    if (!found) return { ok: false, reason: '这台电脑没找到 CodeAgent 命令行，先只用规则分类' };
    const config = (resolveConfig || (e => require('../codeagent-config').resolveCodeAgentConfig(e)))(env);
    const childEnv = { ...env };
    try { require('../codeagent-launch-env').applyAccountEnv(childEnv, { configDirEnv: config.configDirEnv, configDir: config.configDir }); }
    catch { /* 读不到号池时按 CLI 默认账号 */ }
    // 不让这个临时进程的 hook 冒充 Hub 会话（同 codeagent-serve）
    for (const key of Object.keys(childEnv)) if (/^CLAUDE_HUB_(?:SESSION_ID|PORT|TOKEN)$|^CODEAGENT_HUB_/.test(key)) delete childEnv[key];
    return { ok: true, command: config.command || found, env: childEnv, configDir: config.configDir, configDirEnv: config.configDirEnv };
  }
  function args(model) {
    const a = ['-p', '--model', model];
    const supports = flag => !help || help.includes(flag);
    if (supports('--output-format')) a.push('--output-format', 'json');
    if (supports('--effort')) a.push('--effort', 'low');
    if (supports('--max-turns')) a.push('--max-turns', '1');
    if (supports('--disable-update')) a.push('--disable-update');
    // 分类是纯文字问答：--help 探测到时加精简参数（--bare、空 MCP 配置、关工具），不起插件、不跑 hook（core/codeagent-print-args.js）。
    if (help) a.push(...require('../codeagent-print-args').leanPrintArgs({ help, mcpConfigFile: require('../codeagent-print-args').emptyMcpConfigFile(cwd) }));
    return a;
  }
  async function probe({ signal } = {}) {
    selectedFailure = null; // 用户再次启动库地图更新时才重新检测，不在每一批里重试坏线路。
    if (runtime && await IF.willUseInterface('pptMap', { runtime })) return { available: true, model: interfaceModel || '公司模型接口', reason: '' };
    const selected = require('../feature-agent-choice').resolve(choiceDataDir, 'pptMap').selected;
    if (selected) return { available: true, model: selected.model || selected.kind, reason: '' };
    const l = launch();
    if (!l.ok) { lastReason = l.reason; return { available: false, reason: l.reason }; }
    tried.clear(); // 每次更新库地图都重新试候选模型：上次不通、这次可能已开通
    if (help === null) {
      fs.mkdirSync(cwd, { recursive: true });
      const r = await runOnce({ command: l.command, args: ['--help'], cwd, env: l.env, timeoutMs: 60000, signal, spawnImpl });
      if (r.aborted) { help = null; return { available: false, reason: '已取消' }; }
      help = String(r.stdout || '');
      if (r.code !== 0 && !help.includes('-p')) { help = null; lastReason = 'CodeAgent 命令行打不开：' + short(r.stderr || r.stdout || `退出码 ${r.code}`); return { available: false, reason: lastReason }; }
    }
    return { available: true, model: picked || wanted[0], reason: '' };
  }
  async function run(prompt, opts = {}) {
    if (!runtime) return runLegacy(prompt, opts);
    try {
      return await IF.interfaceFirst({
        feature: 'pptMap', prompt, timeoutMs, signal: opts.signal, runtime, priority: 'low',
        legacyLabel: 'CodeAgent 一问一答', legacy: note => { if (note) { interfaceModel = ''; lastReason = note.text; } return runLegacy(prompt, opts); },
        onMetric: m => { if (m.mode === 'interface') opts.onAttempt?.(); },
        wrap: (text, info) => { interfaceModel = info.model || '公司模型接口'; return text; },
      });
    } catch (error) {
      // 登录失效：换 codeagent -p 也是同一个登录，本次直接改用规则分类（channelDown），不连环重试
      if (error?.kind === 'auth') { lastReason = error.message; throw Object.assign(error, { channelDown: true }); }
      throw error;
    }
  }
  async function runLegacy(prompt, { signal, onAttempt } = {}) {
    const selected = require('../feature-agent-choice').resolve(choiceDataDir, 'pptMap').selected;
    if (selected) {
      const key = JSON.stringify(selected);
      if (selectedFailure?.key === key) throw Object.assign(new Error(selectedFailure.reason), { channelDown: true });
      onAttempt?.();
      try { return await require('../feature-agent-run').run(selected, prompt, { dataDir, env, signal, timeoutMs }); }
      catch (error) {
        if (signal?.aborted || error.aborted) throw Object.assign(error, { aborted: true });
        lastReason = `所选 ${require('../feature-agent-choice').LABELS[selected.kind] || selected.kind} 失败，本次改用规则分类：${error.message}`;
        selectedFailure = { key, reason: lastReason };
        throw Object.assign(new Error(lastReason), { channelDown: true });
      }
    }
    const l = launch();
    if (!l.ok) throw Object.assign(new Error(l.reason), { channelDown: true });
    fs.mkdirSync(cwd, { recursive: true });
    // 先用调通过的模型；它失败了（不是超时）就接着试其余候选，调通的留下；全部不通 → channelDown，本次改为只用规则。
    // 单批超时只让这一批待重试，不连带把每个候选都等一遍。
    const order = [...(picked ? [picked] : []), ...wanted.filter(m => m !== picked && !tried.has(m))];
    if (!order.length) throw Object.assign(new Error(lastReason || 'CodeAgent 调不通'), { channelDown: true });
    let lastError = '';
    for (const model of order) {
      if (signal?.aborted) throw Object.assign(new Error('已取消'), { aborted: true });
      onAttempt?.();  // 每真起一次模型进程记一次（候选重试也算），额度提示不少报
      // 模型经 --settings 文件指定，不带 --model：--model 会改写用户账号的默认模型（12-23 绿区实测）。
      const r = await require('../company-proxy/codeagent-model-pin.cjs').withPinnedModel(args(model),
        a => runOnce({ command: l.command, args: a, input: prompt, cwd, env: l.env, timeoutMs, signal, spawnImpl, lifecycle: 'ppt-map' }),
        { help, dir: cwd, env: l.env, configDir: l.configDir, configDirEnv: l.configDirEnv });
      if (r.aborted) throw Object.assign(new Error('已取消'), { aborted: true });
      let text = '';
      lastError = '';
      try { text = r.code === 0 ? replyText(r.stdout) : ''; } catch (error) { lastError = error.message; }
      if (r.code === 0 && text) { picked = model; return text; }
      lastError = lastError || (r.timedOut ? `等了 ${Math.round(timeoutMs / 60000)} 分钟没回` : short(r.stderr || r.stdout || `退出码 ${r.code}`));
      if (model === picked && r.timedOut) throw new Error(`模型 ${model}：${lastError}`);
      tried.add(model);
      if (model === picked) picked = null;
    }
    lastReason = `CodeAgent 调不通（试了 ${wanted.join('、')}）：${lastError}`;
    throw Object.assign(new Error(lastReason), { channelDown: true });
  }
  return { probe, run, model: () => {
    if (interfaceModel) return interfaceModel;
    const selected = require('../feature-agent-choice').resolve(choiceDataDir, 'pptMap').selected;
    return selected ? selected.model || selected.kind : picked;
  }, reason: () => lastReason };
}

module.exports = { createCodeAgentChannel, runOnce, replyText, DEFAULT_MODELS };
