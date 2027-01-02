#!/data/data/com.termux/files/usr/bin/bash
# 家庭AI管家后端启动（Termux / Linux 通用）+ 崩溃自动重启守护
# - 后端非正常退出（退出码非 0 / 被杀）后等 5 秒自动重启
# - Ctrl+C 或收到 SIGTERM 时正常停止，不再重启
# - PID 文件写到 DATA_DIR：jtlt.pid 是本守护脚本进程，jtlt-child.pid 是 node 后端进程
#   （update.sh 按 jtlt.pid 停守护脚本，由它带停后端，避免守护把旧后端又拉起来）
cd "$(dirname "$0")/.." || exit 1
export NODE_ENV=production
export PORT="${PORT:-3000}"
export DATA_DIR="${DATA_DIR:-$HOME/jtlt-data}"
mkdir -p "$DATA_DIR"
PID_FILE="$DATA_DIR/jtlt.pid"
CHILD_PID_FILE="$DATA_DIR/jtlt-child.pid"

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"; }

# 已有守护在跑就不要重复启动，避免端口冲突
if [ -f "$PID_FILE" ]; then
  OLD_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
  # PID 复用防护：进程 cmdline 不是本守护脚本就当残留文件，不误拒启动
  if [[ "$OLD_PID" =~ ^[0-9]+$ ]] && kill -0 "$OLD_PID" 2>/dev/null && \
     tr '\0' ' ' < "/proc/$OLD_PID/cmdline" 2>/dev/null | grep -q "termux/start.sh"; then
    log "后端似乎已在运行（守护进程 PID $OLD_PID），不要重复启动。"
    log "如需重启：先运行 bash termux/update.sh 停旧进程，或手动 kill $OLD_PID 后再启动。"
    exit 1
  fi
  rm -f "$PID_FILE" "$CHILD_PID_FILE"
fi

if [ -f "$DATA_DIR/state.json" ]; then
  mkdir -p "$DATA_DIR/backups"
  AUTO_BAK="$DATA_DIR/backups/backup-$(date +%Y%m%d-%H%M%S)-auto.json"
  cp "$DATA_DIR/state.json" "$AUTO_BAK"
  ls -1t "$DATA_DIR/backups"/backup-*.json 2>/dev/null | tail -n +21 | xargs -r rm -f
fi
termux-wake-lock 2>/dev/null || true
node -e 'const [M,m]=process.versions.node.split(".").map(Number); if (M<22||(M===22&&m<18)) { console.error("需要 Node.js 22.18 及以上，当前版本:", process.versions.node); process.exit(1); }' || exit 1

CHILD=""
STOP=0
on_signal() {
  STOP=1
  log "收到停止信号，正在停止后端（不自动重启）…"
  if [ -n "$CHILD" ] && kill -0 "$CHILD" 2>/dev/null; then
    kill -TERM "$CHILD" 2>/dev/null
    wait "$CHILD" 2>/dev/null
  fi
  rm -f "$PID_FILE" "$CHILD_PID_FILE"
  exit 0
}
trap on_signal INT TERM

echo "$$" > "$PID_FILE"
log "启动家庭AI管家后端，端口 $PORT，数据目录 $DATA_DIR"
log "停止：在本窗口按 Ctrl+C（正常退出不会自动重启）"

FAIL_STREAK=0
while [ "$STOP" -eq 0 ]; do
  START_AT=$(date +%s)
  node server.ts &
  CHILD=$!
  echo "$CHILD" > "$CHILD_PID_FILE"
  wait "$CHILD"
  CODE=$?
  CHILD=""
  rm -f "$CHILD_PID_FILE"
  if [ "$STOP" -ne 0 ]; then
    break
  fi
  if [ "$CODE" -eq 0 ]; then
    log "后端正常退出（退出码 0），守护结束。"
    break
  fi
  # 崩溃退避：启动后 30 秒内就崩算快速失败，连续快速失败拉长间隔，
  # 10 次还起不来就停下说清原因，别无限刷日志耗电（常见是端口被占）
  if [ $(( $(date +%s) - START_AT )) -lt 30 ]; then
    FAIL_STREAK=$((FAIL_STREAK + 1))
  else
    FAIL_STREAK=0
  fi
  if [ "$FAIL_STREAK" -ge 10 ]; then
    log "后端连续快速失败 10 次，守护停止。请看上面报错：常见原因是端口 $PORT 被占用或数据目录损坏。修好后重跑 bash termux/start.sh"
    break
  fi
  DELAY=$((5 * (FAIL_STREAK + 1)))
  [ "$DELAY" -gt 60 ] && DELAY=60
  log "后端异常退出（退出码 $CODE），$DELAY 秒后自动重启…（Ctrl+C 可停止）"
  sleep "$DELAY"
done

rm -f "$PID_FILE" "$CHILD_PID_FILE"
