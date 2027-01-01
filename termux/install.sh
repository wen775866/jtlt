#!/data/data/com.termux/files/usr/bin/bash
# 家庭AI管家后端 · Termux 一键安装（闲置手机当后端）
# 用法：在代码目录里运行  bash termux/install.sh
set -e
cd "$(dirname "$0")/.."
APP_DIR="$(pwd)"
DATA_DIR="${DATA_DIR:-$HOME/jtlt-data}"
PORT="${PORT:-3000}"

if [ ! -f server.ts ]; then
  echo "没找到 server.ts，请在 jtlt 代码目录里运行：bash termux/install.sh"
  exit 1
fi

echo "== 1/4 安装 Node.js 和工具（第一次比较慢）=="
pkg update -y
pkg install -y nodejs-lts git curl || pkg install -y nodejs git curl
node --version
node -e 'const [M,m]=process.versions.node.split(".").map(Number); if (M<22||(M===22&&m<18)) { console.error("需要 Node.js 22.18 及以上，当前版本:", process.versions.node); process.exit(1); }'

echo "== 2/4 安装后端依赖（只有 express，纯 JS 无需编译）=="
npm install --omit=dev

echo "== 3/4 准备数据目录和启动脚本 =="
mkdir -p "$DATA_DIR" "$HOME/.termux/boot"
APP_DIR_Q="$(printf '%q' "$APP_DIR")"
DATA_DIR_Q="$(printf '%q' "$DATA_DIR")"
PORT_Q="$(printf '%q' "$PORT")"
cat > "$HOME/.termux/boot/jtlt.sh" <<EOF
#!/data/data/com.termux/files/usr/bin/bash
# Termux:Boot 开机自启（需另外安装 Termux:Boot 并打开一次）
termux-wake-lock 2>/dev/null || true
cd $APP_DIR_Q
if [ -f $DATA_DIR_Q/server.log ] && [ "\$(wc -c < $DATA_DIR_Q/server.log)" -gt 5242880 ]; then
  tail -n 500 $DATA_DIR_Q/server.log > $DATA_DIR_Q/server.log.tmp && mv $DATA_DIR_Q/server.log.tmp $DATA_DIR_Q/server.log
fi
DATA_DIR=$DATA_DIR_Q PORT=$PORT_Q bash termux/start.sh >> $DATA_DIR_Q/server.log 2>&1 &
EOF
chmod +x "$HOME/.termux/boot/jtlt.sh"

echo "== 4/4 保持唤醒（防止手机休眠杀掉后端）=="
termux-wake-lock 2>/dev/null || echo "termux-wake-lock 不可用，请在 Termux 通知里手动点 Acquire wakelock"

echo ""
echo "安装完成。启动后端："
echo "  bash termux/start.sh"
echo "启动后屏幕会打印局域网地址和首次配对码，APK 设置里填那个 IP:$PORT 绑定。"
echo "数据保存在 $DATA_DIR，更新代码不会丢配对/提醒/聊天。"
echo "开机自启：另外安装 Termux:Boot 并打开一次，之后手机重启会自动启动后端。"
