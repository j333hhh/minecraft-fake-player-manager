/**
 * mcassistant.js — AI 伙伴 · 红石 / 建筑 / 聊天助理（mfpm 内置插件）
 * version 1.0.0 · 单文件
 *
 * 设计参照：
 *   Player2NPC  —— 服务端具身 AI 伙伴，聊天栏自然语言下指令，"大脑"
 *   PlayerEngine —— 把「当玩家」抽象成物品栏 / 方块交互 / 寻路 / 任务系统，"身体"
 *                   （官方注明 complex building is not yet supported，故本插件只做组件式蓝图）
 *   mc_aiplayer  —— LLM 选意图 → Goal 定完成条件 → 确定性状态机执行 + 安全网
 *   EAgent       —— Edge 自动化 DeepSeek 网页版，免 API Key，但没有上下文记忆
 *
 * 本插件补齐 EAgent 缺的那层：分层记忆 + token 预算 + 0.9 阈值自摘要 + 新对话注入，
 * 让「DeepSeek 网页版」与「llstock 风格多接口 API」共用同一份对话状态，网页失败自动降级。
 *
 * 定位：只做红石 / 建筑 / 聊天助理，不做自主生存、打怪、挖矿循环。
 * 约束：LLM 只吐受约束的组件式蓝图 IR，永不输出逐块序列或服务器指令；一切动作走护栏。
 */
'use strict';

const ID = 'mcassistant';
const VERSION = '1.0.0';

// ============================================================
// 基础工具
// ============================================================
const wait = (ms) => new Promise(r => setTimeout(r, ms));
const stripColor = (s) => (s == null ? '' : String(s).replace(/§[0-9a-fk-or]/gi, '').replace(/\u00a0/g, ' ').trim());
function clampNum(n, lo, hi, def) { n = Number(n); if (!isFinite(n)) return def; return Math.min(hi, Math.max(lo, n)); }
function parseJSON(text) {
  if (text == null) return null;
  const s = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const i = s.indexOf('{'), j = s.lastIndexOf('}');
  if (i >= 0 && j > i) { try { return JSON.parse(s.slice(i, j + 1)); } catch (e) { } }
  return null;
}
/** 聊天组件 → 纯文本（自带，不依赖宿主内部模块） */
function toText(c) {
  if (c == null) return '';
  if (typeof c === 'string') return c;
  if (typeof c !== 'object') return String(c);
  const out = [];
  const walk = (x) => {
    if (x == null) return;
    if (typeof x === 'string') { out.push(x); return; }
    if (typeof x !== 'object') { out.push(String(x)); return; }
    if (x.text != null) out.push(String(x.text));
    else if (x.translate != null) out.push(String(x.translate));
    if (Array.isArray(x.with)) x.with.forEach(walk);
    if (Array.isArray(x.extra)) x.extra.forEach(walk);
    if (typeof x.json === 'string') { try { walk(JSON.parse(x.json)); } catch (e) { out.push(x.json); } }
    else if (x.json && typeof x.json === 'object') walk(x.json);
  };
  walk(c);
  return out.join('');
}
/** 中文保守高估：1 个汉字约 1.5 token，英文按 4 字符 1 token */
function estTokens(s) {
  const t = String(s || '');
  const cn = (t.match(/[\u4e00-\u9fa5]/g) || []).length;
  const rest = t.length - cn;
  return Math.ceil(cn / 1.5 + rest / 4 + 8);
}

