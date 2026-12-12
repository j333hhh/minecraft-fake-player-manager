/**
 * 内置插件 · 鞘翅自动驾驶 (Elytra Pathfinder for bots) v2.0.0
 *
 * 对标 j333hhh/elytra-pathfinder（Fabric 1.21.11 客户端模组）的完整能力，
 * 移植到 mfpm 的原生 mineflayer 假人上：种子地形预测、粗网格 A* 绕山、
 * 长距离线性规划、前瞻转向、碰撞探测重规划、火箭节省/补货、紧急降落。
 *
 * 与 Java 模组的差异（诚实边界）：
 *  - 假人没有客户端物理直写能力：俯仰/朝向通过 bot.look() 每拍写入，
 *    前进/起跳通过 setControlState()，点火通过 activateItem()，与模组等价但按 tickMs 节拍运行。
 *  - 种子预测是「确定性近似地形」：JS 侧没有 MC 1.21 噪声生成器，
 *    用带种子的 value-noise 叠加推算起伏；能规划视野外航线，但不保证与服务端真实地形逐格一致。
 *    真实已加载区块一律用世界高度图，预测只在未加载区块生效。
 *  - 火箭补货用 bot.equip(item,'hand') 从背包取，比模组发 ClickSlot 包更稳。
 *
 * 聊天命令（默认所有人可用，mode=op 时限管理员）：
 *   #elytra go <x> <z> [y]   寻路飞往坐标（等价于 #flyto）
 *   #elytra stop             停止并降落（等价 #flystop）
 *   #elytra reset            保留目标、重置状态机重新起飞
 *   #elytra status           状态（等价 #flystatus）
 *   #elytra seed <long>      设置世界种子
 *   #elytra predict <on|off> 开关种子预测
 *   #elytra config           参数说明
 *   #fly [y]                 兼容旧命令：原地起飞悬停
 */

'use strict';

const ID = 'elytra';
const VERSION = '2.0.0';

/* ============ 默认设置（对齐模组 FlightSettings） ============ */
const DEFAULTS = {
  // 路径规划
  cruiseAltitude: 60,
  minClearance: 24,
  waypointRadius: 56,
  cellSize: 64,
  detourMargin: 768,
  heightPenalty: 3.0,
  unknownPenalty: 220.0,
  maxAStarDistance: 4000,
  maxAStarNodes: 80000,
  replanSeconds: 5,
  pathLookahead: 3,
  // 种子地形预测（JS 近似）
  predictTerrain: false,
  seed: 0,
  predictAmplitude: 40,
  seaLevel: 63,
  // 世界边界（可选，默认关闭=全纬度）
  borderEnabled: false,
  borderMinX: -30000000, borderMaxX: 30000000,
  borderMinZ: -30000000, borderMaxZ: 30000000,
  // 火箭与飞行
  rocketCooldownMs: 1000,
  maxRockets: 0,
  targetSpeed: 22.0,
  conserveFireworks: false,
  conserveThreshold: 0.85,
  boostAltitudeThreshold: 12,
  // 转向（角度，正=抬头）
  maxYawRate: 4.0,
  maxPitchRate: 2.5,
  launchPitch: 38.0,
  minPitch: -32.0,
  maxPitch: 24.0,
  // 起飞与降落
  standingTakeoff: true,
  standingTakeoffAttempts: 3,
  autoLand: true,
  allowEmergencyLand: true,
  minElytraDurability: 30,
  emergencyRockets: 1,
  landingSearchBudget: 256,
  // 安全
  collisionProbeDistance: 60,
  hitboxMargin: 3,
  arrivalHeightTolerance: 14,
  // 运行
  tickMs: 100,
  logSteps: false,
  autoReply: true,
  mode: 'all',          // all | op | none
  opList: [],
  prefix: '#',
};

let ctx = null;
const sessions = new Map();   // name -> FlightSession

const S = {
  get(k, d) {
    const v = ctx ? ctx.settings.get(k, undefined) : undefined;
    return v === undefined ? (d === undefined ? DEFAULTS[k] : d) : v;
  },
  set(k, v) { return ctx.settings.set(k, v); },
  all() { return { ...DEFAULTS, ...(ctx ? ctx.settings.all() : {}) }; },
  bool(k) { const v = S.get(k); return v === true || v === 'true' || v === 1 || v === '1'; },
};

/* ============ 通用工具（纯函数） ============ */
function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d; }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function floorDiv(a, b) { return Math.floor(a / b); }
function wrapDegrees(d) { d = ((d + 180) % 360 + 360) % 360 - 180; return d; }
function approachAngle(cur, desired, maxStep) {
  return wrapDegrees(cur + clamp(wrapDegrees(desired - cur), -maxStep, maxStep));
}
/** mineflayer/MC yaw：0 指向 +Z(south)，单位弧度 */
function yawTo(px, pz, tx, tz) { return Math.atan2(-(tx - px), (tz - pz)); }
function yawDegTo(px, pz, tx, tz) { return wrapDegrees(yawTo(px, pz, tx, tz) * 180 / Math.PI); }
function dist2(ax, az, bx, bz) { const dx = bx - ax, dz = bz - az; return Math.hypot(dx, dz); }
/** 速度：mineflayer velocity 是每 tick，×20 得到格/秒 */
function speedBlocks(v) { return Math.hypot(v.x || 0, v.z || 0) * 20; }
function reachedTarget(px, pz, tx, tz, dist) { return dist2(px, pz, tx, tz) <= Math.max(1, num(dist, 6)); }

/**
 * 剩余耐久：prismarine-item 暴露的是 durabilityUsed（已用耐久，来自 NBT Damage / component damage）。
 * 剩余 = maxDurability - durabilityUsed。兼容旧字段 durability（同样按已用处理）。
 */
function remainingDurability(item) {
  if (!item) return -1;
  const max = item.maxDurability;
  if (!Number.isFinite(max)) return -1;
  let used = item.durabilityUsed;
  if (!Number.isFinite(used)) used = item.durability;
  if (!Number.isFinite(used)) return -1;
  return Math.max(0, max - used);
}

/* ============ 种子地形预测（确定性近似 value-noise） ============ */
function hash2(x, z, seed) {
  let h = Math.imul(x | 0, 374761393) + Math.imul(z | 0, 668265263) + Math.imul(seed | 0, 2246822519);
  h = (h ^ (h >>> 13)) >>> 0;
  h = Math.imul(h, 1274126177) >>> 0;
  return (h >>> 0) / 4294967295;
}
function smoothNoise(x, z, seed, scale) {
  const fx = x / scale, fz = z / scale;
  const x0 = Math.floor(fx), z0 = Math.floor(fz);
  const tx = fx - x0, tz = fz - z0;
  const sx = tx * tx * (3 - 2 * tx), sz = tz * tz * (3 - 2 * tz);
  const a = hash2(x0, z0, seed), b = hash2(x0 + 1, z0, seed);
  const c = hash2(x0, z0 + 1, seed), d = hash2(x0 + 1, z0 + 1, seed);
  return (a * (1 - sx) + b * sx) * (1 - sz) + (c * (1 - sx) + d * sx) * sz;
}
/** 创建预测器：base 为维度基准高度，amp 为起伏幅度，seed 决定地形 */
function makePredictor(seed, base, amp) {
  const sd = (seed | 0) || 1;
  return {
    seed: sd,
    base,
    heightAt(x, z) {
      const n = smoothNoise(x, z, sd, 320) * 0.55
        + smoothNoise(x, z, sd + 17, 96) * 0.30
        + smoothNoise(x, z, sd + 31, 28) * 0.15;
      return Math.round(base + (n - 0.5) * 2 * amp);
    },
  };
}

