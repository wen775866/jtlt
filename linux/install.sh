#!/usr/bin/env bash
# 家庭 AI 管家 · Linux 小主机一键安装后端
# 用法（Debian/Ubuntu，root 或 sudo）：
#   bash linux/install.sh
# 幂等：重复运行只会更新代码并重启服务，数据目录不动。
set -euo pipefail

REPO_URL="${JTLT_REPO_URL:-https://github.com/wen775866/jtlt.git}"
INSTALL_DIR="${JTLT_DIR:-/opt/jtlt}"
DATA_DIR="${JTLT_DATA_DIR:-/var/lib/jtlt}"
PORT="${JTLT_PORT:-3000}"
SERVICE_USER="jtlt"

if [ "$(id -u)" -ne 0 ]; then
  echo "请用 root 运行：sudo bash linux/install.sh" >&2
  exit 1
fi
if ! [[ "$PORT" =~ ^[0-9]+$ ]] || [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
  echo "无效端口 JTLT_PORT='$PORT'（须为 1~65535 的数字）" >&2
  exit 1
fi
case "$INSTALL_DIR$DATA_DIR" in
  *$'\n'*|*$'\r'*|*' '*)
    echo "目录路径不能包含空格或换行符（会写坏 systemd 服务文件）" >&2
    exit 1
    ;;
esac
if ! command -v apt-get >/dev/null 2>&1; then
  echo "没找到 apt-get：本脚本只支持 Debian/Ubuntu 系小主机。" >&2
  exit 1
fi
if ! command -v systemctl >/dev/null 2>&1; then
  echo "没找到 systemctl：需要带 systemd 的 Debian/Ubuntu（容器/WSL 里跑不了开机自启服务）。" >&2
  exit 1
fi
# 端口预检：已被别的程序占用就先说清楚，别装完才发现服务起不来
if command -v ss >/dev/null 2>&1 && ss -ltn 2>/dev/null | grep -q ":$PORT " && ! systemctl is-active --quiet jtlt.service 2>/dev/null; then
  echo "端口 $PORT 已被其他程序占用。换端口重试：JTLT_PORT=3001 sudo -E bash linux/install.sh" >&2
  exit 1
fi

# --- Node.js 22（后端需要 >= 22.18 直接运行 TypeScript）---
node_ok() {
  command -v node >/dev/null 2>&1 || return 1
  node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=18)?0:1)'
}
if ! node_ok; then
  echo "==> 安装 Node.js 22"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq curl ca-certificates gnupg git >/dev/null
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi
command -v git >/dev/null 2>&1 || { apt-get update -qq && apt-get install -y -qq git >/dev/null; }
echo "==> Node $(node --version)"

# --- 代码：优先用脚本自身所在仓库的代码（客户已 clone 下来的那份），
#     不用再连一次 GitHub；没有本地代码才克隆公开仓库 ---
SCRIPT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
if [ -f "$INSTALL_DIR/server.ts" ] && [ ! -d "$INSTALL_DIR/.git" ]; then
  echo "==> 使用已有代码目录 $INSTALL_DIR"
elif [ -d "$INSTALL_DIR/.git" ]; then
  echo "==> 更新代码 $INSTALL_DIR"
  git -c "safe.directory=$INSTALL_DIR" -C "$INSTALL_DIR" pull --ff-only
elif [ -f "$SCRIPT_DIR/server.ts" ] && [ "$SCRIPT_DIR" != "$INSTALL_DIR" ]; then
  echo "==> 复制本地代码 $SCRIPT_DIR 到 $INSTALL_DIR"
  mkdir -p "$INSTALL_DIR"
  (cd "$SCRIPT_DIR" && tar --exclude=.git --exclude=node_modules --exclude=data --exclude=dist -cf - .) | (cd "$INSTALL_DIR" && tar -xf -)
else
  echo "==> 克隆 $REPO_URL 到 $INSTALL_DIR（需要能访问 GitHub）"
  git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
fi

# --- 依赖（生产模式只装 express）---
echo "==> 安装依赖"
# npm ci 不改写 lockfile，之后 git pull 不会因本地改动失败；
# 国内网络慢可设 JTLT_NPM_REGISTRY=https://registry.npmmirror.com
if ! (cd "$INSTALL_DIR" && npm ci --omit=dev --no-audit --no-fund ${JTLT_NPM_REGISTRY:+--registry="$JTLT_NPM_REGISTRY"} >/dev/null); then
  echo "依赖安装失败，多半是网络问题。换镜像源重试：" >&2
  echo "  JTLT_NPM_REGISTRY=https://registry.npmmirror.com sudo -E bash linux/install.sh" >&2
  exit 1
fi

# --- 运行用户与数据目录（代码目录保持 root 所有只读，数据目录归 jtlt 专属）---
id "$SERVICE_USER" >/dev/null 2>&1 || useradd --system --home "$DATA_DIR" --shell /usr/sbin/nologin "$SERVICE_USER"
mkdir -p "$DATA_DIR"
chown -R "$SERVICE_USER:$SERVICE_USER" "$DATA_DIR"
chmod 700 "$DATA_DIR"
chmod -R a+rX "$INSTALL_DIR"

# --- systemd 服务：开机自启 + 崩溃自动重启 ---
cat > /etc/systemd/system/jtlt.service <<EOF
[Unit]
Description=家庭 AI 管家后端 (jtlt)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$SERVICE_USER
WorkingDirectory=$INSTALL_DIR
Environment=PORT=$PORT
Environment=DATA_DIR=$DATA_DIR
Environment=NODE_ENV=production
EnvironmentFile=-/etc/jtlt.env
ExecStart=$(command -v node) server.ts
Restart=on-failure
RestartSec=3
UMask=0077
NoNewPrivileges=true
ProtectSystem=full
ReadWritePaths=$DATA_DIR

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable jtlt.service >/dev/null
systemctl restart jtlt.service

# 健康检查：服务真起来了才报完成，起不来就打印日志并报错退出
HEALTHY=0
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then HEALTHY=1; break; fi
  sleep 1
done
if [ "$HEALTHY" -ne 1 ]; then
  echo "==> 服务没起来，最近日志：" >&2
  journalctl -u jtlt -n 20 --no-pager >&2 || true
  echo "常见原因：端口 $PORT 被占用、数据目录权限、Node 版本太旧。修好后重跑本脚本。" >&2
  exit 1
fi

IPS="$(hostname -I 2>/dev/null || true)"
echo
echo "==> 安装完成，服务状态：$(systemctl is-active jtlt.service)，健康检查通过"
echo "    APK 绑定地址（选和手机同一网段的那个 IP）："
for ip in $IPS; do echo "      $ip:$PORT"; done
echo "    首次配对码看日志：journalctl -u jtlt --no-pager | grep 配对码 | tail -1"
echo "    配对码 30 分钟过期；过期就 sudo systemctl restart jtlt 再看新码。"
echo "    第一个绑定的设备自动成为管理员；数据在 $DATA_DIR，备份就是备份这个目录。"

# 预配置（可选）：刷机工具生成的 jtlt-config.json 在 U 盘/当前目录时自动应用
# Tailscale/Cloudflare 域名/Worker AI/SSH；失败不影响后端已装好
if [ -f "$INSTALL_DIR/linux/firstboot.sh" ]; then
  echo
  echo "==> 检查预配置 jtlt-config.json（Tailscale/域名/Worker AI/SSH，填了才启用）"
  JTLT_PORT="$PORT" JTLT_DATA_DIR="$DATA_DIR" bash "$INSTALL_DIR/linux/firstboot.sh" || true
fi
