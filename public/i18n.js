/**
 * mfpm 双语支持（中文 / English）
 *
 * 设计上有个刻意的取舍：**词条以中文原文做 key**。
 * 这样所有现成的界面文案不用改一行就能被翻译 —— 切换语言时遍历 DOM 把文本节点
 * 换成译文即可；新写的代码也照常写中文。
 *
 * 翻译分两级：
 *  1. 精确匹配：整段文本能在词典里查到就直接替换（按钮、标签、整句提示）
 *  2. 短语替换：只有 ≥4 个汉字的词条才参与，并按长度从长到短替换。
 *     短词不参与是为了避免把句子翻成「半中半英」，那种比不翻译还难受。
 *
 * 聊天内容是玩家说的话，绝不能被翻译 —— 那些节点会带 data-noi18n 跳过。
 */

(function (global) {
    'use strict';

    const KEY = 'mfpm_lang';

    /* ============ 词典：界面文案 ============ */
    const UI = {
        /* 顶栏 / 全局 */
        'MC 假人管理器': 'MC Bot Console',
        '多假人 · 地图+背包': 'Multi-bot · Map + Inventory',
        '＋ 新建假人': '＋ New Bot',
        '还没有假人，点右上角「＋ 新建假人」创建第一个': 'No bots yet — tap「＋ New Bot」in the top right to create the first one',
        '还没有假人，点「＋ 新建假人」创建第一个': 'No bots yet — tap「＋ New Bot」to create the first one',
        '＋ 新建假人':'＋ New Bot',
        '🕘 从历史记录创建': '🕘 Create from history',
        '一键创建': 'Create now',
        '打开表单': 'Open form',
        '还没有创建历史。先新建一次假人，之后就能一键重建了。':
            'No creation history yet. Create a bot once and you can rebuild it in one click afterwards.',

        /* 省电 / 省流量 */
        '省电/省流量': 'Power/Data saver',
        '🔋 省电 / 省流量模式': '🔋 Power / Data saver',
        '← 返回控制台': '← Back to console',
        '← 返回原始状态': '← Back to normal',
        '界面上的数据推送已全部停掉，只保留假人在线与视距加载': 'All UI data streams are off — bots stay online and render-distance loading continues',
        '已经关掉的东西': 'Turned off',
        '实时地图帧（地形 / 实体雷达 / 方块层自动重扫）': 'Live map frames (terrain / entity radar / auto rescan)',
        '聊天与系统日志流、Title / 动作栏浮层': 'Chat & system log stream, title / actionbar overlay',
        '背包与容器同步、插件的进度/路径推送': 'Inventory & container sync, plugin progress/path push',
        '仍然在跑': 'Still running',
        '假人与 MC 服务器的连接（掉线会照常自动重连）': 'Bot ↔ MC server connection (auto reconnect still works)',
        '已保存的行为规则 / 自动登录 / 进服命令': 'Saved behavior rules / auto login / join commands',

        /* 语言 / AI */
        '界面语言：中文': 'Interface language: Chinese',
        'Interface language: English': 'Interface language: English',
        'AI 制作': 'Made with AI',
        '本项目由 AI 制作 · This project is made with AI': 'Made with AI · 本项目由 AI 制作',
        '支持离线 / 正版 / 第三方登录、进服命令、自动登录、命令 Tab 补全、实时地图（俯视/侧视 20FPS）、MC 式背包操作、箱子界面、Title/动作栏浮层。手机与电脑均可使用。':
            'Offline / premium / third-party login, join commands, auto login, tab completion, live map (top & side view @20FPS), MC-style inventory, chest UI, title/actionbar overlay. Works on desktop and mobile.',
        '在线': 'online',
        '离线': 'offline',
        '状态': 'Status',
        '发送': 'Send',
        '关闭': 'Close',
        '选择': 'Select',
        '菜单': 'Menu',
        '取消': 'Cancel',
        '确定': 'OK',
        '保存': 'Save',

        /* 子页签 —— 页签现在是「emoji + <span>文字</span>」，span 里是纯中文，
           所以这些不带 emoji 的短词条必须单独有一条，否则切到英文页签还是中文 */
        '控制台': 'Console',
        '地图': 'Map',
        '行为': 'Behavior',
        '插件': 'Plugins',
        '设置': 'Settings',
        '实体': 'Entity',
        '网格': 'Grid',
        '高度光影': 'Height shading',
        '假人状态': 'Bot status',
        '俯视': 'Top view',
        '侧视': 'Side view',
        '💬 控制台': '💬 Console',

        /* 设置页分区导航 —— 这些按钮是「emoji + 中文」一整串，没有单独 span，
           所以必须收录带 emoji 的完整原文，否则精确匹配会落空 */
        '🧩 插件': '🧩 Plugins',
        '🔄 连接': '🔄 Connection',
        '🔐 登录': '🔐 Login',
        '👁️ 视距': '👁️ View',
        '🖥️ 界面': '🖥️ UI',
        '🎨 资源包': '🎨 Pack',

        /* 短状态词 —— 只走精确匹配（<4 汉字不参与短语替换），不会误伤句子 */
        '连接': 'Connection',
        '登录': 'Login',
        '界面': 'Interface',
        '离线': 'offline',
        '连接中': 'connecting',
        '出错': 'error',
        '🗺️ 地图': '🗺️ Map',
        '⚙️ 设置': '⚙️ Settings',
        '🎯 行为': '🎯 Behavior',
        '🖥️ 控制台': '🖥️ Console',
        '👤 实体': '👤 Entity',
        '▦ 网格': '▦ Grid',
        '🌗 高度光影': '🌗 Height shading',
        '📊 假人状态': '📊 Bot status',
        '⛰️ 俯视': '⛰️ Top view',
        '📐 侧视': '📐 Side view',
        '重扫': 'Rescan',
        '扫描半径': 'Scan radius',
        '方块层自动重扫': 'Auto rescan block layer',
        '俯视 = 平面图 · 侧视 = 垂直切片': 'Top = flat map · Side = vertical slice',
        '进入此页自动扫描地形 · 实体层 20FPS 实时刷新': 'Auto-scans terrain on this page · entity layer refreshes at 20 FPS',
        '半径 32': 'Radius 32',
        '半径 48': 'Radius 48',
        '半径 64': 'Radius 64',
        '区块': 'chunk',
        '8 区块': '8 chunks',
        '渲染区块数量': 'Rendered chunks',
        '🧠 模拟距离': '🧠 Simulation distance',
        '👁️ 视距': '👁️ View distance',

        /* 地图工具栏 */
        '破坏': 'Break',
        '放置': 'Place',
        '寻路': 'Pathfind',
        '箱子': 'Chest',
        '容器': 'Container',
        '⛏️ 破坏模式：点击地图上的方块': '⛏️ Break mode: click a block on the map',
        '破坏：点击地图上的方块让假人去挖': 'Break: click a block to make the bot mine it',
        '🧱 放置模式：鼠标移动预览，点击放置': '🧱 Place mode: hover to preview, click to place',
        '放置：手持方块，点击地图放置（预览方框）': 'Place: hold a block, click the map to place it',
        '🧭 寻路模式：点击地图让假人走过去': '🧭 Pathfind mode: click the map to walk there',
        '寻路：点击地图让假人走过去': 'Pathfind: click the map to walk over',
        '📦 箱子模式：点击地图上的箱子打开': '📦 Chest mode: click a chest on the map',
        '打开箱子：点击地图上的箱子查看内容': 'Open chest: click a chest on the map to view contents',
        '✦附魔': '✦Enchanted',
        '§b无限镐 Σ': '§bInfinity Pickaxe Σ',
        '大力神镐': 'Hercules Pickaxe',
        '电动淘金盘': 'Electric Gold Pan',
        '橡木木板': 'Oak Planks',
        '打火石': 'Flint and Steel',

        /* 新建假人 */
        '🤖 新建假人': '🤖 New Bot',
        '游戏名 *': 'In-game name *',
        '假人游戏名（1-16 字符）': 'Bot name (1-16 chars)',
        '服务器地址 *': 'Server address *',
        '如 play.example.com 或 IP': 'e.g. play.example.com or an IP',
        '端口': 'Port',
        '游戏版本': 'Game version',
        '🔄 auto · 自动识别（推荐）': '🔄 auto · Auto detect (recommended)',
        '默认 · 直接用游戏名': 'Default · use bot name as-is',
        '账户登录方式': 'Login method',
        '🔓 离线': '🔓 Offline',
        '离线登录': 'Offline login',
        '🔑 正版': '🔑 Premium',
        '正版登录': 'Premium login',
        '正版': 'Premium',
        '🎨 第三方': '🎨 Third-party',
        '第三方登录': 'Third-party login',
        '第三方': 'Third-party',
        '皮肤站 API 地址（authlib-injector）': 'Skin-site API address (authlib-injector)',
        '皮肤站密码 *': 'Skin-site password *',
        '皮肤站密码不保存，请重新输入': 'Skin-site passwords are not stored, please re-enter',
        '这条是第三方登录，密码未保存，请填入后手动补上': 'This entry uses third-party login; the password was not saved, please fill it in',
        'LittleSkin 账户密码': 'LittleSkin account password',
        'LittleSkin 等皮肤站': 'LittleSkin and other skin sites',
        'AuthMe 密码': 'AuthMe password',
        '登录密码': 'Login password',
        '登录命令': 'Login command',
        '兼容：登录密码（旧版，可选）': 'Compatibility: login password (legacy, optional)',
        '只用命令模式可留空': 'Leave empty in command-only mode',
        '可留空': 'Optional',
        '如 /login 123456（或 /login {password}）': 'e.g. /login 123456 (or /login {password})',
        '🚀 创建并连接': '🚀 Create and connect',
        '🗑️ 删除假人': '🗑️ Delete bot',
        '🔄 重启假人': '🔄 Restart bot',
        '⏹️ 停止': '⏹️ Stop',
        '🔄 断线自动重连': '🔄 Auto reconnect',
        '🔄 连接管理': '🔄 Connection',
        '掉线后 5 秒自动重连': 'Auto reconnect 5s after disconnect',
        '掉线后 5 秒自动重连（含自动重新登录、进服命令）': 'Auto reconnect 5s after disconnect (incl. auto login and join commands)',
        '断线自动重连': 'Auto reconnect',
        '自动重连': 'Auto reconnect',
        '正在等待正版验证。': 'Waiting for Microsoft verification...',
        '创建后若弹出微软验证码，请在任意设备打开链接输入代码完成登录。登录凭证会缓存，下次免验证。':
            'If a Microsoft code appears, open the link on any device and enter the code. Credentials are cached, so next time is code-free.',
        '请在任意设备（手机/电脑）打开：': 'Open this URL on any device (phone / PC):',
        '输入以下代码：': 'Enter this code:',
        '输入代码并登录后，假人会自动继续连接，无需其他操作。': 'After entering the code and signing in, the bot connects automatically — nothing else needed.',
        '🔑 微软账户验证': '🔑 Microsoft verification',
        '微软账户设备码': 'Microsoft device code',

        /* 自动登录 / 进服命令 */
        '🔐 自动登录': '🔐 Auto login',
        '启用自动登录': 'Enable auto login',
        '自动登录': 'Auto login',
        '检测到"请输入 /login"类提示时自动发送命令（适配 AuthMe / 自定义登录系）':
            'When a "please /login" prompt is detected, send the command automatically (works with AuthMe and custom login systems)',
        '识别到登录提示时自动发送登录命令': 'Sends the login command once a login prompt is detected',
        '⌨️ 进服命令': '⌨️ Join commands',
        '🔁 进服命令': '🔁 Join commands',
        '命令列表（每行一条，如 /login 密码；/spawn 传送）': 'Command list (one per line, e.g. /login password; /spawn)',
        '/login 你的密码&#10;/kit daily': '/login your-password&#10;/kit daily',
        '/login 你的密码&#10;（登录密码也可以由自动登录识别提示后发送）': '/login your-password&#10;(or let auto login send it after detecting the prompt)',
        '进服后自动依次发送': 'Sent in order after joining',
        '（进服后自动依次发送，每行一条）': '(sent in order after joining, one per line)',
        '💾 保存进服命令': '💾 Save join commands',
        '进服命令已保存（重启/下次进服生效，重生也会发送）': 'Join commands saved (applies on next join/reconnect, also on respawn)',
        '保存自动登录设置': 'Save auto-login settings',
        '自动登录设置已保存并立即生效': 'Auto-login settings saved and applied immediately',
        '💾 保存并应用': '💾 Save and apply',
        '上报服务器，实时生效': 'Sent to the server, takes effect immediately',

        /* 设置 */
        '📦 箱子 / 容器': '📦 Chest / Container',
        '显示服务端箱子菜单': 'Show server-side chest menu',
        '服务端菜单显示控制': 'Server menu display',
        '菜单/menu/选择/gui': 'menu / selection / gui',
        '插件商店 / 任务界面等 GUI 会跟着弹出。关掉后只弹普通箱子，避免误点触发服务端操作':
            'Server GUIs (shops, quest menus) pop up as-is. Turn off to only show ordinary chests and avoid mis-clicks.',
        '⚠️ 这是服务端菜单（GUI）：内容随服务器刷新，点击可能触发服务端动作':
            '⚠️ This is a server-side GUI: contents are controlled by the server, clicking may trigger server actions',
        '已关闭：服务端菜单将不再弹出': 'Off: server menus will no longer pop up',
        '已开启：服务端菜单会弹出显示': 'On: server menus will pop up',
        '已忽略服务端菜单（可在「设置 → 箱子 / 容器」开启显示）': 'Server menu ignored (enable under Settings → Chest / Container)',
        '📥 导入资源包': '📥 Import resource pack',
        '🎨 资源包': '🎨 Resource pack',
        '选择 .zip 资源包文件': 'Choose a .zip resource pack',
        '导入 zip 材质包（桌面端）': 'Import a zip texture pack (desktop)',
        '已内置原版贴图 + Slimefun 粘液科技贴图（1676+ 物品）。导入 zip 后自动合并优先显示。':
            'Bundled vanilla textures + Slimefun textures (1676+ items). Imported zips merge in and take priority.',
        '正在导入': 'Importing...',
        '导入失败': 'Import failed',
        '❌ 导入失败:': '❌ Import failed:',
        '资源包导入成功，刷新页面生效': 'Resource pack imported — refresh the page to apply',
        '请先选择 zip 文件': 'Please choose a zip file',
        '首选': 'Preferred',
        '最大显示行数': 'Max displayed lines',
        '行数越多越占内存；高频聊天服务器建议 200-400。': 'More lines = more memory; 200-400 is recommended on busy servers.',
        '行数请在 50-2000 之间': 'Line count must be between 50 and 2000',
        '控制台最大显示行数已应用': 'Max console lines applied',
        '应用并清屏重载': 'Apply and reload',
        '本地实体追踪范围': 'Local entity tracking range',
        '实体追踪区块': 'Entity tracking chunks',
        '控制假人向服务器请求的区块范围。越大看得越远，越耗内存和流量。':
            'Controls how many chunks the bot requests. Bigger = see farther, costs more memory and traffic.',
        '超出该范围的怪物/动物会被本地清理（不影响视距），0 = 不清理。更省内存。':
            'Mobs/animals beyond this range get cleaned up locally (view distance unaffected). 0 = never clean. Saves memory.',
        '触摸操作提示': 'Touch tips',

        /* 背包 */
        '🎒 背包': '🎒 Inventory',
        '🎒 你的背包（Shift 点击转移到箱子）': '🎒 Your inventory (Shift-click to move to chest)',
        '拖动/Shift=转移 · 点盔甲=装备 · 点快捷栏=选中主手 · 右键=丢':
            'Drag / Shift = move · click armor = equip · click hotbar = select · right click = drop',
        '假人上线后自动加载背包…': 'Loading inventory once the bot joins...',
        '无背包': 'No inventory',

        /* 行为 / Scratch */
        '🎯 快速规则': '🎯 Quick rules',
        '简单行为（旧版）': 'Simple rules (legacy)',
        '触发器+动作积木块（推荐）': 'Trigger + action blocks (recommended)',
        '🧩 Scratch 行为编辑器': '🧩 Scratch behavior editor',
        '🧩 打开 Scratch 编辑器': '🧩 Open Scratch editor',
        '＋ 添加规则': '＋ Add rule',
        '把触发器和动作像积木一样拼起来。支持 15+ 触发器、10+ 动作、多规则并行。':
            'Snap triggers and actions together like building blocks. 15+ triggers, 10+ actions, multiple rules run in parallel.',
        '示例：「行为=攻击 · 对象=全部敌对生物」= 自动寻路并攻击附近的怪。':
            'Example: "Action = attack · Target = all hostile mobs" = auto pathfind and attack nearby mobs.',
        '「行为=面向 · 对象=玩家」= 一直看向最近的玩家。':
            '"Action = look at · Target = player" = keep looking at the nearest player.',
        '行为规则已应用': 'Behavior rules applied',
        '规则': 'Rule',
        '触发': 'Trigger',
        '事件': 'Event',
        '动作': 'Action',
        '目标': 'Target',
        '半径(格)': 'Radius (blocks)',
        '间隔(毫秒)': 'Interval (ms)',
        '冷却(ms)': 'Cooldown (ms)',
        '种类': 'Kind',
        '内容': 'Content',
        '文本': 'Text',
        '标题': 'Title',
        '副标题': 'Subtitle',
        '部位': 'Slot',
        '原因': 'Reason',
        '血量值': 'Health value',
        '血量低于': 'Health below',
        '血量高于': 'Health above',
        '其他': 'Other',
        '开启': 'On',

        /* 目标实体 */
        '敌对生物': 'Hostile mobs',
        '全部敌对生物': 'All hostile mobs',
        '中立生物': 'Neutral mobs',
        '被动生物': 'Passive mobs',
        '全部被动生物(动物)': 'All passive mobs (animals)',
        '所有玩家': 'All players',
        '玩家': 'Player',
        '掉落物': 'Dropped items',
        '僵尸': 'Zombie', '尸壳': 'Husk', '溺尸': 'Drowned', '骷髅': 'Skeleton', '流浪者': 'Stray',
        '苦力怕': 'Creeper', '蜘蛛': 'Spider', '洞穴蜘蛛': 'Cave Spider', '末影人': 'Enderman',
        '女巫': 'Witch', '史莱姆': 'Slime', '幻翼': 'Phantom', '掠夺者': 'Pillager', '卫道士': 'Vindicator',
        '烈焰人': 'Blaze', '恶魂': 'Ghast', '凋灵骷髅': 'Wither Skeleton', '狼': 'Wolf',
        '铁傀儡': 'Iron Golem', '猪灵': 'Piglin', '牛': 'Cow', '羊': 'Sheep', '猪': 'Pig',
        '鸡': 'Chicken', '兔子': 'Rabbit', '马': 'Horse', '村民': 'Villager',

        /* 行为动作 */
        '攻击最近': 'Attack nearest',
        '面向最近': 'Look at nearest',
        '停止所有动作': 'Stop all actions',
        '跳跃': 'Jump',
        '强制重生': 'Force respawn',
        '尝试睡觉': 'Try to sleep',
        '断开连接': 'Disconnect',
        '使用手中物品': 'Use held item',
        '使用手持物品': 'Use item in hand',
        '穿上装备': 'Equip armor',
        '脱下装备': 'Unequip armor',
        '给自己发动作栏': 'Show actionbar',
        '寻路去坐标': 'Pathfind to coords',
        '看向坐标': 'Look at coords',
        '靠近半径': 'Approach radius',
        '战斗': 'Combat',
        '循环': 'Loop',
        '每间隔执行': 'Run every interval',
        '🤖 AI 制作': '🤖 Made with AI',

        /* 触发器 */
        '假人启动时（一次）': 'On bot start (once)',
        '重生/进入世界': 'Respawn / enter world',
        '维度变化': 'Dimension changed',
        '目标维度': 'Target dimension',
        '有玩家进入视野': 'Player enters view',
        '有玩家离开视野': 'Player leaves view',
        '聊天含子串': 'Chat contains text',
        '匹配子串': 'Match substring',
        '忽略大小写': 'Ignore case',
        '自己收到命令': 'Bot receives command',
        '周边有某类实体': 'Entity nearby',
        '手持物品变更': 'Held item changed',
        '拾取物品': 'Pick up item',
        '获得经验': 'Gain XP',
        '至少获得': 'At least',
        '血量发生变化': 'Health changed',
        '掉血事件': 'Taking damage',
        '至少掉多少': 'Minimum damage',
        '发送聊天/命令': 'Send chat / command',
        '例如 /say hello 或直接聊天': 'e.g. /say hello, or plain chat',
        '按类别': 'By category',

        /* 常见状态 / 结果提示 */
        '假人': 'Bot',
        '请先选择假人': 'Select a bot first',
        '请填写游戏名': 'Please enter the name',
        '请填写服务器地址': 'Please enter the server address',
        '假人不在线': 'Bot is offline',
        '未在线': 'Offline',
        '面板手动断开': 'Disconnected from panel',
        '被踢出': 'Kicked',
        '未知原因': 'Unknown reason',
        '连接失败': 'Connection failed',
        '初始化失败': 'Initialization failed',
        '没有打开的容器': 'No open container',
        '该位置没有可破坏的方块': 'Nothing breakable there',
        '手上没有方块可放置': 'Not holding any block to place',
        '放置失败：周围没有可依附的方块': 'Placement failed: no adjacent block to attach to',
        '装备失败:': 'Equip failed:',
        '卸下失败:': 'Unequip failed:',
        '点击失败:': 'Click failed:',
        '丢弃失败:': 'Drop failed:',
        '选中失败:': 'Select failed:',
        '快捷栏槽位 0-8': 'Hotbar slot 0-8',
        '无': 'None',
        '物品': 'Item',
        '物品 id': 'Item ID',

        /* 历史记录 */
        '🕘 历史记录': '🕘 History',
        '删除这条历史': 'Delete this entry',
        '清空全部历史': 'Clear all history',
        '清空全部创建历史？已在线的假人不受影响。': 'Clear all creation history? Bots already online are not affected.',
        '历史记录已清空': 'History cleared',
        '（点「填入」复用；皮肤站密码不保存）': '(tap「Fill」to reuse; skin-site passwords are not stored)',
        '· <i>已在列表中</i>': '· <i>already listed</i>',
        '— 假人': '— Bot',

        /* ============ 词典：行为规则的触发器 / 动作 / 实体名 ============
           这些中文是服务端下发的元数据，界面上直接显示，所以必须进词典才能在英文模式下翻过来 */
        /* 分类 */
        '事件': 'Event', '状态': 'Status', '动作': 'Action', '循环': 'Loop',
        '战斗': 'Combat', '物品': 'Item', '系统': 'System',
        '按类别': 'By category', '敌对生物': 'Hostile mobs', '中立生物': 'Neutral mobs',
        '被动生物': 'Passive mobs',
        /* 触发器 */
        '聊天含子串': 'Chat contains', '自己收到命令': 'Received command',
        '周边有某类实体': 'Entity of type nearby', '血量低于': 'Health below',
        '血量高于': 'Health above', '血量发生变化': 'Health changed', '掉血事件': 'Damage taken',
        '每间隔执行': 'Run every interval', '重生/进入世界': 'Respawn / enter world',
        '维度变化': 'Dimension change', '有玩家进入视野': 'Player enters view',
        '有玩家离开视野': 'Player leaves view', '手持物品变更': 'Held item changed',
        '拾取物品': 'Pick up item', '获得经验': 'Gain XP',
        'Y 高度大于': 'Y above', 'Y 高度小于': 'Y below',
        '看向角度': 'Facing angle', '偏航角(度)': 'Yaw (deg)',
        '偏航容差(±度)': 'Yaw tolerance (±deg)', '俯仰角(度)': 'Pitch (deg)',
        '俯仰容差(±度)': 'Pitch tolerance (±deg)',
        '假人启动时（一次）': 'On bot start (once)',
        /* 动作 */
        '发送聊天/命令': 'Send chat / command', '攻击最近': 'Attack nearest',
        '面向最近': 'Look at nearest', '穿上装备': 'Equip armor',
        '使用手持物品': 'Use held item', '使用手中物品': 'Use held item',
        '脱下装备': 'Unequip', '停止所有动作': 'Stop all actions',
        '寻路去坐标': 'Pathfind to coords', '看向坐标': 'Look at coords', '跳跃': 'Jump',
        '断开连接': 'Disconnect', '尝试睡觉': 'Try to sleep', '强制重生': 'Force respawn',
        '给自己发动作栏': 'Send actionbar to self',
        /* 参数名 */
        '匹配子串': 'Substring', '忽略大小写': 'Ignore case', '种类': 'Type',
        '半径(格)': 'Radius (blocks)', '血量值': 'Health value', '至少掉多少': 'Min damage',
        '至少获得': 'Min gained', '间隔(毫秒)': 'Interval (ms)', '目标维度': 'Target dimension',
        '物品 id': 'Item id', 'Y 值': 'Y value', '原因': 'Reason', '内容': 'Content',
        '目标': 'Target', '部位': 'Slot', '靠近半径': 'Approach radius', '文本': 'Text',
        '例如 /say hello 或直接聊天': 'e.g. /say hello or plain chat',
        /* 实体名 */
        '全部敌对生物': 'All hostile mobs', '全部被动生物(动物)': 'All passive mobs (animals)',
        '所有玩家': 'All players', '掉落物': 'Dropped items',
        '僵尸': 'Zombie', '尸壳': 'Husk', '溺尸': 'Drowned', '骷髅': 'Skeleton',
        '流浪者': 'Stray', '苦力怕': 'Creeper', '蜘蛛': 'Spider', '洞穴蜘蛛': 'Cave spider',
        '末影人': 'Enderman', '女巫': 'Witch', '史莱姆': 'Slime', '幻翼': 'Phantom',
        '掠夺者': 'Pillager', '卫道士': 'Vindicator', '烈焰人': 'Blaze', '恶魂': 'Ghast',
        '凋灵骷髅': 'Wither skeleton', '狼': 'Wolf', '铁傀儡': 'Iron golem', '猪灵': 'Piglin',
        '牛': 'Cow', '羊': 'Sheep', '猪': 'Pig', '鸡': 'Chicken', '兔子': 'Rabbit',
        '马': 'Horse', '村民': 'Villager',

        /* ============ 词典：插件页 / 省电页 / 资源包的整段说明 ============
           这些句子被 <b>/<code> 拆成多个文本节点，只能一段一段地翻 */
        /* 插件页 */
        '插件就是放在': 'A plugin is just a .js file dropped into ',
        '用户数据目录 plugins/': 'the user data dir plugins/',
        '下的一个 .js 文件，导出': 'that exports',
        '即可。': 'That is all.',
        '内置的两个插件（Baritone、Litematica）跟着程序一起走': 'The two built-in plugins (Baritone, Litematica) ship with the app',
        '第三方插件装进来默认': 'third-party plugins are ',   // 尾空格：后面紧跟 <b>关闭</b>，不补就粘成 "areoff"
        '关闭': 'off',
        '，需要手动启用': ', and you have to enable them by hand',
        '因为它们会用跟你本机脚本一样的权限运行。': 'because they run with the same permissions as your own local scripts.',
        '重新扫描插件': 'Rescan plugins',
        '🔄 重新扫描插件': '🔄 Rescan plugins',
        '正在读取插件列表…': 'Loading plugin list…',
        '已启用': 'enabled', '未启用': 'disabled', '内置': 'built-in',
        /* 省电页 */
        '已经关掉的东西': 'Turned off', '仍然在跑': 'Still running',
        '实时地图帧（地形 / 实体雷达 / 方块层自动重扫）': 'Live map frames (terrain / entity radar / block auto-rescan)',
        '聊天与系统日志流、Title / 动作栏浮层': 'Chat and system log stream, title / actionbar overlay',
        '背包与容器同步、插件的进度/路径推送': 'Inventory and container sync, plugin progress / path pushes',
        '假人与 MC 服务器的连接（掉线会照常自动重连）': 'The bot↔MC server link (auto-reconnect still applies)',
        '视距内的区块加载': 'Chunk loading inside render distance',
        '——以及你在这个界面上调的视距': '— and the render distance you set on this screen',
        '已保存的行为规则 / 自动登录 / 进服命令': 'Saved behavior rules / auto login / join commands',
        '注意：这里省的是「本机界面 ↔ 程序」这段流量。': 'Note: what this saves is traffic between this UI and the app.',
        '假人和 MC 服务器之间的流量由服务器决定，跟这个开关无关。': 'Traffic between the bot and the MC server is decided by the server, not by this switch.',
        /* 资源包区（含变量插值的句子，靠短语替换兜） */
        '已内置原版贴图': 'Vanilla textures are built in',
        '粘液科技贴图': 'Slimefun textures',
        '，另有': ', plus', ' 个内置资源包': ' built-in packs', ' 文件）': ' files)',
        '随程序自带': 'bundled with the app',
        '。导入 zip 后自动合并优先显示。': '. Import a zip and it merges in with priority.',
        '已导入': 'Imported', ' 个文件）。刷新页面生效，资源包贴图优先显示。':
            ' files). Reload the page to apply; pack textures take priority.',
        /* ============ 词典：Scratch 规则编辑器（嵌在行为页里的独立 iframe） ============ */
        '🎬 触发器': '🎬 Triggers', '⚡ 动作': '⚡ Actions', '📐 工作区': '📐 Workspace',
        '＋ 新建规则': '＋ New rule', '清空全部': 'Clear all', '💾 保存': '💾 Save',
        '🔍 搜索积木…': '🔍 Search blocks…',
        '（把两侧积木拖到这里）': '(drag blocks here from both sides)',
        '还没有规则，点左上角「＋ 新建规则」开始': 'No rules yet — tap「＋ New rule」in the top left to start',
        '或从两侧面板拖动积木块到此处': 'or drag a block in from either side panel',
        '拖动积木到工作区 · 规则按从上到下顺序触发 · 可为每条规则启用/禁用 · 保存后立即生效':
            'Drag blocks into the workspace · rules fire top to bottom · each rule can be enabled/disabled · takes effect right after saving',
        '拖动动作积木到此处': 'Drag an action block here',
        '触发条件 (拖入这里)': 'Trigger (drop here)', '动作 (拖入这里)': 'Action (drop here)',
        '无匹配触发器': 'No matching trigger', '无匹配动作': 'No matching action',
        '未知触发器': 'Unknown trigger', '确定清空所有规则？': 'Clear all rules?',
        '只触发一次': 'Only once', '当前规则': 'Current rule', '新规则': 'New rule',
        '规则名': 'Rule name', '删除': 'Delete', '其他': 'Other',
        '未保存…': 'Unsaved…', '已保存': 'Saved', '已同步': 'Synced',
        '禁用': 'Disable',

        '切到它': 'Switch to it', '区块': 'chunks',
        '还没有假人。返回后可以新建一个。': 'No bots yet. Go back to create one.',
        '无内置资源包': 'No built-in packs', '尚未导入任何资源包': 'No packs imported yet',
        '铃兰花圃': 'Lily of the Valley Garden',
        '粘液科技材质包（铃兰花圃 fork 0.0.2）': 'Slimefun resource pack (Garden fork 0.0.2)',
        '已内置（随程序自带，无需导入）': 'Built-in (bundled with the app, no import needed)',
        '已导入（用户资源包，优先于内置）': 'Imported (user packs, take priority over built-in)',
        '无需导入': 'no import needed', '优先于内置': 'priority over built-in',
    };

    /* ============ 词典：这些「标记」即使很短也可以安全替换 ============ */
    const TAGS = {
        '[系统]': '[System]', '[聊天]': '[Chat]', '[命令]': '[Command]', '[错误]': '[Error]',
        '[警告]': '[Warn]', '[行为]': '[Behavior]', '[版本]': '[Version]', '[进服命令]': '[Join cmd]',
        '[自动登录]': '[Auto login]', '[SRV]': '[SRV]', '[资源包]': '[Resource pack]',
        '[容器]': '[Container]', '[背包]': '[Inventory]', '[方块]': '[Block]', '[皮肤]': '[Skin]',
        '[重连]': '[Reconnect]', '[捏它]': '[Note]', '[地图]': '[Map]', '[插件]': '[Plugin]',
        '已连接': 'Connected', '已断开': 'Disconnected', '已停止': 'Stopped', '已完成': 'Done',
        '已成功进入服务器': 'Joined the server',
        '出生点': 'Spawn point',
        '成功进入服务器': 'Joined the server',
        '〇 在线': '〇 online',
        ' 在线': ' online',      // 「3/5 在线」这种动态拼出来的计数，靠短语替换兜住
        ' 区块': ' chunks',      // 视距「8 区块」
        '（': '(', '）': ')',     // 英文句子里不该留全角括号
        /* 下面这些很短，但都是嵌在句子里的固定碎片，只有进 TAGS 才会参与短语替换。
           它们不会单独成句，所以放心全局替换。 */
        '在线': 'online', '离线': 'offline', '连接中': 'connecting',
        ' 文件': ' files', '，另有': ', plus', '（共': '(total', ' 文件）': ' files)',
        '即可。': '.', '插件': 'Plugins', '视距': 'View',
        '关闭': 'off',       // 后面紧跟「，需要手动启用」，两句拼起来正好是 "are off, and ..."
        ' 条规则': ' rules', '假人：': 'Bot: ',   // Scratch 标题栏「假人：xxx · N 条规则」
        /* 插件面板里的按钮 / 功能名（Baritone、Litematica 面板自己写的中文） */
        '自动寻路': 'Auto pathfind', '挖矿': 'Mining', '跟随': 'Follow', '收割': 'Harvest',
        '停用': 'Disable', '启用': 'Enable', '重载': 'Reload', '打开面板': 'Open panel',
        '原理图导入': 'Schematic import', '地图投影': 'Map projection', '自动建造': 'Auto build',
        '名字': 'Name', '插件目录': 'Plugin dir', '进度': 'Progress', '停止': 'Stop',
    };

    /* ============ 运行时 ============ */

    let lang = 'zh';
    try { lang = localStorage.getItem(KEY) || 'zh'; } catch (e) { /* 隐私模式下也能用，只是不记忆 */ }
    if (lang !== 'en') lang = 'zh';

    /** 插件词典：{ pluginId: { zh:{key:val}, en:{key:val} } } */
    const pluginDict = {};

    const MERGED = { ...UI, ...TAGS };
    // 短语替换只用长词条（界面文案 ≥4 汉字），外加全部标记/术语（[系统]、出生点这类短词也可以放心替换）
    const PHRASES = [
        ...Object.keys(UI).filter(k => (k.match(/[\u4e00-\u9fff]/g) || []).length >= 4),
        ...Object.keys(TAGS),
    ].sort((a, b) => b.length - a.length);

    function lookup(s) {
        const v = MERGED[s];
        return v === undefined ? null : v;
    }

    /** 翻译一段文本：精确优先，其次短语 */
    function translate(s) {
        if (!s || lang !== 'en') return s;
        if (!/[\u4e00-\u9fff]/.test(s)) return s;
        const exact = lookup(s.trim());
        if (exact !== null) {
            // 整体命中时保留原文两端的空白 / 前后缀符号
            const lead = s.length - s.trimStart().length;
            return s.slice(0, lead) + exact + s.slice(lead + s.trim().length);
        }
        let out = s;
        let changed = false;
        for (const k of PHRASES) {
            if (out.indexOf(k) < 0) continue;
            out = out.split(k).join(MERGED[k]);
            changed = true;
        }
        // 已经动了的地方顺手把标点也换成英文的，别留中文逗号夹在英文句子里
        return changed ? fixPunct(out) : out;
    }

    function fixPunct(s) {
        return s.replace(/，/g, ', ').replace(/。/g, '. ').replace(/：/g, ': ')
            .replace(/（/g, '(').replace(/）/g, ')').replace(/、/g, ', ')
            .replace(/？/g, '?').replace(/！/g, '!').replace(/；/g, '; ');
    }

    /** t('中文原文')：供 JS 直接使用；插件面板用 t('插件id.key', 兜底) */
    function t(key, fallback) {
        if (key && key.indexOf('.') > 0) {
            const pid = key.split('.')[0];
            const pack = pluginDict[pid];
            if (pack) {
                const v = pack[lang] && pack[lang][key];
                if (v) return v;
                const zh = pack.zh && pack.zh[key];
                if (zh) return zh;
            }
            return fallback !== undefined ? fallback : key;
        }
        const r = translate(key);
        if (r === key && fallback !== undefined) return fallback;
        return r;
    }

    function isSkipped(node) {
        let p = node.nodeType === 1 ? node : node.parentElement;
        let guard = 0;
        while (p && guard++ < 12) {
            if (p.nodeType === 1 && (p.dataset && (p.dataset.noi18n === '1' || p.dataset.noi18n === ''))) return true;
            if (p.tagName === 'SCRIPT' || p.tagName === 'STYLE' || p.tagName === 'CANVAS') return true;
            p = p.parentElement;
        }
        return false;
    }

    /** 翻译一棵子树（包括自己的 placeholder / title 属性） */
    function apply(root) {
        if (lang !== 'en') return;
        const r = root || document.body;
        if (!r) return;
        // 属性：placeholder / title / aria-label
        try {
            r.querySelectorAll('[placeholder], [title], [aria-label]').forEach(el => {
                if (isSkipped(el)) return;
                ['placeholder', 'title', 'aria-label'].forEach(a => {
                    const v = el.getAttribute(a);
                    if (v && /[\u4e00-\u9fff]/.test(v)) {
                        const tv = translate(v);
                        if (tv !== v) el.setAttribute(a, tv);
                    }
                });
            });
        } catch (e) { /* noop */ }

        const walker = document.createTreeWalker(r, NodeFilter.SHOW_TEXT, {
            acceptNode(node) {
                if (!node.nodeValue || !/[\u4e00-\u9fff]/.test(node.nodeValue)) return NodeFilter.FILTER_REJECT;
                return isSkipped(node) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
            },
        });
        const list = [];
        while (walker.nextNode()) list.push(walker.currentNode);
        for (const n of list) {
            const v = n.nodeValue;
            const tv = translate(v);
            if (tv !== v) n.nodeValue = tv;
        }
    }

    let obs = null;
    function observe() {
        if (lang !== 'en' || obs || typeof MutationObserver === 'undefined') return;
        const pending = new Set();
        let raf = null;
        const flush = () => {
            raf = null;
            const batch = [...pending];
            pending.clear();
            for (const node of batch) apply(node);
            // 新增节点自身也可能带 placeholder
            apply(document.body);
        };
        obs = new MutationObserver(muts => {
            for (const m of muts) {
                if (m.type === 'childList' && m.addedNodes.length) {
                    for (const n of m.addedNodes) if (n.nodeType === 1) pending.add(n);
                } else if (m.type === 'characterData' && m.target.parentElement) {
                    pending.add(m.target.parentElement);
                }
            }
            if (!raf) raf = requestAnimationFrame(flush);
        });
        obs.observe(document.body, { childList: true, subtree: true, characterData: true });
    }

    function stopObserve() {
        if (obs) { obs.disconnect(); obs = null; }
    }

    function setLang(next) {
        lang = (next === 'en') ? 'en' : 'zh';
        try { localStorage.setItem(KEY, lang); } catch (e) { /* noop */ }
        document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
        if (lang === 'en') {
            apply(document.body);
            document.documentElement.dataset.lang = 'en';
            observe();
        } else {
            stopObserve();
            document.documentElement.dataset.lang = 'zh';
            location.reload();   // 切回中文：直接重载最省心，避免残留半个译不到的句子
        }
        if (typeof global.onLanguageChanged === 'function') global.onLanguageChanged(lang);
    }

    function toggle() { setLang(lang === 'en' ? 'zh' : 'en'); }

    function merge(id, dict) {
        pluginDict[id] = dict || {};
    }

    global.I18N = {
        get lang() { return lang; },
        isEn: () => lang === 'en',
        t, apply, setLang, toggle, merge, translate,
        dict: MERGED,
    };
})(window);
