#!/usr/bin/env python3
"""Build (or list, with --dry-run) a self-contained play package for a second Mac.

The package is a folder that runs the native HD build without a development environment on the target:

  code/   tracked files of --code, the runtime part of its node_modules (development tools such as TypeScript,
          Vitest, Playwright, Prettier, tsx and @types are left out), the built native-host DLL/helper and relay library
  node/   an official Node.js macOS arm64 release from --node-tarball, when given (never downloaded here); without it
          the package's launcher uses an installed Node 20+ (/usr/local/bin, Homebrew)
  wine/   a copy of --wine-app (the Wine .app bundle the owner already uses)
  game/   a copy of --game, the player's own game folder (optional: --no-game, then the target asks for it)
  hd/     the HD cache for the Mac mini look only (--hd-mode mini, default) or a plain copy (--hd-mode copy)

--hd-mode mini writes what `hd-tier=mini` actually loads, and nothing else:
  * library pages (spriteAtlasesHd, all scales >= 2): level 0 is never loaded, so a block variant is written from
    level 1 on (gzip'd as <name>.hdtc.gz; the page server sends it with Content-Encoding) and its PNG is dropped;
    where level 1 is not a whole number of 4x4 blocks, or a page has no block variant, the PNGs are written at half
    size instead. Such pages are marked `"stored": "half"` in library.json (ra2/cache.ts loadHdAtlas);
  * building material pages (normals.json) and files no runtime JSON references are left out;
  * library.json gets `packageRequires` (the block formats kept): a device without them refuses the HD view
    instead of drawing holes (live/liveView.ts);
  * maps: files their runtime JSON (manifest, materials, lights, windows, scenario types) does not reference are left
    out; map, vehicle and common block files are gzip'd the same way.

Every unchanged file is resolved through symlinks (farms point into a shared content-hash store) and written once;
repeats are hard links. Symlinks inside code/ (pnpm's node_modules layout) and the Wine bundle stay relative links,
so the target must be APFS or Mac OS Extended (scripts/remaster/macmini/build_dmg.sh writes into a disk image).
--dry-run writes the full list (every file with its size) to --list and prints per-part totals (hd after the mini
transform is estimated there; the build prints the measured result); it creates nothing else.
"""
import argparse
import gzip
import re
import struct
from concurrent.futures import ThreadPoolExecutor
import json
import os
import shutil
import subprocess
import sys
import tarfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
GIB = 2 ** 30


def die(message):
    print(f'pack: {message}', file=sys.stderr)
    sys.exit(2)


class Plan:
    """Entries (part, destination, kind, source, size); kind is 'file' or 'link' (link source = link text)."""

    def __init__(self):
        self.entries = []
        self.seen_real = {}  # resolved source -> first destination (dedupe)
        self.missing = []
        self.notes = []
        self.dests = set()

    def file(self, part, dest, source):
        dest = Path(os.path.normpath(dest))
        if dest in self.dests:
            return
        self.dests.add(dest)
        real = os.path.realpath(source)
        try:
            size = os.path.getsize(real)
        except OSError:
            self.missing.append(f'{part}: unreadable {source}')
            return
        first = self.seen_real.get(real)
        self.entries.append((part, dest, 'hardlink' if first else 'file', first or real, 0 if first else size))
        if not first:
            self.seen_real[real] = dest

    def link(self, part, dest, target):
        self.entries.append((part, dest, 'link', target, 0))

    def tree(self, part, dest_root, source_root, keep_links, skip=lambda rel: False):
        """Walk source_root; keep_links keeps relative symlinks that stay inside source_root as links."""
        source_root = Path(source_root)
        for root, dirs, files in os.walk(source_root, followlinks=not keep_links):
            rel_root = Path(root).relative_to(source_root)
            for name in sorted(dirs + files):
                path = Path(root) / name
                rel = rel_root / name
                if skip(rel.as_posix()):
                    if name in dirs:
                        dirs.remove(name)
                    continue
                if keep_links and path.is_symlink():
                    target = os.readlink(path)
                    inside = os.path.realpath(path).startswith(str(source_root.resolve()) + os.sep)
                    if not os.path.isabs(target) and inside:
                        self.link(part, dest_root / rel, target)
                        if name in dirs:
                            dirs.remove(name)
                        continue
                    if name in dirs:  # absolute or escaping directory link: copy what it points to
                        dirs.remove(name)
                        self.tree(part, dest_root / rel, os.path.realpath(path), keep_links, skip)
                        continue
                if name in files:
                    self.file(part, dest_root / rel, path)

    def totals(self):
        out = {}
        for part, _, kind, _, size in self.entries:
            count, total = out.get(part, (0, 0))
            out[part] = (count + 1, total + size)
        return out


