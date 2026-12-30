// 极简局域网看板前端：制作进度 + 封面与分享链接查收 + 粘贴飞书表格链接导入新视频制作。
// 零外部依赖，所有时间统一展示为北京时间（UTC+8）。

export function renderPage(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>V4 产线看板</title>
<style>
:root {
  --bg: #f6f6f3;
  --surface: #ffffff;
  --hover: #f8f8f5;
  --border: rgba(24, 24, 27, 0.085);
  --border-s: rgba(24, 24, 27, 0.16);
  --ink: #18181b;
  --ink-2: #52525b;
  --ink-3: #8c8c96;
  --live: #059669;
  --live-bg: #ecfdf5;
  --active: #2563eb;
  --active-bg: #eff6ff;
  --queued: #d97706;
  --queued-bg: #fffbeb;
  --issue: #e11d48;
  --issue-bg: #fff1f2;
  --other: #71717a;
  --other-bg: #f4f4f5;
  --sans: -apple-system, BlinkMacSystemFont, "PingFang SC", "SF Pro Text", "Helvetica Neue", sans-serif;
  --mono: "SF Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}

* { box-sizing: border-box; }
html, body {
  margin: 0;
  height: 100%;
  background: var(--bg);
  color: var(--ink);
  font: 13.5px/1.5 var(--sans);
  -webkit-font-smoothing: antialiased;
  overflow: hidden;
}
a { color: inherit; text-decoration: none; }
button, input, select { font: inherit; color: inherit; }
.num { font-variant-numeric: tabular-nums; }
.mono { font-family: var(--mono); font-variant-numeric: tabular-nums; }

.app { display: flex; flex-direction: column; height: 100vh; }

/* Topbar */
.topbar {
  flex: 0 0 54px;
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 0 20px;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
}
.brand { display: flex; align-items: center; gap: 9px; flex-shrink: 0; }
.mark {
  width: 26px; height: 26px; border-radius: 7px;
  background: #18181b; color: #fff;
  font: 700 11.5px/1 var(--mono);
  display: grid; place-items: center;
}
.brand-name { font-size: 14.5px; font-weight: 650; }

.pulse {
  display: inline-flex; align-items: center; gap: 8px;
  padding: 4px 10px; border-radius: 999px;
  background: #fafaf8; border: 1px solid var(--border);
  font-size: 12px; color: var(--ink-2); flex-shrink: 0;
}
.pulse b { color: var(--ink); font-weight: 600; }
.dot { width: 7px; height: 7px; border-radius: 999px; display: inline-block; flex-shrink: 0; }
.dot.live { background: var(--live); }
.dot.active { background: var(--active); animation: blink 1.8s infinite; }
.dot.queued { background: var(--queued); }
.dot.issue { background: var(--issue); }
.dot.other { background: #a1a1aa; }
@keyframes blink {
  0%, 100% { box-shadow: 0 0 0 0 rgba(37, 99, 235, 0.4); }
  50% { box-shadow: 0 0 0 5px rgba(37, 99, 235, 0); }
}

/* Feishu Video Input */
.feishu-form {
  margin-left: auto;
  flex: 0 1 460px;
  display: flex; align-items: center; gap: 6px;
  background: #fafaf8;
  border: 1px solid var(--border-s);
  border-radius: 8px;
  padding: 3px 4px 3px 10px;
}
.feishu-form:focus-within { background: #fff; border-color: #18181b; }
.feishu-form input {
  flex: 1; min-width: 0; border: 0; outline: none; background: transparent;
  font-size: 12.5px; padding: 3px 0;
}
.feishu-form input::placeholder { color: var(--ink-3); }

.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 5px;
  border-radius: 7px; border: 1px solid var(--border-s);
  background: var(--surface); color: var(--ink);
  font-size: 12.5px; font-weight: 500; padding: 5px 11px;
  cursor: pointer; white-space: nowrap;
}
.btn:hover { background: var(--hover); }
.btn.primary { background: #18181b; border-color: #18181b; color: #fff; }
.btn.primary:hover { background: #27272a; }
.btn.sm { padding: 4px 9px; font-size: 12px; border-radius: 6px; }
.btn.ghost { border-color: transparent; background: transparent; color: var(--ink-2); }
.btn.ghost:hover { background: var(--hover); color: var(--ink); }
.btn:disabled { opacity: 0.42; cursor: not-allowed; }

.sync-wrap { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--ink-3); flex-shrink: 0; }
.icon-btn {
  width: 28px; height: 28px; border-radius: 7px;
  border: 1px solid var(--border); background: var(--surface);
  display: grid; place-items: center; cursor: pointer; color: var(--ink-2);
}
.icon-btn:hover { background: var(--hover); color: var(--ink); }
.icon-btn.spin svg { animation: spin 0.7s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }

/* Alerts */
.alerts {
  display: none; flex-wrap: wrap; gap: 8px;
  padding: 7px 20px; background: #fffbeb; border-bottom: 1px solid #fde68a;
  font-size: 12px; color: #92400e;
}
.alerts.show { display: flex; }
.alerts.err { background: #fff1f2; border-bottom-color: #fecdd3; color: #9f1239; }
.alerts span { display: inline-flex; align-items: center; gap: 5px; }
.alerts b { font-weight: 600; }

/* Body */
.body { flex: 1; min-height: 0; display: flex; }

/* Left Batches */
.sidebar {
  width: 248px; flex: 0 0 248px;
  background: var(--surface); border-right: 1px solid var(--border);
  display: flex; flex-direction: column; min-height: 0;
}
.sidebar-head {
  padding: 12px 14px 8px;
  display: flex; align-items: center; justify-content: space-between;
  font-size: 12px; font-weight: 600; color: var(--ink-3);
}
.batch-list { flex: 1; overflow-y: auto; padding: 6px 8px 12px; display: flex; flex-direction: column; gap: 3px; }
.batch-btn {
  width: 100%; text-align: left; padding: 9px 10px;
  border-radius: 8px; border: 1px solid transparent; background: transparent;
  cursor: pointer;
}
.batch-btn:hover { background: var(--hover); }
.batch-btn.sel { background: #f3f3ef; border-color: var(--border-s); }
.batch-row1 { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.batch-name {
  font-size: 13px; font-weight: 600; color: var(--ink);
  display: inline-flex; align-items: center; gap: 6px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.batch-num { font-size: 12px; font-weight: 600; color: var(--ink-2); flex-shrink: 0; }
.batch-num.done { color: var(--live); }
.batch-sub {
  margin-top: 2px; font-size: 11.5px; color: var(--ink-3);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.bar { margin-top: 7px; height: 4px; border-radius: 999px; background: #ecece8; overflow: hidden; display: flex; }
.bar i { display: block; height: 100%; }
.bar .b-live { background: #10b981; }
.bar .b-active { background: #3b82f6; }
.bar .b-issue { background: #f43f5e; }
.more-btn {
  margin-top: 6px; padding: 7px; border-radius: 7px;
  border: 1px dashed var(--border-s); background: transparent;
  color: var(--ink-2); font-size: 12px; cursor: pointer;
}
.more-btn:hover { background: var(--hover); color: var(--ink); }

/* Right Main */
.main { flex: 1; min-width: 0; display: flex; flex-direction: column; overflow: hidden; }
.toolbar {
  padding: 14px 22px 12px;
  display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
}
.toolbar-left { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.title { margin: 0; font-size: 16.5px; font-weight: 650; }
.filters { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.pill {
  display: inline-flex; align-items: center; gap: 5px;
  padding: 4px 10px; border-radius: 7px;
  border: 1px solid var(--border); background: var(--surface);
  font-size: 12px; color: var(--ink-2); cursor: pointer;
}
.pill:hover { border-color: var(--border-s); color: var(--ink); }
.pill.on { background: #18181b; border-color: #18181b; color: #fff; }
.pill b { font-weight: 650; }

.toolbar-right { display: flex; align-items: center; gap: 8px; }
.search {
  width: 210px; padding: 5px 10px; border-radius: 7px;
  border: 1px solid var(--border-s); background: var(--surface);
  font-size: 12.5px; outline: none;
}
.search:focus { border-color: #18181b; }

/* Table */
.table-box {
  flex: 1; min-height: 0; margin: 0 22px 16px;
  background: var(--surface); border: 1px solid var(--border);
  border-radius: 10px; overflow: auto;
}
table { width: 100%; border-collapse: separate; border-spacing: 0; }
thead th {
  position: sticky; top: 0; z-index: 4;
  background: #fafaf8; border-bottom: 1px solid var(--border);
  padding: 9px 14px; text-align: left;
  font-size: 11.5px; font-weight: 600; color: var(--ink-3);
}
tbody tr:hover td { background: #fafaf7; }
tbody tr.dim td { opacity: 0.62; }
tbody td {
  padding: 9px 14px; border-bottom: 1px solid var(--border);
  vertical-align: middle;
}

.game-cell { display: flex; align-items: center; gap: 12px; min-width: 260px; }
.cover {
  width: 36px; height: 54px; flex: 0 0 36px; border-radius: 6px;
  overflow: hidden; background: #efefec; border: 1px solid var(--border);
  display: grid; place-items: center; color: #b4b4bc; font-size: 10px;
}
.cover.zoom { cursor: zoom-in; transition: transform 0.14s; }
.cover.zoom:hover { transform: scale(1.07); }
.cover img { width: 100%; height: 100%; object-fit: cover; display: block; }
.cover.making { background: #eff6ff; color: #60a5fa; }
.g-info { min-width: 0; }
.g-title {
  font-size: 13.5px; font-weight: 600; color: var(--ink);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 380px;
}
.g-sub {
  margin-top: 2px; font-size: 12px; color: var(--ink-3);
  display: flex; align-items: center; gap: 7px; flex-wrap: wrap;
}
.g-src-name { color: var(--ink-2); max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.src-a { border-bottom: 1px dashed #d4d4d8; }
.src-a:hover { color: #1d4ed8; border-bottom-color: #1d4ed8; }

.tag {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 3px 9px; border-radius: 999px;
  font-size: 12px; font-weight: 600; white-space: nowrap;
}
.tag.live { background: var(--live-bg); color: var(--live); }
.tag.active { background: var(--active-bg); color: var(--active); }
.tag.queued { background: var(--queued-bg); color: var(--queued); }
.tag.issue { background: var(--issue-bg); color: var(--issue); }
.tag.other { background: var(--other-bg); color: var(--other); }

.time-col { width: 130px; white-space: nowrap; font-size: 12.5px; color: var(--ink-2); }
.time-sub { font-size: 11.5px; color: var(--ink-3); }
.stale { margin-left: 4px; padding: 0 4px; border-radius: 4px; background: #fef3c7; color: #b45309; font-size: 10.5px; font-weight: 600; }

.link-col { min-width: 260px; }
.share-wrap { display: flex; align-items: center; gap: 6px; }
.share-a {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 4px 10px; border-radius: 7px;
  background: #eff6ff; border: 1px solid #bfdbfe; color: #1d4ed8;
  font-size: 12px; font-weight: 500; max-width: 280px;
}
.share-a:hover { background: #dbeafe; }
.share-a svg { flex-shrink: 0; }
.share-a span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.prob {
  font-size: 12px; color: var(--issue); max-width: 360px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: pointer;
}
.prob.open { white-space: pre-wrap; word-break: break-word; }
.muted { font-size: 12px; color: var(--ink-3); }

.empty { padding: 48px 20px; text-align: center; color: var(--ink-3); }

/* Modals (Cover Lightbox & Feishu Enqueue Preview) */
.modal {
  position: fixed; inset: 0; z-index: 100;
  background: rgba(15, 15, 18, 0.56); backdrop-filter: blur(3px);
  display: none; align-items: center; justify-content: center; padding: 24px;
}
.modal.open { display: flex; }

.lb-card {
  background: var(--surface); border-radius: 14px; overflow: hidden;
  display: flex; max-width: 640px; width: 100%;
  box-shadow: 0 14px 40px rgba(0, 0, 0, 0.22);
}
.lb-img { width: 260px; flex: 0 0 260px; aspect-ratio: 2/3; background: #18181b; }
.lb-img img { width: 100%; height: 100%; object-fit: cover; display: block; }
.lb-body { flex: 1; padding: 20px; display: flex; flex-direction: column; gap: 10px; }
.lb-body h3 { margin: 0; font-size: 17px; }
.lb-desc { font-size: 13px; color: var(--ink-2); line-height: 1.6; flex: 1; }
.lb-acts { display: flex; gap: 8px; }

.imp-card {
  background: var(--surface); border-radius: 12px; width: 100%; max-width: 700px;
  max-height: 82vh; display: flex; flex-direction: column; overflow: hidden;
  box-shadow: 0 14px 40px rgba(0, 0, 0, 0.22);
}
.imp-head {
  padding: 16px 20px; border-bottom: 1px solid var(--border);
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
}
.imp-head h3 { margin: 0; font-size: 15.5px; font-weight: 650; }
.imp-sub {
  padding: 10px 20px; background: #fafaf8; border-bottom: 1px solid var(--border);
  display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
  font-size: 12.5px; color: var(--ink-2);
}
.imp-selects { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.imp-selects select {
  padding: 3px 8px; border-radius: 6px; border: 1px solid var(--border-s);
  background: var(--surface); font-size: 12px; max-width: 200px;
}
.imp-list { flex: 1; overflow-y: auto; padding: 8px 12px; }
.imp-item {
  display: flex; align-items: center; gap: 10px; padding: 8px;
  border-radius: 7px; cursor: pointer;
}
.imp-item:hover { background: var(--hover); }
.imp-item.dup { opacity: 0.55; }
.imp-item-info { flex: 1; min-width: 0; }
.imp-item-title { font-size: 13px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.imp-item-val { font-size: 11.5px; color: var(--ink-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.kind-tag {
  font-size: 11px; padding: 1px 6px; border-radius: 4px;
  background: var(--other-bg); color: var(--ink-2); flex-shrink: 0;
}
.kind-tag.att { background: #eff6ff; color: #1d4ed8; }
.imp-foot {
  padding: 12px 20px; border-top: 1px solid var(--border);
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
}
.imp-err {
  margin: 12px 20px 0; padding: 9px 12px; border-radius: 7px;
  background: var(--issue-bg); color: #9f1239; font-size: 12.5px;
}

.toast {
  position: fixed; bottom: 20px; left: 50%; transform: translateX(-50%) translateY(14px);
  background: #18181b; color: #fff; padding: 8px 16px; border-radius: 999px;
  font-size: 12.5px; opacity: 0; pointer-events: none; transition: all 0.18s; z-index: 200;
}
.toast.show { opacity: 1; transform: translateX(-50%) translateY(0); }
</style>
</head>
<body>
<div class="app">
  <header class="topbar">
    <div class="brand">
      <div class="mark">V4</div>
      <div class="brand-name">产线看板</div>
    </div>
    <div class="pulse num" id="pulse">读取中…</div>
    <form class="feishu-form" id="feishuForm">
      <input id="feishuUrl" type="url" placeholder="粘贴飞书表格 / 多维表格 / 文档链接，导入新视频制作…" autocomplete="off">
      <button class="btn primary sm" id="feishuSubmit" type="submit">导入制作</button>
    </form>
    <div class="sync-wrap num">
      <span id="clock">--:--</span>
      <button class="icon-btn" id="refreshBtn" type="button" title="刷新进度">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1">
          <polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/>
          <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>
        </svg>
      </button>
    </div>
  </header>

  <div class="alerts" id="alerts"></div>

  <div class="body">
    <aside class="sidebar">
      <div class="sidebar-head">
        <span>生产批次</span>
        <button class="btn ghost sm" id="allBatchesBtn" type="button">全部</button>
      </div>
      <div class="batch-list" id="batchList"></div>
    </aside>

    <main class="main">
      <div class="toolbar">
        <div class="toolbar-left">
          <h1 class="title" id="batchTitle">制作进度</h1>
          <div class="filters" id="filters"></div>
        </div>
        <div class="toolbar-right">
          <input class="search" id="searchInput" type="search" placeholder="搜索作品名、编号、原作…">
          <button class="btn primary sm" id="copyAllBtn" type="button" disabled>复制已上线链接 (0)</button>
        </div>
      </div>
      <div class="table-box">
        <table>
          <thead>
            <tr>
              <th>作品</th>
              <th style="width:128px">进度</th>
              <th class="time-col">时间（北京）</th>
              <th class="link-col">查收链接 / 说明</th>
            </tr>
          </thead>
          <tbody id="tbody"></tbody>
        </table>
      </div>
    </main>
  </div>
</div>

<!-- 封面大图 -->
<div class="modal" id="lbModal">
  <div class="lb-card" onclick="event.stopPropagation()">
    <div class="lb-img"><img id="lbImg" alt="封面"></div>
    <div class="lb-body">
      <div>
        <h3 id="lbTitle"></h3>
        <div class="muted mono" id="lbMeta" style="margin-top:3px"></div>
      </div>
      <div class="lb-desc" id="lbDesc"></div>
      <div class="lb-acts" id="lbActs"></div>
    </div>
  </div>
</div>

<!-- 飞书视频导入确认弹窗 -->
<div class="modal" id="impModal">
  <div class="imp-card" onclick="event.stopPropagation()" id="impCard"></div>
</div>

<div class="toast" id="toast"></div>

<script>
const $ = (id) => document.getElementById(id);
const LABELS = { all: '全部', live: '已上线', active: '制作中', queued: '排队', issue: '异常', other: '其他' };

const S = {
  snap: null,
  batch: 'recent',
  showOld: false,
  filter: 'all',
  search: '',
  // Feishu import modal state
  imp: { open: false, loading: false, submitting: false, error: null, data: null, selected: new Set(), url: '' },
};

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const safeHref = (u) => /^https?:\\/\\//i.test(String(u ?? '')) ? esc(u) : '#';
const bjMD = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
const bjHMS = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const bjHM = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false });

const fmtBJ = (iso) => { if (!iso) return '—'; const d = new Date(iso); return Number.isNaN(d.getTime()) ? '—' : bjMD.format(d).replace(/\\//g, '-'); };
const fmtHM = (iso) => { if (!iso) return ''; const d = new Date(iso); return Number.isNaN(d.getTime()) ? '' : bjHM.format(d); };
const fmtMin = (m) => m < 60 ? m + ' 分钟' : Math.floor(m / 60) + 'h ' + String(m % 60).padStart(2, '0') + 'm';
const fmtSize = (b) => !b ? '' : b >= 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.round(b / 1024) + ' KB';

let toastT;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastT);
  toastT = setTimeout(() => el.classList.remove('show'), 2400);
}

async function copy(text, msg) {
  try {
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
    else {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.cssText = 'position:fixed;opacity:0';
      document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove();
    }
    toast(msg || '已复制');
  } catch { toast('复制失败'); }
}

function renderTop() {
  const s = S.snap;
  if (!s) return;
  const q = s.queue;
  const dot = !q.running ? 'issue' : q.paused ? 'queued' : 'active';
  const txt = !q.running ? '未运行' : q.paused ? '已暂停' : '运行中';
  $('pulse').innerHTML = '<span class="dot ' + dot + '"></span><b>' + txt + '</b>'
    + '<span>· 在制 <b>' + q.makingCount + '</b></span>'
    + '<span>· 排队 <b>' + q.waitingCount + '</b></span>'
    + '<span>· 今日上线 <b>' + q.submittedToday + '</b></span>';
  $('clock').textContent = bjHMS.format(new Date(s.at)) + ' 北京';

  const el = $('alerts');
  if (!q.alerts.length) { el.className = 'alerts'; el.innerHTML = ''; }
  else {
    el.className = 'alerts show' + (q.alerts.some(a => a.level === 'error') ? ' err' : '');
    el.innerHTML = q.alerts.map(a =>
      '<span><b>' + esc(a.lane) + '</b> ' + esc(a.text)
      + (a.nextAt ? '（最早 ' + esc(fmtBJ(a.nextAt)) + ' 试跑）' : '') + '</span>'
    ).join('<span style="opacity:.35">|</span>');
  }
}

function scopedRows() {
  const s = S.snap;
  if (!s) return [];
  if (S.batch === 'all') return s.rows;
  if (S.batch === 'recent') {
    const ids = new Set(s.batches.filter(b => b.recent).map(b => b.id));
    return ids.size ? s.rows.filter(r => ids.has(r.batchId)) : s.rows;
  }
  return s.rows.filter(r => r.batchId === S.batch);
}

function barHtml(c, total) {
  if (!total) return '<div class="bar"></div>';
  const w = (n) => (n / total * 100).toFixed(1) + '%';
  return '<div class="bar">'
    + (c.live ? '<i class="b-live" style="width:' + w(c.live) + '"></i>' : '')
    + (c.active ? '<i class="b-active" style="width:' + w(c.active) + '"></i>' : '')
    + (c.issue ? '<i class="b-issue" style="width:' + w(c.issue) + '"></i>' : '')
    + '</div>';
}

function renderBatches() {
  const s = S.snap;
  if (!s) return;
  const recent = s.batches.filter(b => b.recent);
  const old = s.batches.filter(b => !b.recent);
  const shown = S.showOld ? s.batches : (recent.length ? recent : s.batches.slice(0, 8));

  const rc = { live: 0, active: 0, queued: 0, issue: 0, other: 0 };
  let rTotal = 0;
  for (const b of recent) { rTotal += b.total; for (const k in rc) rc[k] += b.counts[k]; }

  $('allBatchesBtn').textContent = '全部 (' + s.totals.total + ')';
  const card = (id, name, sub, counts, total, activeDot) =>
    '<button class="batch-btn' + (S.batch === id ? ' sel' : '') + '" data-b="' + esc(id) + '" type="button">'
    + '<div class="batch-row1"><span class="batch-name">'
    + (activeDot ? '<span class="dot active"></span>' : '') + esc(name) + '</span>'
    + '<span class="batch-num num' + (total && counts.live === total ? ' done' : '') + '">' + counts.live + '/' + total + '</span></div>'
    + (sub ? '<div class="batch-sub">' + esc(sub) + '</div>' : '')
    + barHtml(counts, total)
    + '</button>';

  $('batchList').innerHTML =
    card('recent', '近 3 天与在途', recent.length + ' 个批次', rc, rTotal, rc.active > 0)
    + shown.map(b => card(b.id, b.name, b.subName, b.counts, b.total, b.counts.active > 0)).join('')
    + (old.length ? '<button class="more-btn" id="moreOldBtn" type="button">' + (S.showOld ? '收起历史批次' : '历史批次（+' + old.length + '）') + '</button>' : '');

  $('batchList').querySelectorAll('[data-b]').forEach(btn => {
    btn.addEventListener('click', () => { S.batch = btn.dataset.b; S.filter = 'all'; render(); });
  });
  $('moreOldBtn')?.addEventListener('click', () => { S.showOld = !S.showOld; renderBatches(); });
}

function renderTable() {
  const s = S.snap;
  if (!s) { $('tbody').innerHTML = '<tr><td colspan="4" class="empty">加载中…</td></tr>'; return; }
  const rows = scopedRows();
  const counts = { live: 0, active: 0, queued: 0, issue: 0, other: 0 };
  for (const r of rows) counts[r.bucket]++;

  const cur = s.batches.find(b => b.id === S.batch);
  $('batchTitle').textContent = S.batch === 'recent' ? '近 3 天与在途' : S.batch === 'all' ? '全部作品' : (cur?.name || S.batch);

  const fKeys = ['all', 'live', 'active', 'queued', 'issue', ...(counts.other ? ['other'] : [])];
  $('filters').innerHTML = fKeys.map(k =>
    '<button class="pill' + (S.filter === k ? ' on' : '') + '" data-f="' + k + '" type="button">'
    + (k !== 'all' ? '<span class="dot ' + k + '"></span>' : '')
    + LABELS[k] + ' <b class="num">' + (k === 'all' ? rows.length : counts[k]) + '</b></button>'
  ).join('');
  $('filters').querySelectorAll('[data-f]').forEach(b => {
    b.addEventListener('click', () => { S.filter = b.dataset.f; renderTable(); });
  });

  const q = S.search.trim().toLowerCase();
  const list = rows.filter(r => {
    if (S.filter !== 'all' && r.bucket !== S.filter) return false;
    if (!q) return true;
    return [r.itemId, r.gameId, r.title, r.sourceTitle, r.stage, r.shareUrl, r.problem].filter(Boolean).join(' ').toLowerCase().includes(q);
  });

  const liveRows = list.filter(r => r.bucket === 'live' && r.shareUrl);
  const copyBtn = $('copyAllBtn');
  copyBtn.textContent = '复制已上线链接 (' + liveRows.length + ')';
  copyBtn.disabled = !liveRows.length;
  copyBtn.onclick = () => copy(liveRows.map(r => (r.sourceTitle || r.title) + '\\t' + r.shareUrl).join('\\n'), '已复制 ' + liveRows.length + ' 条分享链接');

  if (!list.length) {
    $('tbody').innerHTML = '<tr><td colspan="4" class="empty">当前没有匹配的作品</td></tr>';
    return;
  }

  $('tbody').innerHTML = list.map(r => {
    const cover = r.coverUrl
      ? '<div class="cover zoom" data-zoom="' + esc(r.key) + '" title="放大封面"><img loading="lazy" src="' + esc(r.coverUrl) + '" alt=""></div>'
      : '<div class="cover' + (r.bucket === 'active' ? ' making' : '') + '">' + (r.bucket === 'active' ? '制作' : '待图') + '</div>';
    const subParts = [
      r.sourceTitle ? '<span class="g-src-name" title="' + esc(r.sourceTitle) + '">' + esc(r.sourceTitle) + '</span>' : '',
      r.itemId ? '<span class="mono">#' + esc(r.itemId) + '</span>' : '',
      r.gameId ? '<span class="mono">' + esc(r.gameId) + '</span>' : '',
      r.sourceUrl ? '<a class="src-a" href="' + safeHref(r.sourceUrl) + '" target="_blank" rel="noopener">原视频↗</a>' : '',
    ].filter(Boolean).join('<span>·</span>');

    const timeHtml = r.minutes !== undefined
      ? '<div>' + esc(fmtMin(r.minutes)) + (r.stale ? '<span class="stale">>3h</span>' : '') + '</div><div class="time-sub">' + esc(fmtBJ(r.updatedAt)) + '</div>'
      : r.nextAt
        ? '<div style="color:var(--queued)">' + esc(fmtHM(r.nextAt)) + ' 续办</div><div class="time-sub">' + esc(fmtBJ(r.updatedAt)) + '</div>'
        : '<div>' + esc(fmtBJ(r.updatedAt)) + '</div>';

    let actionHtml = '<span class="muted">—</span>';
    if (r.shareUrl) {
      actionHtml = '<div class="share-wrap">'
        + '<a class="share-a mono" href="' + safeHref(r.shareUrl) + '" target="_blank" rel="noopener">'
        + '<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"/></svg>'
        + '<span>' + esc(r.shareUrl.replace(/^https?:\\/\\//, '')) + '</span></a>'
        + '<button class="btn sm" type="button" data-copy="' + esc(r.shareUrl) + '">复制</button>'
        + '</div>';
    } else if (r.problem) {
      actionHtml = '<div class="prob" title="点击展开完整原因">' + esc(r.problem) + '</div>';
    } else if (r.bucket === 'active') {
      actionHtml = '<span class="muted">自动推进中</span>';
    } else if (r.bucket === 'queued') {
      actionHtml = '<span class="muted">等待派发</span>';
    }

    return '<tr class="' + (r.bucket === 'other' ? 'dim' : '') + '">'
      + '<td><div class="game-cell">' + cover + '<div class="g-info"><div class="g-title" title="' + esc(r.title) + '">' + esc(r.title) + '</div><div class="g-sub">' + subParts + '</div></div></div></td>'
      + '<td><span class="tag ' + r.bucket + '"><span class="dot ' + r.bucket + '"></span>' + esc(r.stage) + '</span></td>'
      + '<td class="time-col num">' + timeHtml + '</td>'
      + '<td class="link-col">' + actionHtml + '</td>'
      + '</tr>';
  }).join('');

  $('tbody').querySelectorAll('[data-copy]').forEach(b => b.addEventListener('click', () => copy(b.dataset.copy, '已复制分享链接')));
  $('tbody').querySelectorAll('.prob').forEach(el => el.addEventListener('click', () => el.classList.toggle('open')));
  $('tbody').querySelectorAll('[data-zoom]').forEach(el => el.addEventListener('click', () => {
    const row = S.snap.rows.find(x => x.key === el.dataset.zoom);
    if (row?.coverUrl) openLightbox(row);
  }));
}

function openLightbox(r) {
  $('lbImg').src = r.coverUrl;
  $('lbTitle').textContent = r.title;
  $('lbMeta').textContent = [r.itemId ? '#' + r.itemId : '', r.gameId || '', r.stage].filter(Boolean).join(' · ');
  $('lbDesc').textContent = r.description || (r.sourceTitle ? '原作：' + r.sourceTitle : '');
  $('lbActs').innerHTML = (r.shareUrl
    ? '<a class="btn primary" href="' + safeHref(r.shareUrl) + '" target="_blank" rel="noopener">打开试玩 ↗</a>'
      + '<button class="btn" type="button" id="lbCopy">复制链接</button>'
    : '')
    + '<button class="btn ghost" type="button" id="lbClose">关闭</button>';
  $('lbCopy')?.addEventListener('click', () => copy(r.shareUrl, '已复制分享链接'));
  $('lbClose')?.addEventListener('click', () => $('lbModal').classList.remove('open'));
  $('lbModal').classList.add('open');
}

/* Feishu Import Modal */
function renderImportModal() {
  const m = S.imp;
  $('impModal').classList.toggle('open', m.open);
  if (!m.open) return;

  if (m.loading) {
    $('impCard').innerHTML = '<div class="imp-head"><h3>正在读取飞书表格…</h3><button class="btn ghost sm" id="impClose" type="button">关闭</button></div>'
      + '<div class="empty">正在通过本机 lark-cli 解析视频链接与附件…</div>';
    $('impClose').onclick = closeImport;
    return;
  }

  if (m.error && !m.data) {
    $('impCard').innerHTML = '<div class="imp-head"><h3>导入失败</h3><button class="btn ghost sm" id="impClose" type="button">关闭</button></div>'
      + '<div class="imp-err">' + esc(m.error) + '</div>'
      + '<div class="imp-foot"><span></span><button class="btn" id="impOk" type="button">知道了</button></div>';
    $('impClose').onclick = $('impOk').onclick = closeImport;
    return;
  }

  const d = m.data;
  const selCount = d.items.filter(i => m.selected.has(i.id)).length;
  const attCount = d.items.filter(i => m.selected.has(i.id) && i.kind === 'attachment').length;

  const sels = [];
  if (d.tables?.length > 1) sels.push('<select id="impTable">' + d.tables.map(t => '<option value="' + esc(t.id) + '"' + (t.id === d.selectedTable ? ' selected' : '') + '>表：' + esc(t.name) + '</option>').join('') + '</select>');
  if (d.views?.length) sels.push('<select id="impView"><option value="">全部视图</option>' + d.views.map(v => '<option value="' + esc(v.id) + '"' + (v.id === d.selectedView ? ' selected' : '') + '>视图：' + esc(v.name) + '</option>').join('') + '</select>');
  if (d.sheets?.length > 1) sels.push('<select id="impSheet">' + d.sheets.map(sh => '<option value="' + esc(sh.id) + '"' + (sh.id === d.selectedSheet ? ' selected' : '') + '>Sheet：' + esc(sh.name) + '</option>').join('') + '</select>');

  const rowsHtml = d.items.length ? d.items.map(it => {
    const checked = m.selected.has(it.id);
    return '<label class="imp-item' + (it.duplicate ? ' dup' : '') + '">'
      + '<input type="checkbox" data-cid="' + esc(it.id) + '"' + (checked ? ' checked' : '') + (m.submitting ? ' disabled' : '') + '>'
      + '<div class="imp-item-info">'
      + '<div class="imp-item-title"><span class="mono" style="color:var(--ink-3);margin-right:6px">#' + esc(it.rowNo) + '</span>' + esc(it.title) + '</div>'
      + '<div class="imp-item-val mono">' + esc(it.value) + (it.dupReason ? ' · ' + esc(it.dupReason) : '') + '</div>'
      + '</div>'
      + '<span class="kind-tag' + (it.kind === 'attachment' ? ' att' : '') + '">' + (it.kind === 'attachment' ? ('附件' + (it.size ? ' ' + fmtSize(it.size) : '')) : '链接') + '</span>'
      + '</label>';
  }).join('') : '<div class="empty">这张表里没有识别到视频链接或视频附件</div>';

  $('impCard').innerHTML =
    '<div class="imp-head"><h3>导入制作：' + esc(d.title) + '</h3><button class="btn ghost sm" id="impClose" type="button"' + (m.submitting ? ' disabled' : '') + '>关闭</button></div>'
    + (m.error ? '<div class="imp-err">' + esc(m.error) + '</div>' : '')
    + '<div class="imp-sub">'
    + '<span>识别 <b>' + d.items.length + '</b> 条视频（可新增 <b>' + d.readyCount + '</b>，已重复 <b>' + d.duplicateCount + '</b>）</span>'
    + '<div class="imp-selects">' + sels.join('')
    + '<button class="btn ghost sm" id="selNewBtn" type="button">全选新增</button>'
    + '<button class="btn ghost sm" id="selNoneBtn" type="button">全不选</button></div>'
    + '</div>'
    + '<div class="imp-list">' + rowsHtml + '</div>'
    + '<div class="imp-foot">'
    + '<span class="muted">' + (attCount ? '将下载 ' + attCount + ' 个视频附件后入队；' : '') + '队列未运行时会自动启动</span>'
    + '<div style="display:flex;gap:8px">'
    + '<button class="btn" id="impCancel" type="button"' + (m.submitting ? ' disabled' : '') + '>取消</button>'
    + '<button class="btn primary" id="impConfirm" type="button"' + (!selCount || m.submitting ? ' disabled' : '') + '>'
    + (m.submitting ? '正在下载并加入队列…' : '确认加入队列 (' + selCount + ')') + '</button>'
    + '</div></div>';

  $('impClose').onclick = $('impCancel').onclick = closeImport;
  $('selNewBtn').onclick = () => { m.selected = new Set(d.items.filter(i => !i.duplicate).map(i => i.id)); renderImportModal(); };
  $('selNoneBtn').onclick = () => { m.selected = new Set(); renderImportModal(); };
  $('impCard').querySelectorAll('[data-cid]').forEach(cb => {
    cb.addEventListener('change', () => {
      if (cb.checked) m.selected.add(cb.dataset.cid);
      else m.selected.delete(cb.dataset.cid);
      renderImportModal();
    });
  });
  $('impTable')?.addEventListener('change', (e) => previewFeishu(m.url, { table: e.target.value }));
  $('impView')?.addEventListener('change', (e) => previewFeishu(m.url, { table: d.selectedTable, view: e.target.value }));
  $('impSheet')?.addEventListener('change', (e) => previewFeishu(m.url, { sheet: e.target.value }));
  $('impConfirm').onclick = confirmEnqueue;
}

function closeImport() {
  if (S.imp.submitting) return;
  S.imp.open = false;
  renderImportModal();
}

async function previewFeishu(url, opts = {}) {
  S.imp = { open: true, loading: true, submitting: false, error: null, data: null, selected: new Set(), url };
  renderImportModal();
  try {
    const p = new URLSearchParams({ url });
    if (opts.table) p.set('table', opts.table);
    if (opts.view) p.set('view', opts.view);
    if (opts.sheet) p.set('sheet', opts.sheet);
    const res = await fetch('/api/feishu/preview?' + p.toString());
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
    S.imp.data = data;
    S.imp.selected = new Set(data.items.filter(i => !i.duplicate).map(i => i.id));
  } catch (e) {
    S.imp.error = e.message;
  } finally {
    S.imp.loading = false;
    renderImportModal();
  }
}

async function confirmEnqueue() {
  const m = S.imp;
  if (!m.data || m.submitting) return;
  m.submitting = true;
  m.error = null;
  renderImportModal();
  try {
    const res = await fetch('/api/feishu/enqueue', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ previewId: m.data.previewId, selectedIds: [...m.selected] }),
    });
    const out = await res.json();
    if (!res.ok) throw new Error(out.error || ('HTTP ' + res.status));
    m.open = false;
    m.submitting = false;
    $('feishuUrl').value = '';
    renderImportModal();
    await refresh(true);
    if (out.items?.length && S.snap?.batches?.length) {
      const firstId = out.items[0];
      const hit = S.snap.batches.find(b => b.id.includes(firstId));
      if (hit) { S.batch = hit.id; S.filter = 'all'; render(); }
    }
    toast('已加入 ' + out.added + ' 款制作队列' + (out.startedQueue ? '，队列已自动启动' : ''));
  } catch (e) {
    m.submitting = false;
    m.error = e.message;
    renderImportModal();
  }
}

function render() {
  renderTop();
  renderBatches();
  renderTable();
}

async function refresh(force = false) {
  const btn = $('refreshBtn');
  btn.classList.add('spin');
  try {
    const res = await fetch('/api/snapshot' + (force ? '?refresh=1' : ''));
    if (!res.ok) throw new Error('HTTP ' + res.status);
    S.snap = await res.json();
    render();
  } catch (e) {
    toast('刷新失败：' + e.message);
  } finally {
    btn.classList.remove('spin');
  }
}

$('allBatchesBtn').onclick = () => { S.batch = 'all'; S.filter = 'all'; render(); };
$('searchInput').oninput = (e) => { S.search = e.target.value; renderTable(); };
$('refreshBtn').onclick = () => refresh(true);
$('lbModal').onclick = () => $('lbModal').classList.remove('open');
$('impModal').onclick = closeImport;
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { $('lbModal').classList.remove('open'); closeImport(); }
});
$('feishuForm').onsubmit = (e) => {
  e.preventDefault();
  const url = $('feishuUrl').value.trim();
  if (url) previewFeishu(url);
};

refresh(true);
setInterval(() => { if (!document.hidden) refresh(false); }, 15000);
</script>
</body>
</html>
`
}
