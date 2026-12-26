# 年会抽奖 · 3D 标签云版（annual-lottery-tag-cloud）

面向年会现场大屏的 **3D 标签云滚球抽奖**程序。待机时全体姓名在 TagCanvas 3D 球面上缓慢旋转，开始抽奖时滚球加速翻滚，停下后弹出中奖卡片揭晓获奖者（可展示按工号上传的照片），并同步中奖记录到 CSV 与日志。

本项目基于开源项目 `lucky-draw-master` 改造为「纯静态前端 + Python Flask 后端 + 本地 SQLite」前后端分离架构：所有名单、照片、奖项、中奖记录统一存放在服务端一份 SQLite 数据库中，多台电脑 / 多个浏览器访问同一份数据。

## 功能特性

- **3D 标签云滚球**：基于 TagCanvas 2.9，待机慢速旋转、抽奖加速翻滚；支持鼠标拖动旋转，超过 500 人时抽样显示标签。
- **多种抽取方式**：支持 1 人 / 5 人 / 抽完本项 / 自定义人数；确认后再落库，中奖卡片支持照片展示与截图导出（html2canvas）。
- **奖项与名单管理**：自定义奖项名称、奖品与人数，指定当前奖项；支持粘贴 / 从 Excel 复制名单，或上传 CSV 文件（自动识别 UTF-8 / GB18030 编码，兼容 `E00001`、`A001`、`EMP2024` 等工号格式），也可一键生成 2000 人演示名单。
- **照片管理**：按工号上传照片（单张上限约 1.5MB，建议 ≤200KB / 160×160），中奖时以照片形式展示；支持删除照片。
- **中奖记录维护**：可删除单条中奖记录（工号自动回到抽奖池）或一键清空；支持「全员参与」模式（允许已中奖者再次中奖）。
- **现场辅助**：背景音乐、音效、滚动字幕与版权栏、中奖截图备份、中奖名单 CSV / 日志下载。

## 快速开始

### 环境要求

- Python 3.9+
- 依赖仅 `Flask>=3.0,<4.0`（见 `requirements.txt`）
- 推荐 Chrome / Edge 浏览器，按 F11 全屏使用

### 安装与启动

**macOS / Linux**

```bash
cd annual-lottery-tag-cloud
python3 -m pip install -r requirements.txt
./start.command                 # 或直接运行 python3 backend/app.py
```

**Windows**

```bat
cd annual-lottery-tag-cloud
start.bat                       :: 或直接运行 python backend/app.py
```

启动后浏览器打开 <http://127.0.0.1:8081>（默认端口 8081，可与其他三个抽奖项目同时运行）；停止服务在终端按 `Ctrl+C`。
如需局域网内其他电脑访问，将 `backend/app.py` 末尾 `app.run(host="127.0.0.1", ...)` 改为 `host="0.0.0.0"`，再访问 `http://<本机IP>:8081`。

## 使用说明

1. **名单管理**：粘贴 `工号 姓名 部门`（也可仅姓名，工号自动生成），或点击「选择 CSV」导入名单文件（兼容 Excel 导出的 GBK/GB18030 编码）；导入名单会清空中奖记录。
2. **奖项设置**：增删奖项、填写奖品与人数，指定当前奖项。切换当前奖项会清空本轮未确认的抽奖。
3. **导入照片**：按工号上传照片（单张上限约 1.5MB，建议 ≤200KB / 160×160），中奖时以照片形式展示。
4. **开始抽奖**：选奖项、抽取方式（1 人 / 5 人 / 抽完本项 / 自定义）、是否全员参与。点确认后 3D 滚球加速翻滚，停下后揭晓中奖者并自动落库、同步 CSV 与日志。
5. **中奖记录**：查看全部中奖记录，可删除单条（工号回到抽奖池）或一键清空；支持下载 CSV / 日志与截图备份。
6. **音乐 / 全屏**：右下角按钮切换背景音乐、进入全屏。

> 普通模式下已中奖工号不再重复参与；开启「全员参与」后所有工号均可再次中奖。

## 数据与持久化