/* ============ 地形采样器：真实高度 → 预测 → 回退 ============ */
function makeSampler(bot, s, predictor, fallback) {
  const cache = new Map();
  function realHeight(x, z) {
    try {
      if (!bot || !bot.world) return null;
      // prismarine-world 的 getHeight 在区块未加载时不可靠，用 column 判断加载
      if (bot.world.getColumn && !bot.world.getColumn(x, z)) return null;
      if (typeof bot.world.getHeight === 'function') {
        const h = bot.world.getHeight(x, z);
        return Number.isFinite(h) ? Math.max(-64, h - 1) : null;
      }
      // 退化：从世界顶向下找第一个非空气
      for (let y = 320; y >= -64; y--) {
        const b = bot.blockAt({ x, y, z });
        if (b && b.name !== 'air' && b.name !== 'cave_air' && b.name !== 'void_air') return y;
      }
    } catch (e) { /* 落到预测 */ }
    return null;
  }
  function sample(x, z) {
    const key = x + ',' + z;
    const hit = cache.get(key);
    if (hit) return hit;
    const h = realHeight(x, z);
    let r;
    if (h != null) r = { height: h, known: true };
    else if (predictor) r = { height: predictor.heightAt(x, z), known: true };
    else r = { height: fallback, known: false };
    if (cache.size > 40000) cache.clear();
    cache.set(key, r);
    return r;
  }
  return { sample, cache };
}

/* ============ 二叉堆（A* 开放表） ============ */
class MinHeap {
  constructor() { this.a = []; }
  get size() { return this.a.length; }
  push(node) {
    const a = this.a; a.push(node);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p].f <= a[i].f) break;
      const t = a[p]; a[p] = a[i]; a[i] = t; i = p;
    }
  }
  pop() {
    const a = this.a; if (!a.length) return null;
    const top = a[0], last = a.pop();
    if (a.length) {
      a[0] = last; let i = 0;
      for (;;) {
        let m = i, l = i * 2 + 1, r = l + 1;
        if (l < a.length && a[l].f < a[m].f) m = l;
        if (r < a.length && a[r].f < a[m].f) m = r;
        if (m === i) break;
        const t = a[m]; a[m] = a[i]; a[i] = t; i = m;
      }
    }
    return top;
  }
}

/* ============ 航线规划（纯函数，注入 sample） ============ */
function keyOf(x, z) { return x + ',' + z; }
function heuristic(x, z, gx, gz, cell) { return Math.hypot((x - gx) * cell, (z - gz) * cell); }

function planAStar(from, tx, tz, s, sample) {
  const cell = Math.max(16, num(s.cellSize, 64));
  const margin = Math.max(cell * 4, num(s.detourMargin, 768));
  const minGX = floorDiv(Math.min(from.x, tx) - margin, cell);
  const maxGX = floorDiv(Math.max(from.x, tx) + margin, cell);
  const minGZ = floorDiv(Math.min(from.z, tz) - margin, cell);
  const maxGZ = floorDiv(Math.max(from.z, tz) + margin, cell);
  const area = (maxGX - minGX + 1) * (maxGZ - minGZ + 1);
  if (area > num(s.maxAStarNodes, 80000)) return null;

  const sx = floorDiv(from.x, cell), sz = floorDiv(from.z, cell);
  const gx = floorDiv(tx, cell), gz = floorDiv(tz, cell);
  const startKey = keyOf(sx, sz), goalKey = keyOf(gx, gz);
  const baseAltitude = Math.max(from.y, num(s.seaLevel, 63) + num(s.cruiseAltitude, 60) / 2);
  const heightPenalty = num(s.heightPenalty, 3), unknownPenalty = num(s.unknownPenalty, 220);

  const gScore = new Map([[startKey, 0]]);
  const cameFrom = new Map();
  const open = new MinHeap();
  open.push({ x: sx, z: sz, f: heuristic(sx, sz, gx, gz, cell) });
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
  let expanded = 0;
  const maxNodes = num(s.maxAStarNodes, 80000);

  while (open.size) {
    const cur = open.pop();
    const ck = keyOf(cur.x, cur.z);
    const cg = gScore.has(ck) ? gScore.get(ck) : Infinity;
    if (cur.f > cg + heuristic(cur.x, cur.z, gx, gz, cell) + 1e-6) continue;
    if (ck === goalKey) {
      const cells = [];
      let k = goalKey;
      for (;;) {
        const parts = k.split(',');
        cells.push({ x: Number(parts[0]) * cell + (cell >> 1), z: Number(parts[1]) * cell + (cell >> 1) });
        if (k === startKey) break;
        const prev = cameFrom.get(k);
        if (!prev) break;
        k = prev;
      }
      cells.reverse();
      return [{ x: from.x, z: from.z }, ...cells];
    }
    if (++expanded > maxNodes) break;
    for (const d of dirs) {
      const nx = cur.x + d[0], nz = cur.z + d[1];
      if (nx < minGX || nx > maxGX || nz < minGZ || nz > maxGZ) continue;
      const nk = keyOf(nx, nz);
      const hs = sample(nx * cell + (cell >> 1), nz * cell + (cell >> 1));
      let penalty = hs.known ? 0 : unknownPenalty;
      if (hs.height > baseAltitude) penalty += (hs.height - baseAltitude) * heightPenalty;
      const step = (d[0] && d[1]) ? cell * 1.41421356 : cell;
      const tentative = cg + step + penalty;
      if (tentative < (gScore.has(nk) ? gScore.get(nk) : Infinity)) {
        gScore.set(nk, tentative);
        cameFrom.set(nk, ck);
        open.push({ x: nx, z: nz, f: tentative + heuristic(nx, nz, gx, gz, cell) });
      }
    }
  }
  return null;
}

function planDirect(from, tx, tz, s, sample) {
  const cells = [{ x: from.x, z: from.z }];
  const dist = dist2(from.x, from.z, tx, tz);
  if (dist < 1) return cells;
  const cell = Math.max(16, num(s.cellSize, 64));
  const spacing = Math.max(cell * 2, 128);
  const steps = Math.max(1, Math.ceil(dist / spacing));
  const probe = Math.min(num(s.detourMargin, 768), 512);
  const nx = -(tz - from.z) / dist, nz = (tx - from.x) / dist;
  const unknownPenalty = num(s.unknownPenalty, 220);
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const bx = Math.round(from.x + (tx - from.x) * t);
    const bz = Math.round(from.z + (tz - from.z) * t);
    let bestOffset = 0, bestCost = Infinity;
    for (let off = -probe; off <= probe; off += cell / 2) {
      const sx = Math.round(bx + nx * off), sz = Math.round(bz + nz * off);
      const hs = sample(sx, sz);
      const cost = hs.height + (hs.known ? 0 : unknownPenalty / 3) + Math.abs(off) * 0.05;
      if (cost < bestCost) { bestCost = cost; bestOffset = off; }
    }
    cells.push({ x: Math.round(bx + nx * bestOffset), z: Math.round(bz + nz * bestOffset) });
  }
  return cells;
}

function withAltitudes(cells, target, s, sample, bounds) {
  const out = [];
  const minY = bounds.minY, maxY = bounds.maxY;
  const cruise = num(s.seaLevel, 63) + num(s.cruiseAltitude, 60);
  const clearance = num(s.minClearance, 24);
  let prev = cells[0];
  for (const c of cells) {
    let maxHeight = bounds.fallback;
    const d = dist2(prev.x, prev.z, c.x, c.z);
    const samples = Math.max(1, Math.ceil(d / 24));
    for (let i = 0; i <= samples; i++) {
      const t = i / samples;
      const sx = Math.round(prev.x + (c.x - prev.x) * t);
      const sz = Math.round(prev.z + (c.z - prev.z) * t);
      maxHeight = Math.max(maxHeight, sample(sx, sz).height);
    }
    const y = clamp(Math.max(maxHeight + clearance, cruise), minY, maxY);
    out.push({ x: c.x, z: c.z, targetY: y });
    prev = c;
  }
  const ground = sample(target.x, target.z).height;
  const landingY = clamp(Math.max(ground + Math.max(6, clearance / 2), minY), minY, maxY);
  out.push({ x: target.x, z: target.z, targetY: landingY });
  return out;
}

/** 规划入口：返回航点数组 */
function planRoute(from, to, s, sample, bounds) {
  let tx = Math.round(to.x), tz = Math.round(to.z);
  if (S_bool(s.borderEnabled)) {
    tx = clamp(tx, Math.ceil(num(s.borderMinX, -3e7)) + 2, Math.floor(num(s.borderMaxX, 3e7)) - 2);
    tz = clamp(tz, Math.ceil(num(s.borderMinZ, -3e7)) + 2, Math.floor(num(s.borderMaxZ, 3e7)) - 2);
  }
  const target = { x: tx, z: tz, y: to.y };
  const dist = dist2(from.x, from.z, tx, tz);
  let cells = null;
  if (dist <= num(s.maxAStarDistance, 4000)) cells = planAStar(from, tx, tz, s, sample);
  if (!cells) cells = planDirect(from, tx, tz, s, sample);
  return withAltitudes(cells, target, s, sample, bounds);
}
function S_bool(v) { return v === true || v === 'true' || v === 1 || v === '1'; }

