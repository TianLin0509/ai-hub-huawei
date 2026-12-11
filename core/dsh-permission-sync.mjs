// Hub permission sync for DSH card (ACP) hosts — Issue #1094.
// DSH pins each session's permission (preset + sandbox mode + approval policy) into the
// session log when the Agent is first created, and a resumed session replays that pin, so a
// host launched with a different DSH_PERMISSION_MODE would keep running the old permission.
// Hub runs one card host per permission mode (core/dsh-card-host.js hostPermissionKey) and
// switches a session's mode by resuming it on the host of the new mode; this plugin makes
// the host's mode authoritative for every Agent it creates or resumes, through the same
// preset switch DSH's own `/permission <preset>` command uses (durable, appended to the log).
// Sessions already on the host's preset are untouched (no events appended).
//
// Fail-closed (review r2 P1-1): on a host that is not full access, a RESUMED session whose
// permission cannot be brought to the host's preset (services renamed or missing, apply
// throws, or the result does not match) is refused — `agent/created` is a serial dispatch, so
// throwing rejects only this session/resume and the shared host keeps running. Hub then
// rolls the switch back and tells the user. New sessions (pinned from DSH_PERMISSION_MODE
// already) and full-access hosts only log a warning.
// Services are looked up at use time (inject only `agents`): a renamed service must not turn
// the whole plugin inactive without a trace.
export const name = 'hub-dsh-permission-sync';
export const inject = ['agents'];
const PRESETS = new Set(['read-only', 'workspace-write', 'danger-full-access']);
// 真机用例（tests/e2e-dsh-card-permission-switch-cdp.js 收紧失败那一段）用它模拟 DSH 改名后取不到权限服务。
const BROKEN = process.env.AI_HUB_E2E_DSH_SYNC_BROKEN === '1';
const service = (ctx, key) => {
  if (BROKEN && key !== 'logger') return null;
  try { return ctx.get?.(key) ?? null; } catch { return null; }
};
export function apply(ctx) {
  const preset = process.env.AI_HUB_DSH_HOST_PRESET;
  if (!PRESETS.has(preset)) return;
  const warn = text => {
    const logger = service(ctx, 'logger') || ctx.logger;
    try { (logger?.warn ? logger.warn.bind(logger) : console.error)(`hub-dsh-permission-sync: ${text}`); } catch { /* logging is best effort */ }
  };
  const sync = (agent, source) => {
    const session = agent?.session;
    if (!session || session.header?.origin === 'subagent') return;
    const strict = preset !== 'danger-full-access' && source === 'resume';
    const fail = text => {
      const message = `${text}; refusing to resume session ${String(agent.id || session.id || '')} with a permission other than "${preset}"`;
      if (strict) throw new Error(`hub-dsh-permission-sync: ${message}`);
      warn(text);
    };
    const presets = service(ctx, 'permissionPresets');
    const approval = service(ctx, 'approval');
    if (!presets || typeof presets.current !== 'function' || typeof presets.apply !== 'function') return fail('DSH permission preset service unavailable');
    let current;
    try { current = presets.current(session); } catch (error) { return fail(`reading the current preset failed: ${error?.message || error}`); }
    if (current === preset) return;
    if (!approval || typeof approval.setPolicy !== 'function') return fail('DSH approval service unavailable');
    try { presets.apply(session, preset, policy => approval.setPolicy(agent, policy)); }
    catch (error) { return fail(`switching to "${preset}" failed: ${error?.message || error}`); }
    let after;
    try { after = presets.current(session); } catch (error) { return fail(`re-reading the preset failed: ${error?.message || error}`); }
    if (after !== preset) return fail(`preset is "${after}" after switching`);
  };
  // Registered after DSH's own pin (which is prepended), so a fresh session is pinned first.
  ctx.on('agent/created', ({ agent, source }) => sync(agent, source));
  // Agents already live when the plugin loads cannot be refused any more: warn only.
  for (const agent of ctx.agents.list()) { try { sync(agent, 'startup'); } catch (error) { warn(error?.message || String(error)); } }
}
