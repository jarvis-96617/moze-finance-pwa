import { getApps } from "https://www.gstatic.com/firebasejs/10.9.0/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/10.9.0/firebase-auth.js";
import {
  getFirestore, doc, getDoc, setDoc, collection, addDoc, updateDoc, deleteDoc,
  query, where, getDocs, writeBatch
} from "https://www.gstatic.com/firebasejs/10.9.0/firebase-firestore.js";

const app = getApps()[0];
const auth = getAuth(app);
const db = getFirestore(app);

const BACKUP_META_KEY = "mozeLastBackupIso";
const BACKUP_INTERVAL_DAYS = 7;

let notifyRules = [];
let pendingDrafts = [];
let stage3Booted = false;

const yieldUI = () => new Promise((r) => setTimeout(r, 16));

function ensurePhotoDbHandle() {
  if (window.__PhotoDB) return window.__PhotoDB;
  let dbp = null;
  const open = () => dbp || (dbp = new Promise((res, rej) => {
    if (!window.indexedDB) return rej(new Error("此裝置不支援本機照片儲存庫"));
    const r = indexedDB.open("financePhotosV1", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("photos");
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
  const run = async (mode, fn) => {
    const database = await open();
    return new Promise((res, rej) => {
      const t = database.transaction("photos", mode);
      const req = fn(t.objectStore("photos"));
      t.oncomplete = () => res(req ? req.result : undefined);
      t.onerror = t.onabort = () => rej(t.error);
    });
  };
  window.__PhotoDB = {
    put: (k, blob) => run("readwrite", st => st.put(blob, k)),
    get: (k) => run("readonly", st => st.get(k)),
    del: (k) => run("readwrite", st => st.delete(k)),
    all: async () => {
      const database = await open();
      return new Promise((res, rej) => {
        const t = database.transaction("photos", "readonly");
        const st = t.objectStore("photos");
        const kr = st.getAllKeys(), vr = st.getAll();
        t.oncomplete = () => res(kr.result.map((k, i) => [k, vr.result[i]]));
        t.onerror = t.onabort = () => rej(t.error);
      });
    }
  };
  return window.__PhotoDB;
}

function bootStage3() {
  if (stage3Booted) return;
  const state = window.__FINANCE_APP__?.getState?.();
  if (state && state.currentUser && document.getElementById("more-open-drafts")) {
    stage3Booted = true;
    initStage3(state.currentUser);
  }
}

window.addEventListener("finance:ready", bootStage3);
window.addEventListener("finance:render", bootStage3);
window.addEventListener("finance:logout", () => {
  pendingDrafts = [];
  stage3Booted = false;
});
bootStage3();

async function initStage3(user) {
  bindMoreButtons();
  injectStage3Modals();
  await loadNotifyRules(user.uid);
  await fetchPendingDrafts(user.uid);
  checkPeriodicBackupReminder();
}

function bindMoreButtons() {
  document.getElementById("more-open-drafts")?.addEventListener("click", async () => {
    if (auth.currentUser) await fetchPendingDrafts(auth.currentUser.uid);
    renderDraftsModal();
    document.getElementById("drafts-modal").classList.remove("hidden");
    if (window.lucide) window.lucide.createIcons();
  });
  document.getElementById("more-open-csv")?.addEventListener("click", () => {
    document.getElementById("csv-modal").classList.remove("hidden");
    if (window.lucide) window.lucide.createIcons();
  });
  document.getElementById("more-open-photos")?.addEventListener("click", openPhotoModal);
  document.getElementById("more-open-invoice")?.addEventListener("click", openInvoiceModal);
  document.getElementById("more-open-wizard")?.addEventListener("click", () => {
    openSettlementWizard();
  });
}

function checkPeriodicBackupReminder() {
  const lastIso = localStorage.getItem(BACKUP_META_KEY);
  const daysPassed = lastIso ? Math.floor((Date.now() - new Date(lastIso).getTime()) / 86400000) : 999;
  if (daysPassed < BACKUP_INTERVAL_DAYS || document.getElementById("backup-reminder-banner")) return;

  const ledgerSec = document.getElementById("tab-ledger");
  if (!ledgerSec) return;

  const banner = document.createElement("div");
  banner.id = "backup-reminder-banner";
  banner.className = "glass-card p-3 border border-emerald-500/30 bg-emerald-500/10 flex items-center justify-between gap-2 text-xs";
  banner.innerHTML = `
    <div>
      <div class="font-bold text-emerald-400">CSV 定期備份提醒</div>
      <div class="text-slate-300">${lastIso ? `距上次匯出已過 ${daysPassed} 天` : "尚未匯出過 CSV 備份"}，可產出存至雲端硬碟。</div>
    </div>
    <div class="flex gap-1.5 shrink-0">
      <button id="btn-do-periodic-backup" class="px-2.5 py-1.5 rounded-xl btn-primary font-bold">立即產出</button>
      <button id="btn-dismiss-backup" class="px-2.5 py-1.5 rounded-xl btn-secondary">稍後</button>
    </div>
  `;
  ledgerSec.insertBefore(banner, ledgerSec.firstChild);

  document.getElementById("btn-do-periodic-backup").addEventListener("click", () => {
    document.getElementById("btn-export-csv")?.click();
    localStorage.setItem(BACKUP_META_KEY, new Date().toISOString());
    banner.remove();
    window.showToast("已產出 CSV，請選擇存入您的雲端硬碟");
  });
  document.getElementById("btn-dismiss-backup").addEventListener("click", () => banner.remove());
}

function injectStage3Modals() {
  if (document.getElementById("drafts-modal")) return;
  const wrap = document.createElement("div");
  wrap.innerHTML = `
  <div id="drafts-modal" role="dialog" aria-modal="true" class="hidden fixed inset-0 z-50 bg-black/60 flex items-end sm:items-center justify-center p-0 sm:p-4">
    <div class="modal-sheet w-full max-w-lg p-5 space-y-3 max-h-[92vh] overflow-y-auto text-xs">
      <div class="flex justify-between items-center border-b pb-2.5">
        <h3 class="text-base font-bold flex items-center gap-1.5"><i data-lucide="bell-ring" class="w-4 h-4 text-amber-400"></i> iOS 捷徑通知草稿箱</h3>
        <button aria-label="關閉視窗" onclick="document.getElementById('drafts-modal').classList.add('hidden')" class="text-slate-400 p-1"><i data-lucide="x" class="w-5 h-5"></i></button>
      </div>
      <div class="p-2.5 rounded-xl bg-amber-500/10 border border-amber-500/20 text-xs text-slate-300">
        收到銀行/LINE Pay 通知後會即時出現在此。點擊草稿可標記<b>關鍵字</b>或<b>卡片帳戶</b>建立自動帶入規則，或直接連結既有紀錄避免重複。
      </div>
      <div id="drafts-list" class="space-y-2.5"></div>
      <div id="draft-editor-box" class="hidden p-3 rounded-2xl bg-slate-800/60 border space-y-2.5"></div>
      <div class="pt-2 border-t space-y-1.5">
        <div class="font-bold text-slate-300">已記憶的自動帶入規則 (<span id="rule-count">0</span>)</div>
        <div id="notify-rules-list" class="space-y-1 max-h-36 overflow-y-auto"></div>
      </div>
    </div>
  </div>

  <div id="csv-modal" role="dialog" aria-modal="true" class="hidden fixed inset-0 z-50 bg-black/60 flex items-end sm:items-center justify-center p-0 sm:p-4">
    <div class="modal-sheet w-full max-w-lg p-5 space-y-3 max-h-[92vh] overflow-y-auto text-xs">
      <div class="flex justify-between items-center border-b pb-2.5">
        <h3 class="text-base font-bold flex items-center gap-1.5"><i data-lucide="file-spreadsheet" class="w-4 h-4 text-emerald-400"></i> CSV 轉移與備份</h3>
        <button aria-label="關閉視窗" onclick="document.getElementById('csv-modal').classList.add('hidden')" class="text-slate-400 p-1"><i data-lucide="x" class="w-5 h-5"></i></button>
      </div>

      <div class="p-3 rounded-2xl bg-slate-800/50 border space-y-2">
        <div class="font-bold text-emerald-400">一、匯出標準 16 欄位 CSV 與範本</div>
        <p class="text-slate-400">產出標準 16 欄位 UTF-8 CSV（僅文字，不含照片），匯出時可選「存到本機」或「分享／寄信」，也可先下載範本查看格式。</p>
        <div class="grid grid-cols-2 gap-2">
          <button id="btn-export-csv" class="w-full py-2.5 rounded-xl btn-secondary font-bold">下載 CSV 備份</button>
          <button id="btn-download-csv-template" class="w-full py-2.5 rounded-xl btn-secondary font-bold">下載 CSV 範本</button>
        </div>
      </div>

      <div class="p-3 rounded-2xl bg-slate-800/50 border space-y-2.5">
        <div class="font-bold text-cyan-400">二、匯入歷史 CSV</div>
        <p class="text-slate-400">支援 UTF-8 / Big5 編碼與 16 欄位解析，自動略過重複紀錄並可依紀錄計算各帳戶餘額。</p>
        <input type="file" id="inp-moze-csv" accept=".csv,text/csv" class="w-full p-2">
        <div class="flex flex-col gap-1.5">
          <label class="flex items-center gap-2"><input type="checkbox" id="chk-csv-import-tx" checked> <span>寫入全部交易明細至 Firestore（自動略過重複）</span></label>
          <label class="flex items-center gap-2"><input type="checkbox" id="chk-csv-auto-cat" checked> <span>自動建立 CSV 中尚未存在的主類別與子類別</span></label>
          <label class="flex items-center gap-2"><input type="checkbox" id="chk-csv-recalc-bal" checked> <span>依全部紀錄加總（含初始金額）更新當月帳戶餘額</span></label>
        </div>
        <div id="csv-preview-box" class="hidden p-2.5 rounded-xl bg-slate-900/60 border space-y-1.5"></div>
        <div id="csv-progress-wrap" class="hidden p-2.5 rounded-xl bg-slate-900/60 border space-y-1.5">
          <div class="flex justify-between text-xs font-bold">
            <span id="csv-progress-label" class="text-cyan-400">準備匯入...</span>
            <span id="csv-progress-pct" class="text-slate-300">0%</span>
          </div>
          <div class="w-full h-2.5 rounded-full bg-slate-700/60 overflow-hidden">
            <div id="csv-progress-bar" class="h-full rounded-full transition-all duration-150" style="width:0%;background:linear-gradient(90deg,#528580,#5b8291)"></div>
          </div>
        </div>
        <button id="btn-run-csv-import" disabled class="w-full py-2.5 rounded-xl btn-primary font-bold disabled:opacity-40">請先選擇 CSV 檔案</button>
      </div>
    </div>
  </div>

  <div id="wizard-modal" role="dialog" aria-modal="true" class="hidden fixed inset-0 z-50 bg-black/60 flex items-end sm:items-center justify-center p-0 sm:p-4">
    <div class="modal-sheet w-full max-w-lg p-5 space-y-3 max-h-[92vh] overflow-y-auto text-xs">
      <div class="flex justify-between items-center border-b pb-2.5">
        <h3 class="text-base font-bold flex items-center gap-1.5"><i data-lucide="clipboard-check" class="w-4 h-4 text-purple-400"></i> 每月薪資與資產確認精靈</h3>
        <button aria-label="關閉視窗" onclick="document.getElementById('wizard-modal').classList.add('hidden')" class="text-slate-400 p-1"><i data-lucide="x" class="w-5 h-5"></i></button>
      </div>
      <div id="wizard-body" class="space-y-3"></div>
    </div>
  </div>
  `;
  document.body.appendChild(wrap);
  bindCsvEvents();
}

async function setCsvProgress(pct, labelText) {
  const wrap = document.getElementById("csv-progress-wrap");
  const bar = document.getElementById("csv-progress-bar");
  const pctEl = document.getElementById("csv-progress-pct");
  const lblEl = document.getElementById("csv-progress-label");
  if (!wrap) return;
  wrap.classList.remove("hidden");
  const clamped = Math.max(0, Math.min(100, Math.round(pct)));
  if (bar) bar.style.width = `${clamped}%`;
  if (pctEl) pctEl.textContent = `${clamped}%`;
  if (lblEl && labelText) lblEl.textContent = labelText;
  await yieldUI();
}

function buildTxFingerprint(item) {
  return [
    String(item.date || "").replace(/\//g, "-").trim(),
    String(item.time || "").trim(),
    String(item.account || "").trim(),
    String(item.type || "").trim(),
    String(Math.abs(Number(item.amount || 0))),
    String(item.name || "").trim()
  ].join("|");
}

async function loadNotifyRules(uid) {
  try {
    const snap = await getDoc(doc(db, "users", uid, "settings", "preferences"));
    if (snap.exists() && Array.isArray(snap.data().notifyRules)) {
      notifyRules = snap.data().notifyRules;
    }
  } catch (e) {}
}

async function saveNotifyRules(uid) {
  await setDoc(doc(db, "users", uid, "settings", "preferences"), { notifyRules }, { merge: true });
}

function syncDraftBadgesUI() {
  const badge = document.getElementById("more-draft-badge");
  const dot = document.getElementById("nav-draft-dot");
  if (badge) {
    badge.textContent = String(pendingDrafts.length);
    badge.classList.toggle("hidden", pendingDrafts.length === 0);
  }
  if (dot) dot.classList.toggle("hidden", pendingDrafts.length === 0);
}

async function fetchPendingDrafts(uid) {
  try {
    const q = query(collection(db, "users", uid, "drafts"), where("status", "==", "pending"));
    const snap = await getDocs(q);
    pendingDrafts = snap.docs.map(d => ({ id: d.id, ...d.data() }))
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
    syncDraftBadgesUI();
  } catch (e) {}
}

function matchDraftRule(rawText) {
  let matchedRule = null;
  let matchedAccRule = null;
  for (const r of notifyRules) {
    if (r.keyword && rawText.includes(r.keyword)) matchedRule = r;
    if (r.accountMatch && rawText.includes(r.accountMatch)) matchedAccRule = r;
  }
  return {
    account: matchedAccRule?.targetAccount || matchedRule?.targetAccount || "現金",
    mainCat: matchedRule?.mainCat || "飲食",
    subCat: matchedRule?.subCat || "午餐",
    name: matchedRule?.name || matchedRule?.keyword || "",
    keyword: matchedRule?.keyword || "",
    accountMatch: matchedAccRule?.accountMatch || ""
  };
}

function renderDraftsModal() {
  const listEl = document.getElementById("drafts-list");
  document.getElementById("draft-editor-box").classList.add("hidden");
  syncDraftBadgesUI();

  if (!pendingDrafts.length) {
    listEl.innerHTML = `<div class="text-center text-slate-400 py-5">目前沒有待處理的 iOS 捷徑通知草稿</div>`;
  } else {
    listEl.innerHTML = pendingDrafts.map(d => {
      const sug = matchDraftRule(d.rawText || "");
      return `
      <div class="p-2.5 rounded-2xl bg-slate-800/50 border space-y-1.5">
        <div class="flex justify-between items-start gap-2">
          <div class="font-medium text-slate-200 leading-relaxed">${escHtml(d.rawText)}</div>
          <span class="font-extrabold text-amber-400 shrink-0">NT$ ${Number(d.parsedAmount || 0).toLocaleString()}</span>
        </div>
        <div class="text-xs text-slate-400 flex flex-wrap justify-between items-center gap-1">
          <span>${escHtml(d.parsedDate || "")} ${escHtml(d.parsedTime || "")} · 帶入：${escHtml(sug.account)} / ${escHtml(sug.mainCat)}-${escHtml(sug.subCat)}</span>
          <div class="flex gap-1.5">
            <button data-did="${d.id}" class="btn-edit-draft px-2.5 py-1 rounded btn-primary font-semibold">標記/入帳</button>
            <button data-did="${d.id}" class="btn-del-draft px-2.5 py-1 rounded btn-secondary text-rose-400">刪除</button>
          </div>
        </div>
      </div>`;
    }).join("");

    listEl.querySelectorAll(".btn-edit-draft").forEach(b => b.addEventListener("click", () => openDraftEditor(b.dataset.did)));
    listEl.querySelectorAll(".btn-del-draft").forEach(b => b.addEventListener("click", async () => {
      const did = b.dataset.did;
      await deleteDoc(doc(db, "users", auth.currentUser.uid, "drafts", did));
      pendingDrafts = pendingDrafts.filter(x => x.id !== did);
      renderDraftsModal();
      window.showToast("已刪除草稿");
    }));
  }

  document.getElementById("rule-count").textContent = String(notifyRules.length);
  const rList = document.getElementById("notify-rules-list");
  rList.innerHTML = notifyRules.map((r, idx) => `
    <div class="flex justify-between items-center py-1 px-2 rounded bg-slate-800/40 text-xs">
      <span>關鍵字: <b>${escHtml(r.keyword || "無")}</b> | 卡片字樣: <b>${escHtml(r.accountMatch || "無")}</b> → ${escHtml(r.targetAccount)} (${escHtml(r.mainCat)}/${escHtml(r.subCat)})</span>
      <button data-ridx="${idx}" class="btn-del-rule text-rose-400">移除</button>
    </div>`).join("") || `<div class="text-slate-400">尚無規則，點擊上方草稿「標記/入帳」後會自動記住。</div>`;

  rList.querySelectorAll(".btn-del-rule").forEach(b => b.addEventListener("click", async () => {
    notifyRules.splice(parseInt(b.dataset.ridx, 10), 1);
    await saveNotifyRules(auth.currentUser.uid); renderDraftsModal();
  }));
}

function getLatestSortedTxForDrafts(state) {
  const isShared = state.activeBookId && state.activeBookId !== "personal";
  const raw = Array.isArray(isShared ? state.sharedTx : state.personalTx) ? (isShared ? state.sharedTx : state.personalTx) : [];
  return raw.slice().sort((a, b) => {
    const ta = typeof a.ts === "number" ? a.ts : (Date.parse(`${String(a.date || "").replace(/-/g, "/")} ${a.time || "00:00"}`) || 0);
    const tb = typeof b.ts === "number" ? b.ts : (Date.parse(`${String(b.date || "").replace(/-/g, "/")} ${b.time || "00:00"}`) || 0);
    return tb - ta;
  });
}

function openDraftEditor(draftId) {
  const draft = pendingDrafts.find(d => d.id === draftId);
  if (!draft) return;
  const state = window.__FINANCE_APP__?.getState?.() || {};
  const sug = matchDraftRule(draft.rawText || "");
  const accs = (state.globalData?.assets?.accounts || []).map(a => a.name);
  if (!accs.includes("現金")) accs.unshift("現金");
  const mains = Object.keys(state.categories || {});
  const candidates = getLatestSortedTxForDrafts(state).slice(0, 60);

  const box = document.getElementById("draft-editor-box");
  box.classList.remove("hidden");
  box.innerHTML = `
    <div class="font-bold text-cyan-400">標記通知文字並確認入帳</div>
    <div class="p-2 rounded-xl bg-slate-900/60 border text-slate-100 select-text leading-relaxed">${escHtml(draft.rawText)}</div>
    <div class="flex gap-1.5">
      <button id="btn-pick-kw" class="px-2.5 py-1.5 rounded-lg btn-secondary">反白設為「關鍵字」</button>
      <button id="btn-pick-acc" class="px-2.5 py-1.5 rounded-lg btn-secondary">反白設為「帳戶辨識」</button>
    </div>
    <div class="grid grid-cols-2 gap-2">
      <div><span class="text-slate-400">關鍵字</span><input type="text" id="ed-kw" value="${escHtml(sug.keyword)}" class="w-full p-1.5 mt-0.5"></div>
      <div><span class="text-slate-400">帳戶辨識字</span><input type="text" id="ed-acc-match" value="${escHtml(sug.accountMatch)}" class="w-full p-1.5 mt-0.5"></div>
    </div>
    <div class="grid grid-cols-3 gap-2">
      <div><span class="text-slate-400">金額</span><input type="number" inputmode="decimal" id="ed-amt" value="${draft.parsedAmount || 0}" class="w-full p-1.5 mt-0.5 font-bold"></div>
      <div><span class="text-slate-400">對應帳戶</span><select id="ed-acc" class="w-full p-1.5 mt-0.5">${accs.map(a => `<option value="${escHtml(a)}" ${a === sug.account ? "selected" : ""}>${escHtml(a)}</option>`).join("")}</select></div>
      <div><span class="text-slate-400">名稱</span><input type="text" id="ed-name" value="${escHtml(sug.name)}" class="w-full p-1.5 mt-0.5"></div>
    </div>
    <div class="grid grid-cols-2 gap-2">
      <div><span class="text-slate-400">主類別</span><select id="ed-main" class="w-full p-1.5 mt-0.5">${mains.map(m => `<option value="${escHtml(m)}" ${m === sug.mainCat ? "selected" : ""}>${escHtml(m)}</option>`).join("")}</select></div>
      <div><span class="text-slate-400">子類別</span><select id="ed-sub" class="w-full p-1.5 mt-0.5"></select></div>
    </div>
    <button id="btn-confirm-draft-tx" class="w-full py-2.5 rounded-xl btn-primary font-bold">確認新增記帳並記憶規則</button>
    <div class="pt-2 border-t space-y-1.5">
      <div class="text-slate-400">已手動記過？連結既有紀錄消除草稿（最新 ${candidates.length} 筆）：</div>
      <div class="flex gap-1.5">
        <select id="ed-link-tx" class="flex-1 p-1.5">
          <option value="">選擇既有紀錄...</option>
          ${candidates.map(c => `<option value="${escHtml(c.id)}">${escHtml(c.date)} · ${escHtml(c.name || c.subCat)} · $${Math.abs(Number(c.amount || 0)).toLocaleString()} (${escHtml(c.account)})</option>`).join("")}
        </select>
        <button id="btn-link-draft-tx" class="px-3 py-1.5 rounded-xl btn-secondary font-semibold">連結消除</button>
      </div>
    </div>
  `;

  const mainSel = document.getElementById("ed-main");
  const subSel = document.getElementById("ed-sub");
  const syncSubs = () => {
    const list = (state.categories || {})[mainSel.value] || ["一般"];
    subSel.innerHTML = list.map(s => `<option value="${escHtml(s)}" ${s === sug.subCat ? "selected" : ""}>${escHtml(s)}</option>`).join("");
  };
  mainSel.onchange = syncSubs; syncSubs();

  const grabSelection = () => window.getSelection()?.toString()?.trim() || "";
  document.getElementById("btn-pick-kw").onclick = () => {
    const sel = grabSelection();
    if (!sel) return alert("請先反白選取通知裡的關鍵字");
    document.getElementById("ed-kw").value = sel;
    if (!document.getElementById("ed-name").value) document.getElementById("ed-name").value = sel;
  };
  document.getElementById("btn-pick-acc").onclick = () => {
    const sel = grabSelection();
    if (!sel) return alert("請先反白選取通知裡的銀行或卡號");
    document.getElementById("ed-acc-match").value = sel;
  };

  document.getElementById("btn-confirm-draft-tx").onclick = async () => {
    const uid = auth.currentUser.uid;
    const kw = document.getElementById("ed-kw").value.trim();
    const accMatch = document.getElementById("ed-acc-match").value.trim();
    const targetAccount = document.getElementById("ed-acc").value;
    const mainCat = mainSel.value; const subCat = subSel.value;
    const name = document.getElementById("ed-name").value.trim() || kw || subCat;
    const amount = parseFloat(document.getElementById("ed-amt").value) || 0;
    const now = new Date();
    const isoDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;

    const txPayload = {
      type: "支出", account: targetAccount, currency: "TWD", amount, fee: 0, discount: 0,
      mainCat, subCat, name, merchant: kw,
      date: draft.parsedDate || isoDate,
      time: draft.parsedTime || "12:00", ts: Date.now(),
      note: "由 iOS 捷徑通知草稿轉入", updatedAt: now.toISOString()
    };
    const txRef = await addDoc(collection(db, "users", uid, "transactions"), txPayload);
    window.__FINANCE_APP__?.upsertLocalTx?.({ id: txRef.id, ...txPayload }, "personal");

    if (kw || accMatch) {
      notifyRules = notifyRules.filter(r => !(r.keyword === kw && r.accountMatch === accMatch));
      notifyRules.unshift({ keyword: kw, accountMatch: accMatch, targetAccount, mainCat, subCat, name });
      await saveNotifyRules(uid);
    }
    await updateDoc(doc(db, "users", uid, "drafts", draft.id), { status: "confirmed", linkedTxId: txRef.id });
    pendingDrafts = pendingDrafts.filter(x => x.id !== draft.id);
    renderDraftsModal(); window.showToast("已確認入帳並記憶規則");
  };

  document.getElementById("btn-link-draft-tx").onclick = async () => {
    const linkedId = document.getElementById("ed-link-tx").value;
    if (!linkedId) return alert("請先選擇要連結的既有紀錄");
    await updateDoc(doc(db, "users", auth.currentUser.uid, "drafts", draft.id), { status: "linked", linkedTxId: linkedId });
    pendingDrafts = pendingDrafts.filter(x => x.id !== draft.id);
    renderDraftsModal(); window.showToast("已連結既有紀錄並消除草稿");
  };
}

function openCsvExportChoice(blob, filename, noteText = "CSV 只包含文字資料，不含記帳照片（照片僅存在各自裝置本機）。", markBackup = true) {
  openExportChoice(blob, filename, {
    title: "匯出 CSV 檔案",
    note: noteText,
    mime: "text/csv",
    onDone: markBackup ? () => localStorage.setItem(BACKUP_META_KEY, new Date().toISOString()) : null
  });
}

function openExportChoice(blob, filename, opt = {}) {
  document.getElementById("csv-export-choice")?.remove();
  const markDone = () => { try { opt.onDone && opt.onDone(); } catch (e) {} };
  const downloadIt = () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  };
  const wrap = document.createElement("div");
  wrap.id = "csv-export-choice";
  wrap.setAttribute("role", "dialog");
  wrap.setAttribute("aria-modal", "true");
  wrap.className = "fixed inset-0 bg-black/60 flex items-end sm:items-center justify-center p-0 sm:p-4";
  wrap.style.zIndex = "80";
  wrap.innerHTML = `
    <div class="modal-sheet w-full max-w-md p-4 space-y-2.5 text-sm">
      <div class="font-bold text-base">${window.esc(opt.title || "匯出")}</div>
      <p class="text-xs text-slate-400">${window.esc(opt.note || "")}</p>
      <button id="csvx-save" class="w-full py-3 rounded-2xl btn-primary font-bold">儲存到本機（下載）</button>
      <button id="csvx-share" class="w-full py-3 rounded-2xl btn-secondary font-bold">分享／寄信（可選 Mail、檔案、雲端硬碟）</button>
      <button id="csvx-cancel" class="w-full py-2 text-slate-400 font-semibold">取消</button>
    </div>`;
  document.body.appendChild(wrap);
  const close = () => wrap.remove();
  wrap.addEventListener("click", (e) => { if (e.target === wrap) close(); });
  wrap.querySelector("#csvx-cancel").onclick = close;
  wrap.querySelector("#csvx-save").onclick = () => {
    downloadIt(); markDone(); close();
    window.showToast("已下載到本機");
  };
  wrap.querySelector("#csvx-share").onclick = async () => {
    const file = new File([blob], filename, { type: opt.mime || blob.type || "application/octet-stream" });
    try {
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: filename, text: opt.title || filename });
        markDone(); close(); window.showToast("已開啟分享選單");
      } else {
        downloadIt(); markDone(); close();
        window.location.href = `mailto:?subject=${encodeURIComponent("記帳備份 " + filename)}&body=${encodeURIComponent("請附上剛下載的檔案：" + filename)}`;
      }
    } catch (err) {
      if (err && err.name === "AbortError") return;
      window.showToast("分享失敗，請改用「儲存到本機」", true);
    }
  };
}

const CSV_HEADERS = ["帳戶", "幣種", "記錄類型", "主類別", "子類別", "金額", "手續費", "折扣", "名稱", "商家", "日期", "時間", "專案", "描述", "標籤", "對象"];

function toCsvLine(cols) {
  return cols.map(v => `"${String(v ?? "").replace(/"/g, '""')}"`).join(",");
}

let parsedCsvRecords = [];
function bindCsvEvents() {
  document.getElementById("btn-export-csv").addEventListener("click", async () => {
    await window.__FINANCE_APP__?.ensureAllTxLoaded?.(false);
    const state = window.__FINANCE_APP__.getState();
    const list = state.activeBookId === "personal" ? state.personalTx : state.sharedTx;
    const rows = [CSV_HEADERS.join(",")];
    list.forEach(tx => {
      const isNeg = (tx.type === "支出" || tx.type === "轉出" || tx.type === "應付款項");
      const signedAmt = isNeg ? -Math.abs(Number(tx.amount || 0)) : Math.abs(Number(tx.amount || 0));
      rows.push(toCsvLine([
        tx.account || "", tx.currency || "TWD", tx.type || "支出", tx.mainCat || "", tx.subCat || "", signedAmt,
        tx.fee || 0, tx.discount || 0, tx.name || "", tx.merchant || "", tx.date || "", tx.time || "09:00",
        tx.project || "", tx.note || "", tx.tags || "", tx.counterparty || ""
      ]));
    });
    const blob = new Blob(["\uFEFF" + rows.join("\n")], { type: "text/csv;charset=utf-8;" });
    openCsvExportChoice(blob, `記帳備份_${new Date().toISOString().slice(0, 10)}.csv`);
  });

  document.getElementById("btn-download-csv-template").addEventListener("click", () => {
    const todayStr = new Date().toISOString().slice(0, 10);
    const sampleRows = [
      CSV_HEADERS.join(","),
      toCsvLine(["現金", "TWD", "支出", "飲食", "午餐", -120, 0, 0, "排骨便當", "自助餐", todayStr, "12:15", "", "範例支出列", "#午餐", ""]),
      toCsvLine(["常用銀行帳戶", "TWD", "收入", "其他", "薪水", 45000, 0, 0, "本月薪資", "", todayStr, "09:00", "", "範例收入列", "", ""])
    ];
    const blob = new Blob(["\uFEFF" + sampleRows.join("\n")], { type: "text/csv;charset=utf-8;" });
    openCsvExportChoice(
      blob,
      "記帳匯入範本.csv",
      "內含 16 欄位表頭與 2 筆範例列（支出為負數、收入為正數），填妥後即可在下方「匯入歷史 CSV」上傳。",
      false
    );
  });

  document.getElementById("inp-moze-csv").addEventListener("change", async (e) => {
    const file = e.target.files[0]; if (!file) return;
    document.getElementById("csv-progress-wrap")?.classList.add("hidden");
    const buf = await file.arrayBuffer();
    let text = new TextDecoder("utf-8").decode(buf);
    if (!text.includes("帳戶")) { try { text = new TextDecoder("big5").decode(buf); } catch (err) {} }
    const rows = parseCsvRows(text);
    const h = rows[0] || [];
    const idx = {
      acc: h.indexOf("帳戶"), cur: h.indexOf("幣種"), type: h.indexOf("記錄類型"),
      main: h.indexOf("主類別"), sub: h.indexOf("子類別"), amt: h.indexOf("金額"),
      fee: h.indexOf("手續費"), disc: h.indexOf("折扣"), name: h.indexOf("名稱"),
      merch: h.indexOf("商家"), date: h.indexOf("日期"), time: h.indexOf("時間"),
      proj: h.indexOf("專案"), note: h.indexOf("描述"), tags: h.indexOf("標籤"), obj: h.indexOf("對象")
    };
    if (idx.acc < 0 || idx.amt < 0) return alert("找不到 CSV 的「帳戶」或「金額」欄位，可先下載 CSV 範本參考");

    parsedCsvRecords = [];
    const accBalances = {};
    for (let i = 1; i < rows.length; i++) {
      const r = rows[i]; if (!r[idx.acc]) continue;
      const amt = parseFloat(r[idx.amt]) || 0;
      const fee = idx.fee >= 0 ? (parseFloat(r[idx.fee]) || 0) : 0;
      const disc = idx.disc >= 0 ? (parseFloat(r[idx.disc]) || 0) : 0;
      const rawDate = idx.date >= 0 ? (r[idx.date] || "").trim() : "";
      const dParts = rawDate.replace(/\//g, "-").split("-");
      const dateStr = dParts.length === 3 ? `${dParts[0]}-${dParts[1].padStart(2, "0")}-${dParts[2].padStart(2, "0")}` : rawDate;
      const timeStr = idx.time >= 0 ? (r[idx.time] || "").trim() : "09:00";
      const parsedTs = Date.parse(`${dateStr.replace(/-/g, "/")} ${timeStr}`) || Date.now();
      parsedCsvRecords.push({
        account: r[idx.acc].trim(), currency: (idx.cur >= 0 && r[idx.cur]) ? r[idx.cur].trim() : "TWD",
        type: (idx.type >= 0 && r[idx.type]) ? r[idx.type].trim() : "支出",
        mainCat: idx.main >= 0 ? (r[idx.main] || "").trim() : "其他",
        subCat: idx.sub >= 0 ? (r[idx.sub] || "").trim() : "一般",
        amount: Math.abs(amt), fee, discount: disc,
        name: idx.name >= 0 ? (r[idx.name] || "").trim() : "",
        merchant: idx.merch >= 0 ? (r[idx.merch] || "").trim() : "",
        date: dateStr, time: timeStr, ts: parsedTs,
        project: idx.proj >= 0 ? (r[idx.proj] || "").trim() : "",
        note: idx.note >= 0 ? (r[idx.note] || "").trim() : "",
        tags: idx.tags >= 0 ? (r[idx.tags] || "").trim() : "",
        counterparty: idx.obj >= 0 ? (r[idx.obj] || "").trim() : ""
      });
      accBalances[r[idx.acc].trim()] = (accBalances[r[idx.acc].trim()] || 0) + amt + fee + disc;
    }

    const box = document.getElementById("csv-preview-box");
    box.classList.remove("hidden");
    box.innerHTML = `<div class="font-bold">解析完成：共 ${parsedCsvRecords.length} 筆，涵蓋 ${Object.keys(accBalances).length} 個帳戶</div><div class="max-h-28 overflow-y-auto text-xs text-slate-400 space-y-0.5">${Object.entries(accBalances).map(([k, v]) => `<div>• ${escHtml(k)}：累計 <b>${Math.round(v).toLocaleString()}</b></div>`).join("")}</div>`;
    const btn = document.getElementById("btn-run-csv-import");
    btn.disabled = parsedCsvRecords.length === 0;
    btn.textContent = `開始匯入全部 (${parsedCsvRecords.length} 筆)`;
    btn.dataset.balances = JSON.stringify(accBalances);
  });

  document.getElementById("btn-run-csv-import").addEventListener("click", async () => {
    if (!parsedCsvRecords.length) return;
    const btn = document.getElementById("btn-run-csv-import");
    btn.disabled = true;
    btn.textContent = "準備匯入...";
    try {
      await setCsvProgress(3, "正在讀取雲端既有紀錄（資料量較大時約需數秒）...");
      const uid = auth.currentUser.uid;
      await window.__FINANCE_APP__?.ensureAllTxLoaded?.(false);
      const state = window.__FINANCE_APP__.getState();
      const accBalances = JSON.parse(btn.dataset.balances || "{}");

      if (document.getElementById("chk-csv-auto-cat").checked) {
        await setCsvProgress(10, "正在同步主類別與子類別...");
        const cats = state.categories;
        parsedCsvRecords.forEach(r => {
          if (r.type === "初始金額" || r.type === "餘額調整") return;
          if (r.mainCat) {
            if (!cats[r.mainCat]) cats[r.mainCat] = [];
            if (r.subCat && !cats[r.mainCat].includes(r.subCat)) cats[r.mainCat].push(r.subCat);
          }
        });
        await setDoc(doc(db, "users", uid, "settings", "preferences"), { categories: cats }, { merge: true });
      }

      let addedCount = 0, skippedCount = 0;
      if (document.getElementById("chk-csv-import-tx").checked) {
        await setCsvProgress(15, "正在建立重複比對索引...");
        const existingKeys = new Set();
        const existingList = state.personalTx || [];
        for (let i = 0; i < existingList.length; i++) {
          existingKeys.add(buildTxFingerprint(existingList[i]));
          if (i % 2500 === 2499) await yieldUI();
        }

        const txToWrite = [];
        for (let i = 0; i < parsedCsvRecords.length; i++) {
          const r = parsedCsvRecords[i];
          if (r.type !== "初始金額") {
            const fp = buildTxFingerprint(r);
            if (existingKeys.has(fp)) {
              skippedCount += 1;
            } else {
              existingKeys.add(fp);
              txToWrite.push({ ...r, importKey: fp, updatedAt: new Date().toISOString() });
            }
          }
          if (i % 2500 === 2499) {
            const scanPct = 15 + ((i + 1) / parsedCsvRecords.length) * 10;
            await setCsvProgress(scanPct, `正在比對重複紀錄（${i + 1} / ${parsedCsvRecords.length}）...`);
          }
        }

        const total = txToWrite.length;
        if (total === 0) {
          await setCsvProgress(92, `比對完成：已略過全部 ${skippedCount} 筆重複紀錄`);
        } else {
          for (let i = 0; i < total; i += 400) {
            const chunk = txToWrite.slice(i, i + 400);
            const doneSoFar = Math.min(i + chunk.length, total);
            const pct = 25 + (doneSoFar / total) * 65;
            btn.textContent = `匯入中 (${doneSoFar} / ${total})...`;
            await setCsvProgress(pct, `正在寫入明細（${doneSoFar} / ${total} 筆，已略過 ${skippedCount} 筆）`);
            const batch = writeBatch(db);
            chunk.forEach(item => {
              const newDocRef = doc(collection(db, "users", uid, "transactions"));
              batch.set(newDocRef, item);
              window.__FINANCE_APP__?.upsertLocalTx?.({ id: newDocRef.id, ...item }, "personal");
            });
            await batch.commit();
            addedCount += chunk.length;
          }
        }
      }

      if (document.getElementById("chk-csv-recalc-bal").checked && state.globalData?.assets?.accounts) {
        await setCsvProgress(95, "正在更新當月帳戶餘額...");
        const mIdx = parseInt(document.getElementById("select-month").value || "0", 10);
        state.globalData.assets.accounts.forEach(acc => {
          if (accBalances[acc.name] !== undefined) acc.values[mIdx] = Math.round(accBalances[acc.name]);
        });
        await setDoc(doc(db, "users", uid, "overview", "latest"), state.globalData, { merge: true });
      }

      let monthsAdded = 0;
      try {
        await setCsvProgress(97, "正在依明細日期補齊月份清單...");
        monthsAdded = (await window.__FINANCE_APP__?.syncMonthsWithTransactions?.()) || 0;
      } catch (monthErr) { console.warn("補齊月份失敗", monthErr); }
      const monthMsg = monthsAdded ? `，並補上 ${monthsAdded} 個月份` : "";
      await setCsvProgress(100, `匯入完成：新增 ${addedCount} 筆，略過重複 ${skippedCount} 筆${monthMsg}`);
      window.__FINANCE_APP__.refreshView();
      setTimeout(() => document.getElementById("csv-modal").classList.add("hidden"), 600);
      window.showToast(`匯入完成：新增 ${addedCount} 筆，略過重複 ${skippedCount} 筆${monthMsg}`);
    } catch (err) {
      await setCsvProgress(0, "匯入發生錯誤：" + (err?.message || err));
      window.showToast("匯入失敗：" + (err?.message || "請檢查網路或額度後再試"), true);
    } finally {
      btn.disabled = false;
      btn.textContent = `開始匯入全部 (${parsedCsvRecords.length} 筆)`;
    }
  });
}

function parseCsvRows(text) {
  text = text.replace(/^\uFEFF/, "");
  const rows = []; let row = [], cur = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true; else if (c === ",") { row.push(cur); cur = ""; }
    else if (c === "\n") { row.push(cur); rows.push(row); row = []; cur = ""; } else if (c !== "\r") cur += c;
  }
  if (cur.length || row.length) { row.push(cur); rows.push(row); }
  return rows;
}

function openSettlementWizard() {
  const state = window.__FINANCE_APP__.getState();
  const sel = document.getElementById("select-month");
  const mIdx = parseInt(sel.value || "0", 10);
  const monthStr = sel.options[sel.selectedIndex]?.text || "當月";
  const s = state.globalData?.salary || {};
  const accs = state.globalData?.assets?.accounts || [];

  const bankAccs = accs.filter(a => a.category === "銀行" || a.category === "現金").map(a => a.name);
  const defaultSalAcc = bankAccs.find(n => n.includes("薪轉")) || bankAccs[0] || "常用銀行帳戶";
  const mortTarget = accs.find(a => a.name === "彰化銀行(房貸)")?.name || accs.find(a => a.name.includes("房貸"))?.name || "";
  const fundTarget = accs.find(a => a.name === "國泰嚕哪基金")?.name || accs.find(a => a.name.includes("寵物") || a.name.includes("基金"))?.name || "";

  const totalSal = Math.round(s.totalSalary?.[mIdx] || 0);
  const mort = Math.round(s.mortgage?.[mIdx] || 0);
  const luna = Math.round(s.luna?.[mIdx] || 0);
  const inv = Math.round(s.investment?.[mIdx] || s.investCost?.[mIdx] || 0);

  document.getElementById("wizard-body").innerHTML = `
    <div class="p-3 rounded-2xl bg-purple-500/10 border border-purple-500/20 space-y-1.5">
      <div class="font-bold text-purple-400">步驟 1：確認 ${escHtml(monthStr)} 薪資入帳與固定轉帳</div>
      <div>• 實發總薪資：<b>NT$ ${totalSal.toLocaleString()}</b></div>
      <div>• 房貸固定扣款：<b>NT$ ${mort.toLocaleString()}</b>${mortTarget ? `（轉入：${escHtml(mortTarget)}）` : ""}</div>
      <div>• 專用基金提撥：<b>NT$ ${luna.toLocaleString()}</b>${fundTarget ? `（轉入：${escHtml(fundTarget)}）` : ""}</div>
      <div>• 投資預算/成本：<b>NT$ ${inv.toLocaleString()}</b></div>
      <div class="grid grid-cols-2 gap-2 pt-1">
        <div><span class="text-slate-400">薪資入帳帳戶</span><input type="text" id="wiz-sal-acc" value="${escHtml(defaultSalAcc)}" class="w-full p-1.5 mt-0.5"></div>
        <div class="flex items-end"><label class="flex items-center gap-1.5 pb-1.5"><input type="checkbox" id="wiz-gen-tx" checked> <span>產生本月固定流水（防重複）</span></label></div>
      </div>
    </div>
    <button id="btn-run-wizard" class="w-full py-3 rounded-2xl btn-primary font-bold">確認完成 ${escHtml(monthStr)} 月結</button>
  `;
  document.getElementById("wizard-modal").classList.remove("hidden");

  document.getElementById("btn-run-wizard").onclick = async () => {
    const uid = auth.currentUser.uid;
    const salAcc = document.getElementById("wiz-sal-acc").value.trim() || defaultSalAcc;
    const genTx = document.getElementById("wiz-gen-tx").checked;
    const now = new Date();
    const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const marker = `[月結:${monthStr}]`;

    if (genTx) {
      const exists = (state.personalTx || []).some(t => String(t.note || "").includes(marker));
      if (!exists) {
        const items = [];
        if (totalSal > 0) items.push({ type: "收入", account: salAcc, currency: "TWD", amount: totalSal, mainCat: "其他", subCat: "薪水", name: `${monthStr} 實發薪資`, note: marker, date: todayStr, time: "09:00", ts: Date.now(), updatedAt: now.toISOString() });
        if (mort > 0 && mortTarget) items.push({ type: "轉帳", account: salAcc, toAccount: mortTarget, currency: "TWD", amount: mort, mainCat: "家居", subCat: "房租/房貸", name: `${monthStr} 房貸轉帳`, note: marker, date: todayStr, time: "09:05", ts: Date.now() + 1, updatedAt: now.toISOString() });
        if (luna > 0 && fundTarget) {
          const petCat = state.categories?.["貓咪"] ? "貓咪" : (state.categories?.["寵物"] ? "寵物" : "其他");
          const petSub = state.categories?.[petCat]?.[0] || "專用基金";
          items.push({ type: "轉帳", account: salAcc, toAccount: fundTarget, currency: "TWD", amount: luna, mainCat: petCat, subCat: petSub, name: `${monthStr} 專用基金`, note: marker, date: todayStr, time: "09:10", ts: Date.now() + 2, updatedAt: now.toISOString() });
        }
        for (const it of items) {
          const ref = await addDoc(collection(db, "users", uid, "transactions"), it);
          window.__FINANCE_APP__?.upsertLocalTx?.({ id: ref.id, ...it }, "personal");
        }
      } else {
        window.showToast(`${monthStr} 固定流水已存在，略過重複產生`);
      }
    }
    window.__FINANCE_APP__.refreshView();
    document.getElementById("wizard-modal").classList.add("hidden");
    if (state.userProfile?.gasUrl) document.getElementById("btn-sync-sheet")?.click();
    window.showToast(`${monthStr} 月結確認完成`);
  };
}

function escHtml(t) {
  return String(t ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/* =====================================================================
   照片備份／還原（換機用）— 純前端 zip（不壓縮），不經過任何雲端
   ===================================================================== */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(u8) { let c = 0xFFFFFFFF; for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }

function buildZip(files) {
  const enc = new TextEncoder();
  const parts = [], central = [];
  let offset = 0;
  files.forEach(f => {
    const nameB = enc.encode(f.name), crc = crc32(f.data), size = f.data.length;
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true);
    lh.setUint16(8, 0, true); lh.setUint16(10, 0, true); lh.setUint16(12, 0x21, true);
    lh.setUint32(14, crc, true); lh.setUint32(18, size, true); lh.setUint32(22, size, true);
    lh.setUint16(26, nameB.length, true); lh.setUint16(28, 0, true);
    parts.push(lh.buffer, nameB, f.data);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true);
    ch.setUint16(10, 0, true); ch.setUint16(12, 0, true); ch.setUint16(14, 0x21, true);
    ch.setUint32(16, crc, true); ch.setUint32(20, size, true); ch.setUint32(24, size, true);
    ch.setUint16(28, nameB.length, true); ch.setUint32(42, offset, true);
    central.push(ch.buffer, nameB);
    offset += 30 + nameB.length + size;
  });
  const cdSize = central.reduce((a, b) => a + b.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end.buffer], { type: "application/zip" });
}

