// Isolated child-process host for hot-swapped CodeAgent native signers.
//
// Why an isolated process is required for fallback -> recovered hot-swap:
//   `koffi.node` + `libsnap_engine.dll` initialize process-global native state
//   (`snapengine_signer_create`). Loading a second copy of `koffi.node` / `libsnap_engine.dll`
//   from a different runtime directory into the SAME OS process that already loaded the
//   archived fallback suite can deadlock the native library and stall the HTTP event loop.
//   Running the recovered signer in a dedicated hidden child process over Node IPC keeps
//   each native library in a virgin OS process, prevents any reprobe hang/crash from affecting
//   in-flight HTTP streams, and preserves the proxy's listening port and PID without restart.
//   Normal users who never triggered fallback load the signer directly in server.mjs (0 extra processes).
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveUpstreamProfile, loadSigner } from './upstream-profile.mjs';

const WORKER_SCRIPT = fileURLToPath(import.meta.url);

export function spawnRecoveredSignerWorker({
  dataDir,
  workDir,
  env = process.env,
  zoneOverride = null,
  hubParentPid = 0,
  startupTimeoutMs = 75_000,
  callTimeoutMs = 15_000,
  pingTimeoutMs = null,
  maxConsecutiveTimeouts = 2,
  onUnexpectedExit = null,
  spawnImpl = spawn,
} = {}) {
  const effectivePingTimeoutMs = Number.isFinite(pingTimeoutMs) && pingTimeoutMs > 0
    ? pingTimeoutMs
    : Math.min(2000, Math.max(200, Math.floor(callTimeoutMs / 3)));
  const timeoutThreshold = Number.isInteger(maxConsecutiveTimeouts) && maxConsecutiveTimeouts > 0
    ? maxConsecutiveTimeouts
    : 2;
  return new Promise((resolvePromise, rejectPromise) => {
    const workerEnv = {
      ...env,
      ...(process.versions?.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
      AI_HUB_SIGNER_WORKER_CFG: JSON.stringify({
        dataDir,
        workDir,
        zoneOverride,
        parentPid: process.pid,
        hubParentPid: Number.isInteger(hubParentPid) && hubParentPid > 0 ? hubParentPid : 0,
      }),
    };
    const child = spawnImpl(process.execPath, [...process.execArgv, WORKER_SCRIPT], {
      env: workerEnv,
      windowsHide: true,
      detached: false,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });

    let settled = false;
    let initSucceeded = false;
    let intentionalShutdown = false;
    let exportedSigner = null;
    let alive = true;
    let unresponsive = false;
    let consecutiveTimeouts = 0;
    let seq = 0;
    let pingSeq = 0;
    let inflightPing = null;
    const pending = new Map();
    const pendingPings = new Map();

    const failPending = code => {
      for (const [, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(Object.assign(new Error(code), { code }));
      }
      pending.clear();
      for (const [, entry] of pendingPings) {
        clearTimeout(entry.timer);
        entry.resolve(false);
      }
      pendingPings.clear();
      inflightPing = null;
    };

    const isChildRunning = () => child.exitCode === null && child.signalCode === null;

    const cleanup = () => {
      intentionalShutdown = true;
      alive = false;
      failPending('SIGNER_UNAVAILABLE');
      try { if (child.connected) child.send({ type: 'shutdown' }); } catch { /* ignore */ }
      try { if (child.connected) child.disconnect(); } catch { /* ignore */ }
      try { if (isChildRunning()) child.kill(); } catch { /* ignore */ }
    };

    const probeAlive = () => {
      if (!alive || unresponsive || !child.connected || !isChildRunning()) return Promise.resolve(false);
      if (inflightPing) return inflightPing;
      inflightPing = new Promise(resolve => {
        const id = ++pingSeq;
        const timer = setTimeout(() => {
          pendingPings.delete(id);
          inflightPing = null;
          unresponsive = true;
          resolve(false);
        }, effectivePingTimeoutMs);
        timer.unref?.();
        pendingPings.set(id, {
          timer,
          resolve: ok => {
            if (inflightPing) inflightPing = null;
            resolve(ok);
          },
        });
        try {
          child.send({ type: 'ping', id });
        } catch {
          clearTimeout(timer);
          pendingPings.delete(id);
          inflightPing = null;
          unresponsive = true;
          resolve(false);
        }
      });
      return inflightPing;
    };

    const initTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(Object.assign(new Error('SIGNER_INIT_TIMEOUT'), { code: 'SIGNER_INIT_TIMEOUT' }));
    }, startupTimeoutMs);
    initTimer.unref?.();

    child.on('error', err => {
      alive = false;
      failPending('SIGNER_UNAVAILABLE');
      if (!settled) {
        settled = true;
        clearTimeout(initTimer);
        rejectPromise(Object.assign(new Error(err?.message || 'WORKER_SPAWN_FAILED'), { code: err?.code || 'SIGNER_INIT_FAILED' }));
      }
    });

    child.on('exit', (code, signal) => {
      const wasReady = initSucceeded && !intentionalShutdown;
      alive = false;
      failPending('SIGNER_UNAVAILABLE');
      if (!settled) {
        settled = true;
        clearTimeout(initTimer);
        rejectPromise(Object.assign(new Error(`worker exited (${code ?? signal})`), { code: 'SIGNER_INIT_FAILED' }));
        return;
      }
      if (wasReady && typeof onUnexpectedExit === 'function') {
        try { onUnexpectedExit({ code, signal, pid: child.pid, signer: exportedSigner }); } catch { /* handled by caller */ }
      }
    });

    child.on('message', msg => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'init-result') {
        if (settled) return;
        settled = true;
        clearTimeout(initTimer);
        if (!msg.ok) {
          cleanup();
          resolvePromise(msg);
          return;
        }
        initSucceeded = true;
        const { version, kernel, profile, adapterSha256, firstInit } = msg;
        const signer = {
          isWorker: true,
          workerPid: child.pid || null,
          init: () => Promise.resolve(true),
          isAvailable: () => alive && !unresponsive && child.connected && isChildRunning(),
          probeAlive,
          codeagentVersion: () => version,
          kernelVersion: () => kernel,
          signHash3(authToken, modelId = '') {
            if (!alive || unresponsive || !child.connected || !isChildRunning()) {
              return Promise.reject(Object.assign(new Error('SIGNER_UNAVAILABLE'), { code: 'SIGNER_UNAVAILABLE' }));
            }
            if (typeof authToken !== 'string' || !authToken || authToken.length > 65536 || /[\r\n\0]/.test(authToken)
                || typeof modelId !== 'string' || modelId.length > 200) {
              return Promise.reject(Object.assign(new Error('SIGNER_REQUEST_INVALID'), { code: 'SIGNER_REQUEST_INVALID' }));
            }
            return new Promise((res, rej) => {
              const id = ++seq;
              const timer = setTimeout(() => {
                pending.delete(id);
                consecutiveTimeouts += 1;
                if (consecutiveTimeouts >= timeoutThreshold) {
                  unresponsive = true;
                }
                rej(Object.assign(new Error('SIGNER_WORKER_TIMEOUT'), { code: 'SIGNER_WORKER_TIMEOUT', workerTimeout: true }));
              }, callTimeoutMs);
              timer.unref?.();
              pending.set(id, { resolve: res, reject: rej, timer });
              try {
                child.send({ type: 'sign', id, authToken, modelId });
              } catch {
                clearTimeout(timer);
                pending.delete(id);
                rej(Object.assign(new Error('SIGNER_UNAVAILABLE'), { code: 'SIGNER_UNAVAILABLE' }));
              }
            });
          },
          cleanup,
        };
        exportedSigner = signer;
        resolvePromise({ ok: true, signer, profile, adapterSha256, firstInit });
        return;
      }
      if (msg.type === 'pong') {
        const entry = pendingPings.get(msg.id);
        if (!entry) return;
        clearTimeout(entry.timer);
        pendingPings.delete(msg.id);
        entry.resolve(true);
        return;
      }
      if (msg.type === 'sign-result') {
        consecutiveTimeouts = 0;
        const entry = pending.get(msg.id);
        if (!entry) return;
        clearTimeout(entry.timer);
        pending.delete(msg.id);
        if (msg.ok && msg.result) entry.resolve(msg.result);
        else entry.reject(Object.assign(new Error(msg.code || 'SIGNER_NATIVE_SIGN_FAILED'), { code: msg.code || 'SIGNER_NATIVE_SIGN_FAILED' }));
      }
    });
  });
}

