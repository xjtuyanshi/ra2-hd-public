#!/bin/bash
# Play-package launcher (scripts/remaster/macmini/pack.py copies this next to code/, node/, wine/, game/ and hd/).
# Every path is relative to this file, so the package runs from any folder or drive. Default look: the Mac mini
# memory preset (hd-tier=mini hd-evict=60-1024 hd-scale=0.75). RA2_MINI_OPTIONS overrides it (empty = full look);
# RA2_HDSTART=0 turns the four fast-start options off. Messages are in Chinese for the player.
PKG="$(cd "$(dirname "$0")" && pwd -P)"
WT="$PKG/code"
FARM="$PKG/hd"
GAME="${RA2_GAME_DIR:-$PKG/game/YURI}"
WINE="$(ls -d "$PKG"/wine/*.app/Contents/Resources/wine/bin/wine 2>/dev/null | head -1)"
PREFIX="$PKG/wine-prefix"
LOCK="$PKG/session.pid"
VIEW="${RA2_INT3_VIEW:-}"
SIZE="${RA2_INT3_SIZE:-auto}"
MINI_OPTIONS="${RA2_MINI_OPTIONS-hd-tier=mini hd-evict=60-1024 hd-scale=0.75}"
FAST_START="${RA2_HDSTART:-1}"
CHECK=0
MINI_ARGS=(); for o in $MINI_OPTIONS; do MINI_ARGS+=(--hd-option "$o"); done
# Node: the package's own (runtime/node from the self-check, or node/), else an installed Node (/usr/local/bin, Homebrew).
export PATH="$PKG/runtime/node/bin:$PKG/node/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"

stop_here() {
  echo
  echo "$1"
  echo '启动器已结束；可以直接关闭此窗口，处理上面的问题后重新双击启动。'
  exit 1
}

for arg in "$@"; do
  case "$arg" in
    --check) CHECK=1 ;;
    --help|-h)
      echo '用法：双击本文件启动；--check 只检查文件是否齐全，不启动游戏。'
      echo '默认 Mac mini 省显存画质；RA2_MINI_OPTIONS="" 为完整画质；RA2_HDSTART=0 关闭快速开局。'
      exit 0 ;;
    *) stop_here "未知参数：$arg" ;;
  esac
done
case "$FAST_START" in 0|1) ;; *) stop_here 'RA2_HDSTART 只能是 0 或 1。' ;; esac
VIEW_ARGS=()
case "$VIEW" in
  '') ;;
  classic|moderate|wide) VIEW_ARGS=(--view "$VIEW") ;;
  *) stop_here 'RA2_INT3_VIEW 只能是 classic、moderate 或 wide。' ;;
esac
if [ "$SIZE" = auto ]; then SIZE_ARGS=()
elif [[ "$SIZE" =~ ^[0-9]{3,4}x[0-9]{3,4}$ ]]; then SIZE_ARGS=(--size "$SIZE")
else stop_here 'RA2_INT3_SIZE 必须是 auto 或宽x高，例如 2560x1440。'
fi

[ "$(uname -m)" = arm64 ] || stop_here '这个游戏包只支持 Apple 芯片（M 系列）的 Mac。'
[ -w "$PKG" ] || stop_here '游戏包在只读位置（例如还在 .dmg 磁盘映像里）。请先把整个「红警2高清-MacMini」文件夹拖到「文稿」，再从那里双击启动。'
NODE="$(command -v node)"
[ -n "$NODE" ] || stop_here '找不到 Node.js。请联网后双击「首次自检.command」，按提示按回车即可自动准备。'
NODE_MAJOR="$("$NODE" -p 'process.versions.node.split(".")[0]' 2>/dev/null)"
[ "${NODE_MAJOR:-0}" -ge 20 ] 2>/dev/null || stop_here "Node 版本太旧或无法运行（${NODE}）。需要 Node 20 以上。"
[ -x "$WT/scripts/remaster/native/play-native.sh" ] || stop_here '游戏包里缺少程序代码（code 文件夹）。请重新复制完整的游戏包。'
[ -f "$WT/node_modules/vite/bin/vite.js" ] || stop_here '游戏包里的程序组件不完整（code/node_modules）。请重新复制完整的游戏包。'
[ -f "$WT/packages/native-host/build/ddraw.dll" ] && [ -f "$WT/packages/native-host/build/ra2launch.exe" ] ||
  stop_here '游戏包里缺少原生组件（ddraw.dll / ra2launch.exe）。请重新打包。'
