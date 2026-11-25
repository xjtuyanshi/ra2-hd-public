#!/bin/bash
# First-run self-check for a play package (scripts/remaster/macmini/pack.py). Writes 自检记录-<time>.txt next to
# this file: machine, memory, displays, disk, Chrome, Node, Rosetta and a real Wine start in a throw-away prefix
# (deleted afterwards; the game's own prefix is created by the launcher, which refuses folders it did not create).
# It changes nothing else on the Mac. Messages are in Chinese for the player.
PKG="$(cd "$(dirname "$0")" && pwd -P)"
LOG="$PKG/自检记录-$(date +%Y%m%d-%H%M%S).txt"
WINE="$(ls -d "$PKG"/wine/*.app/Contents/Resources/wine/bin/wine 2>/dev/null | head -1)"
PROBLEMS=()
exec > >(tee "$LOG") 2>&1
note() { PROBLEMS+=("$1"); echo "!! $1"; }
section() { echo; echo "== $1"; }

echo "红警2高清 Mac mini 游戏包 首次自检  $(date '+%Y-%m-%d %H:%M:%S %z')"
echo "游戏包位置：$PKG"

section '准备运行环境（缺什么，联网时按一次回车即可自动准备）'
bash "$PKG/setup_runtime.sh" "$PKG" || echo '（准备没有全部完成，见上面的说明；问题会列在最后。）'

section '机器'
sw_vers 2>/dev/null
echo "芯片：$(sysctl -n machdep.cpu.brand_string 2>/dev/null)  架构：$(uname -m)  型号：$(sysctl -n hw.model 2>/dev/null)"
[ "$(uname -m)" = arm64 ] || note '不是 Apple 芯片的 Mac；游戏包只支持 M 系列。'

section '内存'
MEM=$(sysctl -n hw.memsize 2>/dev/null)
echo "总内存：$((MEM / 1073741824)) GiB"
memory_pressure -Q 2>/dev/null | tail -1
vm_stat 2>/dev/null | head -12
echo "交换：$(sysctl -n vm.swapusage 2>/dev/null)"
echo '占内存最多的 8 个程序（MiB）：'
ps -axm -o rss=,comm= 2>/dev/null | head -8 | while read -r rss comm; do printf '  %6d  %s\n' "$((rss / 1024))" "${comm##*/}"; done
[ "$((MEM / 1073741824))" -ge 16 ] || note '内存少于 16 GB；省显存画质也可能不够。'

section '显示器'
system_profiler SPDisplaysDataType 2>/dev/null | grep -E 'Chipset Model|Display Type|Resolution|UI Looks like|Main Display|Mirror|Online' | sed 's/^ */  /'

section '磁盘'
df -h "$PKG" | tail -1
FREE_G=$(df -g "$PKG" | tail -1 | awk '{print $4}')
echo "剩余：${FREE_G} GB"
[ "${FREE_G:-0}" -ge 10 ] || note '游戏包所在磁盘剩余不足 10 GB；Wine 环境和记录需要空间。'

section '游戏包内容'
[ -w "$PKG" ] || note '游戏包在只读位置（还在 .dmg 里？）；请先把文件夹拖到「文稿」。'
for part in code wine game/YURI hd; do
  if [ -e "$PKG/$part" ]; then echo "  ${part}：$(du -sh "$PKG/$part" 2>/dev/null | cut -f1)"; else note "游戏包缺少 $part"; fi
done
[ -f "$PKG/game/YURI/gamemd.exe" ] || [ -n "$RA2_GAME_DIR" ] || note '没有 game/YURI/gamemd.exe（自己的游戏文件夹）。'
ls "$PKG"/hd 2>/dev/null | grep -v '^_' | grep -v vehicles-pages | head -40 | tr '\n' ' '; echo

section 'Chrome'
CHROME=''
for app in "/Applications/Google Chrome.app" "$HOME/Applications/Google Chrome.app" "$PKG/runtime/Google Chrome.app"; do [ -d "$app" ] && CHROME="$app" && break; done
[ -n "$CHROME" ] || CHROME="$(mdfind "kMDItemCFBundleIdentifier == 'com.google.Chrome'" 2>/dev/null | head -1)"
if [ -n "$CHROME" ]; then
  echo "  $CHROME  版本 $(defaults read "$CHROME/Contents/Info" CFBundleShortVersionString 2>/dev/null)"
else
  note '没有 Google Chrome；联网后再双击一次本自检即可自动准备。'
fi

section 'Node'
export PATH="$PKG/runtime/node/bin:$PKG/node/bin:/usr/local/bin:/opt/homebrew/bin:$PATH"
NODE="$(command -v node)"
if [ -n "$NODE" ] && "$NODE" -e 'process.exit(+process.versions.node.split(".")[0] >= 20 ? 0 : 1)' 2>/dev/null; then
  echo "  $NODE $("$NODE" -v) $("$NODE" -p process.arch)"
else
  note '没有可用的 Node.js 20 以上；联网后再双击一次本自检即可自动准备。'
fi

section 'Rosetta 2（Wine 需要）'
if arch -x86_64 /usr/bin/true 2>/dev/null; then echo '  已安装'; else
  note '没有 Rosetta 2；请在「终端」运行 softwareupdate --install-rosetta --agree-to-license。'
fi

section 'Wine 启动测试（临时环境，测完删除）'
if [ -z "$WINE" ]; then note '游戏包缺少 Wine。'
else
  echo "  $WINE"
  xattr -p com.apple.quarantine "$WINE" >/dev/null 2>&1 && note 'Wine 带有「来自互联网」隔离标记，可能被系统拦截。'
  "$WINE" --version 2>&1 | head -1
  TEST="$(mktemp -d "${TMPDIR:-/tmp}/ra2-selfcheck-wine.XXXXXX")"
  START=$(date +%s)
  WINEPREFIX="$TEST" WINEDEBUG=-all WINEDLLOVERRIDES='mscoree,mshtml=' "$WINE" cmd.exe /c echo RA2_SELFCHECK_WINE_OK >"$TEST.out" 2>&1 &
  PID=$!
  while kill -0 "$PID" 2>/dev/null && [ $(( $(date +%s) - START )) -lt 300 ]; do sleep 2; done
  if kill -0 "$PID" 2>/dev/null; then kill "$PID" 2>/dev/null; note 'Wine 在 300 秒内没有完成启动。'; fi
  wait "$PID" 2>/dev/null
  WINEPREFIX="$TEST" "$(dirname "$WINE")/wineserver" -k >/dev/null 2>&1
  if grep -q RA2_SELFCHECK_WINE_OK "$TEST.out" 2>/dev/null; then echo "  Wine 正常，首次启动用时 $(( $(date +%s) - START )) 秒"
  else note 'Wine 测试没有通过。'; tail -15 "$TEST.out"; fi
  rm -rf "$TEST" "$TEST.out"
fi

section '结论'
if [ "${#PROBLEMS[@]}" -eq 0 ]; then
  echo '全部通过。可以双击「启动-红警2高清-MacMini.command」开始游戏。'
else
  echo "发现 ${#PROBLEMS[@]} 个问题："; for p in "${PROBLEMS[@]}"; do echo "  - $p"; done
fi
echo
echo "记录已保存：$LOG"
echo '请把这个记录文件发回。可以关闭本窗口。'