/* ============ 物品/装备 ============ */
const ELYTRA_NAMES = ['elytra', 'minecraft:elytra'];
const ROCKET_NAMES = ['firework_rocket', 'minecraft:firework_rocket', 'fireworks'];
function findItem(bot, names) {
  const set = new Set(names.map(n => String(n).toLowerCase().replace(/^minecraft:/, '')));
  try {
    return bot.inventory.items().find(it => set.has(String(it.name).toLowerCase().replace(/^minecraft:/, ''))) || null;
  } catch (e) { return null; }
}
function countRockets(bot) {
  let n = 0;
  try { for (const it of bot.inventory.items()) if (ROCKET_NAMES.some(x => String(it.name).toLowerCase().includes(x.replace(/^minecraft:/, '')))) n += it.count || 1; } catch (e) { /* noop */ }
  return n;
}
function hasElytra(bot) {
  try {
    const eq = bot.slots && bot.slots.equipment;
    const chest = eq && eq.chest;
    if (chest && String(chest.name).toLowerCase().includes('elytra')) return true;
  } catch (e) { /* noop */ }
  return !!findItem(bot, ELYTRA_NAMES);
}
async function equipElytra(bot) {
  if (hasElytra(bot) && bot.slots && bot.slots.equipment && bot.slots.equipment.chest
    && String(bot.slots.equipment.chest.name).toLowerCase().includes('elytra')) return true;
  const e = findItem(bot, ELYTRA_NAMES);
  if (!e) throw new Error('背包里没有鞘翅（elytra）');
  await bot.equip(e, 'chest');
  return true;
}
async function equipRocket(bot) {
  if (countRockets(bot) < 1) return false;
  try {
    const r = findItem(bot, ROCKET_NAMES);
    if (!r) return false;
    await bot.equip(r, 'hand');
    return true;
  } catch (e) { return false; }
}
function dimInfo(bot, s) {
  let d = 'minecraft:overworld';
  try { d = String((bot.game && bot.game.dimension) || d); } catch (e) { /* noop */ }
  const nether = /nether/.test(d), end = /end/.test(d);
  return {
    name: d, nether, end,
    minY: -54,
    maxY: nether ? 120 : 311,
    fallback: nether ? 40 : end ? 70 : num(s.seaLevel, 63),
  };
}

/* ============ 飞行会话（对标模组 Autopilot） ============ */
const STATE = {
  IDLE: 'IDLE', TAKEOFF: 'TAKEOFF', CLIMB: 'CLIMB', CRUISE: 'CRUISE',
  LANDING: 'LANDING', EMERGENCY_LANDING: 'EMERGENCY_LANDING', DONE: 'DONE',
};
const STATE_CN = {
  IDLE: '待命', TAKEOFF: '起飞中', CLIMB: '爬升中', CRUISE: '巡航中',
  LANDING: '降落中', EMERGENCY_LANDING: '紧急降落', DONE: '已抵达',
};

class FlightSession {
  constructor(name, bot, inst, opts) {
    this.name = name; this.bot = bot; this.inst = inst;
    this.opts = opts;                 // { mode:'goto'|'hover', tx, tz, targetY }
    this.state = STATE.IDLE;
    this.statusText = '待命';
    this.active = false;
    this.startedAt = Date.now();
    this.lastRocketAt = 0;
    this.rocketsUsed = 0;
    this.ticks = 0;
    this.lastReplanTick = 0;
    this.takeoffAttempts = 0;
    this.jumpIssued = false;
    this.takeoffHoldTicks = 0;
    this.launched = false;
    this.waypoints = [];
    this.waypointIndex = 0;
    this.target = null;
    this.pitch = -num(S.get('launchPitch', 38), 38) * Math.PI / 180;  // mineflayer pitch 负=抬头
    this.yaw = 0;
    this.speed = 0;
    this.elytraDurability = -1;
    this.rocketCount = 0;
    this.dim = null;
    this.sample = null;
    this.predictor = null;
    this._tickBusy = false;
    this._boundDisconnect = null;
    this.stopReason = '';
  }

  log(msg, type) { if (ctx) ctx.log(`[鞘翅:${this.name}] ${msg}`, type || 'info', this.name); }
  reply(msg) {
    if (!S.bool('autoReply')) return;
    try { this.bot.chat('[鞘翅] ' + msg); } catch (e) { /* noop */ }
  }
  isActive() { return this.state !== STATE.IDLE && this.state !== STATE.DONE; }

  async start() {
    const bot = this.bot;
    await equipElytra(bot);
    const hasRocket = await equipRocket(bot);
    if (!hasRocket) this.log('背包无烟花火箭：可滑翔，起飞高度取决于起跳点', 'warn');

    const s = S.all();
    this.dim = dimInfo(bot, s);
    const seed = num(s.seed, 0);
    this.predictor = (S_bool(s.predictTerrain) && seed !== 0)
      ? makePredictor(seed, this.dim.fallback, num(s.predictAmplitude, 40)) : null;
    const sampler = makeSampler(bot, s, this.predictor, this.dim.fallback);
    this.sample = sampler.sample;

    const pos = bot.entity.position;
    const to = this.opts.mode === 'goto'
      ? { x: this.opts.tx, z: this.opts.tz, y: this.opts.targetY }
      : { x: pos.x, z: pos.z, y: this.opts.targetY };
    this.waypoints = planRoute({ x: pos.x, y: pos.y, z: pos.z }, to, s, this.sample, this.dim);
    if (this.opts.mode === 'hover' && this.waypoints.length) {
      // 悬停：用当前位置单点，目标高度按设定
      this.waypoints = [{ x: pos.x, z: pos.z, targetY: this.opts.targetY }];
    }
    this.target = { x: to.x, y: to.y, z: to.z };
    this.waypointIndex = 0;
    this.state = STATE.TAKEOFF;
    this.ticks = 0; this.lastReplanTick = 0;
    this.takeoffAttempts = 0; this.jumpIssued = false; this.takeoffHoldTicks = 0;
    this.launched = false; this.rocketsUsed = 0;
    this.lastRocketAt = Date.now() - num(s.rocketCooldownMs, 1000) - 1;
    this.active = true;
    this.stopReason = '';
    this.statusText = '起飞中';

    this._boundDisconnect = () => this.stop('假人断线');
    try { bot.once('end', this._boundDisconnect); } catch (e) { /* noop */ }
    this.log(`启动 → ${Math.round(to.x)}, ${Math.round(to.z)}（${this.waypoints.length} 航点${this.predictor ? ' · 种子预测' : ''}）`, 'ok');
    this.reply(`寻路启动：${this.waypoints.length} 航点${this.predictor ? '（种子预测）' : ''}`);
    this.tick();
  }

  terrainHeight(x, z) { return this.sample ? this.sample(x, z).height : this.dim.fallback; }

  async fireRocket(force) {
    if (!this.active) return false;
    const now = Date.now();
    if (!force && now - this.lastRocketAt < num(S.get('rocketCooldownMs'), 1000)) return false;
    const max = num(S.get('maxRockets'), 0);
    if (max > 0 && this.rocketsUsed >= max) return false;
    if (countRockets(this.bot) < 1) {
      this.state = STATE.EMERGENCY_LANDING;
      this.statusText = '紧急降落：火箭不足';
      return false;
    }
    try {
      await equipRocket(this.bot);
      await this.bot.activateItem();
      this.lastRocketAt = now;
      this.rocketsUsed++;
      return true;
    } catch (e) { return false; }
  }

  /** 前瞻推进：跳过已到达航点，返回目标索引 */
  advanceWaypoints(pos, radius) {
    while (this.waypointIndex < this.waypoints.length - 1
      && dist2(this.waypoints[this.waypointIndex].x, this.waypoints[this.waypointIndex].z, pos.x, pos.z) < radius) {
      this.waypointIndex++;
    }
    return this.waypointIndex;
  }