# Development tools the play launcher never loads (it runs Vite, which transpiles with its own esbuild).
DEV_TOOL = re.compile(
    r'(^|/)(typescript|prettier|vitest|tsx|playwright|playwright-core|@playwright|@vitest|@types)(/|$)'
    r'|(^|/)\.pnpm/(typescript|prettier|vitest|tsx|playwright|playwright-core)@[^/]*(/|$)'
    r'|(^|/)\.pnpm/@(playwright|vitest|types)\+[^/]*(/|$)'
    r'|(^|/)\.pnpm/(@esbuild\+[^/]*|esbuild)@0\.28\.[^/]*(/|$)'  # tsx's esbuild; Vite keeps its own
)


def dev_tool(rel):
    return bool(DEV_TOOL.search(rel))


def plan_code(plan, code):
    if not (code / 'scripts/remaster/native/play-native.mjs').is_file():
        die(f'--code is not a checkout of this project: {code}')
    listed = subprocess.run(['git', '-C', str(code), 'ls-files', '-z'], check=True, capture_output=True).stdout
    for rel in sorted(p for p in listed.decode().split('\0') if p):
        path = code / rel
        if path.is_symlink():
            plan.link('code', Path('code') / rel, os.readlink(path))
        elif path.is_file():
            plan.file('code', Path('code') / rel, path)
    modules = [code / 'node_modules'] + sorted((code / 'packages').glob('*/node_modules'))
    for module_dir in modules:
        if module_dir.is_dir():
            plan.tree('code', Path('code') / module_dir.relative_to(code), module_dir, keep_links=True, skip=dev_tool)
    built = ['packages/native-host/build/ddraw.dll', 'packages/native-host/build/ra2launch.exe']
    for rel in built:
        if (code / rel).is_file():
            plan.file('code', Path('code') / rel, code / rel)
        else:
            plan.missing.append(f'code: {rel} not built (run the normal launcher once on this machine)')
    for rel in ['packages/relay/dist', '.vite']:
        if (code / rel).is_dir():
            plan.tree('code', Path('code') / rel, code / rel, keep_links=False)
        elif rel != '.vite':
            plan.missing.append(f'code: {rel} not built (pnpm --filter relay-package run build:lib)')


def plan_node(plan, tarball):
    if not tarball:
        plan.notes.append('node: none packed; the target uses an installed Node 20+ (official .pkg or Homebrew)')
        return
    tarball = Path(tarball)
    if not tarball.is_file():
        plan.missing.append(f'node: {tarball} not found')
        return
    with tarfile.open(tarball) as archive:
        for member in archive.getmembers():
            parts = Path(member.name).parts[1:]  # drop node-v…-darwin-arm64/
            if not parts or parts[-1].startswith('._'):  # AppleDouble entries from macOS tar
                continue
            dest = Path('node', *parts)
            if member.issym():
                plan.link('node', dest, member.linkname)
            elif member.isfile():
                plan.entries.append(('node', dest, 'tar', f'{tarball}::{member.name}', member.size))


def compressed_terrain(map_dir):
    try:
        return bool(json.loads((map_dir / 'materials.json').read_text()).get('terrainMapCompressed'))
    except (OSError, ValueError):
        return False


def farm_maps(farm, theatres):
    found = []
    for entry in sorted(farm.iterdir()):
        manifest = entry / 'manifest.json'
        if not manifest.is_file() or any(k in entry.name for k in ('-test', '-ubake', 'archived')):
            continue
        try:
            theatre = json.loads(manifest.read_text()).get('theater', '')
        except (OSError, ValueError):
            continue
        if theatre in theatres:
            found.append(entry.name)
    return found


