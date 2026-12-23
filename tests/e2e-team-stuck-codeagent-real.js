'use strict';
// 只观察空用户目录下的首次交互，不按键、不登录、不发任务或模型请求，不回传终端内容。
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { setTimeout: delay } = require('node:timers/promises');
const { teamStuckEnv, checkAssistantHome } = require('./helpers/team-stuck-env');

async function main() {
  const result = { ok: false, cli: false, attached: false, screen: 'none', wakes: 0, received: 0 };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'team-real-'));
  let proc, service, exited, closed = false;
  try {
    const env = teamStuckEnv(dir);
    Object.assign(process.env, env);
    const { createTeamService } = require('../main/team/service');
    const { codeagentInstallDir } = require('../core/codeagent-config');
    const { resolveCodeAgentCli } = require('../core/company-proxy/codeagent-cli-path.cjs');
    const { renderRows } = require('../core/hub-phone/session-chat');
    const { NEEDS_LOGIN } = require('../core/codeagent-model-probe');
    const { describeMenu } = require('../core/pty-choice-menu');
    const { file } = resolveCodeAgentCli(codeagentInstallDir());
    if (!file || !fs.existsSync(file) || path.basename(file).toLowerCase() !== 'codeagentcli.exe') throw Error('no-installed-cli');
    env.WT_SESSION = 'ai-hub';
    const cols = 120, rows = 30;
    proc = require('node-pty').spawn(file, ['--disable-update'], { name: 'xterm-256color', cols, rows, cwd: dir, env });
    result.cli = !!proc.pid;
    exited = new Promise(resolve => proc.onExit(() => { closed = true; resolve(); }));
    let text = '', rev = 0;
    proc.onData(data => { text = (text + data).slice(-48000); rev++; });
    const lead = 'lead-test-001', sid = 'member-test-001';
    const sessions = new Map([lead, sid].map(id => [id, {
      info: { id, kind: 'codeagent', title: id, cwd: dir, status: 'idle', agentRuntime: 'pty' }, pty: id === sid ? proc : null,
    }]));
    const manager = {
      sessions, getSession: id => sessions.get(id)?.info, getAllSessions: () => [...sessions.values()].map(x => x.info),
      getSessionBuffer: id => id === sid ? text : '', getSessionOutputRevision: () => rev,
      isAgentTurnActive: () => false, getGroupChatLastActivity: () => 0,
      updateSessionMeta: (id, patch) => Object.assign(sessions.get(id).info, patch),
    };
    service = createTeamService({
      sessionManager: manager, getHubDataDir: () => env.CLAUDE_HUB_DATA_DIR, logger: { warn() {} },
      submitPrompt: async (id, msg) => {
        if (id !== lead) return { ok: false, notSent: true, stopped: true };
        if (/等待(?: CodeAgent 登录|确认)已满 3 分钟/.test(msg)) result.received++;
        return { ok: true };
      },
    });
    result.attached = service.attachSessions({ parentSid: lead, sids: [sid] }).attached.includes(sid);
    if (!result.attached) throw Error('attach');
    const start = Date.now();
    while (!closed && Date.now() - start < 45000) {
      await delay(1000);
      const lines = await renderRows({ text, cols, rows });
      if (NEEDS_LOGIN.test(lines.filter(s => s.trim()).slice(-6).join('\n'))) { result.screen = 'login'; break; }
      const menu = describeMenu(lines);
      if (menu && !menu.auto) { result.screen = menu.kind; break; }
    }
    result.hasOutput = rev > 0;
    if (closed || result.screen === 'none') throw Error(closed ? 'early-exit' : 'no-recognized-prompt');
    const first = Date.now();
    service.start();
    service.watch();
    const count = () => service.teamOfLead(lead).messages.filter(x => x.wake && x.to === 'lead' &&
      /等待(?: CodeAgent 登录|确认)已满 3 分钟/.test(x.text)).length;
    await delay(175000);
    if (closed || count()) throw Error(closed ? 'cli-exit' : 'too-soon');
    await delay(7000);
    service.watch();
    await delay(2000);
    service.watch();
    await delay(2000);
    result.wakes = count();
    result.elapsedS = Math.round((Date.now() - first) / 1000);
    result.ok = !closed && result.cli && result.wakes === 1 && result.received === 1;
  } catch (e) {
    result.failure = /^[a-z-]+$/.test(e.message) ? e.message : e.code || 'runtime';
  } finally {
    service?.freeze();
    service?.stop();
    if (proc && !closed) { proc.kill(); await Promise.race([exited, delay(5000, null, { ref: false })]); }
    result.closed = closed;
    if (!closed) result.ok = false;
    checkAssistantHome(dir);
    if (!proc || closed) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    console.log(JSON.stringify(result));
    process.exitCode = result.ok ? 0 : 1;
  }
}
if (require.main === module) main().catch(() => { console.error('real CLI fixture cleanup failed'); process.exitCode = 1; });
