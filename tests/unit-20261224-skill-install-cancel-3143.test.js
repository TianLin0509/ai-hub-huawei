'use strict';
// #3143：安装官方技能时点「取消」没反应，安装照常跑完。用真实子进程当官方命令，走真实的取消入口。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { AgcInstaller } = require('../core/skill-plaza/agentcenter-cloud');
const { SkillPlazaService } = require('../core/skill-plaza/service');
const { runInstall, cancelInstall } = require('../main/ipc/skill-install-task');
const ID = 'demo-skill', sleep = ms => new Promise(r => setTimeout(r, ms));
function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-cancel-')); t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const dir = path.join(home, '.claude', 'skills', ID), started = path.join(home, 'started');
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  // 假官方命令：先写半份，2.5 秒后写完整（真实命令约 60 秒）。
  const script = path.join(home, 'agc.js');
  fs.writeFileSync(script, `const fs=require('fs'),d=${JSON.stringify(dir)};fs.mkdirSync(d,{recursive:true});fs.writeFileSync(d+'/half.txt','half');fs.writeFileSync(${JSON.stringify(started)},'1');setTimeout(()=>fs.writeFileSync(d+'/SKILL.md','---\\nname: ${ID}\\ndescription: official\\n---\\nnew'),2500);`);
  const cmd = path.join(home, process.platform === 'win32' ? 'agentcenter.cmd' : 'agentcenter');
  fs.writeFileSync(cmd, process.platform === 'win32' ? `@"${process.execPath}" "${script}"\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`, { mode: 0o755 });
  const agc = new AgcInstaller({ homeDir: home, env: { ...process.env, USERPROFILE: home, HOME: home }, domainFn: () => '', netEnv: e => e });
  agc.find = () => cmd; agc.present = () => true;
  const cloud = { status: () => ({ enabled: true }), overview: async () => ({ items: [] }), search: async () => ({ items: [] }) };
  const svc = new SkillPlazaService({ dataDir: path.join(home, 'data'), homeDir: home, findInstall: () => '', locateInstall: async () => ({ file: '' }), codeagentDir: () => path.join(home, 'none'), log() {}, inline: true, cloud, agc, catalog: () => ({ rows: [] }) });
  svc.targets = () => [{ id: 'claude', label: 'Claude Code', present: true, dir: path.dirname(dir) }];
  const sender = { send() {}, once() {}, removeListener() {} };
  const go = async () => {
    const at = Date.now(), run = runInstall(sender, 'request-1', task => svc.cloudInstall({ kind: 'skill', id: ID }, task)).then(value => ({ value }), error => ({ error }));
    for (let i = 0; i < 100 && !fs.existsSync(started); i++) await sleep(50);
    assert.ok(fs.existsSync(started), '官方命令已在写入');
    assert.equal(cancelInstall(sender, 'request-1'), true);
    const r = await run; await sleep(Math.max(0, at + 4500 - Date.now())); return r;
  };
  return { dir, go };
}
test('写到一半点取消：命令被结束，不留半成品，提示「已取消安装」', async t => {
  const s = setup(t), r = await s.go();
  assert.equal(r.error?.message, '已取消安装', JSON.stringify(r.value));
  assert.equal(fs.existsSync(s.dir), false);
});
test('原来有用户自己的同名技能：取消后原样放回', async t => {
  const s = setup(t); fs.mkdirSync(s.dir); fs.writeFileSync(path.join(s.dir, 'SKILL.md'), 'mine');
  const r = await s.go();
  assert.equal(r.error?.message, '已取消安装', JSON.stringify(r.value));
  assert.deepEqual(fs.readdirSync(s.dir), ['SKILL.md']);
  assert.equal(fs.readFileSync(path.join(s.dir, 'SKILL.md'), 'utf8'), 'mine');
});