def plan_hd(plan, farm, theatres, maps, mode, map_home=None, maps_only=False):
    lib = farm / '_library'
    for name in [] if maps_only else list(theatres) + ['common']:
        if not (lib / name).is_dir():
            plan.missing.append(f'hd: {lib / name} missing')
            continue
        if mode == 'mini' and name != 'common':
            plan_library_mini(plan, Path('hd/_library') / name, lib / name)
        else:
            plan.tree('hd', Path('hd/_library') / name, lib / name, keep_links=False)
    for name in [] if maps_only else ['_ui', 'vehicles-pages']:
        if (farm / name).is_dir():
            plan.tree('hd', Path('hd') / name, farm / name, keep_links=False)
        else:
            plan.missing.append(f'hd: {farm / name} missing')
    for name in maps:
        home = (map_home or {}).get(name, farm)
        if mode == 'mini':
            plan_map_mini(plan, Path('hd') / name, home / name)
        else:
            plan.tree('hd', Path('hd') / name, home / name, keep_links=False)
    if mode == 'mini':
        # Block files are written gzip'd only (the page server answers <name>.hdtc from <name>.hdtc.gz).
        plan.entries = [gzip_entry(entry) for entry in plan.entries]


BLOCK_SIDE = {'astc4x4': 4, 'bc4': 4, 'bc7': 4, 'bc3': 4}
GZ_RATIO = 0.3  # dry-run estimate for gzip'd block files (measured 28 % on full m1 pages, mem5 round 4)
HALF_PNG_RATIO = 0.27  # dry-run estimate for a PNG written at half size


def gzip_entry(entry):
    part, dest, kind, source, size = entry
    if part != 'hd' or not str(dest).endswith('.hdtc') or kind not in ('file', 'hardlink', 'strip'):
        return entry
    if kind == 'hardlink':
        return (part, Path(f'{dest}.gz'), kind, f'{source}.gz', 0)
    return (part, Path(f'{dest}.gz'), kind + '+gz', source, int(size * GZ_RATIO))


def hdtc_header(path):
    with open(path, 'rb') as handle:
        head = handle.read(20)
    if len(head) < 20:
        return None
    magic, version, width, height, levels = struct.unpack('<5I', head)
    return (width, height, levels) if magic == 0x43544448 and version == 1 else None


def runtime_strings(directory, names):
    found = set()
    for name in names:
        path = directory / name
        if not path.is_file():
            continue
        stack = [json.loads(path.read_text())]
        while stack:
            item = stack.pop()
            if isinstance(item, str):
                found.add(item)
            elif isinstance(item, dict):
                stack.extend(item.values())
            elif isinstance(item, list):
                stack.extend(item)
    return found


