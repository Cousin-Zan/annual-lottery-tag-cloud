/* ================= 年会抽奖大屏 · 前端逻辑 =================
   数据全部通过 Flask API 读写（SQLite），前端不存业务数据。*/
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const API = ''; // 同源，Flask 同时托管页面与 API

  const state = {
    config: { name: '年会抽奖', number: 0 },
    awards: [],
    currentAward: null,
    awardProgress: {}, // {awardKey: 已中奖人数}
    list: [],        // [{num,name,dept,photo}]
    winners: [],     // [{id,num,name,dept,awardName,prize,round,wonAt}]
    result: {},
    total: 0, won: 0, left: 0, remaining: 0,
    round: null, roundNo: 0,
  };
  const numMap = () => {
    const m = {};
    state.list.forEach((p) => (m[String(p.num)] = p));
    return m;
  };
  let drawing = false;
  let rollTimer = null;
  let pendingDraw = null;   // 当前一轮已选出、等待「停止」揭晓的结果
  let cloudSwapTimer = null;   // 待机时“背面渐隐换新”定时器
  let cloudNameCursor = 0;     // 候选池中下一个待展示的姓名下标
  let cloudShown = new Set();  // 本轮已展示过的姓名（按编号推进，保证逐个展示全部）
  let fadeRaf = null;          // 渐隐渐出动画帧（换名过渡）
  const fadeActive = new Set(); // 正在做渐隐/渐出的标签

  // ---------------- 网络 ----------------
  async function api(path, opts = {}) {
    const init = { method: opts.method || 'GET', headers: {}, ...opts };
    if (opts.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    const res = await fetch(API + path, init);
    let data;
    try { data = await res.json(); } catch (_) { data = { ok: false, error: '服务返回异常' }; }
    if (!res.ok || data.ok === false) throw new Error(data.error || ('请求失败 ' + res.status));
    return data;
  }

  let toastTimer = null;
  function toast(msg, ms = 2200) {
    const el = $('toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (el.hidden = true), ms);
  }

  function confirmBox(title, text) {
    return new Promise((resolve) => {
      $('confirmTitle').textContent = title;
      $('confirmText').textContent = text;
      $('modalConfirm').hidden = false;
      const done = (v) => {
        $('modalConfirm').hidden = true;
        $('confirmOk').onclick = null;
        $('confirmCancel').onclick = null;
        resolve(v);
      };
      $('confirmOk').onclick = () => done(true);
      $('confirmCancel').onclick = () => done(false);
    });
  }

  // ---------------- 渲染 ----------------
  function renderHeader() {
    // 标题固定为「幸运抽奖」，不再被后端默认 config.name 覆盖，避免刷新后变化
    $('evtTitle').textContent = '幸运抽奖';
    document.title = '幸运抽奖';
    $('statTotal').textContent = state.total;
    $('statWon').textContent = state.won;
    $('statLeft').textContent = state.left;
    $('sideCount').textContent = state.winners.length;

    const a = state.currentAward || { name: '未设置', prize: '', count: 0 };
    $('curAwardName').textContent = a.name;
    $('curAwardPrize').textContent = '奖品：' + (a.prize || '奖品待定');
    const done = (state.result[a.key] || []).length;
    const total = a.count || 0;
    $('curAwardProgress').textContent = `已抽 ${done} / ${total}`;

    // 本轮奖品展示卡：跟随当前奖项，无图时整卡隐藏
    const showcase = $('prizeShowcase');
    if (showcase) {
      showcase.hidden = !a.image;
      const divider = $('sidebarDivider');
      if (divider) divider.hidden = !a.image;
      if (a.image) {
        const imgEl = $('prizeImg');
        if (imgEl.getAttribute('src') !== a.image) imgEl.src = a.image;
        $('prizeTitle').textContent = a.name;
        $('prizeText').textContent = a.prize || '';
      }
    }

    // 奖励规则：每轮人数 × 轮数
    let per = 1, rounds = 1;
    if (Array.isArray(a.roundCounts) && a.roundCounts.length) per = Number(a.roundCounts[0]) || 1;
    else if (a.count && a.rounds) per = Math.ceil(Number(a.count) / Number(a.rounds)) || 1;
    rounds = Number(a.rounds) || 1;
    const ruleText = `奖励规则 · 每轮 ${per} 人 · 共 ${rounds} 轮`;
    if ($('awardRule')) $('awardRule').textContent = ruleText;
    updateBatchLabel();

    // 演示名单提示条：仅演示名单时显示
    const notice = $('demoNotice');
    if (notice) {
      notice.hidden = !state.demo;
      if (state.demo) $('demoCount').textContent = state.total;
    }
    syncSidebarTop();
  }

  // 中奖记录卡片顶部始终紧贴顶部面板底部：非 demo 时提示条隐藏、面板变矮，卡片自动变高填补空白
  function syncSidebarTop() {
    const panel = document.querySelector('.top-panel');
    const sidebar = document.querySelector('.sidebar');
    if (!panel || !sidebar) return;
    sidebar.style.top = Math.round(panel.offsetHeight) + 'px';
  }

  // 顶栏「本轮抽 N 人」= 当前奖项每轮人数
  function updateBatchLabel() {
    const el = $('batchLabel');
    if (!el) return;
    const a = state.currentAward;
    let per = 1;
    if (a) {
      if (Array.isArray(a.roundCounts) && a.roundCounts.length) per = Number(a.roundCounts[0]) || 1;
      else if (a.count && a.rounds) per = Math.ceil(Number(a.count) / Number(a.rounds)) || 1;
      else per = Number(a.count) || 1;
    }
    el.textContent = `本轮抽 ${per} 人`;
  }

  function renderSidebar() {
    const box = $('winnerList');
    if (!state.winners.length) {
      box.innerHTML = '<div class="winner-empty"><div class="we-title">暂无中奖记录</div><div class="we-sub">砸开金蛋后自动记录在这里</div></div>';
    } else {
      const m = numMap();
      box.innerHTML = state.winners.map((w) => {
        const p = m[w.num];
        const tier = awardTier(w.awardName);
        const avatar = p && p.photo
          ? `<img class="winner-avatar tier-${tier}" src="${p.photo}" alt="" />`
          : `<span class="winner-avatar-ph tier-${tier}">${TROPHY_SVG}</span>`;
        return `<div class="winner-item tier-${tier}">${avatar}
          <div class="winner-meta"><b class="winner-name-row"><span class="winner-name">${esc(w.name)}</span><span class="winner-award-tag tier-${tier}">${esc(w.awardName || '')}</span></b>
          <small>工号 ${esc(w.num)}${w.dept ? ' · ' + esc(w.dept) : ''}</small></div></div>`;
      }).join('');
    }
    // 渲染完直接滚到底部（保持最新在顶部，滚动位置对齐列表底端）
    box.scrollTop = box.scrollHeight;
    // 跑马灯（两段内容交替循环，见 renderTicker）
    renderTicker();
  }

  // ---------------- 底部跑马灯 ----------------
  // 两段内容交替循环：① 最近一轮抽取结果 ② 从最开始到现在的全部中奖名单。
  // 恒定线速度、时长随内容长度自适应（不写死秒数），滚完一遍切到下一段。
  const TICKER_SPEED = 110; // px/s
  let tickerPhase = 0;      // 0=最近一轮 1=全部名单
  let tickerSegments = [];  // 待滚动的两段文本
  let tickerRestartTimer = null;

  function tickerText(list) {
    return list.map((w) =>
      `🎉 恭喜 ${w.name}（工号 ${w.num}）获得 ${w.awardName || '奖品'} ${w.prize || ''}`
    ).join('　　') + '　　';
  }

  function buildTickerSegments() {
    const ws = state.winners || [];
    if (!ws.length) return [];
    // state.winners 已按 wonAt DESC 排好；最近一轮 = 最新 wonAt 那一批（同批落库时间戳相同）
    const newestAt = ws[0].wonAt || 0;
    const recent = ws.filter((w) => (w.wonAt || 0) === newestAt);
    // 全部名单：按时间正序（从最开始到现在），id 兜底保证同批内顺序稳定
    const all = ws.slice().sort((a, b) => (a.wonAt || 0) - (b.wonAt || 0) || (a.id || 0) - (b.id || 0));
    const tRecent = tickerText(recent);
    const tAll = tickerText(all);
    // 只有一批时两段相同，退化为单段循环
    return tRecent === tAll ? [tAll] : [tRecent, tAll];
  }

  function tickerPlay() {
    const tick = $('tickerTrack');
    if (!tick) return;
    if (!tickerSegments.length) {
      tick.textContent = ' 期待幸运儿诞生 · 好运正在路上 · ';
      tick.classList.add('empty');
      tick.style.animation = 'none';
      return;
    }
    tick.classList.remove('empty');
    tickerPhase %= tickerSegments.length;
    tick.textContent = tickerSegments[tickerPhase];
    // 停掉→强制回流→量尺寸→再启动，确保新内容从右侧重新滚入
    tick.style.animation = 'none';
    void tick.offsetWidth;
    const viewport = tick.parentElement.clientWidth; // 可视宽度（viewport 已避开右侧侧栏）
    const content = tick.scrollWidth;    // 文本实际宽度
    const dist = viewport + content;     // 从右侧屏外到左侧屏外的完整距离
    const dur = Math.max(6, dist / TICKER_SPEED); // 恒定速度 → 内容越多滚得越久
    tick.style.setProperty('--mq-from', viewport + 'px');
    tick.style.setProperty('--mq-to', (-content) + 'px');
    tick.style.animation = `marquee ${dur}s linear 1 both`;
  }

  function renderTicker() {
    tickerSegments = buildTickerSegments();
    tickerPhase = 0; // 有状态更新时从「最近一轮」重新播报
    tickerPlay();
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // 奖项 -> 奖牌色阶：特等奖铂金 / 一等奖金 / 二等奖银 / 三等奖铜，其余按名称分配
  const AWARD_TIERS = [
    { match: /特等|特奖|至尊|钻石|头奖/, tier: 'plat' },
    { match: /一等|金奖/, tier: 'gold' },
    { match: /二等|银奖/, tier: 'silver' },
    { match: /三等|铜奖/, tier: 'bronze' },
    { match: /优秀|优胜|杰出/, tier: 'purple' },
    { match: /幸运|好运|阳光/, tier: 'teal' },
    { match: /纪念|参与|鼓励|入围/, tier: 'slate' },
  ];
  const TIER_FALLBACK = ['purple', 'teal', 'slate'];
  function awardTier(name) {
    const s = String(name == null ? '' : name);
    for (const t of AWARD_TIERS) if (t.match.test(s)) return t.tier;
    // 未知奖项：按名称哈希稳定分配一个色阶，保证同一奖项颜色一致
    let h = 0;
    for (const ch of s) h = (h * 31 + ch.codePointAt(0)) >>> 0;
    return TIER_FALLBACK[h % TIER_FALLBACK.length];
  }

  // 奖杯图标（内联 SVG，颜色由 .tier-* 的 currentColor 决定）
  const TROPHY_SVG = '<svg class="trophy" viewBox="0 0 24 24" aria-hidden="true">' +
    '<path d="M7 3h10v2h3v3c0 3.2-2.2 5.5-5 5.9V17h2v2H7v-2h2v-3.1C6.2 13.5 4 11.2 4 8V5h3V3zm0 4H6v1c0 1.9 1.1 3.3 2.6 3.8A6 6 0 0 1 7 7.9V7zm10 0v.9c0 1-.3 1.9-.6 2.9C17.9 10.3 19 8.9 19 7V7h-2z" fill="currentColor"/></svg>';

  function renderAll() {
    renderHeader();
    renderSidebar();
  }

  async function loadState() {
    const d = await api('/api/state');
    Object.assign(state, d);
    renderAll();
  }

  // ---------------- 3D 标签云滚球 ----------------
  const CLOUD_MAX = 400;        // 球面上同时渲染的标签数（1080p 下清晰度与观感的平衡）
  const SWAP_INTERVAL = 500;    // 换名检查间隔（毫秒）：跟随缓慢自转，节奏柔和
  const SWAP_PER_TICK = 8;      // 每次检查最多替换的背面标签数
  const SWAP_COOLDOWN = 9000;   // 同一标签两次替换的最小间隔（毫秒）
  const FADE_DURATION = 700;    // 渐隐渐出单程时长（毫秒）：淡出 700ms + 淡入 700ms
  function tagSpeed() {
    // 待机自转：在原项目基础上再放慢约一半，更柔和、不晃眼
    return [0.04 * Math.random() + 0.005, -(0.04 * Math.random() + 0.005)];
  }
  function canvasSize() {
    const wrap = $('tagcloud');   // 滚球画布限制在侧栏左侧的舞台区
    const cv = $('tagcanvas');
    cv.width = wrap.clientWidth;
    cv.height = wrap.clientHeight;
  }

  // 候选池：全部未中奖者（名单优先显示姓名，无名单则显示工号）
  // 返回原始文本：写 DOM 时再转义，避免二次转义
  function cloudPool() {
    const won = new Set((state.winners || []).map((w) => String(w.num)));
    if (state.list.length) {
      return state.list
        .filter((p) => !won.has(String(p.num)))
        .map((p) => String(p.name || p.num));
    }
    const total = Math.max(state.total - won.size, 1);
    return Array.from({ length: Math.min(total, CLOUD_MAX) }, (_, i) => String(i + 1));
  }

  // 用候选池填充固定的 CLOUD_MAX 个槽位（DOM 元素一次建好，之后只改文本）
  function buildTagCloud() {
    canvasSize();
    const pool = cloudPool();
    if (!pool.length) pool.push('等待名单');
    // 初始展示前 CLOUD_MAX 个；已展示指针从这里之后开始，逐个展示全部姓名
    const initial = pool.slice(0, CLOUD_MAX);
    cloudNameCursor = initial.length;
    cloudShown = new Set(initial.map((n, i) => i)); // 用池下标记录，避免重名误判
    const tags = $('tags');
    tags.innerHTML = `<ul>${initial.map((t) => `<li><a href="javascript:void(0)">${esc(t)}</a></li>`).join('')}</ul>`;
    try {
      window.TagCanvas.Start('tagcanvas', 'tags', {
        textColour: null,
        outlineColour: '#c8912a',
        outlineThickness: 0.4,
        initial: tagSpeed(),
        dragControl: 0,
        textHeight: 14,
        noSelect: true,
        lock: 'xy',
        depth: 0.85,
        maxSpeed: 0.05,
        minSize: 0.5,
        wheelZoom: false,
      });
      $('tagcloud').classList.remove('hidden');
      $('tagcloudHint').hidden = pool.length > 0;
    } catch (e) {
      console.warn('TagCanvas 启动失败', e);
    }
  }

  // 背面渐隐换新：名字转到球背面（z>0，TagCanvas 已把它淡化到最暗）时才替换，
  // 于是换名发生在看不见的时候，转回正面已是新名字——完全无感、无跳变。
  // 注意 TagCanvas 的 z 语义：z<0 是正面(最亮 alpha≈0.78)，z>0 是背面(最暗 alpha≈0.33)，
  // alpha = minB + (maxB-minB)*(maxRadius - z)/(2*maxRadius)，z 越大越暗。
  // 关键：就地改 tag.text 并重测尺寸，绝不调用 Update()（它是 O(n²)，是卡顿根源）。
  function swapTagText(tag, name, now) {
    try {
      tag.text = [name];
      tag.text_original = name;
      if (tag.a) tag.a.textContent = name; // 同步 DOM，供 Reload/resize 使用
      tag.Measure(tag.tc.ctxt, tag.tc);    // 只重测这一个标签
      tag.__swappedAt = now;
      return true;
    } catch (_) {
      return false;
    }
  }
  // 取下一个未展示的姓名（按池下标推进；用 Set 记录避免重名误判）
  function nextName(pool) {
    const n = pool.length;
    if (!n) return null;
    for (let guard = 0; guard < n; guard++) {
      const i = cloudNameCursor % n;
      cloudNameCursor++;
      if (!cloudShown.has(i)) {
        cloudShown.add(i);
        if (cloudShown.size >= n) cloudShown.clear(); // 一轮展示完，重新开始
        return pool[i];
      }
    }
    return pool[cloudNameCursor++ % n];
  }
  // 给标签的 Calc 打补丁：TagCanvas 每帧算好后，再乘上我们控制的淡入淡出因子。
  // 这样能在不重建 DOM、不调用 Update() 的前提下，单独控制某个标签的可见度。
  function patchFadeCalc(tag) {
    if (tag.__fadePatched) return;
    const orig = tag.Calc;
    tag.Calc = function () {
      const r = orig.apply(this, arguments);
      if (this.__fadeMul != null) this.alpha *= this.__fadeMul;
      return r;
    };
    tag.__fadePatched = true;
  }

  // 渐隐渐出动画：用 rAF 推进某个标签的 __fadeMul（1=完全可见，0=全透明）
  function fadeTag(tag, from, to, dur, done) {
    patchFadeCalc(tag);
    tag.__fadeFrom = from;
    tag.__fadeTo = to;
    tag.__fadeStart = performance.now();
    tag.__fadeDur = dur;
    tag.__fadeMul = from;
    tag.__fadeDone = done || null;
    fadeActive.add(tag);
    if (fadeRaf == null) fadeRaf = requestAnimationFrame(fadeStep);
  }
  function fadeStep(ts) {
    fadeRaf = null;
    for (const tag of Array.from(fadeActive)) {
      let p = (ts - tag.__fadeStart) / tag.__fadeDur;
      if (p >= 1) p = 1;
      // 平滑 easeInOut
      const e = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
      tag.__fadeMul = tag.__fadeFrom + (tag.__fadeTo - tag.__fadeFrom) * e;
      if (p >= 1) {
        fadeActive.delete(tag);
        const done = tag.__fadeDone;
        tag.__fadeDone = null;
        if (done) done(tag);
      }
    }
    if (fadeActive.size) fadeRaf = requestAnimationFrame(fadeStep);
  }
  function clearFades(tc) {
    if (fadeRaf) { cancelAnimationFrame(fadeRaf); fadeRaf = null; }
    fadeActive.clear();
    if (tc && tc.taglist) for (const t of tc.taglist) t.__fadeMul = null;
  }

  function swapStep() {
    if (drawing) return;
    const tc = window.TagCanvas && window.TagCanvas.tc && window.TagCanvas.tc['tagcanvas'];
    if (!tc || !tc.taglist) return;
    const pool = cloudPool();
    if (pool.length > CLOUD_MAX && cloudShown.size === 0 && cloudNameCursor >= pool.length) {
      cloudNameCursor = 0; // 新一轮对齐
    }
    const now = Date.now();
    // 找出位于背面（z>0，越接近 max_radius 越暗越不可见）、已冷却、且未在动画中的标签
    // 按 z 降序：z 最大 = 球最背面 = 最暗，优先替换
    const back = [];
    for (const tag of tc.taglist) {
      if (tag.z > 0 && !fadeActive.has(tag) && now - (tag.__swappedAt || 0) >= SWAP_COOLDOWN) back.push(tag);
    }
    if (!back.length) return;
    back.sort((a, b) => b.z - a.z);
    let swapped = 0;
    for (const tag of back) {
      if (swapped >= SWAP_PER_TICK) break;
      const name = nextName(pool);
      if (name == null) break;
      // 两段式：先渐隐到全透明，再在不可见时换字，最后渐出（淡入）回来
      fadeTag(tag, 1, 0, FADE_DURATION, (t) => {
        if (swapTagText(t, name, Date.now())) {
          fadeTag(t, 0, 1, FADE_DURATION, null);
        } else {
          t.__fadeMul = null; // 换字失败，恢复可见
        }
      });
      swapped++;
    }
  }
  function startCloudRotate() {
    stopCloudRotate();
    cloudSwapTimer = setInterval(swapStep, SWAP_INTERVAL);
  }
  function stopCloudRotate() {
    if (cloudSwapTimer) { clearInterval(cloudSwapTimer); cloudSwapTimer = null; }
    const tc = window.TagCanvas && window.TagCanvas.tc && window.TagCanvas.tc['tagcanvas'];
    clearFades(tc); // 停止并清掉所有渐隐渐出，避免抽奖期间名字卡在半透明
  }

  function ballRollFast() {
    try { window.TagCanvas.SetSpeed('tagcanvas', [5, 1]); } catch (_) {}
  }
  function ballRollNormal() {
    try { window.TagCanvas.SetSpeed('tagcanvas', tagSpeed()); } catch (_) {}
  }
  function ballUpdate() {
    try { window.TagCanvas.Update('tagcanvas'); } catch (_) {}
  }
  function ballReload() {
    try { window.TagCanvas.Reload('tagcanvas'); } catch (_) {}
  }

  // 抽奖中：球体加速翻滚
  function showRolling() {
    stopCloudRotate(); // 抽奖期间暂停轮换，保证球上姓名稳定
    $('reveal').hidden = true;
    $('stageEmpty').hidden = true;
    $('tagcloud').classList.remove('hidden');
    $('tagcloudHint').hidden = true;
    buildTagCloud(); // 用最新候选池重建（已中奖者已从球上移除）
    ballRollFast();
  }

  // 揭晓名单完整矩阵：能拆成 r 排 × c 列就走 Grid，否则保持流式居中
  function chooseGrid(n) {
    if (n <= 6) return null;
    const vw = window.innerWidth;
    const cardW = Math.min(1820, vw * 0.95);
    const padX = Math.min(54, vw * 0.0281);
    const colGap = Math.min(12, vw * 0.00625);
    const cellWidth = (c) => (cardW - padX * 2 - (c - 1) * colGap) / c;
    const cands = [];
    for (let r = 2; r <= 5; r++) {
      for (let c = 5; c <= 10; c++) {
        if (r * c !== n || r > c) continue;
        if (cellWidth(c) < 155) continue; // 单条过窄则放弃该分解
        cands.push({ rows: r, cols: c, score: Math.abs(c / r - 1.6) + r * 0.08 });
      }
    }
    if (!cands.length) return null;
    cands.sort((a, b) => a.score - b.score);
    return cands[0];
  }

  // 揭晓：全屏遮罩 + 中央名单卡片（参考 12-04）
  function showReveal(people, awardName, prize, roundNo) {
    clearInterval(rollTimer);
    clearTimeout(revealClosingTimer); // 防止上一轮关闭动画残留
    $('reveal').classList.remove('closing');
    // 滚球淡出，中奖名单揭晓
    $('tagcloud').classList.add('hidden');
    $('stageEmpty').hidden = true;
    $('rollArea').hidden = true;
    const card = $('revealCard');
    card.classList.remove('tier-plat', 'tier-gold', 'tier-silver', 'tier-bronze', 'tier-purple', 'tier-teal', 'tier-slate',
      'cols-5', 'cols-6', 'cols-7', 'cols-8', 'cols-9', 'cols-10', 'grid-squeeze');
    card.classList.add('tier-' + awardTier(awardName));
    card.style.removeProperty('--row-h');
    card.style.removeProperty('--row-gap');
    const grid = chooseGrid(people.length);
    const list = $('revealList');
    const vh = window.innerHeight;
    const ROW_H = { 2: 108, 3: 90, 4: 76, 5: 64 };
    const ROW_GAP = { 2: 22, 3: 18, 4: 15, 5: 13 };
    if (grid) {
      card.classList.add('cols-' + grid.cols);
      card.style.setProperty('--row-h', Math.max(40, Math.round(ROW_H[grid.rows] * vh / 1080)) + 'px');
      card.style.setProperty('--row-gap', Math.round(ROW_GAP[grid.rows] * vh / 1080) + 'px');
    } else if (people.length > 6) {
      const rows = Math.ceil(people.length / 5);
      card.style.setProperty('--row-h', Math.max(34, Math.min(64, Math.round(600 * vh / 1080 / rows))) + 'px');
      card.style.setProperty('--row-gap', Math.max(6, Math.round(10 * vh / 1080)) + 'px');
    } else {
      card.style.setProperty('--row-gap', Math.max(8, Math.round(14 * vh / 1080)) + 'px');
    }
    list.className = 'reveal-list';
    // 人数少时竖排一列更聚焦；能拆成完整矩形时按 Grid 排布，否则流式居中
    list.classList.toggle('is-vertical', people.length <= 6);
    if (grid) { list.classList.add('is-grid'); list.style.setProperty('--cols', grid.cols); }
    else list.style.removeProperty('--cols');
    $('revealAward').textContent = (awardName || '中奖') + (prize ? ' · ' + prize : '');
    const noPrefix = grid && grid.cols >= 8 ? '' : '工号 ';
    list.innerHTML = people.map((p, i) => `
      <div class="reveal-item" style="--i:${i}">
        <span class="reveal-person">${esc(p.name || p.num)}</span>
        <span class="reveal-no">${noPrefix}${esc(p.num)}</span>
      </div>`).join('');
    $('reveal').hidden = false;
    fitRevealOneScreen(card, list, vh);
    // 重放入场动画
    card.style.animation = 'none'; void card.offsetWidth; card.style.animation = '';
    sfxPlayD(); // 名单出现：播 D（揭晓尾音）
    burstConfetti();
    // 动画结束后自动截取本次揭晓画面，静默备份到项目文件夹
    captureRevealShot(awardName, roundNo);
    // 揭晓后保持展示，点击任意处才关闭回到待机滚球
  }

  // ---------------- 揭晓截图备份 ----------------
  // 揭晓动画(0.55s)+条目错峰(最多 ~0.5s)结束后截图，等撒花铺开一瞬再抓，画面饱满。
  // html2canvas 会重新解析样式，需冻结动画/渐变文字，避免截出透明字或半帧。
  const SHOT_DELAY = 1150;
  let shotTimer = null;
  function captureRevealShot(awardName, roundNo) {
    clearTimeout(shotTimer);
    shotTimer = setTimeout(() => {
      const rev = $('reveal');
      if (!rev || rev.hidden || rev.classList.contains('closing')) return;
      if (typeof html2canvas !== 'function') return;
      // 只截揭晓画面（深色遮罩 + 中奖卡片），不含顶栏/侧栏/跑马灯。
      html2canvas(rev, {
        backgroundColor: '#0a0710',
        scale: Math.min(2, window.devicePixelRatio || 1),
        useCORS: true,
        logging: false,
        width: window.innerWidth,
        height: window.innerHeight,
        onclone: (doc) => {
          const st = doc.createElement('style');
          st.textContent = `
            /* 解除卡片 max-height/overflow 裁切，保证名单与底部提示完整截出 */
            .reveal-card { max-height: none !important; overflow: visible !important; height: auto !important; }
            /* 定格所有揭晓动画到终态，避免克隆文档里动画回到第 0 帧 */
            .reveal, .reveal * { animation: none !important; transition: none !important; }
            .reveal-item { opacity: 1 !important; transform: none !important; }
            .reveal-card { opacity: 1 !important; transform: none !important; }
            /* 特等奖姓名用 background-clip:text 渲染，html2canvas 不支持 → 换成实色 */
            .reveal-card.tier-plat .reveal-person {
              background: none !important;
              -webkit-background-clip: initial !important;
              background-clip: initial !important;
              -webkit-text-fill-color: #fff3d4 !important;
              color: #fff3d4 !important;
              filter: drop-shadow(0 0 8px rgba(255,224,150,.6)) !important;
            }
            /* 流光/星芒伪元素在克隆里删掉，避免截出半帧色带 */
            .reveal-card.tier-plat::before, .reveal-card.tier-plat::after { display: none !important; }
          `;
          doc.head.appendChild(st);
        },
      }).then((cv) => {
        const image = cv.toDataURL('image/png');
        return api('/api/screenshot/save', {
          method: 'POST', body: { image, award: awardName, round: roundNo },
        });
      }).then((d) => {
        console.info('[截图备份] 已保存：' + (d.file || '?'));
      }).catch((e) => {
        console.warn('[截图备份] 保存失败：' + (e && e.message));
      });
    }, SHOT_DELAY);
  }

  let revealClosingTimer = null;
  function hideReveal() {
    const rev = $('reveal');
    if (rev.hidden || rev.classList.contains('closing')) return; // 动画期间忽略重复点击
    rev.classList.add('closing'); // 触发退出动画（遮罩淡出 + 卡片缩小）
    clearTimeout(revealClosingTimer);
    revealClosingTimer = setTimeout(() => {
      rev.classList.remove('closing');
      rev.hidden = true;
      revealClosingTimer = null;
      showEmptyStage(); // 关闭后回到待机滚球（按最新中奖状态重建）
    }, 620); // 略大于 CSS 收缩动画时长 0.55s（与弹出动画一致）
  }

  function fitRevealText() {
    document.querySelectorAll('.reveal-item').forEach((item) => {
      const el = item.querySelector('.reveal-person');
      if (!el) return;
      el.style.fontSize = '';
      const base = parseFloat(getComputedStyle(el).fontSize);
      const cs = getComputedStyle(item);
      const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
      const personPadRight = parseFloat(getComputedStyle(el).paddingRight) || 0;
      // 姓名/工号各占半列，竖线固定在卡片中轴；姓名可用宽度按半列计算
      const avail = (item.clientWidth - padX) / 2 - personPadRight - 4;
      let units = 0;
      for (const ch of el.textContent) units += /[\u4e00-\u9fff]/.test(ch) ? 1.06 : 0.62;
      if (units > 0 && avail > 0) el.style.fontSize = Math.max(12, Math.floor(Math.min(base, avail / units))) + 'px';
    });
  }

  // 一屏自适应：卡片 overflow:hidden 不出滚动条，按真实溢出逐级收紧，必要时自动加列，保证名单完整可见
  function fitRevealOneScreen(card, list, vh) {
    const maxH = Math.min(960, vh * 0.88) - 4; // 扣掉上下 2px 边框
    card.classList.remove('grid-squeeze', 'grid-squeeze-2');
    card.style.removeProperty('--item-px');
    fitRevealText();
    if (card.scrollWidth > card.clientWidth) card.style.setProperty('--item-px', '6px');
    if (card.scrollHeight <= maxH) return;
    card.classList.add('grid-squeeze');
    fitRevealText();
    if (card.scrollHeight <= maxH) return;
    card.classList.add('grid-squeeze-2');
    const squeezeRows = () => {
      for (let i = 0; i < 8 && card.scrollHeight > maxH; i++) {
        const k = Math.max(0.5, Math.min(0.92, (maxH - 2) / card.scrollHeight));
        const cs = getComputedStyle(card);
        const rowH = parseFloat(cs.getPropertyValue('--row-h')) || 48;
        const rowGap = parseFloat(cs.getPropertyValue('--row-gap')) || 8;
        card.style.setProperty('--row-h', Math.max(18, Math.floor(rowH * k)) + 'px');
        card.style.setProperty('--row-gap', Math.max(2, Math.floor(rowGap * k)) + 'px');
        fitRevealText();
        if (card.scrollWidth > card.clientWidth) card.style.setProperty('--item-px', '6px');
      }
    };
    squeezeRows();
    // 极端矮屏 + 超多人数：行高已到下限仍超高时，增列减少行数
    if (card.scrollHeight > maxH) {
      const n = list.children.length;
      const cs = getComputedStyle(card);
      const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
      const maxRows = Math.max(1, Math.floor((maxH - padY - 120) / 24));
      list.classList.add('is-grid');
      list.style.setProperty('--cols', String(Math.min(12, Math.max(5, Math.ceil(n / maxRows)))));
      card.style.setProperty('--row-h', '32px');
      card.style.setProperty('--row-gap', '4px');
      fitRevealText();
      squeezeRows();
    }
  }

  // 待机：恢复滚球慢速旋转 + 启动姓名轮换
  function showEmptyStage() {
    clearInterval(rollTimer);
    stopCloudRotate();
    $('rollArea').hidden = true;
    $('reveal').hidden = true;
    $('stageEmpty').hidden = true;
    if (state.list.length || state.total > 0) {
      buildTagCloud();
      ballRollNormal();
      startCloudRotate();
    }
  }

  // 撒花粒子：星光常驻舞台层，彩带画在揭晓层（盖在卡片之上）
  let confettiCtx = null, revealCtx = null, confettiParts = [], confettiRAF = null;
  function initConfetti() {
    const cv = $('particles');
    const rcv = $('revealConfetti');
    const stage = $('stage');
    let resizeTimer = null;
    const resize = () => {
      cv.width = stage.clientWidth;
      cv.height = stage.clientHeight;
      // 揭晓层为全屏 fixed，画布按视口尺寸
      rcv.width = window.innerWidth;
      rcv.height = window.innerHeight;
      // 顶部面板随视口变化，中奖记录卡片重新贴合
      syncSidebarTop();
      // 跑马灯可视宽度随视口变化，重算滚动距离
      clearTimeout(tickerRestartTimer);
      tickerRestartTimer = setTimeout(tickerPlay, 200);
      // tagcanvas 画布同步重算并重载
      if (window.TagCanvas) {
        canvasSize();
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(ballReload, 200);
      }
    };
    resize();
    window.addEventListener('resize', resize);
    confettiCtx = cv.getContext('2d');
    revealCtx = rcv.getContext('2d');
    // 常驻星光背景
    stars = Array.from({ length: 70 }, () => ({
      x: Math.random() * cv.width, y: Math.random() * cv.height,
      r: Math.random() * 1.6 + 0.3, s: Math.random() * 0.5 + 0.1,
      a: Math.random() * Math.PI * 2,
    }));
    loopConfetti();
  }
  let stars = [];
  const colors = ['#f7cf6a', '#fff0c0', '#e8433f', '#ffd700', '#c8912a'];
  function burstConfetti() {
    const rcv = $('revealConfetti');
    // 从卡片上方（屏幕中上部）向两侧喷射
    for (let i = 0; i < 160; i++) {
      confettiParts.push({
        x: rcv.width / 2 + (Math.random() - 0.5) * rcv.width * 0.5,
        y: rcv.height * 0.32,
        vx: (Math.random() - 0.5) * 9,
        vy: -Math.random() * 9 - 3,
        g: 0.22 + Math.random() * 0.12,
        size: 4 + Math.random() * 6,
        color: colors[Math.floor(Math.random() * colors.length)],
        rot: Math.random() * Math.PI * 2,
        vr: (Math.random() - 0.5) * 0.3,
        life: 1,
      });
    }
  }
  function loopConfetti() {
    const ctx = confettiCtx;
    if (!ctx) return;
    const cv = ctx.canvas;
    ctx.clearRect(0, 0, cv.width, cv.height);
    // 星光
    ctx.save();
    stars.forEach((s) => {
      s.a += 0.01;
      ctx.globalAlpha = 0.25 + Math.abs(Math.sin(s.a)) * 0.5;
      ctx.fillStyle = '#f7cf6a';
      ctx.beginPath(); ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2); ctx.fill();
    });
    ctx.restore();
    // 彩带：画在揭晓层画布上（盖住卡片），星光仍留在舞台层
    if (revealCtx) {
      const rcv = revealCtx.canvas;
      revealCtx.clearRect(0, 0, rcv.width, rcv.height);
      confettiParts = confettiParts.filter((p) => {
        p.vy += p.g; p.x += p.vx; p.y += p.vy; p.rot += p.vr; p.life -= 0.008;
        if (p.y > rcv.height + 20 || p.life <= 0) return false;
        revealCtx.save();
        revealCtx.globalAlpha = Math.max(0, p.life);
        revealCtx.translate(p.x, p.y); revealCtx.rotate(p.rot);
        revealCtx.fillStyle = p.color;
        revealCtx.fillRect(-p.size / 2, -p.size / 2, p.size, p.size * 0.6);
        revealCtx.restore();
        return true;
      });
    }
    confettiRAF = requestAnimationFrame(loopConfetti);
  }

  // ---------------- 抽奖流程（直接开抽 / 停止揭晓） ----------------
  // 顶部按钮状态：待机=开始新一轮，抽中=停止
  function setDrawButton(rolling) {
    const btn = $('btnDraw');
    if (!btn) return;
    // 自动开奖流程：滚动期间按钮禁用，不再切换成「停止」
    btn.classList.remove('danger');
    btn.disabled = !!rolling;
    btn.innerHTML = '<span class="ab-ico">✦</span> 开始新一轮';
  }

  // 当前奖项每轮人数
  function currentPerRound(a) {
    if (!a) return 1;
    if (Array.isArray(a.roundCounts) && a.roundCounts.length) return Number(a.roundCounts[0]) || 1;
    if (a.count && a.rounds) return Math.ceil(Number(a.count) / Number(a.rounds)) || 1;
    return Number(a.count) || 1;
  }

  // 点击主按钮：开始新一轮（自动开奖，滚动期间按钮禁用，不再需要点停止）
  async function toggleDraw() {
    if (drawing) return; // 滚动中不重复触发
    // 声音总开关开启时，借这次用户手势补播被浏览器拦下的 BGM
    if (soundOn) {
      const bgm = $('bgm');
      if (bgm && bgm.paused) { bgm.volume = BGM_BASE; bgm.play().catch(() => {}); }
    }
    const a = state.currentAward;
    if (!a) return toast('请先设置当前奖项');
    const done = (state.result[a.key] || []).length;
    const remain = Math.max(0, (a.count || 0) - done);
    if (!remain) return toast('「' + a.name + '」已全部抽完');

    drawing = true;
    setDrawButton(true);
    showRolling();
    let revealed = false; // 防重入：ended 与兜底定时器只让一个生效
    // 播 pre（滚动音），播完自动开奖；回调参数 g 防止上一轮串场
    sfxRollAuto((g) => {
      if (revealed || g !== sfxGen) return;
      revealed = true;
      autoReveal();
    });
    try {
      // 抽取结果先备好（落库在开奖时进行）
      const d = await api('/api/draw', { method: 'POST', body: { awardKey: a.key, mode: '0', qty: currentPerRound(a), allin: false } });
      pendingDraw = { people: d.people || [], award: d.award, prize: a.prize, awardKey: a.key, roundNo: (d.round && d.round.roundNo) || state.roundNo || 0 };
      // 若 pre 已播完但结果才回来，立即补开奖
      if (revealed) autoReveal();
    } catch (e) {
      drawing = false;
      sfxStop();
      pendingDraw = null;
      setDrawButton(false);
      showEmptyStage();
      toast(e.message);
    }
  }

  // 自动开奖：pre 播完后揭晓本轮结果并落库，同时播 D
  async function autoReveal() {
    if (!pendingDraw) return;
    const p = pendingDraw;
    pendingDraw = null;
    clearInterval(rollTimer);
    showReveal(p.people, p.award, p.prize, p.roundNo); // 内部播 D
    drawing = false;
    setDrawButton(false);
    try {
      await api('/api/win/all', { method: 'POST', body: { awardKey: p.awardKey } });
      await loadState();
    } catch (e) { toast('落库失败：' + e.message); }
  }

  // ---------------- 奖项设置 ----------------
  function openAwardsModal() {
    const box = $('awardEditList');
    const rows = state.awards.length ? state.awards : [{ key: '', name: '', count: 1, prize: '' }];
    box.innerHTML = rows.map((a, i) => awardRow(a, i)).join('');
    $('modalAwards').hidden = false;
  }
  // 固定每轮人数：总人数 = 每轮人数 × 轮数，单奖项上限 60
  function awardPlan(a) {
    const raw = Array.isArray(a.roundCounts) && a.roundCounts.length ? a.roundCounts : null;
    const per = Math.max(1, Math.min(60, Number(raw ? raw[0] : Math.ceil((Number(a.count) || 1) / (Number(a.rounds) || 1))) || 1));
    const maxRounds = Math.max(1, Math.floor(60 / per));
    const rounds = Math.max(1, Math.min(maxRounds, Number(a.rounds) || 1));
    return { per, rounds };
  }
  // 奖品图上传单元格（参考 8001：36×36 虚线框，1:1 校验后走 /api/awards/image）
  function awardImageCell(url) {
    return `<div class="award-image-cell${url ? ' has-image' : ''}" title="点击上传奖品图（需 1:1 正方形）">
      ${url ? `<img src="${esc(url)}" alt="奖品图" /><button class="award-image-clear" type="button" title="移除奖品图">×</button>` : '<span>＋</span>'}
      <input class="award-image-input" type="file" accept="image/png,image/jpeg,image/webp,image/gif" />
      <input class="award-image-url" value="${esc(url)}" />
    </div>`;
  }
  function awardRow(a, i) {
    const { per, rounds } = awardPlan(a);
    const checked = state.currentAward && state.currentAward.key === a.key ? 'checked' : '';
    const done = Number((state.awardProgress || {})[a.key] || 0);
    const total = per * rounds;
    return `<div class="award-edit-row" data-i="${i}" data-key="${esc(a.key || '')}">
      <input type="radio" name="curAward" class="a-current" title="设为当前奖项" ${checked} />
      <input class="a-name" placeholder="如：特等奖" value="${esc(a.name)}" />
      <input class="a-prize" placeholder="如：iPhone 16 Pro" value="${esc(a.prize || '')}" />
      ${awardImageCell(a.image || '')}
      <input class="a-per" type="number" min="1" max="60" value="${per}" title="每轮抽取人数" />
      <input class="a-rounds" type="number" min="1" max="${Math.floor(60 / per)}" value="${rounds}" title="抽取轮数" />
      <span class="a-progress${done >= total ? ' done' : ''}">${done}/${total}</span>
      <button class="a-del" title="删除该奖项" type="button">✕</button>
    </div>`;
  }
  async function uploadAwardImageFile(file, cell) {
    cell.dataset.uploading = '1';
    cell.innerHTML = '<span>…</span>';
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await fetch(API + '/api/awards/image', { method: 'POST', body: fd });
      const data = await res.json();
      if (!res.ok || data.ok === false) throw new Error(data.error || '上传失败');
      cell.outerHTML = awardImageCell(data.url);
      toast('奖品图已上传，点「保存设置」生效');
    } catch (e) {
      cell.outerHTML = awardImageCell('');
      toast('图片上传失败：' + e.message);
    }
  }
  function syncAwardRow(row) {
    if (!row) return;
    const perInput = row.querySelector('.a-per');
    const roundsInput = row.querySelector('.a-rounds');
    const per = Math.max(1, Math.min(60, parseInt(perInput.value, 10) || 1));
    const maxRounds = Math.max(1, Math.floor(60 / per));
    roundsInput.max = maxRounds;
    const rounds = Math.max(1, Math.min(maxRounds, parseInt(roundsInput.value, 10) || 1));
    roundsInput.value = rounds;
    const total = per * rounds;
    const name = row.querySelector('.a-name').value.trim();
    const done = Number((state.awardProgress || {})[row.dataset.key] || 0);
    const cell = row.querySelector('.a-progress');
    cell.textContent = `${done}/${total}`;
    cell.classList.toggle('done', done >= total);
  }
  function collectAwards() {
    const curRadio = document.querySelector('input[name=curAward]:checked');
    const curRow = curRadio ? curRadio.closest('.award-edit-row') : null;
    const out = [];
    document.querySelectorAll('.award-edit-row').forEach((row) => {
      const name = row.querySelector('.a-name').value.trim();
      if (!name) return;
      const per = Math.max(1, Math.min(60, parseInt(row.querySelector('.a-per').value, 10) || 1));
      const maxRounds = Math.max(1, Math.floor(60 / per));
      const rounds = Math.max(1, Math.min(maxRounds, parseInt(row.querySelector('.a-rounds').value, 10) || 1));
      out.push({
        key: row.dataset.key || '',
        name,
        prize: row.querySelector('.a-prize').value.trim(),
        image: (row.querySelector('.award-image-url') || {}).value || '',
        count: per * rounds,
        rounds,
        roundCounts: Array(rounds).fill(per),
      });
    });
    // 保留原有 key（按名称匹配）
    state.awards.forEach((a) => {
      const hit = out.find((x) => x.name === a.name && !x.key);
      if (hit) hit.key = a.key;
    });
    let current = '';
    if (curRow) {
      const name = curRow.querySelector('.a-name').value.trim();
      const hit = out.find((x) => x.name === name);
      if (hit) current = hit.key;
    }
    return { awards: out, current };
  }
  async function saveAwards() {
    const { awards, current } = collectAwards();
    if (!awards.length) return toast('至少保留一个奖项');
    try {
      const d = await api('/api/awards/save', { method: 'POST', body: { awards, current } });
      $('modalAwards').hidden = true;
      await loadState();
      showEmptyStage();
      toast(d.roundCleared ? '奖项已切换，点击开始抽奖抽取幸运儿' : '奖项设置已保存');
    } catch (e) { toast(e.message); }
  }

  // ---------------- 名单管理 ----------------
  function openRosterModal() {
    $('rosterTip').textContent = `当前名单 ${state.list.length} 人 · 已中奖 ${state.won} 人`;
    $('modalRoster').hidden = false;
    api('/api/local-files').then((d) => {
      $('fileStat').textContent = `中奖 ${d.winners} 条 · 日志 ${d.logLines} 行`;
    }).catch(() => {});
  }
  // 工号形态：纯数字(123) 或 字母+数字(E00001/A001/EMP2024)，且必须含数字
  function looksLikeNum(s) { return /^[A-Za-z]*\d[A-Za-z0-9]*$/.test(s); }
  function parseRoster(text) {
    const out = [];
    text.split(/\r?\n/).forEach((line) => {
      const s = line.trim();
      if (!s) return;
      const parts = s.split(/[\t,，\s]+/).filter(Boolean);
      if (parts.length >= 2 && looksLikeNum(parts[0])) {
        out.push({ num: parts[0], name: parts[1], dept: parts.slice(2).join(' ') });
      } else {
        out.push({ num: String(out.length + 1), name: parts[0], dept: parts.slice(1).join(' ') });
      }
    });
    return out;
  }

  // 解析 CSV 一行为字段数组（支持双引号包裹、引号内逗号、"" 转义）
  function parseCsvLine(line) {
    const cells = [];
    let cur = '', inQuote = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuote && line[i + 1] === '"') { cur += '"'; i++; }
        else inQuote = !inQuote;
      } else if ((ch === ',' || ch === '\t') && !inQuote) {
        cells.push(cur.trim()); cur = '';
      } else cur += ch;
    }
    cells.push(cur.trim());
    return cells;
  }

  // 按字节解码 CSV：UTF-8 严格解码失败（含 GBK 中文字节）时回退 GB18030
  function decodeCsvBuffer(buf) {
    try {
      // fatal:true 遇到非法 UTF-8 字节会抛错，从而能识别 GBK 文件
      return new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch (e) {
      try { return new TextDecoder('gb18030').decode(buf); }
      catch (e2) { return new TextDecoder('utf-8').decode(buf); }
    }
  }

  // 读取 CSV 文件 → 转成「工号 姓名 部门」文本填入文本框，自动跳过表头和识别编码
  function readCsvFile(file) {
    const reader = new FileReader();
    reader.onload = () => {
      let text = decodeCsvBuffer(reader.result).replace(/^\uFEFF/, ''); // 解码 + 去 BOM
      const lines = text.split(/\r?\n/).filter((l) => l.trim());
      if (!lines.length) return toast('CSV 文件为空');
      // 表头：首行含「姓名/工号/部门/序号/name/num/dept」等文字且无「工号列」时跳过
      const first = parseCsvLine(lines[0]);
      const headerWords = /^(姓名|名字|工号|部门|序号|编号|name|dept|id|number|num)$/i;
      if (first.some((c) => headerWords.test(c)) && !first.some((c) => /^[A-Za-z0-9]+\d$/.test(c))) {
        lines.shift();
      }
      const normalized = lines.map((line) => parseCsvLine(line).filter((c) => c !== '').join(' ')).join('\n');
      $('rosterText').value = normalized;
      const n = parseRoster(normalized).length;
      toast(`已读取 CSV：${n} 人，请核对后点「导入名单」`);
    };
    reader.onerror = () => toast('CSV 文件读取失败');
    reader.readAsArrayBuffer(file);
  }
  async function importRoster() {
    const list = parseRoster($('rosterText').value);
    if (!list.length) return toast('未解析到有效数据');
    const ok = await confirmBox('导入名单', `将导入 ${list.length} 人，并清空当前中奖记录与抽奖状态，是否继续？`);
    if (!ok) return;
    try {
      const d = await api('/api/roster/import', { method: 'POST', body: { list } });
      $('modalRoster').hidden = true;
      await loadState();       // 先用新数据刷新 state 与顶部计数
      showEmptyStage();        // 再用新名单重建滚球，避免球仍停留在旧名单
      toast(`已导入 ${d.count} 人`);
    } catch (e) { toast(e.message); }
  }
  async function genDemo() {
    const n = parseInt(prompt('生成演示名单人数（默认 2000）：', '2000'), 10) || 2000;
    const ok = await confirmBox('生成演示名单', `将生成 ${n} 人演示名单并清空中奖记录，是否继续？`);
    if (!ok) return;
    try {
      const d = await api('/api/roster/demo', { method: 'POST', body: { count: n } });
      $('modalRoster').hidden = true;
      await loadState();
      showEmptyStage();
      toast(`已生成 ${d.count} 人演示名单`);
    } catch (e) { toast(e.message); }
  }
  async function clearRoster() {
    const ok = await confirmBox('清空名单', '将清空全部名单、中奖记录与抽奖状态，是否继续？');
    if (!ok) return;
    try {
      await api('/api/roster/clear', { method: 'POST', body: {} });
      $('modalRoster').hidden = true;
      await loadState();
      showEmptyStage();
      toast('名单已清空');
    } catch (e) { toast(e.message); }
  }

  // ---------------- 清空 / 音乐 ----------------
  async function clearRecords() {
    if (!state.winners.length) return toast('当前没有中奖记录');
    const ok = await confirmBox('清空中奖记录', `将清空全部 ${state.winners.length} 条中奖记录（名单与奖项保留），是否继续？`);
    if (!ok) return;
    try {
      await api('/api/clear', { method: 'POST', body: {} });
      showEmptyStage();
      await loadState();
      toast('中奖记录已清空');
    } catch (e) { toast(e.message); }
  }
  // 声音总开关：一个按钮同时控制背景音乐 + 抽奖音效
  function applySound(on) {
    soundOn = on;
    const btn = $('btnMusic');
    const a = $('bgm');
    btn.classList.toggle('playing', on);
    btn.textContent = on ? '♫' : '♪';
    btn.title = on ? '关闭声音（背景音乐 + 抽奖音效）' : '开启声音（背景音乐 + 抽奖音效）';
    if (on) {
      a.volume = BGM_BASE; // 回到基准音量（音效期间由 bgmDuck 自动避让）
      a.play().catch(() => {}); // 无用户手势时浏览器会拦截，交给后续点击补播
    } else {
      a.pause();
      sfxSilence(); // 静音当前音效，但不打断在途开奖流程
    }
  }

  function toggleMusic() { applySound(!soundOn); }

  // ---------------- 抽奖音效（用户自制 pre + D）----------------
  // 自动开奖流程：点开始播 pre(6.35s，滚动期)，pre 播完接 D(4.7s，开奖)。
  const SFX_VER = '?v=pre';       // 破缓存版本号（音效改动后递增）
  const SFX = {
    pre: '/sfx/user_pre.mp3' + SFX_VER,  // 滚动期音效（用户自制，固定时长）
    d:   '/sfx/user_d.mp3' + SFX_VER,    // 开奖揭晓音（由 D.WAV 转码）
  };
  const PRE_FALLBACK_MS = 6350;   // pre 时长兜底：若 ended 未触发，用定时器触发开奖
  const BGM_BASE = 0.25;   // BGM 正常音量（与 toggleMusic 一致）
  const BGM_DUCK = 0.05;   // 音效播放时 BGM 压低到的音量（避让）

  let soundOn = false;   // 声音总开关：默认关闭，一处控制 BGM + 抽奖音效（按钮 ♫/♪）
  let sfxGen = 0;        // 代际计数：递增即让在途回调失效，防止串场
  let sfxNodes = [];     // 当前在播的所有 Audio
  let bgmDuckTimer = null;

  // BGM 音量平滑避让：有音效时压低，音效结束后回到正常音量
  function bgmDuck(on) {
    const a = $('bgm');
    if (!a) return;
    clearInterval(bgmDuckTimer);
    const target = on ? BGM_DUCK : BGM_BASE;
    bgmDuckTimer = setInterval(() => {
      const cur = a.volume;
      if (Math.abs(cur - target) < 0.004) {
        a.volume = target;
        clearInterval(bgmDuckTimer);
      } else {
        a.volume = cur + (target - cur) * 0.35;
      }
    }, 30);
  }

  function sfxStop() {
    sfxGen++;
    sfxNodes.forEach((a) => {
      try { a.loop = false; a.pause(); a.currentTime = 0; } catch (_) {}
    });
    sfxNodes = [];
    bgmDuck(false); // 音效停止，BGM 恢复
  }

  // 仅静音在播音效，不递增 sfxGen：关闭声音总开关时用，避免让在途开奖回调失效
  function sfxSilence() {
    sfxNodes.forEach((a) => {
      try { a.loop = false; a.pause(); a.currentTime = 0; } catch (_) {}
    });
    sfxNodes = [];
    bgmDuck(false);
  }

  function sfxPlay(url, volume, loop, onEnded) {
    const a = new Audio(url);
    a.volume = volume;
    a.loop = !!loop;
    sfxNodes.push(a);
    if (onEnded) a.addEventListener('ended', onEnded);
    a.play().catch(() => {});
    return a;
  }

  // 开抽：播 pre，结束时回调 onEnd（用于自动开奖）。ended + 定时器双保险，谁先到算谁。
  // 返回 gen，供取消时校验，防止上一轮的回调串到新一轮。
  function sfxRollAuto(onEnd) {
    sfxStop();
    const gen = sfxGen;
    let fired = false; // ended 与兜底定时器只让一个生效
    const done = () => { if (fired || gen !== sfxGen) return; fired = true; onEnd(gen); };
    if (soundOn) {
      bgmDuck(true);
      sfxPlay(SFX.pre, 0.8, false, done);
    }
    setTimeout(done, PRE_FALLBACK_MS);
    return gen;
  }

  // 开奖揭晓：直接播 D，播完让 BGM 恢复
  function sfxPlayD(gen) {
    if (!soundOn) { bgmDuck(false); return; }
    sfxPlay(SFX.d, 0.8, false, () => { if (gen === undefined || gen === sfxGen) bgmDuck(false); });
  }
  // ---------------- 快捷切换奖项 ----------------
  function toggleQuickMenu() {
    const menu = $('quickMenu');
    if (!menu.hidden) { menu.hidden = true; return; }
    menu.innerHTML = state.awards.map((a) =>
      `<button data-key="${esc(a.key)}" class="${state.currentAward && state.currentAward.key === a.key ? 'on' : ''}">${esc(a.name)} · ${a.count}人</button>`).join('');
    // 贴在「切换」按钮正下方弹出，右缘不超出屏幕
    const btn = $('btnAwardQuick');
    const screen = document.querySelector('.screen');
    const b = btn.getBoundingClientRect();
    const s = screen.getBoundingClientRect();
    menu.hidden = false;
    let left = b.left - s.left;
    const maxLeft = s.width - menu.offsetWidth - 8;
    if (left > maxLeft) left = Math.max(8, maxLeft);
    menu.style.left = left + 'px';
    menu.style.top = (b.bottom - s.top + 6) + 'px';
    menu.querySelectorAll('button').forEach((b) => {
      b.onclick = async () => {
        menu.hidden = true;
        try {
          const d = await api('/api/awards/current', { method: 'POST', body: { key: b.dataset.key } });
          await loadState();
          if (d.roundCleared) showEmptyStage();
          toast('已切换当前奖项');
        } catch (e) { toast(e.message); }
      };
    });
  }

  // ---------------- 事件绑定 ----------------
  function bind() {
    document.querySelectorAll('[data-close]').forEach((b) => {
      b.onclick = () => {
        b.closest('.modal-mask').hidden = true;
      };
    });
    document.querySelectorAll('.modal-mask').forEach((mask) => {
      // 记录按下点：框选文字后拖到弹窗外松开时，click 会派发到共同祖先(mask)，
      // 此时按下点仍在弹窗内，不能误判为「点遮罩关闭」。
      let downOnMask = false;
      mask.addEventListener('mousedown', (e) => { downOnMask = (e.target === mask); });
      mask.addEventListener('click', (e) => {
        if (e.target === mask && downOnMask) mask.hidden = true;
        downOnMask = false;
      });
    });

    // 揭晓遮罩：点击任意处关闭并回到待机滚球
    $('reveal').addEventListener('click', hideReveal);

    $('btnDraw').onclick = toggleDraw;

    $('btnAwards').onclick = openAwardsModal;
    $('btnAddAward').onclick = () => {
      const box = $('awardEditList');
      box.insertAdjacentHTML('beforeend', awardRow({ key: '', name: '', count: 1, rounds: 1, prize: '' }, box.children.length));
    };
    $('btnSaveAwards').onclick = saveAwards;

    $('btnRoster').onclick = openRosterModal;
    $('btnImportRoster').onclick = importRoster;
    $('btnPickCsv').onclick = () => $('csvFile').click();
    $('csvFile').onchange = (e) => {
      const f = e.target.files && e.target.files[0];
      if (f) readCsvFile(f);
      e.target.value = ''; // 允许重复选同一文件
    };
    $('btnDemo').onclick = genDemo;
    $('btnClearRoster').onclick = clearRoster;

    $('btnClear').onclick = clearRecords;
    $('btnMusic').onclick = toggleMusic;
    $('btnAwardQuick').onclick = (e) => { e.stopPropagation(); toggleQuickMenu(); };

    // 演示提示条：点击导入真实名单 -> 打开名单管理
    if ($('btnImportReal')) $('btnImportReal').onclick = () => openRosterModal();

    document.addEventListener('click', (e) => {
      if (!$('quickMenu').hidden && !$('quickMenu').contains(e.target) && e.target !== $('btnAwardQuick')) {
        $('quickMenu').hidden = true;
      }
    });

    // 奖项删除 / 奖品图上传与清除
    $('awardEditList').addEventListener('click', (e) => {
      if (e.target.classList.contains('a-del')) {
        const rows = $('awardEditList').querySelectorAll('.award-edit-row');
        if (rows.length > 1) e.target.closest('.award-edit-row').remove();
        else toast('至少保留一个奖项');
        return;
      }
      if (e.target.classList.contains('award-image-clear')) {
        const cell = e.target.closest('.award-image-cell');
        if (cell && !cell.dataset.uploading) {
          cell.outerHTML = awardImageCell('');
          toast('奖品图已移除，点「保存设置」生效');
        }
        return;
      }
      const cell = e.target.closest('.award-image-cell');
      if (cell && !cell.dataset.uploading) {
        const input = cell.querySelector('.award-image-input');
        if (input) input.click();
      }
    });
    // 奖品图选文件：与 8001 一致的前端 1:1 预检 + 大小限制，再走后端上传
    $('awardEditList').addEventListener('change', (e) => {
      if (!e.target.classList.contains('award-image-input')) return;
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const cell = e.target.closest('.award-image-cell');
      if (cell.dataset.uploading) return;
      const objectUrl = URL.createObjectURL(file);
      const probe = new Image();
      probe.onload = () => {
        const w = probe.naturalWidth, h = probe.naturalHeight;
        URL.revokeObjectURL(objectUrl);
        e.target.value = '';
        if (w !== h) return toast('奖品图需为 1:1 正方形，当前为 ' + w + '×' + h);
        if (file.size > 5 * 1024 * 1024) return toast('图片不能超过 5MB');
        uploadAwardImageFile(file, cell);
      };
      probe.onerror = () => {
        URL.revokeObjectURL(objectUrl);
        e.target.value = '';
        toast('无法读取该图片，请重新选择');
      };
      probe.src = objectUrl;
    });
    // 每轮人数/轮数/名称变化时，自动更新进度分母
    $('awardEditList').addEventListener('input', (e) => {
      if (e.target.matches('.a-per, .a-rounds, .a-name')) syncAwardRow(e.target.closest('.award-edit-row'));
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') document.querySelectorAll('.modal-mask').forEach((m) => (m.hidden = true));
    });
    // 跑马灯滚完一遍后切换段落（最近一轮 → 全部名单 → 循环）
    $('tickerTrack').addEventListener('animationend', (e) => {
      if (e.animationName !== 'marquee') return;
      if (tickerSegments.length < 2) { tickerPlay(); return; }
      tickerPhase = (tickerPhase + 1) % tickerSegments.length;
      tickerPlay();
    });
  }

  // ---------------- 启动 ----------------
  async function init() {
    bind();
    initConfetti();
    updateBatchLabel();
    try {
      await loadState();
      // 若存在未确认轮次（上次点了开始但未点停止就刷新/关闭），丢弃它：
      // 不再自动揭晓落库，避免刷新页面导致中奖数据变化。工号由后端释放回抽奖池。
      const pending = state.round && state.round.assigned &&
        (state.round.won || []).some((w) => !w);
      if (pending) {
        try { await api('/api/round/reset', { method: 'POST', body: {} }); await loadState(); } catch (_) {}
      }
      // 常态待机：3D 滚球慢速旋转展示名单
      showEmptyStage();
    } catch (e) {
      toast('连接后端失败：' + e.message, 5000);
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