| 文件 | 说明 |
| --- | --- |
| `lottery.db` | SQLite 数据库，首次启动自动创建，**不要提交到 Git** |
| `中奖名单.csv` | 以数据库为准自动生成 |
| `抽奖日志.log` | 服务启动、导入、抽取、中奖、清空等全过程日志 |
| `截图备份/` | 中奖卡片截图导出目录（运行时生成） |

数据库表结构：

- `participants`：`num`（工号，主键）/ `name` / `dept` / `photo`（base64）/ `is_won`
- `winner_list`：`id` / `num`（唯一，防重复中奖）/ `name` / `dept` / `award_key` / `award_name` / `prize` / `round` / `won_at`
- `lottery_state`：`key` / `value`（JSON 状态，含配置、奖项、当前奖项、轮次、历史等）

备份数据只需复制 `lottery.db`（建议同时保留 `中奖名单.csv`）。

## 目录结构

```text
annual-lottery-tag-cloud/
├── backend/app.py          # Flask 后端与 SQLite 数据层
├── index.html              # 大屏页面
├── styles.css              # 页面与弹窗样式
├── app.js                  # 3D 滚球、抽奖与名单管理交互
├── tagcanvas.js            # TagCanvas 2.9（LGPL-3.0-or-later）
├── html2canvas.min.js      # 截图导出（MIT）
├── bg.jpg / bgm.mp3        # 背景图与背景音乐
├── sfx/                    # 抽奖音效
├── start.command           # macOS / Linux 一键启动
├── start.bat               # Windows 一键启动
├── requirements.txt        # Python 依赖
├── .gitignore              # 忽略运行时数据库、日志与中奖名单
├── LICENSE / THIRD_PARTY_NOTICES.md  # 版权与第三方组件声明
└── README.md
```

## API 一览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查 |
| GET | `/api/state` | 全量状态（配置 / 奖项 / 名单 / 中奖 / 统计） |
| POST | `/api/config/save` | 保存标题与总人数 |
| POST | `/api/awards/save` / `/api/awards/current` | 保存奖项 / 切换当前奖项 |
| POST | `/api/roster/import` / `/api/roster/demo` / `/api/roster/clear` | 导入 / 演示 / 清空名单 |
| POST | `/api/photo/save` / `/api/photo/delete` | 保存 / 删除照片 |
| POST | `/api/draw` | 抽取一轮（不落库，先滚动展示） |
| POST | `/api/win` / `/api/win/all` | 确认单个 / 全部中奖（落库） |
| POST | `/api/round/reset` | 重置当前未确认轮次 |
| GET | `/api/winners` | 中奖记录 |
| POST | `/api/winners/delete` / `/api/clear` | 删除单条 / 清空记录 |
| POST | `/api/screenshot/save` | 保存中奖截图备份 |
| GET | `/api/local-files` | 中奖条数与日志行数等本地文件状态 |
| GET | `/api/download/winners` / `/api/download/log` | 下载 CSV / 日志 |

## 常见问题

- **导入 CSV 后中文乱码**：前端会先按 UTF-8 严格解码，失败自动回退 GB18030，兼容 Excel 导出的 CSV；若仍异常，请另存为 UTF-8 CSV 后重试。
- **导入后人数计数不对或滚球没刷新**：导入逻辑已改为无条件以导入人数为准，并先刷新状态再重建 3D 球；如仍异常请强刷页面（`Cmd/Ctrl + Shift + R`）。
- **弹窗意外关闭**：在名单输入框内框选文字并拖到弹窗外松手时，遮罩不会误判为点击关闭。
- **工号格式不识别**：支持纯数字以及含数字的字母数字组合（如 `E00001`、`A001`、`EMP2024`）。
- **抽奖是否公平**：抽取在服务端完成，无暗箱操作、无后门；名单与照片二选一即可，都不导入则按工号抽奖。

## 版权与第三方声明

原 `lucky-draw-master` 项目 Copyright © zhangyongfeng5350@gmail.com，本项目在其基础上做前后端架构改造；页面署名 Copyright © 2026 · cousin_zan · All Rights Reserved。

随仓库分发的第三方组件（TagCanvas 2.9 为 **LGPL-3.0-or-later**、html2canvas 1.4.1 为 MIT 等）请见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)，本项目改造部分许可见 [LICENSE](LICENSE)（MIT License, Copyright (c) 2020 Vito）。公开分发前请自行核对 LGPL 合规要求。
