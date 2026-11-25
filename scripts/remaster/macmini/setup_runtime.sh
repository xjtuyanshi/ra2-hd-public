#!/bin/bash
# Sets up what a play package needs on a fresh Apple-silicon Mac, with the player's consent per item (one keypress:
# Enter = do it, anything else = skip). Called by selfcheck.command; usable on its own: setup_runtime.sh <package dir>.
#   1. Rosetta 2 (the Wine build is x86_64): Apple's `softwareupdate --install-rosetta --agree-to-license`.
#   2. Node.js: the current LTS (>= 20) macOS arm64 tarball from nodejs.org, checked against that release's
#      SHASUMS256.txt from the same host, unpacked into <package>/runtime/node. Nothing system-wide.
#   3. Google Chrome, only when no Chrome is installed: Google's universal dmg from dl.google.com, checked with
#      codesign and Gatekeeper (Google's team id), copied into <package>/runtime/Google Chrome.app. Nothing system-wide.
# Fixed official hosts only, no sudo. Offline: lists what is missing and stops. A failed download or check deletes the
# partial file. Tests: SETUP_YES=1 answers yes, SETUP_FORCE lists items to treat as missing, SETUP_BASE_NODE /
# SETUP_CHROME_URL point the sources at a local server.
set -u
PKG="${1:?package folder}"
RT="$PKG/runtime"
NODE_BASE="${SETUP_BASE_NODE:-https://nodejs.org/dist}"
CHROME_URL="${SETUP_CHROME_URL:-https://dl.google.com/chrome/mac/universal/stable/GGRO/googlechrome.dmg}"
GOOGLE_TEAM='EQHXZ8M8AV'
MISSING=()

ask() {  # ask "<what>" -> 0 for Enter
  echo
  echo "$1"
  if [ "${SETUP_YES:-}" = 1 ]; then echo '（自动：是）'; return 0; fi
  printf '按回车键开始，按其它键跳过：'
  local key=''
  IFS= read -r -s -n 1 key </dev/tty
  echo
  [ -z "$key" ]
}
online() { curl -fsS --max-time 10 -o /dev/null "$1" 2>/dev/null; }
fetch() {  # fetch <url> <file>: download with progress; a partial file is removed on failure
  if curl -fL --retry 2 --connect-timeout 20 --progress-bar -o "$2" "$1"; then return 0; fi
  rm -f "$2"; return 1
}

has_rosetta() { arch -x86_64 /usr/bin/true 2>/dev/null; }
node_ok() {
  local n
  for n in "$RT/node/bin/node" "$PKG/node/bin/node" /usr/local/bin/node /opt/homebrew/bin/node; do
    [ -x "$n" ] && "$n" -e 'process.exit(+process.versions.node.split(".")[0] >= 20 ? 0 : 1)' 2>/dev/null && return 0
  done
  return 1
}
system_chrome() {
  local app
  for app in "/Applications/Google Chrome.app" "$HOME/Applications/Google Chrome.app" "$RT/Google Chrome.app"; do
    [ -d "$app" ] && { echo "$app"; return 0; }
  done
  return 1
}

has_rosetta || MISSING+=(rosetta)
node_ok || MISSING+=(node)
system_chrome >/dev/null || MISSING+=(chrome)
# Tests: SETUP_FORCE="node chrome" treats those as missing on a machine that has them.
for item in ${SETUP_FORCE:-}; do [[ " ${MISSING[*]:-} " == *" $item "* ]] || MISSING+=("$item"); done
if [ "${#MISSING[@]}" -eq 0 ]; then echo '运行所需的 Rosetta 2、Node.js、Google Chrome 都已具备。'; exit 0; fi

echo "这台 Mac 还缺：${MISSING[*]}"
if ! online "$NODE_BASE/index.json" && ! online https://www.apple.com; then
  echo '现在没有联网，无法自动准备。连上网络后再双击一次本自检。'
  exit 2
fi
mkdir -p "$RT"
FAILED=0

if [[ " ${MISSING[*]} " == *" rosetta "* ]]; then
  if ask '缺 Rosetta 2（Wine 需要）。将用苹果官方命令 softwareupdate 安装（约 100 MB，来自 Apple；这表示同意 Apple 的 Rosetta 许可协议）。'; then
    if softwareupdate --install-rosetta --agree-to-license && has_rosetta; then echo 'Rosetta 2 已安装。'
    else
      FAILED=1
      echo '自动安装没有成功（可能需要管理员密码）。请打开「终端」，输入下面这一行，按回车，按提示输入开机密码：'
      echo '  softwareupdate --install-rosetta --agree-to-license'
    fi
  else echo '已跳过 Rosetta 2。'; fi