  /** 沿航向探测前方地形，返回是否可能撞墙 */
  probeCollision(pos, s) {
    if (this.state === STATE.CLIMB || this.state === STATE.LANDING || this.state === STATE.EMERGENCY_LANDING) return false;
    const dist = num(s.collisionProbeDistance, 60);
    const rad = this.bot.entity.yaw || 0;
    const dx = -Math.sin(rad), dz = Math.cos(rad);
    const vy = ((this.bot.entity.velocity && this.bot.entity.velocity.y) || 0) * 20;
    const steps = Math.max(1, Math.floor(dist / 12));
    const wp = this.waypoints[Math.min(this.waypointIndex, this.waypoints.length - 1)];
    for (let i = 1; i <= steps; i++) {
      const t = i * (dist / steps);
      const sx = Math.round(pos.x + dx * t), sz = Math.round(pos.z + dz * t);
      const predictedY = pos.y + vy * (t / Math.max(this.speed, 1));
      const floorY = Math.min(predictedY, wp.targetY);
      if (this.terrainHeight(sx, sz) + num(s.hitboxMargin, 3) > floorY) return true;
    }
    return false;
  }

  findSafeLandingSpot(pos, s) {
    let bestX = Math.round(pos.x), bestZ = Math.round(pos.z), bestScore = -Infinity;
    const radius = 8, step = 2;
    let budget = 0;
    const maxBudget = num(s.landingSearchBudget, 256);
    for (let dz = -radius; dz <= radius; dz += step) {
      for (let dx = -radius; dx <= radius; dx += step) {
        if (++budget > maxBudget) break;
        const x = Math.round(pos.x) + dx, z = Math.round(pos.z) + dz;
        const h = this.terrainHeight(x, z);
        let clearance = 0;
        for (let y = h + 1; y <= h + 24; y++) {
          try {
            const b = this.bot.blockAt({ x, y, z });
            if (b && (b.name === 'air' || b.name === 'cave_air' || b.name === 'void_air')) clearance++;
            else break;
          } catch (e) { clearance++; }
        }
        const score = clearance - Math.abs(dx) - Math.abs(dz);
        if (score > bestScore) { bestScore = score; bestX = x; bestZ = z; }
      }
    }
    return { x: bestX, z: bestZ, targetY: this.terrainHeight(bestX, bestZ) + Math.max(6, num(s.minClearance, 24) / 2) };
  }

  async tickTakeoff(pos, s) {
    const bot = this.bot;
    const idx = Math.min(this.waypoints.length - 1, Math.max(0, num(s.pathLookahead, 3) - 1));
    const aim = this.waypoints[idx] || this.waypoints[0];
    this.yaw = yawDegTo(pos.x, pos.z, aim.x, aim.z);
    this.pitch = -num(s.launchPitch, 38) * Math.PI / 180;
    try {
      bot.look(this.yaw * Math.PI / 180, this.pitch, true);
      bot.setControlState('forward', true);
    } catch (e) { /* noop */ }

    if (!bot.elytraFlying) {
      if (S_bool(s.standingTakeoff) && this.takeoffAttempts < num(s.standingTakeoffAttempts, 3)) {
        try { bot.setControlState('jump', true); } catch (e) { /* noop */ }
        if (bot.entity.onGround && !this.jumpIssued) {
          this.jumpIssued = true; this.takeoffAttempts++; this.takeoffHoldTicks = 0;
        }
        if (!bot.entity.onGround) { this.jumpIssued = false; this.takeoffHoldTicks++; }
        if (this.takeoffAttempts > 0 && this.takeoffHoldTicks >= 2 && !this.launched) {
          await this.fireRocket(true); this.launched = true;
        }
        this.statusText = `起飞中 · 尝试 ${this.takeoffAttempts}/${num(s.standingTakeoffAttempts, 3)}`;
      } else {
        // 无原地起飞能力：保持前进+抬头，靠火箭与地形起跳
        if (!this.launched) { await this.fireRocket(true); this.launched = true; }
        this.statusText = '起飞中（滑翔）';
      }
    } else {
      this.state = STATE.CLIMB;
      this.statusText = STATE_CN.CLIMB;
    }
  }

  async tickLanding(pos, s) {
    const bot = this.bot;
    const emergency = this.state === STATE.EMERGENCY_LANDING;
    const spot = emergency ? this.findSafeLandingSpot(pos, s)
      : this.waypoints[Math.min(this.waypointIndex, this.waypoints.length - 1)];
    this.yaw = yawDegTo(pos.x, pos.z, spot.x, spot.z);
    try { bot.look(this.yaw * Math.PI / 180, 0.06, true); bot.setControlState('forward', true); } catch (e) { /* noop */ }
    const ground = this.terrainHeight(Math.round(pos.x), Math.round(pos.z));
    const dist = this.target ? dist2(pos.x, pos.z, this.target.x, this.target.z) : 0;
    if (pos.y - ground <= 2.5 && this.speed < 12) return this.stop('已降落');
    this.statusText = `${emergency ? '紧急降落' : '降落中'} · 高度 ${Math.round(pos.y - ground)} · 距离 ${Math.round(dist)}`;
  }

