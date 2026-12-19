'use strict';

// 「这个 API 源是不是一键领取的免费令牌」的唯一判据（Token 页、每日签到、启动中心共用；审查 P0-1）：
// 只认来源标记 origin === 'ascend-free'；兼容标记上线前的老数据：标签以「（W3 领取）」结尾（领取时写入的固定标签）。
// 绝不按「和默认网关同一地址」猜——部门自己的付费 key 也在同一网关上。
// hasFreeSourceOnDisk 只读两个小 JSON、不加载网关模块，给启动时「要不要建每日签到」的轻量判断用（怠速零开销）。
const fs = require('node:fs');
const path = require('node:path');

const FREE_ORIGIN = 'ascend-free';
const LEGACY_LABEL = /（W3 领取）$/;

// 老数据迁移（标记上线前首次领取写进默认源的 key，标签是通用的「API 网关」）：网关目录推出的分组为 free（0.01 倍率、签到无限用）
// 只可能是一键领取的免费令牌，同样算免费；部门付费 key 不在 free 分组。
function isFreeSource(s) {
  if (!s || typeof s !== 'object') return false;
  return s.origin === FREE_ORIGIN || LEGACY_LABEL.test(String(s.label || '')) || s.group === 'free';
}

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; } }
function hasFreeSourceOnDisk(dataDir) {
  if (!dataDir) return false;
  const dir = path.join(dataDir, 'api-gateway');
  const keyed = r => !!(r && typeof r.encryptedKey === 'string' && r.encryptedKey.length > 0);
  const def = readJson(path.join(dir, 'gateway.json'));
  if (keyed(def) && isFreeSource(def)) return true;
  const list = readJson(path.join(dir, 'sources.json'));
  return !!(list && Array.isArray(list.sources) && list.sources.some(r => keyed(r) && isFreeSource(r)));
}

// 每日签到调度的「用到时才建」工厂（主进程登记）。领到 key、W3 登录成功时 poke 一下：
// 需要时才加载并建调度、挂一个一次性定时器；没免费 key 或关了开关时调度自己什么都不挂。
let checkinFactory = null;
function setCheckinFactory(fn) { checkinFactory = typeof fn === 'function' ? fn : null; }
// 领 key 时顺手签到的结果入账（没签成就退回 poke）。
function recordClaimCheckin(checkin) { try { const c = checkinFactory ? checkinFactory() : null; return c ? c.recordCheckin(checkin) : null; } catch { return null; } }
function pokeCheckin(reason = 'poke') { try { const c = checkinFactory ? checkinFactory() : null; return c ? c.nudge(reason) : null; } catch { return null; } }

module.exports = { FREE_ORIGIN, isFreeSource, hasFreeSourceOnDisk, setCheckinFactory, pokeCheckin, recordClaimCheckin };