def plan_library_mini(plan, dest, source):
    """What hd-tier=mini loads from one theatre library (see the module docstring)."""
    library = json.loads((source / 'library.json').read_text())
    taken = set()
    planned = set()  # a page file shared by two atlas entries is written once

    def add(kind, name, size):
        if name not in planned:
            planned.add(name)
            plan.entries.append(('hd', dest / name, kind, str(source / name), size))
    formats = set()
    for ref in library.get('spriteAtlasesHd') or []:
        if not ref or (ref.get('scale') or 2) < 2:
            continue
        compressed = ref.get('compressed') or {}
        variants = [v for kind in ('color', 'remap', 'greyMask') for v in compressed.get(kind) or []]

        def strippable(variant):
            head = hdtc_header(source / variant['file'])
            side = BLOCK_SIDE.get(variant['format'])
            return (head and side and 'width' not in variant and 'height' not in variant
                    and head[0] == ref['width'] and head[1] == ref['height'] and head[2] >= 2
                    and (head[0] >> 1) % side == 0 and (head[1] >> 1) % side == 0)

        keep_blocks = bool(compressed.get('color')) and all(strippable(v) for v in variants)
        if keep_blocks:
            for variant in variants:
                add('strip', variant['file'], os.path.getsize(source / variant['file']) // 4)
                taken.add(variant['file'])
                formats.add(variant['format'])
            if not compressed.get('remap'):
                add('half-png', ref['remap'], int(os.path.getsize(source / ref['remap']) * HALF_PNG_RATIO))
        else:
            ref.pop('compressed', None)
            for name in (ref['file'], ref['remap']):
                add('half-png', name, int(os.path.getsize(source / name) * HALF_PNG_RATIO))
        taken.update({ref['file'], ref['remap']} | {v['file'] for v in variants})
        ref['stored'] = 'half'
    if formats:
        library['packageRequires'] = sorted(formats)
    plan.entries.append(('hd', dest / 'library.json', 'json', json.dumps(library, separators=(',', ':')), 0))
    taken.add('library.json')
    # Everything else the runtime JSON references (palettes, lit-window masks, depth template …), unchanged; the
    # material sidecar (normals.json) and its pages are not shipped: the mini tier never draws them.
    for name in sorted(runtime_strings(source, ['library.json', 'windows.json', 'sprites-hd.json']) - taken):
        # '../common/…' names point into the common library, which is shipped whole on its own.
        if '..' not in Path(name).parts and (source / name).is_file():
            plan.file('hd', dest / name, source / name)
    for name in ['windows.json', 'sprites-hd.json']:
        if (source / name).is_file():
            plan.file('hd', dest / name, source / name)


def plan_map_mini(plan, dest, source):
    """A map cache without the large terrain pictures its runtime JSON does not name, nor the tools' notes."""
    named = runtime_strings(source, ['manifest.json', 'materials.json', 'lights.json', 'windows.json'])
    # materials.json's terrain picture replaces the manifest's (ra2/cache.ts resolveTerrainMaterials): the manifest's
    # own is then never read.
    try:
        override = json.loads((source / 'materials.json').read_text()).get('terrainMap')
        base = json.loads((source / 'manifest.json').read_text()).get('terrainMap', {}).get('file')
        if override and base and override != base:
            named.discard(base)
    except (OSError, ValueError, AttributeError):
        pass
    tool_notes = re.compile(r'^(prepare|trees2-install|trees2-rollback)\.json$|^\.')

    def skip(rel):
        name = rel.split('/')[-1]
        return '/' not in rel and (tool_notes.match(name) or (name.startswith('terrain-map') and name not in named))

    plan.tree('hd', dest, source, keep_links=False, skip=skip)


def plan_app(plan, part, dest, source):
    if not source or not Path(source).is_dir():
        plan.missing.append(f'{part}: {source} not found')
        return
    plan.tree(part, Path(dest), Path(source), keep_links=True)


def plan_templates(plan):
    for template, name in [('start.command', '启动-红警2高清-MacMini.command'), ('selfcheck.command', '首次自检.command'),
                           ('README.zh-CN.txt', '使用说明.txt'), ('setup_runtime.sh', 'setup_runtime.sh')]:
        plan.file('launcher', Path(name), HERE / template)


def strip_level0(data):
    """HDTC v1 without its first mip level (parseBlockTexture's layout: header, then length-prefixed levels)."""
    magic, version, width, height, levels = struct.unpack_from('<5I', data)
    (length,) = struct.unpack_from('<I', data, 20)
    rest = data[24 + length:]
    return struct.pack('<5I', magic, version, max(1, width >> 1), max(1, height >> 1), levels - 1) + rest


def transform(job):
    kind, source, target = job
    if kind == 'half-png':
        from PIL import Image  # only the mini build needs Pillow
        Image.MAX_IMAGE_PIXELS = None
        with Image.open(source) as image:
            image.load()
            half = image.resize((max(1, image.width >> 1), max(1, image.height >> 1)), Image.Resampling.LANCZOS)
        half.save(target, optimize=False, compress_level=6)
        return
    data = Path(source).read_bytes()
    if kind.startswith('strip'):
        data = strip_level0(data)
    if kind.endswith('+gz'):
        with gzip.open(target, 'wb', compresslevel=6) as handle:
            handle.write(data)
    else:
        target.write_bytes(data)


def write(plan, out, workers=3):
    out.mkdir(parents=True, exist_ok=False)
    archives = {}
    jobs = []
    try:
        for index, (part, dest, kind, source, _) in enumerate(plan.entries):
            target = out / dest
            target.parent.mkdir(parents=True, exist_ok=True)
            if kind == 'link':
                os.symlink(source, target)
            elif kind == 'hardlink' and str(source).endswith('.gz'):
                continue  # linked after the transforms below
            elif kind == 'hardlink':
                try:
                    os.link(out / source, target)
                except OSError:
                    shutil.copy2(out / source, target)
            elif kind == 'json':
                target.write_text(source)
            elif kind in ('file+gz', 'strip+gz', 'strip'):
                jobs.append((kind, source, target))
            elif kind == 'half-png':
                jobs.append((kind, source, target))
            elif kind == 'tar':
                tar_path, member = source.split('::', 1)
                archive = archives.get(tar_path) or archives.setdefault(tar_path, tarfile.open(tar_path))
                with archive.extractfile(member) as src, open(target, 'wb') as dst:
                    shutil.copyfileobj(src, dst, 1 << 22)
                info = archive.getmember(member)
                os.chmod(target, info.mode & 0o777)
            else:
                shutil.copy2(source, target, follow_symlinks=True)
            if index % 5000 == 0:
                print(f'  {index}/{len(plan.entries)} {dest}', flush=True)
    finally:
        for archive in archives.values():
            archive.close()
    # Transformed HD files (gzip, level-0 strip, half-size PNG) in a few threads: zlib and Pillow release the GIL.
    deferred = [entry for entry in plan.entries if entry[2] == 'hardlink' and str(entry[3]).endswith('.gz')]
    with ThreadPoolExecutor(max_workers=workers) as pool:
        for done, _ in enumerate(pool.map(transform, jobs)):
            if done % 100 == 0:
                print(f'  transformed {done}/{len(jobs)}', flush=True)
    for part, dest, kind, source, _ in deferred:  # repeats of a gzip'd file, linked once the first exists
        try:
            os.link(out / source, out / dest)
        except OSError:
            shutil.copy2(out / source, out / dest)
    for name in ['启动-红警2高清-MacMini.command', '首次自检.command', 'setup_runtime.sh', '安装地图到游戏包.command']:
        if (out / name).exists():
            os.chmod(out / name, 0o755)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--code', required=True, type=Path)
    parser.add_argument('--farm', required=True, type=Path)
    parser.add_argument('--wine-app', required=True, type=Path, help='the Wine .app bundle folder')
    parser.add_argument('--game', type=Path, help="the player's own game folder (gamemd.exe inside)")
    parser.add_argument('--no-game', action='store_true', help='leave the game out; the target asks for its folder')
    parser.add_argument('--node-tarball', help='official node-v<version>-darwin-arm64.tar.gz (or .tar.xz)')
    parser.add_argument('--theatres', default='temperate,snow')
    parser.add_argument('--maps', help='comma-separated map folder names (default: --map-file, else all)')
    parser.add_argument('--map-file', type=Path, help='one map folder name per line')
    parser.add_argument('--out', type=Path, help='package folder to create (must not exist)')
    parser.add_argument('--dry-run', action='store_true')
    parser.add_argument('--list', type=Path, help='dry run: write every file with its size here (TSV)')
    parser.add_argument('--map-farm', type=Path, action='append', default=[],
                        help='further farms searched for --maps after --farm (e.g. one with more compressed maps)')
    parser.add_argument('--maps-only', action='store_true',
                        help='a map add-on for an installed package: only the maps (and install script), no code/library')
    parser.add_argument('--exclude-maps', type=Path, help='map list file whose maps are left out (already installed)')
    parser.add_argument('--hd-mode', choices=['mini', 'copy'], default='mini',
                        help='mini: only what hd-tier=mini loads (default); copy: the farm subset as it is')
    parser.add_argument('--workers', type=int, default=3)
    parser.add_argument('--floor-gib', type=float, default=20, help='refuse to build below this much free space left')
    args = parser.parse_args()

    theatres = [t for t in args.theatres.split(',') if t]
    available = farm_maps(args.farm, theatres)
    map_home = {name: args.farm for name in available}
    for extra in args.map_farm:
        # A farm also links the maps it did not rebuild: its copy wins only when it has compressed terrain and the
        # current one does not.
        for name in farm_maps(extra, theatres):
            if name not in map_home or (compressed_terrain(extra / name) and not compressed_terrain(map_home[name] / name)):
                map_home[name] = extra
        available = sorted(set(available) | set(map_home))
    if args.maps:
        maps = [m for m in args.maps.split(',') if m]
    elif args.map_file:
        maps = [line.strip() for line in args.map_file.read_text().splitlines() if line.strip() and not line.startswith('#')]
    else:
        maps = available
    if args.exclude_maps:
        skip = {line.strip() for line in args.exclude_maps.read_text().splitlines() if line.strip() and not line.startswith('#')}
        maps = [m for m in maps if m not in skip]
    plain = [m for m in maps if m in map_home and not compressed_terrain(map_home[m] / m)]
    print('maps without compressed terrain (larger GPU texture): ' + (', '.join(plain) or 'none'))
    unknown = [m for m in maps if m not in available]
    if unknown:
        die(f'maps not in the farm for {theatres}: {", ".join(unknown)}')

    plan = Plan()
    if args.maps_only:
        # A map add-on for an installed package: its maps under hd/, a script that copies them in, and its note.
        for template, name in [('install_maps.command', '安装地图到游戏包.command'), ('地图扩充包说明.txt', '地图扩充包说明.txt')]:
            plan.file('launcher', Path(name), HERE / template)
        plan_hd(plan, args.farm, theatres, maps, args.hd_mode, map_home, maps_only=True)
    else:
        plan_templates(plan)
        plan_code(plan, args.code.resolve())
        plan_node(plan, args.node_tarball)
        plan_app(plan, 'wine', Path('wine') / args.wine_app.name, args.wine_app)
    if args.maps_only:
        pass
    elif not args.no_game:
        if not args.game or not (args.game / 'gamemd.exe').is_file():
            die('--game must hold gamemd.exe (or pass --no-game)')
        plan.tree('game', Path('game/YURI'), args.game, keep_links=False)
    if not args.maps_only:
        plan_hd(plan, args.farm, theatres, maps, args.hd_mode, map_home)

    totals = plan.totals()
    grand = sum(total for _, total in totals.values())
    print(f'maps ({len(maps)} of {len(available)} {"/".join(theatres)}): {", ".join(maps)}')
    for part in ['launcher', 'code', 'node', 'wine', 'game', 'hd']:
        if part in totals:
            count, total = totals[part]
            print(f'  {part:9s} {count:7d} entries {total / GIB:8.2f} GiB')
    print(f'  {"total":9s} {len(plan.entries):7d} entries {grand / GIB:8.2f} GiB ({grand / 1e9:.1f} GB)')
    for line in plan.missing:
        print(f'  MISSING  {line}')
    for line in plan.notes:
        print(f'  NOTE     {line}')

    if args.dry_run:
        if args.list:
            with open(args.list, 'w') as listing:
                listing.write('part\tpath\tkind\tbytes\tsource\n')
                for part, dest, kind, source, size in plan.entries:
                    shown = '(generated)' if kind == 'json' else source
                    listing.write(f'{part}\t{dest}\t{kind}\t{size}\t{shown}\n')
                listing.write(f'total\t\t\t{grand}\t\n')
            print(f'full list: {args.list}')
        return
    if plan.missing:
        die('inputs are missing (see MISSING above); nothing written')
    if not args.out:
        die('--out is required to build')
    free = shutil.disk_usage(args.out.parent).free
    if free - grand < args.floor_gib * GIB:
        die(f'{args.out.parent} has {free / GIB:.1f} GiB free; the package needs {grand / GIB:.1f} GiB and '
            f'{args.floor_gib:.0f} GiB must stay free')
    write(plan, args.out, args.workers)
    inodes = {f.lstat().st_ino: f.lstat().st_size for f in args.out.rglob('*') if f.is_file() and not f.is_symlink()}
    measured = sum(inodes.values())
    print(f'measured on disk (hard links once): {measured / GIB:.2f} GiB')
    print(f'package written: {args.out}')


if __name__ == '__main__':
    main()