async function inflateRawChunk(u8) {
  if (typeof DecompressionStream !== "function") {
    throw new Error("目前瀏覽器不支援 Deflate 壓縮格式，請改用未壓縮打包的 ZIP");
  }
  try {
    const stream = new Blob([u8]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch (err) {
    throw new Error("ZIP 內含損毀或不相容的 Deflate 資料，請重新打包後再試");
  }
}

async function readZip(file) {
  if (!file || file.size < 22) throw new Error("檔案太小或不是有效的 zip 檔");
  const buf = await file.arrayBuffer();
  const dv = new DataView(buf), u8 = new Uint8Array(buf), dec = new TextDecoder();
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("找不到 ZIP 檔尾紀錄，請確認是否為標準 .zip 檔");
  const count = dv.getUint16(eocd + 10, true);
  if (count === 0) throw new Error("這是一個空的 ZIP 壓縮檔，裡面沒有任何檔案");
  let p = dv.getUint32(eocd + 16, true);
  const out = [];
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.byteLength || dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
    const nlen = dv.getUint16(p + 28, true), elen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
    const lho = dv.getUint32(p + 42, true);
    const name = dec.decode(u8.subarray(p + 46, p + 46 + nlen));
    p += 46 + nlen + elen + clen;
    if (name.endsWith("/")) continue;
    const dStart = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
    if (dStart + csize > buf.byteLength) continue;
    let data = u8.slice(dStart, dStart + csize);
    if (method === 8) {
      data = await inflateRawChunk(data);
    } else if (method !== 0) {
      continue;
    }
    out.push({ name, data });
  }
  if (!out.length) throw new Error("ZIP 內沒有可解壓縮的支援檔案");
  return out;
}

function extractPhotoKeyFromZipEntryName(entryName) {
  const baseName = String(entryName || "").split(/[/\\]/).pop() || "";
  const lastDot = baseName.lastIndexOf(".");
  const stem = lastDot > 0 ? baseName.slice(0, lastDot) : baseName;
  return stem.trim();
}

function ensureModal(id, html) {
  if (document.getElementById(id)) return document.getElementById(id);
  const wrap = document.createElement("div");
  wrap.id = id;
  wrap.setAttribute("role", "dialog");
  wrap.setAttribute("aria-modal", "true");
  wrap.className = "hidden fixed inset-0 z-50 bg-black/60 flex items-end sm:items-center justify-center p-0 sm:p-4";
  wrap.innerHTML = `<div class="modal-sheet w-full max-w-lg p-4 space-y-3 max-h-[92vh] overflow-y-auto text-xs">${html}</div>`;
  wrap.addEventListener("click", (e) => { if (e.target === wrap) wrap.classList.add("hidden"); });
  document.body.appendChild(wrap);
  wrap.querySelectorAll("[data-close]").forEach(b => b.addEventListener("click", () => wrap.classList.add("hidden")));
  return wrap;
}

async function openPhotoModal() {
  const photoDb = ensurePhotoDbHandle();
  const m = ensureModal("photo-modal", `
    <div class="flex justify-between items-center border-b pb-2.5">
      <h3 class="text-base font-bold flex items-center gap-1.5"><i data-lucide="images" class="w-4 h-4 text-pink-400"></i> 照片備份／還原</h3>
      <button data-close aria-label="關閉視窗" class="text-slate-400 p-1"><i data-lucide="x" class="w-5 h-5"></i></button>
    </div>
    <p class="text-slate-400">記帳照片只存在各自的手機裡。換機前在舊手機匯出，新手機匯入後，照片會自動回到原本的記帳上（記帳資料本身已由雲端同步）。</p>
    <div id="photo-count" class="font-bold text-pink-400">讀取中…</div>
    <button id="btn-photo-export" class="w-full py-2.5 rounded-xl btn-primary font-bold">匯出本機照片（.zip）</button>
    <div class="pt-1 border-t space-y-2">
      <div class="font-bold">匯入照片備份</div>
      <input type="file" id="inp-photo-zip" accept=".zip,application/zip" class="w-full p-2">
      <div id="photo-import-msg" class="text-slate-400"></div>
    </div>`);
  if (window.lucide) window.lucide.createIcons();
  m.classList.remove("hidden");
  const countEl = m.querySelector("#photo-count");
  const refreshCount = async () => {
    try { const all = await photoDb.all(); countEl.textContent = `這台裝置目前有 ${all.length} 張照片`; return all; }
    catch (e) { countEl.textContent = "無法讀取本機照片（瀏覽器不支援或被封鎖）"; return []; }
  };
  await refreshCount();

  m.querySelector("#btn-photo-export").onclick = async () => {
    const all = await refreshCount();
    if (!all.length) return window.showToast("這台裝置沒有照片可匯出", true);
    const files = [];
    for (const [key, blob] of all) files.push({ name: `${key}.jpg`, data: new Uint8Array(await blob.arrayBuffer()) });
    openExportChoice(buildZip(files), `記帳照片備份_${new Date().toISOString().slice(0, 10)}.zip`, {
      title: "匯出照片備份",
      note: `共 ${files.length} 張照片，檔案不含任何記帳文字資料。請妥善保管。`,
      mime: "application/zip"
    });
  };
  m.querySelector("#inp-photo-zip").onchange = async (e) => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    const msg = m.querySelector("#photo-import-msg");
    msg.textContent = "匯入中…";
    try {
      const dbHandle = ensurePhotoDbHandle();
      const entries = await readZip(f);
      let n = 0;
      for (const en of entries) {
        if (!/\.(jpe?g|png|webp)$/i.test(en.name)) continue;
        const key = extractPhotoKeyFromZipEntryName(en.name);
        if (!key) continue;
        await dbHandle.put(key, new Blob([en.data], { type: "image/jpeg" }));
        n++;
      }
      if (!n) {
        msg.textContent = "ZIP 內找不到支援的照片檔（.jpg / .jpeg / .png / .webp）";
        return;
      }
      msg.textContent = `已匯入 ${n} 張照片`;
      window.showToast(`已還原 ${n} 張照片`);
      await refreshCount();
      window.__FINANCE_APP__?.refreshView?.();
    } catch (err) {
      msg.textContent = "匯入失敗：" + (err.message || err);
    }
    e.target.value = "";
  };
}

