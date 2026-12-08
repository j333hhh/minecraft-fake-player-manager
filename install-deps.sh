#!/bin/sh
# =============================================================================
# install-deps.sh — minecraft-fake-player-manager (mfpm) 依赖安装脚本
#                   Cross-environment dependency installer
#
# 兼容性：纯 POSIX sh（sh / dash / bash / zsh / mksh 均可运行）
#   支持环境：Linux（含 WSL）、macOS、Android Termux、Windows 的 Git Bash / MSYS2
#
# 作用：
#   1) 检查操作系统类型
#   2) 检查 Node.js（>=18）与 npm；缺失时给出各平台安装指引（可加 --install-node 尝试自动装）
#   3) 安装项目依赖（有 package-lock.json 用 npm ci，否则 npm install）
#   4) 校验关键依赖并打印后续步骤
#
# 用法：
#   sh install-deps.sh                 # 检查 + 安装依赖
#   sh install-deps.sh --install-node  # Node 缺失时尝试用系统包管理器自动安装
#   sh install-deps.sh --production    # 只装运行依赖（不含 electron 等开发依赖）
#   sh install-deps.sh --dir ./xxx      # 指定项目目录（默认本脚本所在目录）
#
# 退出码：0=成功；1=环境/参数错误；2=依赖安装失败
# =============================================================================
set -u

# ---------- 颜色 ----------
ESC=$(printf '\033')
if [ -t 1 ]; then
  C_OK="${ESC}[32m"; C_WARN="${ESC}[33m"; C_ERR="${ESC}[31m"; C_DIM="${ESC}[2m"; C_RST="${ESC}[0m"
else
  C_OK=''; C_WARN=''; C_ERR=''; C_DIM=''; C_RST=''
fi
ok()   { echo "${C_OK}[OK]${C_RST}   $*"; }
warn() { echo "${C_WARN}[WARN]${C_RST} $*"; }
err()  { echo "${C_ERR}[ERR]${C_RST}  $*" >&2; }
info() { echo "${C_DIM}[..]${C_RST}   $*"; }

INSTALL_NODE=0
PRODUCTION=0
TARGET_DIR=""

while [ $# -gt 0 ]; do
  case "$1" in
    --install-node) INSTALL_NODE=1 ;;
    --production)   PRODUCTION=1 ;;
    --dir)          shift; [ $# -gt 0 ] || { err "--dir 需要一个目录参数"; exit 1; }; TARGET_DIR="$1" ;;
    --dir=*)        TARGET_DIR="${1#--dir=}" ;;
    -h|--help)
      echo "用法: sh install-deps.sh [--install-node] [--production] [--dir <项目目录>]"
      exit 0 ;;
    *) err "未知参数: $1"; exit 1 ;;
  esac
  shift
done

# ---------- 定位项目目录 ----------
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
[ -n "$TARGET_DIR" ] || TARGET_DIR="$SCRIPT_DIR"
[ -d "$TARGET_DIR" ] || { err "目录不存在: $TARGET_DIR"; exit 1; }
cd "$TARGET_DIR" || { err "无法进入目录: $TARGET_DIR"; exit 1; }
[ -f package.json ] || { err "当前目录没有 package.json：$TARGET_DIR"; exit 1; }
info "项目目录: $TARGET_DIR"

# ---------- 识别操作系统 ----------
OS=$(uname -s 2>/dev/null || echo unknown)
IS_TERMUX=0
IS_WSL=0
IS_MAC=0
IS_WIN=0
case "$OS" in
  Linux*)
    case "${PREFIX:-}" in *com.termux*) IS_TERMUX=1 ;; esac
    if [ "$IS_TERMUX" = "0" ] && grep -qiE 'microsoft|wsl' /proc/version 2>/dev/null; then IS_WSL=1; fi
    ;;
  Darwin*) IS_MAC=1 ;;
  MINGW*|MSYS*|CYGWIN*) IS_WIN=1 ;;
esac
if [ "$IS_TERMUX" = "1" ]; then OS_NAME="Android Termux"
elif [ "$IS_WSL" = "1" ]; then OS_NAME="Windows WSL"
elif [ "$IS_MAC" = "1" ]; then OS_NAME="macOS"
elif [ "$IS_WIN" = "1" ]; then OS_NAME="Windows (Git Bash/MSYS2)"
else OS_NAME="$OS"; fi
ok "操作系统: $OS_NAME"

# ---------- 检查 Node.js ----------
NODE_OK=0
if command -v node >/dev/null 2>&1; then
  NODE_VER=$(node -v 2>/dev/null | sed 's/^v//')
  NODE_MAJOR=$(echo "$NODE_VER" | cut -d. -f1)
  if [ -n "$NODE_MAJOR" ] && [ "$NODE_MAJOR" -ge 18 ] 2>/dev/null; then
    ok "Node.js v$NODE_VER (>=18)"
    NODE_OK=1
  else
    warn "Node.js 版本过低: v$NODE_VER（需要 >=18）"
  fi
else
  warn "未找到 Node.js"
fi

npm_bin="npm"
command -v npm >/dev/null 2>&1 || { command -v npm.cmd >/dev/null 2>&1 && npm_bin="npm.cmd"; }
if [ "$NODE_OK" = "1" ] && ! command -v "$npm_bin" >/dev/null 2>&1; then
  warn "找到 node 但没有 npm，请安装 npm（通常随 Node 一起安装）"
  NODE_OK=0