  async tick() {
    if (!this.active || this._tickBusy) return;
    this._tickBusy = true;
    try {
      const bot = this.bot;
      if (!this.isActive()) { try { bot.setControlState('forward', false); } catch (e) {} return; }
      const pos = bot.entity.position;
      const vel = bot.entity.velocity || { x: 0, y: 0, z: 0 };
      const s = S.all();
      this.speed = speedBlocks(vel);
      this.ticks++;

      let chest = null;
      try { chest = bot.slots && bot.slots.equipment && bot.slots.equipment.chest; } catch (e) {}
      this.elytraDurability = remainingDurability(chest && String(chest.name).toLowerCase().includes('elytra') ? chest : null);
      this.rocketCount = countRockets(bot);

      // 火箭自动补货（每 40 拍）
      if (this.ticks % 40 === 0 && countRockets(bot) > 0) await equipRocket(bot);

      // 紧急降落判定
      if (S_bool(s.allowEmergencyLand) && this.state !== STATE.LANDING
        && this.state !== STATE.EMERGENCY_LANDING && this.state !== STATE.TAKEOFF) {
        const lowDur = this.elytraDurability >= 0 && this.elytraDurability <= num(s.minElytraDurability, 30);
        const lowRocket = this.rocketCount <= num(s.emergencyRockets, 1);
        if (lowDur || lowRocket) {
          this.state = STATE.EMERGENCY_LANDING;
          this.statusText = lowDur ? '紧急降落：鞘翅耐久过低' : '紧急降落：火箭不足';
          this.log(this.statusText, 'warn');
        }
      }

      if (!this.waypoints.length) { this.statusText = '无可用航线'; return this.stop('无可用航线'); }
      this.waypointIndex = Math.min(this.waypointIndex, this.waypoints.length - 1);

      if (this.state === STATE.TAKEOFF) { await this.tickTakeoff(pos, s); return; }

      // 前进
      try { bot.setControlState('forward', true); } catch (e) {}

      const targetIdx = this.advanceWaypoints(pos, num(s.waypointRadius, 56));
      const lookahead = Math.max(0, num(s.pathLookahead, 3) - 1);
      const aimIdx = Math.min(this.waypoints.length - 1, targetIdx + lookahead);
      const aim = this.waypoints[aimIdx];
      const distToTarget = this.target ? dist2(pos.x, pos.z, this.target.x, this.target.z) : 0;

      // 鞘翅收起 → 安全网点火
      if (!bot.elytraFlying && this.state !== STATE.LANDING && this.state !== STATE.EMERGENCY_LANDING) {
        await this.fireRocket(true);
        this.statusText = '鞘翅未展开，重新点火';
      }

      const desiredYaw = yawDegTo(pos.x, pos.z, aim.x, aim.z);
      this.yaw = approachAngle(this.yaw, desiredYaw, num(s.maxYawRate, 4));
      try { bot.look(this.yaw * Math.PI / 180, this.pitch, true); } catch (e) {}

      if (this.state === STATE.CLIMB) {
        const wp = this.waypoints[Math.min(this.waypointIndex, this.waypoints.length - 1)];
        if (pos.y >= wp.targetY - 8 || distToTarget < num(s.waypointRadius, 56)) {
          this.state = STATE.CRUISE; this.statusText = STATE_CN.CRUISE;
        }
      }

      // 碰撞探测 + 周期重规划
      const blocked = this.probeCollision(pos, s);
      const due = this.state === STATE.CRUISE && this.ticks - this.lastReplanTick >= Math.max(2, num(s.replanSeconds, 5)) * (1000 / Math.max(40, num(s.tickMs, 100)));
      if ((due || blocked) && this.state !== STATE.LANDING && this.state !== STATE.EMERGENCY_LANDING) {
        const sNow = S.all();
        this.waypoints = planRoute({ x: pos.x, y: pos.y, z: pos.z }, this.target, sNow, this.sample, this.dim);
        this.waypointIndex = 0; this.lastReplanTick = this.ticks;
        if (blocked) this.statusText = '检测到障碍，已重规划';
        const a = this.waypoints[Math.min(this.waypoints.length - 1, num(sNow.pathLookahead, 3) - 1)];
        this.yaw = approachAngle(this.yaw, yawDegTo(pos.x, pos.z, a.x, a.z), num(sNow.maxYawRate, 4));
      }

      // 高度控制：误差 → 期望俯仰（角度，正=抬头），再转 mineflayer（负=抬头）
      const current = this.waypoints[Math.min(this.waypointIndex, this.waypoints.length - 1)];
      const altError = current.targetY - pos.y;
      const verticalSpeed = clamp(altError * 0.35, -10, 8);
      let desiredPitch = clamp(Math.atan2(verticalSpeed, Math.max(this.speed, 6)) * 180 / Math.PI,
        num(s.minPitch, -32), num(s.maxPitch, 24));
      const landing = this.state === STATE.LANDING || this.state === STATE.EMERGENCY_LANDING;
      if (blocked && altError < 0 && !landing) desiredPitch = num(s.maxPitch, 24);
      const curPitchDeg = -this.pitch * 180 / Math.PI;
      const pitchDeg = clamp(curPitchDeg + clamp(desiredPitch - curPitchDeg, -num(s.maxPitchRate, 2.5), num(s.maxPitchRate, 2.5)),
        num(s.minPitch, -32), num(s.maxPitch, 24));
      this.pitch = -pitchDeg * Math.PI / 180;
      try { bot.look(this.yaw * Math.PI / 180, this.pitch, true); } catch (e) {}

      if (landing) { await this.tickLanding(pos, s); return; }

      // 到达判定
      if (distToTarget < num(s.waypointRadius, 56)
        && Math.abs(pos.y - current.targetY) <= num(s.arrivalHeightTolerance, 14)) {
        if (S_bool(s.autoLand)) { this.state = STATE.LANDING; this.statusText = STATE_CN.LANDING; }
        else return this.finish();
        return;
      }

      // 火箭点火（节省模式）
      const lowSpeed = this.speed < num(s.targetSpeed, 22) * (S_bool(s.conserveFireworks) ? num(s.conserveThreshold, 0.85) : 0.7);
      const needClimb = altError > num(s.boostAltitudeThreshold, 12);
      if (needClimb || lowSpeed) await this.fireRocket(false);

      this.statusText = `${STATE_CN[this.state] || this.state} · 航点 ${this.waypointIndex + 1}/${this.waypoints.length}`
        + ` · 距离 ${Math.round(distToTarget)} · 速度 ${Math.round(this.speed)}`
        + ` · 耐久 ${this.elytraDurability < 0 ? '?' : this.elytraDurability} · 火箭 ${this.rocketsUsed}${this.rocketsUsed ? '/' + this.rocketCount : ''}`;

      if (S_bool(s.logSteps) && this.ticks % 10 === 0) {
        this.log(`y=${pos.y.toFixed(1)}/${current.targetY} v=${this.speed.toFixed(1)} wp=${this.waypointIndex + 1}/${this.waypoints.length}`);
      }
    } catch (e) {
      this.log('控制拍异常：' + e.message, 'error');
    } finally {
      this._tickBusy = false;
    }
    if (this.active) {
      const ms = Math.max(40, num(S.get('tickMs'), 100));
      ctx.setTimeout(() => this.tick(), ms);
    }
  }

  finish() {
    this.state = STATE.DONE;
    this.statusText = STATE_CN.DONE;
    const bot = this.bot;
    try { bot.setControlState('forward', false); bot.setControlState('jump', false); } catch (e) {}
    this.log(`已抵达目标 · 消耗火箭 ${this.rocketsUsed}`, 'ok');
    this.reply(`已抵达 · 火箭 ${this.rocketsUsed} 枚`);
    return this.stop('已抵达');
  }

  reset() {
    this.state = STATE.IDLE; this.active = false;
    this.waypoints = []; this.waypointIndex = 0;
    try { this.bot.setControlState('forward', false); this.bot.setControlState('jump', false); } catch (e) {}
  }

  stop(reason) {
    if (!this.active && this.state === STATE.IDLE) return { ok: true, already: true };
    this.active = false;
    this.state = STATE.IDLE;
    this.stopReason = reason || '手动停止';
    const bot = this.bot;
    try {
      bot.setControlState('forward', false);
      bot.setControlState('sprint', false);
      bot.setControlState('jump', false);
      bot.setControlState('sneak', true);   // 开伞
    } catch (e) {}
    ctx.setTimeout(() => { try { bot.setControlState('sneak', false); } catch (e) {} }, 1500);
    if (this._boundDisconnect) { try { bot.removeListener('end', this._boundDisconnect); } catch (e) {} this._boundDisconnect = null; }
    this.log(`降落（${this.stopReason}）：飞行 ${((Date.now() - this.startedAt) / 1000).toFixed(0)}s，火箭 ${this.rocketsUsed} 枚`, 'ok');
    sessions.delete(this.name);
    emit();
    return { ok: true, reason: this.stopReason };
  }

  status() {
    let pos = null, flying = false;
    try {
      const p = this.bot.entity.position;
      pos = { x: p.x, y: p.y, z: p.z };
      flying = !!this.bot.elytraFlying;
    } catch (e) { /* noop */ }
    return {
      name: this.name, active: this.active, state: this.state, stateText: this.statusText,
      mode: this.opts.mode, target: this.target,
      targetY: num(this.opts.targetY, 0), tx: this.opts.tx, tz: this.opts.tz,
      pos, speed: +this.speed.toFixed(2), flying,
      waypoint: this.waypoints.length ? this.waypointIndex + 1 : 0,
      waypoints: this.waypoints.length,
      rocketsUsed: this.rocketsUsed, rocketsLeft: this.rocketCount,
      durability: this.elytraDurability,
      predictor: !!this.predictor,
      elapsedMs: Date.now() - this.startedAt,
      stopReason: this.stopReason,
    };
  }
}

/* ============ 面板 API ============ */
function pickBot(name) {
  const list = ctx.bots().filter(b => b.status === 'online' && b.bot);
  if (name) {
    const b = ctx.getBot(String(name).trim());
    if (b && b.status === 'online' && b.bot) return b;
  }
  return list[0] || null;
}
function canCommand(bot, inst, username) {
  const mode = String(S.get('mode', 'all'));
  if (mode === 'none') return false;
  if (mode === 'op') {
    const ops = S.get('opList', []) || [];
    return ops.some(o => String(o).toLowerCase() === String(username).toLowerCase());
  }
  return true;
}