/* =====================================================================
   雲端發票對帳（匯入比對）— 貼上文字或選 CSV，與記帳明細比對
   ===================================================================== */
function splitRow(line) {
  const cells = []; let cur = "", q = false;
  const delim = line.includes("\t") ? "\t" : ",";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q; }
    else if (ch === delim && !q) { cells.push(cur.trim()); cur = ""; }
    else cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}
function toIso(y, m, d) {
  y = Number(y); if (y < 1911) y += 1911;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}
const DATE_RE = /(?:^|[^\d])(\d{2,4})\s*[\/\-.年]\s*(\d{1,2})\s*[\/\-.月]\s*(\d{1,2})(?!\d)/;
const DATE8_RE = /(?:^|[^\d])((?:19|20)\d{2})(\d{2})(\d{2})(?!\d)/;
const INV_RE = /(?:^|[^A-Za-z])([A-Za-z]{2})[- ]?(\d{8})(?!\d)/;

function parseInvoices(text) {
  const lines = String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (!lines.length) return [];
  let map = null, start = 0;
  const first = splitRow(lines[0]);
  // 表頭可能是「日期」或發票存摺的「消費時間」；金額可能是「總計」「合計」「金額」
  if (first.some(c => /日期|時間/.test(c)) && first.some(c => /金額|總計|合計/.test(c))) {
    const idx = (re, ex) => first.findIndex(c => re.test(c) && !(ex && ex.test(c)));
    map = {
      date: idx(/日期|消費時間|時間/),
      amt: idx(/總計|合計|金額/, /稅|單價/),
      sub: idx(/小計/),
      no: idx(/發票號碼|發票編號/),
      store: idx(/店家|商店|商家|營業人|賣方名稱|賣方/, /統編|統一編號/)
    };
    start = 1;
  }
  const out = [];
  if (map && map.date >= 0 && map.amt >= 0) {
    // 發票存摺匯出：一張發票會有多行（品項、折扣），「總計」通常只寫在第一行 → 依發票號碼合併成一筆
    const groups = new Map();
    for (let i = start; i < lines.length; i++) {
      const cells = splitRow(lines[i]);
      const dc = cells[map.date] || "";
      const dm = dc.match(DATE_RE) || dc.match(DATE8_RE);
      const no = map.no >= 0 ? (cells[map.no] || "").replace(/[- ]/g, "").toUpperCase() : "";
      const tm = dc.match(/(\d{1,2}):(\d{2})/);
      const amtRaw = String(cells[map.amt] || "").replace(/[^\d.\-]/g, "");
      const amt = amtRaw === "" ? NaN : parseFloat(amtRaw);
      const subRaw = map.sub >= 0 ? String(cells[map.sub] || "").replace(/[^\d.\-]/g, "") : "";
      const sub = subRaw === "" ? 0 : (parseFloat(subRaw) || 0);
      const store = map.store >= 0 ? (cells[map.store] || "") : "";
      const key = no || ("row" + i);
      let g = groups.get(key);
      if (!g) { g = { date: "", time: "", amount: NaN, subSum: 0, no, store: "" }; groups.set(key, g); }
      if (!g.time && tm) g.time = `${tm[1].padStart(2, "0")}:${tm[2]}`;
      if (!g.date && dm) g.date = toIso(dm[1], dm[2], dm[3]);
      if (!g.store && store) g.store = store;
      if (isNaN(g.amount) && !isNaN(amt)) g.amount = amt;
      g.subSum += sub;
    }
    groups.forEach(g => {
      const amount = !isNaN(g.amount) ? g.amount : g.subSum;
      if (!g.date || isNaN(amount) || amount <= 0) return;
      out.push({ date: g.date, time: g.time, amount, no: g.no, store: g.store });
    });
    return out;
  }
  for (let i = start; i < lines.length; i++) {
    let date = "", amount = NaN, no = "", store = "";
    let rest = lines[i];
    const im = rest.match(INV_RE);
    if (im) {
      no = (im[1] + im[2]).toUpperCase();
      rest = rest.replace(im[0], " ");
    }
    const dm = rest.match(DATE_RE) || rest.match(DATE8_RE);
    if (dm) {
      date = toIso(dm[1], dm[2], dm[3]);
      rest = rest.replace(dm[0], " ");
    }
    const nums = rest.match(/\d[\d,]*(?:\.\d+)?/g) || [];
    if (nums.length) {
      amount = parseFloat(nums[nums.length - 1].replace(/,/g, ""));
      rest = rest.replace(nums[nums.length - 1], " ");
    }
    store = rest.split(/[,\t|]+/).map(x => x.trim()).filter(x => x && !/^[\d:\s]+$/.test(x)).sort((a, b) => b.length - a.length)[0] || "";
    if (!date || isNaN(amount) || amount <= 0) continue;
    out.push({ date, amount, no, store });
  }
  return out;
}

