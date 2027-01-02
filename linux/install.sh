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
  *$'\n'*|*$'\r'*)
    echo "目录路径不能包含换行符" >&2
    exit 1
    ;;
esac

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

# --- 代码：已有目录直接用，git 仓库则快进更新，否则克隆公开仓库 ---
if [ -f "$INSTALL_DIR/server.ts" ] && [ ! -d "$INSTALL_DIR/.git" ]; then
  echo "==> 使用已有代码目录 $INSTALL_DIR"
elif [ -d "$INSTALL_DIR/.git" ]; then
  echo "==> 更新代码 $INSTALL_DIR"
  git -c "safe.directory=$INSTALL_DIR" -C "$INSTALL_DIR" pull --ff-only
else
  echo "==> 克隆 $REPO_URL 到 $INSTALL_DIR"
  git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
fi

# --- 依赖（生产模式只装 express）---
echo "==> 安装依赖"
(cd "$INSTALL_DIR" && npm install --omit=dev --no-audit --no-fund >/dev/null)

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
sleep 2

IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
echo
echo "==> 安装完成，服务状态：$(systemctl is-active jtlt.service)"
echo "    健康检查：curl http://127.0.0.1:$PORT/api/health"
echo "    APK 绑定地址：${IP:-<小主机局域网IP>}:$PORT"
echo "    首次配对码看日志：journalctl -u jtlt -n 30 --no-pager"
echo "    第一个绑定的设备自动成为管理员；数据在 $DATA_DIR，备份就是备份这个目录。"