async function runWorkerMain() {
  const raw = process.env.AI_HUB_SIGNER_WORKER_CFG || '';
  delete process.env.AI_HUB_SIGNER_WORKER_CFG;
  if (!raw || typeof process.send !== 'function') process.exit(2);
  let cfg;
  try { cfg = JSON.parse(raw); } catch { process.exit(2); }

  let realSigner = null;
  const quit = code => {
    // Do NOT call koffi lib.unload() (FreeLibrary) on Go/Rust libsnap_engine.dll before exit:
    // Windows FreeLibrary deadlocks inside DllMain(DLL_PROCESS_DETACH) when native background threads exist.
    realSigner = null;
    process.exit(code);
  };

  // Orphan prevention: exit immediately if IPC channel closes OR if either server.mjs or Hub main process dies.
  process.on('disconnect', () => quit(0));
  const watchPids = [cfg.parentPid, cfg.hubParentPid].filter(p => Number.isInteger(p) && p > 0);
  const watch = setInterval(() => {
    if (!process.connected) quit(0);
    for (const pid of watchPids) {
      try { process.kill(pid, 0); } catch (e) { if (e?.code === 'ESRCH' || e?.code === 'EPERM') quit(0); }
    }
  }, 1500);
  watch.unref?.();

  process.on('message', async msg => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'shutdown') quit(0);
    if (msg.type === 'ping') {
      try { if (process.connected) process.send({ type: 'pong', id: msg.id }); } catch {}
      return;
    }
    if (msg.type === 'sign') {
      if (!realSigner || !realSigner.isAvailable()) {
        try { if (process.connected) process.send({ type: 'sign-result', id: msg.id, ok: false, code: 'SIGNER_UNAVAILABLE' }); } catch {}
        return;
      }
      try {
        const result = await realSigner.signHash3(msg.authToken, msg.modelId || '');
        if (process.connected) process.send({ type: 'sign-result', id: msg.id, ok: true, result });
      } catch (err) {
        if (process.connected) process.send({ type: 'sign-result', id: msg.id, ok: false, code: String(err?.code || 'SIGNER_NATIVE_SIGN_FAILED') });
      }
    }
  });

  try {
    const nextProfile = await resolveUpstreamProfile({
      dataDir: cfg.dataDir,
      env: process.env,
      ...(cfg.zoneOverride ? { zoneOverride: cfg.zoneOverride } : {}),
    });
    if (nextProfile.fallbackSuite) {
      process.send({
        type: 'init-result',
        ok: false,
        stillFallback: true,
        reason: nextProfile.fallbackReason || 'CODEAGENT_CLI_UNAVAILABLE',
      });
      return;
    }
    nextProfile.allowVersionFallback = false;
    const nextLoaded = await loadSigner(nextProfile, { workDir: cfg.workDir });
    if (nextLoaded.firstInit?.fallback?.active) {
      try { nextLoaded.signer?.cleanup?.(); } catch {}
      process.send({
        type: 'init-result',
        ok: false,
        stillFallback: true,
        reason: nextLoaded.firstInit.fallback.reason || 'FALLBACK',
        installedVersion: nextLoaded.firstInit.fallback.installedVersion || null,
      });
      return;
    }
    // Verify one local signature inside the isolated worker before advertising readiness
    await nextLoaded.signer.signHash3('worker-self-check-token', 'worker-self-check');
    realSigner = nextLoaded.signer;
    process.send({
      type: 'init-result',
      ok: true,
      version: realSigner.codeagentVersion(),
      kernel: realSigner.kernelVersion(),
      profile: nextProfile,
      adapterSha256: nextLoaded.adapterSha256,
      firstInit: nextLoaded.firstInit,
    });
  } catch (err) {
    try {
      process.send({
        type: 'init-result',
        ok: false,
        stillFallback: true,
        code: String(err?.code || 'REPROBE_FAILED'),
      });
    } catch {
      quit(1);
    }
  }
}

if (process.env.AI_HUB_SIGNER_WORKER_CFG) {
  runWorkerMain();
}
