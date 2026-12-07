'use strict';
// 助理会话（CodeAgent）调用 welink-cli 的只读包装：只放行查询类子命令，其余直接拒绝（白名单见 welink.js）。
// 用法（Hub 写进助理工作目录的 welink-ro.cmd 会这样调用）：<Hub 程序> welink-ro.js <welink-cli 参数…>
const W = require('./welink');
const D = require('./data');
const { resolveNames, cleanSeedName, hasChinese } = require('./identity');

// R32：查询被网关拒成「proxy failed」时，给助理一句能转告本人的原因（换过工号最常见），别让它只会复述英文。
function gatewayHint(result, accounts) {
  if (!/proxy\s*failed/i.test(String(result.stdout || '') + String(result.stderr || ''))) return result;
  let wrong = null;
  try { wrong = accounts().mismatch; } catch { /* 读不到就按通用说法 */ }
  const hint = wrong ? `[Hub] ${wrong.text}。请转告用户：到 Hub 助理页 WeLink 一行点「重新登录」，用新账号扫码后再查。`
    : '[Hub] WeLink 服务器拒绝了这次请求（proxy failed）。常见原因：welink-cli 登着的账号和电脑上的 WeLink 不是同一个，或 WeLink 桌面端没登录。请转告用户到 Hub 助理页 WeLink 一行按提示处理。';
  const err = String(result.stderr || '');
  return { ...result, stderr: err + (err && !err.endsWith('\n') ? '\n' : '') + hint + '\n' };
}

