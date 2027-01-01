#!/data/data/com.termux/files/usr/bin/bash
# 更新代码并重装依赖（数据在 ~/jtlt-data，不受影响）
set -e
cd "$(dirname "$0")/.."
if [ -d .git ]; then
  git pull --ff-only
else
  echo "不是 git 仓库：请用卖方提供的新代码包覆盖本目录（不要删 ~/jtlt-data）"
fi
npm install --omit=dev
echo "更新完成，重新运行 bash termux/start.sh 启动"
