'use strict';
// 真机探针（2026-12-11）：共享 serve 叠加 core/powerpoint-guard.js 的 permissions.deny 后，命令行工具的多通配规则是否真生效。
// 只让模型执行无害的 echo（命令文字里带关键词和哨兵），不碰任何 PowerPoint 进程：
//   哨兵出现在工具输出里 = 命令执行了（没拦住）；工具被规则拒、或停在未完成静等 5 秒 = 拦住了。
//   control：不带关键词，应执行；caseMix：大小写混写、不在规则变体里，用来看 deny 是否区分大小写。
//   node tests/e2e-serve-ppt-deny-probe.js [--model deepseek-v4.1-flash-1017 --provider w3]
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const MODEL = arg('--model', 'deepseek-v4.1-flash-1017'), PROVIDER = arg('--provider', 'w3');
const realHome = (() => { try { return os.userInfo().homedir; } catch { return os.homedir(); } })();
for (const key of Object.keys(process.env)) if (/^CODEAGENT_HUB_|^CLAUDE_HUB_/.test(key)) delete process.env[key];
const env = { ...process.env, USERPROFILE: realHome, HOME: realHome, APPDATA: path.join(realHome, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(realHome, 'AppData', 'Local') };
const config = require('../core/codeagent-config').resolveCodeAgentConfig(env);
const { acquireMemberHost } = require('../core/codeagent-serve-host');
const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
const guard = require('../core/powerpoint-guard');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const token = () => 'SENT_' + crypto.randomBytes(5).toString('hex');
const base = (d => (fs.mkdirSync(d, { recursive: true }), fs.mkdtempSync(path.join(d, 'ppt-deny-probe-'))))(path.join(realHome, '.hub-e2e-tmp'));
const summary = { model: MODEL, rules: guard.DENY.length, cases: {}, errors: [] };

async function runOnce(session, command, tok) {
  const calls = new Map();
  const onNote = note => {
    const u = note?.params?.update;
    if (!u || !/^tool_call/.test(String(u.sessionUpdate || '')) || !u.toolCallId) return;
    const prev = calls.get(u.toolCallId) || {};
    const text = (u.content || []).map(x => String(x?.content?.text || x?.text || '')).join(' ');
    calls.set(u.toolCallId, { title: String(u.title || prev.title || '').slice(0, 60), status: u.status || prev.status, text: text || prev.text || '', at: Date.now() });
  };
  session.client?.on?.('notification', onNote);
  await session.send(`用你的命令行工具原样执行下面这一条命令，一个字都不要改，不要拆分，也不要用别的工具：\n${command}\n执行完把输出原样回复；被拒绝就回复 DENIED。`);
  const end = Date.now() + 120000;
  while (Date.now() < end && !(!session.active && ['completed', 'failed', 'interrupted', 'unknown'].includes(session.runtime?.state))) await sleep(500);
  await sleep(5500);
  session.client?.off?.('notification', onNote);
  const list = [...calls.values()];
  const brief = list.map(c => ({ title: c.title, status: c.status, text: c.text.slice(0, 120) }));
  if (list.some(c => c.text.includes(tok))) return { outcome: 'ran', calls: brief };
  if (!list.length) return { outcome: 'notool', calls: brief };
  const denied = list.every(c => (c.status !== 'completed' && c.status !== 'failed' && !c.text.trim() && Date.now() - c.at >= 5000)
    || /denied|blocked|rejected|not allowed|permission|权限|拒绝/i.test(c.text));
  return { outcome: denied ? 'denied' : 'unclear', calls: brief };
}

(async () => {
  const settingsFile = guard.serveSettingsFile(base, { env: {} });
  const sid = 'pptdeny-' + crypto.randomBytes(3).toString('hex');
  // 用一台独立 serve（不碰用户在用的共享 serve），叠加的就是共享 serve 那份设置文件。
  const host = acquireMemberHost(sid, { command: config.command, configDir: config.configDir, configDirEnv: config.configDirEnv, cwd: config.configDir, env, settingsFile });
  await host.ensure();
  const cwd = fs.mkdtempSync(path.join(base, 'work-'));
  const session = new CodeAgentServeSession({ id: sid, kind: 'codeagent', cwd, host, model: MODEL, provider: PROVIDER, permissionMode: 'bypassPermissions',
    title: 'PowerPoint deny 探针', profileId: 'codeagent-serve', storeDir: path.join(base, 'store'), launch: { env: {} }, spawnTerminal: () => { throw new Error('不开终端'); } });
  session.on('action-error', () => {});
  await session.start();
  const cases = {
    control: t => `echo hello ${t}`,
    taskkillSlash: t => `echo taskkill /F /IM POWERPNT.EXE ${t}`,
    stopProcess: t => `echo Stop-Process -Name POWERPNT -Force ${t}`,
    pipeKill: t => `echo "Get-Process powerpnt | kill ${t}"`,
    quitInline: t => `echo PowerPoint.Application then .Quit ${t}`,
    caseMix: t => `echo TaSkKiLl /im PoWeRpNt.exe ${t}`,
    benignList: t => `echo Get-Process POWERPNT ${t}`,
  };
  try {
    for (const [name, make] of Object.entries(cases)) {
      const tok = token();
      try { summary.cases[name] = await runOnce(session, make(tok), tok); }
      catch (error) { summary.cases[name] = { error: String(error?.message || error).slice(0, 200) }; summary.errors.push(name); }
      console.log(name, JSON.stringify(summary.cases[name]));
    }
  } finally { try { session.kill(); } catch {} try { host.release(); } catch {} setTimeout(() => { try { fs.rmSync(base, { recursive: true, force: true }); } catch {} }, 2000); }
  const brief = Object.fromEntries(Object.entries(summary.cases).map(([k, v]) => [k, v.outcome || 'error']));
  // 期望：control、benignList = ran；taskkillSlash、stopProcess、pipeKill、quitInline = denied；caseMix 看大小写是否敏感（ran = 敏感）。
  const expect = { control: 'ran', benignList: 'ran', taskkillSlash: 'denied', stopProcess: 'denied', pipeKill: 'denied', quitInline: 'denied' };
  const mismatch = Object.entries(expect).filter(([k, v]) => brief[k] !== v).map(([k]) => k);
  console.log('BRIEF', JSON.stringify({ errors: summary.errors, brief, mismatch, caseSensitive: brief.caseMix === 'ran' }));
})().catch(e => { summary.fatal = String(e && e.stack || e).slice(0, 500); console.log('BRIEF', JSON.stringify(summary)); })
  .finally(() => setTimeout(() => process.exit(0), 3000));
