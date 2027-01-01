#!/data/data/com.termux/files/usr/bin/bash
# 家庭AI管家后端启动（Termux / Linux 通用）
set -e
cd "$(dirname "$0")/.."
export NODE_ENV=production
export PORT="${PORT:-3000}"
export DATA_DIR="${DATA_DIR:-$HOME/jtlt-data}"
mkdir -p "$DATA_DIR"
if [ -f "$DATA_DIR/state.json" ]; then
  mkdir -p "$DATA_DIR/backups"
  AUTO_BAK="$DATA_DIR/backups/backup-$(date +%Y%m%d-%H%M%S)-auto.json"
  cp "$DATA_DIR/state.json" "$AUTO_BAK"
  ls -1t "$DATA_DIR/backups"/backup-*.json 2>/dev/null | tail -n +21 | xargs -r rm -f
fi
termux-wake-lock 2>/dev/null || true
node -e 'const [M,m]=process.versions.node.split(".").map(Number); if (M<22||(M===22&&m<18)) { console.error("需要 Node.js 22.18 及以上，当前版本:", process.versions.node); process.exit(1); }'
echo "启动家庭AI管家后端，端口 $PORT，数据目录 $DATA_DIR"
echo "停止：在本窗口按 Ctrl+C"
exec node server.ts
