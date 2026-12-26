#!/bin/bash
cd "$(dirname "$0")"

# 优先使用当前虚拟环境；否则使用 PATH 中的 python3 / python
if [ -n "$VIRTUAL_ENV" ] && [ -x "$VIRTUAL_ENV/bin/python" ]; then
  PY="$VIRTUAL_ENV/bin/python"
elif command -v python3 >/dev/null 2>&1; then
  PY=python3
elif command -v python >/dev/null 2>&1; then
  PY=python
else
  echo "未找到 Python 3，请先安装 Python 3.9+ 并确保其在 PATH 中。" >&2
  exit 1
fi

if ! "$PY" -c "import flask" >/dev/null 2>&1; then
  echo "未检测到 Flask，正在安装依赖..."
  "$PY" -m pip install -r requirements.txt || exit 1
fi

echo "============================================"
echo " 3D 标签云抽奖 · 后端启动中"
echo " Python: $PY"
echo " 打开浏览器访问: http://127.0.0.1:8002"
echo " 停止服务: 在本窗口按 Ctrl+C"
echo "============================================"

exec "$PY" backend/app.py