async function doStart(args) {
  const b = pickBot(args && args.botName);
  if (!b) throw new Error('没有在线假人（鞘翅飞行需要已连接的原生假人）');
  const prev = sessions.get(b.name);
  if (prev && prev.active) throw new Error(`假人 ${b.name} 正在飞行，请先停止`);
  const mode = (args && args.mode) === 'hover' ? 'hover' : 'goto';
  const pos = b.bot.entity.position;
  const targetY = num(args && args.targetY, pos.y + num(S.get('cruiseAltitude', 60), 60));
  let tx = num(args && args.tx, pos.x), tz = num(args && args.tz, pos.z);
  if (mode === 'goto' && !(args && args.tx != null && args.tz != null)) throw new Error('巡航模式需要提供 tx / tz');
  const s = new FlightSession(b.name, b.bot, b.inst, { mode, targetY, tx, tz });
  sessions.set(b.name, s);
  await s.start();
  return { ok: true, status: s.status() };
}
function doStop(args) {
  const name = String((args && args.botName) || '');
  if (name && sessions.has(name)) return sessions.get(name).stop('面板停止');
  let out = 0;
  for (const s of [...sessions.values()]) { s.stop('面板全部停止'); out++; }
  return { ok: true, stopped: out };
}
async function doReset(args) {
  const name = String((args && args.botName) || '');
  const s = name ? sessions.get(name) : [...sessions.values()][0];
  if (!s || !s.target) throw new Error('没有可重置的飞行目标');
  const t = { ...s.target };
  const botName = s.name;
  s.reset();
  sessions.delete(botName);
  return doStart({ botName, mode: 'goto', tx: t.x, tz: t.z, targetY: t.y });
}
function doStatus() {
  const list = [];
  for (const s of sessions.values()) list.push(s.status());
  return {
    ok: true, sessions: list,
    bots: ctx.bots().map(b => ({ name: b.name, status: b.status })),
    settings: {
      predictTerrain: S_bool(S.get('predictTerrain')), seed: num(S.get('seed'), 0),
      mode: String(S.get('mode', 'all')), tickMs: num(S.get('tickMs'), 100),
    },
  };
}
function doConfig(args) {
  if (!args || !Object.keys(args).length) return { ok: true, config: S.all() };
  for (const [k, v] of Object.entries(args)) if (k in DEFAULTS) S.set(k, v);
  return { ok: true, config: S.all() };
}
function emit() { try { ctx.ui.emit('elytra-state', doStatus()); } catch (e) { /* noop */ } }

