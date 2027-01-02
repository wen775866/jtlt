#!/data/data/com.termux/files/usr/bin/bash
# 更新代码、重装依赖并自动重启后端做健康检查（数据在 ~/jtlt-data，不受影响）
# 先拉新代码成功再停旧后端：拉取失败时旧后端继续跑，不会更新到一半停机。
set -e
cd "$(dirname "$0")/.."
export DATA_DIR="${DATA_DIR:-$HOME/jtlt-data}"
export PORT="${PORT:-3000}"
PID_FILE="$DATA_DIR/jtlt.pid"
CHILD_PID_FILE="$DATA_DIR/jtlt-child.pid"

# PID 复用防护：只认 cmdline 里带 jtlt 特征的进程，残留 PID 文件不会误杀无关进程
pid_is_ours() {
  local pid="$1" expect="$2"
  [ -r "/proc/$pid/cmdline" ] || return 1
  tr '\0' ' ' < "/proc/$pid/cmdline" | grep -q "$expect"
}

stop_old_backend() {
  if [ -f "$PID_FILE" ]; then
    OLD_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [[ "$OLD_PID" =~ ^[0-9]+$ ]] && kill -0 "$OLD_PID" 2>/dev/null && pid_is_ours "$OLD_PID" "termux/start.sh"; then
      echo "停止旧后端守护进程（PID $OLD_PID）…"
      # 停守护脚本，它会带停 node 后端且不再自动重启
      kill -TERM "$OLD_PID" 2>/dev/null || true
      for _ in 1 2 3 4 5 6 7 8 9 10; do
        kill -0 "$OLD_PID" 2>/dev/null || break
        sleep 1
      done
      if kill -0 "$OLD_PID" 2>/dev/null; then
        echo "守护进程 10 秒未退出，强制结束（PID $OLD_PID）"
        kill -KILL "$OLD_PID" 2>/dev/null || true
      fi
    else
      echo "PID 文件存在但进程已不在，清理残留 PID 文件。"
    fi
    # 守护被强杀时 node 子进程可能成孤儿，按子进程 PID 再补停一次
    if [ -f "$CHILD_PID_FILE" ]; then
      CHILD_PID="$(cat "$CHILD_PID_FILE" 2>/dev/null || true)"
      if [[ "$CHILD_PID" =~ ^[0-9]+$ ]] && kill -0 "$CHILD_PID" 2>/dev/null && pid_is_ours "$CHILD_PID" "server.ts"; then
        echo "停止残留后端进程（PID $CHILD_PID）…"
        kill -TERM "$CHILD_PID" 2>/dev/null || true
        sleep 2
        if kill -0 "$CHILD_PID" 2>/dev/null; then
          echo "残留后端进程未退出，强制结束（PID $CHILD_PID）"
          kill -KILL "$CHILD_PID" 2>/dev/null || true
        fi
      fi
    fi
    rm -f "$PID_FILE" "$CHILD_PID_FILE"
  else
    echo "未找到 PID 文件（$PID_FILE），尝试用 pkill 兜底停止旧后端…"
    if pkill -f "node server.ts" 2>/dev/null; then
      echo "已发送停止信号给旧后端进程，等待 2 秒释放端口…"
      sleep 2
    else
      echo "没有发现正在运行的旧后端（或 pkill 不可用），继续更新。"
    fi
  fi
}

if [ -d .git ]; then
  echo "拉取新代码（旧后端继续运行，拉成功才停）…"
  if ! git pull --ff-only; then
    echo "拉取失败（多半是网络问题），旧后端未停、继续可用。网络好了再重跑 bash termux/update.sh" >&2
    exit 1
  fi
else
  echo "不是 git 仓库：请用卖方提供的新代码包覆盖本目录（不要删 ~/jtlt-data）"
fi
stop_old_backend
if ! npm ci --omit=dev; then
  echo "依赖安装失败（多半是离线或网络问题），正在尝试重新启动旧后端…" >&2
  mkdir -p "$DATA_DIR"
  nohup bash termux/start.sh >> "$DATA_DIR/server.log" 2>&1 &
  echo "网络恢复后请重跑 bash termux/update.sh；如需回滚可执行 git log --oneline -5 查看旧提交。" >&2
  exit 1
fi

echo "自动重启后端（后台运行，日志在 $DATA_DIR/server.log）…"
mkdir -p "$DATA_DIR"
nohup bash termux/start.sh >> "$DATA_DIR/server.log" 2>&1 &

# 健康检查：后端真起来了才报完成（curl 是 install.sh 装的，没有就用 node 兜底）
health_ok() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1
  else
    node -e 'fetch(`http://127.0.0.1:${process.env.PORT}/api/health`).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))' 2>/dev/null
  fi
}
HEALTHY=0
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  if health_ok; then HEALTHY=1; break; fi
  sleep 1
done
if [ "$HEALTHY" -ne 1 ]; then
  echo "更新后后端没起来，最近日志：" >&2
  tail -n 30 "$DATA_DIR/server.log" >&2 2>/dev/null || true
  echo "常见原因：端口 $PORT 被占用、数据目录权限。修好后手动启动：bash termux/start.sh" >&2
  echo "回滚到更新前代码：git log --oneline -5 看旧提交，git reset --hard <旧提交> 后重跑本脚本。" >&2
  exit 1
fi
echo "更新完成，后端已自动重启并通过健康检查（端口 $PORT）。家人 APK 不用重新绑定。"
