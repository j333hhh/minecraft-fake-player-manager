'use strict';
/**
 * MC 服务器方块名 -> OpusMC 方块 ID
 * ---------------------------------------------------------------------------
 * mineflayer 给的是 1.13+ 的方块名（如 deepslate_iron_ore、polished_blackstone），
 * OpusMC 是一套精简的 0~255 方块表。优先精确命中 BID，其次走别名表，
 * 最后按名称里的材质关键词做近似，保证「服务器里的任何方块都能画出来」，
 * 不会因为不认识就变成空气导致地面出现窟窿。
 */
(function (global) {
    // 精确别名
    var ALIAS = {
        cave_air: 'air', void_air: 'air', structure_void: 'air', barrier: 'air',
        light: 'air', moving_piston: 'air', piston_head: 'air', air: 'air',
        flowing_water: 'water', bubble_column: 'water',
        flowing_lava: 'lava',
        grass: 'short_grass', tall_grass: 'short_grass', large_fern: 'fern',
        seagrass: 'short_grass', tall_seagrass: 'short_grass',
        vine: 'fern', glow_lichen: 'fern', lily_pad: 'fern',
        nether_sprouts: 'short_grass', twisting_vines: 'fern', weeping_vines: 'fern',
        bamboo: 'sugar_cane', bamboo_sapling: 'sugar_cane',
        dirt_path: 'dirt', coarse_dirt: 'dirt', rooted_dirt: 'dirt',
        podzol: 'dirt', mycelium: 'grass_block', moss_block: 'moss_block',
        grass_block: 'grass_block',
        snow_layer: 'snow',
        frosted_ice: 'ice', blue_ice: 'packed_ice',
        soul_torch: 'torch', redstone_torch: 'torch', soul_lantern: 'jack_o_lantern',
        lantern: 'jack_o_lantern', campfire: 'jack_o_lantern',
        trapped_chest: 'chest', ender_chest: 'chest', barrel: 'chest',
        cartography_table: 'crafting_table', smithing_table: 'crafting_table',
        fletching_table: 'crafting_table', loom: 'crafting_table', stonecutter: 'crafting_table',
        blast_furnace: 'furnace', smoker: 'furnace',
        chiseled_bookshelf: 'bookshelf', lectern: 'bookshelf',
        spawner: 'cobblestone', mob_spawner: 'cobblestone',
        hopper: 'furnace', dispenser: 'furnace', dropper: 'furnace',
        observer: 'furnace', command_block: 'furnace',
        redstone_wire: 'air', repeater: 'air', comparator: 'air',
        lever: 'air', tripwire: 'air', tripwire_hook: 'air',
        rail: 'snow', powered_rail: 'snow', detector_rail: 'snow', activator_rail: 'snow',
        iron_bars: 'glass', chain: 'glass',
        glass_pane: 'glass',
        carrots: 'wheat', potatoes: 'wheat', beetroots: 'wheat',
        nether_wart: 'wheat', sweet_berry_bush: 'short_grass',
        cocoa: 'short_grass', melon_stem: 'wheat', pumpkin_stem: 'wheat',
        netherrack: 'cobblestone', nether_bricks: 'bricks', red_nether_bricks: 'bricks',
        blackstone: 'cobblestone', basalt: 'stone', smooth_basalt: 'stone',
        end_stone: 'sandstone', purpur_block: 'bricks', end_stone_bricks: 'bricks',
        smooth_sandstone: 'sandstone', cut_sandstone: 'sandstone',
        chiseled_sandstone: 'sandstone', sandstone_slab: 'smooth_stone_slab',
        polished_blackstone: 'smooth_stone', polished_blackstone_bricks: 'stone_bricks',
        ancient_debris: 'gold_ore', nether_gold_ore: 'gold_ore',
        nether_quartz_ore: 'quartz_block',
        tuff: 'stone', calcite: 'stone', amethyst_block: 'purple_stained_glass',
        budding_amethyst: 'purple_stained_glass',
        copper_block: 'gold_block', cut_copper: 'gold_block',
        iron_ore: 'iron_ore', raw_iron_block: 'iron_block',
        copper_ore: 'gold_ore', deepslate_copper_ore: 'gold_ore',
        emerald_ore: 'emerald_ore', lapis_ore: 'lapis_ore',
        redstone_ore: 'redstone_ore', diamond_ore: 'diamond_ore',
        cobblestone_slab: 'cobblestone_slab', stone_slab: 'smooth_stone_slab',
        smooth_stone_slab: 'smooth_stone_slab',
        stone_bricks: 'stone_bricks', cracked_stone_bricks: 'cracked_stone_bricks',
        mossy_stone_bricks: 'mossy_stone_bricks',
        white_wool: 'white_wool', oak_sign: 'oak_planks',
        oak_fence: 'oak_planks', oak_fence_gate: 'oak_planks',
        cobblestone_wall: 'cobblestone', mossy_cobblestone_wall: 'mossy_cobblestone',
        farmland: 'farmland', wheat: 'wheat',
        shulker_box: 'chest', white_shulker_box: 'chest',
        scaffolding: 'oak_planks', honeycomb_block: 'gold_block',
        slime_block: 'lime_stained_glass', honey_block: 'gold_block',
        water: 'water', lava: 'lava', bedrock: 'bedrock',
        cherry_leaves: 'oak_leaves', mangrove_leaves: 'oak_leaves',
        azalea_leaves: 'oak_leaves', flowering_azalea_leaves: 'oak_leaves',
        acacia_leaves: 'oak_leaves', dark_oak_leaves: 'oak_leaves',
        jungle_leaves: 'oak_leaves', spruce_leaves: 'spruce_leaves',
        birch_leaves: 'birch_leaves', oak_leaves: 'oak_leaves',
        crimson_stem: 'oak_log', warped_stem: 'spruce_log',
        mangrove_log: 'oak_log', cherry_log: 'cherry_planks',
        bamboo_block: 'oak_log',
        mud: 'dirt', packed_mud: 'dirt', mud_bricks: 'mud_bricks',
        gravel: 'gravel', sand: 'sand', red_sand: 'red_sand',
        clay: 'clay', terracotta: 'terracotta',
        obsidian: 'obsidian', crying_obsidian: 'obsidian',
        glowstone: 'glowstone', sea_lantern: 'sea_lantern',
        prismarine: 'prismarine', dark_prismarine: 'prismarine',
        brick_stairs: 'brick_stairs',
        chest: 'chest', crafting_table: 'crafting_table', furnace: 'furnace',
    };

    var WOODS = ['oak', 'birch', 'spruce', 'jungle', 'acacia', 'dark_oak', 'cherry', 'mangrove', 'crimson', 'warped'];
    var COLORS = ['white', 'orange', 'magenta', 'light_blue', 'yellow', 'lime', 'pink', 'gray', 'light_gray', 'cyan', 'purple', 'blue', 'brown', 'green', 'red', 'black'];
    var SGLASS_COLORS = ['white', 'orange', 'light_blue', 'yellow', 'lime', 'pink', 'cyan', 'purple', 'blue', 'red', 'black', 'green'];
    var CONCRETE_COLORS = ['white', 'orange', 'yellow', 'lime', 'light_blue', 'blue', 'red', 'black', 'gray'];

    var CACHE = Object.create(null);

    function pickColor(name, list) {
        for (var i = 0; i < list.length; i++) if (name.indexOf(list[i] + '_') === 0 || name.indexOf('_' + list[i] + '_') >= 0) return list[i];
        return list[0];
    }

    function resolve(name) {
        if (!name) return 'air';
        var n = String(name);
        var colon = n.indexOf(':');
        if (colon >= 0) n = n.slice(colon + 1);
        if (n === 'air' || n === 'cave_air' || n === 'void_air') return 'air';
        if (typeof BID !== 'undefined' && BID[n] !== undefined) return n;
        if (ALIAS[n] !== undefined) return ALIAS[n];

        // 木头家族：stripped_xxx_log / xxx_wood / xxx_hyphae -> xxx_log 或通用木头
        if (/_log$|_wood$|_hyphae$|_stem$/.test(n) || n.indexOf('stripped_') === 0) {
            for (var w = 0; w < WOODS.length; w++) {
                if (n.indexOf(WOODS[w]) >= 0) {
                    var cand = WOODS[w] + '_log';
                    if (typeof BID !== 'undefined' && BID[cand] !== undefined) return cand;
                }
            }
            return 'oak_log';
        }
        if (/_planks$/.test(n)) {
            for (var w2 = 0; w2 < WOODS.length; w2++) if (n.indexOf(WOODS[w2]) >= 0) {
                var p = WOODS[w2] + '_planks';
                if (typeof BID !== 'undefined' && BID[p] !== undefined) return p;
            }
            return 'oak_planks';
        }
        if (/_leaves$/.test(n)) {
            if (n.indexOf('birch') >= 0) return 'birch_leaves';
            if (n.indexOf('spruce') >= 0) return 'spruce_leaves';
            return 'oak_leaves';
        }
        if (/_sapling$/.test(n)) return 'oak_sapling';
        if (/_slab$/.test(n)) {
            if (typeof BID !== 'undefined' && BID[n] !== undefined) return n;
            if (n.indexOf('cobble') >= 0) return 'cobblestone_slab';
            if (n.indexOf('stone_brick') >= 0) return 'stone_brick_slab';
            if (n.indexOf('birch') >= 0) return 'birch_slab';
            if (n.indexOf('spruce') >= 0) return 'oak_slab';
            if (n.indexOf('oak') >= 0) return 'oak_slab';
            return 'smooth_stone_slab';
        }
        if (/_stairs$/.test(n)) {
            if (typeof BID !== 'undefined' && BID[n] !== undefined) return n;
            if (n.indexOf('brick') >= 0) return 'brick_stairs';
            if (n.indexOf('spruce') >= 0) return 'spruce_stairs';
            if (n.indexOf('stone_brick') >= 0) return 'stone_brick_stairs';
            if (n.indexOf('cobble') >= 0) return 'cobblestone_stairs';
            return 'oak_stairs';
        }
        if (/_door$/.test(n)) return 'oak_door';
        if (/_trapdoor$/.test(n)) return 'oak_trapdoor';
        if (/_fence|_fence_gate$/.test(n)) return 'oak_planks';
        if (/_wall$/.test(n)) return 'cobblestone';
        if (/_button$|_pressure_plate$/.test(n)) return n.indexOf('stone') >= 0 ? 'smooth_stone' : 'oak_planks';
        if (/_wool$/.test(n)) return pickColor(n, COLORS) + '_wool';
        if (/_stained_glass$/.test(n)) return pickColor(n, SGLASS_COLORS) + '_stained_glass';
        if (/_stained_glass_pane$/.test(n)) return 'glass';
        if (/_concrete$/.test(n)) return pickColor(n, CONCRETE_COLORS) + '_concrete';
        if (/_concrete_powder$/.test(n)) return 'sand';
        if (/_terracotta$/.test(n)) return 'terracotta';
        if (/_glazed_terracotta$/.test(n)) return 'terracotta';
        if (/_carpet$/.test(n)) return 'snow';
        if (/_bed$/.test(n)) return 'red_bed';
        if (/_ore$/.test(n)) return 'stone';
        if (/_shulker_box$/.test(n)) return 'chest';
        if (/_candle$|_cake$/.test(n)) return 'snow';
        if (n.indexOf('glass') >= 0) return 'glass';
        if (n.indexOf('brick') >= 0) return 'bricks';
        if (n.indexOf('sandstone') >= 0) return 'sandstone';
        if (n.indexOf('deepslate') >= 0 || n.indexOf('stone') >= 0 || n.indexOf('andesite') >= 0 || n.indexOf('diorite') >= 0 || n.indexOf('granite') >= 0 || n.indexOf('tuff') >= 0 || n.indexOf('basalt') >= 0) return 'stone';
        if (n.indexOf('cobble') >= 0) return 'cobblestone';
        if (n.indexOf('dirt') >= 0 || n.indexOf('mud') >= 0) return 'dirt';
        if (n.indexOf('grass_block') >= 0) return 'grass_block';
        if (n.indexOf('sand') >= 0) return 'sand';
        if (n.indexOf('ice') >= 0 || n.indexOf('snow') >= 0) return 'ice';
        if (n.indexOf('flower') >= 0 || n.indexOf('tulip') >= 0 || n.indexOf('orchid') >= 0 || n.indexOf('daisy') >= 0 || n.indexOf('bluet') >= 0 || n.indexOf('allium') >= 0 || n.indexOf('dandelion') >= 0 || n.indexOf('poppy') >= 0) return 'dandelion';
        if (n.indexOf('mushroom') >= 0) return 'red_mushroom';
        if (n.indexOf('torch') >= 0 || n.indexOf('lantern') >= 0) return 'torch';
        if (n.indexOf('chest') >= 0 || n.indexOf('barrel') >= 0) return 'chest';
        if (n.indexOf('ore') >= 0) return 'stone';
        if (n.indexOf('water') >= 0) return 'water';
        if (n.indexOf('lava') >= 0) return 'lava';
        if (n.indexOf('wool') >= 0) return 'white_wool';
        if (n.indexOf('leaves') >= 0) return 'oak_leaves';
        if (n.indexOf('log') >= 0 || n.indexOf('plank') >= 0) return 'oak_log';
        if (n.indexOf('quartz') >= 0) return 'quartz_block';
        if (n.indexOf('prismarine') >= 0) return 'prismarine';
        if (n.indexOf('obsidian') >= 0) return 'obsidian';
        if (n.indexOf('glow') >= 0 || n.indexOf('sea_lantern') >= 0) return 'glowstone';
        if (n.indexOf('iron') >= 0) return 'iron_block';
        if (n.indexOf('gold') >= 0) return 'gold_block';
        if (n.indexOf('diamond') >= 0) return 'diamond_block';
        if (n.indexOf('emerald') >= 0) return 'emerald_block';
        if (n.indexOf('lapis') >= 0) return 'lapis_block';
        if (n.indexOf('redstone') >= 0) return 'redstone_block';
        if (n.indexOf('coal') >= 0) return 'coal_block';
        // 未知方块一律画成石头：宁可多一块石头，也不要让地面穿孔
        return 'stone';
    }

    /** 返回 OpusMC 的 0~255 方块 ID */
    function blockId(name) {
        var n = String(name || 'air');
        if (CACHE[n] !== undefined) return CACHE[n];
        var key = resolve(n);
        var id = (typeof BID !== 'undefined' && BID[key] !== undefined) ? BID[key] : (BID['stone'] || 1);
        CACHE[n] = id;
        return id;
    }

    global.blockId = blockId;
    global.blockKey = resolve;
})(window);
