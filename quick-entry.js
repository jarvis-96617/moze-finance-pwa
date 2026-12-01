import { getApps } from "https://www.gstatic.com/firebasejs/10.9.0/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/10.9.0/firebase-auth.js";
import {
  getFirestore, doc, collection, addDoc, updateDoc, deleteDoc
} from "https://www.gstatic.com/firebasejs/10.9.0/firebase-firestore.js";

const app = getApps()[0];
const auth = getAuth(app);
const db = getFirestore(app);

// ===== 照片：只存在這台裝置的 IndexedDB，不進 Firestore、不進 CSV =====
const PhotoDB = (() => {
  let dbp = null;
  const open = () => dbp || (dbp = new Promise((res, rej) => {
    if (!window.indexedDB) return rej(new Error("IndexedDB unavailable"));
    const r = indexedDB.open("financePhotosV1", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("photos");
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
  const run = async (mode, fn) => {
    const db = await open();
    return new Promise((res, rej) => {
      const t = db.transaction("photos", mode);
      const req = fn(t.objectStore("photos"));
      t.oncomplete = () => res(req ? req.result : undefined);
      t.onerror = t.onabort = () => rej(t.error);
    });
  };
  return {
    put: (k, blob) => run("readwrite", st => st.put(blob, k)),
    get: (k) => run("readonly", st => st.get(k)),
    del: (k) => run("readwrite", st => st.delete(k)),
    all: async () => {
      const db = await open();
      return new Promise((res, rej) => {
        const t = db.transaction("photos", "readonly");
        const st = t.objectStore("photos");
        const kr = st.getAllKeys(), vr = st.getAll();
        t.oncomplete = () => res(kr.result.map((k, i) => [k, vr.result[i]]));
        t.onerror = t.onabort = () => rej(t.error);
      });
    }
  };
})();
window.__PhotoDB = PhotoDB;

async function compressImage(file, maxDim = 1280, quality = 0.72) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const ratio = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.max(1, Math.round(img.naturalWidth * ratio)), h = Math.max(1, Math.round(img.naturalHeight * ratio));
    const canvas = document.createElement("canvas");
    canvas.width = w; canvas.height = h;
    canvas.getContext("2d").drawImage(img, 0, 0, w, h);
    return await new Promise((res, rej) => canvas.toBlob(b => b ? res(b) : rej(new Error("toBlob failed")), "image/jpeg", quality));
  } finally { URL.revokeObjectURL(url); }
}

let pendingInvoiceNo = "";
let pendingPhotoBlob = null;
let pendingPhotoRemoved = false;
let pendingPhotoUrl = "";
const photoUrlCache = new Map();

function resetPhotoUI() {
  pendingPhotoBlob = null; pendingPhotoRemoved = false;
  if (pendingPhotoUrl) { URL.revokeObjectURL(pendingPhotoUrl); pendingPhotoUrl = ""; }
  const prev = document.getElementById("qe-photo-preview");
  if (prev) prev.classList.add("hidden");
  const inp = document.getElementById("qe-photo-inp");
  if (inp) inp.value = "";
}
function showPhotoPreview(blob) {
  if (pendingPhotoUrl) URL.revokeObjectURL(pendingPhotoUrl);
  pendingPhotoUrl = URL.createObjectURL(blob);
  document.getElementById("qe-photo-thumb").src = pendingPhotoUrl;
  document.getElementById("qe-photo-preview").classList.remove("hidden");
}
function openPhotoLightbox(url) {
  document.getElementById("qe-lightbox")?.remove();
  const box = document.createElement("div");
  box.id = "qe-lightbox";
  box.style.cssText = "position:fixed;inset:0;z-index:90;background:rgba(0,0,0,.88);display:flex;align-items:center;justify-content:center;padding:16px";
  box.innerHTML = `<img src="${url}" style="max-width:100%;max-height:100%;border-radius:12px" alt="照片">`;
  box.addEventListener("click", () => box.remove());
  document.body.appendChild(box);
}
async function hydratePhotoBadge(wrap, tx) {
  const badge = wrap.querySelector(".qe-photo-badge");
  if (!badge) return;
  let url = photoUrlCache.get(tx.id);
  if (!url) {
    try {
      const blob = await PhotoDB.get(tx.id);
      if (blob) { url = URL.createObjectURL(blob); photoUrlCache.set(tx.id, url); }
    } catch (e) {}
  }
  if (url) {
    badge.innerHTML = `<img src="${url}" alt="" style="width:20px;height:20px;border-radius:5px;object-fit:cover;display:inline-block;vertical-align:middle">`;
    badge.addEventListener("click", (e) => { e.stopPropagation(); openPhotoLightbox(url); });
  } else {
    badge.style.opacity = ".45";
    badge.addEventListener("click", (e) => { e.stopPropagation(); window.showToast("這張照片存放在其他裝置，本機沒有"); });
  }
}

const LAST_CAT_ACC_KEY = "mozeLastCatAccV1";
const RECENT_CATS_KEY = "mozeRecentCatsV1";

let calcExpr = "";
let currentType = "支出";
let selectedMainCat = "";
let selectedSubCat = "";
let editingTxSnapshot = null;
let fanOpen = false;
let qeBooted = false;
let activeTypeFilter = "ALL";
let searchQuery = "";
let recentCats = [];
let lastCatAccMap = {};

// MOZE 風格日期檢視狀態
let ledgerViewMode = "day"; // "day" | "month"
let calendarExpanded = false; // false = 顯示所選日期所屬週列, true = 展開整月曆
let selectedIsoDay = formatIsoDate(new Date());

const DEFAULT_PRESETS = [
  { label: "早餐 55", type: "支出", amount: 55, mainCat: "飲食", subCat: "早餐", account: "現金", name: "早餐" },
  { label: "午餐 120", type: "支出", amount: 120, mainCat: "飲食", subCat: "午餐", account: "現金", name: "午餐" },
  { label: "微糖純茶 45", type: "支出", amount: 45, mainCat: "飲食", subCat: "飲料/點心", account: "現金", name: "微糖純茶" }
];

const CAT_COLORS = {
  "飲食": "#f97316", "交通": "#0ea5e9", "購物": "#ec4899", "娛樂": "#8b5cf6",
  "個人": "#14b8a6", "醫療": "#ef4444", "家居": "#6366f1", "家庭": "#f59e0b",
  "生活": "#10b981", "學習": "#3b82f6", "貓咪": "#f43f5e", "其他": "#64748b"
};

const AUTO_CAT_PALETTE = ["#f97316","#0ea5e9","#ec4899","#8b5cf6","#14b8a6","#ef4444","#6366f1","#eab308","#10b981","#3b82f6","#f43f5e","#a855f7","#06b6d4","#84cc16","#d946ef","#fb923c"];
// 自訂主類別（不在預設色票內）依名稱穩定配色，避免全部變同一個灰色
function catColor(name) {
  if (name && CAT_COLORS[name]) return CAT_COLORS[name];
  if (!name) return "#64748b";
  let h = 0;
  for (const ch of String(name)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return AUTO_CAT_PALETTE[h % AUTO_CAT_PALETTE.length];
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));
}

function formatIsoDate(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function normalizeIsoDate(dateStr) {
  if (!dateStr) return "";
  const parts = String(dateStr).replace(/\//g, "-").split("-");
  if (parts.length !== 3) return String(dateStr);
  return `${parts[0]}-${parts[1].padStart(2, "0")}-${parts[2].padStart(2, "0")}`;
}

function detectCurrencyByAccount(accName = "") {
  if (accName.includes("日幣") || accName.includes("JPY")) return "JPY";
  if (accName.includes("韓幣") || accName.includes("韓元") || accName.includes("KRW")) return "KRW";
  if (accName.includes("美金") || accName.includes("美元") || accName.includes("USD")) return "USD";
  return "TWD";
}

function evaluateSafeMath(expr) {
  const cleaned = String(expr || "").replace(/×/g, "*").replace(/÷/g, "/").replace(/\s+/g, "");
  if (!cleaned || !/^[0-9+\-*/.]+$/.test(cleaned)) return NaN;
  const tokens = cleaned.match(/(\d+(?:\.\d+)?|[+\-*/])/g);
  if (!tokens) return NaN;

  const stack = [];
  let op = "+";
  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i];
    if (/^[+\-*/]$/.test(tk)) {
      op = tk;
    } else {
      const num = parseFloat(tk);
      if (isNaN(num)) return NaN;
      if (op === "+") stack.push(num);
      else if (op === "-") stack.push(-num);
      else if (op === "*") stack.push((stack.pop() ?? 0) * num);
      else if (op === "/") stack.push(num === 0 ? 0 : (stack.pop() ?? 0) / num);
    }
  }
  return stack.reduce((a, b) => a + b, 0);
}

function getSmartMealSeed() {
  const h = new Date().getHours();
  if (h >= 5 && h < 10) return { mainCat: "飲食", subCat: "早餐", name: "早餐", amount: 55 };
  if (h >= 11 && h < 14) return { mainCat: "飲食", subCat: "午餐", name: "午餐", amount: 120 };
  if (h >= 17 && h < 21) return { mainCat: "飲食", subCat: "晚餐", name: "晚餐", amount: 150 };
  return null;
}

function loadLocalMeta() {
  try {
    const m = JSON.parse(localStorage.getItem(LAST_CAT_ACC_KEY) || "{}");
    if (m && typeof m === "object") lastCatAccMap = m;
  } catch (e) {}
  try {
    const r = JSON.parse(localStorage.getItem(RECENT_CATS_KEY) || "[]");
    if (Array.isArray(r)) recentCats = r;
  } catch (e) {}
}

function saveLocalMeta() {
  try { localStorage.setItem(LAST_CAT_ACC_KEY, JSON.stringify(lastCatAccMap)); } catch (e) {}
  try { localStorage.setItem(RECENT_CATS_KEY, JSON.stringify(recentCats)); } catch (e) {}
}

function getPresetsList() {
  const st = window.__FINANCE_APP__?.getState?.();
  return (st?.presetCombos && st.presetCombos.length) ? st.presetCombos : DEFAULT_PRESETS;
}

function injectEnhancedStyles() {
  if (document.getElementById("qe-enhanced-style")) return;
  const style = document.createElement("style");
  style.id = "qe-enhanced-style";
  style.textContent = `
    #qe-center-fan-btn {
      width: 48px; height: 42px; border-radius: 16px;
      display: inline-flex; align-items: center; justify-content: center;
      background: var(--soft-dark-accent); color: #f8fafc;
      border: 1px solid rgba(125, 211, 252, 0.35);
      box-shadow: 0 6px 16px rgba(15, 23, 42, 0.24);
      transition: transform .18s ease;
      flex-shrink: 0;
    }
    #qe-center-fan-btn.active { transform: rotate(45deg); }

    #qe-fan-backdrop {
      position: fixed; inset: 0; z-index: 38;
      background: rgba(15, 23, 42, 0.24);
      opacity: 0; pointer-events: none; transition: opacity .18s ease;
    }
    #qe-fan-backdrop.open { opacity: 1; pointer-events: auto; }

    #qe-fan-layer {
      position: fixed; left: 50%; bottom: calc(env(safe-area-inset-bottom, 0px) + 42px);
      width: 0; height: 0; z-index: 42; pointer-events: none;
    }
    .qe-fan-node {
      position: absolute; left: 0; top: 0; padding: 8px 13px; border-radius: 999px;
      display: inline-flex; align-items: center; justify-content: center;
      font-size: 13px; font-weight: 800; line-height: 1.1; color: #f8fafc;
      background: linear-gradient(135deg, #2b384e, #3b4d6b);
      border: 1px solid rgba(148, 163, 184, 0.45);
      box-shadow: 0 8px 20px rgba(15, 23, 42, 0.30);
      opacity: 0; pointer-events: none; white-space: nowrap;
      transform: translate(-50%, -50%) scale(0.5);
      transition: transform .22s cubic-bezier(.18, .9, .28, 1.12), opacity .15s ease;
    }
    #qe-fan-layer.open .qe-fan-node {
      opacity: 1; pointer-events: auto;
      transform: translate(calc(-50% + var(--fx)), calc(-50% + var(--fy))) scale(1);
    }
    .qe-fan-node.is-more { background: var(--soft-dark-accent); }

    #qe-center-fan-btn { touch-action: none; -webkit-user-select: none; user-select: none; }
    #qe-fan-layer.open .qe-fan-node.qe-sub {
      opacity: 0; pointer-events: none;
      transform: translate(calc(-50% + var(--fx) * .55), calc(-50% + var(--fy) * .55)) scale(.6);
    }
    #qe-fan-layer.open .qe-fan-node.qe-sub.in {
      opacity: 1; pointer-events: auto;
      transform: translate(calc(-50% + var(--fx)), calc(-50% + var(--fy))) scale(1);
    }
    #qe-fan-layer.open .qe-fan-node.is-hot,
    #qe-fan-layer.open .qe-fan-node.qe-sub.in.is-hot {
      transform: translate(calc(-50% + var(--fx)), calc(-50% + var(--fy))) scale(1.16);
      z-index: 2;
    }
    .qe-fan-node.is-hot {
      background: var(--cc, #0d8a80); color: #fff; border-color: transparent;
      box-shadow: 0 12px 26px -6px var(--cc, rgba(14, 116, 144, .6));
    }
    .qe-fan-node.is-parent { box-shadow: 0 0 0 2px var(--cc, #0d8a80), 0 10px 24px -8px rgba(15, 23, 42, .35); }
    #qe-fan-svg { position: absolute; left: 0; top: 0; width: 1px; height: 1px; overflow: visible; pointer-events: none; }
    #qe-fan-svg path {
      fill: none; stroke: var(--cc, #0d8a80); stroke-width: 3.5; stroke-linecap: round;
      stroke-dasharray: 1; stroke-dashoffset: 1; opacity: 0;
      filter: drop-shadow(0 0 5px var(--cc, #0d8a80));
      transition: stroke-dashoffset .22s ease, opacity .12s ease;
    }
    #qe-fan-svg path.on { stroke-dashoffset: 0; opacity: .95; }
    #qe-fan-hint {
      position: fixed; left: 50%; bottom: calc(env(safe-area-inset-bottom, 0px) + 410px);
      transform: translateX(-50%); z-index: 43; pointer-events: none;
      padding: 7px 14px; border-radius: 999px; font-size: 13px; font-weight: 800; white-space: nowrap;
      color: var(--ink); background: var(--glass-strong); border: 1px solid var(--card-border);
      box-shadow: 0 8px 22px -8px rgba(15, 23, 42, .35);
      opacity: 0; transition: opacity .15s ease;
    }
    #qe-fan-hint.show { opacity: 1; }

    .cal-day-btn {
      position: relative;
      display: flex; flex-direction: column; align-items: center; justify-content: center;
      height: 34px; border-radius: 10px; font-weight: 700; color: var(--ink);
    }
    .cal-day-btn.other-month { color: var(--ink-4); opacity: 0.55; }
    .cal-day-btn.selected {
      background: var(--btn-pri-bg); color: #ffffff !important; opacity: 1;
      box-shadow: 0 2px 8px rgba(37,99,94,.25);
    }
    .cal-day-dot {
      width: 4px; height: 4px; border-radius: 999px;
      background: var(--accent); margin-top: 1px;
    }
    .cal-day-btn.selected .cal-day-dot { background: #ffffff; }

    .qe-sheet {
      background-color: var(--glass-strong);
      -webkit-backdrop-filter: blur(36px) saturate(180%); backdrop-filter: blur(36px) saturate(180%);
      border: 1px solid var(--card-border);
      border-radius: 1.85rem 1.85rem 0 0;
      animation: qeUp .24s cubic-bezier(.2,.9,.25,1);
      padding-bottom: calc(env(safe-area-inset-bottom, 0px) + 1rem);
      overflow-x: hidden;
      max-width: 100%;
    }
    @media (min-width: 640px) { .qe-sheet { border-radius: 1.85rem; } }
    @keyframes qeUp { from { transform: translateY(32px); opacity: 0; } to { transform: none; opacity: 1; } }

    .qe-date-input {
      min-width: 0 !important;
      max-width: 100% !important;
      flex: 1 1 0;
      font-size: 14px !important;
      padding: 6px 8px !important;
    }

    .qe-key-btn {
      background-color: var(--btn-sec-bg); color: var(--ink);
      border: 1px solid var(--btn-sec-border);
      font-weight: 800; font-size: 17px; min-height: 46px;
    }

    .swipe-row-wrap { position: relative; overflow: hidden; border-radius: 14px; }
    .swipe-action-bg {
      position: absolute; inset: 0; z-index: 1;
      display: flex; align-items: center; justify-content: space-between;
      padding: 0 14px; font-size: 13px; font-weight: 800;
      opacity: 0; transition: opacity .15s ease;
      background: linear-gradient(90deg, rgba(56,189,248,.18), rgba(251,113,133,.20));
    }
    .swipe-row-wrap.swiping .swipe-action-bg { opacity: 1; }
    .swipe-row-content {
      position: relative; z-index: 2;
      background-color: var(--glass-flat); border: 1px solid var(--line);
      border-radius: 14px; transition: transform .18s ease; touch-action: pan-y;
    }
  `;
  document.head.appendChild(style);
}

function parseYmKeyFromLabel(monthStr) {
  const parts = String(monthStr || "").split("/");
  if (parts.length < 2) return "";
  let y = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  if (isNaN(y) || isNaN(m)) return "";
  if (y < 1911) y += 1911;
  return `${y}/${String(m).padStart(2, "0")}`;
}

function parseYmKeyFromDateStr(dateStr) {
  const parts = String(dateStr || "").replace(/-/g, "/").split("/");
  if (parts.length < 2) return "";
  const y = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  if (isNaN(y) || isNaN(m)) return "";
  return `${y}/${String(m).padStart(2, "0")}`;
}

function txToTimestamp(tx) {
  if (typeof tx.ts === "number" && !isNaN(tx.ts)) return tx.ts;
  const dStr = `${String(tx.date || "").replace(/-/g, "/")} ${tx.time || "00:00"}`;
  const parsed = Date.parse(dStr);
  return isNaN(parsed) ? 0 : parsed;
}

// ===== 淨資產：資產頁與統計頁共用的計算 =====
function getFxInfo(name = "", fxRates) {
  const r = fxRates || { JPY: 0.21, KRW: 0.024, USD: 32.2 };
  if (name.includes("日幣") || name.includes("JPY")) return { cur: "JPY", sym: "¥", rate: r.JPY };
  if (name.includes("韓幣") || name.includes("韓元") || name.includes("KRW")) return { cur: "KRW", sym: "₩", rate: r.KRW };
  if (name.includes("美金") || name.includes("美元") || name.includes("USD")) return { cur: "USD", sym: "US$", rate: r.USD };
  return { cur: "TWD", sym: "NT$", rate: 1 };
}
function isSkippedAccount(state, acc) {
  return (state.hiddenAccounts || []).includes(acc.name) || ["股票代號", "股票名", "現值"].includes(acc.name) || acc.name.includes(".TW");
}
function accountKind(acc) {
  return {
    isSec: (acc.category === "證券" || acc.name.includes("證券") || acc.name.includes("借券")),
    isSpecial: (acc.name === "國泰嚕哪基金" || acc.name === "彰化銀行(房貸)")
  };
}
// 單一月份的淨資產（現值計）= 非證券帳戶 + 證券現值；含當月記帳流水與外幣匯率。
function computeNetWorthForMonth(state, mIdx, monthStr) {
  const liveMap = computeLiveAccountBalances(state, mIdx, monthStr);
  const fxRates = state.forexRates;
  let nonSec = 0, secMkt = 0;
  (state.globalData?.assets?.accounts || []).forEach(acc => {
    if (isSkippedAccount(state, acc)) return;
    const val = liveMap[acc.name] !== undefined ? liveMap[acc.name] : Number(acc.values?.[mIdx] || 0);
    const twd = val * getFxInfo(acc.name, fxRates).rate;
    const { isSec, isSpecial } = accountKind(acc);
    if (isSec) secMkt += twd;
    else if (!isSpecial) nonSec += twd;
  });
  return { nonSec, secMkt, total: nonSec + secMkt };
}

function computeLiveAccountBalances(state, mIdx, monthStr) {
  const targetYm = parseYmKeyFromLabel(monthStr);
  const accounts = state.globalData?.assets?.accounts || [];
  const baseMap = {};
  accounts.forEach(a => { baseMap[a.name] = Number(a.values?.[mIdx] || 0); });

  const myEmail = (state.currentUser?.email || "").toLowerCase();
  const monthPersonal = (state.personalTx || []).filter(t => parseYmKeyFromDateStr(t.date) === targetYm);
  const monthSharedMyPaid = (state.sharedTx || []).filter(t =>
    parseYmKeyFromDateStr(t.date) === targetYm &&
    (t.payerEmail || "").toLowerCase() === myEmail
  );

  const applyDelta = (tx) => {
    if (!tx || tx.type === "餘額調整") return;
    const amt = Math.abs(Number(tx.amount || 0));
    const fee = Math.abs(Number(tx.fee || 0));
    const disc = Math.abs(Number(tx.discount || 0));
    const netOut = Math.max(0, amt - disc) + fee;
    const netIn = Math.max(0, amt - disc);

    if (tx.type === "轉帳") {
      if (tx.account && baseMap[tx.account] !== undefined) baseMap[tx.account] -= netOut;
      if (tx.toAccount && baseMap[tx.toAccount] !== undefined) baseMap[tx.toAccount] += netIn;
      return;
    }
    if (tx.type === "轉出") {
      if (tx.account && baseMap[tx.account] !== undefined) baseMap[tx.account] -= netOut;
      return;
    }
    if (tx.type === "轉入") {
      if (tx.account && baseMap[tx.account] !== undefined) baseMap[tx.account] += netIn;
      return;
    }
    if (!tx.account || baseMap[tx.account] === undefined) return;

    if (tx.type === "支出" || tx.type === "應付款項") {
      baseMap[tx.account] -= netOut;
    } else if (tx.type === "收入" || tx.type === "退款" || tx.type === "應收款項") {
      baseMap[tx.account] += netIn;
    }
  };

  monthPersonal.forEach(applyDelta);
  monthSharedMyPaid.forEach(applyDelta);
  return baseMap;
}

// 取得目前選擇月份對應的西元年月（例如 2026-11）
function getActiveYearMonth(monthStr, monthAll) {
  const parts = String(monthStr || "").split("/");
  if (parts.length === 2) {
    let y = parseInt(parts[0], 10);
    const m = parseInt(parts[1], 10);
    if (!isNaN(y) && !isNaN(m)) {
      if (y < 1911) y += 1911;
      return { year: y, month: m, prefix: `${y}-${String(m).padStart(2, "0")}` };
    }
  }
  const sample = monthAll.find(t => t.date);
  if (sample) {
    const iso = normalizeIsoDate(sample.date);
    const [y, m] = iso.split("-").map(Number);
    if (y && m) return { year: y, month: m, prefix: `${y}-${String(m).padStart(2, "0")}` };
  }
  const now = new Date();
  return { year: now.getFullYear(), month: now.getMonth() + 1, prefix: `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}` };
}

function renderMozeCalendar(ymObj, monthAll) {
  const gridEl = document.getElementById("moze-calendar-grid");
  const titleEl = document.getElementById("txt-selected-day-title");
  const chevEl = document.getElementById("ico-cal-chevron");
  if (!gridEl || !titleEl) return;

  // 若目前選定的日期不在當前月份，自動對齊該月有資料的最新一天或當月 1 號
  if (!selectedIsoDay.startsWith(ymObj.prefix)) {
    const matchTx = monthAll.find(t => normalizeIsoDate(t.date).startsWith(ymObj.prefix));
    selectedIsoDay = matchTx ? normalizeIsoDate(matchTx.date) : `${ymObj.prefix}-01`;
  }

  titleEl.textContent = ledgerViewMode === "month" ? `${ymObj.prefix}（整月）` : selectedIsoDay;
  if (chevEl) chevEl.style.transform = calendarExpanded ? "rotate(180deg)" : "";

  const txDaySet = new Set(monthAll.map(t => normalizeIsoDate(t.date)));
  const [selY, selM, selD] = selectedIsoDay.split("-").map(Number);
  const selDateObj = new Date(selY || ymObj.year, (selM || ymObj.month) - 1, selD || 1);

  let dayCells = [];
  if (calendarExpanded) {
    const firstOfMonth = new Date(ymObj.year, ymObj.month - 1, 1);
    const lastOfMonth = new Date(ymObj.year, ymObj.month, 0);
    const startOffset = firstOfMonth.getDay();
    const totalDays = lastOfMonth.getDate();

    for (let i = startOffset; i > 0; i--) {
      const d = new Date(ymObj.year, ymObj.month - 1, 1 - i);
      dayCells.push({ dateObj: d, iso: formatIsoDate(d), inMonth: false });
    }
    for (let day = 1; day <= totalDays; day++) {
      const d = new Date(ymObj.year, ymObj.month - 1, day);
      dayCells.push({ dateObj: d, iso: formatIsoDate(d), inMonth: true });
    }
    while (dayCells.length % 7 !== 0) {
      const nextIdx = dayCells.length - startOffset - totalDays + 1;
      const d = new Date(ymObj.year, ymObj.month, nextIdx);
      dayCells.push({ dateObj: d, iso: formatIsoDate(d), inMonth: false });
    }
  } else {
    const weekStart = new Date(selDateObj);
    weekStart.setDate(selDateObj.getDate() - selDateObj.getDay());
    for (let w = 0; w < 7; w++) {
      const d = new Date(weekStart);
      d.setDate(weekStart.getDate() + w);
      dayCells.push({ dateObj: d, iso: formatIsoDate(d), inMonth: d.getMonth() + 1 === ymObj.month });
    }
  }

  gridEl.innerHTML = dayCells.map(cell => {
    const isSel = ledgerViewMode === "day" && cell.iso === selectedIsoDay;
    const hasTx = txDaySet.has(cell.iso);
    const dayNum = String(cell.dateObj.getDate()).padStart(2, "0");
    return `
      <button type="button" data-iso="${cell.iso}" class="cal-day-btn ${cell.inMonth ? "" : "other-month"} ${isSel ? "selected" : ""}">
        <span>${dayNum}</span>
        ${hasTx ? `<span class="cal-day-dot"></span>` : `<span class="w-1 h-1 mt-1 opacity-0">.</span>`}
      </button>
    `;
  }).join("");

  gridEl.querySelectorAll(".cal-day-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      selectedIsoDay = btn.dataset.iso;
      ledgerViewMode = "day";
      updateModeButtons();
      patchLedgerAndBalances();
    });
  });
}