const INV_CAT_RULES = [
  [/蝦皮|momo|PChome|博客來|Coupang|酷澎|淘寶/i, "購物", "網購"],
  [/優步|Uber(?!\s?Eats)|計程車|台灣大車隊|LINE\s?TAXI/i, "交通", "計程車/Uber"],
  [/影城|威秀|秀泰|電影|KTV|錢櫃|好樂迪/, "娛樂", "電影/影音"],
  [/百貨|新光三越|遠百|SOGO|太平洋|Uniqlo|UNIQLO|ZARA|H&M/i, "購物", "服飾配件"],
  [/Apple|Google|Netflix|Spotify|YouTube|Steam|Microsoft|OpenAI|Anthropic|訂閱/i, "娛樂", "遊戲/訂閱"],
  [/天然氣|瓦斯|台電|電力|自來水|水費/, "家居", "水電瓦斯"],
  [/電信|遠傳|台灣大哥大|台灣之星|網路/, "家居", "網路/電信"],
  [/中油|台塑石油|加油|停車/, "交通", "加油/停車"],
  [/捷運|高鐵|台鐵|鐵路|公車|客運|悠遊卡/, "交通", "捷運/公車"],
  [/藥局|藥妝|診所|醫院|牙醫|屈臣氏|康是美/, "醫療", "門診/藥局"],
  [/全家|7-?ELEVEN|統一超商|萊爾富|超商|超市|全聯|楓康|家樂福|美廉社|大潤發|頂好/i, "生活", "超商/超市"],
  [/餐|鍋|堡|早午餐|麵|飯|食|咖啡|茶|飲|麥當勞|便當|小吃|燒|屋|坊|館|壽司|拉麵|火鍋|漢堡|披薩|富胖達|foodpanda|Uber\s?Eats|星巴克|路易莎|吃到飽/i, "飲食", "__MEAL__"]
];
function guessInvoiceCategory(inv, categories) {
  const cats = categories || {};
  let main = "", sub = "";
  for (const [re, m, s] of INV_CAT_RULES) {
    if (!re.test(inv.store || "")) continue;
    main = m; sub = s;
    if (s === "__MEAL__") {
      const h = parseInt(String(inv.time || "12:00").split(":")[0], 10);
      sub = h < 10 ? "早餐" : (h < 15 ? "午餐" : "晚餐");
    }
    break;
  }
  if (main && Array.isArray(cats[main])) return { mainCat: main, subCat: cats[main].includes(sub) ? sub : (cats[main][0] || "") };
  if (Array.isArray(cats["其他"])) return { mainCat: "其他", subCat: cats["其他"].includes("未分類") ? "未分類" : (cats["其他"][0] || "") };
  return { mainCat: main || "其他", subCat: sub || "未分類" };
}

