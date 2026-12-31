# -*- coding: utf-8 -*-
"""
年会大屏抽奖 · 后端 API
架构：Vue/静态前端  ->  Python Flask  ->  本地 SQLite (lottery.db)
启动: python3 backend/app.py   ->  http://127.0.0.1:8002
数据模型融合自两个项目：
  participants  抽奖工号 / 姓名 / 部门 / 是否中奖 / 照片(base64)
  winner_list   中奖记录，num 唯一防止重复中奖；allin 模式由前端显式允许多次
  lottery_state 配置 / 奖项 / 当前奖项 / 轮次 / 历史 等 JSON 状态
"""
import base64
import csv
import hashlib
import json
import os
import random
import re
import sqlite3
import struct
import threading
from datetime import datetime

from flask import Flask, request, jsonify, send_file, send_from_directory

APP_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_PATH = os.path.join(APP_DIR, "lottery.db")
WINNERS_CSV = os.path.join(APP_DIR, "中奖名单.csv")
LOG_FILE = os.path.join(APP_DIR, "抽奖日志.log")
SHOT_DIR = os.path.join(APP_DIR, "截图备份")
PRIZE_IMG_DIR = os.path.join(APP_DIR, "奖品图")
PORT = 8002
FILE_LOCK = threading.Lock()

# 默认奖项。key 由名称自动生成，不再使用 firstPrize 等硬编码标识。
LEGACY_AWARD_KEYS = {"firstPrize"}
DEFAULT_AWARDS = [
    {"key": "", "name": "一等奖", "count": 1, "prize": ""},
]
DEFAULT_CONFIG = {"name": "年会抽奖", "number": 70}

app = Flask(__name__, static_folder=None)


# ---------------------------------------------------------------- 基础设施
def log_event(event, detail=""):
    line = "[%s] [%s] %s" % (
        datetime.now().strftime("%Y-%m-%d %H:%M:%S"), event, detail)
    with FILE_LOCK:
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    print(line, flush=True)


def get_conn():
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def init_db():
    conn = get_conn()
    conn.executescript("""
        CREATE TABLE IF NOT EXISTS participants (
            num TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            dept TEXT NOT NULL DEFAULT '',
            photo TEXT,
            is_won INTEGER NOT NULL DEFAULT 0 CHECK (is_won IN (0,1))
        );
        CREATE TABLE IF NOT EXISTS winner_list (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            num TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL,
            dept TEXT,
            award_key TEXT,
            award_name TEXT,
            prize TEXT,
            round INTEGER,
            won_at INTEGER
        );
        CREATE TABLE IF NOT EXISTS lottery_state (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
    """)
    # 兼容旧库字段
    cols = {r["name"] for r in conn.execute("PRAGMA table_info(participants)").fetchall()}
    if "photo" not in cols:
        conn.execute("ALTER TABLE participants ADD COLUMN photo TEXT")
    if "dept" not in cols:
        conn.execute("ALTER TABLE participants ADD COLUMN dept TEXT NOT NULL DEFAULT ''")
    conn.commit()
    conn.close()


def get_state(conn, key, default=None):
    row = conn.execute("SELECT value FROM lottery_state WHERE key = ?", (key,)).fetchone()
    if not row:
        return default
    try:
        return json.loads(row["value"])
    except (ValueError, TypeError):
        return default


def set_state(conn, key, value):
    conn.execute(
        "INSERT INTO lottery_state (key, value) VALUES (?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (key, json.dumps(value, ensure_ascii=False)),
    )


def get_config(conn):
    cfg = get_state(conn, "config")
    if not isinstance(cfg, dict):
        cfg = dict(DEFAULT_CONFIG)
    cfg.setdefault("name", DEFAULT_CONFIG["name"])
    cfg.setdefault("number", DEFAULT_CONFIG["number"])
    return cfg


