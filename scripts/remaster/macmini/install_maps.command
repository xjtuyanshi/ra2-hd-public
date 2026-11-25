#!/bin/bash
# Map add-on installer (pack.py --maps-only): copies this add-on's hd/<map> folders into an installed play package's
# hd/ folder. Finds the package in the usual places or asks for it; never overwrites a map folder already there.
HERE="$(cd "$(dirname "$0")" && pwd -P)"
NAME='红警2高清-MacMini'
PKG=''
for c in "$HOME/Documents/$NAME" "$HOME/文稿/$NAME" "$HOME/RA2HD/$NAME" "$HOME/Desktop/$NAME" "$HOME/$NAME"; do
  [ -d "$c/hd/_library" ] && { PKG="$c"; break; }
done
if [ -z "$PKG" ]; then
  echo "没有在常见位置找到游戏包「${NAME}」。"
  echo '请把游戏包文件夹拖进这个窗口，然后按回车：'
  IFS= read -r PKG
  PKG="${PKG%/}"; PKG="${PKG//\\ / }"; PKG="${PKG#\'}"; PKG="${PKG%\'}"
fi
[ -d "$PKG/hd/_library" ] || { echo "这不是游戏包文件夹：$PKG"; echo '可以关闭本窗口。'; exit 1; }
echo "游戏包：$PKG"
FREE_K=$(df -k "$PKG" | awk 'NR==2{print $4}'); NEED_K=$(du -sk "$HERE/hd" | cut -f1)
[ "$FREE_K" -gt $((NEED_K + 2097152)) ] || { echo "磁盘空间不够：需要约 $((NEED_K / 1048576 + 2)) GB。"; exit 1; }
added=0; kept=0
for d in "$HERE"/hd/*/; do
  m="$(basename "$d")"
  if [ -e "$PKG/hd/$m" ]; then kept=$((kept + 1)); continue; fi
  printf '  %s … ' "$m"
  if ditto "$d" "$PKG/hd/.$m.part" && mv "$PKG/hd/.$m.part" "$PKG/hd/$m"; then echo 好; added=$((added + 1))
  else rm -rf "$PKG/hd/.$m.part"; echo 失败; fi
done
echo "完成：新增 ${added} 张地图，已有 ${kept} 张未改动。重新启动游戏后生效。可以关闭本窗口。"
