#!/usr/bin/env python3
"""Build (or list, with --dry-run) a self-contained play package for a second Mac.

The package is a folder that runs the native HD build without a development environment on the target:

  code/         tracked files of --code, its node_modules trees, the built native-host DLL/helper and relay library
  node/         an official Node.js macOS arm64 release, extracted from --node-tarball (never downloaded here)
  wine/         a copy of --wine-app (the Wine .app bundle the owner already uses)
  game/         a copy of --game, the player's own game folder (optional: --no-game, then the target asks for it)
  hd/           the HD cache subset: _library/<theatres>, _library/common, _ui, vehicles-pages and the chosen maps
  start/selfcheck .command files from this folder, copied next to them

Every file is resolved through symlinks (farms point into a shared content-hash store) and written once; later
copies of the same resolved file are hard links when the target volume allows it. Symlinks inside code/ (pnpm's
node_modules layout) and inside the Wine bundle are kept as relative links. Nothing is ever downloaded; a missing
input is reported, not fetched. --dry-run writes the full list (every file with its size) to --list and prints
the per-part totals; it creates nothing else.
"""
import argparse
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

    def file(self, part, dest, source):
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
            plan.tree('code', Path('code') / module_dir.relative_to(code), module_dir, keep_links=True)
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
        plan.missing.append('node: no --node-tarball given (official node-v<version>-darwin-arm64.tar.gz needed)')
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


def plan_hd(plan, farm, theatres, maps):
    lib = farm / '_library'
    for name in list(theatres) + ['common']:
        if not (lib / name).is_dir():
            plan.missing.append(f'hd: {lib / name} missing')
            continue
        plan.tree('hd', Path('hd/_library') / name, lib / name, keep_links=False)
    for name in ['_ui', 'vehicles-pages']:
        if (farm / name).is_dir():
            plan.tree('hd', Path('hd') / name, farm / name, keep_links=False)
        else:
            plan.missing.append(f'hd: {farm / name} missing')
    for name in maps:
        plan.tree('hd', Path('hd') / name, farm / name, keep_links=False)


def plan_app(plan, part, dest, source):
    if not source or not Path(source).is_dir():
        plan.missing.append(f'{part}: {source} not found')
        return
    plan.tree(part, Path(dest), Path(source), keep_links=True)


def plan_templates(plan):
    for template, name in [('start.command', '启动-红警2高清-MacMini.command'), ('selfcheck.command', '首次自检.command'),
                           ('README.zh-CN.txt', '使用说明.txt')]:
        plan.file('launcher', Path(name), HERE / template)


def write(plan, out):
    out.mkdir(parents=True, exist_ok=False)
    archives = {}
    try:
        for index, (part, dest, kind, source, _) in enumerate(plan.entries):
            target = out / dest
            target.parent.mkdir(parents=True, exist_ok=True)
            if kind == 'link':
                os.symlink(source, target)
            elif kind == 'hardlink':
                try:
                    os.link(out / source, target)
                except OSError:
                    shutil.copy2(out / source, target)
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
    for name in ['启动-红警2高清-MacMini.command', '首次自检.command']:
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
    parser.add_argument('--floor-gib', type=float, default=20, help='refuse to build below this much free space left')
    args = parser.parse_args()

    theatres = [t for t in args.theatres.split(',') if t]
    available = farm_maps(args.farm, theatres)
    if args.maps:
        maps = [m for m in args.maps.split(',') if m]
    elif args.map_file:
        maps = [line.strip() for line in args.map_file.read_text().splitlines() if line.strip() and not line.startswith('#')]
    else:
        maps = available
    unknown = [m for m in maps if m not in available]
    if unknown:
        die(f'maps not in the farm for {theatres}: {", ".join(unknown)}')

    plan = Plan()
    plan_templates(plan)
    plan_code(plan, args.code.resolve())
    plan_node(plan, args.node_tarball)
    plan_app(plan, 'wine', Path('wine') / args.wine_app.name, args.wine_app)
    if not args.no_game:
        if not args.game or not (args.game / 'gamemd.exe').is_file():
            die('--game must hold gamemd.exe (or pass --no-game)')
        plan.tree('game', Path('game/YURI'), args.game, keep_links=False)
    plan_hd(plan, args.farm, theatres, maps)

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

    if args.dry_run:
        if args.list:
            with open(args.list, 'w') as listing:
                listing.write('part\tpath\tkind\tbytes\tsource\n')
                for part, dest, kind, source, size in plan.entries:
                    listing.write(f'{part}\t{dest}\t{kind}\t{size}\t{source}\n')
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
    write(plan, args.out)
    print(f'package written: {args.out}')


if __name__ == '__main__':
    main()
