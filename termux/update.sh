#!/data/data/com.termux/files/usr/bin/bash
# 更新代码并重装依赖（数据在 ~/jtlt-data，不受影响）
# 先停旧后端再更新，避免旧进程占着端口、更新后新旧代码混跑。
set -e
cd "$(dirname "$0")/.."
export DATA_DIR="${DATA_DIR:-$HOME/jtlt-data}"
PID_FILE="$DATA_DIR/jtlt.pid"
CHILD_PID_FILE="$DATA_DIR/jtlt-child.pid"

stop_old_backend() {
  if [ -f "$PID_FILE" ]; then
    OLD_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [[ "$OLD_PID" =~ ^[0-9]+$ ]] && kill -0 "$OLD_PID" 2>/dev/null; then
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
      if [[ "$CHILD_PID" =~ ^[0-9]+$ ]] && kill -0 "$CHILD_PID" 2>/dev/null; then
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

stop_old_backend

if [ -d .git ]; then
  git pull --ff-only
else
  echo "不是 git 仓库：请用卖方提供的新代码包覆盖本目录（不要删 ~/jtlt-data）"
fi
npm install --omit=dev
echo "更新完成，重新运行 bash termux/start.sh 启动"
