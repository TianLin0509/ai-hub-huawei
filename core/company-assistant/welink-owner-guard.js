'use strict';
// 对外写命令（发消息、发图片文件、撤回、拉人）的统一把关（2026-12-22）：
//   一、内容产生时就带上当时的账号 expectUid：草稿、待发回答、补发队列各自存着；没带的在进入 WeLink 请求队列前补上（stamp）。
//   二、真正起命令前只在一处核对（assertOwner，由 welink-home.js 调用）：实际要用的凭据不是这个账号就不发。
//   三、没发的留一条记录（recordDropped）：只写时间、来源、命令名，不写账号和内容。
// 起因：登录失效期间或排队期间换了登录账号，旧账号的内容会被新账号发出去；逐个入口各查一遍总有漏的。
const fs = require('node:fs'), path = require('node:path');
const { same } = require('./welink-account');
const CODE = 'WELINK_ACCOUNT_CHANGED', KEEP_BYTES = 256 * 1024;

const isWrite = (opts = {}) => !!(opts.sendGroup || opts.sendUser || opts.sendMedia || opts.recall || opts.addMember);
const stamp = (opts = {}, uid = '') => (isWrite(opts) && !opts.expectUid && uid ? { ...opts, expectUid: String(uid) } : opts);

// credUid：实际凭据里写的账号；readStatus()：用同一份凭据跑 auth status。凭据里的写法对不上时以登录状态为准，免得误拦本人。
async function assertOwner(opts, { credUid = '', readStatus }) {
  const want = String(opts?.expectUid || '').trim();
  if (!want || same(credUid, want)) return;
  let uid = '';
  try {
    const r = await readStatus(), st = require('./welink').loginState(`${r?.stdout || ''}\n${r?.stderr || ''}`);
    if (r?.code === 0 && (st.ok || st.refreshable)) uid = st.uid || '';
  } catch { /* 查不到按对不上处理 */ }
  if (!same(uid, want)) throw Object.assign(new Error(uid ? 'WeLink 账号已改变，这条没有发出，请重新确认' : '确认不了当前 WeLink 账号，这条没有发出，请重新登录后再试'), { code: CODE });
}

function recordDropped(dataDir, { at, caller = '', args = [] }) {
  try {
    const dir = path.join(dataDir, 'logs'), file = path.join(dir, 'welink-owner-dropped.jsonl');
    fs.mkdirSync(dir, { recursive: true });
    try { if (fs.statSync(file).size > KEEP_BYTES) fs.renameSync(file, file + '.old'); } catch { /* 还没有这个文件 */ }
    fs.appendFileSync(file, JSON.stringify({ at: new Date(at).toISOString(), caller, command: args.slice(0, 2).join(' '), reason: 'account-changed' }) + '\n', 'utf8');
  } catch (e) { console.warn('[welink-owner-guard] 没记下这条：', e.message); }
}

module.exports = { CODE, isWrite, stamp, assertOwner, recordDropped };
