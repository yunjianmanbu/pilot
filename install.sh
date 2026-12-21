#!/usr/bin/env bash
#
# Pilot CLI 一键安装（Linux / macOS）
#
#   curl -fsSL https://download.medpilot.cc/pilot/cli/install.sh | bash
#
# 装完后直接执行 `pilot` 就会启动服务（等同 `pilot serve`，默认监听
# 127.0.0.1:46231，终端会打印控制台地址和 5 分钟有效的配对链接）。
#
# 环境变量：
#   PILOT_CLI_BASE_URL   清单与包的下载地址，默认 https://download.medpilot.cc/pilot/cli
#   PILOT_CLI_TARBALL    直接安装本地的 pilot-agent-<版本>.tgz（离线或自测用）
#
# 退出码：0 成功；1 环境不满足或安装失败。

set -euo pipefail

BASE_URL="${PILOT_CLI_BASE_URL:-https://download.medpilot.cc/pilot/cli}"
LOCAL_TARBALL="${PILOT_CLI_TARBALL:-}"
MIN_NODE_MAJOR=22
MIN_NODE_MINOR=12

log() { printf '%s\n' "$*"; }
fail() { printf '[FAIL] %s\n' "$*" >&2; exit 1; }

# ---------- 1. Node.js 22.12+ ----------

command -v node >/dev/null 2>&1 || fail "未找到 Node.js。请先安装 Node.js ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR} 或更高版本：https://nodejs.org/"
node -e '
  const [major, minor] = process.versions.node.split(".").map(Number)
  process.exit(major > 22 || (major === 22 && minor >= 12) ? 0 : 1)
' || fail "Node.js 版本过低（当前 $(node -v)），需要 v${MIN_NODE_MAJOR}.${MIN_NODE_MINOR} 或更高。"

command -v npm >/dev/null 2>&1 || fail "未找到 npm（通常随 Node.js 一起安装）。"

# ---------- 2. 下载并校验安装包 ----------

workdir="$(mktemp -d)"
trap 'rm -rf "$workdir"' EXIT

if [ -n "$LOCAL_TARBALL" ]; then
  [ -f "$LOCAL_TARBALL" ] || fail "PILOT_CLI_TARBALL 指向的文件不存在：$LOCAL_TARBALL"
  tgz="$LOCAL_TARBALL"
  version="local"
  log "使用本地安装包：$tgz"
else
  command -v curl >/dev/null 2>&1 || fail "未找到 curl，请先安装 curl 后重试。"

  manifest_json="$(curl -fsSL "$BASE_URL/latest.json")" || fail "无法下载发布清单：$BASE_URL/latest.json"
  IFS=$'\t' read -r version url sha256 < <(printf '%s' "$manifest_json" | node -e '
    let raw = ""
    process.stdin.on("data", (chunk) => (raw += chunk))
    process.stdin.on("end", () => {
      const m = JSON.parse(raw)
      process.stdout.write([m.version || "", m.url || "", m.sha256 || ""].join("\t") + "\n")
    })
  ') || fail "发布清单不是合法 JSON：$BASE_URL/latest.json"
  [ -n "${url:-}" ] || fail "发布清单里没有下载地址：$BASE_URL/latest.json"

  tgz="$workdir/$(basename "$url")"
  log "下载 Pilot CLI ${version}：$url"
  curl -fsSL -o "$tgz" "$url" || fail "下载失败：$url"

  actual=""
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$tgz" | awk '{print $1}')"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$tgz" | awk '{print $1}')"
  elif command -v openssl >/dev/null 2>&1; then
    actual="$(openssl dgst -sha256 "$tgz" | awk '{print $NF}')"
  fi
  if [ -n "$actual" ] && [ -n "${sha256:-}" ]; then
    [ "$actual" = "$sha256" ] || fail "安装包 SHA-256 不匹配：实际 $actual，清单 $sha256"
    log "SHA-256 校验通过"
  else
    log "[WARN] 本机缺少校验工具，已跳过 SHA-256 校验"
  fi
fi

# ---------- 3. 全局安装 ----------

install_globally() {
  if npm install -g "$tgz" --no-fund --no-audit; then
    return 0
  fi
  # 全局目录（如 /usr/lib/node_modules）通常要管理员权限：有 sudo 就自动重试一次。
  if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then
    log "当前用户无权写入 npm 全局目录，改用 sudo 重试..."
    sudo npm install -g "$tgz" --no-fund --no-audit
    return $?
  fi
  return 1
}

log "安装到 npm 全局目录（$(npm config get prefix)）..."
install_globally || fail "npm install -g 失败。可改用：npm config set prefix ~/.npm-global 并把 ~/.npm-global/bin 加入 PATH 后重试。"

# ---------- 4. 确认命令可用 ----------

if pilot --version >/dev/null 2>&1; then
  log "Pilot CLI 已安装：$(pilot --version)"
else
  bin_dir="$(npm config get prefix)/bin"
  case ":$PATH:" in
    *":$bin_dir:"*) ;;
    *) log "[WARN] npm 全局命令目录不在 PATH 里，请把 $bin_dir 加入 PATH 后重新打开终端。" ;;
  esac
  fail "安装完成，但 shell 里还没有找到 pilot 命令。请把 $(npm config get prefix)/bin 加入 PATH 后重试，或重新打开终端。"
fi

log ""
log "直接用 pilot 启动服务（等同 pilot serve）："
log "  pilot                 # 当前目录作为工作区，仅监听本机 127.0.0.1:46231"
log "  pilot --port 8080     # 指定端口"
log "  pilot --server        # 允许局域网其他机器访问"
log "  pilot --help          # 全部选项"