/* ============ 面板 UI（分组排版 + 实时状态） ============ */
const PANEL = (function () {
  const html = `
<div class="elyRoot" style="font-size:13px;color:var(--tx,#e6e9f0)">
<style>
.elyRoot{--ebg:var(--card2,#171a23);--eline:var(--line,#2a2f3d);--eac:#7b7bff}
.elyRoot *{box-sizing:border-box}
.ely-tabs{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;border-bottom:1px solid var(--eline);padding-bottom:8px}
.ely-tabs button{border:1px solid var(--eline);background:transparent;color:var(--muted,#8b91a3);border-radius:8px;padding:5px 11px;cursor:pointer;font-size:12px}
.ely-tabs button.on{background:var(--eac);border-color:var(--eac);color:#fff}
.ely-pane{display:none}.ely-pane.on{display:block}
.ely-row{display:flex;gap:8px;align-items:center;margin:8px 0;flex-wrap:wrap}
.ely-row>label{min-width:92px;color:var(--muted,#8b91a3);font-size:12px}
.elyRoot select,.elyRoot input{background:var(--ebg);color:inherit;border:1px solid var(--eline);border-radius:8px;padding:6px 9px;font-size:12.5px;outline:none}
.elyRoot input[type=number]{width:92px}
.elyRoot button{background:var(--ebg);color:inherit;border:1px solid var(--eline);border-radius:8px;padding:6px 13px;cursor:pointer;font-size:12px}
.elyRoot button:hover{border-color:var(--eac)}
.elyRoot button.pri{background:var(--eac);border-color:var(--eac);color:#fff}
.elyRoot button.danger{background:#b14a4a;border-color:#b14a4a;color:#fff}
.ely-card{background:var(--ebg);border:1px solid var(--eline);border-radius:10px;padding:11px 13px;margin:10px 0}
.ely-card h4{margin:0 0 9px;font-size:13px;color:var(--eac)}
.ely-tip{color:var(--muted,#8b91a3);font-size:11.5px;line-height:1.7}
.ely-stat{font-family:ui-monospace,monospace;font-size:12px;line-height:1.75;white-space:pre-wrap}
.ely-pill{display:inline-block;font-size:11px;padding:2px 8px;border-radius:999px;background:var(--ebg);border:1px solid var(--eline);margin-right:6px}
.ely-pill.on{color:#34c77b;border-color:#2c5f45}
.ely-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:7px 12px}
.ely-grid .k{font-size:11px;color:var(--muted,#8b91a3);margin-bottom:3px}
.ely-grid .f{display:flex;align-items:center;gap:6px}
.ely-code{background:#0d1018;border:1px solid var(--eline);border-radius:8px;padding:8px 10px;font-family:ui-monospace,monospace;font-size:11.5px;line-height:1.8;color:#a9b4d0}
</style>

<div class="ely-row">
  <label>假人</label><select id="elyBot"></select>
  <button id="elyRefresh">刷新</button>
  <span id="elyFlyBadge" class="ely-pill">未飞行</span>
</div>

<div class="ely-tabs">
  <button data-p="fly" class="on">飞行</button>
  <button data-p="route">路径规划</button>
  <button data-p="seed">种子预测</button>
  <button data-p="rocket">火箭与转向</button>
  <button data-p="safe">起飞降落与安全</button>
  <button data-p="cmd">命令帮助</button>
</div>

<div class="ely-pane on" data-p="fly">
  <div class="ely-card">
    <h4>起飞控制</h4>
    <div class="ely-row"><label>模式</label><select id="elyMode">
      <option value="goto">寻路飞往坐标（A* 绕山）</option>
      <option value="hover">原地起飞悬停</option>
    </select></div>
    <div class="ely-row"><label>目标高度 Y</label><input type="number" id="elyY" step="1"><button id="elyCurY">当前+60</button></div>
    <div class="ely-row" id="elyGoRow"><label>目标坐标</label><input type="number" id="elyTx" placeholder="x"><input type="number" id="elyTz" placeholder="z"><button id="elyCurPos">前方500</button></div>
    <div class="ely-row"><button class="pri" id="elyStart">🚀 起飞寻路</button><button class="danger" id="elyStop">🪂 降落</button><button id="elyReset">↻ 重置重飞</button><button id="elyStopAll">全部降落</button></div>
    <div class="ely-tip">假人背包需有<b>鞘翅</b>（自动装备胸甲）与<b>烟花火箭</b>。寻路会自动绕开高山、前瞻切弯、撞墙重规划；耐久/火箭不足自动紧急降落。</div>
  </div>
  <div class="ely-card"><h4>实时状态</h4><div class="ely-stat" id="elyStat">—</div></div>
</div>

<div class="ely-pane" data-p="route">
  <div class="ely-card"><h4>路径规划（对齐模组 FlightSettings）</h4><div class="ely-grid">
    <div><div class="k">巡航高出地形</div><div class="f"><input type="number" data-c="cruiseAltitude"></div></div>
    <div><div class="k">最小离地间隙</div><div class="f"><input type="number" data-c="minClearance"></div></div>
    <div><div class="k">航点到达半径</div><div class="f"><input type="number" data-c="waypointRadius"></div></div>
    <div><div class="k">A* 网格边长</div><div class="f"><input type="number" data-c="cellSize"></div></div>
    <div><div class="k">绕行边距</div><div class="f"><input type="number" data-c="detourMargin"></div></div>
    <div><div class="k">高度惩罚</div><div class="f"><input type="number" data-c="heightPenalty" step="0.1"></div></div>
    <div><div class="k">未知区域惩罚</div><div class="f"><input type="number" data-c="unknownPenalty"></div></div>
    <div><div class="k">A* 距离上限</div><div class="f"><input type="number" data-c="maxAStarDistance"></div></div>
    <div><div class="k">重规划间隔(秒)</div><div class="f"><input type="number" data-c="replanSeconds"></div></div>
    <div><div class="k">前瞻航点数</div><div class="f"><input type="number" data-c="pathLookahead"></div></div>
  </div><div class="ely-row" style="margin-top:12px"><button id="elySaveRoute" class="pri">保存</button></div></div>
</div>

<div class="ely-pane" data-p="seed">
  <div class="ely-card"><h4>种子地形预测（视野外航线）</h4>
    <div class="ely-row"><label><input type="checkbox" data-c="predictTerrain"> 启用种子预测</label><span class="ely-tip">未加载区块用带种子的确定性噪声推算地形</span></div>
    <div class="ely-row"><label>世界种子</label><input type="number" data-c="seed" step="1"></div>
    <div class="ely-row"><label>起伏幅度</label><input type="number" data-c="predictAmplitude"></div>
    <div class="ely-row"><label>海平面高度</label><input type="number" data-c="seaLevel"></div>
    <div class="ely-tip">⚠ JS 侧无 MC 1.21 噪声生成器，预测为近似地形：能规划视野外方向，但不保证逐格与服务端真实地形一致；已加载区块始终用真实高度图，不受影响。</div>
    <div class="ely-row" style="margin-top:12px"><button id="elySaveSeed" class="pri">保存</button></div>
  </div>
</div>

<div class="ely-pane" data-p="rocket">
  <div class="ely-card"><h4>火箭与转向</h4><div class="ely-grid">
    <div><div class="k">火箭间隔(ms)</div><div class="f"><input type="number" data-c="rocketCooldownMs"></div></div>
    <div><div class="k">单次最多火箭</div><div class="f"><input type="number" data-c="maxRockets"></div></div>
    <div><div class="k">目标速度(格/秒)</div><div class="f"><input type="number" data-c="targetSpeed" step="0.5"></div></div>
    <div><div class="k">节省阈值</div><div class="f"><input type="number" data-c="conserveThreshold" step="0.05"></div></div>
    <div><div class="k">爬升点火阈值</div><div class="f"><input type="number" data-c="boostAltitudeThreshold"></div></div>
    <div><div class="k">最大偏航速率(°/拍)</div><div class="f"><input type="number" data-c="maxYawRate" step="0.1"></div></div>
    <div><div class="k">最大俯仰速率(°/拍)</div><div class="f"><input type="number" data-c="maxPitchRate" step="0.1"></div></div>
    <div><div class="k">起飞仰角(°)</div><div class="f"><input type="number" data-c="launchPitch"></div></div>
    <div><div class="k">俯仰下限(°)</div><div class="f"><input type="number" data-c="minPitch"></div></div>
    <div><div class="k">俯仰上限(°)</div><div class="f"><input type="number" data-c="maxPitch"></div></div>
  </div>
  <div class="ely-row" style="margin-top:12px"><label><input type="checkbox" data-c="conserveFireworks"> 节省火箭</label><button id="elySaveRocket" class="pri">保存</button></div></div>
</div>

<div class="ely-pane" data-p="safe">
  <div class="ely-card"><h4>起飞 / 降落 / 安全</h4><div class="ely-grid">
    <div><div class="k">原地起跳尝试次数</div><div class="f"><input type="number" data-c="standingTakeoffAttempts"></div></div>
    <div><div class="k">最低鞘翅耐久</div><div class="f"><input type="number" data-c="minElytraDurability"></div></div>
    <div><div class="k">紧急火箭阈值</div><div class="f"><input type="number" data-c="emergencyRockets"></div></div>
    <div><div class="k">碰撞探测距离</div><div class="f"><input type="number" data-c="collisionProbeDistance"></div></div>
    <div><div class="k">命中盒余量</div><div class="f"><input type="number" data-c="hitboxMargin"></div></div>
    <div><div class="k">到达高度容差</div><div class="f"><input type="number" data-c="arrivalHeightTolerance"></div></div>
    <div><div class="k">控制节拍(ms)</div><div class="f"><input type="number" data-c="tickMs"></div></div>
  </div>
  <div class="ely-row" style="margin-top:12px">
    <label><input type="checkbox" data-c="standingTakeoff"> 原地起跳</label>
    <label><input type="checkbox" data-c="autoLand"> 到达自动降落</label>
    <label><input type="checkbox" data-c="allowEmergencyLand"> 紧急降落</label>
    <label><input type="checkbox" data-c="logSteps"> 逐拍日志</label>
    <button id="elySaveSafe" class="pri">保存</button>
  </div></div>
</div>

<div class="ely-pane" data-p="cmd">
  <div class="ely-card"><h4>聊天命令</h4><div class="ely-code">
#elytra go &lt;x&gt; &lt;z&gt; [y]  寻路飞往坐标<br>
#elytra stop               停止降落<br>
#elytra reset              重置状态机重飞<br>
#elytra status             当前状态<br>
#elytra seed &lt;long&gt;       设置世界种子<br>
#elytra predict on|off     开关种子预测<br>
#fly [y]                   原地起飞悬停（兼容）<br>
#flyto x z [y]             等同 go（兼容）
  </div></div>
  <div class="ely-card"><h4>权限</h4>
    <div class="ely-row"><label>聊天命令权限</label><select data-c="mode"><option value="all">所有人</option><option value="op">仅管理员</option><option value="none">仅面板</option></select></div>
    <div class="ely-row"><label>管理员名单</label><input type="text" data-c="opList" placeholder="逗号分隔玩家名"></div>
    <div class="ely-row"><button id="elySaveCmd" class="pri">保存</button></div>
  </div>
</div>
`;
  const i18n = { 'elytra.name': '鞘翅寻路' };
  let root = null;
  function $(id) { return root.querySelector('#' + id); }
  function $$(sel) { return [...root.querySelectorAll(sel)]; }
  function call(action, args) {
    return new Promise((resolve) => {
      const s = window.socket;
      if (!s) return resolve({ ok: false, error: '未连接' });
      s.emit('plugin-call', { plugin: ID, action, args: args || {} }, (r) => resolve(r || { ok: false }));
    });
  }
  function fmtStatus(d) {
    if (!d || !d.sessions || !d.sessions.length) return '当前没有飞行中的假人。';
    return d.sessions.map(s => {
      const p = s.pos ? `x=${s.pos.x.toFixed(0)} y=${s.pos.y.toFixed(1)} z=${s.pos.z.toFixed(0)}` : '位置未知';
      const tg = s.target ? ` → ${Math.round(s.target.x)},${Math.round(s.target.z)}` : '';
      return `● ${s.name}  ${s.stateText} [${s.state}]\n  ${p}${tg}  速度=${s.speed}  鞘翅=${s.flying ? '展开' : '未展开'}\n  航点=${s.waypoint}/${s.waypoints}  耐久=${s.durability}  火箭=${s.rocketsUsed}/${s.rocketsLeft}${s.predictor ? '  [种子预测]' : ''}`;
    }).join('\n\n');
  }
  async function refresh() {
    const d = await call('status');
    const bots = (d.bots || []).filter(b => b.status === 'online');
    const sel = $('elyBot'); const cur = sel.value;
    sel.innerHTML = bots.map(b => `<option value="${b.name}">${b.name}</option>`).join('') || '<option value="">（无在线假人）</option>';
    if (cur && bots.some(b => b.name === cur)) sel.value = cur;
    const ss = d.sessions || [];
    const badge = $('elyFlyBadge');
    if (ss.length) { badge.textContent = `飞行中 ×${ss.length}`; badge.className = 'ely-pill on'; }
    else { badge.textContent = '未飞行'; badge.className = 'ely-pill'; }
    $('elyStat').textContent = fmtStatus(d);
    return d;
  }
  async function loadCfg() {
    const d = await call('config'); const c = d.config || {};
    $$('[data-c]').forEach(el => {
      const k = el.dataset.c; if (!(k in c)) return;
      if (el.type === 'checkbox') el.checked = !!c[k];
      else if (k === 'opList') el.value = (c[k] || []).join(',');
      else el.value = c[k];
    });
  }
  function collectCfg(keys) {
    const out = {};
    keys.forEach(k => {
      const el = $$('[data-c="' + k + '"]')[0]; if (!el) return;
      if (el.type === 'checkbox') out[k] = el.checked;
      else if (k === 'opList') out[k] = el.value.split(',').map(x => x.trim()).filter(Boolean);
      else out[k] = Number(el.value);
    });
    return out;
  }
  async function save(keys) { await call('config', collectCfg(keys)); if (window.mfpmToast) window.mfpmToast('参数已保存'); }

  function init(el) {
    root = el;
    $$('.ely-tabs button').forEach(b => b.onclick = () => {
      $$('.ely-tabs button').forEach(x => x.classList.remove('on'));
      $$('.ely-pane').forEach(x => x.classList.remove('on'));
      b.classList.add('on');
      root.querySelector('.ely-pane[data-p="' + b.dataset.p + '"]').classList.add('on');
    });
    $('elyMode').onchange = () => { $('elyGoRow').style.display = $('elyMode').value === 'goto' ? 'flex' : 'none'; };
    $('elyRefresh').onclick = refresh;
    $('elyCurY').onclick = () => { $('elyY').value = Math.round(120); };
    $('elyCurPos').onclick = () => { $('elyTx').value = 0; $('elyTz').value = 500; };
    $('elyStart').onclick = async () => {
      const args = { botName: $('elyBot').value, mode: $('elyMode').value };
      if ($('elyY').value !== '') args.targetY = Number($('elyY').value);
      if (args.mode === 'goto') { args.tx = Number($('elyTx').value); args.tz = Number($('elyTz').value); }
      const r = await call('start', args);
      if (window.mfpmToast) window.mfpmToast(r.ok ? '已起飞寻路' : (r.error || '起飞失败'), !r.ok);
      refresh();
    };
    $('elyStop').onclick = async () => { await call('stop', { botName: $('elyBot').value }); refresh(); };
    $('elyReset').onclick = async () => { const r = await call('reset', { botName: $('elyBot').value }); if (window.mfpmToast && !r.ok) window.mfpmToast(r.error || '重置失败', true); refresh(); };
    $('elyStopAll').onclick = async () => { await call('stop', {}); refresh(); };
    $('elySaveRoute').onclick = () => save(['cruiseAltitude','minClearance','waypointRadius','cellSize','detourMargin','heightPenalty','unknownPenalty','maxAStarDistance','replanSeconds','pathLookahead']);
    $('elySaveSeed').onclick = () => save(['predictTerrain','seed','predictAmplitude','seaLevel']);
    $('elySaveRocket').onclick = () => save(['rocketCooldownMs','maxRockets','targetSpeed','conserveFireworks','conserveThreshold','boostAltitudeThreshold','maxYawRate','maxPitchRate','launchPitch','minPitch','maxPitch']);
    $('elySaveSafe').onclick = () => save(['standingTakeoff','standingTakeoffAttempts','autoLand','allowEmergencyLand','minElytraDurability','emergencyRockets','collisionProbeDistance','hitboxMargin','arrivalHeightTolerance','tickMs','logSteps']);
    $('elySaveCmd').onclick = () => save(['mode','opList']);
    window.socket && window.socket.on('plugin-event', (e) => { if (e.plugin === ID && e.event === 'elytra-state') $('elyStat').textContent = fmtStatus(e.data); });
    refresh(); loadCfg();
    return () => { root = null; };
  }
  return { html, i18n, init, css: '' };
})();