[ -d "$FARM/_library" ] || stop_here '游戏包里缺少高清贴图（hd 文件夹）。请重新复制完整的游戏包。'
[ -f "$GAME/gamemd.exe" ] || stop_here "找不到游戏文件 gamemd.exe：$GAME
请把自己的尤里的复仇游戏文件夹放到游戏包的 game/YURI，或用 RA2_GAME_DIR=文件夹 指定。"
[ -n "$WINE" ] && [ -x "$WINE" ] || stop_here '游戏包里缺少 Wine（wine 文件夹）。请重新复制完整的游戏包。'
arch -x86_64 /usr/bin/true 2>/dev/null || stop_here 'Wine 需要苹果的 Rosetta 2。请联网后双击「首次自检.command」按提示安装，或在「终端」输入：softwareupdate --install-rosetta --agree-to-license'
CHROME=''
for app in "/Applications/Google Chrome.app" "$HOME/Applications/Google Chrome.app" "$PKG/runtime/Google Chrome.app"; do
  [ -d "$app" ] && CHROME="$app" && break
done
[ -n "$CHROME" ] || CHROME="$(mdfind "kMDItemCFBundleIdentifier == 'com.google.Chrome'" 2>/dev/null | head -1)"
[ -n "$CHROME" ] || stop_here '这台 Mac 上没有 Google Chrome。请联网后双击「首次自检.command」，按提示按回车即可自动准备。'

if [ "$CHECK" -eq 1 ]; then
  echo "游戏包：$PKG"
  echo "Node：$NODE $("$NODE" -v)；Chrome：$CHROME"
  echo "游戏：$GAME"
  echo "Wine：$WINE"
  echo "画质：${MINI_OPTIONS:-完整画质}；快速开局：$FAST_START"
  echo '文件检查通过；未启动任何程序。'
  exit 0
fi

if [ -f "$LOCK" ] && kill -0 "$(cat "$LOCK")" 2>/dev/null; then
  stop_here '游戏已经在另一个窗口运行。请先在那个窗口按 Ctrl-C。'
fi
printf '%s\n' "$$" > "$LOCK" || stop_here '无法在游戏包文件夹里写文件。请把游戏包放在可写的位置（例如自己的「文稿」或外接硬盘）。'
cleanup() { if [ "$(cat "$LOCK" 2>/dev/null)" = "$$" ]; then rm -f "$LOCK"; fi; }
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

unset RA2_NATIVE_WINE_BOTTLE WINEPREFIX CX_BOTTLE_PATH RA2_NATIVE_AGENT_PORT RA2_NATIVE_AGENT_TOKEN
unset RA2_NATIVE_AGENT_ORIGIN RA2_NATIVE_AGENT_HIDDEN RA2_NATIVE_AGENT_DESKTOP
export RA2_NATIVE_WINE="$WINE" RA2_NATIVE_WINE_PREFIX="$PREFIX" RA2_NATIVE_PREBUILT=1 RA2_NATIVE_CHROME_APP="$CHROME"
export RA2_NATIVE_GAME_DIR="$GAME" RA2_HD_CACHE_DIR="$FARM" RA2_HD_CURSOR_DIR=0 RA2_NATIVE_PORT_FIRST=15456
cd "$WT" || stop_here "无法进入程序文件夹：$WT"

echo '正在启动红警2高清（Mac mini 省显存画质）。Chrome 中点击「全屏开始」或「按当前窗口开始」。'
echo '退出请在本窗口按 Ctrl-C；只关 Chrome 标签页不会结束游戏。'
[ -d "$PREFIX" ] || echo '首次启动要准备 Wine 环境，需要几分钟，请保留本窗口。'
trap ':' INT TERM HUP
"$WT/scripts/remaster/native/play-native.sh" --owner --open --hd-option hd-veh=pages --hd-option hd-fx=faithful \
  --hd-option hd-hud=1 --hd-option hd-cmd=1 "${MINI_ARGS[@]}" \
  --hd-option "hd-start-preload=$FAST_START" --hd-option "hd-start-menu=$FAST_START" \
  --hd-option "hd-start-visible=$FAST_START" --hd-option "hd-start-cache=$FAST_START" \
  --game-setting Skirmish.ShortGame=yes "${VIEW_ARGS[@]}" "${SIZE_ARGS[@]}"
code=$?
trap 'exit 130' INT TERM HUP
[ "$code" -eq 0 ] || stop_here "游戏异常结束（退出码 ${code}）。请双击「首次自检.command」并把记录发回。"
echo '游戏已退出，可以直接关闭此窗口。'
