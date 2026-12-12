# Minecraft 假人管理器 · mfpm v3.0.0

[![CI](https://github.com/j333hhh/minecraft-fake-player-manager/actions/workflows/ci.yml/badge.svg)](https://github.com/j333hhh/minecraft-fake-player-manager/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18-green.svg)](package.json)

> 本仓库是 **mfpm 的完整源码**（Electron + Mineflayer 桌面控制台）。想要开箱即用的
> Windows 安装包、源码归档与游戏内 Mod，请见发行版（Releases）中的 `mcb.7z`。
>
> 本地运行：`sh install-deps.sh && node server.js`（Windows 用 `install-deps.ps1`），
> 浏览器打开 `http://localhost:3000`；桌面模式用 `npm run electron`。

---

> **minecraft-fake-player-manager (mfpm)** — 多假人（Minecraft bot）管理与自动化控制台。
> 基于 Mineflayer，Electron 桌面窗口 + 内置 HTTP/Socket.IO 接口；支持多假人管理、行为录制回放、
> 地图俯视，以及可热插拔的插件系统（第三方插件可扩展游戏内自动化、AI 辅助等能力）。
>
> **English**: Minecraft Fake Player Manager (mfpm) — a multi-bot management & automation console
> built on Mineflayer, with an Electron desktop UI, HTTP/Socket.IO API, recording/replay, a top-down
> map, and a hot-pluggable plugin system (third-party plugins can add in-game automation, AI helpers, etc.).

- **版本 / Version**：`3.0.0`
- **项目名 / Project**：`minecraft-fake-player-manager`（可执行文件与产物统一简写为 `mfpm.*`）
- **平台 / Platform**：Windows x64（本版已**移除 Linux 版本**）

---

## 一、`mcb.7z` 内含什么 / Package contents

| 文件 | 说明 |
|------|------|
| `mfpm-setup.exe` | **Windows 安装包**（NSIS）。中英双语、可选安装目录、自动创建 `plugins\` 与 `resourcepacks\`、生成快捷方式与卸载器。 |
| `源码.7z` | 管理器**完整源码**（v3.0.0），含跨环境依赖安装脚本 `install-deps.sh` / `install-deps.ps1`。 |
| `mod.7z` | 模组源码（`rec` 行为录制 / `fpui` 游戏内界面 / `fakeplayer` 假人增强）**+ 已编译 jar**（`compiled/` 目录，12 个，开箱即用）；含编译脚本 `mfpm-setup.sh` 与 `README.md`。仅 `fpui` 需自行编译，见第六章。 |
| `readme.md` | 本说明文档。 |

> 解压后你会得到以上 4 项。安装包用于「开箱即用」，源码包用于自行构建/二次开发，`mod.7z` 用于编译游戏内模组。

---

## 二、快速开始 / Quick start

### 1) 使用 Windows 安装包（推荐）
1. 双击 `mfpm-setup.exe`，选择语言（中文 / English）与安装目录（默认 `%LOCALAPPDATA%\Programs\minecraft-fake-player-manager`）。
2. 安装完成后可勾选「立即启动 mfpm」。
3. 首次启动先在「假人 / 服务器」填写 MC 服务器地址、版本与账号，再连接。
4. 「插件」页共 **8 个内置插件**（新增的「AI 伙伴」会在升级后自动启用一次）；`plugins\` 放第三方插件（股票交易助手等不随包提供），`resourcepacks\` 放资源包。
5. 假人进服后，点「🕹️ 3D 视图」即可用第一人称看它周围的世界并直接操控（详见第七章）。
6. 关闭窗口默认缩到系统托盘，右键托盘图标可真正退出。

> 若启动报缺少 `VCRUNTIME140.dll / MSVCP140.dll`，请先安装
> **Microsoft Visual C++ 2015–2022 运行库 (x64)**（安装包目录内 `resources\vc_redist_说明.txt` 有说明）。

### 2) 从源码运行
```bash
# Linux / macOS / WSL / Termux / Git Bash
sh install-deps.sh
npm run electron          # 桌面窗口；或 npm start 仅启后端（http://localhost:3000）

# Windows PowerShell
powershell -ExecutionPolicy Bypass -File .\install-deps.ps1
npm run electron        # 或 npm run dist:win 打包 Windows 安装包
```

`install-deps.sh` 会自动识别系统（Debian/Fedora/Arch/macOS/Termux/WSL/Git-Bash），检查 Node ≥18，
缺失时给出安装指引（加 `--install-node` 可尝试自动安装），然后执行 `npm ci` 或 `npm install`。

---

## 三、安装后的目录结构 / Installed layout

```
<安装目录>/
├── mfpm.exe              主程序
├── resources/app.asar    内置程序与插件
├── plugins/              第三方插件目录（.js，可热插拔）
├── resourcepacks/        资源包目录（解包后的文件夹）
├── README.txt            中英文基础操作提示
└── uninstall.exe         卸载器
```

- **plugins/**：放入导出 `{ id, name, version, register(ctx) }` 的 `.js` 插件即可被加载；内置插件已打包在程序内，无需复制到这里。
- **resourcepacks/**：放入解包后的资源包文件夹（含 `assets\` 与 `pack.mcmeta`），启动时索引用于地图/图标。
- 程序会**优先使用安装目录同级的 `plugins/`、`resourcepacks/`**（可移植布局），不存在时回退到用户数据目录。

---

## 四、插件一览 / Plugins

所有插件面板均支持**中文 / English 双语**（`data-t` + i18n 框架自动切换）。

| 插件 ID | 名称（中 / 英） | 说明 |
|---------|----------------|------|
| `fakeplayer` | 假人管理 / Fake Player Manager | 多假人生成、连接、跟随、背包与命令下发（核心）。 |
| `baritone` | 寻路 / Baritone | 自动寻路、路径规划与移动控制。 |
| `litematica` | 原理图 / Litematica | 原理图投影、方块放置辅助。 |
| `xpfarm` | 刷经验 / XP Farm | 面向指定生物选项自动攻击刷经验。 |
| `autoname` | 自动命名 / Auto Name | 按 Excel/TXT 列表，自动开铁砧、放入物品、改名、取下/丢出。 |
| `lodestone` | 磁石指南针 / Lodestone | 扫描附近磁石与告示牌，自动绑定未绑定指南针并丢出已绑定的。 |
| `mcassistant` | AI 伙伴 · 红石/建筑/聊天助理 / AI Companion | 拟人化聊天陪聊、组件式蓝图建造、红石电路辅助；多接口 API 与可选 DeepSeek 网页版双通道，共用滚动摘要上下文记忆（详见第五章）。 |
| `elytra` | 鞘翅寻路 / Elytra Pathfinder | **本次新增 v2.0.0**，对标 `j333hhh/elytra-pathfinder` Fabric 模组：种子地形预测、粗网格 A* 绕山寻路、前瞻转向、碰撞探测重规划、火箭节省/补货、紧急降落；原生假人驱动、不依赖 carpet。命令 `#elytra go/stop/reset/status/seed/predict`，兼容旧 `#fly`。详见下方说明。 |

> **鞘翅寻路 `elytra` v2.0.0（对标 elytra-pathfinder 模组）**：把客户端模组的完整飞行能力移植到原生 mineflayer 假人——
> 粗网格 **A\* 绕山**（地形高度惩罚 + 未加载区惩罚，超 `maxAStarDistance` 自动降级线性规划）、**种子地形预测**
> （未加载区块用带种子的确定性噪声推算视野外航线）、**前瞻转向**（瞄准前方第 N 个航点，高速切弯）、
> **碰撞探测重规划**（沿航向探地形，受阻抬头并重算）、**火箭管理**（节省模式 / 间隔 / 上限 / 背包自动补货）、
> **紧急降落**（耐久或火箭不足时搜索净空安全点）、原地起跳起飞、到达自动降落。状态机
> `IDLE→TAKEOFF→CLIMB→CRUISE→LANDING/EMERGENCY_LANDING→DONE` 与模组一致；面板 6 分组（飞行 / 路径规划 /
> 种子预测 / 火箭与转向 / 起飞降落与安全 / 命令帮助）。聊天命令：`#elytra go <x> <z> [y]`、`#elytra stop`、
> `#elytra reset`、`#elytra status`、`#elytra seed <long>`、`#elytra predict on|off`，兼容 `#fly [y]` / `#flyto x z [y]` / `#flystop`。
> **诚实边界**：JS 侧没有 MC 1.21 噪声生成器，种子预测为近似地形；已加载区块一律用真实高度图，不保证逐格与服务端一致。

> **股票交易助手不随包分发 / Not bundled.** 该插件（`llstock.js` 或 `bubbo-stock.js`）针对 bubbo.top
> 「金币股市」提供实时行情、AI 分析、定时买卖与半自动/全自动交易。需要时把 `.js` 文件放进安装目录的
> `plugins\`，重启管理器或点「重载」，再在插件页「启用」即可，用法与其它第三方插件一致。
>
> The stock trading assistant ships separately. Drop its `.js` file into `plugins\`, then reload the
> Plugins page and enable it.

---

## 五、AI 能力 / AI capabilities

管理器主程序**仍不直接调用任何 AI 服务**，也不内置模型配置。AI 能力由**内置插件 `mcassistant`
（AI 伙伴 · 红石/建筑/聊天助理）**自带：API Key、提示词、模型、请求参数与记忆都在该插件面板里维护，
与主程序解耦。股票交易助手依然是**可选第三方插件、不随包分发**，与本插件互不依赖。

The manager core still makes **no** AI calls. AI features are provided by the built-in `mcassistant`
plugin, configured entirely from its own panel. The stock trading assistant remains a separate,
unbundled third-party plugin.

### 打开与配置

插件页找到「AI 伙伴 · 红石/建筑/聊天助理」→ 点「打开面板」，共 5 个子页：
**对话**（手动提问 / 查看状态）、**配置**（触发方式、拟人、护栏、记忆）、**接口**（API 列表增删改、
上移下移、测这条、清空冷却）、**记忆**（查看 / 清空长期事实与交接摘要）、**日志**（调用轨迹与降级原因）。

### 双通道 AI 后端

| 通道 | 说明 |
|------|------|
| **多接口 API**（默认） | OpenAI 兼容格式，内置 DeepSeek / OpenRouter / 智谱 / 通义 / 月之暗面 / Anthropic / Ollama 等预设，也可自定义 `baseURL` + 模型 + Key。按优先级列表逐个尝试：401/403/400 等**直接切下一条**，429/5xx/超时**在本条重试**，DNS 断网**直接停止**；带单接口冷却、全局总超时与逐条调用日志。配置写法与股票助手 `llstock.js` 基本一致。 |
| **DeepSeek 网页版**（可选，默认关闭） | 通过 Electron 隐藏窗口操作 `chat.deepseek.com`，**免 API Key**、需先在隐藏窗口里手动登录（登录态按独立 partition 持久化）。面板提供「打开登录窗口 / 检测登录 / 关闭窗口」以及输入框、发送、回复节点、新对话等**可配置选择器**。网页超时、未登录、无回复或页面改版 → **自动降级到 API 通道**，对话不中断。仅 `npm run electron` 桌面模式可用；纯 `npm start` 只走 API。 |

> ⚠️ 网页版自动化**可能违反 DeepSeek 用户协议**并带来账号限制风险，请自行评估、仅限个人低频使用；
> 页面改版后需手工更新选择器，不承诺 100% 可用。「接口」页测速与「日志」页可随时确认当前实际走的是哪条通道。

### 上下文记忆（解决网页版 Length limit）

两个通道**共用同一份记忆**，落在用户数据目录 `memory/<假人名>.json`，重启可续接：

- **分层**：短期对话 + 长期事实 `facts`（玩家偏好、建造原点、材料清单、已确认设计）+ 交接摘要 `summary`；
- **滚动摘要**：按中文保守估算 token，达到 `contextLimit × rollover`（默认 32000 × 0.9）时，
  让模型产出固定四段【目标】【已确认事实】【待办】【约束】的交接摘要（<400 字），
  然后**自动开新对话**并把摘要作为首条注入；API 通道则把「摘要 + 本轮」拼成 `messages[]`；
- **效果**：DeepSeek 网页版不会因为单次会话越聊越长而撞 Length limit，
  从网页降级到 API 时上下文也**不会丢**。面板「记忆」页可查看与清空。

### 它能做什么 / 不能做什么

假人在服内接收聊天指令（默认只响应 **@假人名 / 私聊 / 可配前缀**，不对全服广播乱回），
LLM 只输出严格 JSON 意图：`chat | build | redstone | query | stop`。

- **聊天**：拟人化分句回复，按句长加打字延迟；等 AI 时张望、挥手、换快捷栏、短跳，空闲时按作息降频。
- **建筑 / 红石**：LLM **不吐逐块序列**，只吐组件式蓝图（墙 / 平台 / 柱子 / 框架，或红石粉 / 中继器 /
  比较器 / 拉杆等中文别名 + 朝向 / 档位）。插件展开成方块队列、用 `minecraft-data` 校验方块名、
  按「线 → 中继器 → 拉杆」顺序逐块放置，缺料只提示不强放。
- **护栏**：单次 ≤512 块、坐标距假人 ≤32 格、高度受限；放方块前**先复述方案等玩家回「确认」**；
  两次建造间隔与每小时次数限流；回复过滤 `/ # @ op tp gamemode execute` 等命令样式；
  意图不在白名单一律降级为纯聊天，**LLM 永远不能直接下达 bot 指令**。

> 受「当玩家」框架本身的能力边界约束，本插件**不做**自主生存、打怪、挖矿循环，
> 也**不支持自由形态的复杂建筑**——只做组件式蓝图搭建。这是刻意收窄，不是缺陷。

### 与参照项目的关系

设计上借鉴 Player2NPC（聊天栏自然语言下指令的具身伙伴）与 PlayerEngine（把「当玩家」抽象成
物品栏 / 方块交互 / 寻路 / 任务系统）的分层，以及 `mc_aiplayer`（LLM 选意图 → Goal 定完成条件 →
确定性状态机执行 + 安全网）与 `EAgent`（网页版自动化）的思路；**未引入这些项目的任何代码**，
网页通道的上下文滚动摘要是为解决 EAgent 类方案缺少记忆、会撞 Length limit 而补写的。

---

## 六、模组编译 / Mod compilation（`mod.7z`）

`mod.7z` 内含**模组源码 + 已编译 jar**（放在 `compiled/` 目录，开箱即用），同时保留完整源码供自行编译。

### 随包提供的已编译 jar

| 模组 | 加载器 / 版本 | jar |
|------|--------------|-----|
| 行为录制 rec | Fabric 1.20.1 / 1.20.4 / 1.20.6 / 1.21.1 / 1.21.4 / 1.21.5 / 1.21.8 / 1.21.11（8 个） | `compiled/rec-fabric/` |
| 行为录制 rec | NeoForge 1.21.11 | `compiled/rec-neoforge/` |
| 行为录制 rec | common 共享核心 | `compiled/rec-common/` |
| 假人增强 fakeplayer | Fabric 1.20.1（服务端 carpet 扩展） | `compiled/fakeplayer/` |

把对应版本的 jar 放进客户端 / 服务端的 `mods/` 目录即可。**fpui（游戏内 UI）未能随包提供编译产物**：
它的源码依赖 Minecraft 1.21.11 客户端类，打包环境里该类不可用，需在真实机器上自行编译（见下）。

### 自行编译

需要 **JDK 21**（forge1201 额外需要 JDK 17）+ **Gradle 9.8+**（forge1201 用自带的 `gradlew` → Gradle 8.14.3）：

```bash
cd mod.7z 解压目录
sh mfpm-setup.sh --mods          # 自动检查环境 → 逐 loader 执行 gradle build
# 或手动某个子工程：
cd mods/rec/fabric && gradle build
cd mods/rec/forge1201 && ./gradlew build    # ForgeGradle 6 需 Gradle 8.x，用自带 wrapper
```

- `mods/rec/`：行为录制 MCREC（common + fabric/forge1201/neoforge 适配）
- `mods/fpui/`：游戏内假人管理器客户端 UI（Fabric 1.21.11）
- `mods/fakeplayer/`：carpet 假人增强（服务端扩展）

编译结果汇总、环境说明与逐工程日志索引见 `mod.7z` 内 `README.md` 的「编译结果」一节。

---

## 七、假人 3D 视图 / First-person 3D view（本次新增）

管理器新增第 3 个主栏目 **「🕹️ 3D 视图」**，用假人自己的眼睛看服务器：渲染的是 `bot.world` 里
**真实加载的区块**与**周围的玩家 / 生物 / 掉落物**，不是本地生成的假地形。

### 打开方式

1. 在左侧选中一个已进服的假人；
2. 点顶部「🕹️ 3D 视图」；
3. 点一下画面锁定鼠标（浏览器会提示指针锁定），即可操控。点「重新载入」可强制重扫区块。
4. 切到别的栏目时会自动**释放指针锁、松开所有按键并停止推流**，假人不会自己一直往前走。

> 需要有 **WebGL2**（Chrome / Edge / Firefox 近几年的版本 + 开启硬件加速）。
> 假人后进服也没关系：页面每 3 秒自动重连，进服后画面自己就出现。

### 操作映射（全部回写到真实假人）

| 操作 | 键位 / 鼠标 | 映射到 mineflayer |
|------|-------------|-------------------|
| 移动 / 跳跃 / 潜行 / 疾跑 | `W A S D` 或 `↑ ← ↓ →` / `空格` / `Shift` / `Ctrl`、双击前进键 | `setControlState` |
| 转视角 | 鼠标移动 | `bot.look(yaw, pitch)` |
| 挖掘 / 攻击 | 按住左键 | `bot.dig(block)` / `bot.attack(entity)`，松开 `stopDigging()` |
| 放置 / 使用 / 开门 / 开箱 | 右键 | `placeBlock` / `activateBlock` / `useOn` |
| 取方块 | 中键 | 自动切到快捷栏里同名物品 |
| 切换快捷栏 | 滚轮、`1`~`9` | `setQuickBarSlot` |
| 丢弃物品 | `Q`（`Ctrl+Q` 丢整组） | `toss` / `tossStack` |
| 物品栏 | `E` | 订阅背包快照，点击槽位走原生 `click-window` 协议 |
| 聊天 / 命令 | `T` / `/` | `bot.chat(text)` |
| 视角切换 | `F5`（第一人称 / 背后 / 正面） | 本地渲染 |
| 调试 / 隐藏界面 | `F3` / `F1` | 本地渲染 |
| 重扫区块 | `R` | 请求服务端重发周边区块 |
| 释放鼠标 | `Esc` | 退出指针锁定 |

准星会实时显示目标方块名与坐标；第一人称 HUD 显示生命、饥饿、等级、快捷栏与手持物品；
周围实体带名字标签，玩家用 Steve 模型、常见生物用对应模型，掉落物画成旋转的小方块。

### 按键绑定 / 画质档位 / 移动端（本次新增）

**改键**：主界面「设置 → 🎮 3D 与按键」里可给每个动作重新绑定按键，**方向键、字母、数字、F 键、
鼠标左右中三键**都支持；前进/后退/左右可绑定多个键（按住 `Ctrl` 点按钮追加）。默认已把
`↑↓←→` 与 `WASD` 同时映射到移动，鼠标三键分别对应挖掘/放置/取物。设置保存在本浏览器
`localStorage`，3D 视图打开时改动即刻生效。所有键位仍**只映射到假人操作**，不触发浏览器或页面行为。

**画质两档**：同页可切「高 / 流畅」。
- **高**（默认，桌面）：原画面，分辨率 100%、视距 6 区块、开启云与云层深度预绘制、实体 72 格 / 上限 160。
- **流畅**（弱机 / 手机）：分辨率 75%、视距 4 区块、关云、实体 56 格 / 上限 96 且推送降到约 7Hz、
  帧率限制 30FPS、网格化预算 9ms→5ms、区块卸载更积极、HUD 文字降频到 10Hz。
  3D 视图右上角「画质」按钮也可随时切换，不必回设置页。

这些优化**不改服务器协议**：`fp3d-*` 事件名与字段结构完全不变，老版本缓存也不受影响。
地形本身已做面剔除 + 区块视锥剔除 + section 级合批，本轮收益主要来自分辨率、视距、实体数量与帧率。

**移动端**（自动检测触屏才显示，桌面端完全无感）：进入 3D 栏后——
- **左半屏摇杆**：前后左右移动（8 向布尔映射到假人移动，不是无级变速）；
- **右半屏滑动**：转视角（等价于鼠标移动）；
- **屏幕按钮**：跳 / 潜 / 挖 / 用 / 丢 / 背包，另有聊天 / 视角 / 画质；底部一排 `1`~`9` 切快捷栏；
- 触屏设备不申请指针锁，切假人或离开 3D 栏时自动松开全部按键，假人不会自己一直走。
  手机浏览器访问管理器网页即可用；流畅画质在手机上更省电。

### 工作方式与流量

- **服务器权威**：世界、位置、视角、生命、背包、实体全部由后端推送，浏览器不做物理、
  不做地形生成、不跑生物 AI、不写存档 —— 本地画面永远跟服务器一致，不会出现"看起来挖了其实没挖"。
- **按需订阅**：只有打开 3D 栏才推区块 / 状态 / 实体；没打开时后端几乎零开销。
- **分帧加载**：区块按距离由近到远分批发，每帧最多扫描 12ms，不会卡住假人本身的网络循环；
  方块数据用「调色板 + 游程编码」压缩，成片的空气 / 石头几乎不占带宽。
- **增量刷新**：跨区块只补新区块；挖掘、放置、服务端方块更新会只重发受影响的区块。
- 状态与实体 10Hz，坐标在前端做插值，画面是流畅的。
- 坐标窗口覆盖服务器 `y ∈ [-64, 191]`（主世界、下界、末地的常规地形都在其中）；
  超出窗口的极高空建筑不渲染。服务器上的方块名会映射到渲染层的精简方块表，
  未收录的方块按材质近似显示（不会变成空气导致地面穿孔）。

### 开源来源与素材许可 / Attribution

3D 渲染层来自开源项目 **[X1aoZhe/OpusMC](https://github.com/X1aoZhe/OpusMC)**
（浏览器内运行的 Minecraft 复刻，纯 JavaScript + WebGL2，**源码 MIT**）。
本包只取用了它的渲染必需模块（`assets / util / blocks / world / mesher / render`），
并另写 `view3d.js` 适配层接管输入与数据；**没有**引入 OpusMC 的单机世界生成、物理、
生物 AI、合成、成就与存档系统。

本包**不再使用** OpusMC 仓库自带的贴图。3D 视图的贴图改由随包提供的
`textures/texture_filtered.7z` 生成（见下面「更换材质」）。这个资源包已经做过筛选与优化：
删掉 34 个调试 / 命令方块贴图，把门、活板门、栅栏、轨道、脚手架等 68 个「不完整方块」贴图
俯视化，更适合只画立方体的简化渲染器。

> ⚠️ 这些贴图本质上仍来自 Minecraft 资源包，版权归 **Mojang Studios / Microsoft** 所有，
> **不适用 MIT 许可**，仅供学习 / 自用；如需公开分发或商用，请替换为自有素材或取得相应授权。
> 管理器本身与 `mod.7z` 里的模组源码不含这些贴图之外的第三方专有素材。

### 实测情况

已在 Paper 1.21.11（ViaVersion 多协议）生存服上用真实假人账号联调：进服后服务器加载 49 个区块列，
约 2000 个 16×16×16 section 分批推给浏览器，方块名、光照、坐标、生命 / 饥饿 / 经验等级 / 快捷栏
均按服务器真实值渲染；登录点的环形水流、平滑石头地面、火把、酿造台、箱子等结构都能正确显示。

### 更换材质 / Replacing the textures

材质源文件与重建工具都在**源码包**里：

| 文件 | 作用 |
|------|------|
| `textures/texture_filtered.7z` | 当前使用的材质包（3212 个文件，含 `changes.txt` 筛选说明） |
| `tools/assets_map.json` | `assets.js` 里 101 张 UI / 实体图 → 资源包路径映射 |
| `tools/build_assets_from_pack.py` | 重建脚本（Python 3 + Pillow；传 `.7z` 时还需命令行 7z） |

在 `source_build/` 目录下执行：

```bash
python3 tools/build_assets_from_pack.py                     # 用默认材质包重建
python3 tools/build_assets_from_pack.py --pack 新材质.7z     # 换成别的资源包
node scripts/gen-vfs.js                                    # 打包态必须重生成资源内存表
```

脚本**保持 `ASSETS.tiles`（376 个索引）、`anims`、`count`（502 层）和 `images` 的键完全不变**，
只替换像素，所以 `blocks.js` / `mesher.js` 不用改，不会出现贴图错位。当前覆盖率：
**311/376 个贴图、437/502 个 strip 层、95/101 张 UI / 生物图**。材质包里没有的
65 层（主要是粒子贴图、床部件）与 6 张图（`colormap/` 与 `misc/` 类）保留原 `assets.js`
对应槽位，不影响渲染。改完记得重新打包 asar / exe。

### 源码位置

| 文件 | 作用 |
|------|------|
| `server.js` | 挂接 `World3D.attach(io, bots)` |
| `lib/world3d.js` | 区块读区 / RLE 编码 / 状态与实体推送 / 交互映射 |
| `public/index.html` | 新栏目、iframe 生命周期、假人切换同步 |
| `public/opusmc/index.html`、`view3d.js`、`view3d.css` | 渲染页、适配层、界面样式 |
| `public/opusmc/blockmap.js` | 服务器方块名 → 渲染层方块 ID 的别名 / 近似表 |
| `public/opusmc/js/*` | OpusMC 渲染模块（其中 `assets.js` 已用随包材质重建） |
| `tools/build_assets_from_pack.py`、`tools/assets_map.json` | 材质重建工具与贴图路径映射 |
| `textures/texture_filtered.7z` | 当前 3D 视图使用的材质源文件 |
| `scripts/gen-vfs.js` | 重新生成打包态静态资源内存表 `public-vfs.js` |

---

## 八、3.0.0 主要变更 / What's new in 3.0.0

### 本次增量：管理器界面修复

> 股票交易助手的定时下单、Agent 分析等能力仍独立维护，**不随本包分发**；本包新增的
> 「AI 伙伴」是内置插件 `mcassistant`（详见第五章），与股票助手互不依赖。

**一、玩家头颅不再显示成木板**

根因是缺贴图时的替身表里写着 `player_head → oak_planks`。现在改为：

1. 从 `minecraft:profile`（1.20.5+ 组件）或 `SkullOwner.Properties.textures`（旧 NBT）里取出
   base64，解码后拿 `textures.SKIN.url`，直接显示玩家真实皮肤；
2. 拿不到皮肤（离线服 / NBT 缺失）时，本地生成一个**像素风头颅图标**（按材质分色：
   玩家肤色、骷髅灰白、僵尸绿、苦力怕亮绿、凋灵黑灰），不再退成木板；
3. 远程皮肤加载失败（离线 / 被墙）时，前端自动换成本地图标，不会退成空白或文字。

**二、箱子 / 容器只有 8 格宽**

`.mc-grid` 原本是 `repeat(9, minmax(34px, 42px))`。窄屏下 9 列总宽超过可视宽度，
第 9 列被挤出屏幕——看上去就是「只有 8 格」。改为 `repeat(9, minmax(0, 40px))`：

- 列宽可以收缩到 0，9 列永远完整；
- 大屏仍有 40px 上限，不会糊；
- 实测 360 / 414 / 768 / 1280 四种宽度下，9 列全部可见，无横向溢出。

**三、物品改成「先看后选」**

- 第一次点击有物品的格子：**不下单、不拿起**，只在鼠标旁显示「名称 + 类型（物品 id）+ 数量/耐久」，
  浮窗停留 **10 秒**，带倒计时进度条。
- 10 秒内再点**同一个格子**，才真正执行这次点击（拿起 / 放下 / 转移 / 切主手）。
- 点别的格子会把浮窗切过去并重新计时；10 秒内没再点就自动消失。
- 空槽不拦截——放下物品本来就需要一次点击，没必要点两下。

**四、修掉「幽灵手持物品」**

现象：点一下把物品「拿到手上」，服务端其实已经收回了，但物品图标一直跟着鼠标，
还浮在别的页面上层。修了三处：

1. 光标快照改为**每次实时读** `currentWindow.selectedItem`，不再依赖点击回调里的缓存；
2. 点击后先等 90ms 再读（服务端确认包是异步的），320ms 后再校正一次；
3. 新增 400ms 的**光标校准定时器**：缓存与真实值不一致就立刻推给前端，最多 400ms 自动消失；
4. 前端在「切子页 / 关容器 / 收到 container-close」时主动清光标。

### 其它变更 / Other changes

1. **移除 Linux 版本**：仅保留 Windows x64（安装包形式）。
2. **Windows 改为安装包**：`mfpm-setup.exe`（NSIS），中英双语、可选目录、自动解压 `plugins\` / `resourcepacks\`、快捷方式与卸载器、完成页含基础操作提示。
3. **统一更名**：项目名 `minecraft-fake-player-manager`，文件名简写 `mfpm.*`，版本 `3.0.0`；数据目录 `.mfpm`、端口发现文件 `mfpm.port`。
4. **启动提速**：贴图索引（解 2 个内置资源包、索引近 8000 项）从同步启动改为 **listen 之后后台构建**，窗口更早出现（首屏个别图标晚到约 1 秒）。
5. **取消启动提示**：移除命令行内的「资源包加载提示」与「插件加载提示」，启动更安静。
6. **插件中英适配**：全部 **8 个**内置插件面板均具备完整中文 / English i18n。
7. **AI 能力由内置插件提供**：主程序仍不直接调用任何 AI 服务；新增的内置 `mcassistant` 自带
   双通道 AI（多接口 API + 可选 DeepSeek 网页版）、滚动摘要上下文记忆与建造 / 聊天护栏，
   配置全部在该插件面板内。股票交易助手仍是不随包分发的可选插件。
8. **`mod.7z`**：模组源码包（原 zip 改为 7z），含编译脚本 `mfpm-setup.sh`、编译命令与 `README.md`。
9. **源码包**：新增跨环境依赖安装脚本 `install-deps.sh`（+ Windows `install-deps.ps1`）。
10. **新增第 7 个内置插件「AI 伙伴」**：`mcassistant` 作为红石 / 建筑 / 聊天助理，随安装包与源码包
    一起分发、首次启动自动启用；老用户升级时只补启用这个新插件，**不会把以前手动停用的插件重新打开**，
    手动停用后重启也不会再次自动启用。详见第五章。

---

## 九、常见问题 / FAQ

- **启动闪退 / 提示缺少 dll**：安装 Microsoft Visual C++ 2015–2022 运行库 (x64)。
- **端口被占用**：程序自动顺延端口，无需处理；Mod 通过 `mfpm.port` 发现管理器。
- **关闭窗口后程序还在**：默认缩到系统托盘，右键托盘图标「退出」才真正关闭。
- **bubbo.top 登录被拦**：「登录数据异常，请等待登录结束」多为安全插件限流，稍等或换网络/设备重试。
- **杀软误报**：安装包/主程序为自编译，如被拦截请添加信任。
- **以前装过带股票插件的旧版**：新版不再内置该插件，但旧安装目录里的 `plugins\bubbo-stock.js`
  不会被自动删除。请手动删掉该文件（或在插件页「停用」），否则它会继续加载。
- **插件页看不到股票插件**：本包不包含该插件，把 `llstock.js` 之类的文件放进 `plugins\` 后点「重载」即可。
- **AI 伙伴不回话**：先确认插件已启用、假人已真正进服；默认只响应 `@假人名`、私聊或面板里配置的前缀，
  全服广播不会触发。再到「接口」页点「测这条」确认 Key / 网络可用，或看「日志」页的降级原因。
- **AI 伙伴一直没反应 / 网页通道卡住**：网页通道需先在面板「打开登录窗口」里手动登录
  `chat.deepseek.com`；未登录、页面改版或超时会自动降级到 API。排查时建议先关掉网页通道只留 API。
  纯 `npm start`（无 Electron 窗口）时网页通道不可用。
- **DeepSeek 网页版提示「长度已达上限 / Length limit」**：插件会在接近 `contextLimit × 0.9` 时
  自动生成交接摘要并开新对话；若仍出现，可在「配置」里调小 `contextLimit`，或到「记忆」页清空后重试。
- **AI 伙伴搭出来的东西不对 / 想撤**：放方块前会先复述方案并等待「确认」，回「取消」即可放弃；
  单次上限 512 块、距假人 ≤32 格。它只支持组件式蓝图（平台 / 墙 / 柱子 / 红石元件），
  复杂自由建筑与自主生存不在范围内。
- **升级后插件启用状态被改了**：只有新增的「AI 伙伴」会被自动启用一次，其余 6 个保持原状；
  手动停用「AI 伙伴」后重启不会再自动打开。
- **3D 视图一片黑 / 提示 WebGL2 不可用**：换 Chrome / Edge / Firefox 新版本，确认浏览器设置里
  「使用硬件加速」已开启；远程桌面 / 虚拟机 / 关闭 GPU 的环境可能没有 WebGL2。
- **3D 视图一直显示「假人不在线」**：先让假人真正进服（不是"已创建"）；页面每 3 秒自动重连，
  进服后会自动出画面，也可以点「重新载入」。
- **3D 视图里地形载入慢 / 有空洞**：首次进入要按距离分批扫区块，等几秒即可；
  按 `R` 或点「重新载入」可强制重扫。有些服务器方块名不在精简方块表里，会按材质近似显示。
- **3D 栏里按了键，切走后假人还在走**：正常不会 —— 切栏目时会自动松开全部按键并停止推流；
  若仍发生，切回 3D 栏再按一次对应键松开即可。
- **进服后画面直接对着地面 / 天空，看不到四周**：有些服务器的登录点会把玩家视角设成垂直俯视
  （实测过的生存服就是 -90° 俯视）。3D 视图忠实还原服务器下发的视角，不是渲染故障：
  按 `F5` 切第三人称即可看到脚下与四周，或点击画面锁定鼠标后移动鼠标把视角抬平。
- **3D 视图里看不到生物**：只绘制假人周围 72 格内服务器实际推送的实体；身边没有玩家 / 怪物 /
  掉落物时自然就是空的。渲染层已验证僵尸、苦力怕、牛、其他玩家、掉落物的模型与名字标签。
- **改了 `public/` 下的文件但安装包里没生效**：打包态资源来自内存表 `public-vfs.js`，
  改完要跑一次 `node scripts/gen-vfs.js` 再重新打包 asar。
- **想换 3D 视图的材质**：源码包里有 `tools/build_assets_from_pack.py` 和
  `textures/texture_filtered.7z`，重建 `assets.js` 后再跑 `node scripts/gen-vfs.js` 并重新打包；
  详见第七章「更换材质」。材质包本身也可以直接换成任意标准 MC 资源包。

---

## 十、模组服分析与文件选择 / Modded servers & file pickers（本次新增）

### 1. 模组服支持

设置页新增 **🧩 模组服** 卡片，做三件事：

| 能力 | 说明 |
|------|------|
| 自动解压 mod | 选择 `.jar` 后由 `lib/modscan.js` 在内存里解压，读取 `fabric.mod.json` / `mods.toml` / `neoforge.mods.toml` / `mcmod.info` 拿到 mod id、版本、加载器、MC 版本和依赖；再从 class 常量池里扫出形如 `mymod:channel` 的通道名。**只保存分析结论，不保存原 jar**。 |
| FML 握手 | 开启「模组服模式」后，新假人连接时 `lib/modnet.js` 接管 `login_plugin_request`：现代 Forge/NeoForge（1.13+）走 `fml:loginwrapper` → `fml:handshake`，回 `ModListReply`（默认回显服务端 mod 列表，1.16+ 只校验这部分）与 Ack；旧版 Forge（≤1.12.2）勾选「旧版 Forge」后走 `FML|HS` 状态机。 |
| 抓包 / 发包 | 记录 `custom_payload`、登录插件包，以及 mineflayer 解不了包时跳过的未知包（环形缓冲 600 条），可在面板里查看方向/通道/十六进制预览，按通道注入 payload，或回放抓到的包。 |

> **边界**：这是通用框架，不会自动逆向每个模组的私有协议字段。要真正“像装了 mod 的客户端”，
> 你需要按抓包结果自己构造十六进制数据。Fabric 服通常不需要握手，开启与否都能连；
> 部分校验严格的服仍可能拒绝——那属于服务端反作弊策略，本工具不绕过。

相关文件：`lib/modscan.js`、`lib/modnet.js`、`server.js` 的 `/api/mods*` 与 `/api/modnet/*`、`preload.js`。
配置保存在用户目录 `modnet-profile.json`，分析结果在 `mods/index.json`。

### 2. 所有“添加文件”改成点击显示区

桌面端点击下面的显示区会直接打开**系统文件选择器**（不需要先点“选择文件”再点“导入”）：

- 设置 → 资源包 → 资源包选择区 / “已导入”列表
- 插件 → 插件选择区（`.js`，导入后默认关闭，需手动启用；坏语法文件会被拒绝）
- 行为 → 录制管理器 → 录制文件选择区 / 导入按钮（支持多选）
- 设置 → 模组服 → jar 选择区

浏览器访问时自动退化成隐藏 `input[type=file]`，行为一致。实现是 `preload.js` 暴露的
`mfpmFile.openFiles` / `mfpmFile.readFiles` 两个最小 IPC，渲染进程始终拿不到 `fs`。

---

## 十一、免责声明 / Disclaimer

本项目仅供学习与自用。使用自动化工具可能违反目标服务器的规则，请自行评估风险并遵守服务器条款。
Minecraft 及相关素材版权归 Mojang Studios / Microsoft 及各资源包作者所有。
3D 视图的渲染代码来自 X1aoZhe/OpusMC（MIT）；贴图现由随包 `textures/texture_filtered.7z`
重建提供（源自 Minecraft 资源包，不适用 MIT），详见第七章「开源来源与素材许可」与「更换材质」。
AI 输出仅供参考，不构成投资建议。可选的「DeepSeek 网页版」通道通过自动化操作第三方网页工作，
**可能违反该服务的用户协议并导致账号限制**，风险由使用者自行承担；该功能默认关闭，建议优先使用官方 API。
插件在游戏内执行的建造 / 聊天动作请先确认方案，使用自动化工具可能违反目标服务器规则。
