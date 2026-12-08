#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
从一个解包（或 .7z）的 Minecraft 资源包贴图，重建 public/opusmc/js/assets.js。

用法（在 source_build/ 下）：
    python3 tools/build_assets_from_pack.py                       # 用 textures/texture_filtered.7z
    python3 tools/build_assets_from_pack.py --pack <目录或.7z>     # 换别的材质包
    python3 tools/build_assets_from_pack.py --base <assets.js> --out <assets.js>

依赖：Python 3 + Pillow（pip install pillow）；若传 .7z 还需要命令行 7z。

重要：OpusMC 的 blocks.js / mesher.js 用 ASSETS.tiles 里的数字索引取贴图，
所以 tiles / anims / count / images 的键必须保持不变。本脚本只替换 strip 的
像素和 images 的图片；材质包里没有的槽位保留 --base 里原来的内容，绝不删层，
因此不会出现索引错位。改完记得在 source_build/ 下重新生成 VFS：
    node scripts/gen-vfs.js
"""
import argparse
import base64
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.normpath(os.path.join(HERE, '..'))
DEFAULT_OUT = os.path.join(ROOT, 'public', 'opusmc', 'js', 'assets.js')
DEFAULT_PACK = os.path.join(ROOT, 'textures', 'texture_filtered.7z')
DEFAULT_MAP = os.path.join(HERE, 'assets_map.json')

# 新版资源包改过名的生物贴图（26.2 用 pig_temperate，1.21.x 用 temperate_pig）


def uri(im):
    b = io.BytesIO()
    im.save(b, 'PNG', optimize=True)
    return 'data:image/png;base64,' + base64.b64encode(b.getvalue()).decode()


def to16(im):
    im = im.convert('RGBA')
    if im.size == (16, 16):
        return im
    if im.size[0] < 16:
        return im.resize((16, 16), Image.NEAREST)
    return im.resize((16, 16), Image.BOX)


def data_url_to_img(u):
    return Image.open(io.BytesIO(base64.b64decode(u.split(',', 1)[1]))).convert('RGBA')


def prepare_pack(p, work):
    if os.path.isdir(p):
        return p
    if not os.path.isfile(p):
        sys.exit('找不到材质包：' + p)
    if shutil.which('7z') is None:
        sys.exit('需要命令行 7z 来解压；也可以先手动解压后把目录传给 --pack')
    dst = os.path.join(work, 'pack')
    os.makedirs(dst, exist_ok=True)
    subprocess.run(['7z', 'x', '-y', '-o' + dst, p], check=True,
                   stdout=subprocess.DEVNULL)
    return dst


def pack_path(name):
    """tile 名 -> 材质包内相对路径（不带 .png）"""
    if name.startswith('i_'):
        return 'item/' + name[2:]
    if name.startswith('p_'):
        return 'particle/' + name[2:]
    if name == 'grass_side_base':
        return 'block/grass_block_side'
    if name in ('chest_top', 'chest_front', 'chest_side', 'white'):
        return None                       # 合成图 / 纯色，见下
    return 'block/' + name


def chest_tiles(pack):
    p = os.path.join(pack, 'entity/chest/normal.png')
    if not os.path.isfile(p):
        return {}
    chest = Image.open(p).convert('RGBA')

    def side(sx, latch):
        t = Image.new('RGBA', (16, 16), (0, 0, 0, 0))
        t.paste(chest.crop((sx, 14, sx + 14, 19)), (1, 2))
        t.paste(chest.crop((sx, 33, sx + 14, 43)), (1, 6))
        if latch:
            t.paste(chest.crop((1, 1, 3, 5)), (7, 4))
        return t

    top = Image.new('RGBA', (16, 16), (0, 0, 0, 0))
    top.paste(chest.crop((28, 0, 42, 14)), (1, 1))
    return {'chest_top': top, 'chest_front': side(42, True),
            'chest_side': side(0, False)}


def load_tile(pack, name):
    rel = pack_path(name)
    if not rel:
        return None
    p = os.path.join(pack, rel + '.png')
    return Image.open(p).convert('RGBA') if os.path.isfile(p) else None


def frames_of(pack, name, im, want):
    w, h = im.size
    if h <= w:
        return [to16(im)] * want
    raw = [im.crop((0, i * w, w, (i + 1) * w)) for i in range(h // w)]
    rel = pack_path(name)
    mp = os.path.join(pack, rel + '.png.mcmeta') if rel else None
    if mp and os.path.isfile(mp):
        try:
            order = json.load(open(mp, encoding='utf-8')).get('animation', {}).get('frames')
            if order:
                order = [f['index'] if isinstance(f, dict) else f for f in order]
                raw = [raw[i] for i in order if 0 <= i < len(raw)]
        except Exception:
            pass
    if not raw:
        raw = [im.crop((0, 0, w, w))]
    if len(raw) > want:
        raw = raw[:want]
    while len(raw) < want:
        raw.append(raw[-1])
    return [to16(f) for f in raw]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--pack', default=DEFAULT_PACK, help='材质包 .7z 或已解压目录')
    ap.add_argument('--base', default=DEFAULT_OUT, help='作为回退基底的 assets.js')
    ap.add_argument('--out', default=DEFAULT_OUT, help='输出的 assets.js')
    ap.add_argument('--map', default=DEFAULT_MAP, help='images 路径映射表')
    a = ap.parse_args()

    m = json.load(open(a.map, encoding='utf-8'))
    IMAGES, ALT = m['images'], m.get('altImages', {})
    base_src = open(a.base, encoding='utf-8').read()
    A = json.loads(base_src[base_src.index('{'):base_src.rindex('}') + 1])
    old_strip = data_url_to_img(A['strip'])
    n = A['count']
    if old_strip.size != (16, 16 * n):
        sys.exit('基底 assets.js 的 strip 尺寸与 count 不符')
    new_strip = old_strip.copy()
    new_images = dict(A['images'])

    with tempfile.TemporaryDirectory() as work:
        pack = prepare_pack(a.pack, work)
        replaced_tiles = replaced_layers = replaced_images = 0
        missing_tiles, missing_images = [], []
        composed = chest_tiles(pack)

        for name, idx in A['tiles'].items():
            want = A['anims'].get(name, 1)
            if name in composed:
                frames = [to16(composed[name])] * want
            else:
                im = load_tile(pack, name)
                frames = frames_of(pack, name, im, want) if im is not None else None
            if frames is None:
                missing_tiles.append(name)
                continue
            for k, f in enumerate(frames):
                new_strip.paste(f, (0, (idx + k) * 16))
                replaced_layers += 1
            replaced_tiles += 1

        for key, rel in IMAGES.items():
            if key not in A['images']:
                continue
            cands = [os.path.join(pack, x + '.png') for x in
                     ([ALT[key]] if key in ALT else []) + [rel]]
            hit = next((p for p in cands if os.path.isfile(p)), None)
            if not hit:
                missing_images.append(key)
                continue
            try:
                new_images[key] = uri(Image.open(hit).convert('RGBA'))
                replaced_images += 1
            except Exception as e:
                missing_images.append(key + '(' + str(e)[:30] + ')')

        out = {'strip': uri(new_strip), 'tiles': A['tiles'],
               'anims': A['anims'], 'count': n, 'images': new_images}
        js = ('// 贴图由 textures/ 下的资源包重建；索引结构与 OpusMC 原版一致。\n'
              '// 重新生成：python3 tools/build_assets_from_pack.py\n'
              'window.ASSETS = ' + json.dumps(out, separators=(',', ':')) + ';\n')
        open(a.out, 'w', encoding='utf-8').write(js)

    print('tiles  %d / 替换 %d / 回退 %d' % (len(A['tiles']), replaced_tiles, len(missing_tiles)))
    print('strip  %d 层 / 覆盖 %d 层 / %s' % (n, replaced_layers, new_strip.size))
    print('images %d / 替换 %d / 回退 %d' % (len(A['images']), replaced_images, len(missing_images)))
    print('输出   %s (%d 字节)' % (a.out, len(js)))
    print('回退 image:', ', '.join(missing_images))
    print('回退 tile :', ', '.join(missing_tiles[:12]), '...' if len(missing_tiles) > 12 else '')
    print('提示：改完 assets.js 后需运行 node scripts/gen-vfs.js 再重新打包。')


if __name__ == '__main__':
    main()