// ============================================================
// AI 平台预设（与 llstock 7.1.3 一致）
// ============================================================
const AI_PROVIDERS = [
  { id: 'bailian', name: '阿里云百炼', baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus', models: ['qwen-plus', 'qwen-turbo', 'qwen-max', 'deepseek-v3'], type: 'openai' },
  { id: 'zhipu', name: '智谱 GLM', baseURL: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-plus', models: ['glm-4-plus', 'glm-4-air', 'glm-4-flash'], type: 'openai' },
  { id: 'deepseek', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', model: 'deepseek-chat', models: ['deepseek-chat', 'deepseek-reasoner'], type: 'openai' },
  { id: 'moonshot', name: 'Moonshot (Kimi)', baseURL: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k', models: ['moonshot-v1-8k', 'moonshot-v1-32k'], type: 'openai' },
  { id: 'openai', name: 'OpenAI', baseURL: 'https://api.openai.com/v1', model: 'gpt-4o-mini', models: ['gpt-4o', 'gpt-4o-mini'], type: 'openai' },
  { id: 'openrouter', name: 'OpenRouter', baseURL: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o-mini', models: ['openrouter/auto', 'openai/gpt-4o-mini', 'deepseek/deepseek-chat', 'meta-llama/llama-3.3-70b-instruct:free'], type: 'openai' },
  { id: 'anthropic', name: 'Anthropic', baseURL: 'https://api.anthropic.com/v1', model: 'claude-3-5-haiku-latest', models: ['claude-3-5-sonnet-latest', 'claude-3-5-haiku-latest'], type: 'anthropic' },
  { id: 'gemini', name: 'Google Gemini', baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.0-flash', models: ['gemini-2.0-flash', 'gemini-1.5-pro'], type: 'openai' },
  { id: 'ollama', name: 'Ollama 本地', baseURL: 'http://localhost:11434/v1', model: 'qwen2.5', models: ['qwen2.5', 'llama3'], type: 'openai' },
  { id: 'custom', name: '自定义 (OpenAI 兼容)', baseURL: '', model: '', models: [], type: 'openai' },
];

// ============================================================
// 默认配置（大致与 llstock 相同，另加网页通道 / 记忆 / 助理 / 建造 / 红石）
// ============================================================
function defaultConfig() {
  return {
    ai: {
      provider: 'deepseek', apiKey: '', baseURL: AI_PROVIDERS[2].baseURL, model: AI_PROVIDERS[2].model,
      temperature: 0.6, maxTokens: 1200, topP: 0.9, timeoutMs: 45000,
      // 多接口优先级列表：按数组顺序调用，每项 { id,name,provider,baseURL,apiKey,model,enabled }
      endpoints: [],
      retry: { attempts: 3, delayMs: 700 },
      overallTimeoutMs: 120000,
      cooldownMin: 30,
      systemPrompt: [
        '你是 Minecraft 服务器里一个真实玩家模样的 AI 伙伴。你只能通过说话、按蓝图放置方块来帮忙，不能执行服务器命令。',
        '你只负责三类事：陪玩家聊天、设计并搭建建筑、设计并搭建红石电路。不要提出打怪、挖矿、刷怪、PVP 之类的自主生存任务。',
        '输出必须是且仅是一个 JSON 对象，不要输出解释文字、不要包代码块。字段：',
        '{"intent":"chat|build|redstone|query|stop","reply":"中文短回复，不超过120字","blueprint":null 或 {"kind":"build|redstone","components":[...]},"needConfirm":true,"reason":"一句话说明"}',
        '建筑 blueprint.components 每项：{"type":"wall|platform|pillar|frame|box","from":[dx,dy,dz],"to":[dx,dy,dz],"block":"stone_bricks"}，坐标是相对建造原点的整数偏移。',
        '红石 blueprint.components 每项：{"alias":"中继器","at":[dx,dy,dz],"facing":"north|south|east|west","delay":2,"powered":false}，alias 只能用中文元件名。',
        '凡是要放方块，needConfirm 必须为 true，并在 reply 里复述要做什么、用多少方块、大致尺寸。不确定材料或尺寸就先用 intent=query 问清楚。',
        '不要生成逐格方块列表，不要生成命令、坐标传送、/give、/setblock 之类文本。回复用中文，语气像一个正在游戏里的玩家，自然、简短、口语化。',
      ].join('\n'),
      // DeepSeek 网页版通道（Electron 隐藏窗口）。默认关闭：需用户自行登录，且该方式可能违反 DeepSeek 用户协议。
      web: {
        enabled: false,
        url: 'https://chat.deepseek.com/',
        partition: 'persist:mcassistant-ds',
        timeoutMs: 90000,
        pollMs: 600,
        stableTicks: 3,
        retries: 2,
        contextLimit: 32000,
        rollover: 0.9,
        limitRe: '长度|Length limit|上下文过长|对话.*上限|已达到.*上限|开启新对话',
        sel: {
          input: 'textarea, [contenteditable="true"], #chat-input, [data-testid="chat-input"]',
          send: 'button[type="submit"], [data-testid="send-button"], .send-button, [aria-label*="发送"]',
          reply: '.ds-markdown, .markdown-body, [data-testid="message-content"], .message-content, [class*="markdown"]',
          newChat: '[data-testid="new-chat"], [aria-label*="新对话"], .new-chat',
          login: '[data-testid="login"], .sign-in, form[action*="login"]',
          stop: '[data-testid="stop"], [aria-label*="停止"], .stop-button',
        },
      },
    },
    memory: {
      enabled: true,
      contextLimit: 32000,
      rollover: 0.9,
      shortTurns: 8,
      summaryMaxChars: 400,
      persist: true,
      summaryPrompt: '请把下面的对话压成一段交接摘要，只输出四段纯文本：【目标】【已确认事实】【待办】【约束】。不要复述对话原文，不要输出 JSON，总长不超过 400 字。保留坐标、材料名、已确认的设计结论和尚未完成的动作。',
    },
    assistant: {
      enabled: true,
      botName: '',                 // 留空 = 跟随当前在线假人
      trigger: 'mention',          // mention | all | prefix | whisper
      prefix: '!',
      allowWhisper: true,
      respondToAll: false,
      replyPrefix: '',
      minDelayMs: 350,
      perCharMs: 45,
      jitterMs: 300,
      maxLineChars: 60,
      maxRepliesPerMin: 8,
      persona: '你是一个在服务器里安静帮忙的玩家，说话简短自然，偶尔会环顾四周、换换手里拿的东西。',
      language: 'zh',
    },
    build: {
      enabled: true,
      maxBlocks: 512,
      maxDistance: 32,
      yMin: -5,
      yMax: 16,
      placeDelayMs: 120,
      requireConfirm: true,
      skipExisting: true,
      minIntervalSec: 20,
      maxPerHour: 6,
    },
    redstone: {
      enabled: true,
      requireConfirm: true,
      validateStates: true,
    },
    guard: {
      maxReplyChars: 400,
      denyPatterns: ['^\\s*[\\/#@]', '^\\s*(op|tp|gamemode|execute|kill|ban|whitelist|give|summon|setblock|fill|deop|stop)\\b'],
      maxBlueprintComponents: 24,
    },
    aiStats: {},
  };
}

// ============================================================
// 红石元件别名（中文 → MC 方块 id + 放置顺序）
// ============================================================
const REDSTONE_ALIAS = {
  '红石粉': { block: 'redstone_wire', order: 0 }, '红石线': { block: 'redstone_wire', order: 0 },
  '红石': { block: 'redstone_wire', order: 0 },
  '中继器': { block: 'repeater', order: 1 }, '红石中继器': { block: 'repeater', order: 1 },
  '比较器': { block: 'comparator', order: 2 }, '红石比较器': { block: 'comparator', order: 2 },
  '拉杆': { block: 'lever', order: 3 }, '控制杆': { block: 'lever', order: 3 },
  '按钮': { block: 'stone_button', order: 3 }, '木按钮': { block: 'oak_button', order: 3 },
  '压力板': { block: 'stone_pressure_plate', order: 3 },
  '红石火把': { block: 'redstone_torch', order: 3 },
  '红石块': { block: 'redstone_block', order: 4 },
  '红石灯': { block: 'redstone_lamp', order: 4 },
  '观察者': { block: 'observer', order: 4 },
  '活塞': { block: 'piston', order: 4 }, '粘性活塞': { block: 'sticky_piston', order: 4 },
  '发射器': { block: 'dispenser', order: 4 }, '投掷器': { block: 'dropper', order: 4 },
  '漏斗': { block: 'hopper', order: 4 }, '音符盒': { block: 'note_block', order: 4 },
  '靶块': { block: 'target', order: 4 }, 'TNT': { block: 'tnt', order: 4 },
};
// 与 server.js:966 一致：yaw 0 = +z 南，forward = (-sin yaw, cos yaw)
// 因此 yaw 0 / π/2 / π / 3π/2 依次对应 南 / 西 / 北 / 东
const FACINGS = ['south', 'west', 'north', 'east'];
function facingFromYaw(yaw) {
  const a = ((Number(yaw) || 0) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2);
  return FACINGS[Math.round(a / (Math.PI / 2)) % 4];
}
function normalizeName(n) { return String(n || '').replace(/^minecraft:/, '').trim().toLowerCase(); }

/** 回复净化：去掉命令样式、限长、去掉换行堆叠 */
function sanitizeReply(text, cfg) {
  const g = (cfg && cfg.guard) || defaultConfig().guard;
  let s = stripColor(String(text || '')).replace(/\r/g, '').replace(/\n{3,}/g, '\n\n');
  let bad = false;
  for (const p of (g.denyPatterns || [])) {
    try { if (new RegExp(p, 'i').test(s)) { bad = true; break; } } catch (e) { }
  }
  if (bad) s = '这个我做不了，换个说法我再想想。';
  const max = Math.max(40, Number(g.maxReplyChars) || 400);
  if (s.length > max) s = s.slice(0, max) + '…';
  return s || '嗯，我在。';
}

/** 组件式 IR → 方块队列（不让 LLM 吐逐格序列） */
function irToQueue(bp, origin, cfg, blockIndex) {
  const out = [];
  const errs = [];
  if (!bp || !Array.isArray(bp.components)) return { queue: out, errors: ['蓝图没有 components'] };
  const g = cfg.guard || defaultConfig().guard;
  const b = cfg.build || defaultConfig().build;
  const comps = bp.components.slice(0, Math.max(1, Number(g.maxBlueprintComponents) || 24));
  for (let ci = 0; ci < comps.length; ci++) {
    const cp = comps[ci] || {};
    if (bp.kind === 'redstone') {
      const a = REDSTONE_ALIAS[String(cp.alias || '').trim()];
      if (!a) { errs.push('第 ' + (ci + 1) + ' 项：未知红石元件「' + cp.alias + '」'); continue; }
      if (cfg.redstone && cfg.redstone.validateStates && blockIndex && !blockIndex[a.block]) {
        errs.push('第 ' + (ci + 1) + ' 项：当前版本没有方块 ' + a.block); continue;
      }
      const at = Array.isArray(cp.at) ? cp.at.map(Number) : [0, 0, 0];
      if (at.length !== 3 || at.some(v => !isFinite(v))) { errs.push('第 ' + (ci + 1) + ' 项：at 坐标不合法'); continue; }
      out.push({
        key: 'r' + ci, order: a.order, dx: Math.round(at[0]), dy: Math.round(at[1]), dz: Math.round(at[2]),
        block: a.block, facing: FACINGS.includes(cp.facing) ? cp.facing : 'north',
        delay: clampNum(cp.delay, 1, 4, 1), powered: !!cp.powered, alias: cp.alias,
      });
      continue;
    }
    // 建筑：from/to 相对坐标，按 y-major 展开
    const from = Array.isArray(cp.from) ? cp.from.map(Number) : [0, 0, 0];
    const to = Array.isArray(cp.to) ? cp.to.map(Number) : from.slice();
    if (from.length !== 3 || to.length !== 3 || [...from, ...to].some(v => !isFinite(v))) { errs.push('第 ' + (ci + 1) + ' 项：坐标不合法'); continue; }
    const block = normalizeName(cp.block || 'stone_bricks');
    if (!block || (blockIndex && !blockIndex[block])) { errs.push('第 ' + (ci + 1) + ' 项：未知方块「' + cp.block + '」'); continue; }
    const type = String(cp.type || 'box');
    const lo = [Math.min(from[0], to[0]), Math.min(from[1], to[1]), Math.min(from[2], to[2])];
    const hi = [Math.max(from[0], to[0]), Math.max(from[1], to[1]), Math.max(from[2], to[2])];
    for (let y = lo[1]; y <= hi[1]; y++) {
      for (let z = lo[2]; z <= hi[2]; z++) {
        for (let x = lo[0]; x <= hi[0]; x++) {
          let keep = true;
          if (type === 'wall') keep = (x === lo[0] || x === hi[0] || z === lo[2] || z === hi[2] || y === hi[1]);
          else if (type === 'frame') keep = (x === lo[0] || x === hi[0]) && (z === lo[2] || z === hi[2]) || (y === lo[1] || y === hi[1]) && (x === lo[0] || x === hi[0] || z === lo[2] || z === hi[2]);
          else if (type === 'platform') keep = (y === lo[1]);
          else if (type === 'pillar') keep = (x === lo[0] && z === lo[2]);
          if (!keep) continue;
          out.push({ key: 'b' + ci + ':' + x + ',' + y + ',' + z, order: 0, dx: x, dy: y, dz: z, block });
          if (out.length > (Number(b.maxBlocks) || 512)) break;
        }
        if (out.length > (Number(b.maxBlocks) || 512)) break;
      }
      if (out.length > (Number(b.maxBlocks) || 512)) break;
    }
  }
  const maxBlocks = Math.max(1, Number(b.maxBlocks) || 512);
  if (out.length > maxBlocks) { errs.push('方块数 ' + out.length + ' 超过上限 ' + maxBlocks + '，已拒绝'); out.length = 0; }
  // 坐标护栏（相对假人）
  const maxDist = Math.max(1, Number(b.maxDistance) || 32);
  const yMin = Number(b.yMin) || -5, yMax = Number(b.yMax) || 16;
  const kept = out.filter(q => {
    const d = Math.sqrt(q.dx * q.dx + q.dy * q.dy + q.dz * q.dz);
    return d <= maxDist && q.dy >= yMin && q.dy <= yMax;
  });
  if (kept.length !== out.length) errs.push('有 ' + (out.length - kept.length) + ' 个方块超出距离/高度护栏，已剔除');
  kept.sort((a, c) => (a.order - c.order) || (a.dy - c.dy) || (a.dz - c.dz) || (a.dx - c.dx));
  return { queue: kept, errors: errs, origin };
}

/** 意图校验：枚举强校验 + 关掉的能力降级为 chat + 放方块一律需确认 */
const INTENTS = ['chat', 'build', 'redstone', 'query', 'stop'];
function coerceIntent(raw, cfg) {
  const o = (raw && typeof raw === 'object') ? raw : {};
  const intent = INTENTS.includes(String(o.intent || '').toLowerCase()) ? String(o.intent).toLowerCase() : 'chat';
  const bp = (o.blueprint && typeof o.blueprint === 'object') ? o.blueprint : null;
  let kind = intent;
  if (bp && bp.kind === 'redstone') kind = 'redstone';
  else if (bp && bp.kind === 'build') kind = 'build';
  const allowed = kind === 'build' ? !!(cfg.build && cfg.build.enabled) : (kind === 'redstone' ? !!(cfg.redstone && cfg.redstone.enabled) : true);
  return {
    intent: allowed ? kind : 'chat',
    reply: sanitizeReply(o.reply || '', cfg),
    blueprint: allowed && bp ? bp : null,
    needConfirm: allowed && (kind === 'build' || kind === 'redstone') ? true : !!o.needConfirm,
    reason: String(o.reason || '').slice(0, 200),
    _blocked: !allowed,
  };
}

// 面板在文件后半段注入（保持单文件）
const PANEL = (function () {
  const html = `
<div id="mcaRoot" class="mca">
<style>
.mca{--bg:#0f1117;--card:#171a23;--line:#2a2f3d;--tx:#e6e9f0;--mu:#8b91a3;--ac:#4f8cff;--ok:#34c77b;--bad:#ff5d5d;--wn:#ffb454;font-size:13px;color:var(--tx);position:relative}
.mca *{box-sizing:border-box}
.mca-bar{display:flex;gap:6px;align-items:center;margin-bottom:10px;flex-wrap:wrap}
.mca-btn{background:var(--card);color:var(--tx);border:1px solid var(--line);border-radius:8px;padding:6px 12px;cursor:pointer;font-size:12px;line-height:1.2}
.mca-btn:hover{border-color:var(--ac)}
.mca-btn.on{background:var(--ac);border-color:var(--ac);color:#fff}
.mca-btn.pri{background:var(--ac);border-color:var(--ac);color:#fff}
.mca-btn.ok{background:var(--ok);border-color:var(--ok);color:#06210f;font-weight:600}
.mca-btn.bad{background:var(--bad);border-color:var(--bad);color:#fff}
.mca-btn.sm{padding:3px 8px;font-size:11px}
.mca-btn:disabled{opacity:.45;cursor:not-allowed}
.mca-sp{flex:1}
.mca-pill{font-size:11px;padding:3px 8px;border-radius:999px;background:var(--card);border:1px solid var(--line);color:var(--mu)}
.mca-pill.on{color:var(--ok);border-color:#2c5f45}
.mca-alert{display:none;background:#3a2416;border:1px solid #7a4a1d;color:var(--wn);border-radius:8px;padding:8px 10px;margin-bottom:10px;font-size:12px;line-height:1.5}
.mca-page{display:none}
.mca-page.show{display:block}
.mca-card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 14px;margin:10px 0}
.mca-card h4{margin:0 0 8px;font-size:13px;font-weight:600;color:var(--ac)}
.mca-row{display:flex;gap:8px;align-items:center;margin:8px 0;flex-wrap:wrap}
.mca-row>label{min-width:110px;color:var(--mu);font-size:12px}
.mca select,.mca input,.mca textarea{background:var(--bg);color:var(--tx);border:1px solid var(--line);border-radius:8px;padding:6px 9px;font-size:12.5px;outline:none}
.mca select:focus,.mca input:focus,.mca textarea:focus{border-color:var(--ac)}
.mca textarea{width:100%;min-height:70px;resize:vertical;line-height:1.5}
.mca input[type=number]{width:110px}
.mca input[type=text]{min-width:180px}
.mca-tip{color:var(--mu);font-size:11.5px;line-height:1.6}
.mca-warn{color:var(--wn);font-size:11.5px;line-height:1.6}
.mca-kv{display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:8px 14px}
.mca-kv .k{font-size:11px;color:var(--mu)}
.mca-kv .v{font-size:14px;font-weight:600;font-variant-numeric:tabular-nums}
.mca-bar-bg{height:6px;background:var(--line);border-radius:4px;overflow:hidden;margin-top:6px}
.mca-bar-bg i{display:block;height:100%;background:var(--ac);border-radius:4px;transition:width .3s}
.mca-bar-bg.hot i{background:var(--wn)}
.mca-list{max-height:300px;overflow:auto;background:var(--bg);border:1px solid var(--line);border-radius:10px;padding:8px}
.mca-list .ln{padding:4px 6px;border-bottom:1px dashed var(--line);font-size:12px;line-height:1.5;white-space:pre-wrap;word-break:break-all}
.mca-list .ln:last-child{border-bottom:none}
.mca-list .ln b{color:var(--ac);font-weight:600}
.mca-list .ln.err b{color:var(--bad)}
.mca-ep{background:var(--bg);border:1px solid var(--line);border-radius:10px;padding:10px;margin:8px 0}
.mca-ep .hd{display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-bottom:8px}
.mca-ep .hd .nm{font-weight:600;min-width:120px}
.mca-ep .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:6px 10px}
.mca-ep .grid label{font-size:11px;color:var(--mu);display:block;margin-bottom:2px}
.mca-ep .grid input,.mca-ep .grid select{width:100%}
.mca-chat{display:flex;gap:8px;margin-top:10px;flex-wrap:wrap}
.mca-chat input{flex:1;min-width:200px}
.mca-pret{white-space:pre-wrap;word-break:break-all;font-size:12px;line-height:1.6;color:var(--mu)}
.mca-hr{height:1px;background:var(--line);margin:12px 0}
</style>

<div class="mca-bar">
  <button class="mca-btn on" data-pg="chat">对话</button>
  <button class="mca-btn" data-pg="cfg">配置</button>
  <button class="mca-btn" data-pg="api">接口</button>
  <button class="mca-btn" data-pg="mem">记忆</button>
  <button class="mca-btn" data-pg="log">日志</button>
  <span class="mca-sp"></span>
  <span class="mca-pill" id="mcaChan">通道 -</span>
  <span class="mca-pill" id="mcaBot">假人 -</span>
</div>
<div class="mca-alert" id="mcaAlert"></div>

<div class="mca-page show" data-pg="chat">
  <div class="mca-card">
    <h4>运行状态</h4>
    <div class="mca-kv">
      <div><div class="k">AI 通道</div><div class="v" id="mcaChan2">-</div></div>
      <div><div class="k">上下文占用</div><div class="v" id="mcaTok">0 / 0</div></div>
      <div><div class="k">对话轮数</div><div class="v" id="mcaTurns">0</div></div>
      <div><div class="k">最近意图</div><div class="v" id="mcaIntent">-</div></div>
    </div>
    <div class="mca-bar-bg" id="mcaBarBg"><i id="mcaBar" style="width:0%"></i></div>
    <div class="mca-tip" id="mcaProg" style="margin-top:8px">空闲</div>
    <div id="mcaPending" style="margin-top:8px"></div>
  </div>
  <div class="mca-card">
    <h4>对话记录</h4>
    <div class="mca-list" id="mcaChatLog"><div class="ln mca-tip">还没有对话</div></div>
    <div class="mca-chat">
      <input type="text" id="mcaSay" placeholder="以玩家身份发一句，例如：@假人 帮我搭个 5x5 平台">
      <button class="mca-btn pri" id="mcaSend">发送</button>
      <button class="mca-btn ok" id="mcaConfirm">确认方案</button>
      <button class="mca-btn bad" id="mcaCancel">取消</button>
    </div>
    <div class="mca-tip" style="margin-top:6px">面板发送会走与游戏内完全相同的意图解析与护栏；默认只响应 @假人名 / 私聊。</div>
  </div>
</div>

<div class="mca-page" data-pg="cfg">
  <div class="mca-card">
    <h4>助理行为</h4>
    <div class="mca-row"><label>启用助理</label><input type="checkbox" id="cfgAstEnabled"></div>
    <div class="mca-row"><label>指定假人</label><select id="cfgAstBot"></select><span class="mca-tip">留空 = 跟随当前在线假人</span></div>
    <div class="mca-row"><label>触发方式</label><select id="cfgAstTrigger"><option value="mention">被 @ 时</option><option value="whisper">仅私聊</option><option value="prefix">前缀命令</option><option value="all">所有聊天</option></select></div>
    <div class="mca-row"><label>前缀</label><input type="text" id="cfgAstPrefix"></div>
    <div class="mca-row"><label>回复前缀</label><input type="text" id="cfgAstReplyPrefix"></div>
    <div class="mca-row"><label>人设</label><input type="text" id="cfgAstPersona" style="min-width:340px"></div>
    <div class="mca-row"><label>打字延迟(ms)</label><input type="number" id="cfgAstDelay"><label>每字(ms)</label><input type="number" id="cfgAstPerChar"><label>抖动(ms)</label><input type="number" id="cfgAstJitter"></div>
    <div class="mca-row"><label>每分钟最多回复</label><input type="number" id="cfgAstRate"></div>
  </div>
  <div class="mca-card">
    <h4>建造 / 红石护栏</h4>
    <div class="mca-row"><label>启用建造</label><input type="checkbox" id="cfgBuildEnabled"><label>启用红石</label><input type="checkbox" id="cfgRedEnabled"></div>
    <div class="mca-row"><label>最大方块数</label><input type="number" id="cfgBuildMax"><label>最远距离</label><input type="number" id="cfgBuildDist"></div>
    <div class="mca-row"><label>放置间隔(ms)</label><input type="number" id="cfgBuildDelay"><label>建造前需确认</label><input type="checkbox" id="cfgBuildConfirm"></div>
    <div class="mca-row"><label>红石需确认</label><input type="checkbox" id="cfgRedConfirm"><label>校验元件</label><input type="checkbox" id="cfgRedValidate"></div>
    <div class="mca-tip">LLM 只输出组件式蓝图（墙 / 平台 / 柱子 / 框架 / 红石元件），插件展开成方块队列并逐项校验，不执行任何服务器命令。</div>
  </div>
  <div class="mca-card">
    <h4>上下文记忆 / 滚动摘要</h4>
    <div class="mca-row"><label>启用记忆</label><input type="checkbox" id="cfgMemEnabled"><label>token 上限</label><input type="number" id="cfgMemLimit"></div>
    <div class="mca-row"><label>触发阈值</label><input type="number" id="cfgMemRollover" step="0.05" min="0.3" max="0.99"><label>短期轮数</label><input type="number" id="cfgMemTurns"></div>
    <div class="mca-row"><label>持久化到磁盘</label><input type="checkbox" id="cfgMemPersist"></div>
    <div class="mca-tip">达到阈值时让模型自产【目标】【已确认事实】【待办】【约束】交接摘要，开新对话并把摘要作为首条注入；API 与网页通道共用同一份记忆。</div>
  </div>
  <div class="mca-card">
    <h4>系统提示词</h4>
    <textarea id="cfgSysPrompt" style="min-height:170px"></textarea>
  </div>
  <button class="mca-btn pri" id="cfgSave">保存配置</button>
  <button class="mca-btn" id="cfgDiag">运行诊断</button>
  <div class="mca-list" id="cfgDiagOut" style="display:none;margin-top:10px"></div>
</div>

<div class="mca-page" data-pg="api">
  <div class="mca-card">
    <h4>API 接口优先级列表</h4>
    <div class="mca-tip">按顺序调用；拒绝访问 / Key 无效直接换下一个，限流 / 5xx / 超时才重试。网页通道失败时自动降级到这里。</div>
    <div id="mcaEpList"></div>
    <div style="margin-top:8px">
      <button class="mca-btn pri" id="mcaAddEp">+ 添加接口</button>
      <button class="mca-btn" id="mcaSaveEp">保存接口</button>
      <button class="mca-btn" id="mcaTestAll">测试全部</button>
      <button class="mca-btn" id="mcaClearCd">清空冷却</button>
    </div>
  </div>
  <div class="mca-card">
    <h4>DeepSeek 网页版（可选，默认关闭）</h4>
    <div class="mca-alert" style="display:block">该方式通过 Electron 隐藏窗口操作 chat.deepseek.com 网页版，需要你先手动登录，且 EAgent 项目 README 明确说明此做法可能违反 DeepSeek 用户协议、存在账号限制风险。仅建议个人低频使用；页面改版后需调整选择器；失败会自动降级到上面的 API 接口。</div>
    <div class="mca-row"><label>启用网页通道</label><input type="checkbox" id="cfgWebEnabled"><span class="mca-pill" id="mcaWebState">未启用</span></div>
    <div class="mca-row"><label>网页地址</label><input type="text" id="cfgWebUrl" style="min-width:320px"></div>
    <div class="mca-row"><label>网页 token 上限</label><input type="number" id="cfgWebLimit"><label>回复超时(ms)</label><input type="number" id="cfgWebTimeout"></div>
    <div class="mca-row"><label>输入框选择器</label><input type="text" id="cfgSelInput" style="min-width:340px"></div>
    <div class="mca-row"><label>回复选择器</label><input type="text" id="cfgSelReply" style="min-width:340px"></div>
    <div class="mca-row"><label>新对话选择器</label><input type="text" id="cfgSelNew" style="min-width:340px"></div>
    <div style="margin-top:8px">
      <button class="mca-btn" id="mcaWebOpen">打开登录窗口</button>
      <button class="mca-btn" id="mcaWebCheck">检测登录</button>
      <button class="mca-btn" id="mcaWebClose">关闭网页窗口</button>
      <button class="mca-btn pri" id="mcaWebSave">保存网页配置</button>
    </div>
    <div class="mca-tip" id="mcaWebNote" style="margin-top:8px"></div>
  </div>
  <div class="mca-card"><h4>调用轨迹</h4><div class="mca-list" id="mcaTrace"><div class="ln mca-tip">暂无</div></div></div>
</div>

<div class="mca-page" data-pg="mem">
  <div class="mca-card">
    <h4>当前会话记忆</h4>
    <div class="mca-kv">
      <div><div class="k">假人</div><div class="v" id="mcaMemBot">-</div></div>
      <div><div class="k">token</div><div class="v" id="mcaMemTok">0</div></div>
      <div><div class="k">占用</div><div class="v" id="mcaMemRatio">0%</div></div>
      <div><div class="k">长期事实</div><div class="v" id="mcaMemFacts">0</div></div>
    </div>
    <div class="mca-hr"></div>
    <h4>交接摘要</h4>
    <div class="mca-pret" id="mcaMemSummary">（空）</div>
    <div class="mca-hr"></div>
    <h4>长期事实</h4>
    <div class="mca-pret" id="mcaMemFactList">（空）</div>
    <div class="mca-chat">
      <input type="text" id="mcaFactKey" placeholder="键，例如：常用材料"><input type="text" id="mcaFactVal" placeholder="值，例如：石砖">
      <button class="mca-btn" id="mcaFactSet">记住</button>
      <button class="mca-btn bad" id="mcaMemClear">清空记忆</button>
    </div>
  </div>
</div>

<div class="mca-page" data-pg="log">
  <div class="mca-card"><h4>操作日志</h4><div class="mca-list" id="mcaLogs"><div class="ln mca-tip">暂无</div></div>
  <div style="margin-top:8px"><button class="mca-btn" id="mcaLogRefresh">刷新</button> <button class="mca-btn" id="mcaLogClear">清空</button></div></div>
</div>
</div>`;

  const js = `
(function(){
  var P = window.PluginPanel;
  if(!P) return;
  var $ = function(id){ return document.getElementById(id); };
  var esc = function(s){ return String(s==null?'':s).replace(/[&<>"']/g,function(ch){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]; }); };
  var err = function(e){ var a=$('mcaAlert'); if(!a) return; a.style.display='block'; a.textContent = String((e&&e.message)||e||'操作失败'); setTimeout(function(){ a.style.display='none'; },6000); };
  var ok = function(t){ var a=$('mcaAlert'); if(!a) return; a.style.display='block'; a.style.color='#34c77b'; a.textContent=t; setTimeout(function(){ a.style.display='none'; a.style.color=''; },4000); };
  var cfg = null, presets = [], epRows = [], bots = [];
  var NL = String.fromCharCode(10);

  /* ---------- 子页切换 ---------- */
  var bar = document.querySelectorAll('#mcaRoot .mca-bar .mca-btn[data-pg]');
  for(var i=0;i<bar.length;i++){
    bar[i].onclick = function(){
      var pg = this.getAttribute('data-pg');
      var bs = document.querySelectorAll('#mcaRoot .mca-bar .mca-btn[data-pg]');
      for(var j=0;j<bs.length;j++) bs[j].classList.toggle('on', bs[j]===this);
      var ps = document.querySelectorAll('#mcaRoot .mca-page');
      for(var j=0;j<ps.length;j++) ps[j].classList.toggle('show', ps[j].getAttribute('data-pg')===pg);
      if(pg==='log') loadLogs();
      if(pg==='mem') loadMem();
      if(pg==='api') loadWeb();
    };
  }

  /* ---------- 状态 ---------- */
  function renderState(s){
    if(!s) return;
    $('mcaChan').textContent = '通道 '+(s.channel||'-');
    $('mcaChan').className = 'mca-pill'+(s.webEnabled&&s.webOk?' on':'');
    $('mcaBot').textContent = '假人 '+(s.botName||'离线');
    $('mcaBot').className = 'mca-pill'+(s.online?' on':'');
    $('mcaChan2').textContent = s.channel==='web'?'DeepSeek 网页版':'API 接口列表';
    $('mcaTok').textContent = (s.memTokens||0)+' / '+(s.contextLimit||0);
    $('mcaTurns').textContent = s.turns||0;
    $('mcaIntent').textContent = s.lastIntent||'-';
    var lim = Math.max(1,s.contextLimit||32000);
    var r = Math.min(1,(s.memTokens||0)/lim);
    $('mcaBar').style.width = Math.round(r*100)+'%';
    $('mcaBarBg').className = 'mca-bar-bg'+(r>=((s.rollover||0.9))?' hot':'');
    $('mcaProg').textContent = s.busy ? (s.progress&&s.progress.note ? s.progress.note : '处理中…') : '空闲';
    var pd = $('mcaPending');
    if(s.pending){
      pd.innerHTML = '<div class="mca-warn">待确认：'+esc(s.pending.reply||'')+'（'+s.pending.count+' 个方块）。回复「确认」执行，「取消」放弃。</div>';
    } else pd.innerHTML='';
    var tr=$('mcaTrace');
    if(tr && s.trace && s.trace.length){
      tr.innerHTML = s.trace.map(function(t){
        return '<div class="ln'+(t.ok?'':' err')+'"><b>'+(t.ok?'[OK]':'[×]')+'</b> '+esc(t.name||t.channel||'')+' '+esc(t.order?('第'+t.order+'个'):'')+' '+esc(t.attempt?('第'+t.attempt+'次'):'')+' '+esc(t.ms?(t.ms+'ms'):'')+' '+esc(t.fails?('失败'+t.fails.length+'次'):'')+'</div>';
      }).join('');
    }
  }
  P.on('state', renderState);
  P.on('progress', function(p){ if(p) $('mcaProg').textContent = p.note||'处理中…'; });
  P.on('log', function(e){ appendChatLog(e); });
  P.on('web-need-login', function(){ ok('网页版需要登录：请在「接口 → 打开登录窗口」里登录后点「检测登录」'); });

  function appendChatLog(e){
    var box=$('mcaChatLog'); if(!box) return;
    if(box.querySelector('.mca-tip')) box.innerHTML='';
    var d=document.createElement('div'); d.className='ln'+(e.kind==='reply'?'':'');
    var who = e.kind==='chat'?'玩家':(e.kind==='reply'?'助手':(e.kind==='plan'?'方案':(e.kind==='build'?'建造':'系统')));
    d.innerHTML='<b>'+esc(who)+'</b> '+esc(e.text||'');
    box.appendChild(d); box.scrollTop=box.scrollHeight;
    while(box.children.length>120) box.removeChild(box.firstChild);
  }
  function refresh(){ P.call('status',{}).then(renderState).catch(function(){}); }

  /* ---------- 配置 ---------- */
  function fillCfg(){
    if(!cfg) return;
    var a=cfg.assistant||{}, b=cfg.build||{}, r=cfg.redstone||{}, m=cfg.memory||{};
    $('cfgAstEnabled').checked=!!a.enabled;
    $('cfgAstTrigger').value=a.trigger||'mention';
    $('cfgAstPrefix').value=a.prefix||'!';
    $('cfgAstReplyPrefix').value=a.replyPrefix||'';
    $('cfgAstPersona').value=a.persona||'';
    $('cfgAstDelay').value=a.minDelayMs||350;
    $('cfgAstPerChar').value=a.perCharMs||45;
    $('cfgAstJitter').value=a.jitterMs||300;
    $('cfgAstRate').value=a.maxRepliesPerMin||8;
    $('cfgBuildEnabled').checked=!!b.enabled;
    $('cfgRedEnabled').checked=!!r.enabled;
    $('cfgBuildMax').value=b.maxBlocks||512;
    $('cfgBuildDist').value=b.maxDistance||32;
    $('cfgBuildDelay').value=b.placeDelayMs||120;
    $('cfgBuildConfirm').checked=!!b.requireConfirm;
    $('cfgRedConfirm').checked=!!r.requireConfirm;
    $('cfgRedValidate').checked=!!r.validateStates;
    $('cfgMemEnabled').checked=!!m.enabled;
    $('cfgMemLimit').value=m.contextLimit||32000;
    $('cfgMemRollover').value=m.rollover||0.9;
    $('cfgMemTurns').value=m.shortTurns||8;
    $('cfgMemPersist').checked=!!m.persist;
    $('cfgSysPrompt').value=(cfg.ai&&cfg.ai.systemPrompt)||'';
    var sel=$('cfgAstBot');
    var opts='<option value="">（跟随当前在线假人）</option>';
    for(var i=0;i<bots.length;i++) opts+='<option value="'+esc(bots[i].name)+'">'+esc(bots[i].name)+'</option>';
    sel.innerHTML=opts; sel.value=a.botName||'';
  }
  function collectCfg(){
    return {
      assistant:{
        enabled:$('cfgAstEnabled').checked, botName:$('cfgAstBot').value, trigger:$('cfgAstTrigger').value,
        prefix:$('cfgAstPrefix').value, replyPrefix:$('cfgAstReplyPrefix').value, persona:$('cfgAstPersona').value,
        minDelayMs:Number($('cfgAstDelay').value)||350, perCharMs:Number($('cfgAstPerChar').value)||0,
        jitterMs:Number($('cfgAstJitter').value)||0, maxRepliesPerMin:Number($('cfgAstRate').value)||8
      },
      build:{
        enabled:$('cfgBuildEnabled').checked, maxBlocks:Number($('cfgBuildMax').value)||512,
        maxDistance:Number($('cfgBuildDist').value)||32, placeDelayMs:Number($('cfgBuildDelay').value)||120,
        requireConfirm:$('cfgBuildConfirm').checked
      },
      redstone:{ enabled:$('cfgRedEnabled').checked, requireConfirm:$('cfgRedConfirm').checked, validateStates:$('cfgRedValidate').checked },
      memory:{
        enabled:$('cfgMemEnabled').checked, contextLimit:Number($('cfgMemLimit').value)||32000,
        rollover:Number($('cfgMemRollover').value)||0.9, shortTurns:Number($('cfgMemTurns').value)||8,
        persist:$('cfgMemPersist').checked
      },
      ai:{ systemPrompt:$('cfgSysPrompt').value }
    };
  }
  $('cfgSave').onclick=function(){ P.call('setConfig',{patch:collectCfg()}).then(function(r){ cfg=r.config; fillCfg(); ok('配置已保存'); }).catch(err); };
  $('cfgDiag').onclick=function(){
    var box=$('cfgDiagOut'); box.style.display='block'; box.innerHTML='<div class="ln mca-tip">诊断中…</div>';
    P.call('diagnose',{}).then(function(r){
      box.innerHTML=(r.steps||[]).map(function(s){ return '<div class="ln"><b>'+(s.ok?'[OK]':'[×]')+'</b> '+esc(s.name)+' — '+esc(s.info)+'</div>'; }).join('');
    }).catch(err);
  };

  /* ---------- API 接口列表（data-key 防重排竞态） ---------- */
  function newId(){ return 'ep'+Date.now().toString(36)+Math.random().toString(36).slice(2,6); }
  function providerOptions(sel){
    var s='';
    for(var i=0;i<presets.length;i++){ var p=presets[i]; s+='<option value="'+esc(p.id)+'"'+(p.id===sel?' selected':'')+'>'+esc(p.name)+'</option>'; }
    return s;
  }
  function modelOptions(ep){
    var cur=ep.model||''; var p=null;
    for(var i=0;i<presets.length;i++) if(presets[i].id===ep.provider) p=presets[i];
    var list=(p&&p.models)||[]; if(cur&&list.indexOf(cur)<0) list=[cur].concat(list);
    var s='';
    for(var i=0;i<list.length;i++) s+='<option value="'+esc(list[i])+'"'+(list[i]===cur?' selected':'')+'>'+esc(list[i])+'</option>';
    return s;
  }
  function findEp(key){ for(var i=0;i<epRows.length;i++) if(epRows[i].id===key) return epRows[i]; return null; }
  function renderEps(){
    var box=$('mcaEpList');
    if(!epRows.length){ box.innerHTML='<div class="mca-tip" style="padding:8px">还没有接口。点「+ 添加接口」，或在下方只填一套单接口配置也能用。</div>'; return; }
    box.innerHTML=epRows.map(function(ep,i){
      return '<div class="mca-ep" data-key="'+esc(ep.id)+'">'+
        '<div class="hd"><span class="nm">'+esc(ep.name||('接口'+(i+1)))+'</span>'+
        '<span class="mca-pill">'+(i+1)+' / '+epRows.length+'</span>'+
        '<label class="mca-tip"><input type="checkbox" class="ep-en"'+(ep.enabled!==false?' checked':'')+'> 启用</label>'+
        '<span class="mca-sp"></span>'+
        '<button class="mca-btn sm ep-up">↑</button><button class="mca-btn sm ep-dn">↓</button>'+
        '<button class="mca-btn sm ep-test">测这条</button><button class="mca-btn sm bad ep-del">删除</button></div>'+
        '<div class="grid">'+
        '<div><label>名称</label><input class="ep-name" type="text" value="'+esc(ep.name||'')+'"></div>'+
        '<div><label>服务商</label><select class="ep-prov">'+providerOptions(ep.provider)+'</select></div>'+
        '<div><label>Base URL</label><input class="ep-base" type="text" value="'+esc(ep.baseURL||'')+'"></div>'+
        '<div><label>API Key</label><input class="ep-key" type="text" value="'+esc(ep.apiKey||'')+'" placeholder="sk-…"></div>'+
        '<div><label>模型</label><input class="ep-model" type="text" value="'+esc(ep.model||'')+'" list="mcaModels'+esc(ep.id)+'"></div>'+
        '</div><div class="mca-tip" style="margin-top:6px">可选模型：'+ (function(){var p=null;for(var k=0;k<presets.length;k++)if(presets[k].id===ep.provider)p=presets[k];return esc((p&&p.models||[]).join(' / '));})() +'</div>'+
        '</div>';
    }).join('');
    var cards=box.querySelectorAll('.mca-ep');
    for(var ci=0;ci<cards.length;ci++){
      (function(card){
        var key=card.getAttribute('data-key');
        var bind=function(sel,ev,field,conv){
          var el=card.querySelector(sel); if(!el) return;
          el.addEventListener(ev,function(){ var ep=findEp(key); if(!ep) return; ep[field]=conv?conv(el):el.value; });
        };
        bind('.ep-name','input','name'); bind('.ep-base','input','baseURL');
        bind('.ep-key','input','apiKey'); bind('.ep-model','input','model');
        var en=card.querySelector('.ep-en'); if(en) en.onchange=function(){ var ep=findEp(key); if(ep) ep.enabled=en.checked; };
        var pv=card.querySelector('.ep-prov'); if(pv) pv.onchange=function(){
          var ep=findEp(key); if(!ep) return; ep.provider=pv.value;
          var p=null; for(var k=0;k<presets.length;k++) if(presets[k].id===pv.value) p=presets[k];
          if(p){ ep.baseURL=p.baseURL; ep.model=p.model; }
          renderEps();
        };
        var up=card.querySelector('.ep-up'); if(up) up.onclick=function(){ move(key,-1); };
        var dn=card.querySelector('.ep-dn'); if(dn) dn.onclick=function(){ move(key,1); };
        var dl=card.querySelector('.ep-del'); if(dl) dl.onclick=function(){ epRows=epRows.filter(function(x){return x.id!==key;}); renderEps(); };
        var ts=card.querySelector('.ep-test'); if(ts) ts.onclick=function(){
          var ep=findEp(key); if(!ep) return; ts.disabled=true; ts.textContent='测试中…';
          P.call('probeEndpoint',{ep:ep}).then(function(r){ ok(r.ok?('「'+ep.name+'」可用：'+esc(String(r.text||'').slice(0,60))):('失败：'+esc(r.error||''))); })
            .catch(err).then(function(){ ts.disabled=false; ts.textContent='测这条'; });
        };
      })(cards[ci]);
    }
  }
  function move(key,d){
    var i=-1; for(var k=0;k<epRows.length;k++) if(epRows[k].id===key) i=k;
    var j=i+d; if(i<0||j<0||j>=epRows.length) return;
    var t=epRows[i]; epRows[i]=epRows[j]; epRows[j]=t; renderEps();
  }
  $('mcaAddEp').onclick=function(){
    epRows.push({id:newId(),name:'新接口',provider:'deepseek',baseURL:'https://api.deepseek.com/v1',apiKey:'',model:'deepseek-chat',enabled:true});
    renderEps();
  };
  $('mcaSaveEp').onclick=function(){
    P.call('setConfig',{patch:{ai:{endpoints:epRows}}}).then(function(r){ cfg=r.config; epRows=(cfg.ai.endpoints||[]).slice(); ok('接口已保存'); }).catch(err);
  };
  $('mcaTestAll').onclick=function(){
    ok('正在逐个测试…');
    P.call('testAIAll',{endpoints:epRows}).then(function(r){
      var lines=(r.results||[]).map(function(x){ return (x.ok?'[OK] ':'[×] ')+esc(x.name||'')+' '+esc(x.ok?String(x.text||'').slice(0,40):(x.error||'')); });
      $('mcaTrace').innerHTML=lines.length?lines.map(function(l){return '<div class="ln">'+l+'</div>';}).join(''):'<div class="ln mca-tip">没有可测的接口</div>';
      ok('测试完成');
    }).catch(err);
  };
  $('mcaClearCd').onclick=function(){ P.call('clearAiStats',{}).then(function(){ ok('冷却与统计已清空'); }).catch(err); };

  /* ---------- 网页通道 ---------- */
  function fillWeb(){
    if(!cfg) return; var w=(cfg.ai&&cfg.ai.web)||{};
    $('cfgWebEnabled').checked=!!w.enabled;
    $('cfgWebUrl').value=w.url||'https://chat.deepseek.com/';
    $('cfgWebLimit').value=w.contextLimit||32000;
    $('cfgWebTimeout').value=w.timeoutMs||90000;
    var s=w.sel||{};
    $('cfgSelInput').value=s.input||''; $('cfgSelReply').value=s.reply||''; $('cfgSelNew').value=s.newChat||'';
  }
  function collectWeb(){
    return { ai:{ web:{
      enabled:$('cfgWebEnabled').checked, url:$('cfgWebUrl').value,
      contextLimit:Number($('cfgWebLimit').value)||32000, timeoutMs:Number($('cfgWebTimeout').value)||90000,
      sel:{ input:$('cfgSelInput').value, reply:$('cfgSelReply').value, newChat:$('cfgSelNew').value }
    }}};
  }
  function loadWeb(){
    P.call('webStatus',{}).then(function(s){
      var badge=$('mcaWebState');
      badge.textContent = !s.available?'无 Electron 环境':(!s.enabled?'未启用':(s.needLogin?'需要登录':(s.ready?'就绪':(s.lastErr||'未就绪'))));
      badge.className='mca-pill'+(s.ready&&s.enabled?' on':'');
      $('mcaWebNote').textContent = s.available?'Electron 环境可用；网页窗口按需创建，关闭插件时自动销毁。':'当前是 npm start（无桌面环境），网页通道不可用，只会走 API 接口。';
    }).catch(function(){});
  }
  $('mcaWebSave').onclick=function(){ P.call('setConfig',{patch:collectWeb()}).then(function(r){ cfg=r.config; fillWeb(); loadWeb(); ok('网页配置已保存'); }).catch(err); };
  $('mcaWebOpen').onclick=function(){ P.call('webOpen',{}).then(function(r){ if(r.ok) ok(r.note||'已打开'); else err(r.error||'打开失败'); }).catch(err); };
  $('mcaWebCheck').onclick=function(){ P.call('webCheck',{}).then(function(r){ if(r.ok){ ok(r.note||'登录态正常'); } else err(r.error||'检测失败'); loadWeb(); }).catch(err); };
  $('mcaWebClose').onclick=function(){ P.call('webClose',{}).then(function(){ ok('网页窗口已关闭'); loadWeb(); }).catch(err); };

  /* ---------- 记忆 / 日志 / 对话 ---------- */
  function loadMem(){
    P.call('memory',{}).then(function(m){
      $('mcaMemBot').textContent=m.bot||'-'; $('mcaMemTok').textContent=m.tokens||0;
      $('mcaMemRatio').textContent=Math.round((m.ratio||0)*100)+'%';
      $('mcaMemFacts').textContent=Object.keys(m.facts||{}).length;
      $('mcaMemSummary').textContent=m.summary||'（空）';
      var ks=Object.keys(m.facts||{});
      $('mcaMemFactList').textContent=ks.length?ks.map(function(k){return k+'：'+m.facts[k];}).join(NL):'（空）';
    }).catch(function(){});
  }
  $('mcaFactSet').onclick=function(){
    var k=$('mcaFactKey').value.trim(), v=$('mcaFactVal').value.trim();
    if(!k){ err('请填键'); return; }
    P.call('setFact',{key:k,value:v}).then(function(){ $('mcaFactKey').value=''; $('mcaFactVal').value=''; ok('已记住'); loadMem(); }).catch(err);
  };
  $('mcaMemClear').onclick=function(){ P.call('clearMemory',{}).then(function(){ ok('记忆已清空'); loadMem(); refresh(); }).catch(err); };
  function loadLogs(){
    P.call('logs',{}).then(function(list){
      var box=$('mcaLogs');
      box.innerHTML=(list&&list.length)?list.map(function(e){
        var t=new Date(e.at||Date.now()).toTimeString().slice(0,8);
        return '<div class="ln"><b>['+esc(e.kind||'')+']</b> <span class="mca-tip">'+esc(t)+'</span> '+esc(e.text||'')+'</div>';
      }).join(''):'<div class="ln mca-tip">暂无</div>';
    }).catch(function(){});
  }
  $('mcaLogRefresh').onclick=loadLogs;
  $('mcaLogClear').onclick=function(){ P.call('clearLogs',{}).then(loadLogs).catch(err); };
  $('mcaSend').onclick=function(){
    var t=$('mcaSay').value.trim(); if(!t) return;
    $('mcaSay').value=''; appendChatLog({kind:'chat',text:t});
    P.call('chat',{text:t}).then(function(r){ if(r&&!r.ok) err(r.error||'发送失败'); }).catch(err);
  };
  $('mcaSay').onkeydown=function(e){ if(e.key==='Enter'){ e.preventDefault(); $('mcaSend').click(); } };
  $('mcaConfirm').onclick=function(){ P.call('confirm',{}).then(function(r){ if(r&&!r.ok) err(r.error||'没有待确认方案'); else ok('已开始执行'); }).catch(err); };
  $('mcaCancel').onclick=function(){ P.call('cancel',{}).then(function(){ ok('已取消'); }).catch(err); };

  /* ---------- 初始化 ---------- */
  P.call('aiPresets',{}).then(function(list){ presets=list||[]; }).catch(function(){});
  P.call('bots',{}).then(function(list){ bots=list||[]; fillCfg(); }).catch(function(){});
  P.call('getConfig',{}).then(function(c){ cfg=c; epRows=(c.ai&&c.ai.endpoints||[]).map(function(x){ return Object.assign({},x,{id:x.id||newId()}); }); fillCfg(); fillWeb(); renderEps(); }).catch(err);
  loadWeb(); refresh();
})();`;

  const i18n = {
    zh: { chat: '对话', cfg: '配置', api: '接口', mem: '记忆', log: '日志', save: '保存配置', confirm: '确认方案', cancel: '取消' },
    en: { chat: 'Chat', cfg: 'Settings', api: 'Endpoints', mem: 'Memory', log: 'Logs', save: 'Save', confirm: 'Confirm', cancel: 'Cancel' },
  };
  return { html, js, i18n };
})();

// ============================================================
// 插件主体
// ============================================================
const PLUGIN = {
  id: ID,
  name: 'AI 伙伴 · 红石/建筑/聊天助理',
  version: VERSION,
  description: '拟人 AI 伙伴：聊天陪聊、组件式蓝图建造、红石电路；DeepSeek 网页版 / 多接口 API 双通道 + 滚动摘要记忆',
  author: 'mfpm',
  apiVersion: 1,
  autoEnable: true,     // 新增内置插件：老用户升级时自动补启用一次（手动停用后重启不再打开）
  panel: true,          // 宿主靠 mod.panel === true 显示「打开面板」按钮
  panelData: PANEL,     // 兼容别名，也便于离线校验面板 JS
  commands: ['@假人 <自然语言指令>'],

  register(c) {
    const fs = require('fs');
    const path = require('path');
    // 顶层原生 require（绕过 ctx.require 白名单）；提前声明，避免 status() 早于它被调用时踩 TDZ
    let ELECTRON = null;
    try { if (process.env.ELECTRON_APP) ELECTRON = require('electron'); } catch (e) { ELECTRON = null; }
    const log = (m, t, bot) => { try { c.log('[' + ID + '] ' + m, t || 'info', bot || null); } catch (e) { } };
    const deepMerge = (t, s) => {
      for (const k in s) {
        if (s[k] && typeof s[k] === 'object' && !Array.isArray(s[k])) { t[k] = t[k] || {}; deepMerge(t[k], s[k]); }
        else t[k] = s[k];
      }
    };
    const getCfg = () => { const cfg = defaultConfig(); deepMerge(cfg, c.settings.get('config', {}) || {}); return cfg; };
    const setCfg = (patch) => { const cfg = getCfg(); deepMerge(cfg, patch || {}); c.settings.set('config', cfg); return cfg; };

    const S = {
      online: false, botName: '', busy: false, channel: 'api',
      webOk: false, webNeedLogin: false, webLastErr: '', webTurns: 0,
      memTokens: 0, memSummary: '', memFacts: 0, turns: 0,
      lastIntent: null, pending: null, progress: null,
      replyTimes: [], buildTimes: [], recent: [], logs: [], trace: [],
    };
    const record = (kind, text) => {
      const e = { at: Date.now(), kind, text: String(text || '').slice(0, 500) };
      S.logs.push(e); while (S.logs.length > 200) S.logs.shift();
      try { c.ui.emit('log', e); } catch (err) { }
      try { c.ui.emit('state', status()); } catch (err) { }
    };
    const emit = () => { try { c.ui.emit('state', status()); } catch (e) { } };
    function status() {
      const cfg = getCfg();
      return {
        version: VERSION, online: S.online, botName: S.botName, busy: S.busy,
        channel: S.channel, webEnabled: !!(cfg.ai.web && cfg.ai.web.enabled),
        webOk: S.webOk, webNeedLogin: S.webNeedLogin, webLastErr: S.webLastErr,
        memTokens: S.memTokens, memSummary: S.memSummary, memFacts: S.memFacts, turns: S.turns,
        contextLimit: Number((cfg.memory || {}).contextLimit) || 32000,
        rollover: Number((cfg.memory || {}).rollover) || 0.9,
        lastIntent: S.lastIntent, pending: S.pending ? { reply: S.pending.reply, count: S.pending.queue.length } : null,
        progress: S.progress, trace: S.trace.slice(0, 20),
        assistantEnabled: !!(cfg.assistant || {}).enabled,
        buildEnabled: !!(cfg.build || {}).enabled,
        redstoneEnabled: !!(cfg.redstone || {}).enabled,
        electron: !!ELECTRON,
      };
    }
    function progress(note, force) {
      S.progress = { note: String(note || ''), at: Date.now() };
      try { c.ui.emit('progress', S.progress); } catch (e) { }
      if (force) emit();
    }

    // ---------------- 依赖（顶层原生 require，绕过 ctx.require 白名单） ----------------
    const tryRequire = (n) => { try { return require(n); } catch (e) { return null; } };
    const mcData = tryRequire('minecraft-data');
    const pathfinder = tryRequire('mineflayer-pathfinder');
    const Vec3 = (tryRequire('vec3') || {}).Vec3 || null;

    // ---------------- AI 客户端（精简自 llstock 7.1.3） ----------------
    const AI_TRACE = S.trace;
    const isLocalBase = (b) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])/i.test(String(b || ''));
    function aiEmpty(msg) { const e = new Error(msg); e.retryable = true; e.code = 'EMPTY'; e.kind = 'retry'; return e; }
    function failKind(status, text, extra) {
      if (extra === 'network' || extra === 'dns') return 'fatal';
      if (extra === 'empty') return 'retry';
      const s = Number(status) || 0;
      const t = String(text || '');
      const blocked = /访问被拒|请求被拒|无权限|未授权|权限不足|禁止访问|余额不足|欠费|已过期|无效|不存在|未开通|未实名|forbidden|unauthori[sz]ed|invalid|denied|not\s*found|insufficient|quota|balance|suspended|disabled|access\s*denied/i.test(t);
      const throttled = /访问量|限流|频率|过多|稍后|限速|繁忙|排队|rate\s*limit|too\s*many|try\s*again|overload|busy|throttl/i.test(t);
      if (s === 429) return (blocked && !throttled) ? 'switch' : 'retry';
      if (s === 401 || s === 403 || s === 400 || s === 404 || s === 422 || s === 402 || s === 451) return 'switch';
      if (s === 408 || s >= 500) return 'retry';
      if (s === 0) return blocked ? 'switch' : 'retry';
      return blocked ? 'switch' : 'retry';
    }
    function aiHttpError(status, text) {
      const body = String(text || '');
      const e = new Error('HTTP ' + status + '：' + body.slice(0, 160));
      e.status = status; e.kind = failKind(status, body); e.retryable = e.kind === 'retry';
      return e;
    }
    function normEndpoint(x, tag) {
      const src = x || {};
      const prov = AI_PROVIDERS.find(p => p.id === String(src.provider || '')) || null;
      const base = String(src.baseURL || (prov && prov.baseURL) || '').replace(/\/+$/, '');
      const model = String(src.model || (prov && prov.model) || '').trim();
      return {
        source: tag, name: String(src.name || (prov && prov.name) || base || '接口').trim(),
        provider: (prov && prov.id) || String(src.provider || 'custom'),
        type: (prov && prov.type) || src.type || 'openai',
        baseURL: base, model, apiKey: String(src.apiKey || '').trim(),
        allowEmptyKey: isLocalBase(base) || (prov && prov.id === 'ollama'),
      };
    }
    function aiCooldown() {
      const cfg = getCfg();
      const m = cfg.aiStats || {};
      const win = Math.max(0, Math.min(240, Number(cfg.ai.cooldownMin) || 0)) * 60000;
      const set = new Set();
      if (!win) return set;
      const now = Date.now();
      for (const k of Object.keys(m)) {
        const st = m[k] || {};
        const eff = st.kind === 'exhausted' ? Math.min(win, 3 * 60000) : win;
        if (st.failAt && (!st.okAt || st.failAt > st.okAt) && (now - st.failAt) < eff && st.kind && st.kind !== 'retry') set.add(k);
      }
      return set;
    }
    function aiStat(key, ok, kind) {
      try {
        const stored = getCfg();
        const m = stored.aiStats || {};
        const st = m[key] || {};
        if (ok) { st.okAt = Date.now(); st.kind = ''; } else { st.failAt = Date.now(); st.kind = kind || ''; }
        st.name = String(key).split('|')[0];
        m[key] = st;
        const keys = Object.keys(m);
        if (keys.length > 30) keys.slice(0, keys.length - 30).forEach(k => delete m[k]);
        stored.aiStats = m;
        c.settings.set('config', stored);
      } catch (e) { }
    }
    function aiCandidates(listOverride) {
      const ai = getCfg().ai || {};
      const hasOverride = Array.isArray(listOverride);
      const list = hasOverride ? listOverride : (Array.isArray(ai.endpoints) ? ai.endpoints : []);
      const out = [], skipped = [];
      const deficient = (ep) => !ep.baseURL ? '缺 Base URL' : (!ep.model ? '缺模型名' : (!ep.apiKey && !ep.allowEmptyKey ? '缺 API Key' : ''));
      if (hasOverride || list.length) {
        list.forEach((x, i) => {
          if (!x || x.enabled === false) return;
          const ep = normEndpoint(x, 'list');
          ep.order = i + 1;
          const miss = deficient(ep);
          if (miss) { skipped.push('第 ' + (i + 1) + ' 个「' + ep.name + '」' + miss); return; }
          out.push(ep);
        });
      } else {
        const ep = normEndpoint({ provider: ai.provider, baseURL: ai.baseURL, model: ai.model, apiKey: ai.apiKey, name: '' }, 'single');
        ep.order = 1;
        const miss = deficient(ep);
        if (miss) throw new Error(miss.indexOf('API Key') >= 0 ? '没配 API Key（配置 → 接口）' : miss);
        out.push(ep);
      }
      if (!out.length) throw new Error('没有可用的 AI 接口：' + (skipped.length ? skipped.join('；') : '请在「接口」页至少启用一个接口'));
      out.forEach((ep, k) => { ep.configured = k + 1; ep.key = ep.name + '|' + ep.model; });
      const cd = aiCooldown();
      if (cd.size) {
        const hot = out.filter(ep => !cd.has(ep.key));
        const cold = out.filter(ep => cd.has(ep.key));
        out.length = 0; hot.forEach(ep => out.push(ep)); cold.forEach(ep => out.push(ep));
      }
      out.skipped = skipped;
      return out;
    }
    function retryCfg() {
      const r = (getCfg().ai || {}).retry || {};
      const n = parseInt(r.delayMs, 10);
      return {
        attempts: Math.max(1, Math.min(5, parseInt(r.attempts, 10) || 3)),
        delayMs: Math.max(0, Math.min(5000, isFinite(n) ? n : 700)),
      };
    }
    /** 兜底：个别老版本 Electron 主进程没有全局 fetch */
    function rawRequest(url, o, timeoutMs, hop) {
      return new Promise((resolve, reject) => {
        let u = null;
        try { u = new URL(url); } catch (e) { return reject(new Error('URL 不合法')); }
        const lib = u.protocol === 'https:' ? require('https') : require('http');
        const req = lib.request(u, { method: o.method || 'GET', headers: o.headers || {} }, (res) => {
          const chunks = [];
          res.on('data', x => chunks.push(x));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            const code = res.statusCode || 0;
            if (code >= 300 && code < 400 && res.headers.location && (hop || 0) < 3) {
              try { return resolve(rawRequest(new URL(res.headers.location, u).toString(), o, timeoutMs, (hop || 0) + 1)); } catch (e) { }
            }
            if (code >= 400) return reject(new Error('HTTP ' + code + '：' + text.slice(0, 120)));
            resolve(text);
          });
        });
        req.on('error', reject);
        req.setTimeout(timeoutMs, () => { try { req.destroy(new Error('请求超时（' + timeoutMs + 'ms）')); } catch (e) { } });
        if (o.body) req.write(o.body);
        req.end();
      });
    }
    async function callOneAI(ep, system, user, opt) {
      const ai = getCfg().ai || {};
      const temperature = clampNum(ai.temperature, 0, 2, 0.6);
      const top_p = clampNum(ai.topP, 0.01, 1, 0.9);
      const max_tokens = Math.max(256, Math.floor(Number(ai.maxTokens) || 1200));
      const timeoutMs = (opt && opt.timeoutMs) ? Math.max(1000, Math.floor(Number(opt.timeoutMs)) || 5000)
        : Math.max(5000, Number(ai.timeoutMs) || 45000);
      const headers = { 'Content-Type': 'application/json' };
      let url, body;
      if (ep.type === 'anthropic') {
        url = ep.baseURL + '/messages';
        headers['x-api-key'] = ep.apiKey;
        headers['anthropic-version'] = '2023-06-01';
        body = { model: ep.model, max_tokens, temperature, top_p, system, messages: [{ role: 'user', content: user }] };
      } else {
        url = ep.baseURL + '/chat/completions';
        if (ep.apiKey) headers['Authorization'] = 'Bearer ' + ep.apiKey;
        body = { model: ep.model, temperature, top_p, max_tokens, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] };
      }
      const payload = JSON.stringify(body);
      let data = null;
      if (typeof fetch !== 'function') {
        let text = '';
        try { text = await rawRequest(url, { method: 'POST', headers, body: payload }, timeoutMs, 0); }
        catch (e) {
          if (e && e.kind === undefined) {
            const msg = (e && e.message) || String(e);
            const m = msg.match(/HTTP (\d{3})：([\s\S]*)$/);
            if (m) { const he = aiHttpError(Number(m[1]), m[2]); Object.assign(e, { kind: he.kind, retryable: he.retryable, status: he.status }); }
            else { const dns = /ENOTFOUND|EAI_AGAIN|getaddrinfo/.test(msg); e.kind = dns ? 'fatal' : 'retry'; e.retryable = e.kind !== 'fatal'; }
          }
          throw e;
        }
        try { data = JSON.parse(text); } catch (e) { throw aiEmpty('返回不是 JSON：' + String(text).slice(0, 120)); }
      } else {
        const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch (e) { } }, timeoutMs) : null;
        try {
          const res = await fetch(url, { method: 'POST', headers, body: payload, signal: ctrl ? ctrl.signal : undefined });
          const text = await res.text().catch(() => '');
          if (!res.ok) {
            const err = aiHttpError(res.status, text);
            const ra = res.headers && res.headers.get ? res.headers.get('retry-after') : '';
            const sec = Number(ra);
            if (isFinite(sec) && sec > 0) err.retryAfterMs = Math.min(15000, sec * 1000);
            throw err;
          }
          try { data = JSON.parse(text); } catch (e) { throw aiEmpty('返回不是 JSON：' + text.slice(0, 120)); }
        } catch (e) {
          if (e && e.name === 'AbortError') { const te = aiEmpty('超时（>' + timeoutMs + 'ms）'); te.kind = 'retry'; throw te; }
          if (e && e.kind === undefined) {
            const msg = (e && e.message) || String(e);
            const dns = /ENOTFOUND|EAI_AGAIN|getaddrinfo/.test(msg);
            e.kind = dns ? 'fatal' : 'retry'; e.retryable = e.kind !== 'fatal';
          }
          throw e;
        } finally { if (timer) clearTimeout(timer); }
      }
      let txt = ep.type === 'anthropic' ? (((data.content || [])[0] || {}).text || '') : (((data.choices || [])[0] || {}).message || {}).content || '';
      if (!String(txt).trim()) {
        const em = data && data.error && (data.error.message || data.error.type || data.error.code);
        const ee = aiEmpty(em ? ('接口返回错误：' + String(em).slice(0, 120)) : '空回复');
        ee.kind = 'retry'; throw ee;
      }
      return String(txt);
    }
    async function callAI(system, user, opt) {
      const rc = retryCfg();
      const t0 = Date.now();
      const fails = [];
      const deadline = Date.now() + Math.max(5000, Number((getCfg().ai || {}).overallTimeoutMs) || 120000);
      let cands = aiCandidates(opt && opt.endpoints);
      for (let i = 0; i < cands.length; i++) {
        const ep = cands[i];
        const pos = (cands.length > 1 ? (' ' + ep.configured + '/' + cands.length) : '');
        for (let a = 1; a <= rc.attempts; a++) {
          if (Date.now() >= deadline) { const e = new Error('AI 调用超时：超过设定的总时间上限'); e.fails = fails; e.timeout = true; throw e; }
          progress('「' + ep.name + '」' + pos + ' 第 ' + a + '/' + rc.attempts + ' 次…', true);
          try {
            const text = await callOneAI(ep, system, user, { timeoutMs: Math.max(1500, Math.min(Number((getCfg().ai || {}).timeoutMs) || 45000, deadline - Date.now())) });
            aiStat(ep.key, true);
            AI_TRACE.unshift({ at: Date.now(), ok: true, name: ep.name, model: ep.model, order: ep.configured, attempt: a, ms: Date.now() - t0, channel: 'api' });
            while (AI_TRACE.length > 20) AI_TRACE.pop();
            log('API' + '「' + ep.name + '」调用成功（第 ' + a + ' 次，' + (Date.now() - t0) + 'ms）');
            progress('「' + ep.name + '」已返回', true);
            return text;
          } catch (e) {
            const msg = (e && e.message) || String(e);
            const kind = (e && e.kind) || (e && e.retryable === false ? 'switch' : 'retry');
            fails.push({ name: ep.name, order: ep.configured, attempt: a, status: (e && e.status) || 0, msg, kind });
            const giveUp = kind !== 'retry' || a >= rc.attempts || (Date.now() + Math.min(rc.delayMs * Math.pow(2, a - 1), 5000) >= deadline);
            if (giveUp) aiStat(ep.key, false, kind === 'retry' ? 'exhausted' : kind);
            log('API「' + ep.name + '」第 ' + a + ' 次失败：' + msg.slice(0, 120));
            progress('「' + ep.name + '」第 ' + a + ' 次失败' + (giveUp ? ' → 换接口' : ' → 重试'), true);
            if (kind === 'fatal') { const ne = new Error('AI 调用中断：' + msg); ne.fails = fails; throw ne; }
            if (giveUp) break;
            let w = Math.min(rc.delayMs * Math.pow(2, a - 1), 5000);
            if (e && e.retryAfterMs) w = Math.min(Math.max(w, e.retryAfterMs), 15000);
            if (w > 0) await wait(w);
          }
        }
      }
      AI_TRACE.unshift({ at: Date.now(), ok: false, ms: Date.now() - t0, fails: fails.slice(0, 6), channel: 'api' });
      while (AI_TRACE.length > 20) AI_TRACE.pop();
      const e = new Error('AI 全部接口失败（' + cands.length + ' 个接口，共 ' + fails.length + ' 次尝试）：' + fails.slice(0, 3).map(f => f.name + ' ' + f.msg.slice(0, 60)).join('；'));
      e.fails = fails; throw e;
    }

    // ---------------- DeepSeek 网页版 provider（Electron 隐藏窗口） ----------------
    const WEB = { win: null, ready: false, busy: false, needLogin: false, lastErr: '', observerInstalled: false, systemInjected: false };
    function webStatus() {
      return { available: !!ELECTRON, enabled: !!(getCfg().ai.web || {}).enabled, ready: WEB.ready, busy: WEB.busy, needLogin: WEB.needLogin, lastErr: WEB.lastErr, url: (getCfg().ai.web || {}).url || '' };
    }
    function webDown(reason, needLogin) {
      WEB.ready = false;
      WEB.lastErr = String(reason || '网页通道不可用');
      S.webLastErr = WEB.lastErr;
      if (needLogin) { WEB.needLogin = true; S.webNeedLogin = true; try { c.ui.emit('web-need-login', { reason: WEB.lastErr }); } catch (e) { } }
      S.webOk = false;
      emit();
      const e = new Error(WEB.lastErr); e.kind = 'web-down'; e.webNeedLogin = !!needLogin; return e;
    }
    function jsPick(selExpr) {
      return '(' + JSON.stringify(String(selExpr || '')) + ').split(",").map(function(s){return s.trim();}).filter(Boolean).map(function(s){try{return document.querySelector(s);}catch(e){return null;}}).filter(Boolean)[0] || null';
    }
    async function webEnsure() {
      const w = (getCfg().ai.web || {});
      if (!ELECTRON) throw webDown('当前不是 Electron 桌面版，网页通道不可用（请用安装包启动；或改用 API 接口）');
      if (!w.enabled) throw webDown('网页通道未启用');
      if (WEB.win && !WEB.win.isDestroyed() && WEB.ready) return WEB.win;
      if (!WEB.win || WEB.win.isDestroyed()) {
        const BW = ELECTRON.BrowserWindow;
        if (!BW) throw webDown('无法获取 Electron BrowserWindow');
        WEB.win = new BW({
          show: false, width: 1280, height: 900,
          webPreferences: { partition: String(w.partition || 'persist:mcassistant-ds'), contextIsolation: true, nodeIntegration: false, sandbox: true },
        });
        WEB.win.on('closed', () => { WEB.win = null; WEB.ready = false; WEB.observerInstalled = false; });
      }
      const wc = WEB.win.webContents;
      const url = String(w.url || 'https://chat.deepseek.com/');
      const timeoutMs = Math.max(10000, Number(w.timeoutMs) || 90000);
      try {
        // 同一 origin 内（例如已跳进某个会话）不重载，保留网页自身的对话历史
        let sameOrigin = false;
        try { sameOrigin = new URL(wc.getURL()).origin === new URL(url).origin; } catch (e) { }
        if (!sameOrigin) {
          await Promise.race([
            wc.loadURL(url),
            new Promise((_, rej) => setTimeout(() => rej(new Error('页面加载超时')), timeoutMs)),
          ]);
        }
      } catch (e) { throw webDown('页面加载失败：' + e.message); }
      // 登录态检查
      const cur = wc.getURL();
      if (/\/sign_in|\/login|auth/i.test(cur)) throw webDown('DeepSeek 网页未登录，请在「接口 → 网页版」点「打开登录窗口」登录后重试', true);
      try {
        const state = await wc.executeJavaScript('(function(){var l=' + jsPick(w.sel.login) + ';var i=' + jsPick(w.sel.input) + ';return JSON.stringify({login:!!l,input:!!i,title:document.title||""});})()');
        const st = JSON.parse(state || '{}');
        if (!st.input && st.login) throw webDown('DeepSeek 网页未登录（只看到登录表单）', true);
        if (!st.input) throw webDown('找不到聊天输入框，页面结构可能已改版，请在配置里调整选择器');
      } catch (e) { if (e.kind === 'web-down') throw e; throw webDown('页面探测失败：' + e.message); }
      WEB.ready = true; WEB.needLogin = false; WEB.lastErr = '';
      S.webNeedLogin = false; S.webOk = true; S.webLastErr = '';
      emit();
      return WEB.win;
    }
    /** 在页面注入提问 + 观察回复；Node 侧轮询窗口变量 */
    async function webAskOnce(text, w) {
      const wc = WEB.win.webContents;
      const sel = w.sel || {};
      const script = `(function(){
        var M = window.__MCA__ = window.__MCA__ || {};
        M.reply = ''; M.done = false; M.ticks = 0; M.limit = false;
        var input = ${jsPick(sel.input)};
        if (!input) { M.done = true; M.reply = '__NO_INPUT__'; return 'no-input'; }
        var send = ${jsPick(sel.send)};
        var isCe = input.getAttribute && input.getAttribute('contenteditable') === 'true';
        var setter = null;
        try { setter = Object.getOwnPropertyDescriptor(input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value').set; } catch(e) {}
        if (isCe) { input.focus(); input.textContent = ${JSON.stringify(String(text))}; input.dispatchEvent(new Event('input', {bubbles:true})); }
        else if (setter) { setter.call(input, ${JSON.stringify(String(text))}); input.dispatchEvent(new Event('input', {bubbles:true})); }
        else { input.value = ${JSON.stringify(String(text))}; input.dispatchEvent(new Event('input', {bubbles:true})); }
        setTimeout(function(){
          if (send) send.click();
          else { input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',keyCode:13,bubbles:true})); }
          var pickLast = function(){
            var parts = ${JSON.stringify(String(sel.reply || ''))}.split(',').map(function(s){return s.trim();}).filter(Boolean);
            var nodes = [];
            parts.forEach(function(s){ try { nodes = nodes.concat(Array.prototype.slice.call(document.querySelectorAll(s))); } catch(e){} });
            return nodes.length ? nodes[nodes.length-1] : null;
          };
          var stopSel = ${jsPick(sel.stop)};
          var newChatSel = ${jsPick(sel.newChat)};
          var limitRe = new RegExp(${JSON.stringify(String(w.limitRe || '').trim() || '(?!x)x')}, 'i');
          var injected = ${JSON.stringify(String(text))};
          var check = function(){
            var n = pickLast();
            var cur = n ? (n.innerText || n.textContent || '').trim() : '';
            var body = (document.body && document.body.innerText || '').slice(-600);
            // 去掉自己刚注入的提问文本，避免提示词里的词误触发长度上限判断
            if (injected) body = body.split(injected).join('');
            if (limitRe.test(body) || limitRe.test(cur)) { M.limit = true; M.done = true; return; }
            var stopping = !!(stopSel && stopSel.offsetParent !== null);
            if (cur && cur !== M.reply) { M.reply = cur; M.ticks = 0; }
            else if (cur) { M.ticks++; }
            if (cur && !stopping && M.ticks >= ${Math.max(1, Number(w.stableTicks) || 3)}) { M.done = true; }
            if (!M.done) setTimeout(check, ${Math.max(200, Number(w.pollMs) || 600)});
          };
          setTimeout(check, ${Math.max(200, Number(w.pollMs) || 600)});
        }, 120);
        return 'sent';
      })()`;
      const r = await wc.executeJavaScript(script);
      if (r === 'no-input') throw webDown('找不到聊天输入框（页面可能已改版）');
      const timeoutMs = Math.max(10000, Number(w.timeoutMs) || 90000);
      const t0 = Date.now();
      while (Date.now() - t0 < timeoutMs) {
        await wait(Math.max(200, Number(w.pollMs) || 600));
        if (!WEB.win || WEB.win.isDestroyed()) throw webDown('网页窗口已关闭');
        let st = null;
        try {
          const raw = await WEB.win.webContents.executeJavaScript('JSON.stringify(window.__MCA__||{})');
          st = JSON.parse(raw || '{}');
        } catch (e) { throw webDown('读取网页回复失败：' + e.message); }
        if (st.limit) { const e = new Error('网页对话已达长度上限'); e.kind = 'web-limit'; throw e; }
        if (st.done) {
          if (!st.reply || st.reply === '__NO_INPUT__') throw webDown('网页没有返回内容');
          S.webTurns++;
          return String(st.reply);
        }
      }
      throw webDown('网页回复超时（>' + timeoutMs + 'ms）');
    }
    /** 开启新对话：网页版没有 system role，新会话的第一条要重新注入系统提示与交接摘要 */
    async function webNewChat(w) {
      const wc = WEB.win && !WEB.win.isDestroyed() ? WEB.win.webContents : null;
      if (!wc) return;
      const sel = (w.sel || {}).newChat;
      const r = await wc.executeJavaScript('(function(){var b=' + jsPick(sel) + ';if(b){b.click();return "clicked";}return "none";})()').catch(() => 'none');
      if (r === 'none') {
        // 找不到「新对话」按钮时退回重新加载首页，同样能拿到干净会话
        try { await wc.loadURL(String(w.url || 'https://chat.deepseek.com/')); } catch (e) { }
      }
      await wait(900);
      WEB.systemInjected = false;   // 下一次提问自动带上 system + 摘要
    }
    /** 网页版提问：systemPrompt 在每个新会话注入一次，之后只发用户文本，避免上下文膨胀 */
    async function webAsk(system, user, opt) {
      if (WEB.busy) throw webDown('网页通道正忙，请稍候');
      WEB.busy = true;
      const w = getCfg().ai.web || {};
      const retries = Math.max(0, Number(w.retries) || 2);
      try {
        for (let a = 0; a <= retries; a++) {
          try {
            await webEnsure();
            let payload = user;
            if (!WEB.systemInjected) {
              const mem = S.memory;
              const head = [];
              if (system) head.push('[系统要求]\n' + system);
              if (mem && mem.summary) head.push('[交接摘要]\n' + mem.summary);
              if (mem && Object.keys(mem.facts).length) {
                head.push('[长期记忆]\n' + Object.keys(mem.facts).map(k => k + '：' + mem.facts[k]).join('\n'));
              }
              if (head.length) payload = head.join('\n\n') + '\n\n' + user;
              WEB.systemInjected = true;
            }
            progress('DeepSeek 网页版 · 第 ' + (a + 1) + ' 次提问…', true);
            const out = await webAskOnce(payload, w);
            S.channel = 'web';
            AI_TRACE.unshift({ at: Date.now(), ok: true, name: 'DeepSeek 网页版', attempt: a + 1, ms: 0, channel: 'web' });
            while (AI_TRACE.length > 20) AI_TRACE.pop();
            log('DeepSeek 网页版已返回（第 ' + (a + 1) + ' 次）');
            progress('DeepSeek 网页版已返回', true);
            return out;
          } catch (e) {
            if (e.kind === 'web-limit') {
              log('检测到网页对话长度上限，生成交接摘要并开启新对话');
              const mem = S.memory;
              // 摘要用 API 通道生成，避免网页通道递归；没有 API 时 Memory 会退化为机械压缩
              if (mem) await mem.rollover((s, u) => callAI(s, u, { step: 0 }));
              await webNewChat(w);
              continue;
            }
            if (e.kind === 'web-down' && a < retries && !e.webNeedLogin) { WEB.ready = false; WEB.systemInjected = false; await wait(800); continue; }
            throw e;
          }
        }
        throw webDown('网页通道重试已耗尽');
      } finally { WEB.busy = false; }
    }
    function webClose() {
      try { if (WEB.win && !WEB.win.isDestroyed()) WEB.win.destroy(); } catch (e) { }
      WEB.win = null; WEB.ready = false; WEB.observerInstalled = false; WEB.needLogin = false; WEB.systemInjected = false;
      S.webOk = false; emit();
    }

    // ---------------- 上下文记忆 / 滚动摘要（两通道共用一份状态） ----------------
    class Memory {
      constructor(botName) {
        this.bot = String(botName || 'default').replace(/[^\w\u4e00-\u9fa5.-]/g, '_');
        this.dir = path.join(c.storageDir, 'memory');
        this.file = path.join(this.dir, this.bot + '.json');
        this.summary = '';
        this.facts = {};
        this.messages = [];
        this.conversationId = Date.now();
        this._saveTimer = null;
        this.load();
      }
      load() {
        try {
          const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
          this.summary = String(j.summary || '');
          this.facts = j.facts && typeof j.facts === 'object' ? j.facts : {};
          this.messages = Array.isArray(j.messages) ? j.messages : [];
          this.conversationId = j.conversationId || Date.now();
        } catch (e) { }
      }
      save() {
        const cfg = getCfg();
        if (!cfg.memory.persist) return;
        if (this._saveTimer) clearTimeout(this._saveTimer);
        this._saveTimer = setTimeout(() => {
          try {
            fs.mkdirSync(this.dir, { recursive: true });
            fs.writeFileSync(this.file, JSON.stringify({
              version: 1, bot: this.bot, conversationId: this.conversationId, updatedAt: Date.now(),
              summary: this.summary, facts: this.facts, messages: this.messages.slice(-40),
            }, null, 2), 'utf8');
          } catch (e) { }
        }, 500);
      }
      append(role, text) {
        const t = String(text || '').slice(0, 4000);
        if (!t) return;
        this.messages.push({ role, content: t, ts: Date.now(), tokens: estTokens(t) });
        const shortTurns = Math.max(2, Number(getCfg().memory.shortTurns) || 8);
        while (this.messages.length > shortTurns * 2) this.messages.shift();
        this.save();
      }
      tokens() { return this.messages.reduce((n, m) => n + (m.tokens || estTokens(m.content)), 0) + estTokens(this.summary) + estTokens(JSON.stringify(this.facts)); }
      limit() {
        const cfg = getCfg();
        const a = cfg.ai.web && cfg.ai.web.enabled ? Number(cfg.ai.web.contextLimit) : 0;
        return Math.max(500, Number(cfg.memory.contextLimit) || a || 32000);
      }
      ratio() { return Math.min(1, this.tokens() / this.limit()); }
      shouldRollover() {
        const r = clampNum(getCfg().memory.rollover, 0.3, 0.99, 0.9);
        return getCfg().memory.enabled && this.ratio() >= r;
      }
      /** 组装「system + user」；API 与网页通道都只用这一份，降级后对话不丢 */
      buildPrompt(user, observation) {
        const cfg = getCfg();
        const lines = [];
        if (this.summary) lines.push('[交接摘要]\n' + this.summary);
        const fk = Object.keys(this.facts);
        if (fk.length) lines.push('[长期记忆]\n' + fk.map(k => k + '：' + this.facts[k]).join('\n'));
        if (this.messages.length) lines.push('[最近对话]\n' + this.messages.map(m => (m.role === 'user' ? '玩家' : '助手') + '：' + m.content).join('\n'));
        if (observation) lines.push('[当前状态]\n' + observation);
        lines.push('[本轮玩家发言]\n' + String(user || ''));
        const persona = String((cfg.assistant || {}).persona || '');
        const system = String(cfg.ai.systemPrompt || '') + (persona ? ('\n\n【人设】' + persona) : '');
        return { system, user: lines.join('\n\n') };
      }
      setFact(k, v) { if (!k) return; this.facts[String(k).slice(0, 40)] = String(v).slice(0, 200); this.save(); }
      async rollover(ask) {
        const cfg = getCfg();
        const convo = this.messages.map(m => (m.role === 'user' ? '玩家：' : '助手：') + m.content).join('\n');
        const src = (this.summary ? '[旧摘要]\n' + this.summary + '\n\n' : '') + '[对话]\n' + convo;
        let summary = '';
        try {
          if (typeof ask === 'function') summary = String(await ask(String(cfg.memory.summaryPrompt || ''), src) || '');
        } catch (e) { }
        // 模型不可用时退化为机械压缩，保证记忆不丢
        if (!summary.trim()) {
          const facts = Object.keys(this.facts).map(k => k + '：' + this.facts[k]).join('；');
          summary = '【目标】继续协助玩家的红石/建筑/聊天需求。\n【已确认事实】' + (this.summary || '（见长期记忆）') + (facts ? '；' + facts : '') + '\n【待办】等待玩家下一步指令。\n【约束】中文、简短、只做红石/建筑/聊天，放方块前需确认。';
        }
        summary = summary.slice(0, Math.max(120, Number(cfg.memory.summaryMaxChars) || 400));
        this.summary = summary;
        this.messages = [];
        this.conversationId = Date.now();
        this.save();
        log('上下文达到 ' + Math.round(this.ratio() * 100) + '% 阈值，已生成交接摘要并开启新对话');
        return summary;
      }
      clear() { this.summary = ''; this.facts = {}; this.messages = []; this.conversationId = Date.now(); this.save(); }
      snapshot() {
        return { bot: this.bot, conversationId: this.conversationId, summary: this.summary, facts: this.facts, turns: this.messages.length, tokens: this.tokens(), limit: this.limit(), ratio: this.ratio() };
      }
    }
    function memoryFor(name) {
      if (!S.memory || S.memory.bot !== String(name || 'default')) S.memory = new Memory(name);
      return S.memory;
    }

    /** 双通道统一入口：网页优先，失败降级 API；记忆只有一份 */
    async function aiAsk(system, user, opt) {
      const cfg = getCfg();
      const mem = memoryFor(S.botName || 'default');
      if (cfg.ai.web && cfg.ai.web.enabled && ELECTRON) {
        S.channel = 'web';
        try {
          return await webAsk(system, user, opt);
        } catch (e) {
          S.channel = 'api';
          log('网页通道失败，自动降级到 API：' + (e.message || e), 'warn');
          record('ai', '网页通道 → API 降级：' + (e.message || e));
        }
      } else S.channel = 'api';
      return await callAI(system, user, opt);
    }

    // ---------------- 世界观察（给 LLM 的短快照，避免上下文膨胀） ----------------
    function observation(bot) {
      try {
        const p = bot.entity && bot.entity.position;
        if (!p) return '';
        const held = bot.inventory && bot.inventory.slots ? bot.inventory.slots[bot.quickBarSlot + 36] : null;
        const nearby = [];
        for (const e of Object.values(bot.entities || {})) {
          try {
            if (!e || !e.position || e === bot.entity) continue;
            const d = e.position.distanceTo(p);
            if (d < 12) nearby.push((e.name || e.type || 'entity') + '(' + Math.round(d) + 'm)');
          } catch (err) { }
        }
        return '坐标(' + Math.floor(p.x) + ',' + Math.floor(p.y) + ',' + Math.floor(p.z) + ') 生命' + (bot.health || 0) + ' 饥饿' + (bot.food || 0) +
          ' 手持' + (held ? held.name + '×' + held.count : '空') + ' 附近' + (nearby.length ? nearby.slice(0, 6).join('、') : '无实体');
      } catch (e) { return ''; }
    }

    // ---------------- 意图解析（严格 JSON + 一次补救） ----------------
    async function parseIntent(mem, text, bot, cfg) {
      const p = mem.buildPrompt(text, observation(bot));
      const fix = '\n\n【补充要求】只输出 JSON 对象，不要任何解释文字。intent 必须是 chat/build/redstone/query/stop 之一。';
      let raw = await aiAsk(p.system, p.user + '\n\n' + fix, { step: 1 });
      let obj = parseJSON(raw);
      if (!obj) {
        raw = await aiAsk(p.system, '上一次输出不是合法 JSON，请只输出修正后的 JSON 对象：\n' + String(raw).slice(0, 800), { step: 2 });
        obj = parseJSON(raw);
      }
      return coerceIntent(obj, cfg);
    }

    // ---------------- 拟人行为层 ----------------
    let IDLE = null, THINK = null;
    function personaTick(bot) {
      if (!bot || S.busy) return;
      try {
        const r = Math.random();
        if (r < 0.35) {
          const yaw = (Number(bot.entity && bot.entity.yaw) || 0) + (Math.random() - 0.5) * 1.2;
          const pitch = (Math.random() - 0.5) * 0.5;
          bot.look(yaw, pitch, true);
        } else if (r < 0.5 && bot.swingArm) bot.swingArm('right');
        else if (r < 0.62 && bot.setControlState) {
          bot.setControlState('jump', true);
          setTimeout(() => { try { bot.setControlState('jump', false); } catch (e) { } }, 90);
        } else if (r < 0.78 && bot.setQuickBarSlot) {
          bot.setQuickBarSlot(Math.floor(Math.random() * 9));
        }
      } catch (e) { }
    }
    function startIdle(bot) {
      if (IDLE) return;
      IDLE = c.setInterval(() => {
        if (S.busy) return;
        const hour = new Date().getHours();
        const quiet = (hour >= 1 && hour < 7) ? 0.25 : 1;
        if (Math.random() < 0.12 * quiet) personaTick(bot);
      }, 2000);
    }
    function stopIdle() { if (IDLE) { try { c.clearTimer(IDLE); } catch (e) { } IDLE = null; } }
    function startThinking(bot) {
      stopThinking();
      THINK = c.setInterval(() => personaTick(bot), 1400);
    }
    function stopThinking() { if (THINK) { try { c.clearTimer(THINK); } catch (e) { } THINK = null; } }
    /** 分句 + 打字延迟 + 一次回显重发（等价 server.js sendChatReliable 的轻量版） */
    async function chatSay(bot, text, cfg) {
      const a = cfg.assistant || {};
      const prefix = String(a.replyPrefix || '');
      const raw = sanitizeReply(text, cfg);
      const maxLine = Math.max(20, Number(a.maxLineChars) || 60);
      const parts = [];
      for (const line of raw.split(/\n+/)) {
        let s = line;
        while (s.length > maxLine) { let k = s.lastIndexOf('，', maxLine); if (k < 10) k = maxLine; parts.push(s.slice(0, k + 1)); s = s.slice(k + 1); }
        if (s.trim()) parts.push(s);
      }
      const use = parts.length ? parts : [raw];
      for (const part of use.slice(0, 6)) {
        const msg = (prefix ? prefix + ' ' : '') + part.trim();
        if (!msg) continue;
        const delay = Math.max(0, Number(a.minDelayMs) || 350) + part.length * Math.max(0, Number(a.perCharMs) || 45) + Math.random() * Math.max(0, Number(a.jitterMs) || 300);
        await wait(Math.min(4000, delay));
        try { bot.chat(msg); } catch (e) { log('发送聊天失败：' + e.message, 'error'); return; }
        // 900ms 内没收到回显就补发一次（服务器吞消息时常见）
        let echoed = false;
        const onEcho = () => { echoed = true; };
        try { bot.once('chat', onEcho); } catch (e) { }
        await wait(900);
        try { bot.removeListener('chat', onEcho); } catch (e) { }
        if (!echoed) { try { bot.chat(msg); } catch (e) { } }
      }
    }

    // ---------------- 确定性执行器 ----------------
    function blockIndexFor(bot) {
      try {
        if (!mcData) return null;
        const d = mcData(bot.version || '1.21.11');
        return (d && d.blocksByName) || null;
      } catch (e) { return null; }
    }
    function pickItem(bot, block) {
      try {
        const items = bot.inventory && bot.inventory.items ? bot.inventory.items() : [];
        const hit = items.find(i => normalizeName(i.name) === normalizeName(block));
        return hit || null;
      } catch (e) { return null; }
    }
    async function placeOne(bot, q, origin, cfg) {
      const bcfg = cfg.build || {};
      const wx = Math.floor(origin.x) + q.dx, wy = Math.floor(origin.y) + q.dy, wz = Math.floor(origin.z) + q.dz;
      if (!Vec3) return { ok: false, reason: '缺少 vec3' };
      const at = new Vec3(wx, wy, wz);
      try {
        const cur = bot.blockAt(at);
        if (bcfg.skipExisting && cur && normalizeName(cur.name) === normalizeName(q.block)) return { ok: true, skipped: true };
      } catch (e) { }
      // 靠近：有 pathfinder 就用 GoalNear，否则仅做距离检查
      try {
        if (bot.pathfinder && pathfinder && pathfinder.goals && pathfinder.goals.GoalNear) {
          const me = bot.entity.position;
          if (me.distanceTo(at) > 4.2) {
            const goal = new pathfinder.goals.GoalNear(wx, wy, wz, 3);
            bot.pathfinder.setGoal(goal);
            const t0 = Date.now();
            while (Date.now() - t0 < 12000 && bot.entity.position.distanceTo(at) > 4.2 && !bot.pathfinder.isMoving()) await wait(200);
            await wait(300);
          }
        }
      } catch (e) { }
      const item = pickItem(bot, q.block);
      if (!item) return { ok: false, reason: '背包里没有 ' + q.block };
      try { await bot.equip(item, 'hand'); } catch (e) { return { ok: false, reason: '装备失败：' + e.message }; }
      // 找一个相邻实体方块作为放置参考
      const dirs = [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]];
      let ref = null, face = null;
      for (const d of dirs) {
        try {
          const nb = bot.blockAt(at.offset(d[0], d[1], d[2]));
          if (nb && nb.name !== 'air' && nb.name !== 'cave_air' && nb.name !== 'void_air') {
            ref = nb; face = new Vec3(-d[0], -d[1], -d[2]); break;
          }
        } catch (e) { }
      }
      if (!ref) return { ok: false, reason: '周围没有可依附的方块' };
      try {
        await bot.lookAt(at.offset(0.5, 0.5, 0.5), true);
        await bot.placeBlock(ref, face);
      } catch (e) { return { ok: false, reason: '放置失败：' + e.message }; }
      return { ok: true };
    }
    async function runQueue(bot, queue, origin, cfg, onStep) {
      let done = 0, missing = 0;
      for (let i = 0; i < queue.length; i++) {
        if (!S.pending || S.pending.cancelled) break;
        const q = queue[i];
        const r = await placeOne(bot, q, origin, cfg);
        if (r.ok) done++; else if (/背包里没有/.test(r.reason || '')) { missing++; if (missing === 1) log('缺料：' + r.reason, 'warn'); }
        if (i % 8 === 0 || !r.ok) {
          progress('建造中 ' + (i + 1) + '/' + queue.length + '（成功 ' + done + '）', true);
          if (onStep) onStep(i + 1, queue.length, done, r);
        }
        await wait(Math.max(30, Number((cfg.build || {}).placeDelayMs) || 120));
      }
      return { done, missing, total: queue.length };
    }
    function originFor(bot, bp) {
      const p = bot.entity && bot.entity.position;
      const base = { x: Math.floor(p ? p.x : 0), y: Math.floor(p ? p.y : 64), z: Math.floor(p ? p.z : 0) };
      if (bp && Array.isArray(bp.origin) && bp.origin.length === 3 && bp.origin.every(v => isFinite(Number(v)))) {
        return { x: Math.floor(Number(bp.origin[0])), y: Math.floor(Number(bp.origin[1])), z: Math.floor(Number(bp.origin[2])) };
      }
      // 默认落在假人前方 2 格、脚底同层
      const yaw = Number(p && bot.entity && bot.entity.yaw) || 0;
      return { x: base.x + Math.round(-Math.sin(yaw) * 2), y: base.y, z: base.z + Math.round(Math.cos(yaw) * 2) };
    }
    async function executePending(bot, cfg) {
      const pd = S.pending;
      if (!pd) return;
      S.busy = true; stopThinking(); emit();
      try {
        const res = await runQueue(bot, pd.queue, pd.origin, cfg);
        const tail = res.missing ? ('，缺料 ' + res.missing + ' 处（其余跳过）') : '';
        log('建造完成：' + res.done + '/' + res.total + tail);
        await chatSay(bot, '弄好了，放了 ' + res.done + ' 个方块' + tail + '。', cfg);
        record('build', '完成 ' + res.done + '/' + res.total + tail);
      } catch (e) {
        log('建造异常：' + e.message, 'error');
        await chatSay(bot, '刚才那步没弄成，等下再试。', cfg);
      } finally {
        S.pending = null; S.busy = false; stopThinking(); progress('', true); emit();
      }
    }

    // ---------------- 聊天监听与总流程 ----------------
    const recentKeys = new Map();
    function shouldReply(kind, username, message, bot, cfg) {
      const a = cfg.assistant || {};
      if (!a.enabled) return false;
      const text = stripColor(message);
      if (!text) return false;
      const name = String(bot.username || '');
      // 有待确认方案时，「确认 / 取消」这类短回复通常不带 @，必须绕过触发方式
      if (S.pending && /^(确认|执行|开始|ok|好|可以|yes|go|取消|算了|别|不要|stop|cancel)$/i.test(text.trim())) return true;
      if (kind === 'whisper') return !!a.allowWhisper;
      if (a.trigger === 'all' || a.respondToAll) return true;
      if (a.trigger === 'prefix') return text.startsWith(String(a.prefix || '!'));
      // mention（默认）
      return text.indexOf('@' + name) >= 0 || new RegExp('(^|\\s)' + name + '[:：,\\s]', 'i').test(text) || /@假人|@助手|@机器人/.test(text);
    }
    function rateOk(cfg) {
      const a = cfg.assistant || {};
      const now = Date.now();
      S.replyTimes = S.replyTimes.filter(t => now - t < 60000);
      const cap = Math.max(1, Number(a.maxRepliesPerMin) || 8);
      if (S.replyTimes.length >= cap) return false;
      S.replyTimes.push(now);
      return true;
    }
    /** 玩家常在假人复述方案途中就回「确认」，等当前这轮说完再接上，不要直接丢弃 */
    function waitIdle(maxMs) {
      return new Promise(resolve => {
        const t0 = Date.now();
        const tick = () => {
          if (!S.busy || Date.now() - t0 > maxMs) return resolve();
          setTimeout(tick, 100);
        };
        tick();
      });
    }
    async function handleUserText(bot, username, message, kind) {
      const cfg = getCfg();
      if (!shouldReply(kind, username, message, bot, cfg)) return;
      const text = stripColor(String(message || ''))
        .replace(new RegExp('@' + String(bot.username || '') + '\\s*', 'g'), '')
        .replace(/@(假人|助手|机器人)\s*/g, '')
        .replace(/^!\s*/, '').trim();
      if (!text) return;
      const key = username + '|' + text;
      const now = Date.now();
      if (recentKeys.get(key) && now - recentKeys.get(key) < 1500) return;
      recentKeys.set(key, now);
      if (recentKeys.size > 100) { for (const k of [...recentKeys.keys()].slice(0, 50)) recentKeys.delete(k); }
      if (!rateOk(cfg)) { log('回复频率超限，本条忽略'); return; }
      const mem = memoryFor(bot.username);
      mem.append('user', (username && username !== bot.username ? username + '：' : '') + text);
      record('chat', (username || '玩家') + '：' + text);
      // 确认 / 取消放在 busy 判断之前：玩家往往在复述方案时就回了「确认」
      if (S.pending && /^(确认|执行|开始|ok|好|可以|yes|go)$/i.test(text)) {
        await waitIdle(8000);
        log('玩家确认，开始执行待确认蓝图');
        await executePending(bot, cfg);
        return;
      }
      if (/^(取消|算了|别|不要|stop|cancel)$/i.test(text)) {
        await waitIdle(8000);
        S.pending = null; emit();
        await chatSay(bot, '好，那先不动。', cfg);
        return;
      }
      if (S.busy) { log('正在处理上一条，本条排队忽略'); return; }
      S.busy = true; startThinking(bot); emit();
      try {
        progress('正在理解「' + text.slice(0, 24) + '」…', true);
        const intent = await parseIntent(mem, text, bot, cfg);
        S.lastIntent = intent.intent;
        if (mem.shouldRollover()) await mem.rollover((s, u) => aiAsk(s, u, { step: 0 }));
        await runIntent(bot, intent, mem, cfg);
      } catch (e) {
        log('处理失败：' + (e.message || e), 'error');
        progress('失败：' + (e.message || e), true);
        try { await chatSay(bot, '我这边卡了一下，等会儿再说？', cfg); } catch (err) { }
      } finally {
        S.busy = false; stopThinking(); progress('', true); emit();
      }
    }
    async function runIntent(bot, intent, mem, cfg) {
      let reply = intent.reply || '嗯。';
      if (intent._blocked) reply = '这类操作现在关着，你可以在配置里打开。';
      if (intent.intent === 'build' || intent.intent === 'redstone') {
        if (!intent.blueprint) { await chatSay(bot, '我没想好怎么搭，你再说清楚点尺寸和材料？', cfg); return; }
        const idx = blockIndexFor(bot);
        const origin = originFor(bot, intent.blueprint);
        const r = irToQueue(intent.blueprint, origin, cfg, idx);
        if (r.errors.length) log('蓝图校验：' + r.errors.join('；'), 'warn');
        if (!r.queue.length) { await chatSay(bot, '这个方案有点问题：' + (r.errors[0] || '没有可放置的方块') + '，换个说法？', cfg); return; }
        const needConfirm = intent.intent === 'build' ? !!(cfg.build && cfg.build.requireConfirm) : !!(cfg.redstone && cfg.redstone.requireConfirm);
        S.pending = { queue: r.queue, origin, reply, intent: intent.intent, cancelled: false, at: Date.now() };
        emit();   // 面板立刻显示「待确认」，不等复述说完
        if (needConfirm) {
          const desc = '打算放 ' + r.queue.length + ' 个方块（' + (intent.intent === 'redstone' ? '红石电路' : '建筑') + '），原点 (' + origin.x + ',' + origin.y + ',' + origin.z + ')。回复「确认」我就动手，「取消」就算了。';
          await chatSay(bot, reply + ' ' + desc, cfg);
          record('plan', desc);
          emit();
          return;
        }
        await chatSay(bot, reply, cfg);
        await executePending(bot, cfg);
        return;
      }
      if (intent.intent === 'stop') { S.pending = null; reply = '好，我停一下。'; }
      mem.append('assistant', reply);
      S.turns++;
      S.memTokens = mem.tokens(); S.memSummary = mem.summary; S.memFacts = Object.keys(mem.facts).length;
      record('reply', reply);
      await chatSay(bot, reply, cfg);
      emit();
    }

    // ---------------- 假人生命周期 ----------------
    c.onBot((bot, inst) => {
      const name = bot.username || (inst && inst.name) || 'default';
      S.online = true; S.botName = name;
      S.memory = new Memory(name);
      S.memTokens = S.memory.tokens(); S.memSummary = S.memory.summary; S.memFacts = Object.keys(S.memory.facts).length;
      startIdle(bot);
      const onChat = (username, message) => { handleUserText(bot, username, toText(message), 'chat').catch(e => log('聊天处理异常：' + e.message, 'error')); };
      const onWhisper = (username, message) => { handleUserText(bot, username, toText(message), 'whisper').catch(e => log('私聊处理异常：' + e.message, 'error')); };
      try { bot.on('chat', onChat); } catch (e) { }
      try { bot.on('whisper', onWhisper); } catch (e) { }
      log('已挂载到假人 ' + name);
      emit();
      return () => {
        try { bot.removeListener('chat', onChat); bot.removeListener('whisper', onWhisper); } catch (e) { }
        stopIdle(); stopThinking();
        S.online = false; S.botName = '';
        try { if (S.memory) S.memory.save(); } catch (e) { }
        emit();
      };
    });

    // ---------------- 面板动作 ----------------
    const actions = {
      status: () => status(),
      getConfig: () => getCfg(),
      setConfig: (a) => { const cfg = setCfg(a.patch || a); log('配置已保存'); emit(); return { ok: true, config: getCfg() }; },
      aiPresets: () => AI_PROVIDERS.map(p => ({ id: p.id, name: p.name, baseURL: p.baseURL, model: p.model, models: p.models, type: p.type })),
      aiTrace: () => S.trace.slice(0, 20),
      logs: () => S.logs.slice(-120).reverse(),
      clearLogs: () => { S.logs.length = 0; S.trace.length = 0; emit(); return { ok: true }; },
      diagnose: () => {
        const cfg = getCfg();
        const eps = (() => { try { return aiCandidates().length; } catch (e) { return 0; } })();
        return { steps: [
          { ok: true, name: '插件已加载', info: 'v' + VERSION },
          { ok: S.online, name: '假人在线', info: S.botName || '未连接' },
          { ok: eps > 0, name: 'API 接口可用', info: eps + ' 个' },
          { ok: !!ELECTRON, name: 'Electron 环境', info: ELECTRON ? '可用' : 'npm start 无桌面环境' },
          { ok: !(cfg.ai.web && cfg.ai.web.enabled) || S.webOk, name: '网页版通道', info: !(cfg.ai.web && cfg.ai.web.enabled) ? '未启用' : (S.webOk ? '就绪' : (WEB.lastErr || '未就绪')) },
          { ok: true, name: '上下文记忆', info: S.memory ? (S.memory.tokens() + ' / ' + S.memory.limit() + ' token') : '未初始化' },
        ] };
      },
      connect: async (a) => {
        try { const r = await callAI('你只回复 ok。', '请只回复 ok', { standalone: true, endpoints: a && a.endpoints }); return { ok: true, text: String(r).slice(0, 200) }; }
        catch (e) { return { ok: false, error: e.message }; }
      },
      testAI: (a) => actions.connect(a),
      probeEndpoint: async (a) => {
        try { const eps = [a.ep]; const r = await callAI('你只回复 ok。', '请只回复 ok', { endpoints: eps }); return { ok: true, text: String(r).slice(0, 200) }; }
        catch (e) { return { ok: false, error: e.message }; }
      },
      testAIAll: async (a) => {
        const list = (a && a.endpoints) || [];
        const out = [];
        for (const ep of list) { if (ep && ep.enabled !== false) out.push(Object.assign({ name: ep.name }, await actions.probeEndpoint({ ep }))); }
        return { results: out };
      },
      clearAiStats: () => { const cfg = getCfg(); cfg.aiStats = {}; c.settings.set('config', cfg); return { ok: true }; },
      webStatus: () => webStatus(),
      webOpen: async () => {
        try {
          const w = getCfg().ai.web || {};
          if (!ELECTRON) return { ok: false, error: '当前不是 Electron 桌面版' };
          if (!WEB.win || WEB.win.isDestroyed()) {
            setCfg({ ai: { web: { enabled: true } } });
            WEB.win = new ELECTRON.BrowserWindow({ show: true, width: 1280, height: 900, webPreferences: { partition: String(w.partition || 'persist:mcassistant-ds'), contextIsolation: true, nodeIntegration: false } });
            WEB.win.on('closed', () => { WEB.win = null; WEB.ready = false; emit(); });
            await WEB.win.loadURL(String(w.url || 'https://chat.deepseek.com/'));
          } else WEB.win.show();
          return { ok: true, note: '请在打开的窗口里登录 DeepSeek，登录完点「检测登录」' };
        } catch (e) { return { ok: false, error: e.message }; }
      },
      webCheck: async () => {
        try {
          if (!WEB.win || WEB.win.isDestroyed()) return { ok: false, error: '请先打开登录窗口' };
          WEB.win.hide();
          WEB.ready = false;
          const w = getCfg().ai.web || {};
          if (WEB.win.webContents.getURL() !== String(w.url || '')) await WEB.win.webContents.loadURL(String(w.url || 'https://chat.deepseek.com/'));
          await webEnsure();
          return { ok: true, note: '登录态已确认，网页通道可用' };
        } catch (e) { return { ok: false, error: e.message }; }
      },
      webClose: () => { webClose(); return { ok: true }; },
      memory: () => (S.memory ? S.memory.snapshot() : { bot: '', summary: '', facts: {}, turns: 0, tokens: 0, limit: 32000, ratio: 0 }),
      clearMemory: () => { if (S.memory) S.memory.clear(); S.memTokens = 0; S.memSummary = ''; S.memFacts = 0; emit(); return { ok: true }; },
      setFact: (a) => { const m = memoryFor(S.botName || 'default'); m.setFact(a.key, a.value); return { ok: true }; },
      chat: async (a) => {
        const bot = currentBot();
        if (!bot) return { ok: false, error: '没有在线假人' };
        await handleUserText(bot, '面板', String(a.text || ''), 'chat');
        return { ok: true };
      },
      confirm: async () => {
        const bot = currentBot();
        if (!bot) return { ok: false, error: '没有在线假人' };
        if (!S.pending) return { ok: false, error: '没有待确认的方案' };
        await executePending(bot, getCfg());
        return { ok: true };
      },
      cancel: () => { S.pending = null; emit(); return { ok: true }; },
      bots: () => { try { return c.bots().map(b => ({ name: b.name, status: b.status })); } catch (e) { return []; } },
    };
    function currentBot() {
      try {
        const cfg = getCfg();
        const want = String((cfg.assistant || {}).botName || '').trim();
        const list = c.bots().filter(b => b.status === 'online' && b.bot);
        const hit = want ? list.find(b => b.name === want) : (list.find(b => b.name === S.botName) || list[0]);
        return hit ? hit.bot : null;
      } catch (e) { return null; }
    }
    for (const k of Object.keys(actions)) c.ui.onCall(k, actions[k]);

    // ---------------- 面板路由 ----------------
    try {
      if (c.router) c.router.get('/panel', (req, res) => res.json(PANEL || { html: '<div>面板未加载</div>', js: '', i18n: {} }));
    } catch (e) { log('面板路由注册失败：' + e.message, 'error'); }

    // 心跳：刷新上下文占用与状态
    c.setInterval(() => {
      if (S.memory) { S.memTokens = S.memory.tokens(); S.memSummary = S.memory.summary; S.memFacts = Object.keys(S.memory.facts).length; }
      emit();
    }, 5000);

    log('插件已启用（v' + VERSION + '，' + (ELECTRON ? 'Electron 网页通道可用' : '仅 API 通道') + '）');
    return function unregister() {
      stopIdle(); stopThinking(); webClose();
      try { if (S.memory) S.memory.save(); } catch (e) { }
      log('插件已停用');
    };
  },
};

module.exports = PLUGIN;
// 供 mock 单测使用的纯函数钩子（宿主 _readMeta 只读取固定字段，多余字段无影响）
module.exports.__test = {
  defaultConfig, AI_PROVIDERS, REDSTONE_ALIAS, FACINGS,
  estTokens, parseJSON, sanitizeReply, facingFromYaw, normalizeName, irToQueue, coerceIntent,
};