function updateModeButtons() {
  const bDay = document.getElementById("btn-mode-day");
  const bMonth = document.getElementById("btn-mode-month");
  const secTitle = document.getElementById("txt-ledger-section-title");
  if (bDay && bMonth) {
    bDay.className = `px-2 py-1 rounded-lg text-[11px] font-bold ${ledgerViewMode === "day" ? "btn-primary" : "btn-secondary"}`;
    bMonth.className = `px-2 py-1 rounded-lg text-[11px] font-bold ${ledgerViewMode === "month" ? "btn-primary" : "btn-secondary"}`;
  }
  if (secTitle) {
    secTitle.textContent = ledgerViewMode === "day" ? `${selectedIsoDay} 當日明細` : "整月交易明細";
  }
}

function patchLedgerAndBalances() {
  const state = window.__FINANCE_APP__?.getState?.();
  const selMonth = document.getElementById("select-month");
  if (!selMonth || !state || !state.globalData) return;

  const mIdx = parseInt(selMonth.value || "0", 10);
  const monthStr = selMonth.options[selMonth.selectedIndex]?.text || "";
  const targetYm = parseYmKeyFromLabel(monthStr);

  const isShared = state.activeBookId !== "personal";
  const sourceList = (isShared ? state.sharedTx : state.personalTx)
    .slice()
    .sort((a, b) => txToTimestamp(b) - txToTimestamp(a));

  const monthAll = sourceList.filter(tx => !targetYm || parseYmKeyFromDateStr(tx.date) === targetYm);
  const ymObj = getActiveYearMonth(monthStr, monthAll);

  // 頂部固定總欄顯示本月總支出 / 收入 / 結餘
  let expSum = 0, incSum = 0;
  monthAll.forEach(tx => {
    const amt = Math.abs(Number(tx.amount || 0));
    if (tx.type === "支出" || tx.type === "應付款項") expSum += amt;
    if (tx.type === "收入" || tx.type === "退款") incSum += amt;
  });

  const expEl = document.getElementById("txt-month-expense");
  const incEl = document.getElementById("txt-month-income");
  const netEl = document.getElementById("txt-month-net");
  if (expEl) expEl.textContent = `NT$ ${Math.round(expSum).toLocaleString()}`;
  if (incEl) incEl.textContent = `NT$ ${Math.round(incSum).toLocaleString()}`;
  if (netEl) {
    const net = Math.round(incSum - expSum);
    netEl.textContent = `${net >= 0 ? "+" : ""}NT$ ${net.toLocaleString()}`;
  }

  renderMozeCalendar(ymObj, monthAll);
  updateModeButtons();

  const kw = searchQuery.trim().toLowerCase();
  const filtered = monthAll.filter(tx => {
    if (ledgerViewMode === "day" && normalizeIsoDate(tx.date) !== selectedIsoDay) return false;
    if (activeTypeFilter !== "ALL" && tx.type !== activeTypeFilter) return false;
    if (!kw) return true;
    const hay = `${tx.name || ""} ${tx.mainCat || ""} ${tx.subCat || ""} ${tx.merchant || ""} ${tx.account || ""} ${tx.tags || ""}`.toLowerCase();
    return hay.includes(kw);
  });

  const cntEl = document.getElementById("txt-tx-count");
  if (cntEl) cntEl.textContent = `${filtered.length} 筆`;

  const listEl = document.getElementById("tx-list");
  if (listEl) {
    listEl.innerHTML = "";
    if (!filtered.length) {
      listEl.innerHTML = `<div class="glass-card text-sm text-slate-400 py-6 text-center">${ledgerViewMode === "day" ? `${esc(selectedIsoDay)} 尚無記帳紀錄` : "本月尚無符合條件的記帳紀錄"}<br><span class="text-xs">點選底部中央「＋」記一筆，或切至「整月」檢視</span></div>`;
    } else {
      const groups = new Map();
      filtered.forEach(tx => {
        const dKey = normalizeIsoDate(tx.date) || "未指定日期";
        if (!groups.has(dKey)) groups.set(dKey, []);
        groups.get(dKey).push(tx);
      });

      groups.forEach((items, dKey) => {
        let dayExp = 0;
        items.forEach(t => {
          if (t.type === "支出" || t.type === "應付款項") dayExp += Math.abs(Number(t.amount || 0));
        });

        const grpWrap = document.createElement("div");
        grpWrap.className = "space-y-1";
        if (ledgerViewMode === "month") {
          grpWrap.innerHTML = `
            <div class="flex justify-between items-center px-2 py-0.5 text-xs font-bold text-slate-400">
              <span>${esc(dKey)}</span>
              <span>日支出 NT$ ${Math.round(dayExp).toLocaleString()}</span>
            </div>`;
        }

        items.forEach(tx => {
          const isOut = (tx.type === "支出" || tx.type === "轉出" || tx.type === "應付款項");
          const isXfer = (tx.type === "轉帳" || tx.type === "轉出" || tx.type === "轉入");
          const sign = isXfer ? "" : (isOut ? "-" : "+");
          const colorCls = isXfer ? "text-cyan-400" : (isOut ? "text-rose-400" : "text-emerald-400");
          const dotColor = catColor(tx.mainCat);
          const initialChar = (tx.mainCat || tx.type || "帳").slice(0, 1);

          const wrap = document.createElement("div");
          wrap.className = "swipe-row-wrap";
          wrap.innerHTML = `
            <div class="swipe-action-bg">
              <span class="text-cyan-400">→ 編輯</span>
              <span class="text-rose-400">刪除 ←</span>
            </div>
            <div class="swipe-row-content px-3 py-2 flex justify-between items-center gap-2.5">
              <div class="w-8 h-8 rounded-full flex items-center justify-center text-white font-extrabold text-xs shrink-0" style="background-color:${dotColor}">
                ${esc(initialChar)}
              </div>
              <div class="min-w-0 flex-1">
                <div class="text-sm font-bold truncate leading-snug">${esc(tx.name || tx.subCat || tx.mainCat || tx.type)}${tx.hasPhoto ? ` <span class="qe-photo-badge" title="照片">📷</span>` : ""}</div>
                <div class="text-xs text-slate-400 truncate leading-tight mt-0.5">${esc(tx.mainCat || "")}${tx.subCat ? " · " + esc(tx.subCat) : ""} · ${esc(tx.account || "")}${tx.toAccount ? " → " + esc(tx.toAccount) : ""}${tx.project ? " · #" + esc(tx.project) : ""}</div>
              </div>
              <div class="text-sm font-extrabold whitespace-nowrap shrink-0 ${colorCls}">${sign}${esc(tx.currency || "TWD")} ${Math.abs(Number(tx.amount || 0)).toLocaleString()}</div>
            </div>`;

          const content = wrap.querySelector(".swipe-row-content");
          if (tx.hasPhoto) hydratePhotoBadge(wrap, tx);
          let startX = 0, startY = 0, curDx = 0, lockedAxis = null;
          content.addEventListener("touchstart", (e) => {
            startX = e.touches[0].clientX;
            startY = e.touches[0].clientY;
            curDx = 0;
            lockedAxis = null;
          }, { passive: true });
          content.addEventListener("touchmove", (e) => {
            const dx = e.touches[0].clientX - startX;
            const dy = e.touches[0].clientY - startY;
            if (!lockedAxis && (Math.abs(dx) > 10 || Math.abs(dy) > 10)) {
              lockedAxis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
            }
            if (lockedAxis === "x") {
              curDx = dx;
              wrap.classList.add("swiping");
              content.style.transform = `translateX(${Math.max(-80, Math.min(80, curDx))}px)`;
            }
          }, { passive: true });
          content.addEventListener("touchend", async () => {
            content.style.transform = "";
            wrap.classList.remove("swiping");
            if (lockedAxis === "x" && curDx < -55) {
              const backupCopy = { ...tx };
              delete backupCopy.id;
              const uid = auth.currentUser.uid;
              const bookId = state.activeBookId;
              if (isShared) await deleteDoc(doc(db, "sharedBooks", bookId, "transactions", tx.id));
              else await deleteDoc(doc(db, "users", uid, "transactions", tx.id));
              if (tx.hasPhoto) { PhotoDB.del(tx.id).catch(() => {}); photoUrlCache.delete(tx.id); }

              window.showToast("已刪除紀錄", false, async () => {
                if (isShared) await addDoc(collection(db, "sharedBooks", bookId, "transactions"), backupCopy);
                else await addDoc(collection(db, "users", uid, "transactions"), backupCopy);
                window.showToast("已復原紀錄");
              });
            } else if (lockedAxis === "x" && curDx > 55) {
              openQuickSheet(tx, null);
            }
            curDx = 0;
            lockedAxis = null;
          });
          content.addEventListener("click", () => openQuickSheet(tx, null));
          grpWrap.appendChild(wrap);
        });

        listEl.appendChild(grpWrap);
      });
    }
  }

  // 帳戶即時餘額計算
  const liveMap = computeLiveAccountBalances(state, mIdx, monthStr);
  const fxRates = state.forexRates || { JPY: 0.21, KRW: 0.024, USD: 32.2 };
  const getFx = (name = "") => getFxInfo(name, fxRates);

  let nonSec = 0, secMkt = 0;
  const cats = {};
  const assetsEl = document.getElementById("assets-list");
  if (assetsEl) {
    assetsEl.innerHTML = "";
    (state.globalData?.assets?.accounts || []).forEach(acc => {
      if (isSkippedAccount(state, acc)) return;
      const val = liveMap[acc.name] !== undefined ? liveMap[acc.name] : Number(acc.values?.[mIdx] || 0);
      const fx = getFx(acc.name);
      const twdVal = val * fx.rate;
      const { isSec, isSpecial } = accountKind(acc);
      if (isSec) secMkt += twdVal;
      else if (!isSpecial) nonSec += twdVal;
      if (!cats[acc.category]) cats[acc.category] = [];
      cats[acc.category].push({ ...acc, val, fx, twdVal });
    });

    const s = state.globalData?.salary || {};
    const port = state.portfolioByMonth?.[monthStr] || [];
    let secCost = port.reduce((sum, x) => sum + (Number(x.cost) || 0), 0);
    if (!secCost) secCost = Number(s.investCost?.[mIdx] || 0);

    const mktEl = document.getElementById("txt-net-worth-market");
    const costEl = document.getElementById("txt-net-worth-cost");
    const secMktEl = document.getElementById("txt-sec-market-val");
    const secCostEl = document.getElementById("txt-sec-cost-val");
    const secPlEl = document.getElementById("txt-sec-pl");
    if (mktEl) mktEl.textContent = "NT$ " + Math.round(nonSec + secMkt).toLocaleString();
    if (costEl) costEl.textContent = "NT$ " + Math.round(nonSec + secCost).toLocaleString();
    if (secMktEl) secMktEl.textContent = "$" + Math.round(secMkt).toLocaleString();
    if (secCostEl) secCostEl.textContent = "$" + Math.round(secCost).toLocaleString();
    if (secPlEl) {
      const pl = Math.round(secMkt - secCost);
      secPlEl.textContent = `${pl >= 0 ? "+" : ""}$${pl.toLocaleString()}`;
      secPlEl.className = `font-bold mt-0.5 ${pl >= 0 ? "text-emerald-400" : "text-rose-400"}`;
    }

    for (const [cName, items] of Object.entries(cats)) {
      const card = document.createElement("div");
      card.className = "glass-card p-3 space-y-1 text-sm";
      const sub = items.reduce((sum, x) => sum + x.twdVal, 0);
      card.innerHTML = `<div class="flex justify-between text-xs text-slate-400 font-bold mb-0.5"><span>${esc(cName)}</span><span>NT$ ${Math.round(sub).toLocaleString()}</span></div>`;
      items.forEach(it => {
        card.innerHTML += `
          <div class="flex justify-between items-center py-1 border-b last:border-0">
            <div class="flex items-center gap-1.5"><span class="text-sm font-medium">${esc(it.name)}</span><span class="cur-chip cur-${it.fx.cur}">${it.fx.cur}</span></div>
            <div class="font-bold whitespace-nowrap ${it.val < 0 ? "text-rose-400" : ""}">${it.fx.sym} ${Math.round(it.val).toLocaleString()}</div>
          </div>`;
      });
      assetsEl.appendChild(card);
    }
  }

  const gapEl = document.getElementById("card-gap-list");
  if (gapEl) {
    const mappings = [
      { bankName: "台新Richart網銀", cardName: "台新GOGO卡" },
      { bankName: "NewNewBank", cardName: "聯邦賴點卡" },
      { bankName: "國泰交割戶", cardName: "國泰CUBE卡" },
      { bankName: "彰化銀行(信用)", cardName: "彰銀MY購卡" },
      { bankName: "永豐銀行", cardName: "永豐DaWAY" },
      { bankName: "中國信託HB", cardName: "中國信託秀泰卡" },
      { bankName: "玉山銀行", cardName: "玉山Unicard" }
    ];
    gapEl.innerHTML = "";
    mappings.forEach(m => {
      const bBal = Number(liveMap[m.bankName] || 0);
      const cDue = Math.abs(Number(liveMap[m.cardName] || 0));
      const need = Math.max(0, cDue - bBal);
      gapEl.innerHTML += `
        <div class="p-2.5 rounded-xl border ${need > 0 ? "bg-rose-500/10 border-rose-500/30" : "bg-slate-800/40"} text-xs space-y-1">
          <div class="flex justify-between font-bold text-sm"><span>${esc(m.cardName)}</span><span class="${need > 0 ? "text-rose-400" : "text-emerald-400"}">${need > 0 ? "需補 NT$ " + Math.round(need).toLocaleString() : "餘額充足"}</span></div>
          <div class="flex justify-between text-slate-400"><span>扣款戶：${esc(m.bankName)} ($${Math.round(bBal).toLocaleString()})</span><span>應繳：$${Math.round(cDue).toLocaleString()}</span></div>
        </div>`;
    });
  }

  renderStatisticsCharts(state, monthAll, mIdx);
}