fi

# ---------- Node 缺失处理 ----------
if [ "$NODE_OK" = "0" ]; then
  err "Node.js >=18 与 npm 是必需依赖。"
  echo ""
  echo "各平台安装方式："
  if [ "$IS_TERMUX" = "1" ]; then
    echo "  Android Termux:  pkg update && pkg install nodejs-lts"
  elif [ "$IS_WIN" = "1" ]; then
    echo "  Windows:         从 https://nodejs.org/zh-cn 下载 LTS 安装包（或 winget install OpenJS.NodeJS.LTS）"
  elif [ "$IS_MAC" = "1" ]; then
    echo "  macOS:           brew install node   （或从 https://nodejs.org 下载）"
  else
    echo "  Debian/Ubuntu:   sudo apt-get install -y nodejs npm"
    echo "  Fedora/RHEL:     sudo dnf install -y nodejs npm"
    echo "  Arch:            sudo pacman -S nodejs npm"
    echo "  通用:            从 https://nodejs.org/zh-cn 下载 LTS"
  fi
  echo ""

  if [ "$INSTALL_NODE" = "1" ]; then
    info "尝试自动安装 Node.js ..."
    if [ "$IS_TERMUX" = "1" ]; then
      pkg update -y >/dev/null 2>&1; pkg install -y nodejs-lts >/dev/null 2>&1 && NODE_OK=1
    elif [ "$IS_MAC" = "1" ] && command -v brew >/dev/null 2>&1; then
      brew install node >/dev/null 2>&1 && NODE_OK=1
    elif command -v apt-get >/dev/null 2>&1; then
      SUDO=""; [ "$(id -u 2>/dev/null)" = "0" ] || command -v sudo >/dev/null 2>&1 && SUDO="sudo"
      $SUDO apt-get update -y >/dev/null 2>&1 && $SUDO apt-get install -y nodejs npm >/dev/null 2>&1 && NODE_OK=1
    elif command -v dnf >/dev/null 2>&1; then
      SUDO=""; [ "$(id -u 2>/dev/null)" = "0" ] || command -v sudo >/dev/null 2>&1 && SUDO="sudo"
      $SUDO dnf install -y nodejs npm >/dev/null 2>&1 && NODE_OK=1
    fi
    if [ "$NODE_OK" = "1" ]; then
      ok "Node.js 自动安装完成"
    else
      err "自动安装失败，请按上面的方式手动安装后重试。"
      exit 1
    fi
  else
    err "请先安装 Node.js >=18 与 npm，然后重新运行本脚本（或加 --install-node 尝试自动安装）。"
    exit 1
  fi
fi

command -v "$npm_bin" >/dev/null 2>&1 || { err "仍未找到 npm"; exit 1; }
ok "npm 版本: $("$npm_bin" -v 2>/dev/null)"

# ---------- 安装依赖 ----------
cd "$TARGET_DIR" || exit 1
info "开始安装依赖（可能需要几分钟，网络慢可先配置 npm 镜像）..."
if [ "$PRODUCTION" = "1" ]; then
  NPM_ARGS="--omit=dev"
else
  NPM_ARGS=""
fi

if [ -f package-lock.json ]; then
  info "检测到 package-lock.json，执行 npm ci ..."
  if "$npm_bin" ci $NPM_ARGS; then ok "依赖安装完成 (npm ci)"; else
    warn "npm ci 失败，回退到 npm install ..."
    "$npm_bin" install $NPM_ARGS || { err "依赖安装失败"; exit 2; }
    ok "依赖安装完成 (npm install)"
  fi
else
  info "执行 npm install ..."
  "$npm_bin" install $NPM_ARGS || { err "依赖安装失败"; exit 2; }
  ok "依赖安装完成 (npm install)"
fi

# ---------- 校验关键依赖 ----------
MISSING=""
for dep in express mineflayer minecraft-data socket.io adm-zip; do
  if [ -d "node_modules/$dep" ]; then :; else MISSING="$MISSING $dep"; fi
done
if [ -n "$MISSING" ]; then
  warn "以下依赖似乎未安装成功:$MISSING"
else
  ok "关键运行依赖已就位"
fi

if [ "$PRODUCTION" = "0" ]; then
  if [ -d node_modules/electron ]; then ok "electron 开发依赖已就位（可 npm run electron 启动桌面版）"
  else warn "未检测到 electron；如需桌面版请加 --production 不要加，或单独 npm install electron"; fi
  if [ -d node_modules/electron-builder ]; then ok "electron-builder 已就位（可 npm run dist:win 打包 Windows 安装包）"; fi
fi

echo ""
ok "全部完成。后续步骤："
echo "  • 直接以网页/服务方式运行：  npm start        （然后浏览器打开 http://localhost:3000）"
echo "  • 以桌面窗口运行：          npm run electron"
echo "  • 打包 Windows 安装包：      npm run dist:win  （产物在 dist/，需在 Windows 或配好 electron-builder 的环境）"
echo ""
echo "  模组（rec / fpui / fakeplayer）需 JDK21 + Gradle 编译，见 mod.7z。"
exit 0