function dayDiff(a, b) { return Math.abs((Date.parse(a) - Date.parse(b)) / 86400000); }

function matchInvoices(invoices, txList) {
  const cand = txList.filter(t => t.type === "支出" || t.type === "應付款項");
  const used = new Set(), matched = [], unmatched = [];
  const rest = [];
  invoices.forEach(inv => {
    const t = inv.no && cand.find(x => x.invoiceNo === inv.no && !used.has(x.id));
    if (t) { used.add(t.id); matched.push({ inv, tx: t, how: "已綁定發票" }); } else rest.push(inv);
  });
  rest.sort((a, b) => a.date.localeCompare(b.date)).forEach(inv => {
    const best = cand.find(t => !used.has(t.id) && !t.invoiceNo
      && Math.abs(Math.abs(Number(t.amount || 0)) - inv.amount) <= 0.5
      && dayDiff(String(t.date).replace(/\//g, "-"), inv.date) === 0);
    if (best) { used.add(best.id); matched.push({ inv, tx: best, how: "金額＋日期相符" }); }
    else unmatched.push(inv);
  });
  return { matched, unmatched };
}

// 先比日期，再比金額：同一天的記帳優先；前後 1 天但金額相同的也列入
function findInvoiceCandidates(inv, txList, usedIds) {
  const out = [];
  txList.forEach(t => {
    if ((t.type !== "支出" && t.type !== "應付款項") || t.invoiceNo || usedIds.has(t.id)) return;
    const d = dayDiff(String(t.date).replace(/\//g, "-"), inv.date);
    const amt = Math.abs(Number(t.amount || 0));
    const sameAmt = Math.abs(amt - inv.amount) <= 0.5;
    if (d === 0) out.push({ tx: t, rank: sameAmt ? 0 : 1 + Math.min(Math.abs(amt - inv.amount) / Math.max(inv.amount, 1), 9) });
    else if (d <= 1 && sameAmt) out.push({ tx: t, rank: 20 });
  });
  return out.sort((a, b) => a.rank - b.rank).slice(0, 5).map(x => x.tx);
}

function openInvoiceModal() {
  const m = ensureModal("invoice-modal", `
    <div class="flex justify-between items-center border-b pb-2.5">
      <h3 class="text-base font-bold flex items-center gap-1.5"><i data-lucide="receipt" class="w-4 h-4 text-amber-400"></i> 雲端發票對帳</h3>
      <button data-close aria-label="關閉視窗" class="text-slate-400 p-1"><i data-lucide="x" class="w-5 h-5"></i></button>
    </div>
    <p class="text-slate-400">貼上或選擇發票明細（日期、金額，有發票號碼與店家更好），App 會比對你已記的帳，找出「有發票但沒記帳」。比對只在這台裝置進行。</p>
    <textarea id="inv-text" rows="5" class="w-full p-2" placeholder="例：115/12/02,7-ELEVEN,250,AB12345678"></textarea>
    <input type="file" id="inv-file" accept=".csv,.txt,text/csv,text/plain" class="w-full p-2">
    <button id="inv-run" class="w-full py-2.5 rounded-xl btn-primary font-bold">解析並對帳</button>
    <div id="inv-result" class="space-y-2"></div>`);
  if (window.lucide) window.lucide.createIcons();
  m.classList.remove("hidden");
  const textEl = m.querySelector("#inv-text"), resEl = m.querySelector("#inv-result");

  const runComparison = async () => {
    const invoices = parseInvoices(textEl.value);
    if (!invoices.length) {
      resEl.innerHTML = `<div class="text-rose-400">解析不到任何發票，請確認每筆有日期與金額。</div>`;
      return;
    }
    const ymSet = new Set(invoices.map(inv => String(inv.date || "").slice(0, 7)).filter(Boolean));
    for (const ym of ymSet) {
      await window.__FINANCE_APP__?.ensureMonthLoaded?.(ym, false);
    }

    const state = window.__FINANCE_APP__.getState();
    const isShared = state.activeBookId !== "personal";
    const list = isShared ? state.sharedTx : state.personalTx;
    const { matched, unmatched } = matchInvoices(invoices, list || []);
    const e = window.esc, fmt = (n) => Math.round(n).toLocaleString();
    const usedIds = new Set(matched.map(x => x.tx.id));
    unmatched.forEach(inv => { inv.cands = findInvoiceCandidates(inv, list || [], usedIds); });
    const noCand = unmatched.filter(inv => !inv.cands.length);

    const bindCandidate = async (inv, tx) => {
      const uid = auth.currentUser?.uid;
      if (!uid || !inv?.no || !tx?.id) return window.showToast(inv?.no ? "尚未登入" : "這筆發票沒有號碼，無法綁定", true);
      try {
        const ref = isShared ? doc(db, "sharedBooks", state.activeBookId, "transactions", tx.id) : doc(db, "users", uid, "transactions", tx.id);
        await updateDoc(ref, { invoiceNo: inv.no });
        tx.invoiceNo = inv.no;
        window.showToast(`已綁定發票 ${inv.no}`);
        runComparison();
      } catch (err) { window.showToast("綁定失敗，請稍後再試", true); }
    };

    const bindSingleInvoice = async (item) => {
      if (!item?.inv?.no || !item?.tx?.id) return;
      const uid = auth.currentUser?.uid;
      if (!uid) return;
      try {
        const ref = isShared
          ? doc(db, "sharedBooks", state.activeBookId, "transactions", item.tx.id)
          : doc(db, "users", uid, "transactions", item.tx.id);
        await updateDoc(ref, { invoiceNo: item.inv.no });
        item.tx.invoiceNo = item.inv.no;
        item.how = "已綁定發票";
        window.showToast(`已綁定發票 ${item.inv.no}`);
        runComparison();
      } catch (err) {
        window.showToast("綁定發票失敗，請稍後再試", true);
      }
    };

    const bulkAccs = (state.globalData?.assets?.accounts || []).filter(a =>
      !(state.hiddenAccounts || []).includes(a.name) && !["證券", "專戶"].includes(a.category) && !/日幣|韓幣|美金|美元|JPY|KRW|USD|\.TW/.test(a.name));
    bulkAccs.sort((a, b) => (a.category === "現金" ? 0 : 1) - (b.category === "現金" ? 0 : 1));

    resEl.innerHTML = `
      <div class="text-slate-400">解析到 ${invoices.length} 張發票，合計 NT$ ${fmt(invoices.reduce((s, x) => s + x.amount, 0))}</div>
      <div class="p-2.5 rounded-xl bg-rose-500/10 border border-rose-500/30 space-y-1.5">
        <div class="font-bold text-rose-400">有發票、沒記帳（${unmatched.length}）</div>
        ${unmatched.length ? `<div class="flex items-center gap-2 pb-1.5 border-b">
          <span class="text-slate-400 shrink-0">補記到</span>
          <select id="inv-bulk-acc" class="p-1 text-xs font-semibold min-w-0 flex-1">${bulkAccs.map(a => `<option value="${e(a.name)}">${e(a.name)}</option>`).join("")}</select>
          ${noCand.length ? `<button id="inv-bulk-add" class="shrink-0 px-2.5 py-1 rounded-lg btn-primary font-bold">漏記的全部新增（${noCand.length}）</button>` : `<span class="text-slate-500 shrink-0">請逐筆選擇</span>`}
        </div>` : ""}
        ${unmatched.map((inv, i) => `
          <div class="py-1.5 border-b last:border-0 space-y-1">
            <div class="flex items-center justify-between gap-2">
              <div class="min-w-0"><div class="font-semibold truncate">${e(inv.store || "（無店家）")} · NT$ ${fmt(inv.amount)}</div><div class="text-slate-400">${e(inv.date)}${inv.time ? " " + e(inv.time) : ""} ${e(inv.no)}</div></div>
              <button data-fill="${i}" class="shrink-0 px-2.5 py-1 rounded-lg btn-primary font-bold">新增</button>
            </div>
            ${inv.cands.length ? `<div class="pl-2 space-y-1"><div class="text-slate-400">可能是你已記的這筆（點選即綁定）：</div>${inv.cands.map((tx, j) => `
              <button data-cand="${i}:${j}" class="w-full text-left px-2 py-1 rounded-lg btn-secondary flex items-center justify-between gap-2"><span class="truncate">${e(tx.name || tx.subCat || tx.mainCat || "")} · ${e(String(tx.date))}</span><span class="shrink-0 font-bold ${Math.abs(Math.abs(Number(tx.amount || 0)) - inv.amount) <= 0.5 ? "text-emerald-400" : ""}">NT$ ${fmt(Math.abs(Number(tx.amount || 0)))}</span></button>`).join("")}</div>` : `<div class="pl-2 text-slate-500">找不到可能對應的記帳，應該是漏記</div>`}
          </div>`).join("") || `<div class="text-emerald-400">全部發票都有對應的記帳 🎉</div>`}
      </div>
      <div class="p-2.5 rounded-xl bg-emerald-500/10 border border-emerald-500/30 space-y-1.5">
        <div class="flex items-center justify-between gap-2">
          <div class="font-bold text-emerald-400">已對上記帳（${matched.length}）</div>
          ${matched.some(x => x.inv.no && x.tx.invoiceNo !== x.inv.no) ? `<button id="inv-bind-all" class="px-2.5 py-1 rounded-lg btn-secondary font-bold">全部綁定發票號碼</button>` : ""}
        </div>
        ${matched.map((x, idx) => {
          const canBind = !!(x.inv.no && x.tx.invoiceNo !== x.inv.no);
          return `
          <div class="flex items-center justify-between gap-2 py-1 border-b last:border-0">
            <div class="min-w-0">
              <div class="font-semibold truncate">${e(x.tx.name || x.tx.subCat || x.tx.mainCat || "")} · NT$ ${fmt(Math.abs(Number(x.tx.amount || 0)))}</div>
              <div class="text-slate-400">${e(x.inv.date)} ${e(x.inv.no)} · <span class="${x.tx.invoiceNo ? "text-emerald-400 font-semibold" : ""}">${e(x.tx.invoiceNo ? "已綁定發票" : x.how)}</span></div>
            </div>
            ${canBind ? `<button data-bind-one="${idx}" class="shrink-0 px-2 py-1 rounded-lg btn-secondary font-bold">綁定</button>` : ""}
          </div>`;
        }).join("") || `<div class="text-slate-400">沒有對上的項目</div>`}
      </div>`;

    resEl.querySelectorAll("[data-fill]").forEach(btn => {
      btn.onclick = () => {
        const inv = unmatched[parseInt(btn.dataset.fill, 10)];
        m.classList.add("hidden");
        window.__openQuickSheet?.(null, { type: "支出", amount: inv.amount, name: inv.store || "", date: inv.date, invoiceNo: inv.no });
      };
    });

    const bulkBtn = resEl.querySelector("#inv-bulk-add");
    if (bulkBtn) bulkBtn.onclick = async () => {
      const uid = auth.currentUser?.uid;
      if (!uid) return window.showToast("尚未登入，無法補記", true);
      const acc = resEl.querySelector("#inv-bulk-acc")?.value;
      if (!acc) return window.showToast("請先建立一個帳戶再補記", true);
      const total = noCand.reduce((s, x) => s + x.amount, 0);
      if (!confirm(`將 ${noCand.length} 筆發票（合計 NT$ ${fmt(total)}）補記為「支出」，帳戶：${acc}。\n分類會依店家自動判斷，補記後可逐筆修改。確定嗎？`)) return;
      bulkBtn.disabled = true;
      let ok = 0, fail = 0;
      for (const inv of noCand.slice()) {
        try {
          const timeStr = inv.time || "12:00";
          const ts = Date.parse(`${inv.date.replace(/-/g, "/")} ${timeStr}`);
          const cat = guessInvoiceCategory(inv, state.categories);
          const payload = {
            type: "支出", account: acc, toAccount: "", currency: "TWD", amount: inv.amount, fee: 0, discount: 0,
            mainCat: cat.mainCat, subCat: cat.subCat, name: inv.store || "發票", merchant: inv.store || "",
            date: inv.date, time: timeStr, ts: isNaN(ts) ? Date.now() : ts, project: "", tags: "",
            payerEmail: auth.currentUser?.email || "", payerLabel: auth.currentUser?.email || "",
            hasPhoto: false, invoiceNo: inv.no || "", updatedAt: new Date().toISOString()
          };
          const ref = isShared
            ? await addDoc(collection(db, "sharedBooks", state.activeBookId, "transactions"), payload)
            : await addDoc(collection(db, "users", uid, "transactions"), payload);
          window.__FINANCE_APP__?.upsertLocalTx?.({ id: ref.id, ...payload }, isShared ? state.activeBookId : "personal");
          ok++;
        } catch (err) { fail++; }
      }
      window.showToast(fail ? `已補記 ${ok} 筆，${fail} 筆失敗` : `已補記 ${ok} 筆`, !!fail);
      runComparison();
    };

    resEl.querySelectorAll("[data-cand]").forEach(btn => {
      btn.onclick = () => {
        const [i, j] = btn.dataset.cand.split(":").map(n => parseInt(n, 10));
        bindCandidate(unmatched[i], unmatched[i].cands[j]);
      };
    });

    resEl.querySelectorAll("[data-bind-one]").forEach(btn => {
      btn.onclick = () => bindSingleInvoice(matched[parseInt(btn.dataset.bindOne, 10)]);
    });

    const bindAll = resEl.querySelector("#inv-bind-all");
    if (bindAll) bindAll.onclick = async () => {
      const uid = auth.currentUser?.uid;
      if (!uid) return;
      let n = 0;
      for (const x of matched) {
        if (!x.inv.no || x.tx.invoiceNo === x.inv.no) continue;
        try {
          const ref = isShared ? doc(db, "sharedBooks", state.activeBookId, "transactions", x.tx.id) : doc(db, "users", uid, "transactions", x.tx.id);
          await updateDoc(ref, { invoiceNo: x.inv.no });
          x.tx.invoiceNo = x.inv.no;
          x.how = "已綁定發票";
          n++;
        } catch (err) {}
      }
      window.showToast(`已綁定 ${n} 筆發票號碼`);
      runComparison();
    };
  };

  m.querySelector("#inv-file").onchange = async (e) => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    textEl.value = await f.text();
    runComparison();
  };

  m.querySelector("#inv-run").onclick = runComparison;
}