def normalize_round_counts(count, rounds, raw=None):
    """固定每轮人数：所有轮次人数相同，总人数 = 每轮人数 × 轮数。"""
    try:
        count = max(1, min(60, int(count or 1)))
    except (TypeError, ValueError):
        count = 1
    try:
        rounds = max(1, int(rounds or 1))
    except (TypeError, ValueError):
        rounds = 1
    per_round = None
    if isinstance(raw, list) and raw:
        try:
            per_round = max(1, int(raw[0]))
        except (TypeError, ValueError):
            per_round = None
    if per_round is None:
        per_round = max(1, (count + rounds - 1) // rounds)
    per_round = max(1, min(60, per_round))
    rounds = max(1, min(rounds, 60 // per_round))
    return [per_round] * rounds


def make_unique_award_key(name, used):
    """按奖项名称生成唯一 key，避免不同奖项共用 key 导致无法切换。"""
    base = "award_%s" % hashlib.md5(str(name or "award").encode("utf-8")).hexdigest()[:8]
    key, i = base, 2
    while key in used:
        key = "%s_%d" % (base, i)
        i += 1
    return key


def get_awards(conn):
    awards = get_state(conn, "awards")
    if not isinstance(awards, list) or not awards:
        awards = [dict(a) for a in DEFAULT_AWARDS]
        set_state(conn, "awards", awards)
        conn.commit()
    # 兼容旧数据：补齐 rounds / roundCounts；迁移旧版 firstPrize 与重复/空 key
    changed = False
    seen_keys = set()
    key_map = {}
    for a in awards:
        key = str(a.get("key") or "").strip()
        if not key or key in seen_keys or key in LEGACY_AWARD_KEYS:
            new_key = make_unique_award_key(a.get("name") or key, seen_keys)
            if key and key not in key_map:
                key_map[key] = new_key
            a["key"] = new_key
            changed = True
        seen_keys.add(str(a.get("key")))
    for a in awards:
        try:
            count = max(1, min(60, int(a.get("count", 1) or 1)))
        except (TypeError, ValueError):
            count = 1
        try:
            rounds = max(1, min(count, int(a.get("rounds", 1) or 1)))
        except (TypeError, ValueError):
            rounds = 1
        plan = normalize_round_counts(count, rounds, a.get("roundCounts"))
        new_count = sum(plan)
        if a.get("count") != new_count or a.get("rounds") != len(plan) or a.get("roundCounts") != plan:
            a["count"] = new_count
            a["rounds"] = len(plan)
            a["roundCounts"] = plan
            changed = True
    if changed:
        set_state(conn, "awards", awards)
        cur = get_state(conn, "currentAward")
        if cur in key_map:
            set_state(conn, "currentAward", key_map[cur])
        for old_key, new_key in key_map.items():
            conn.execute("UPDATE winner_list SET award_key=? WHERE award_key=?", (new_key, old_key))
        conn.commit()
    return awards


def get_current_award(conn):
    awards = get_awards(conn)
    key = get_state(conn, "currentAward")
    for a in awards:
        if a.get("key") == key:
            return a
    return awards[0] if awards else {"key": "", "name": "", "count": 0, "prize": ""}


def ensure_history(conn):
    """历史工号集合：已中奖 + 当前轮已抽到，用于普通模式去重。"""
    history = get_state(conn, "drawn_history")
    if isinstance(history, list):
        return set(str(x) for x in history)
    history = set()
    for r in conn.execute("SELECT num FROM winner_list").fetchall():
        history.add(str(r["num"]))
    current = get_state(conn, "round") or {}
    history.update(str(x) for x in current.get("assigned", []))
    set_state(conn, "drawn_history", sorted(history, key=_num_sort_key))
    conn.commit()
    return history


def _num_sort_key(x):
    s = str(x)
    try:
        return (0, int(s))
    except ValueError:
        return (1, s)


def sync_winners_csv():
    """以数据库为准重写中奖名单 CSV，Excel 可直接打开。"""
    conn = get_conn()
    rows = conn.execute(
        "SELECT num, name, dept, award_name, prize, round, won_at "
        "FROM winner_list ORDER BY won_at ASC, id ASC"
    ).fetchall()
    conn.close()
    tmp = WINNERS_CSV + ".tmp"
    with FILE_LOCK:
        with open(tmp, "w", encoding="utf-8-sig", newline="") as f:
            w = csv.writer(f)
            w.writerow(["序号", "工号", "姓名", "部门", "奖项", "奖品", "轮次", "中奖时间"])
            for i, r in enumerate(rows, 1):
                t = (datetime.fromtimestamp(r["won_at"] / 1000).strftime("%Y-%m-%d %H:%M:%S")
                     if r["won_at"] else "")
                w.writerow([i, r["num"], r["name"], r["dept"] or "", r["award_name"] or "",
                            r["prize"] or "", r["round"], t])
        os.replace(tmp, WINNERS_CSV)
    return len(rows)


init_db()
_conn = get_conn()
get_config(_conn)
get_awards(_conn)
if get_state(_conn, "currentAward") is None:
    set_state(_conn, "currentAward", DEFAULT_AWARDS[0]["key"])
    _conn.commit()
_conn.close()
sync_winners_csv()
log_event("服务启动", "数据库=%s，端口=%d" % (DB_PATH, PORT))


# ---------------------------------------------------------------- 中间件
@app.after_request
def cors(resp):
    resp.headers["Access-Control-Allow-Origin"] = "*"
    resp.headers["Access-Control-Allow-Headers"] = "Content-Type"
    resp.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
    return resp


@app.before_request
def preflight():
    if request.method == "OPTIONS":
        return jsonify({"ok": True}), 200


def fail(msg, code=400):
    return jsonify({"ok": False, "error": msg}), code


def person_dict(row, with_photo=True):
    d = {
        "num": str(row["num"]),
        "name": row["name"],
        "dept": row["dept"] or "",
    }
    if with_photo:
        d["photo"] = row["photo"] or ""
    return d


# ---------------------------------------------------------------- 健康检查
@app.route("/api/health")
def health():
    try:
        conn = get_conn()
        conn.execute("SELECT 1").fetchone()
        conn.close()
        return jsonify({"ok": True, "database": "lottery.db", "file": DB_PATH})
    except Exception as e:
        return fail("数据库不可用: " + str(e), 503)


# ---------------------------------------------------------------- 全量状态
@app.route("/api/state")
def state():
    conn = get_conn()
    cfg = get_config(conn)
    awards = get_awards(conn)
    current = get_current_award(conn)
    total = int(cfg.get("number", 0) or 0)

    roster = conn.execute(
        "SELECT num, name, dept, photo, is_won FROM participants"
    ).fetchall()
    roster_list = [person_dict(r) for r in roster]
    won_count = conn.execute("SELECT COUNT(*) AS c FROM winner_list").fetchone()["c"]

    winners_rows = conn.execute(
        "SELECT id, num, name, dept, award_key, award_name, prize, round, won_at "
        "FROM winner_list ORDER BY won_at DESC, id DESC"
    ).fetchall()
    winners = []
    for r in winners_rows:
        winners.append({
            "id": r["id"], "num": str(r["num"]), "name": r["name"],
            "dept": r["dept"] or "", "awardKey": r["award_key"] or "",
            "awardName": r["award_name"] or "", "prize": r["prize"] or "",
            "round": r["round"], "wonAt": int(r["won_at"]) if r["won_at"] else 0,
        })

    # 兼容原前端 result 结构：按奖项 key 分组的工号数组
    result = {}
    for w in winners:
        result.setdefault(w["awardKey"], []).append(w["num"])

    # 各奖项已中奖人数（用于奖项设置里的进度显示，按 key 分组）
    award_progress = {}
    for r in conn.execute(
        "SELECT award_key, COUNT(*) AS c FROM winner_list GROUP BY award_key"
    ).fetchall():
        if r["award_key"]:
            award_progress[r["award_key"]] = int(r["c"])

    round_data = get_state(conn, "round")
    history = ensure_history(conn)
    remaining = max(0, total - len(history))
    conn.close()

    return jsonify({
        "ok": True,
        "config": cfg,
        "awards": awards,
        "currentAward": current,
        "awardProgress": award_progress,
        "total": total,
        "won": won_count,
        "left": max(0, total - won_count),
        "remaining": remaining,
        "list": roster_list,
        "photos": [{"id": r["num"], "value": r["photo"]} for r in roster if r["photo"]],
        "result": result,
        "winners": winners,
        "round": round_data,
        "roundNo": round_data.get("roundNo", 0) if round_data else 0,
        "demo": bool(get_state_conn("demo")),
    })


def get_state_conn(key, default=False):
    conn = get_conn()
    val = get_state(conn, key, default)
    conn.close()
    return val


# ---------------------------------------------------------------- 配置 / 奖项
@app.route("/api/config/save", methods=["POST"])
def save_config():
    data = request.get_json(silent=True) or {}
    name = str(data.get("name", "") or "").strip() or DEFAULT_CONFIG["name"]
    try:
        number = int(data.get("number", DEFAULT_CONFIG["number"]))
    except (TypeError, ValueError):
        number = DEFAULT_CONFIG["number"]
    number = max(1, min(number, 100000))
    conn = get_conn()
    set_state(conn, "config", {"name": name, "number": number})
    conn.commit()
    conn.close()
    log_event("配置保存", "标题=%s，总人数=%d" % (name, number))
    return jsonify({"ok": True, "config": {"name": name, "number": number}})


def clean_prize_image(raw):
    """把前端传来的奖品图地址规范化为本地 /api/prize-image/<file>；无效则返回空。"""
    if not isinstance(raw, str):
        return ""
    raw = raw.strip()
    prefix = "/api/prize-image/"
    if raw.startswith(prefix):
        raw = raw[len(prefix):]
    fname = os.path.basename(raw)
    if not fname or not re.match(r"^[0-9A-Za-z_\-.]+$", fname) or fname in (".", ".."):
        return ""
    return prefix + fname if os.path.isfile(os.path.join(PRIZE_IMG_DIR, fname)) else ""


def image_dimensions(content, ext):
    """零依赖读取 PNG / JPG / WEBP / GIF 宽高，失败返回 None。"""
    try:
        if ext == ".png" and content[:8] == b"\x89PNG\r\n\x1a\n" and content[12:16] == b"IHDR":
            return struct.unpack(">II", content[16:24])
        if ext == ".gif" and content[:3] == b"GIF":
            return struct.unpack("<HH", content[6:10])
        if ext in {".jpg", ".jpeg"} and content[:2] == b"\xff\xd8":
            i = 2
            while i + 9 < len(content):
                if content[i] != 0xFF:
                    i += 1
                    continue
                while i < len(content) and content[i] == 0xFF:
                    i += 1
                marker = content[i]
                i += 1
                if marker in {0xD8, 0xD9} or 0xD0 <= marker <= 0xD7:
                    continue
                seglen = struct.unpack(">H", content[i:i + 2])[0]
                if seglen < 2 or i + seglen > len(content):
                    return None
                if marker in {0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7,
                              0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF}:
                    h, w = struct.unpack(">HH", content[i + 3:i + 7])
                    return w, h
                i += seglen
        if ext == ".webp" and content[:4] == b"RIFF" and content[8:12] == b"WEBP":
            chunk = content[12:16]
            if chunk == b"VP8X" and len(content) >= 30:
                w = int.from_bytes(content[24:27], "little") + 1
                h = int.from_bytes(content[27:30], "little") + 1
                return w, h
            if chunk == b"VP8 " and len(content) >= 30:
                w = struct.unpack("<H", content[26:28])[0] & 0x3FFF
                h = struct.unpack("<H", content[28:30])[0] & 0x3FFF
                return w, h
            if chunk == b"VP8L" and len(content) >= 25 and content[20] == 0x2F:
                bits = int.from_bytes(content[21:25], "little")
                return (bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1
    except Exception:
        return None
    return None


@app.route("/api/awards/image", methods=["POST"])
def upload_award_image():
    f = request.files.get("file")
    if not f or not f.filename:
        return fail("请选择图片文件")
    ext = os.path.splitext(f.filename)[1].lower()
    if ext not in {".png", ".jpg", ".jpeg", ".webp", ".gif"}:
        return fail("仅支持 PNG / JPG / WEBP / GIF 图片")
    content = f.read()
    if not content:
        return fail("图片内容为空")
    if len(content) > 5 * 1024 * 1024:
        return fail("图片不能超过 5MB")
    size = image_dimensions(content, ext)
    if not size or size[0] <= 0 or size[1] <= 0:
        return fail("无法读取图片尺寸，请上传 1:1 的 PNG / JPG / WEBP / GIF 图片")
    if size[0] != size[1]:
        return fail("奖品图必须为 1:1 正方形，当前为 %d×%d" % size)
    os.makedirs(PRIZE_IMG_DIR, exist_ok=True)
    fname = "%s_%s%s" % (datetime.now().strftime("%Y%m%d%H%M%S"), os.urandom(4).hex(), ext)
    with open(os.path.join(PRIZE_IMG_DIR, fname), "wb") as fp:
        fp.write(content)
    log_event("奖品图上传", fname)
    return jsonify({"ok": True, "url": "/api/prize-image/" + fname, "name": fname})


@app.route("/api/prize-image/<filename>")
def prize_image(filename):
    if not re.match(r"^[0-9A-Za-z_\-.]+$", filename) or filename in (".", ".."):
        return fail("文件名无效")
    return send_from_directory(PRIZE_IMG_DIR, filename)


@app.route("/api/awards/save", methods=["POST"])
def save_awards():
    data = request.get_json(silent=True) or {}
    raw = data.get("awards")
    if not isinstance(raw, list):
        return fail("奖项格式错误")
    clean, seen, seen_keys = [], set(), set()
    for a in raw:
        if not isinstance(a, dict):
            continue
        key = str(a.get("key", "") or "").strip()
        name = str(a.get("name", "") or "").strip()
        prize = str(a.get("prize", "") or "").strip()
        try:
            count = int(a.get("count", 1))
        except (TypeError, ValueError):
            count = 1
        try:
            rounds = int(a.get("rounds", 1))
        except (TypeError, ValueError):
            rounds = 1
        if not name or name in seen:
            continue
        plan = normalize_round_counts(count, rounds, a.get("roundCounts"))
        per_round = plan[0]
        count = per_round * len(plan)
        if not key or key in seen_keys or key in LEGACY_AWARD_KEYS:
            key = make_unique_award_key(name, seen_keys)
        seen.add(name)
        seen_keys.add(key)
        clean.append({"key": key, "name": name, "count": count, "prize": prize,
                      "image": clean_prize_image(a.get("image")),
                      "rounds": len(plan), "roundCounts": plan})
    if not clean:
        return fail("至少保留一个奖项")
    keys = {a["key"] for a in clean}
    current = str(data.get("current", "") or "").strip()
    if current not in keys:
        current = clean[0]["key"]
    conn = get_conn()
    old = get_current_award(conn)
    switched = (old.get("key") != current)
    set_state(conn, "awards", clean)
    set_state(conn, "currentAward", current)
    if switched:
        prev = get_state(conn, "round") or {}
        set_state(conn, "round", {
            "roundNo": int(prev.get("roundNo", 0) or 0),
            "awardKey": "", "assigned": [], "won": [],
        })
    conn.commit()
    conn.close()
    log_event("奖项设置", "共 %d 个奖项，当前=%s%s" % (
        len(clean), current, "，切换已清空本轮" if switched else ""))
    return jsonify({"ok": True, "awards": clean, "current": current,
                    "roundCleared": switched})


@app.route("/api/awards/current", methods=["POST"])
def set_current_award():
    data = request.get_json(silent=True) or {}
    key = str(data.get("key", "") or "").strip()
    conn = get_conn()
    awards = get_awards(conn)
    if key not in {a["key"] for a in awards}:
        conn.close()
        return fail("奖项不存在")
    old = get_current_award(conn)
    switched = old.get("key") != key
    set_state(conn, "currentAward", key)
    if switched:
        prev = get_state(conn, "round") or {}
        set_state(conn, "round", {
            "roundNo": int(prev.get("roundNo", 0) or 0),
            "awardKey": "", "assigned": [], "won": [],
        })
    conn.commit()
    conn.close()
    return jsonify({"ok": True, "current": key, "roundCleared": switched})


# ---------------------------------------------------------------- 名单
@app.route("/api/roster/import", methods=["POST"])
def import_roster():
    """people: [{num, name, dept}] —— num 省略时按序号自动生成。"""
    data = request.get_json(silent=True) or {}
    people = data.get("list") or data.get("people")
    if not isinstance(people, list) or not people:
        return fail("名单为空或格式错误")
    clean, seen = [], set()
    auto = 1
    for p in people:
        if not isinstance(p, dict):
            continue
        num = str(p.get("num", p.get("key", ""))).strip()
        name = str(p.get("name", "")).strip()
        dept = str(p.get("dept", "")).strip()
        if not num:
            num = str(auto)
        if not name or num in seen:
            continue
        seen.add(num)
        clean.append((num, name, dept))
        auto += 1
    if not clean:
        return fail("未解析到有效人员")
    if len(clean) > 100000:
        return fail("单次最多导入 100000 人")
    conn = get_conn()
    conn.execute("DELETE FROM winner_list")
    conn.execute("DELETE FROM participants")
    conn.executemany(
        "INSERT INTO participants (num, name, dept, photo, is_won) VALUES (?, ?, ?, NULL, 0)",
        clean,
    )
    for k in ("round", "drawn_history"):
        conn.execute("DELETE FROM lottery_state WHERE key = ?", (k,))
    set_state(conn, "demo", False)
    cfg = get_config(conn)
    cfg["number"] = len(clean)  # 无条件同步为导入人数，避免从小名单替换大名单时计数停留在旧值
    set_state(conn, "config", cfg)
    conn.commit()
    conn.close()
    sync_winners_csv()
    log_event("名单导入", "人数=%d，已清空中奖记录与抽奖状态" % len(clean))
    return jsonify({"ok": True, "count": len(clean)})


def demo_rows(n=2000):
    """生成演示名单（工号 / 姓名 / 部门）。"""
    surnames = list('王李张刘陈杨黄赵周吴徐孙马朱胡郭何高林罗郑梁谢宋唐许韩冯邓曹')
    given1 = ['伟', '芳', '娜', '敏', '静', '丽', '强', '磊', '军', '洋', '勇', '艳',
              '杰', '娟', '涛', '明', '超', '霞', '平', '刚', '文', '辉', '俊', '峰',
              '晨', '宇', '轩', '欣怡', '浩然', '子墨']
    given2 = ['华', '建', '国', '秀', '志', '小', '嘉', '一', '思', '雨', '梓', '子']
    depts = ['产品研发中心', '市场营销部', '人力资源部', '财务管理部', '客户成功部',
             '供应链中心', '设计中心', '数据中台', '总裁办', '行政部']
    out = []
    for i in range(n):
        s = surnames[(i * 7 + i // 13) % len(surnames)]
        g = given1[(i * 11 + i // 29) % len(given1)] + (
            given2[(i * 5) % len(given2)] if i % 3 == 0 else '')
        out.append(('E%05d' % (i + 1), s + g, depts[(i * 3 + i // 17) % len(depts)]))
    return out


@app.route("/api/roster/demo", methods=["POST"])
def demo_roster():
    data = request.get_json(silent=True) or {}
    try:
        n = int(data.get("count", 2000))
    except (TypeError, ValueError):
        n = 2000
    n = max(1, min(n, 20000))
    people = demo_rows(n)
    conn = get_conn()
    conn.execute("DELETE FROM winner_list")
    conn.execute("DELETE FROM participants")
    conn.executemany(
        "INSERT INTO participants (num, name, dept, photo, is_won) VALUES (?, ?, ?, NULL, 0)",
        people,
    )
    for k in ("round", "drawn_history"):
        conn.execute("DELETE FROM lottery_state WHERE key = ?", (k,))
    set_state(conn, "demo", True)
    cfg = get_config(conn)
    cfg["number"] = n
    set_state(conn, "config", cfg)
    conn.commit()
    conn.close()
    sync_winners_csv()
    log_event("演示名单", "生成 %d 人" % n)
    return jsonify({"ok": True, "count": n})


@app.route("/api/roster/clear", methods=["POST"])
def clear_roster():
    conn = get_conn()
    conn.execute("DELETE FROM winner_list")
    conn.execute("DELETE FROM participants")
    for k in ("round", "drawn_history", "demo"):
        conn.execute("DELETE FROM lottery_state WHERE key = ?", (k,))
    cfg = get_config(conn)
    cfg["number"] = 0
    set_state(conn, "config", cfg)
    conn.commit()
    conn.close()
    sync_winners_csv()
    log_event("重置名单", "名单与中奖记录已清空")
    return jsonify({"ok": True})


# ---------------------------------------------------------------- 照片
@app.route("/api/photo/save", methods=["POST"])
def save_photo():
    """value 支持 dataURL(base64) 或普通文本；单个限制 1.5MB。"""
    data = request.get_json(silent=True) or {}
    num = str(data.get("num", data.get("id", ""))).strip()
    value = str(data.get("value", "") or "")
    if not num:
        return fail("工号不能为空")
    if not value:
        return fail("照片数据为空")
    if len(value) > 2 * 1024 * 1024:
        return fail("照片过大（上限约 1.5MB）")
    conn = get_conn()
    row = conn.execute("SELECT num FROM participants WHERE num = ?", (num,)).fetchone()
    if row:
        conn.execute("UPDATE participants SET photo = ? WHERE num = ?", (value, num))
    else:
        # 名单中尚无该工号，自动补一条占位参与者
        conn.execute(
            "INSERT INTO participants (num, name, dept, photo, is_won) VALUES (?, ?, '', ?, 0)",
            (num, value),
        )
    conn.commit()
    conn.close()
    log_event("照片保存", "工号=%s" % num)
    return jsonify({"ok": True, "num": num})


@app.route("/api/photo/delete", methods=["POST"])
def delete_photo():
    data = request.get_json(silent=True) or {}
    num = str(data.get("num", "")).strip()
    conn = get_conn()
    conn.execute("UPDATE participants SET photo = NULL WHERE num = ?", (num,))
    conn.commit()
    conn.close()
    return jsonify({"ok": True})


# ---------------------------------------------------------------- 抽奖
@app.route("/api/draw", methods=["POST"])
def draw():
    data = request.get_json(silent=True) or {}
    conn = get_conn()
    cfg = get_config(conn)
    awards = get_awards(conn)
    total = int(cfg.get("number", 0) or 0)

    # 奖项：显式指定 key -> 否则当前奖项
    key = str(data.get("awardKey", "") or "").strip()
    award = next((a for a in awards if a["key"] == key), None)
    if award is None:
        award = get_current_award(conn)
    if not award or not award.get("key"):
        conn.close()
        return fail("请先在奖项设置中配置奖项")
    key = award["key"]

    # 已中奖人数（按奖项）与剩余名额
    done = int(conn.execute(
        "SELECT COUNT(*) AS c FROM winner_list WHERE award_key = ?", (key,)
    ).fetchone()["c"])
    target = int(award.get("count", 0) or 0)
    prev = get_state(conn, "round") or {}
    assigned = prev.get("assigned", []) or []
    won_flags = list(prev.get("won", []) or [])
    pending = max(0, len(assigned) - sum(1 for x in won_flags if x))
    if pending > 0:
        conn.close()
        return fail("请先完成当前轮次的 %d 个工号，再开始新一轮" % pending)
    remaining = max(0, target - done)
    if target < 1 or remaining <= 0:
        conn.close()
        return fail("「%s」已完成 %d / %d 人，请切换奖项或调整人数" % (
            award.get("name", ""), done, target))

    mode = str(data.get("mode", "1"))
    qty = data.get("qty", 1)
    try:
        qty = int(qty)
    except (TypeError, ValueError):
        qty = 1
    allin = bool(data.get("allin", False))
    if mode in ("1", 1):
        want = 1
    elif mode in ("5", 5):
        want = 5
    elif mode in ("0", 0):
        want = remaining
    else:
        want = qty
    want = max(1, min(want, remaining))

    # 每轮人数约束：按该奖项已中奖记录的轮次分布，判断当前轮，限制本轮抽取人数
    rounds = max(1, int(award.get("rounds", 1) or 1))
    plan = normalize_round_counts(target, rounds, award.get("roundCounts"))
    used_rows = conn.execute(
        "SELECT round, COUNT(*) AS c FROM winner_list WHERE award_key = ? "
        "GROUP BY round ORDER BY round", (key,)
    ).fetchall()
    used = {int(r["round"]): int(r["c"]) for r in used_rows if r["round"] is not None}
    if used:
        ordinal = len(used)
        last_round = max(used)
        if ordinal - 1 < len(plan) and used[last_round] < plan[ordinal - 1]:
            round_index, done_this_round = ordinal - 1, used[last_round]
        else:
            round_index, done_this_round = ordinal, 0
    else:
        round_index, done_this_round = 0, 0
    if round_index >= len(plan):
        conn.close()
        return fail("「%s」已完成全部 %d 轮，请切换到其他奖项" % (
            award.get("name", ""), len(plan)))
    remaining_in_round = plan[round_index] - done_this_round
    if remaining_in_round <= 0:
        conn.close()
        return fail("「%s」第 %d 轮的 %d 人已抽完，请切换到下一轮或调整设置" % (
            award.get("name", ""), round_index + 1, plan[round_index]))
    want = min(want, remaining_in_round)

    # 候选池：借鉴参考项目，以「真实名单记录」为抽奖单元，带真实工号/姓名/部门
    # allin 允许已中奖者重复参与（全员参与），否则排除已中奖/已抽过的人
    history = ensure_history(conn)
    if allin:
        rows = conn.execute(
            "SELECT num, name, dept, photo FROM participants"
        ).fetchall()
    else:
        rows = conn.execute(
            "SELECT num, name, dept, photo FROM participants WHERE is_won = 0"
        ).fetchall()
        rows = [r for r in rows if str(r["num"]) not in history]
    if not rows:
        conn.close()
        log_event("抽取失败", "抽奖池为空")
        return fail("抽奖池已空，请清空记录或导入新名单")
    want = min(want, len(rows))
    picked_rows = random.sample(rows, want)
    people = [person_dict(r) for r in picked_rows]
    picked = [str(r["num"]) for r in picked_rows]

    round_data = {
        "roundNo": int((get_state(conn, "round") or {}).get("roundNo", 0)) + 1,
        "awardKey": award.get("key", ""),
        "awardName": award.get("name", ""),
        "prize": award.get("prize", ""),
        "image": award.get("image", ""),
        "assigned": picked,
        "won": [False] * len(picked),
        "createdAt": int(datetime.now().timestamp() * 1000),
    }
    set_state(conn, "round", round_data)
    set_state(conn, "currentAward", award.get("key", ""))
    history = ensure_history(conn)
    history.update(picked)
    set_state(conn, "drawn_history", sorted(history, key=_num_sort_key))
    conn.commit()
    conn.close()
    log_event("抽取", "%s 第 %d 轮抽取 %d 个（该奖项 %d/%d，allin=%s）：%s" % (
        award.get("name", ""), round_data["roundNo"], len(picked), done + len(picked),
        target, allin, "、".join("%s %s" % (p["num"], p["name"]) for p in people)))
    return jsonify({
        "ok": True, "award": award.get("name", ""), "awardKey": award.get("key", ""),
        "round": round_data, "people": people,
        "remaining": max(0, len(rows) - len(picked_rows)),
    })


# ---------------------------------------------------------------- 确认中奖
@app.route("/api/win", methods=["POST"])
def win():
    """确认本轮某个工号中奖，写入 winner_list（UNIQUE 防重复）。"""
    data = request.get_json(silent=True) or {}
    num = str(data.get("num", "")).strip()
    award_key = str(data.get("awardKey", "") or "").strip()
    conn = get_conn()
    round_data = get_state(conn, "round") or {}
    if not num or num not in round_data.get("assigned", []):
        conn.close()
        return fail("工号不在当前轮次中")
    idx = round_data["assigned"].index(num)
    if round_data.get("won", [])[idx]:
        conn.close()
        return fail("该工号已确认中奖")

    row = conn.execute(
        "SELECT num, name, dept, photo FROM participants WHERE num = ?", (num,)
    ).fetchone()
    if not row:
        conn.close()
        return fail("名单已变更，请重新抽取")
    award = None
    for a in get_awards(conn):
        if a.get("key") == award_key:
            award = a
            break
    if award is None:
        award = get_current_award(conn)
    won_at = int(datetime.now().timestamp() * 1000)
    try:
        conn.execute(
            "INSERT INTO winner_list (num, name, dept, award_key, award_name, prize, round, won_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (num, row["name"], row["dept"] or "", award.get("key", ""),
             award.get("name", ""), award.get("prize", ""),
             round_data.get("roundNo", 0), won_at),
        )
        conn.execute("UPDATE participants SET is_won = 1 WHERE num = ?", (num,))
    except sqlite3.IntegrityError:
        conn.rollback()
        conn.close()
        log_event("中奖跳过", "工号 %s 已中过奖" % num)
        return fail("该工号已中过奖，本次跳过")
    won_flags = list(round_data.get("won", []))
    won_flags[idx] = True
    round_data["won"] = won_flags
    set_state(conn, "round", round_data)
    conn.commit()
    conn.close()
    sync_winners_csv()
    log_event("中奖", "%s 工号 %s %s（%s）→ %s %s" % (
        award.get("name", ""), num, row["name"], row["dept"] or "",
        award.get("prize", "") or "奖品未填写", "已写入中奖名单"))
    return jsonify({
        "ok": True,
        "winner": {"num": num, "name": row["name"], "dept": row["dept"] or "",
                   "awardName": award.get("name", ""), "prize": award.get("prize", ""),
                   "round": round_data.get("roundNo", 0), "wonAt": won_at},
        "won": won_flags,
    })


@app.route("/api/win/all", methods=["POST"])
def win_all():
    """一键确认本轮全部剩余工号中奖。"""
    conn = get_conn()
    round_data = get_state(conn, "round") or {}
    assigned = round_data.get("assigned", []) or []
    flags = list(round_data.get("won", []))
    idxs = [i for i, v in enumerate(flags) if not v]
    if not idxs:
        conn.close()
        return fail("本轮没有待确认的工号")
    award_key = str((request.get_json(silent=True) or {}).get("awardKey", "") or "").strip()
    award = next((a for a in get_awards(conn) if a.get("key") == award_key), None)
    if award is None:
        award = get_current_award(conn)
    won_at = int(datetime.now().timestamp() * 1000)
    winners, skipped = [], []
    for i in idxs:
        num = assigned[i]
        row = conn.execute("SELECT num, name, dept FROM participants WHERE num = ?", (num,)).fetchone()
        if not row:
            skipped.append("%s（名单已变更）" % num)
            continue
        cur = conn.execute(
            "INSERT OR IGNORE INTO winner_list (num, name, dept, award_key, award_name, prize, round, won_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (num, row["name"], row["dept"] or "", award.get("key", ""),
             award.get("name", ""), award.get("prize", ""),
             round_data.get("roundNo", 0), won_at),
        )
        if cur.rowcount == 0:
            skipped.append("%s %s（已中奖）" % (num, row["name"]))
            continue
        conn.execute("UPDATE participants SET is_won = 1 WHERE num = ?", (num,))
        flags[i] = True
        winners.append({"num": num, "name": row["name"], "dept": row["dept"] or "",
                        "awardName": award.get("name", ""), "prize": award.get("prize", ""),
                        "round": round_data.get("roundNo", 0), "wonAt": won_at})
    round_data["won"] = flags
    set_state(conn, "round", round_data)
    conn.commit()
    conn.close()
    sync_winners_csv()
    log_event("一键确认", "%s 本轮确认 %d 人%s" % (
        award.get("name", ""), len(winners), "，跳过：" + "、".join(skipped) if skipped else ""))
    return jsonify({"ok": True, "winners": winners, "won": flags, "skipped": skipped})


@app.route("/api/round/reset", methods=["POST"])
def reset_round():
    """丢弃当前未确认的轮次：清空 round，并把该轮工号从抽取历史中释放，
    使其回到抽奖池。用于「点了开始但未点停止就刷新页面」时避免自动落库。"""
    conn = get_conn()
    round_data = get_state(conn, "round") or {}
    assigned = [str(x) for x in (round_data.get("assigned", []) or [])]
    flags = list(round_data.get("won", []) or [])
    # 仅释放尚未确认（未中奖）的工号；已落库的不动
    pending_nums = {assigned[i] for i, v in enumerate(flags) if not v and i < len(assigned)}
    if pending_nums:
        history = ensure_history(conn)
        history -= pending_nums
        set_state(conn, "drawn_history", sorted(history, key=_num_sort_key))
    set_state(conn, "round", {
        "roundNo": int(round_data.get("roundNo", 0) or 0),
        "awardKey": "", "assigned": [], "won": [],
    })
    conn.commit()
    conn.close()
    log_event("丢弃轮次", "释放 %d 个工号回抽奖池" % len(pending_nums))
    return jsonify({"ok": True, "released": len(pending_nums)})


# ---------------------------------------------------------------- 中奖记录
@app.route("/api/winners")
def winners():
    conn = get_conn()
    rows = conn.execute(
        "SELECT id, num, name, dept, award_key, award_name, prize, round, won_at "
        "FROM winner_list ORDER BY won_at DESC, id DESC"
    ).fetchall()
    conn.close()
    out = []
    for r in rows:
        out.append({
            "id": r["id"], "num": str(r["num"]), "name": r["name"],
            "dept": r["dept"] or "", "awardKey": r["award_key"] or "",
            "awardName": r["award_name"] or "", "prize": r["prize"] or "",
            "round": r["round"], "wonAt": int(r["won_at"]) if r["won_at"] else 0,
        })
    return jsonify({"ok": True, "winners": out})


@app.route("/api/winners/delete", methods=["POST"])
def delete_winner():
    data = request.get_json(silent=True) or {}
    wid = data.get("id")
    conn = get_conn()
    row = conn.execute("SELECT num FROM winner_list WHERE id = ?", (wid,)).fetchone()
    if not row:
        conn.close()
        return fail("记录不存在")
    conn.execute("DELETE FROM winner_list WHERE id = ?", (wid,))
    conn.execute("UPDATE participants SET is_won = 0 WHERE num = ?", (row["num"],))
    history = get_state(conn, "drawn_history")
    if isinstance(history, list):
        history = [x for x in history if str(x) != str(row["num"])]
        set_state(conn, "drawn_history", history)
    conn.commit()
    conn.close()
    sync_winners_csv()
    log_event("删除中奖", "工号=%s" % row["num"])
    return jsonify({"ok": True})


@app.route("/api/clear", methods=["POST"])
def clear():
    """清空中奖记录与抽奖状态，保留名单/照片/奖项配置。"""
    conn = get_conn()
    conn.execute("DELETE FROM winner_list")
    conn.execute("UPDATE participants SET is_won = 0")
    for k in ("round", "drawn_history"):
        conn.execute("DELETE FROM lottery_state WHERE key = ?", (k,))
    conn.commit()
    conn.close()
    sync_winners_csv()
    log_event("清空记录", "中奖记录与抽奖状态已重置")
    return jsonify({"ok": True})


# ---------------------------------------------------------------- 本地文件
@app.route("/api/local-files")
def local_files():
    conn = get_conn()
    n = conn.execute("SELECT COUNT(*) AS c FROM winner_list").fetchone()["c"]
    conn.close()
    lines = sum(1 for _ in open(LOG_FILE, encoding="utf-8")) if os.path.exists(LOG_FILE) else 0
    return jsonify({"ok": True, "winnersCsv": os.path.basename(WINNERS_CSV),
                    "logFile": os.path.basename(LOG_FILE),
                    "winners": n, "logLines": lines})


@app.route("/api/download/winners")
def download_winners():
    sync_winners_csv()
    return send_file(WINNERS_CSV, as_attachment=True, download_name="中奖名单.csv",
                     mimetype="text/csv; charset=utf-8")


@app.route("/api/download/log")
def download_log():
    if not os.path.exists(LOG_FILE):
        log_event("日志下载", "日志文件尚未生成")
    return send_file(LOG_FILE, as_attachment=True, download_name="抽奖日志.log",
                     mimetype="text/plain; charset=utf-8")


# ---------------------------------------------------------------- 揭晓截图备份
def _safe_name(s, maxlen=40):
    """把任意文本转成文件名安全片段（去掉路径分隔符与非法字符）。"""
    s = re.sub(r'[\\/:*?"<>|\r\n\t]', "_", str(s or "")).strip(" ._")
    s = re.sub(r"_+", "_", s)
    return (s[:maxlen] or "截图")


@app.route("/api/screenshot/save", methods=["POST"])
def save_screenshot():
    """接收前端揭晓画面截图（base64 dataURL），静默保存到「截图备份」目录。

    body: { image: 'data:image/png;base64,...', award: '一等奖', round: 3 }
    文件名：yyyyMMdd_HHmmss_奖项_第N轮.png，重名时追加序号。
    """
    data = request.get_json(silent=True) or {}
    image = str(data.get("image", "") or "")
    if not image.startswith("data:image/") or "," not in image:
        return fail("截图数据格式错误")
    header, b64 = image.split(",", 1)
    if "base64" not in header:
        return fail("截图数据不是 base64 编码")
    try:
        raw = base64.b64decode(b64)
    except Exception:
        return fail("截图数据解码失败")
    if not raw or len(raw) < 512 or len(raw) > 30 * 1024 * 1024:
        return fail("截图数据大小异常")
    if not raw.startswith(b"\x89PNG"):
        return fail("仅支持 PNG 截图")

    award = _safe_name(data.get("award", "") or "中奖", 24)
    try:
        round_no = int(data.get("round", 0))
    except (TypeError, ValueError):
        round_no = 0
    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    os.makedirs(SHOT_DIR, exist_ok=True)
    base = "%s_%s_第%d轮" % (stamp, award, round_no)
    filename = base + ".png"
    path = os.path.join(SHOT_DIR, filename)
    seq = 2
    while os.path.exists(path):
        filename = "%s_%d.png" % (base, seq)
        path = os.path.join(SHOT_DIR, filename)
        seq += 1
    with FILE_LOCK:
        with open(path, "wb") as f:
            f.write(raw)
    log_event("揭晓截图", "%s（%d 字节）" % (filename, len(raw)))
    return jsonify({"ok": True, "file": filename, "path": path})


# ---------------------------------------------------------------- 静态页面
@app.route("/")
def index():
    return send_from_directory(APP_DIR, "index.html")


@app.route("/<path:filename>")
def assets(filename):
    return send_from_directory(APP_DIR, filename)


if __name__ == "__main__":
    print("年会大屏抽奖后端已启动: http://127.0.0.1:%d" % PORT)
    print("SQLite 数据库: " + DB_PATH)
    app.run(host="127.0.0.1", port=PORT, debug=False, threaded=True)
