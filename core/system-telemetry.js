'use strict';

const fs = require('fs');
const path = require('path');
const { execFile: execFileCallback } = require('child_process');
const { promisify } = require('util');

const { sharedOffMainExecFile } = require('./off-main-exec.js');

const execFileAsync = promisify(execFileCallback);

function clampPercent(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return Math.max(0, Math.min(100, Math.round(number)));
}

function parseNvidiaCsv(stdout) {
  const first = String(stdout || '').split(/\r?\n/).map(line => line.trim()).find(Boolean);
  if (!first) return null;
  const fields = first.split(',').map(value => value.trim());
  if (fields.length < 5) return null;
  const usedMiB = Number(fields[2]);
  const totalMiB = Number(fields[3]);
  return {
    name: fields[0] || 'NVIDIA GPU',
    usagePct: clampPercent(fields[1]),
    memoryUsedBytes: Number.isFinite(usedMiB) ? Math.round(usedMiB * 1024 * 1024) : null,
    memoryTotalBytes: Number.isFinite(totalMiB) ? Math.round(totalMiB * 1024 * 1024) : null,
    temperatureC: Number.isFinite(Number(fields[4])) ? Math.round(Number(fields[4])) : null,
    source: 'nvidia-smi',
  };
}

function localDiskRoot(cwd = process.cwd()) {
  const resolved = path.resolve(cwd || process.cwd());
  return path.parse(resolved).root || resolved;
}

// 没有 D 盘的电脑读不到就跳过，只显示 C 盘（和以前一样）。
// 有 E、F 等更多本地固定盘时（Issue #122）：fixedRoots 是枚举到的本地固定盘（不含网络盘、光驱、U 盘），
// 枚举成功就用它（加上 Hub 所在盘）；枚举失败或不是 Windows 时退回 C、D 加 Hub 所在盘。
function localDiskRoots(cwd = process.cwd(), platform = process.platform, fixedRoots = null) {
  const current = localDiskRoot(cwd);
  if (platform !== 'win32') return [current];
  const fixed = Array.isArray(fixedRoots) ? fixedRoots.map(normalizeDriveRoot).filter(Boolean) : [];
  const base = fixed.length ? fixed : ['C:\\', 'D:\\'];
  return [...new Set([...base, current.toUpperCase()])].sort();
}

function normalizeDriveRoot(value) {
  const match = /^\s*([a-z]):/i.exec(String(value || ''));
  return match ? `${match[1].toUpperCase()}:\\` : '';
}

// 枚举本地固定盘：.NET DriveInfo 的 DriveType=Fixed 只含本机硬盘（网络盘、光驱、U 盘分别是 Network、CDRom、Removable，不在内）。
const FIXED_DRIVES_SCRIPT = "[IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 'Fixed' } | ForEach-Object { $_.Name }";

function parseFixedDrives(stdout) {
  return [...new Set(String(stdout || '').split(/\r?\n/).map(normalizeDriveRoot).filter(Boolean))].sort();
}