fi

if [[ " ${MISSING[*]} " == *" node "* ]]; then
  # The newest LTS release: index.json lists releases newest first; `lts` is false for the others.
  INDEX="$RT/.node-index.json"
  if fetch "$NODE_BASE/index.json" "$INDEX" 2>/dev/null; then
    VERSION="$(osascript -l JavaScript -e 'function run(a){const r=JSON.parse($.NSString.stringWithContentsOfFileEncodingError(a[0],4,null).js);const x=r.find(e=>e.lts&&+e.version.slice(1).split(".")[0]>=20&&(e.files||[]).includes("osx-arm64-tar"));return x?x.version:""}' "$INDEX" 2>/dev/null)"
  fi
  rm -f "$INDEX"
  if [ -z "${VERSION:-}" ]; then
    FAILED=1; echo '无法从 nodejs.org 读取 Node.js 版本列表，已跳过。稍后再双击一次本自检。'
  else
    FILE="node-$VERSION-darwin-arm64.tar.gz"
    if ask "缺 Node.js。将从 nodejs.org 下载官方 ${FILE}（约 50 MB），核对官方 SHA-256 后解压到游戏包的 runtime/node，不安装到系统。"; then
      SUMS="$RT/.SHASUMS256.txt"; TAR="$RT/.$FILE"
      if fetch "$NODE_BASE/$VERSION/SHASUMS256.txt" "$SUMS" && fetch "$NODE_BASE/$VERSION/$FILE" "$TAR"; then
        WANT="$(awk -v f="$FILE" '$2==f{print $1}' "$SUMS")"
        GOT="$(shasum -a 256 "$TAR" | awk '{print $1}')"
        if [ -n "$WANT" ] && [ "$WANT" = "$GOT" ]; then
          rm -rf "$RT/node" "$RT/.node-unpack"; mkdir -p "$RT/.node-unpack"
          if tar -xzf "$TAR" -C "$RT/.node-unpack" && mv "$RT/.node-unpack/node-$VERSION-darwin-arm64" "$RT/node" && "$RT/node/bin/node" -v >/dev/null; then
            echo "Node.js $VERSION 已放进游戏包（$RT/node），SHA-256 核对一致。"
          else FAILED=1; rm -rf "$RT/node"; echo 'Node.js 解压或试运行失败，已删除。'; fi
          rm -rf "$RT/.node-unpack"
        else FAILED=1; echo "Node.js 下载文件的 SHA-256 与官方不一致，已删除（官方 ${WANT:-无}，实际 ${GOT}）。"; fi
      else FAILED=1; echo 'Node.js 下载失败，已删除不完整的文件。'; fi
      rm -f "$SUMS" "$TAR"
    else echo '已跳过 Node.js。'; fi
  fi
fi

if [[ " ${MISSING[*]} " == *" chrome "* ]]; then
  if ask '缺 Google Chrome。将从 dl.google.com 下载 Google 官方安装映像（约 250 MB），核对 Google 的代码签名后放进游戏包的 runtime 文件夹，不装进「应用程序」。'; then
    DMG="$RT/.googlechrome.dmg"; MNT="$(mktemp -d "${TMPDIR:-/tmp}/ra2-chrome.XXXXXX")"
    if fetch "$CHROME_URL" "$DMG" && hdiutil attach -quiet -nobrowse -readonly -noautoopen -mountpoint "$MNT" "$DMG"; then
      APP="$MNT/Google Chrome.app"
      TEAM="$(codesign -dv "$APP" 2>&1 | sed -n 's/^TeamIdentifier=//p')"
      if [ -d "$APP" ] && codesign --verify --deep --strict "$APP" 2>/dev/null && spctl -a -t exec "$APP" 2>/dev/null && [ "$TEAM" = "$GOOGLE_TEAM" ]; then
        rm -rf "$RT/Google Chrome.app"
        if ditto "$APP" "$RT/Google Chrome.app"; then echo 'Google Chrome 已放进游戏包（runtime/Google Chrome.app），签名核对通过。'
        else FAILED=1; rm -rf "$RT/Google Chrome.app"; echo '复制 Chrome 失败（磁盘空间？）。'; fi
      else FAILED=1; echo "下载的 Chrome 签名核对没有通过（签名团队：${TEAM:-无}），已删除。"; fi
      hdiutil detach -quiet "$MNT" 2>/dev/null
    else FAILED=1; echo 'Chrome 下载或打开失败，已删除不完整的文件。'; fi
    rm -f "$DMG"; rmdir "$MNT" 2>/dev/null
  else echo '已跳过 Google Chrome。'; fi
fi
exit "$FAILED"
