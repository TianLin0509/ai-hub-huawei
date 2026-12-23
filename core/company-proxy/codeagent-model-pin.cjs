'use strict';
// 后台 CodeAgent 单次运行时指定模型，但不改用户的全局默认模型。
// 2026-12-23 绿区实测：带 --model 跑一次 -p，账号 settings.json 的 model 被改成这个值（原生 --model、反代首次初始化参数都会）；
// 模型写进 --settings 文件、不带 --model 则不改（HUB-H 终端会话的写法）。10-30 公司真机 Q-1030-20/21 也证实：
// --settings 文件只对本进程生效、一个文件都不写，优先级压过账号与项目配置（含 --setting-sources user）。
// 所以统一：能用 --settings 就把 --model 换成 --settings 文件；只有旧版 CLI 不认 --settings 时才保留 --model，
// 并在跑完后「只当默认模型正好变成了这次指定的值」才原子写回跑前的值（用户同时手动改成别的值时不覆盖）。
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_CONFIG_ENV = 'CODEAGENT3_CONFIG_DIR';

function readObject(file, fsModule = fs) {
  try {
    const value = JSON.parse(fsModule.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

function writeAtomic(file, text, fsModule = fs) {
  const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fsModule.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fsModule.renameSync(tmp, file);
  } catch (error) { try { fsModule.unlinkSync(tmp); } catch { /* 没建成 */ } throw error; }
}

const noop = () => {};

// args 里的 `--model X` 改成 `--settings <文件>`（文件里写 model；args 里原本有一个 --settings 文件就把它的内容合并进新文件）。
// help：CLI --help 输出；给了且里面没有 --settings（旧版）就不改。返回 { args, model, viaSettings, cleanup }：
// viaSettings=false 表示仍带 --model（调用方要配 guardAccountModel 兜底）；cleanup 删掉这里新建的文件。
function pinModelArgs(args, { help = null, dir = path.join(os.tmpdir(), 'ai-hub-codeagent-model'), fsModule = fs } = {}) {
  const list = Array.isArray(args) ? [...args] : [];
  const at = list.indexOf('--model');
  const model = at >= 0 ? String(list[at + 1] || '') : '';
  if (at < 0 || !model) return { args: list, model: '', viaSettings: false, cleanup: noop };
  const keep = { args: list, model, viaSettings: false, cleanup: noop };
  if (help != null && !String(help).includes('--settings')) return keep;
  const settingsAt = [];
  list.forEach((value, index) => { if (value === '--settings') settingsAt.push(index); });
  if (settingsAt.length > 1) return keep;
  let base = {};
  if (settingsAt.length === 1) {
    base = readObject(list[settingsAt[0] + 1], fsModule);
    if (!base) return keep;
  }
  let file = '';
  try {
    fsModule.mkdirSync(dir, { recursive: true });
    file = path.join(dir, `model-${crypto.randomBytes(6).toString('hex')}.json`);
    writeAtomic(file, JSON.stringify({ ...base, model }), fsModule);
  } catch { return keep; }
  // 原来有 --settings：换成合并后的新文件、去掉 --model；没有：就地把 `--model X` 换成 `--settings <文件>`（位置参数仍在末尾）。
  let out;
  if (settingsAt.length === 1) {
    out = [...list]; out[settingsAt[0] + 1] = file;
    out.splice(at, 2);
  } else {
    out = [...list]; out.splice(at, 2, '--settings', file);
  }
  return { args: out, model, viaSettings: true, cleanup: () => { try { fsModule.unlinkSync(file); } catch { /* 已删 */ } } };
}

function accountSettingsFile({ configDir = '', env = process.env, configDirEnv = DEFAULT_CONFIG_ENV, homedir = os.homedir } = {}) {
  const dir = configDir || (env && (env[configDirEnv] || env[DEFAULT_CONFIG_ENV])) || path.join(homedir(), '.cac');
  return path.join(dir, 'settings.json');
}

// 旧版 CLI 只能带 --model 时的兜底：跑前记下账号默认模型，跑完只在「现在的值正好是这次指定的模型、且和跑前不同」时写回跑前的值。
// 只改 model 一个键、原子替换；读不到、跑前就是这个值、或已被别人改成第三个值都不动。返回 { finish() → 'restored'|'unchanged'|'skipped' }。
// 同一账号文件同时有几次带 --model 的运行时，共用第一次记下的「真正的原值」，最后一次结束才写回（不把别人临时写进去的值当原值）。
const open = new Map();
function guardAccountModel({ model, configDir = '', env = process.env, configDirEnv, fsModule = fs, homedir } = {}) {
  const file = accountSettingsFile({ configDir, env, configDirEnv, homedir });
  const key = path.resolve(file).toLowerCase();
  let entry = open.get(key);
  if (!entry) {
    const before = readObject(file, fsModule);
    entry = { before, had: !!before && Object.prototype.hasOwnProperty.call(before, 'model'), models: new Set(), count: 0 };
    entry.prior = entry.had ? before.model : undefined;
    open.set(key, entry);
  }
  entry.count += 1;
  if (model) entry.models.add(model);
  let done = false;
  return {
    file,
    finish() {
      if (done) return 'skipped';
      done = true;
      entry.count -= 1;
      if (entry.count > 0) return 'deferred';
      open.delete(key);
      if (!entry.before || !model) return 'skipped';
      if (entry.models.size === 1 && entry.prior === model) return 'skipped'; // 跑前就是这个值，没有要写回的
      const now = readObject(file, fsModule);
      if (!now || now.model === entry.prior || !entry.models.has(now.model)) return 'unchanged';
      const next = { ...now };
      if (entry.had) next.model = entry.prior; else delete next.model;
      try { writeAtomic(file, JSON.stringify(next, null, 2), fsModule); return 'restored'; } catch { return 'skipped'; }
    },
  };
}

// 一站式：改参数 →（仍带 --model 时）起兜底 → 跑 → 收尾。run(args) 返回 Promise。
async function withPinnedModel(args, run, { help = null, dir, configDir = '', env = process.env, configDirEnv, fsModule = fs } = {}) {
  const pin = pinModelArgs(args, { help, dir, fsModule });
  const guard = pin.model && !pin.viaSettings ? guardAccountModel({ model: pin.model, configDir, env, configDirEnv, fsModule }) : null;
  try { return await run(pin.args, pin); }
  finally { pin.cleanup(); if (guard) guard.finish(); }
}

module.exports = { pinModelArgs, guardAccountModel, withPinnedModel, accountSettingsFile };