function createSystemTelemetry(options = {}) {
  // nvidia-smi is started from a worker thread: creating the process blocks
  // the calling thread on Windows (see core/off-main-exec.js).
  const execFile = options.execFile || (options.offMain === false ? execFileAsync : sharedOffMainExecFile());
  const statfs = options.statfs || fs.promises.statfs.bind(fs.promises);
  const now = options.now || Date.now;
  const cwd = options.cwd || process.cwd;
  const platform = options.platform || process.platform;
  const diskTimeoutMs = Math.max(100, Number(options.diskTimeoutMs) || 3_000);
  // nvidia-smi is a separate process. A 10 s cache still feels live while
  // avoiding a process spawn on every 3 s renderer resource tick.
  const gpuTtlMs = Math.max(1_000, Number(options.gpuTtlMs) || 10_000);
  const gpuFailureTtlMs = 10 * 60_000;
  const diskTtlMs = Math.max(5_000, Number(options.diskTtlMs) || 60_000);
  // 盘符很少变：枚举一次缓存 10 分钟；失败后 30 分钟内不再试，先用 C、D 加 Hub 所在盘。
  const drivesTtlMs = Math.max(10_000, Number(options.drivesTtlMs) || 10 * 60_000);
  const drivesFailureTtlMs = 30 * 60_000;
  let drivesCache = null;
  let gpuCache = null;
  let diskCache = null;
  let gpuPending = null;
  let diskPending = null;

  async function sampleGpu(force = false) {
    const at = now();
    if (!force && gpuCache && at - gpuCache.sampledAt < (gpuCache.value ? gpuTtlMs : gpuFailureTtlMs)) return gpuCache.value;
    if (gpuPending) return gpuPending;
    gpuPending = (async () => {
      let value = null;
      try {
        const result = await execFile('nvidia-smi', [
          '--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu',
          '--format=csv,noheader,nounits',
        ], { windowsHide: true, timeout: 2_500, maxBuffer: 128 * 1024 });
        value = parseNvidiaCsv(result && result.stdout);
      } catch {
        value = null;
      }
      gpuCache = { sampledAt: now(), value };
      return value;
    })().finally(() => { gpuPending = null; });
    return gpuPending;
  }

  // 和 nvidia-smi 一样经工作线程起进程，不卡主线程；隐藏窗口。
  async function listFixedDrives() {
    if (platform !== 'win32') return null;
    const at = now();
    if (drivesCache && at - drivesCache.sampledAt < (drivesCache.value ? drivesTtlMs : drivesFailureTtlMs)) return drivesCache.value;
    let value = null;
    try {
      const result = await execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', FIXED_DRIVES_SCRIPT],
        { windowsHide: true, timeout: 5_000, maxBuffer: 64 * 1024 });
      const roots = parseFixedDrives(result && result.stdout);
      value = roots.length ? roots : null;
    } catch {
      value = null;
    }
    drivesCache = { sampledAt: now(), value };
    return value;
  }

  async function sampleVolume(root) {
    let timer;
    try {
      // 读不到（光驱没盘、映射盘断开）或卡住的盘跳过，不能把底栏唯一一次在途采样一直占住。
      const stats = await Promise.race([
        statfs(root),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('statfs timeout')), diskTimeoutMs); timer.unref?.(); }),
      ]);
      const blockSize = Number(stats.bsize || stats.frsize || 0);
      const totalBytes = blockSize * Number(stats.blocks || 0);
      const freeBytes = blockSize * Number(stats.bavail ?? stats.bfree ?? 0);
      const usedBytes = Math.max(0, totalBytes - freeBytes);
      if (!(totalBytes > 0)) return null;
      return {
        root,
        totalBytes: Number.isFinite(totalBytes) ? totalBytes : null,
        freeBytes: Number.isFinite(freeBytes) ? freeBytes : null,
        usedBytes: Number.isFinite(usedBytes) ? usedBytes : null,
        usagePct: clampPercent(usedBytes / totalBytes * 100),
      };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function sampleDisk(force = false) {
    const at = now();
    if (!force && diskCache && at - diskCache.sampledAt < diskTtlMs) return diskCache.value;
    if (diskPending) return diskPending;
    diskPending = (async () => {
      let value = null;
      try {
        // 主盘（Hub 所在盘）的字段照旧放在顶层，老读者不变；volumes 是全部读得到的盘。
        const current = localDiskRoot(cwd());
        const fixedRoots = await listFixedDrives();
        const volumes = (await Promise.all(localDiskRoots(cwd(), platform, fixedRoots).map(sampleVolume))).filter(Boolean);
        const primary = volumes.find(volume => volume.root.toUpperCase() === current.toUpperCase()) || volumes[0];
        value = primary ? { ...primary, volumes } : null;
      } catch {
        value = null;
      }
      diskCache = { sampledAt: now(), value };
      return value;
    })().finally(() => { diskPending = null; });
    return diskPending;
  }

  async function sample(options = {}) {
    const force = options.force === true;
    const [gpu, disk] = await Promise.all([sampleGpu(force), sampleDisk(force)]);
    return { gpu, disk, telemetrySampledAt: now() };
  }

  return { sample, sampleGpu, sampleDisk };
}

module.exports = {
  clampPercent,
  createSystemTelemetry,
  localDiskRoot,
  localDiskRoots,
  parseFixedDrives,
  parseNvidiaCsv,
};