function renderStatisticsCharts(state, monthAll, mIdx) {
  const donutBox = document.getElementById("chart-category-donut");
  const barsBox = document.getElementById("chart-monthly-bars");
  const lineBox = document.getElementById("chart-networth-line");
  if (!donutBox || !barsBox || !lineBox) return;

  const catTotals = {};
  let totalExp = 0;
  monthAll.forEach(tx => {
    if (tx.type !== "支出" && tx.type !== "應付款項") return;
    const amt = Math.abs(Number(tx.amount || 0));
    const cat = tx.mainCat || "其他";
    catTotals[cat] = (catTotals[cat] || 0) + amt;
    totalExp += amt;
  });

  document.getElementById("stats-cat-total").textContent = `NT$ ${Math.round(totalExp).toLocaleString()}`;
  const sortedCats = Object.entries(catTotals).sort((a, b) => b[1] - a[1]);

  if (!sortedCats.length || totalExp <= 0) {
    donutBox.innerHTML = `<div class="text-xs text-slate-400 py-4 text-center w-full">本月尚無支出資料</div>`;
  } else {
    const r = 46, cx = 60, cy = 60, circ = 2 * Math.PI * r;
    let offset = 0;
    const segs = sortedCats.map(([cat, val]) => {
      const pct = val / totalExp;
      const dash = pct * circ;
      const color = catColor(cat);
      const seg = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="transparent" stroke="${color}" stroke-width="16" stroke-dasharray="${dash.toFixed(2)} ${circ.toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 ${cx} ${cy})" />`;
      offset += dash;
      return seg;
    }).join("");

    const legend = sortedCats.slice(0, 6).map(([cat, val]) => {
      const pct = Math.round((val / totalExp) * 100);
      const color = catColor(cat);
      return `<div class="flex items-center justify-between text-xs py-0.5">
        <span class="flex items-center gap-1.5 font-semibold"><span class="w-2.5 h-2.5 rounded-full inline-block" style="background:${color}"></span>${esc(cat)}</span>
        <span class="text-slate-400 font-bold">${pct}% ($${Math.round(val).toLocaleString()})</span>
      </div>`;
    }).join("");

    donutBox.innerHTML = `
      <svg width="120" height="120" viewBox="0 0 120 120" class="shrink-0">${segs}</svg>
      <div class="flex-1 w-full space-y-1">${legend}</div>`;
  }

  const months = state.globalData?.assets?.months || [];
  const sliceStart = Math.max(0, months.length - 6);
  const recentMonths = months.slice(sliceStart);
  const isShared = state.activeBookId !== "personal";
  const allTx = isShared ? state.sharedTx : state.personalTx;

  const series = recentMonths.map(mLabel => {
    const ym = parseYmKeyFromLabel(mLabel);
    let exp = 0, inc = 0;
    allTx.forEach(t => {
      if (parseYmKeyFromDateStr(t.date) !== ym) return;
      const a = Math.abs(Number(t.amount || 0));
      if (t.type === "支出" || t.type === "應付款項") exp += a;
      if (t.type === "收入" || t.type === "退款") inc += a;
    });
    return { label: mLabel, exp, inc };
  });

  const maxBar = Math.max(1, ...series.flatMap(s => [s.exp, s.inc]));
  barsBox.innerHTML = `<div class="grid grid-cols-${Math.max(1, series.length)} gap-2 items-end h-32 pt-4">
    ${series.map(s => {
      const expH = Math.max(4, Math.round((s.exp / maxBar) * 84));
      const incH = Math.max(4, Math.round((s.inc / maxBar) * 84));
      return `<div class="flex flex-col items-center gap-1">
        <div class="flex items-end gap-1 h-24">
          <div class="w-3 rounded-t bg-rose-400" style="height:${expH}px" title="支出 $${Math.round(s.exp).toLocaleString()}"></div>
          <div class="w-3 rounded-t bg-emerald-400" style="height:${incH}px" title="收入 $${Math.round(s.inc).toLocaleString()}"></div>
        </div>
        <span class="text-xs text-slate-400 font-semibold">${esc(s.label)}</span>
      </div>`;
    }).join("")}
  </div>`;

  const accs = state.globalData?.assets?.accounts || [];
  // 與「資產頁」同一套算法（含當月流水、外幣匯率、證券現值）；該月完全沒有快照才顯示「未填」
  const nwSeries = recentMonths.map((mLabel, idx) => {
    const realIdx = sliceStart + idx;
    const hasSnapshot = accs.some(a => Number(a.values?.[realIdx] || 0) !== 0);
    const nw = computeNetWorthForMonth(state, realIdx, mLabel);
    return { label: mLabel, val: hasSnapshot ? Math.round(nw.total) : 0 };
  });

  const nwFmt = (v) => {
    const a = Math.abs(v), sg = v < 0 ? "-" : "";
    if (a >= 1e8) return sg + (a / 1e8).toFixed(2).replace(/\.?0+$/, "") + "億";
    if (a >= 1e4) return sg + (a / 1e4).toFixed(1).replace(/\.0$/, "") + "萬";
    return sg + Math.round(a).toLocaleString();
  };

  const validNw = nwSeries.filter(d => d.val !== 0);
  const lastValid = validNw[validNw.length - 1];
  const latestNw = lastValid ? lastValid.val : 0;
  const latestEmpty = !!lastValid && nwSeries[nwSeries.length - 1].val === 0;
  document.getElementById("stats-nw-latest").textContent =
    `NT$ ${Math.round(latestNw).toLocaleString()}` + (latestEmpty ? `（${lastValid.label}）` : "");

  if (validNw.length < 2) {
    lineBox.innerHTML = `<div class="text-xs text-slate-400 py-3 text-center">累積 2 個月以上資產快照後顯示走勢線</div>`;
    return;
  }

  const vals = validNw.map(d => d.val);
  const minV = Math.min(...vals), maxV = Math.max(...vals);
  const span = Math.max(1, maxV - minV);
  const w = 320, h = 150, padX = 28, topY = 36, botY = 112;
  const n = nwSeries.length;
  const pts = nwSeries.map((d, i) => ({
    label: d.label, val: d.val, empty: d.val === 0,
    x: padX + (i * (w - padX * 2)) / Math.max(1, n - 1),
    y: botY - ((d.val - minV) / span) * (botY - topY)
  }));
  const real = pts.filter(p => !p.empty);
  const first = real[0], last = real[real.length - 1];
  const linePts = real.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const areaPath = `M${first.x.toFixed(1)},${botY + 6} ` + real.map(p => `L${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ") + ` L${last.x.toFixed(1)},${botY + 6} Z`;

  const marks = pts.map(p => {
    if (p.empty) {
      return `<text x="${p.x.toFixed(1)}" y="${botY - 8}" text-anchor="middle" style="font-size:10px;font-weight:700;fill:var(--ink-4)">未填</text>`;
    }
    const isLast = p === last;
    return `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${isLast ? 5 : 3.5}" style="fill:${isLast ? "var(--accent)" : "var(--bg)"};stroke:var(--accent);stroke-width:2.2" />
      <text x="${p.x.toFixed(1)}" y="${(p.y - 11).toFixed(1)}" text-anchor="middle" style="font-size:${isLast ? 12 : 10.5}px;font-weight:${isLast ? 800 : 700};fill:${isLast ? "var(--accent)" : "var(--ink-2)"}">${esc(nwFmt(p.val))}</text>`;
  }).join("");
  const monthLabels = pts.map(p =>
    `<text x="${p.x.toFixed(1)}" y="${h - 4}" text-anchor="middle" style="font-size:10px;font-weight:600;fill:var(--ink-3)">${esc(p.label)}</text>`
  ).join("");

  const prev = real[real.length - 2];
  const delta = last.val - prev.val;
  const pct = prev.val !== 0 ? (delta / Math.abs(prev.val)) * 100 : 0;
  const up = delta >= 0;
  const deltaHtml = `<div class="flex items-center justify-between text-xs font-semibold pt-1">
      <span class="text-slate-400">較上月（${esc(prev.label)}）</span>
      <span style="color:${up ? "var(--green)" : "var(--red)"}">${up ? "▲ +" : "▼ -"}NT$ ${Math.abs(Math.round(delta)).toLocaleString()}（${up ? "+" : "-"}${Math.abs(pct).toFixed(1)}%）</span>
    </div>`;

  lineBox.innerHTML = `
    <svg viewBox="0 0 ${w} ${h}" style="width:100%;height:auto;overflow:visible">
      <defs>
        <linearGradient id="qe-nw-grad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" style="stop-color:var(--accent);stop-opacity:.28" />
          <stop offset="100%" style="stop-color:var(--accent);stop-opacity:0" />
        </linearGradient>
      </defs>
      <path d="${areaPath}" fill="url(#qe-nw-grad)" />
      <polyline fill="none" style="stroke:var(--accent)" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" points="${linePts}" />
      ${marks}
      ${monthLabels}
    </svg>
    ${deltaHtml}`;
}

function getAccountList() {
  const state = window.__FINANCE_APP__.getState();
  const accs = (state.globalData?.assets?.accounts || [])
    .map(a => a.name)
    .filter(n => !(state.hiddenAccounts || []).includes(n))
    .filter(n => !["股票代號", "股票名", "現值"].includes(n) && !n.includes(".TW"));
  if (!accs.includes("現金")) accs.unshift("現金");
  return accs;
}

function getTopFanItems() {
  const state = window.__FINANCE_APP__.getState();
  const cats = Object.keys(state.categories || {});
  const ordered = [...new Set([...recentCats, ...cats])].filter(c => cats.includes(c));
  const top5 = ordered.slice(0, 5).map(m => ({
    label: m,
    type: "支出",
    mainCat: m,
    subCat: (state.categories[m]?.[0]) || "一般",
    subs: [...(state.categories[m] || [])]
  }));
  top5.push({ label: "更多", type: "支出", mainCat: ordered[0] || "飲食", subCat: "午餐", isMore: true });
  return top5;
}

// ===== 扇形記帳（多層）：按住 ＋ → 滑到主類別 → 滑到子類別 → 放開記帳 =====
// 也支援「點選」：點主類別展開子類別，再點一次主類別 = 用預設子類別
let fanDrag = null;     // { sx, sy, moved, long }
let fanExpanded = null; // 已展開子類別的主類別節點
let fanHotMain = null;  // 手指目前所在的主類別節點
let fanHotSub = null;   // 手指目前所在的子類別節點
let fanOriginX = 0;     // 扇形圓心（＋ 按鈕中心）的 x 座標
const FAN_RING_R = [196, 258, 320];
const FAN_NODE_W = 84, FAN_NODE_H = 40;

// 在多圈弧線上自動挑「不重疊、不出界」的位置，優先靠近父類別方向
function fanSubLayout(count, parentDeg, vw, originX) {
  const ox = originX || vw / 2;
  const minFx = -(ox - 46), maxFx = vw - ox - 46;
  const mains = [];
  for (let i = 0; i < 6; i++) {
    const rad = ((-150 + (120 * i) / 5) * Math.PI) / 180;
    mains.push({ fx: Math.cos(rad) * 108, fy: Math.sin(rad) * 108 });
  }
  const cands = [];
  FAN_RING_R.forEach((r, ri) => {
    for (let deg = -165; deg <= -15; deg += 3) {
      const rad = (deg * Math.PI) / 180;
      const fx = Math.cos(rad) * r, fy = Math.sin(rad) * r;
      if (fx < minFx || fx > maxFx) continue;
      cands.push({ ri, deg, fx, fy, score: Math.abs(deg - parentDeg) + ri * 45 });
    }
  });
  cands.sort((x, y) => x.score - y.score);
  const hit = (a, b) => Math.abs(a.fx - b.fx) < FAN_NODE_W && Math.abs(a.fy - b.fy) < FAN_NODE_H;
  const chosen = [];
  for (const c of cands) {
    if (chosen.length >= count) break;
    if (mains.some(m => hit(c, m))) continue;
    if (chosen.some(o => hit(c, o))) continue;
    chosen.push(c);
  }
  // 由內圈到外圈、由左到右，對應子類別順序
  chosen.sort((x, y) => x.ri - y.ri || x.deg - y.deg);
  return chosen.map((c, i) => ({ i, fx: c.fx, fy: c.fy }));
}

function fanTick() {
  try { if (navigator.vibrate) navigator.vibrate(6); } catch (e) {}
}

function fanNodePt(n) {
  return { x: parseFloat(n.style.getPropertyValue("--fx")) || 0, y: parseFloat(n.style.getPropertyValue("--fy")) || 0 };
}

function fanCurve(a, b) {
  const dx = b.x - a.x, dy = b.y - a.y, k = 0.1;
  const cx = (a.x + b.x) / 2 - dy * k, cy = (a.y + b.y) / 2 + dx * k;
  return `M${a.x.toFixed(1)},${a.y.toFixed(1)} Q${cx.toFixed(1)},${cy.toFixed(1)} ${b.x.toFixed(1)},${b.y.toFixed(1)}`;
}

function fanSetLine(id, a, b, color) {
  const el = document.getElementById(id);
  if (!el) return;
  if (!a || !b) { el.classList.remove("on"); el._key = ""; return; }
  const key = `${a.x.toFixed(0)},${a.y.toFixed(0)}|${b.x.toFixed(0)},${b.y.toFixed(0)}`;
  el.setAttribute("d", fanCurve(a, b));
  el.style.setProperty("--cc", color || "#0d8a80");
  if (el._key !== key) {
    el.classList.remove("on");
    void el.getBoundingClientRect(); // 重新播放「畫線」動畫
    el._key = key;
  }
  el.classList.add("on");
}

// 分支線：＋ 按鈕 → 目前的主類別 →（目前的子類別）
function updateFanLines() {
  const stemNode = fanHotMain || fanExpanded;
  const color = stemNode && stemNode._item && !stemNode._item.isMore ? (catColor(stemNode._item.mainCat)) : null;
  fanSetLine("qe-line-stem", stemNode ? { x: 0, y: 0 } : null, stemNode ? fanNodePt(stemNode) : null, color);
  const showBranch = fanHotSub && fanExpanded;
  fanSetLine("qe-line-sub", showBranch ? fanNodePt(fanExpanded) : null, showBranch ? fanNodePt(fanHotSub) : null, color);
}

function updateFanHint() {
  updateFanLines();
  const hint = document.getElementById("qe-fan-hint");
  if (!hint) return;
  let t = "";
  if (fanHotSub && fanExpanded) {
    t = `${fanExpanded._item.mainCat} › ${fanHotSub._sub} · 放開記帳`;
  } else if (fanHotMain) {
    const it = fanHotMain._item;
    t = it.isMore ? "放開 → 更多類別"
      : (it.subs && it.subs.length ? `${it.mainCat} · 滑向子類別，或放開直接記帳` : `${it.mainCat} · 放開記帳`);
  } else if (fanExpanded) {
    t = `選子類別，或再點一次「${fanExpanded._item.mainCat}」直接記帳`;
  }
  hint.textContent = t;
  hint.classList.toggle("show", !!t);
}

function setFanHot(mainNode, subNode) {
  if (fanHotMain && fanHotMain !== mainNode) fanHotMain.classList.remove("is-hot");
  if (fanHotSub && fanHotSub !== subNode) fanHotSub.classList.remove("is-hot");
  fanHotMain = mainNode || null;
  fanHotSub = subNode || null;
  if (fanHotMain) fanHotMain.classList.toggle("is-hot", !fanHotSub);
  if (fanHotSub) fanHotSub.classList.add("is-hot");
  updateFanHint();
}

function collapseFanSubs() {
  const layer = document.getElementById("qe-fan-layer");
  if (layer) layer.querySelectorAll(".qe-sub").forEach(n => n.remove());
  if (fanExpanded) fanExpanded.classList.remove("is-parent");
  fanExpanded = null;
  fanHotSub = null;
}

function fanCommit(item, sub) {
  closeFanMenu();
  const seed = item.isMore ? item : { ...item, subCat: sub || item.subCat };
  openQuickSheet(null, seed);
}

function expandFanSubs(node) {
  collapseFanSubs();
  const layer = document.getElementById("qe-fan-layer");
  const it = node && node._item;
  if (!layer || !it || it.isMore || !it.subs || !it.subs.length) { updateFanHint(); return; }
  fanExpanded = node;
  node.classList.add("is-parent");
  fanSubLayout(it.subs.length, node._deg, window.innerWidth, fanOriginX).forEach(p => {
    const sub = it.subs[p.i];
    const n = document.createElement("button");
    n.type = "button";
    n.className = "qe-fan-node qe-sub";
    n._sub = sub;
    n.textContent = sub;
    n.style.setProperty("--fx", `${p.fx.toFixed(1)}px`);
    n.style.setProperty("--fy", `${p.fy.toFixed(1)}px`);
    n.style.setProperty("--cc", catColor(it.mainCat));
    n.addEventListener("click", (e) => { e.stopPropagation(); fanCommit(it, sub); });
    layer.appendChild(n);
    void n.offsetWidth;
  });
  requestAnimationFrame(() => layer.querySelectorAll(".qe-sub").forEach(n => n.classList.add("in")));
  updateFanHint();
}

function fanHit(selector, x, y) {
  const layer = document.getElementById("qe-fan-layer");
  if (!layer) return null;
  let best = null, bestD = Infinity;
  layer.querySelectorAll(selector).forEach(n => {
    const r = n.getBoundingClientRect();
    const d = Math.hypot(
      (x - (r.left + r.width / 2)) / (r.width / 2 + 16),
      (y - (r.top + r.height / 2)) / (r.height / 2 + 16)
    );
    if (d <= 1 && d < bestD) { best = n; bestD = d; }
  });
  return best;
}

function fanDragMove(e) {
  const d = fanDrag;
  if (!d || !d.long || !fanOpen) return;
  const x = e.clientX, y = e.clientY;
  if (!d.moved && Math.hypot(x - d.sx, y - d.sy) > 14) d.moved = true;
  if (!d.moved) return;

  const sub = fanExpanded ? fanHit(".qe-sub.in", x, y) : null;
  if (sub) {
    if (sub !== fanHotSub) fanTick();
    setFanHot(fanExpanded, sub);
    return;
  }
  const main = fanHit(".qe-main", x, y);
  if (main) {
    if (main !== fanExpanded) { expandFanSubs(main); }
    if (main !== fanHotMain || fanHotSub) fanTick();
    setFanHot(main, null);
    return;
  }
  const btn = document.getElementById("qe-center-fan-btn");
  if (btn) {
    const br = btn.getBoundingClientRect();
    if (Math.hypot(x - (br.left + br.width / 2), y - (br.top + br.height / 2)) < 44) collapseFanSubs();
  }
  setFanHot(null, null);
}

function fanDragRelease() {
  const d = fanDrag;
  fanDrag = null;
  if (!d || !d.long || !fanOpen) return;
  if (fanHotSub && fanExpanded) { fanCommit(fanExpanded._item, fanHotSub._sub); return; }
  if (fanHotMain) { fanCommit(fanHotMain._item); return; }
  if (d.moved) closeFanMenu(); // 滑到空白處放開 = 取消
}

function openFanMenu() {
  const fanLayer = document.getElementById("qe-fan-layer");
  const backdrop = document.getElementById("qe-fan-backdrop");
  const btn = document.getElementById("qe-center-fan-btn");
  if (!fanLayer || !backdrop) return;

  const items = getTopFanItems();
  const radius = 108;
  const startDeg = -150, endDeg = -30;
  fanLayer.innerHTML = '<svg id="qe-fan-svg" aria-hidden="true"><path id="qe-line-stem" pathLength="1"></path><path id="qe-line-sub" pathLength="1"></path></svg>';
  fanExpanded = null; fanHotMain = null; fanHotSub = null;

  // 讓扇形圓心剛好落在 ＋ 按鈕中心，連線才會從按鈕長出來
  const br = btn ? btn.getBoundingClientRect() : null;
  if (br && br.width) {
    fanOriginX = br.left + br.width / 2;
    fanLayer.style.left = `${fanOriginX}px`;
    fanLayer.style.bottom = `${document.documentElement.clientHeight - (br.top + br.height / 2)}px`;
  } else {
    fanOriginX = window.innerWidth / 2;
    fanLayer.style.left = ""; fanLayer.style.bottom = "";
  }

  items.forEach((it, i) => {
    const deg = startDeg + ((endDeg - startDeg) * i) / (items.length - 1);
    const rad = (deg * Math.PI) / 180;
    const fx = Math.cos(rad) * radius;
    const fy = Math.sin(rad) * radius;
    const node = document.createElement("button");
    node.type = "button";
    node.className = `qe-fan-node qe-main ${it.isMore ? "is-more" : ""}`;
    node._item = it;
    node._deg = deg;
    node.style.setProperty("--fx", `${fx.toFixed(1)}px`);
    node.style.setProperty("--fy", `${fy.toFixed(1)}px`);
    if (!it.isMore) node.style.setProperty("--cc", catColor(it.mainCat));
    node.textContent = it.label;
    node.addEventListener("click", (e) => {
      e.stopPropagation();
      if (it.isMore || !it.subs.length || fanExpanded === node) { fanCommit(it); return; }
      expandFanSubs(node);
    });
    fanLayer.appendChild(node);
  });

  fanOpen = true;
  btn?.classList.add("active");
  backdrop.classList.add("open");
  fanLayer.classList.add("open");
  updateFanHint();
}

function closeFanMenu() {
  fanOpen = false;
  collapseFanSubs();
  fanHotMain = null; fanHotSub = null;
  document.getElementById("qe-center-fan-btn")?.classList.remove("active");
  document.getElementById("qe-fan-backdrop")?.classList.remove("open");
  document.getElementById("qe-fan-layer")?.classList.remove("open");
  document.getElementById("qe-fan-hint")?.classList.remove("show");
  document.querySelectorAll("#qe-fan-svg path").forEach(p => { p.classList.remove("on"); p._key = ""; });
}

function buildQuickEntryUI() {
  if (document.getElementById("qe-modal")) return;

  // MOZE 日曆展開 / 單日整月切換 / 今天按鈕
  document.getElementById("btn-toggle-calendar")?.addEventListener("click", () => {
    calendarExpanded = !calendarExpanded;
    patchLedgerAndBalances();
    if (window.lucide) window.lucide.createIcons();
  });
  document.getElementById("btn-mode-day")?.addEventListener("click", () => {
    ledgerViewMode = "day";
    patchLedgerAndBalances();
  });
  document.getElementById("btn-mode-month")?.addEventListener("click", () => {
    ledgerViewMode = "month";
    patchLedgerAndBalances();
  });
  document.getElementById("btn-jump-today")?.addEventListener("click", () => goToToday());

  document.getElementById("inp-tx-search")?.addEventListener("input", (e) => {
    searchQuery = e.target.value || "";
    patchLedgerAndBalances();
  });
  document.querySelectorAll(".ftype-chip").forEach(chip => {
    chip.addEventListener("click", () => {
      activeTypeFilter = chip.dataset.ftype;
      document.querySelectorAll(".ftype-chip").forEach(c => {
        c.classList.remove("btn-primary");
        c.classList.add("btn-secondary");
      });
      chip.classList.remove("btn-secondary");
      chip.classList.add("btn-primary");
      patchLedgerAndBalances();
    });
  });

  const centerBtn = document.getElementById("qe-center-fan-btn");
  if (centerBtn) {
    let pressTimer = null;
    centerBtn.addEventListener("pointerdown", (e) => {
      fanDrag = { sx: e.clientX, sy: e.clientY, moved: false, long: false };
      try { centerBtn.setPointerCapture(e.pointerId); } catch (err) {}
      clearTimeout(pressTimer);
      pressTimer = setTimeout(() => {
        if (!fanDrag) return;
        fanDrag.long = true;
        openFanMenu();
        fanTick();
      }, 360);
    });
    centerBtn.addEventListener("pointermove", fanDragMove);
    centerBtn.addEventListener("pointerup", () => {
      clearTimeout(pressTimer);
      const d = fanDrag;
      if (d && d.long) { fanDragRelease(); return; }
      fanDrag = null;
      if (fanOpen) closeFanMenu();
      else openQuickSheet(null, getSmartMealSeed());
    });
    centerBtn.addEventListener("pointercancel", () => {
      clearTimeout(pressTimer);
      if (fanDrag && fanDrag.long && fanDrag.moved) closeFanMenu();
      fanDrag = null;
    });
    centerBtn.addEventListener("contextmenu", (e) => e.preventDefault());
  }

  const backdrop = document.createElement("div");
  backdrop.id = "qe-fan-backdrop";
  backdrop.addEventListener("click", () => closeFanMenu());
  document.body.appendChild(backdrop);

  const fanLayer = document.createElement("div");
  fanLayer.id = "qe-fan-layer";
  document.body.appendChild(fanLayer);

  const fanHint = document.createElement("div");
  fanHint.id = "qe-fan-hint";
  document.body.appendChild(fanHint);

  const sheet = document.createElement("div");
  sheet.id = "qe-modal";
  sheet.setAttribute("role", "dialog");
  sheet.setAttribute("aria-modal", "true");
  sheet.className = "hidden fixed inset-0 z-50 bg-black/60 flex items-end sm:items-center justify-center p-0 sm:p-4";
  sheet.innerHTML = `
    <div id="qe-sheet-card" class="qe-sheet w-full max-w-md p-3 space-y-1.5 overflow-y-auto text-xs">
      <div id="qe-grabber-zone" class="pb-0.5 flex flex-col items-center cursor-grab">
        <div class="w-10 h-1.5 rounded-full bg-slate-400/40"></div>
      </div>

      <div class="flex items-center justify-between gap-2 pb-1 border-b">
        <div class="flex gap-1 bg-slate-800/40 p-1 rounded-2xl">
          ${["支出", "收入", "轉帳"].map(t => `<button data-qtype="${t}" class="qe-type-btn px-3 py-1.5 rounded-xl text-xs font-bold transition">${t}</button>`).join("")}
        </div>
        <div class="flex items-center gap-1.5">
          <div id="qe-photo-preview" class="hidden shrink-0">
            <div class="flex items-center gap-1">
              <img id="qe-photo-thumb" alt="" class="w-8 h-8 rounded-lg object-cover">
              <button type="button" id="qe-photo-remove" aria-label="移除照片" class="text-rose-400 font-bold px-1">×</button>
            </div>
          </div>
          <label for="qe-photo-inp" title="附加照片（只存在這台裝置）" class="p-1.5 rounded-xl btn-secondary cursor-pointer inline-flex items-center"><i data-lucide="camera" class="w-4 h-4"></i></label>
          <input type="file" id="qe-photo-inp" accept="image/*" class="hidden">
          <button id="qe-more-toggle" class="px-2.5 py-1.5 rounded-xl btn-secondary text-xs font-bold">進階欄位</button>
          <button id="qe-close-btn" aria-label="關閉視窗" class="p-1.5 text-slate-400"><i data-lucide="x" class="w-5 h-5"></i></button>
        </div>
      </div>

      <div class="flex items-center gap-1.5 overflow-x-auto pb-0.5" id="qe-presets-bar"></div>

      <div class="p-2.5 rounded-2xl bg-slate-800/40 border flex items-center justify-between gap-2 min-w-0">
        <div class="min-w-0 flex-1">
          <div class="text-xs font-bold text-cyan-400 truncate" id="qe-sel-summary">支出 · 飲食 · 午餐</div>
          <input type="text" id="qe-name-input" class="mt-1 px-2.5 py-1 w-full" placeholder="備註名稱（可選）">
        </div>
        <div class="text-right shrink-0">
          <div class="text-xs font-bold text-slate-400" id="qe-cur-label">TWD</div>
          <div id="qe-amount-display" class="text-2xl font-extrabold tracking-tight text-cyan-400">0</div>
        </div>
      </div>

      <div class="min-w-0">
        <select id="qe-acc-sel" aria-label="選擇帳戶" class="w-full p-1.5 font-bold"></select>
      </div>

      <div id="qe-xfer-to-wrap" class="hidden min-w-0">
        <span class="text-xs text-cyan-400 font-bold">轉入帳戶</span>
        <select id="qe-to-acc-sel" aria-label="轉入帳戶" class="w-full p-2 mt-1 font-bold"></select>
      </div>

      <div class="flex items-center gap-1.5 min-w-0 max-w-full">
        <button type="button" id="qe-date-today" class="px-2.5 py-1.5 rounded-xl btn-primary text-xs font-bold shrink-0">今天</button>
        <button type="button" id="qe-date-yest" class="px-2.5 py-1.5 rounded-xl btn-secondary text-xs font-bold shrink-0">昨天</button>
        <input type="date" id="qe-date-inp" aria-label="選擇日期" class="qe-date-input">
      </div>

      <div class="space-y-1.5 min-w-0">
        <div id="qe-main-chips" class="flex items-center gap-1.5 overflow-x-auto pb-0.5"></div>
        <div id="qe-sub-chips" class="flex items-center gap-1.5 overflow-x-auto pb-0.5"></div>
      </div>

      <div id="qe-advanced-panel" class="hidden p-2 rounded-2xl bg-slate-800/40 border space-y-1.5">
        <div class="grid grid-cols-3 gap-1.5">
          <select id="qe-proj-sel" aria-label="專案" class="w-full p-1.5 min-w-0"></select>
          <input type="number" inputmode="decimal" id="qe-fee-inp" aria-label="手續費" class="w-full p-1.5 min-w-0" placeholder="手續費">
          <input type="text" id="qe-tags-inp" aria-label="標籤" class="w-full p-1.5 min-w-0" placeholder="#標籤">
        </div>
        <button id="qe-save-combo-btn" class="w-full py-1.5 rounded-xl btn-secondary font-semibold">存為雲端常用組合</button>
      </div>

      <div class="grid grid-cols-4 gap-1.5">
        ${["7","8","9","⌫","4","5","6","×","1","2","3","÷","C","0","+","-"].map(k => `
          <button type="button" data-key="${k}" class="qe-key-btn rounded-2xl">${esc(k)}</button>
        `).join("")}
      </div>

      <div class="grid grid-cols-3 gap-1.5">
        <button type="button" data-key="=" class="qe-key-btn rounded-2xl font-extrabold">=</button>
        <button id="qe-save-again-btn" class="py-2.5 rounded-2xl btn-secondary text-sm font-bold">再記一筆</button>
        <button id="qe-save-btn" class="py-2.5 rounded-2xl btn-primary text-sm font-bold">完成儲存</button>
      </div>
    </div>
  `;
  document.body.appendChild(sheet);
  if (window.lucide) lucide.createIcons();

  sheet.addEventListener("click", (e) => {
    if (e.target === sheet) sheet.classList.add("hidden");
  });
  document.getElementById("qe-close-btn").addEventListener("click", () => sheet.classList.add("hidden"));

  let grabStartY = 0;
  const grabZone = document.getElementById("qe-grabber-zone");
  grabZone.addEventListener("touchstart", (e) => { grabStartY = e.touches[0].clientY; }, { passive: true });
  grabZone.addEventListener("touchend", (e) => {
    if (e.changedTouches[0].clientY - grabStartY > 55) sheet.classList.add("hidden");
  });

  document.getElementById("qe-photo-inp").addEventListener("change", async (e) => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    try {
      pendingPhotoBlob = await compressImage(f);
      pendingPhotoRemoved = false;
      showPhotoPreview(pendingPhotoBlob);
      window.showToast("照片只存在這台裝置");
    } catch (err) {
      window.showToast("照片處理失敗，請換一張再試", true);
    }
    e.target.value = "";
  });
  document.getElementById("qe-photo-remove").addEventListener("click", () => {
    const had = !!pendingPhotoBlob || !!editingTxSnapshot?.hasPhoto;
    resetPhotoUI();
    pendingPhotoRemoved = had;
  });

  document.getElementById("qe-more-toggle").addEventListener("click", () => {
    document.getElementById("qe-advanced-panel").classList.toggle("hidden");
  });

  document.querySelectorAll(".qe-type-btn").forEach(btn => {
    btn.addEventListener("click", () => setQuickType(btn.dataset.qtype));
  });

  document.querySelectorAll(".qe-key-btn").forEach(btn => {
    btn.addEventListener("click", () => handleCalcKey(btn.dataset.key));
  });

  const dateInp = document.getElementById("qe-date-inp");
  const btnToday = document.getElementById("qe-date-today");
  const btnYest = document.getElementById("qe-date-yest");
  const syncDateChips = () => {
    const todayStr = formatIsoDate(new Date());
    const yestStr = formatIsoDate(new Date(Date.now() - 86400000));
    btnToday.className = `px-2.5 py-1.5 rounded-xl text-xs font-bold shrink-0 ${dateInp.value === todayStr ? "btn-primary" : "btn-secondary"}`;
    btnYest.className = `px-2.5 py-1.5 rounded-xl text-xs font-bold shrink-0 ${dateInp.value === yestStr ? "btn-primary" : "btn-secondary"}`;
  };
  btnToday.addEventListener("click", () => { dateInp.value = formatIsoDate(new Date()); syncDateChips(); });
  btnYest.addEventListener("click", () => { dateInp.value = formatIsoDate(new Date(Date.now() - 86400000)); syncDateChips(); });
  dateInp.addEventListener("change", syncDateChips);

  document.getElementById("qe-acc-sel").addEventListener("change", () => updateQuickSummary());
  document.getElementById("qe-to-acc-sel").addEventListener("change", () => updateQuickSummary());
  document.getElementById("qe-save-btn").addEventListener("click", () => commitQuickTx(false));
  document.getElementById("qe-save-again-btn").addEventListener("click", () => commitQuickTx(true));
  document.getElementById("qe-save-combo-btn").addEventListener("click", saveCurrentAsPreset);
}

function setQuickType(t) {
  currentType = t;
  document.querySelectorAll(".qe-type-btn").forEach(b => {
    const active = b.dataset.qtype === t;
    b.classList.toggle("bg-cyan-500/25", active);
    b.classList.toggle("text-cyan-400", active);
  });
  const isXfer = (t === "轉帳");
  document.getElementById("qe-xfer-to-wrap").classList.toggle("hidden", !isXfer);
  const accSel = document.getElementById("qe-acc-sel");
  const toSel = document.getElementById("qe-to-acc-sel");
  if (isXfer && accSel.value === toSel.value) {
    const other = Array.from(toSel.options).find(o => o.value !== accSel.value);
    if (other) toSel.value = other.value;
  }
  updateQuickSummary();
}

function handleCalcKey(k) {
  if (k === "C") calcExpr = "";
  else if (k === "⌫") calcExpr = calcExpr.slice(0, -1);
  else if (k === "=") {
    const res = evaluateSafeMath(calcExpr);
    calcExpr = isFinite(res) ? String(Math.round(res * 100) / 100) : "";
  } else {
    calcExpr += k;
  }
  document.getElementById("qe-amount-display").textContent = calcExpr || "0";
}

function normalizeDateForInput(dateStr) {
  if (!dateStr) return selectedIsoDay || formatIsoDate(new Date());
  const parts = String(dateStr).replace(/\//g, "-").split("-");
  if (parts.length === 3) {
    return `${parts[0]}-${parts[1].padStart(2, "0")}-${parts[2].padStart(2, "0")}`;
  }
  return selectedIsoDay || formatIsoDate(new Date());
}

function openQuickSheet(editTx, presetSeed) {
  const state = window.__FINANCE_APP__.getState();
  const cats = state.categories || {};
  const mains = Object.keys(cats);
  const seed = editTx || presetSeed || null;

  editingTxSnapshot = editTx ? { ...editTx } : null;
  currentType = seed?.type === "轉出" || seed?.type === "轉入" ? "轉帳" : (seed?.type || "支出");
  calcExpr = seed?.amount ? String(Math.abs(Number(seed.amount))) : "";
  selectedMainCat = seed?.mainCat || recentCats[0] || mains[0] || "飲食";
  selectedSubCat = seed?.subCat || (cats[selectedMainCat]?.[0] || "午餐");

  const accs = getAccountList();
  const catKey = `${selectedMainCat}::${selectedSubCat}`;
  const defaultAcc = seed?.account || lastCatAccMap[catKey] || accs[0] || "現金";
  const defaultToAcc = editTx?.toAccount || accs.find(a => a !== defaultAcc) || accs[0] || "現金";

  const accSel = document.getElementById("qe-acc-sel");
  const toSel = document.getElementById("qe-to-acc-sel");
  const optsHtml = accs.map(a => `<option value="${esc(a)}">${esc(a)}</option>`).join("");
  accSel.innerHTML = optsHtml;
  toSel.innerHTML = optsHtml;
  accSel.value = defaultAcc;
  toSel.value = defaultToAcc;

  const projSel = document.getElementById("qe-proj-sel");
  projSel.innerHTML = `<option value="">無專案</option>` + (state.projects || []).map(p => `<option value="${esc(p.name)}" ${p.name === editTx?.project ? "selected" : ""}>${esc(p.name)}</option>`).join("");

  const dateInp = document.getElementById("qe-date-inp");
  dateInp.value = normalizeDateForInput(editTx?.date || presetSeed?.date);
  pendingInvoiceNo = (!editTx && presetSeed?.invoiceNo) ? presetSeed.invoiceNo : "";
  document.getElementById("qe-date-today").className = `px-2.5 py-1.5 rounded-xl text-xs font-bold shrink-0 ${dateInp.value === formatIsoDate(new Date()) ? "btn-primary" : "btn-secondary"}`;
  document.getElementById("qe-date-yest").className = `px-2.5 py-1.5 rounded-xl text-xs font-bold shrink-0 ${dateInp.value === formatIsoDate(new Date(Date.now() - 86400000)) ? "btn-primary" : "btn-secondary"}`;

  document.getElementById("qe-name-input").value = seed?.name || "";
  document.getElementById("qe-fee-inp").value = editTx?.fee || "";
  document.getElementById("qe-tags-inp").value = editTx?.tags || "";
  document.getElementById("qe-amount-display").textContent = calcExpr || "0";

  resetPhotoUI();
  if (editTx?.hasPhoto && editTx.id) {
    PhotoDB.get(editTx.id).then(blob => { if (blob && editingTxSnapshot?.id === editTx.id && !pendingPhotoBlob) showPhotoPreview(blob); }).catch(() => {});
  }

  setQuickType(currentType);
  renderPresetsBar();
  renderCategoryChips();
  updateQuickSummary();

  document.getElementById("qe-modal").classList.remove("hidden");
  if (window.lucide) window.lucide.createIcons();
}

function renderPresetsBar() {
  const bar = document.getElementById("qe-presets-bar");
  const list = getPresetsList();
  bar.innerHTML = list.map((p, idx) => `
    <button data-pidx="${idx}" class="qe-preset-chip shrink-0 px-3 py-1 rounded-full btn-secondary text-xs font-bold">${esc(p.label)}</button>
  `).join("");
  bar.querySelectorAll(".qe-preset-chip").forEach(btn => {
    let holdTimer = null;
    const idx = parseInt(btn.dataset.pidx, 10);
    btn.addEventListener("pointerdown", () => {
      holdTimer = setTimeout(async () => {
        const cur = [...getPresetsList()];
        const removed = cur.splice(idx, 1);
        if (removed.length && window.__FINANCE_APP__?.savePresetsCloud) {
          await window.__FINANCE_APP__.savePresetsCloud(cur);
          renderPresetsBar();
          window.showToast("已刪除常用組合");
        }
      }, 600);
    });
    btn.addEventListener("pointerup", () => clearTimeout(holdTimer));
    btn.addEventListener("click", () => {
      const p = getPresetsList()[idx];
      if (!p) return;
      currentType = p.type || "支出";
      calcExpr = String(p.amount || "");
      selectedMainCat = p.mainCat || selectedMainCat;
      selectedSubCat = p.subCat || selectedSubCat;
      if (p.account) document.getElementById("qe-acc-sel").value = p.account;
      if (p.name) document.getElementById("qe-name-input").value = p.name;
      document.getElementById("qe-amount-display").textContent = calcExpr || "0";
      setQuickType(currentType);
      renderCategoryChips();
      updateQuickSummary();
    });
  });
}

function renderCategoryChips() {
  const state = window.__FINANCE_APP__.getState();
  const cats = state.categories || {};
  const allMains = Object.keys(cats);
  const orderedMains = [...new Set([...recentCats, ...allMains])].filter(m => allMains.includes(m));

  const mRow = document.getElementById("qe-main-chips");
  const sRow = document.getElementById("qe-sub-chips");

  mRow.innerHTML = orderedMains.map(m => `
    <button type="button" data-m="${esc(m)}" style="--cc:${catColor(m)}" class="qe-m-chip qe-cat-chip shrink-0 px-3 py-1 rounded-full text-xs font-bold ${m === selectedMainCat ? "is-on" : ""}"><span class="qe-cat-dot"></span>${esc(m)}</button>
  `).join("");

  const subs = cats[selectedMainCat] || ["一般"];
  if (!subs.includes(selectedSubCat)) selectedSubCat = subs[0] || "一般";
  // 子類別列整排套用所屬主類別色系，一眼看出目前在哪個大類底下
  sRow.style.setProperty("--cc", catColor(selectedMainCat));
  sRow.classList.add("qe-sub-row");
  sRow.innerHTML = subs.map((sub, i) => `
    <button type="button" data-s="${esc(sub)}" style="--cc:${catColor(selectedMainCat)}" class="qe-s-chip qe-sub-chip shrink-0 px-3 py-1 rounded-lg text-xs font-semibold ${i % 2 ? "alt" : ""} ${sub === selectedSubCat ? "is-on" : ""}">${esc(sub)}</button>
  `).join("");

  mRow.querySelectorAll(".qe-m-chip").forEach(b => {
    b.addEventListener("click", () => {
      selectedMainCat = b.dataset.m;
      selectedSubCat = (cats[selectedMainCat]?.[0]) || "一般";
      const remembered = lastCatAccMap[`${selectedMainCat}::${selectedSubCat}`];
      if (remembered) document.getElementById("qe-acc-sel").value = remembered;
      renderCategoryChips();
      updateQuickSummary();
    });
  });

  sRow.querySelectorAll(".qe-s-chip").forEach(b => {
    b.addEventListener("click", () => {
      selectedSubCat = b.dataset.s;
      const remembered = lastCatAccMap[`${selectedMainCat}::${selectedSubCat}`];
      if (remembered) document.getElementById("qe-acc-sel").value = remembered;
      renderCategoryChips();
      updateQuickSummary();
    });
  });
}

function updateQuickSummary() {
  const acc = document.getElementById("qe-acc-sel")?.value || "現金";
  const toAcc = document.getElementById("qe-to-acc-sel")?.value || "";
  const accPart = currentType === "轉帳" ? `${acc} → ${toAcc}` : acc;
  const cur = editingTxSnapshot?.currency || detectCurrencyByAccount(acc);
  const curEl = document.getElementById("qe-cur-label");
  if (curEl) curEl.textContent = cur;
  document.getElementById("qe-sel-summary").textContent = `${currentType} · ${selectedMainCat} · ${selectedSubCat} · ${accPart}`;
}

async function saveCurrentAsPreset() {
  const amt = parseFloat(calcExpr) || 0;
  const label = document.getElementById("qe-name-input").value.trim() || `${selectedSubCat} ${amt}`;
  const next = [{
    label,
    type: currentType,
    amount: amt,
    mainCat: selectedMainCat,
    subCat: selectedSubCat,
    account: document.getElementById("qe-acc-sel").value,
    name: document.getElementById("qe-name-input").value.trim()
  }, ...getPresetsList()].slice(0, 10);

  if (window.__FINANCE_APP__?.savePresetsCloud) {
    await window.__FINANCE_APP__.savePresetsCloud(next);
  }
  renderPresetsBar();
  window.showToast("已存為雲端常用組合：" + label);
}

async function commitQuickTx(keepOpen) {
  if (/[+\-*/×÷]/.test(calcExpr)) handleCalcKey("=");
  const amt = parseFloat(calcExpr);
  if (isNaN(amt) || amt <= 0) return alert("請先輸入大於 0 的金額");

  const state = window.__FINANCE_APP__.getState();
  const uid = auth.currentUser.uid;
  const now = new Date();
  const acc = document.getElementById("qe-acc-sel").value;
  const toAcc = currentType === "轉帳" ? document.getElementById("qe-to-acc-sel").value : "";
  if (currentType === "轉帳" && (!acc || !toAcc || acc === toAcc)) {
    return alert("請選擇兩個不同的轉出與轉入帳戶");
  }

  const nameVal = document.getElementById("qe-name-input").value.trim() || (currentType === "轉帳" ? `${acc}→${toAcc}` : selectedSubCat);
  const projVal = document.getElementById("qe-proj-sel").value || "";
  const tagsVal = document.getElementById("qe-tags-inp").value.trim() || "";
  const feeVal = parseFloat(document.getElementById("qe-fee-inp").value) || 0;
  const pickedDate = document.getElementById("qe-date-inp").value || formatIsoDate(now);

  selectedIsoDay = pickedDate;
  ledgerViewMode = "day";
  lastCatAccMap[`${selectedMainCat}::${selectedSubCat}`] = acc;
  recentCats = [selectedMainCat, ...recentCats.filter(c => c !== selectedMainCat)].slice(0, 8);
  saveLocalMeta();

  const isShared = state.activeBookId !== "personal";
  let savedTxId = null;

  if (editingTxSnapshot) {
    const origTime = editingTxSnapshot.time || `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    const parsedTs = Date.parse(`${pickedDate.replace(/-/g, "/")} ${origTime}`);
    const payload = {
      ...editingTxSnapshot,
      type: currentType,
      account: acc,
      toAccount: toAcc,
      currency: editingTxSnapshot.currency || detectCurrencyByAccount(acc),
      amount: amt,
      fee: feeVal,
      mainCat: selectedMainCat,
      subCat: selectedSubCat,
      name: nameVal,
      date: pickedDate,
      time: origTime,
      ts: !isNaN(parsedTs) ? parsedTs : (editingTxSnapshot.ts || Date.now()),
      project: projVal,
      tags: tagsVal,
      hasPhoto: pendingPhotoBlob ? true : (pendingPhotoRemoved ? false : !!editingTxSnapshot.hasPhoto),
      updatedAt: now.toISOString()
    };
    delete payload.id;

    if (isShared) await updateDoc(doc(db, "sharedBooks", state.activeBookId, "transactions", editingTxSnapshot.id), payload);
    else await updateDoc(doc(db, "users", uid, "transactions", editingTxSnapshot.id), payload);
    savedTxId = editingTxSnapshot.id;
    editingTxSnapshot = null;
  } else {
    const timeStr = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    const parsedTs = Date.parse(`${pickedDate.replace(/-/g, "/")} ${timeStr}`);
    const payload = {
      type: currentType,
      account: acc,
      toAccount: toAcc,
      currency: detectCurrencyByAccount(acc),
      amount: amt,
      fee: feeVal,
      discount: 0,
      mainCat: selectedMainCat,
      subCat: selectedSubCat,
      name: nameVal,
      merchant: "",
      date: pickedDate,
      time: timeStr,
      ts: !isNaN(parsedTs) ? parsedTs : Date.now(),
      project: projVal,
      tags: tagsVal,
      payerEmail: state.currentUser.email,
      payerLabel: state.currentUser.email,
      hasPhoto: !!pendingPhotoBlob,
      ...(pendingInvoiceNo ? { invoiceNo: pendingInvoiceNo } : {}),
      updatedAt: now.toISOString()
    };

    const newRef = isShared
      ? await addDoc(collection(db, "sharedBooks", state.activeBookId, "transactions"), payload)
      : await addDoc(collection(db, "users", uid, "transactions"), payload);
    savedTxId = newRef.id;
  }

  if (savedTxId) {
    try {
      if (pendingPhotoBlob) { await PhotoDB.put(savedTxId, pendingPhotoBlob); photoUrlCache.delete(savedTxId); }
      else if (pendingPhotoRemoved) { await PhotoDB.del(savedTxId); photoUrlCache.delete(savedTxId); }
    } catch (e) {
      window.showToast("記帳已儲存，但照片存入本機失敗（可能儲存空間不足）", true);
    }
  }
  resetPhotoUI();
  pendingInvoiceNo = "";

  window.showToast(`已儲存 ${currentType} $${amt.toLocaleString()}`);

  if (keepOpen) {
    calcExpr = "";
    document.getElementById("qe-amount-display").textContent = "0";
    document.getElementById("qe-name-input").value = "";
  } else {
    document.getElementById("qe-modal").classList.add("hidden");
  }
}

loadLocalMeta();
injectEnhancedStyles();

// 回到「今天」：切到當月 + 單日檢視 + 選中今天
window.__openQuickSheet = (tx, seed) => openQuickSheet(tx, seed);

// 首頁 = 「記帳」分頁 + 今天的單日明細
function goHome() {
  const ledgerTab = document.querySelector('nav .tabbar-item[data-tab="tab-ledger"]');
  if (ledgerTab && !ledgerTab.classList.contains("active")) ledgerTab.click();
  goToToday();
}

function goToToday() {
  selectedIsoDay = formatIsoDate(new Date());
  ledgerViewMode = "day";
  try { window.__FINANCE_APP__?.jumpToCurrentMonth?.(); } catch (e) {}
  patchLedgerAndBalances();
}

let lastHiddenAt = 0;
let lastTodayStamp = formatIsoDate(new Date());
document.addEventListener("visibilitychange", () => {
  if (document.hidden) { lastHiddenAt = Date.now(); return; }
  const today = formatIsoDate(new Date());
  const awayMs = lastHiddenAt ? Date.now() - lastHiddenAt : 0;
  const sheetOpen = !document.getElementById("qe-modal")?.classList.contains("hidden") && !!document.getElementById("qe-modal");
  // 跨日，或離開超過 10 分鐘再回來 → 自動回到今天
  if (qeBooted && !sheetOpen && (today !== lastTodayStamp || awayMs > 10 * 60 * 1000)) goHome();
  lastTodayStamp = today;
});

function bootQuickEntry() {
  if (qeBooted) return;
  const st = window.__FINANCE_APP__?.getState?.();
  if (!st || !st.currentUser) return;
  qeBooted = true;
  buildQuickEntryUI();
  goHome();
  if (window.__finDataReady) setTimeout(goHome, 0);
}

window.addEventListener("finance:ready", bootQuickEntry);
// 雲端資料（月份清單）載入完成後，再跳到今天，避免一開始月份還沒就緒而停在舊月份
window.addEventListener("finance:dataReady", () => { bootQuickEntry(); goHome(); });
window.addEventListener("finance:render", () => {
  bootQuickEntry();
  patchLedgerAndBalances();
});
bootQuickEntry();