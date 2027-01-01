#!/data/data/com.termux/files/usr/bin/bash
# 家庭AI管家后端启动（Termux / Linux 通用）
set -e
cd "$(dirname "$0")/.."
export NODE_ENV=production
export PORT="${PORT:-3000}"
export DATA_DIR="${DATA_DIR:-$HOME/jtlt-data}"
mkdir -p "$DATA_DIR"
termux-wake-lock 2>/dev/null || true
echo "启动家庭AI管家后端，端口 $PORT，数据目录 $DATA_DIR"
echo "停止：在本窗口按 Ctrl+C"
exec node server.ts
