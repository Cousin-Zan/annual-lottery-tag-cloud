@echo off
chcp 65001 >nul
cd /d "%~dp0"

where py >nul 2>nul
if %errorlevel%==0 (
  set PY=py -3
) else (
  where python >nul 2>nul
  if %errorlevel%==0 (
    set PY=python
  ) else (
    echo 未找到 Python 3，请先安装 Python 3.9+ 并加入 PATH。
    pause
    exit /b 1
  )
)

%PY% -c "import flask" >nul 2>nul
if errorlevel 1 (
  echo 未检测到 Flask，正在安装依赖...
  %PY% -m pip install -r requirements.txt
)

echo 3D 标签云抽奖 · 后端启动中
echo 打开浏览器访问: http://127.0.0.1:8002
echo 停止服务: 在本窗口按 Ctrl+C
%PY% backend/app.py
pause