/* ============ 注册 ============ */
function register(c) {
  ctx = c;
  if (c.router) {
    c.router.get('/panel', (req, res) => res.json(PANEL));
    c.router.get('/status', (req, res) => res.json(doStatus()));
    c.router.get('/config', (req, res) => res.json(S.all()));
    c.router.post('/run', async (req, res) => {
      try {
        const name = String((req.body && req.body.botName) || '');
        const b = pickBot(name);
        if (!b) return res.json({ ok: false, error: '假人不存在或已离线' });
        const cmd = String((req.body && req.body.cmd) || '').trim();
        const parts = cmd.split(/\s+/);
        if (parts[0] === 'stop' || parts[0] === '#flystop') return res.json(doStop({ botName: b.name }));
        if (parts[0] === 'reset') return res.json(await doReset({ botName: b.name }));
        const x = Number(parts[1]), z = Number(parts[2]), y = parts[3] != null ? Number(parts[3]) : undefined;
        if (!Number.isFinite(x) || !Number.isFinite(z)) return res.json({ ok: false, error: '用法：go <x> <z> [y]' });
        return res.json(await doStart({ botName: b.name, mode: 'goto', tx: x, tz: z, targetY: y }));
      } catch (e) { res.json({ ok: false, error: e.message }); }
    });
  }

  const actions = { start: doStart, stop: doStop, reset: doReset, status: doStatus, config: doConfig };
  for (const [a, fn] of Object.entries(actions)) c.ui.onCall(a, fn);

  c.onBot((bot, inst) => {
    const name = inst.name;
    const onChat = (username, message) => {
      if (!canCommand(bot, inst, username)) return;
      const m = String(message || '').trim();
      if (!/^#(elytra|fly)/.test(m)) return;
      const parts = m.split(/\s+/);
      (async () => {
        try {
          if (parts[0] === '#flystop') { doStop({ botName: name }); return; }
          if (parts[0] === '#flyhelp' || (parts[0] === '#elytra' && parts[1] === 'help')) {
            bot.chat('#elytra go x z [y] | stop | reset | status | seed <long> | predict on|off');
            return;
          }
          if (parts[0] === '#elytra') {
            const sub = (parts[1] || '').toLowerCase();
            if (sub === 'stop') { doStop({ botName: name }); return; }
            if (sub === 'reset') { await doReset({ botName: name }); return; }
            if (sub === 'status') {
              const s = sessions.get(name);
              bot.chat(s ? `[鞘翅] ${s.statusText}` : '[鞘翅] 未飞行');
              return;
            }
            if (sub === 'seed') {
              const seed = Number(parts[2]);
              if (!Number.isFinite(seed)) { bot.chat('用法：#elytra seed <long>'); return; }
              S.set('seed', seed); bot.chat(`[鞘翅] 种子已设为 ${seed}`); return;
            }
            if (sub === 'predict') {
              const on = /^(on|true|1)$/i.test(parts[2] || '');
              S.set('predictTerrain', on); bot.chat(`[鞘翅] 种子预测 ${on ? '开启' : '关闭'}`); return;
            }
            if (sub === 'config') {
              bot.chat(`[鞘翅] 预测=${S_bool(S.get('predictTerrain'))} 种子=${num(S.get('seed'), 0)} 前瞻=${num(S.get('pathLookahead'), 3)} 节省=${S_bool(S.get('conserveFireworks'))}`);
              return;
            }
            if (sub === 'go') {
              const x = Number(parts[2]), z = Number(parts[3]), y = parts[4] != null ? Number(parts[4]) : undefined;
              if (!Number.isFinite(x) || !Number.isFinite(z)) { bot.chat('用法：#elytra go <x> <z> [y]'); return; }
              await doStart({ botName: name, mode: 'goto', tx: x, tz: z, targetY: y }); return;
            }
            return;
          }
          if (parts[0] === '#flyto') {
            const x = Number(parts[1]), z = Number(parts[2]), y = parts[3] != null ? Number(parts[3]) : undefined;
            if (!Number.isFinite(x) || !Number.isFinite(z)) { bot.chat('用法：#flyto <x> <z> [y]'); return; }
            await doStart({ botName: name, mode: 'goto', tx: x, tz: z, targetY: y }); return;
          }
          // #fly [Y]
          const y = parts[1] != null ? Number(parts[1]) : undefined;
          await doStart({ botName: name, mode: 'hover', targetY: y });
        } catch (e) { try { bot.chat('[鞘翅] ' + e.message); } catch (_) { /* noop */ } }
      })();
    };
    bot.on('chat', onChat);
    return () => {
      try { bot.removeListener('chat', onChat); } catch (e) { /* noop */ }
      if (sessions.has(name) && sessions.get(name).active) sessions.get(name).stop('假人下线');
    };
  });

  c.setInterval(() => { emit(); }, 3000);
  c.log('鞘翅寻路插件 v2.0.0 已就绪（A* 绕山 / 种子预测 / 前瞻转向 / 紧急降落）', 'ok');
  return function unregister() {
    for (const s of [...sessions.values()]) s.stop('插件停用');
    sessions.clear();
  };
}

module.exports = {
  id: ID,
  name: '鞘翅寻路 (Elytra Pathfinder)',
  version: VERSION,
  description: '对标 elytra-pathfinder 模组：种子地形预测、A* 绕山寻路、前瞻转向、碰撞重规划、火箭管理、紧急降落。',
  author: 'mfpm',
  apiVersion: 1,
  panel: true,
  register,
};

// 纯函数钩子（供单测）
module.exports.__test = {
  num, clamp, floorDiv, wrapDegrees, approachAngle, yawTo, yawDegTo, dist2, speedBlocks, reachedTarget,
  remainingDurability, hash2, smoothNoise, makePredictor, MinHeap, keyOf, heuristic,
  planAStar, planDirect, withAltitudes, planRoute, S_bool,
  dimInfo, STATE, STATE_CN,
};