async function runReadOnly(args, options = {}) {
  const { run = W.run, cacheDir = process.env.CLAUDE_HUB_ASSISTANT_DIR } = options;
  const blackboard = options.blackboard === undefined ? (run === W.run ? require('./welink-blackboard').sharedBlackboard() : null) : options.blackboard;
  const cli = options.cli || blackboard?.read().cli.path || W.resolveCli({ configured: process.env.CLAUDE_HUB_WELINK_CONFIGURED || '' });
  const welinkAccounts = options.welinkAccounts || (() => /\.[cm]?js$/i.test(String(cli || '')) ? {} : require('./welink-account').read({}));
  W.checkArgs(args);
  if (!args.includes('--help') && (args[0] === 'calendar' && args[1] === 'list' || args[0] === 'meeting' && args[1] === 'query-list'))
    throw new Error('按范围查询会议和日程请用本会话的 welink_meetings MCP；它统一处理日期边界、分页和时区。单场详情可用 meeting info 补查。');
  const { WelinkGate } = require('./welink-gate');
  const gate = options.gate || (blackboard ? new WelinkGate({ blackboard, ...(options.gateOptions || {}) }) : null);
  const execute = (a, opts = {}) => {
    const invoke = () => run(a, { cli, timeoutMs: 60000, ...opts, allowSetup: false });
    return gate ? gate.run(a, invoke, { ...opts, caller: 'welink-ro' }) : invoke();
  };
  const result = gatewayHint(await execute(args), welinkAccounts);
  if (Number(result.code || 0) !== 0 || args[0] !== 'im') return result;
  const sub = args[1];
  if (!['query-history-message', 'query-recent-conversation', 'query-group-member'].includes(sub)) return result;
  const raw = W.parseJsonBig(result.stdout);
  const okCode = c => c === undefined || ['0', '200', 'IM.0000'].includes(String(c));
  if (!raw || !okCode(raw.resultCode) || !okCode(raw.code) || !okCode(raw.error?.error_code)) return result;
  const getIdentity = async () => {
    try { const auth = await execute(['auth', 'status'], { timeoutMs: 5000 }); const state = W.loginState(auth.stdout + '\n' + auth.stderr); if (Number(auth.code || 0) === 0 && (state.ok || state.refreshable)) return state.uid; } catch { /* 姓名不可查时保留原样 */ }
    return undefined;
  };
  const putSeed = (seeds, acct, rawName) => {
    const clean = cleanSeedName(rawName, acct);
    if (!acct || !clean) return;
    const prev = seeds.get(acct);
    if (!prev || (!hasChinese(prev) && hasChinese(clean))) seeds.set(acct, clean);
  };
  if (sub === 'query-history-message') {
    const rows = D.messageRecords(raw);
    if (!rows?.length) return result;
    const identity = await getIdentity();
    const accounts = rows.map(m => String(m.sender ?? m.sender_account ?? m.senderAccount ?? ''));
    const seeds = new Map();
    rows.forEach((m, i) => putSeed(seeds, accounts[i], m.senderName || m.sender_name || m.native_name || ''));
    const gIdx = args.indexOf('--group-id');
    const groupIds = gIdx >= 2 && args[gIdx + 1] ? [args[gIdx + 1]] : [];
    const resolution = await resolveNames({ run: execute, cacheDir, identity, accounts, seeds, groupIds });
    rows.forEach((m, i) => {
      const entry = resolution.entries.get(accounts[i]);
      if (!entry) return;
      // sender 永远保留厂商账号；手机本人识别和其他原始消费者不受显示名影响。
      Object.assign(m, { senderName: entry.name || '', displayName: entry.displayName, ...(entry.duplicate ? { nameDuplicate: true } : {}), nameStatus: entry.status, nameSource: entry.source, nameResolvedAt: entry.resolvedAt || null });
    });
    return { ...result, stdout: JSON.stringify(raw) + '\n' };
  }
  if (sub === 'query-recent-conversation') {
    const rows = D.conversationRecords(raw);
    if (!rows?.length) return result;
    const p2p = rows.filter(c => c && (c.recent_conversation_type === 'CHAT_TYPE_P2P_MSG' || ((!c.group_id || String(c.group_id) === '0') && c.target_account)));
    if (!p2p.length) return result;
    const identity = await getIdentity();
    const accounts = p2p.map(c => String(c.target_account || '')).filter(Boolean);
    const seeds = new Map();
    for (const c of p2p) putSeed(seeds, String(c.target_account || ''), c.native_name || c.staff_name || '');
    const resolution = await resolveNames({ run: execute, cacheDir, identity, accounts, seeds });
    for (const c of p2p) {
      const entry = resolution.entries.get(String(c.target_account || ''));
      if (!entry) continue;
      Object.assign(c, { displayName: entry.displayName, ...(entry.name && !cleanSeedName(c.native_name, c.target_account) ? { native_name: entry.name } : {}), ...(entry.duplicate ? { nameDuplicate: true } : {}), nameStatus: entry.status });
    }
    return { ...result, stdout: JSON.stringify(raw) + '\n' };
  }
  // query-group-member：补充 displayName / memberName，保留原始 memberAccount / account 不变。
  const list = D.listIn(raw, ['memberList', 'members', 'respData', 'data']);
  if (!list.length) return result;
  const pickId = m => String(m?.account ?? m?.userAccount ?? m?.user_account ?? m?.memberAccount ?? m?.staffAccount ?? m?.w3Account ?? '');
  const accounts = list.map(pickId).filter(Boolean);
  if (!accounts.length) return result;
  const identity = await getIdentity();
  const seeds = new Map();
  for (const m of list) putSeed(seeds, pickId(m), m?.chineseName || m?.name || m?.staffName || m?.staff_name || m?.nativeName || m?.native_name || m?.nickName || m?.userName || '');
  const resolution = await resolveNames({ run: execute, cacheDir, identity, accounts, seeds });
  for (const m of list) {
    const entry = resolution.entries.get(pickId(m));
    if (!entry) continue;
    Object.assign(m, { memberName: entry.name || '', displayName: entry.displayName, ...(entry.duplicate ? { nameDuplicate: true } : {}), nameStatus: entry.status });
  }
  return { ...result, stdout: JSON.stringify(raw) + '\n' };
}

if (require.main === module) (async () => {
  try {
    const args = process.argv.slice(2);
    // 初始化邮件及登录均由 Hub 主进程维护，Agent 包装只允许查询。
    const result = await runReadOnly(args);
    process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    process.exitCode = result.code || 0;
  } catch (error) {
    process.stderr.write(error.message + '\n');
    process.exitCode = 2;
  }
})();

module.exports = { runReadOnly };
