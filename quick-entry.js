import { getApps } from "https://www.gstatic.com/firebasejs/10.9.0/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/10.9.0/firebase-auth.js";
import {
  getFirestore, doc, setDoc, collection, addDoc, updateDoc, deleteDoc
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
    const database = await open();
    return new Promise((res, rej) => {
      const t = database.transaction("photos", mode);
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
})();
window.__PhotoDB = PhotoDB;

// ===== 自訂類別圓形圖示庫（主類 / 子類皆支援，只存在本機 IndexedDB） =====
const CatIconDB = (() => {
  let dbp = null;
  const open = () => dbp || (dbp = new Promise((res, rej) => {
    if (!window.indexedDB) return rej(new Error("IndexedDB unavailable"));
    const r = indexedDB.open("financeCatIconsV1", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("icons");
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
  const run = async (mode, fn) => {
    const database = await open();
    return new Promise((res, rej) => {
      const t = database.transaction("icons", mode);
      const req = fn(t.objectStore("icons"));
      t.oncomplete = () => res(req ? req.result : undefined);
      t.onerror = t.onabort = () => rej(t.error);
    });
  };
  return {
    put: (k, blob) => run("readwrite", st => st.put(blob, k)),
    get: (k) => run("readonly", st => st.get(k)),
    del: (k) => run("readwrite", st => st.delete(k))
  };
})();

const GEMINI_KEY_STORAGE = "financeGeminiApiKeyV1";
const catIconUrlCache = new Map();
const catIconMetaCache = new Map();
let pendingAiAction = null;

function makeMainIconKey(mainCat) {
  return `main::${String(mainCat || "").trim()}`;
}
function makeSubIconKey(mainCat, subCat) {
  return `sub::${String(mainCat || "").trim()}::${String(subCat || "").trim()}`;
}

function revokeCatIconUrl(key) {
  const u = catIconUrlCache.get(key);
  if (u) {
    try { URL.revokeObjectURL(u); } catch (e) {}
    catIconUrlCache.delete(key);
  }
}

async function setCategoryIconBlob(key, blob, source = "custom") {
  await CatIconDB.put(key, blob);
  revokeCatIconUrl(key);
  const url = URL.createObjectURL(blob);
  catIconUrlCache.set(key, url);
  catIconMetaCache.set(key, source);
  window.__catIconUI?.refreshCurrent?.();
  renderCategoryChips();
  window.__FINANCE_APP__?.refreshView?.();
}

async function clearCategoryIcon(key) {
  await CatIconDB.del(key);
  revokeCatIconUrl(key);
  catIconMetaCache.set(key, null);
  window.__catIconUI?.refreshCurrent?.();
  renderCategoryChips();
  window.__FINANCE_APP__?.refreshView?.();
}

async function hydrateCategoryIconEl(el, key, mainCat, subCat) {
  if (!el || !key) return;
  if (catIconUrlCache.has(key)) {
    const url = catIconUrlCache.get(key);
    if (url) {
      el.innerHTML = `<img src="${url}" alt="" style="width:100%;height:100%;object-fit:cover;border-radius:50%;display:block">`;
      el.style.background = "transparent";
    }
    return;
  }
  try {
    const blob = await CatIconDB.get(key);
    if (blob) {
      const url = URL.createObjectURL(blob);
      catIconUrlCache.set(key, url);
      catIconMetaCache.set(key, "custom");
      if (el.isConnected) {
        el.innerHTML = `<img src="${url}" alt="" style="width:100%;height:100%;object-fit:cover;border-radius:50%;display:block">`;
        el.style.background = "transparent";
      }
      return;
    }
  } catch (e) {}
  catIconUrlCache.set(key, "");
  catIconMetaCache.set(key, null);
  const detected = detectCategoryVisual(mainCat, subCat);
  if (el.isConnected && detected.glyph) {
    el.textContent = detected.glyph;
  }
}

// ===== 關鍵字自動判別（顏色、圓標字元、AI 生成主體描述） =====
const KEYWORD_RULES = [
  { kw: ["餐", "食", "飲", "早", "午", "晚", "咖", "茶", "點心", "聚餐", "宵夜", "鍋", "燒肉", "麵", "飯", "超商", "超市"], color: "#c98663", glyph: "餐", subject: "coffee cup and warm meal" },
  { kw: ["交", "捷", "鐵", "車", "機", "油", "停", "uber", "計程車", "公車", "高鐵", "台鐵", "航", "船", "票"], color: "#6694ad", glyph: "行", subject: "simple transit train front" },
  { kw: ["購", "衣", "服", "飾", "網購", "日用", "商", "買", "包", "鞋", "妝"], color: "#be7a96", glyph: "購", subject: "simple tote shopping bag" },
  { kw: ["娛", "影", "電影", "遊", "戲", "訂閱", "旅", "玩", "唱", "k", "票券", "音樂"], color: "#8e7eb3", glyph: "樂", subject: "playful star and ticket" },
  { kw: ["個", "髮", "理髮", "美容", "治裝", "交際", "禮", "保養", "spa"], color: "#5e9c96", glyph: "我", subject: "minimalist mirror and comb" },
  { kw: ["醫", "藥", "診", "牙", "保健", "健檢", "醫院", "維他命"], color: "#c96f6b", glyph: "醫", subject: "simple medical cross" },
  { kw: ["家", "居", "房", "租", "貸", "水電", "瓦斯", "網", "電信", "修", "電器", "家具"], color: "#7983b5", glyph: "居", subject: "simple cozy house" },
  { kw: ["家庭", "孝親", "家人", "長輩", "小孩", "育兒", "爸", "媽"], color: "#c4965a", glyph: "家", subject: "warm heart and home roof" },
  { kw: ["生", "活", "雜", "物業", "清潔", "洗衣"], color: "#639e85", glyph: "活", subject: "simple leaf sprout" },
  { kw: ["學", "書", "課", "考", "工具", "文具", "培訓", "講座"], color: "#678bb8", glyph: "學", subject: "open book" },
  { kw: ["寵", "貓", "狗", "嚕哪", "飼料", "罐頭", "貓砂", "獸醫"], color: "#c77988", glyph: "寵", subject: "cute simple cat face" },
  { kw: ["薪", "工資", "獎金", "投資", "股", "息", "利", "轉帳", "退款", "收", "其他"], color: "#7c8899", glyph: "帳", subject: "simple coin and wallet" }
];

function detectCategoryVisual(mainCat = "", subCat = "") {
  const target = `${subCat || ""} ${mainCat || ""}`.toLowerCase();
  const baseColor = catColor(mainCat || subCat);
  for (const rule of KEYWORD_RULES) {
    if (rule.kw.some(k => target.includes(k.toLowerCase()))) {
      return {
        color: rule.color,
        glyph: rule.glyph,
        subject: rule.subject,
        matched: true
      };
    }
  }
  const ch = Array.from((subCat || mainCat || "帳").trim())[0] || "帳";
  return {
    color: baseColor,
    glyph: ch,
    subject: `minimalist symbol for ${subCat || mainCat || "finance"}`,
    matched: false
  };
}

function getStoredGeminiApiKey() {
  try { return (localStorage.getItem(GEMINI_KEY_STORAGE) || "").trim(); } catch (e) { return ""; }
}

function saveStoredGeminiApiKey(key) {
  try {
    if (key) localStorage.setItem(GEMINI_KEY_STORAGE, key.trim());
    else localStorage.removeItem(GEMINI_KEY_STORAGE);
  } catch (e) {}
  const cfgInp = document.getElementById("cfg-gemini-api-key");
  if (cfgInp) cfgInp.value = key.trim();
}

function openCatAiKeyModal(actionFn) {
  pendingAiAction = actionFn;
  const inp = document.getElementById("inp-cat-ai-key");
  if (inp) inp.value = getStoredGeminiApiKey();
  document.getElementById("cat-ai-key-modal")?.classList.remove("hidden");
  if (window.lucide) window.lucide.createIcons();
  setTimeout(() => inp?.focus(), 60);
}

// ===== 將 SVG 字串安全轉為高解析 PNG Blob 存入 IndexedDB =====
async function svgStringToPngBlob(svgCode, size = 256) {
  let cleanSvg = String(svgCode || "").trim();
  const m = cleanSvg.match(/<svg[\s\S]*?<\/svg>/i);
  if (!m) throw new Error("AI 回傳格式無法解析為 SVG 圖示");
  cleanSvg = m[0];
  if (!/xmlns=/.test(cleanSvg)) {
    cleanSvg = cleanSvg.replace(/<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  cleanSvg = cleanSvg
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/\son\w+="[^"]*"/gi, "")
    .replace(/\son\w+='[^']*'/gi, "");

  const svgBlob = new Blob([cleanSvg], { type: "image/svg+xml;charset=utf-8" });
  const svgUrl = URL.createObjectURL(svgBlob);
  try {
    const img = new Image();
    img.src = svgUrl;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0, size, size);
    return await new Promise((res, rej) => {
      canvas.toBlob(b => (b ? res(b) : rej(new Error("SVG 轉 PNG 失敗"))), "image/png", 0.92);
    });
  } finally {
    URL.revokeObjectURL(svgUrl);
  }
}

// ===== 使用免費版文字模型生成莫蘭迪圓形 SVG 圖示 =====
async function generateMorandiCircleIconWithGemini(labelName, mainCat = "", subCat = "") {
  const apiKey = getStoredGeminiApiKey();
  if (!apiKey) {
    throw new Error("NO_API_KEY");
  }
  const vis = detectCategoryVisual(mainCat || labelName, subCat);
  const prompt = [
    `Generate ONLY a single clean, valid <svg viewBox="0 0 100 100" width="256" height="256" xmlns="http://www.w3.org/2000/svg">...</svg> code snippet. No markdown fences, no explanation.`,
    `Design rules:`,
    `1. Full-bleed solid circular background: <circle cx="50" cy="50" r="50" fill="${vis.color}" />.`,
    `2. Inside the circle, draw a large, bold, ultra-minimalist monoline vector icon representing "${labelName}" (${vis.subject}) occupying about 62% of the circle area (centered around 50,50, minimal padding, not tiny).`,
    `3. Use dark charcoal stroke (#252c37) or crisp off-white stroke (#f8fafc) with stroke-width="5.5", stroke-linecap="round", stroke-linejoin="round", fill="none" (use minimal simple geometric primitives: circle, rect, line, path, polyline).`,
    `4. Strictly NO <text> tags, NO letters/numbers, NO filters/shadows, and keep the shapes clean and recognizable.`
  ].join("\n");

  const freeModels = [
    "gemini-2.5-flash-lite",
    "gemini-3.1-flash-lite-preview",
    "gemini-2.5-flash"
  ];

  let lastErrMsg = "";
  for (const modelName of freeModels) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.4, maxOutputTokens: 1024 }
      })
    });
    if (!res.ok) {
      let detail = "";
      try {
        const errJson = await res.json();
        detail = errJson?.error?.message || "";
      } catch (e) {}
      lastErrMsg = `HTTP ${res.status}${detail ? "：" + detail : ""}`;
      if (res.status === 404 || res.status === 429) continue;
      throw new Error(`Gemini 呼叫失敗（${lastErrMsg}）`);
    }
    const json = await res.json();
    const parts = json?.candidates?.[0]?.content?.parts || [];
    const txt = parts.map(p => p.text || "").join("\n");
    if (txt && /<svg/i.test(txt)) {
      return await svgStringToPngBlob(txt, 256);
    }
  }
  throw new Error(`免費模型暫時無法生成（${lastErrMsg || "請稍後再試"}）`);
}

function bindCategoryIconManagerUI() {
  const keyModal = document.getElementById("cat-ai-key-modal");
  const closeKeyModal = () => {
    keyModal?.classList.add("hidden");
    pendingAiAction = null;
  };
  document.getElementById("cat-ai-key-close")?.addEventListener("click", closeKeyModal);
  document.getElementById("btn-cancel-cat-ai-key")?.addEventListener("click", closeKeyModal);
  document.getElementById("btn-save-cat-ai-key")?.addEventListener("click", async () => {
    const k = (document.getElementById("inp-cat-ai-key")?.value || "").trim();
    if (!k) {
      return window.showToast("請先貼上 Gemini API Key", true);
    }
    saveStoredGeminiApiKey(k);
    const fn = pendingAiAction;
    closeKeyModal();
    window.showToast("已儲存本機 Gemini API Key");
    if (typeof fn === "function") await fn();
  });

  const refreshIconPreview = async (mainCat, subCat) => {
    const mSel = document.getElementById("manage-main-cat-select");
    const mName = mainCat || mSel?.value || "";
    const sName = subCat !== undefined ? subCat : (window.__FINANCE_APP__?.getState?.()?.categories?.[mName]?.[0] || "");

    const mPrev = document.getElementById("main-cat-icon-preview");
    const mTitle = document.getElementById("main-cat-icon-title");
    const mStat = document.getElementById("main-cat-icon-status");
    if (mPrev && mTitle && mStat) {
      if (!mName) {
        mTitle.textContent = "主類別圖示";
        mStat.textContent = "尚未選擇主類別";
        mPrev.style.background = "#7c8899";
        mPrev.textContent = "?";
      } else {
        const mKey = makeMainIconKey(mName);
        const mVis = detectCategoryVisual(mName, "");
        mTitle.textContent = `主類「${mName}」圖示`;
        let blob = null;
        try { blob = await CatIconDB.get(mKey); } catch (e) {}
        if (blob) {
          revokeCatIconUrl(mKey);
          const u = URL.createObjectURL(blob);
          catIconUrlCache.set(mKey, u);
          mPrev.style.background = "transparent";
          mPrev.innerHTML = `<img src="${u}" alt="" style="width:100%;height:100%;object-fit:cover;border-radius:50%;display:block">`;
          mStat.textContent = "使用本機自訂圓形圖片";
        } else {
          catIconUrlCache.set(mKey, "");
          mPrev.style.background = mVis.color;
          mPrev.textContent = mVis.glyph;
          mStat.textContent = mVis.matched ? `自動判別（${mVis.glyph}）· 可上傳或 AI 生成` : `預設首字圓標（${mVis.glyph}）· 可上傳或 AI 生成`;
        }
      }
    }

    const sPrev = document.getElementById("sub-cat-icon-preview");
    const sTitle = document.getElementById("sub-cat-icon-title");
    const sStat = document.getElementById("sub-cat-icon-status");
    if (sPrev && sTitle && sStat) {
      if (!mName || !sName) {
        sTitle.textContent = "子類別圖示";
        sStat.textContent = "目前無子類別";
        sPrev.style.background = "#7c8899";
        sPrev.textContent = "-";
      } else {
        const sKey = makeSubIconKey(mName, sName);
        const sVis = detectCategoryVisual(mName, sName);
        sTitle.textContent = `子類「${sName}」圖示`;
        let blob = null;
        try { blob = await CatIconDB.get(sKey); } catch (e) {}
        if (blob) {
          revokeCatIconUrl(sKey);
          const u = URL.createObjectURL(blob);
          catIconUrlCache.set(sKey, u);
          sPrev.style.background = "transparent";
          sPrev.innerHTML = `<img src="${u}" alt="" style="width:100%;height:100%;object-fit:cover;border-radius:50%;display:block">`;
          sStat.textContent = "使用本機自訂圓形圖片";
        } else {
          catIconUrlCache.set(sKey, "");
          sPrev.style.background = sVis.color;
          sPrev.textContent = sVis.glyph;
          sStat.textContent = sVis.matched ? `自動判別（${sVis.glyph}）· 可上傳或 AI 生成` : `預設首字圓標（${sVis.glyph}）· 可上傳或 AI 生成`;
        }
      }
    }
  };

  window.__catIconUI = {
    refresh: refreshIconPreview,
    refreshCurrent: () => {
      const mName = document.getElementById("manage-main-cat-select")?.value || "";
      const activeChip = document.querySelector("#sub-cat-chips [data-pick-sub].btn-primary");
      const sName = activeChip?.dataset?.pickSub || "";
      refreshIconPreview(mName, sName);
    }
  };

  document.getElementById("main-cat-icon-file")?.addEventListener("change", async (e) => {
    const f = e.target.files?.[0];
    const mName = document.getElementById("manage-main-cat-select")?.value || "";
    e.target.value = "";
    if (!f || !mName) return;
    try {
      const compressed = await compressImage(f, 256, 0.85);
      await setCategoryIconBlob(makeMainIconKey(mName), compressed, "custom");
      window.showToast(`已更新主類「${mName}」本機圖示`);
    } catch (err) {
      window.showToast("圖片處理失敗，請換一張再試", true);
    }
  });

  document.getElementById("sub-cat-icon-file")?.addEventListener("change", async (e) => {
    const f = e.target.files?.[0];
    const mName = document.getElementById("manage-main-cat-select")?.value || "";
    const activeChip = document.querySelector("#sub-cat-chips [data-pick-sub].btn-primary");
    const sName = activeChip?.dataset?.pickSub || "";
    e.target.value = "";
    if (!f || !mName || !sName) return window.showToast("請先選擇子類別", true);
    try {
      const compressed = await compressImage(f, 256, 0.85);
      await setCategoryIconBlob(makeSubIconKey(mName, sName), compressed, "custom");
      window.showToast(`已更新子類「${sName}」本機圖示`);
    } catch (err) {
      window.showToast("圖片處理失敗，請換一張再試", true);
    }
  });

  document.getElementById("btn-main-cat-reset-icon")?.addEventListener("click", async () => {
    const mName = document.getElementById("manage-main-cat-select")?.value || "";
    if (!mName) return;
    await clearCategoryIcon(makeMainIconKey(mName));
    window.showToast(`已重設主類「${mName}」為自動判別／預設圓標`);
  });

  document.getElementById("btn-sub-cat-reset-icon")?.addEventListener("click", async () => {
    const mName = document.getElementById("manage-main-cat-select")?.value || "";
    const activeChip = document.querySelector("#sub-cat-chips [data-pick-sub].btn-primary");
    const sName = activeChip?.dataset?.pickSub || "";
    if (!mName || !sName) return;
    await clearCategoryIcon(makeSubIconKey(mName, sName));
    window.showToast(`已重設子類「${sName}」為自動判別／預設圓標`);
  });

  const runMainAi = async () => {
    const mName = document.getElementById("manage-main-cat-select")?.value || "";
    if (!mName) return;
    const btn = document.getElementById("btn-main-cat-ai-icon");
    if (btn) { btn.disabled = true; btn.textContent = "生成中..."; }
    try {
      window.showToast(`正在為「${mName}」生成圓形圖示...`);
      const blob = await generateMorandiCircleIconWithGemini(mName, mName, "");
      await setCategoryIconBlob(makeMainIconKey(mName), blob, "ai");
      window.showToast(`已完成「${mName}」AI 圖示並存於本機`);
    } catch (err) {
      if (err?.message === "NO_API_KEY") {
        openCatAiKeyModal(runMainAi);
      } else {
        window.showToast(err?.message || "AI 生成失敗", true);
      }
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = "AI 生成"; }
    }
  };

  const runSubAi = async () => {
    const mName = document.getElementById("manage-main-cat-select")?.value || "";
    const activeChip = document.querySelector("#sub-cat-chips [data-pick-sub].btn-primary");
    const sName = activeChip?.dataset?.pickSub || "";
    if (!mName || !sName) return window.showToast("請先選擇子類別", true);
    const btn = document.getElementById("btn-sub-cat-ai-icon");
    if (btn) { btn.disabled = true; btn.textContent = "生成中..."; }
    try {
      window.showToast(`正在為「${sName}」生成圓形圖示...`);
      const blob = await generateMorandiCircleIconWithGemini(`${mName} - ${sName}`, mName, sName);
      await setCategoryIconBlob(makeSubIconKey(mName, sName), blob, "ai");
      window.showToast(`已完成「${sName}」AI 圖示並存於本機`);
    } catch (err) {
      if (err?.message === "NO_API_KEY") {
        openCatAiKeyModal(runSubAi);
      } else {
        window.showToast(err?.message || "AI 生成失敗", true);
      }
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = "AI 生成"; }
    }
  };

  document.getElementById("btn-main-cat-ai-icon")?.addEventListener("click", runMainAi);
  document.getElementById("btn-sub-cat-ai-icon")?.addEventListener("click", runSubAi);
}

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
let manualSimInvoiceOpen = false;
let pendingPhotoBlob = null;
let pendingPhotoRemoved = false;
let pendingPhotoUrl = "";
const photoUrlCache = new Map();
const MAX_PHOTO_CACHE = 40;

function revokePhotoUrlById(id) {
  const u = photoUrlCache.get(id);
  if (u) {
    try { URL.revokeObjectURL(u); } catch (e) {}
    photoUrlCache.delete(id);
  }
}

function prunePhotoUrlCache(keepIds = null) {
  if (keepIds) {
    for (const [k, u] of photoUrlCache.entries()) {
      if (!keepIds.has(k)) {
        try { URL.revokeObjectURL(u); } catch (e) {}
        photoUrlCache.delete(k);
      }
    }
  }
  while (photoUrlCache.size > MAX_PHOTO_CACHE) {
    const oldestKey = photoUrlCache.keys().next().value;
    revokePhotoUrlById(oldestKey);
  }
}

function clearAllPhotoUrlCache() {
  for (const [, u] of photoUrlCache.entries()) {
    try { URL.revokeObjectURL(u); } catch (e) {}
  }
  photoUrlCache.clear();
  if (pendingPhotoUrl) {
    try { URL.revokeObjectURL(pendingPhotoUrl); } catch (e) {}
    pendingPhotoUrl = "";
  }
}

function getRocBiMonthTitle(isoDateStr) {
  const parts = String(isoDateStr || "").replace(/\//g, "-").split("-");
  const y = parseInt(parts[0] || "2026", 10);
  const m = parseInt(parts[1] || "1", 10);
  const rocY = y > 1911 ? y - 1911 : y;
  const startM = m % 2 === 1 ? m : m - 1;
  const endM = startM + 1;
  return `${rocY} 年 ${String(startM).padStart(2, "0")} - ${String(endM).padStart(2, "0")} 月`;
}

function buildBarcodeSvgHtml(codeText) {
  const seedStr = String(codeText || "VALT20261211").toUpperCase();
  let hash = 2166136261;
  for (let i = 0; i < seedStr.length; i++) {
    hash ^= seedStr.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const bars = [];
  let x = 2;
  // Guard bars left
  bars.push(`<rect x="${x}" y="0" width="2" height="54" fill="#111827"/>`); x += 4;
  bars.push(`<rect x="${x}" y="0" width="1.5" height="54" fill="#111827"/>`); x += 4;
  for (let i = 0; i < 46; i++) {
    hash = (Math.imul(hash, 1664525) + 1013904223) >>> 0;
    const w = (hash % 3 === 0) ? 3 : ((hash % 2 === 0) ? 2 : 1.2);
    const gap = ((hash >> 3) % 2 === 0) ? 2 : 3.2;
    if (x + w > 252) break;
    bars.push(`<rect x="${x.toFixed(1)}" y="0" width="${w}" height="54" fill="#111827"/>`);
    x += w + gap;
  }
  // Guard bars right
  bars.push(`<rect x="254" y="0" width="1.5" height="54" fill="#111827"/>`);
  bars.push(`<rect x="257.5" y="0" width="2" height="54" fill="#111827"/>`);
  return `<svg viewBox="0 0 262 54" class="w-full h-12 block" preserveAspectRatio="none" aria-hidden="true">${bars.join("")}</svg>`;
}

function openSimulatedInvoicePopup(invNo, txObj = null) {
  document.getElementById("qe-inv-sim-modal")?.remove();
  const srcTx = txObj || editingTxSnapshot || null;
  const rawNo = String(invNo || (txObj ? txObj.invoiceNo : pendingInvoiceNo) || "").trim().toUpperCase();
  const invFormatted = rawNo ? rawNo.replace(/^([A-Za-z]{2})(\d{8})$/, "$1-$2") : "（未綁定發票號碼）";

  const dateRaw = txObj ? (txObj.date || formatIsoDate(new Date())) : (document.getElementById("qe-date-inp")?.value || srcTx?.date || formatIsoDate(new Date()));
  const dateSlash = normalizeIsoDate(dateRaw).replace(/-/g, "/");
  const timeVal = txObj ? (txObj.time || "00:00") : (document.getElementById("qe-time-inp")?.value || srcTx?.time || "00:00");
  const timeFull = timeVal.length === 5 ? `${timeVal}:00` : timeVal;

  const merchVal = txObj
    ? (txObj.merchant || txObj.name || "消費明細憑證")
    : (document.getElementById("qe-merchant-inp")?.value.trim() || document.getElementById("qe-name-input")?.value.trim() || srcTx?.merchant || srcTx?.name || "消費明細憑證");

  const noteVal = txObj
    ? (txObj.note || "")
    : (document.getElementById("qe-note-inp")?.value.trim() || srcTx?.note || "");

  const amtVal = txObj
    ? Math.abs(Number(txObj.amount || 0))
    : (/[+\-*/×÷]/.test(calcExpr) ? evaluateSafeMath(calcExpr) : (parseFloat(calcExpr) || Math.abs(Number(srcTx?.amount || 0))));

  const curVal = txObj
    ? (txObj.currency || "TWD")
    : (document.getElementById("qe-cur-sel")?.value || currentCurrency || "TWD");
  const unitLabel = curVal === "TWD" ? "元" : curVal;

  // 從備註中嘗試解析統編、地址或明細列
  let taxIdText = "";
  let addrText = "";
  const detailLines = [];
  String(noteVal || "").split(/\r?\n/).map(l => l.trim()).filter(Boolean).forEach(line => {
    const taxM = line.match(/統編[：:\s]*(\d{8})/);
    if (taxM) { taxIdText = taxM[1]; return; }
    const addrM = line.match(/(?:商家地址|地址)[：:\s]*(.+)/);
    if (addrM) { addrText = addrM[1].trim(); return; }
    detailLines.push(line);
  });

  const periodTitle = getRocBiMonthTitle(dateRaw);
  const barcodeSvg = buildBarcodeSvgHtml(rawNo || `${dateRaw}-${amtVal}`);
  const sourceLabel = rawNo ? "雲端發票 / 手機條碼" : "手動模擬明細";

  const wrap = document.createElement("div");
  wrap.id = "qe-inv-sim-modal";
  wrap.setAttribute("role", "dialog");
  wrap.setAttribute("aria-modal", "true");
  wrap.className = "fixed inset-0 bg-black/75 flex flex-col items-center justify-center p-5";
  wrap.style.zIndex = "88";

  wrap.innerHTML = `
    <div class="w-full max-w-[330px] flex flex-col items-center gap-3.5 animate-[sheetUp_.2s_ease]">
      <!-- 白色電子發票證明聯主體 -->
      <div class="w-full rounded-[24px] px-6 py-6 shadow-2xl space-y-3.5" style="background:#ffffff;color:#1f2937;">
        <div class="text-center space-y-1">
          <div class="text-[22px] font-black tracking-wide" style="color:#1f2937;">${esc(periodTitle)}</div>
          <div class="text-[26px] font-black tracking-wider font-mono leading-tight" style="color:#1f2937;">${esc(invFormatted)}</div>
        </div>

        <div class="space-y-1 text-[13px] font-bold pt-1" style="color:#374151;">
          <div class="flex justify-between items-center">
            <span>${esc(dateSlash)}</span>
            <span>${esc(timeFull)}</span>
          </div>
          <div class="flex justify-between items-center">
            <span>隨機碼 ****</span>
            <span>總計 ${Math.round(Number(amtVal) || 0).toLocaleString()} ${esc(unitLabel)}</span>
          </div>
          <div class="flex justify-between items-center">
            <span>${taxIdText ? `統編 ${esc(taxIdText)}` : (rawNo ? "格式 電子發票" : "狀態 模擬憑證")}</span>
            <span>${rawNo ? "尚未開獎" : "無發票號碼"}</span>
          </div>
        </div>

        <div class="py-1">
          ${barcodeSvg}
        </div>

        <div class="space-y-1 text-[12.5px] font-semibold leading-relaxed pt-0.5" style="color:#374151;">
          <div>商家名稱：${esc(merchVal)}</div>
          ${addrText ? `<div>商家地址：${esc(addrText)}</div>` : ""}
          <div>發票來源：${esc(sourceLabel)}</div>
          ${detailLines.length ? `
            <div class="pt-0.5">商品明細：</div>
            <div class="space-y-0.5 text-[12px]" style="color:#1f2937;">
              ${detailLines.map(l => `<div>${esc(l.startsWith("◎") ? l : "◎ " + l)}</div>`).join("")}
            </div>
          ` : `
            <div class="pt-0.5">商品明細：</div>
            <div class="text-[12px]" style="color:#1f2937;">◎ ${esc(merchVal)} ($${Math.round(Number(amtVal) || 0).toLocaleString()}) × 1 = $${Math.round(Number(amtVal) || 0).toLocaleString()}</div>
          `}
        </div>
      </div>

      <!-- 底部懸浮操作按鈕膠囊（對應參考圖下方刪除 / 解除綁定按鈕） -->
      <div class="flex items-center justify-center gap-5 px-5 py-2.5 rounded-2xl shadow-xl" style="background:#ffffff;color:#1f2937;">
        ${rawNo ? `
          <button type="button" id="qe-inv-sim-unlink" title="解除發票綁定" aria-label="解除發票綁定" class="p-2 rounded-xl hover:bg-slate-100 active:scale-95 transition-transform flex items-center justify-center" style="color:#374151;">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m18.84 12.25 1.72-1.71h-.02a5.004 5.004 0 0 0-.12-7.07 5.006 5.006 0 0 0-6.95 0l-1.72 1.71"/><path d="m5.17 11.75-1.71 1.71a5.004 5.004 0 0 0 .12 7.07 5.006 5.006 0 0 0 6.95 0l1.71-1.71"/><line x1="8" y1="2" x2="8" y2="5"/><line x1="2" y1="8" x2="5" y2="8"/><line x1="16" y1="19" x2="16" y2="22"/><line x1="19" y1="16" x2="22" y2="16"/></svg>
          </button>
        ` : `
          <button type="button" id="qe-inv-sim-addno" title="填入發票號碼" aria-label="填入發票號碼" class="px-3 py-1.5 rounded-xl text-xs font-extrabold" style="background:#f1f5f9;color:#0f172a;">
            補填號碼
          </button>
        `}
        <button type="button" id="qe-inv-sim-done" title="關閉發票預覽" aria-label="關閉發票預覽" class="px-4 py-1.5 rounded-xl text-xs font-extrabold" style="background:#1e293b;color:#ffffff;">
          關閉
        </button>
      </div>
    </div>`;

  document.body.appendChild(wrap);
  const close = () => wrap.remove();
  wrap.addEventListener("click", (e) => { if (e.target === wrap) close(); });
  wrap.querySelector("#qe-inv-sim-done").onclick = close;

  wrap.querySelector("#qe-inv-sim-addno")?.addEventListener("click", () => {
    const typed = prompt("請輸入要綁定的發票號碼（例如 HX65081784）：", "");
    if (typed && typed.trim()) {
      pendingInvoiceNo = typed.trim().toUpperCase();
      manualSimInvoiceOpen = false;
      renderInvoiceBadge();
      close();
      openSimulatedInvoicePopup(pendingInvoiceNo, txObj);
    }
  });

  wrap.querySelector("#qe-inv-sim-unlink")?.addEventListener("click", async () => {
    if (!confirm("確定要解除這筆紀錄的發票綁定嗎？")) return;
    if (txObj && txObj.id && auth.currentUser?.uid) {
      try {
        const st = window.__FINANCE_APP__?.getState?.();
        const isSh = st?.activeBookId && st.activeBookId !== "personal";
        const ref = isSh
          ? doc(db, "sharedBooks", st.activeBookId, "transactions", txObj.id)
          : doc(db, "users", auth.currentUser.uid, "transactions", txObj.id);
        await updateDoc(ref, { invoiceNo: "" });
        txObj.invoiceNo = "";
        window.__FINANCE_APP__?.refreshView?.();
        window.showToast("已解除發票綁定");
      } catch (err) {
        window.showToast("解除失敗，請稍後再試", true);
      }
    } else {
      pendingInvoiceNo = "";
      manualSimInvoiceOpen = false;
      renderInvoiceBadge();
      window.showToast("已解除發票號碼");
    }
    close();
  });
}

function renderInvoiceBadge() {
  const box = document.getElementById("qe-invoice-badge-wrap");
  if (!box) return;
  const shouldShow = !!pendingInvoiceNo;
  if (!shouldShow) {
    box.classList.add("hidden");
    box.innerHTML = "";
    return;
  }
  const hasNo = !!pendingInvoiceNo;
  const invFormatted = hasNo ? String(pendingInvoiceNo).replace(/^([A-Za-z]{2})(\d{8})$/, "$1-$2") : "（無發票號碼 · 手動模擬）";
  const dateVal = document.getElementById("qe-date-inp")?.value || editingTxSnapshot?.date || formatIsoDate(new Date());
  const timeVal = document.getElementById("qe-time-inp")?.value || editingTxSnapshot?.time || "";
  const merchVal = document.getElementById("qe-merchant-inp")?.value.trim() || document.getElementById("qe-name-input")?.value.trim() || editingTxSnapshot?.merchant || editingTxSnapshot?.name || "消費明細憑證";
  const amtVal = /[+\-*/×÷]/.test(calcExpr) ? evaluateSafeMath(calcExpr) : (parseFloat(calcExpr) || Math.abs(Number(editingTxSnapshot?.amount || 0)));
  const curVal = document.getElementById("qe-cur-sel")?.value || currentCurrency || "TWD";
  box.classList.remove("hidden");
  box.innerHTML = `
    <div class="p-3 rounded-2xl border space-y-2" style="background:color-mix(in srgb, var(--amber) 7%, var(--glass-flat));border-color:color-mix(in srgb, var(--amber) 32%, transparent)">
      <div class="flex items-center justify-between gap-2 pb-1.5 border-b" style="border-style:dashed">
        <span class="text-[11px] font-extrabold text-amber-400">🧾 電子發票證明聯（模擬）</span>
        <div class="flex items-center gap-1.5">
          <button type="button" id="qe-inv-open-sim" class="px-2 py-0.5 rounded-md btn-primary text-[10px] font-bold">放大樣式</button>
          ${hasNo ? `<button type="button" id="qe-inv-copy" class="px-2 py-0.5 rounded-md btn-secondary text-[10px] font-bold">複製號碼</button>` : `<button type="button" id="qe-inv-set-no" class="px-2 py-0.5 rounded-md btn-secondary text-[10px] font-bold">填寫號碼</button>`}
          <button type="button" id="qe-inv-clear" class="px-2 py-0.5 rounded-md btn-secondary text-[10px] font-bold text-rose-400">${hasNo ? "解除發票" : "收合模擬"}</button>
        </div>
      </div>
      <div class="text-center space-y-0.5 py-0.5 cursor-pointer" id="qe-inv-card-click">
        <div class="text-xs font-bold truncate">${esc(merchVal)}</div>
        <div class="text-base font-extrabold tracking-wider font-mono text-amber-400">${esc(invFormatted)}</div>
        <div class="text-[11px] text-slate-400">${esc(dateVal)} ${esc(timeVal)} · 總計 ${esc(curVal)} $${Math.round(Number(amtVal) || 0).toLocaleString()}</div>
      </div>
    </div>`;
  box.querySelector("#qe-inv-open-sim")?.addEventListener("click", () => openSimulatedInvoicePopup(pendingInvoiceNo));
  box.querySelector("#qe-inv-card-click")?.addEventListener("click", () => openSimulatedInvoicePopup(pendingInvoiceNo));
  const setNoBtn = box.querySelector("#qe-inv-set-no");
  if (setNoBtn) setNoBtn.onclick = () => {
    const typed = prompt("請輸入要綁定的發票號碼（例如 AB12345678）：", "");
    if (typed && typed.trim()) {
      pendingInvoiceNo = typed.trim().toUpperCase();
      manualSimInvoiceOpen = false;
      renderInvoiceBadge();
      window.showToast("已帶入發票號碼：" + pendingInvoiceNo);
    }
  };
  const copyBtn = box.querySelector("#qe-inv-copy");
  if (copyBtn) copyBtn.onclick = async () => {
    try {
      await navigator.clipboard.writeText(pendingInvoiceNo);
      window.showToast("已複製發票號碼：" + pendingInvoiceNo);
    } catch (e) {
      window.showToast("發票號碼：" + pendingInvoiceNo);
    }
  };
  const clrBtn = box.querySelector("#qe-inv-clear");
  if (clrBtn) clrBtn.onclick = () => {
    pendingInvoiceNo = "";
    manualSimInvoiceOpen = false;
    renderInvoiceBadge();
  };
}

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
      if (blob) {
        url = URL.createObjectURL(blob);
        photoUrlCache.set(tx.id, url);
        prunePhotoUrlCache();
      }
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
const CARD_BANK_MAP_KEY = "financeCardBankMapV1";
const CARD_GAP_EXCLUDED_KEY = "financeCardGapExcludedV1";
const SUPPORTED_CURRENCIES = ["TWD", "JPY", "KRW", "USD"];

let calcExpr = "";
let currentType = "支出";
let currentCurrency = "TWD";
let currencyManual = false;
let selectedMainCat = "";
let selectedSubCat = "";
let editingTxSnapshot = null;
let fanOpen = false;
let qeBooted = false;
let activeTypeFilter = "ALL";
let searchQuery = "";
let recentCats = [];
let lastCatAccMap = {};

let ledgerViewMode = "day";
let calendarExpanded = false;
let selectedIsoDay = formatIsoDate(new Date());

const DEFAULT_PRESETS = [
  { label: "早餐 55", type: "支出", amount: 55, mainCat: "飲食", subCat: "早餐", account: "現金", name: "早餐" },
  { label: "午餐 120", type: "支出", amount: 120, mainCat: "飲食", subCat: "午餐", account: "現金", name: "午餐" },
  { label: "飲料 45", type: "支出", amount: 45, mainCat: "飲食", subCat: "飲料/點心", account: "現金", name: "飲料" }
];

const CAT_COLORS = {
  "飲食": "#c98663", "交通": "#6694ad", "購物": "#be7a96", "娛樂": "#8e7eb3",
  "個人": "#5e9c96", "醫療": "#c96f6b", "家居": "#7983b5", "家庭": "#c4965a",
  "生活": "#639e85", "學習": "#678bb8", "寵物": "#c77988", "貓咪": "#c77988", "其他": "#7c8899"
};

const AUTO_CAT_PALETTE = [
  "#c98663","#6694ad","#be7a96","#8e7eb3","#5e9c96","#c96f6b",
  "#7983b5","#bfa05a","#639e85","#678bb8","#c77988","#9c7fb0",
  "#639ea8","#8ca367","#b37ca8","#cc9368"
];
function catColor(name) {
  if (name && CAT_COLORS[name]) return CAT_COLORS[name];
  if (!name) return "#7c8899";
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
  const st = window.__FINANCE_APP__?.getState?.();
  const accObj = (st?.globalData?.assets?.accounts || []).find(a => a.name === accName);
  if (accObj && accObj.currency && SUPPORTED_CURRENCIES.includes(accObj.currency)) {
    return accObj.currency;
  }
  if (accName.includes("日幣") || accName.includes("日圓") || accName.includes("JPY")) return "JPY";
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
  if (h >= 5 && h < 10) return { mainCat: "飲食", subCat: "早餐" };
  if (h >= 11 && h < 14) return { mainCat: "飲食", subCat: "午餐" };
  if (h >= 17 && h < 21) return { mainCat: "飲食", subCat: "晚餐" };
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

function getFxInfo(accOrName = "", fxRates) {
  const r = fxRates || { JPY: 0.21, KRW: 0.024, USD: 32.2 };
  const cur = typeof accOrName === "object"
    ? (accOrName?.currency && SUPPORTED_CURRENCIES.includes(accOrName.currency) ? accOrName.currency : detectCurrencyByAccount(accOrName?.name || ""))
    : detectCurrencyByAccount(accOrName);
  if (cur === "JPY") return { cur: "JPY", sym: "¥", rate: r.JPY };
  if (cur === "KRW") return { cur: "KRW", sym: "₩", rate: r.KRW };
  if (cur === "USD") return { cur: "USD", sym: "US$", rate: r.USD };
  return { cur: "TWD", sym: "NT$", rate: 1 };
}
function isSkippedAccount(state, acc) {
  return (state.hiddenAccounts || []).includes(acc.name) || ["股票代號", "股票名", "現值"].includes(acc.name) || acc.name.includes(".TW");
}
function accountKind(acc) {
  return {
    isSec: (acc.category === "證券" || acc.name.includes("證券") || acc.name.includes("借券")),
    isSpecial: (acc.category === "專戶" || acc.name === "國泰嚕哪基金" || acc.name === "彰化銀行(房貸)" || acc.name.includes("專用基金") || acc.name.includes("房貸專戶"))
  };
}
function isAccExcludedFromTotal(acc) {
  if (!acc) return false;
  if (acc.excludeFromTotal !== undefined) return !!acc.excludeFromTotal;
  return acc.category === "專戶";
}
function computeNetWorthForMonth(state, mIdx, monthStr) {
  const liveMap = computeLiveAccountBalances(state, mIdx, monthStr);
  const fxRates = state.forexRates;
  let nonSec = 0, secMkt = 0;
  (state.globalData?.assets?.accounts || []).forEach(acc => {
    if (isSkippedAccount(state, acc) || acc.archived) return;
    if (isAccExcludedFromTotal(acc)) return;
    const val = liveMap[acc.name] !== undefined ? liveMap[acc.name] : Number(acc.values?.[mIdx] || 0);
    const twd = val * getFxInfo(acc, fxRates).rate;
    const { isSec } = accountKind(acc);
    if (isSec) secMkt += twd;
    else nonSec += twd;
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

function alignSelectedDayToMonth(ymObj, monthAll) {
  if (!selectedIsoDay.startsWith(ymObj.prefix)) {
    const matchTx = monthAll.find(t => normalizeIsoDate(t.date).startsWith(ymObj.prefix));
    selectedIsoDay = matchTx ? normalizeIsoDate(matchTx.date) : `${ymObj.prefix}-01`;
  }
}

function renderMozeCalendar(ymObj, monthAll) {
  const gridEl = document.getElementById("moze-calendar-grid");
  const titleEl = document.getElementById("txt-selected-day-title");
  const chevEl = document.getElementById("ico-cal-chevron");
  if (!gridEl || !titleEl) return;

  alignSelectedDayToMonth(ymObj, monthAll);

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

  if (renderMozeCalendar._last !== calendarExpanded) {
    renderMozeCalendar._last = calendarExpanded;
    gridEl.classList.remove("cal-anim"); void gridEl.offsetWidth; gridEl.classList.add("cal-anim");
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

// ===== 帳戶總覽點擊查看該帳戶牽扯的所有帳務明細 =====
function openAccountLedgerSheet(accItem, mIdx, monthStr) {
  document.getElementById("acc-tx-detail-sheet")?.remove();
  const state = window.__FINANCE_APP__?.getState?.();
  if (!state) return;

  let scope = "month"; // "month" | "all"
  const sheet = document.createElement("div");
  sheet.id = "acc-tx-detail-sheet";
  sheet.setAttribute("role", "dialog");
  sheet.setAttribute("aria-modal", "true");
  sheet.className = "fixed inset-0 z-[65] bg-black/60 flex items-end sm:items-center justify-center p-0 sm:p-4";

  const renderContent = () => {
    const st = window.__FINANCE_APP__?.getState?.() || state;
    const targetYm = parseYmKeyFromLabel(monthStr);
    const myEmail = (st.currentUser?.email || "").toLowerCase();

    const pList = (st.personalTx || []).map(t => ({ ...t, _book: "personal" }));
    const sList = (st.sharedTx || []).filter(t => (t.payerEmail || "").toLowerCase() === myEmail).map(t => ({ ...t, _book: st.activeBookId }));
    const combined = [...pList, ...sList]
      .filter(t => t.account === accItem.name || t.toAccount === accItem.name)
      .filter(t => scope === "all" || !targetYm || parseYmKeyFromDateStr(t.date) === targetYm)
      .sort((a, b) => txToTimestamp(b) - txToTimestamp(a));

    let inSum = 0, outSum = 0;
    combined.forEach(t => {
      if (t.type === "餘額調整") return;
      const amt = Math.abs(Number(t.amount || 0));
      const fee = Math.abs(Number(t.fee || 0));
      const disc = Math.abs(Number(t.discount || 0));
      const netOut = Math.max(0, amt - disc) + fee;
      const netIn = Math.max(0, amt - disc);

      if (t.type === "轉帳") {
        if (t.account === accItem.name) outSum += netOut;
        if (t.toAccount === accItem.name) inSum += netIn;
      } else if (t.type === "轉出" || t.type === "支出" || t.type === "應付款項") {
        if (t.account === accItem.name) outSum += netOut;
      } else if (t.type === "轉入" || t.type === "收入" || t.type === "退款" || t.type === "應收款項") {
        if (t.account === accItem.name) inSum += netIn;
      }
    });

    const snapVal = Number(accItem.values?.[mIdx] || 0);
    const curVal = Number(accItem.val || 0);

    sheet.innerHTML = `
      <div class="modal-sheet w-full max-w-lg px-5 max-h-[90vh] text-xs">
        <div class="flex justify-between items-center border-b">
          <div class="min-w-0">
            <div class="flex items-center gap-1.5">
              <h3 class="text-base font-bold truncate">${esc(accItem.name)}</h3>
              <span class="cur-chip cur-${accItem.fx.cur} shrink-0">${esc(accItem.fx.cur)}</span>
            </div>
            <div class="text-[11px] text-slate-400 mt-0.5">${esc(accItem.category || "帳戶")} · 帳務流水明細（點擊可編輯）</div>
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            <button type="button" id="acctx-ren-btn" class="px-2.5 py-1 rounded-lg btn-secondary text-[11px] font-bold text-cyan-400">改名</button>
            <button type="button" id="acctx-adj-btn" class="px-2.5 py-1 rounded-lg btn-secondary text-[11px] font-bold">調整餘額</button>
            <button type="button" id="acctx-close-btn" class="text-slate-400 p-1">✕</button>
          </div>
        </div>

        <div class="modal-scroll-body space-y-2.5">
          <div class="flex items-center justify-between gap-2 p-2 rounded-xl bg-slate-800/40 border text-[11px]">
            <label class="inline-flex items-center gap-1.5 cursor-pointer font-bold">
              <input type="checkbox" id="acctx-excl-chk" ${isAccExcludedFromTotal(accItem) ? "checked" : ""}>
              <span>不計入總額</span>
            </label>
            <label class="inline-flex items-center gap-1.5 cursor-pointer font-bold">
              <input type="checkbox" id="acctx-arch-chk" ${accItem.archived ? "checked" : ""}>
              <span>封存並折疊</span>
            </label>
          </div>

          <div class="grid grid-cols-3 gap-1.5 text-center">
            <div class="p-2 rounded-xl bg-slate-800/40 border">
              <div class="text-[10px] text-slate-400">${scope === "month" ? "當月期初快照" : "當月期初快照"}</div>
              <div class="font-bold mt-0.5">${esc(accItem.fx.sym)} ${Math.round(snapVal).toLocaleString()}</div>
            </div>
            <div class="p-2 rounded-xl bg-slate-800/40 border">
              <div class="text-[10px] text-slate-400">${scope === "month" ? "本月流入 / 流出" : "已載入流入 / 流出"}</div>
              <div class="font-bold mt-0.5 text-[11px]">
                <span class="text-emerald-400">+${Math.round(inSum).toLocaleString()}</span> / <span class="text-rose-400">-${Math.round(outSum).toLocaleString()}</span>
              </div>
            </div>
            <div class="p-2 rounded-xl bg-cyan-500/10 border border-cyan-500/25">
              <div class="text-[10px] text-cyan-400">目前帳面餘額</div>
              <div class="font-extrabold mt-0.5 ${curVal < 0 ? "text-rose-400" : ""}">${esc(accItem.fx.sym)} ${Math.round(curVal).toLocaleString()}</div>
            </div>
          </div>

          <div class="flex items-center justify-between gap-2">
            <span class="font-bold text-slate-400">相關帳務（共 ${combined.length} 筆）</span>
            <div class="flex gap-1">
              <button type="button" data-scope="month" class="acctx-scope-btn px-2.5 py-1 rounded-lg font-bold ${scope === "month" ? "btn-primary" : "btn-secondary"}">當月 (${esc(monthStr)})</button>
              <button type="button" data-scope="all" class="acctx-scope-btn px-2.5 py-1 rounded-lg font-bold ${scope === "all" ? "btn-primary" : "btn-secondary"}">全部歷史</button>
            </div>
          </div>

          <div id="acctx-rows" class="space-y-1.5">
            ${combined.length ? combined.map((t, idx) => {
              const isIncomingTransfer = (t.type === "轉帳" && t.toAccount === accItem.name);
              const isIncoming = isIncomingTransfer || ["收入", "退款", "應收款項", "轉入"].includes(t.type);
              const amt = Math.abs(Number(t.amount || 0));
              const fee = Math.abs(Number(t.fee || 0));
              const disc = Math.abs(Number(t.discount || 0));
              const displayAmt = isIncoming ? Math.max(0, amt - disc) : (Math.max(0, amt - disc) + fee);
              const sign = isIncoming ? "+" : "-";
              const colorCls = isIncoming ? "text-emerald-400" : "text-rose-400";
              const xferDir = t.type === "轉帳"
                ? (t.account === accItem.name ? `轉出 → ${t.toAccount || ""}` : `轉入 ← ${t.account || ""}`)
                : `${t.mainCat || ""}${t.subCat ? " · " + t.subCat : ""}`;
              return `
                <button type="button" data-tx-idx="${idx}" class="acctx-item-btn w-full text-left p-2.5 rounded-xl bg-slate-800/40 border flex items-center justify-between gap-2">
                  <div class="min-w-0 flex-1">
                    <div class="font-bold text-sm truncate">${esc(t.name || t.subCat || t.mainCat || t.type)}</div>
                    <div class="text-[11px] text-slate-400 truncate mt-0.5">${esc(normalizeIsoDate(t.date))} ${esc(t.time || "")} · ${esc(xferDir)}${fee > 0 && !isIncoming ? `（含手續費 ${fee}）` : ""}${t.note ? " · " + esc(t.note) : ""}</div>
                  </div>
                  <div class="font-extrabold text-sm whitespace-nowrap shrink-0 ${colorCls}">${sign}${esc(t.currency || accItem.fx.cur)} ${Math.round(displayAmt).toLocaleString()}</div>
                </button>
              `;
            }).join("") : `<div class="text-center text-slate-400 py-8">此區間尚無與「${esc(accItem.name)}」相關的帳務紀錄</div>`}
          </div>
        </div>
      </div>
    `;

    sheet.querySelector("#acctx-close-btn").onclick = () => sheet.remove();
    sheet.querySelector("#acctx-excl-chk")?.addEventListener("change", async (ev) => {
      const checked = !!ev.target.checked;
      accItem.excludeFromTotal = checked;
      await window.__FINANCE_APP__?.setAccountFlags?.(accItem.name, { excludeFromTotal: checked });
      window.showToast(checked ? `「${accItem.name}」已設為不計入總額（反灰顯示）` : `「${accItem.name}」已恢復計入總額`);
    });
    sheet.querySelector("#acctx-arch-chk")?.addEventListener("change", async (ev) => {
      const checked = !!ev.target.checked;
      accItem.archived = checked;
      await window.__FINANCE_APP__?.setAccountFlags?.(accItem.name, { archived: checked });
      window.showToast(checked ? `「${accItem.name}」已封存並折疊` : `「${accItem.name}」已解除封存`);
    });
    sheet.querySelector("#acctx-ren-btn").onclick = async () => {
      const oldN = accItem.name;
      const nextN = prompt(`輸入「${oldN}」的新名稱（所有歷史記帳明細與連結也會一併改名）：`, oldN);
      if (nextN === null) return;
      const trimmed = nextN.trim();
      if (!trimmed || trimmed === oldN) return;
      if (window.__FINANCE_APP__?.renameAccount) {
        const ok = await window.__FINANCE_APP__.renameAccount(oldN, trimmed);
        if (ok) {
          accItem.name = trimmed;
          renderContent();
        }
      }
    };
    sheet.querySelector("#acctx-adj-btn").onclick = () => {
      sheet.remove();
      openAdjustAccountBalanceSheet(accItem, mIdx, monthStr);
    };
    sheet.querySelectorAll(".acctx-scope-btn").forEach(b => {
      b.onclick = async () => {
        scope = b.dataset.scope;
        if (scope === "all") {
          window.showToast("正在載入全部歷史明細...");
          await window.__FINANCE_APP__?.ensureAllTxLoaded?.(false);
        }
        renderContent();
      };
    });
    sheet.querySelectorAll(".acctx-item-btn").forEach(b => {
      b.onclick = () => {
        const tx = combined[parseInt(b.dataset.txIdx, 10)];
        if (tx) {
          sheet.remove();
          openQuickSheet(tx, null);
        }
      };
    });
  };

  sheet.addEventListener("click", (e) => { if (e.target === sheet) sheet.remove(); });
  document.body.appendChild(sheet);
  renderContent();
}

// ===== 卡費補水移除（僅從卡費補水清單隱藏，絕不刪除帳戶總覽的原始帳戶） =====
function getCardGapExcludedList() {
  try {
    const arr = JSON.parse(localStorage.getItem(CARD_GAP_EXCLUDED_KEY) || "[]");
    return Array.isArray(arr) ? arr : [];
  } catch (e) { return []; }
}
function saveCardGapExcludedList(list) {
  try { localStorage.setItem(CARD_GAP_EXCLUDED_KEY, JSON.stringify(list)); } catch (e) {}
}
function excludeFromCardGap(cardName) {
  if (!cardName) return;
  const list = getCardGapExcludedList();
  if (!list.includes(cardName)) {
    list.push(cardName);
    saveCardGapExcludedList(list);
  }
  patchLedgerAndBalances();
  window.showToast(`已從卡費補水移除「${cardName}」（原帳戶仍保留於帳戶總覽）`, false, () => {
    saveCardGapExcludedList(getCardGapExcludedList().filter(n => n !== cardName));
    patchLedgerAndBalances();
    window.showToast(`已恢復「${cardName}」至卡費補水`);
  });
}


function openMonthSummaryDetailSheet(monthStr, monthAll, expSum, incSum, excludedCnt, excludedOutSum, excludedInSum) {
  document.getElementById("month-summary-detail-sheet")?.remove();
  const isTransferOrAdvance = (tx) => {
    if (!tx) return false;
    const tp = String(tx.type || "").trim();
    if (["轉帳", "轉出", "轉入", "餘額調整", "代付"].includes(tp)) return true;
    const mc = String(tx.mainCat || "").trim();
    const sc = String(tx.subCat || "").trim();
    const nm = String(tx.name || "").trim();
    const tg = String(tx.tags || "").toLowerCase();
    if (["代付", "轉帳", "轉帳/調整", "餘額調整"].includes(mc)) return true;
    if (["代付", "轉帳", "轉帳/調整", "餘額調整"].includes(sc)) return true;
    if (["轉帳/調整", "餘額調整"].includes(nm)) return true;
    return tg.includes("代付");
  };

  let activeMode = "expense"; // "expense" | "income" | "excluded"
  let logicExpanded = false;
  try {
    if (localStorage.getItem("valtMsumLogicSeenV1") !== "1") {
      logicExpanded = true;
      localStorage.setItem("valtMsumLogicSeenV1", "1");
    }
  } catch (e) {}
  const netVal = Math.round(incSum - expSum);

  const sheet = document.createElement("div");
  sheet.id = "month-summary-detail-sheet";
  sheet.setAttribute("role", "dialog");
  sheet.setAttribute("aria-modal", "true");
  sheet.className = "fixed inset-0 z-[70] bg-black/65 flex items-end sm:items-center justify-center p-0 sm:p-4";

  const renderInner = () => {
    const expList = monthAll.filter(t => !isTransferOrAdvance(t) && (t.type === "支出" || t.type === "應付款項"));
    const incList = monthAll.filter(t => !isTransferOrAdvance(t) && (t.type === "收入" || t.type === "退款"));
    const excList = monthAll.filter(t => isTransferOrAdvance(t));

    const curList = activeMode === "expense" ? expList : (activeMode === "income" ? incList : excList);

    sheet.innerHTML = `
      <div class="modal-sheet w-full max-w-lg px-5 max-h-[90vh] text-xs">
        <div class="flex justify-between items-center border-b">
          <div>
            <h3 class="text-base font-bold">${esc(monthStr)} 收支統計與明細</h3>
            <div class="text-[11px] text-slate-400 mt-0.5">已排除「轉帳」與「代付」（含 #代付 標籤或代付類別）</div>
          </div>
          <button type="button" id="msum-close" class="text-slate-400 p-1">✕</button>
        </div>

        <div class="modal-scroll-body space-y-2.5">
          <div class="grid grid-cols-3 gap-1.5 text-center">
            <div class="p-2 rounded-xl bg-rose-500/10 border border-rose-500/25">
              <div class="text-[10px] text-rose-400 font-bold">本月總支出</div>
              <div class="font-extrabold text-sm mt-0.5 text-rose-400">NT$ ${Math.round(expSum).toLocaleString()}</div>
            </div>
            <div class="p-2 rounded-xl bg-emerald-500/10 border border-emerald-500/25">
              <div class="text-[10px] text-emerald-400 font-bold">本月總收入</div>
              <div class="font-extrabold text-sm mt-0.5 text-emerald-400">NT$ ${Math.round(incSum).toLocaleString()}</div>
            </div>
            <div class="p-2 rounded-xl bg-cyan-500/10 border border-cyan-500/25">
              <div class="text-[10px] text-cyan-400 font-bold">本月結餘</div>
              <div class="font-extrabold text-sm mt-0.5 ${netVal >= 0 ? "text-emerald-400" : "text-rose-400"}">${netVal >= 0 ? "+" : ""}NT$ ${netVal.toLocaleString()}</div>
            </div>
          </div>

          <div class="rounded-xl bg-slate-800/40 border text-[11px] text-slate-300 overflow-hidden">
            <button type="button" id="msum-logic-toggle" class="w-full px-2.5 py-2 flex items-center justify-between gap-2 text-left">
              <span class="font-bold text-amber-400 truncate">統計邏輯說明（已排除 ${excludedCnt} 筆轉帳/代付）</span>
              <span id="msum-logic-arrow" class="text-[10px] text-slate-400 shrink-0">${logicExpanded ? "收合 ▲" : "展開 ▼"}</span>
            </button>
            <div id="msum-logic-body" class="${logicExpanded ? "" : "hidden"} px-2.5 pb-2.5 space-y-1 border-t pt-1.5">
              <div>• 僅將非轉帳、非代付的「支出／應付款項」計入總支出；「收入／退款」計入總收入；結餘為「收入 − 支出」。</div>
              <div>• 本月已排除 <b>${excludedCnt}</b> 筆轉帳／代付紀錄（轉出/代付流出 $${Math.round(excludedOutSum).toLocaleString()}、轉入 $${Math.round(excludedInSum).toLocaleString()}），不影響收支與結餘。</div>
            </div>
          </div>

          <div class="grid grid-cols-3 gap-1.5">
            <button type="button" data-mmode="expense" class="msum-tab py-1.5 rounded-xl font-bold ${activeMode === "expense" ? "btn-primary" : "btn-secondary"}">支出 (${expList.length})</button>
            <button type="button" data-mmode="income" class="msum-tab py-1.5 rounded-xl font-bold ${activeMode === "income" ? "btn-primary" : "btn-secondary"}">收入 (${incList.length})</button>
            <button type="button" data-mmode="excluded" class="msum-tab py-1.5 rounded-xl font-bold ${activeMode === "excluded" ? "btn-primary" : "btn-secondary"}">轉帳/代付 (${excList.length})</button>
          </div>

          <div class="space-y-1.5">
            ${curList.length ? curList.map((t, idx) => {
              const isInc = (t.type === "收入" || t.type === "退款" || t.type === "轉入");
              const sign = activeMode === "excluded" ? "" : (isInc ? "+" : "-");
              const col = activeMode === "excluded" ? "text-amber-400" : (isInc ? "text-emerald-400" : "text-rose-400");
              return `
                <button type="button" data-midx="${idx}" class="msum-row w-full text-left p-2.5 rounded-xl bg-slate-800/40 border flex items-center justify-between gap-2">
                  <div class="min-w-0 flex-1">
                    <div class="font-bold text-sm truncate">${esc(t.name || t.subCat || t.mainCat || t.type)}</div>
                    <div class="text-[11px] text-slate-400 truncate mt-0.5">${esc(normalizeIsoDate(t.date))} · ${esc(t.type)} · ${esc(t.mainCat || "")}${t.subCat ? " · " + esc(t.subCat) : ""} · ${esc(t.account || "")}${t.toAccount ? " → " + esc(t.toAccount) : ""}${t.tags ? " · " + esc(t.tags) : ""}</div>
                  </div>
                  <div class="font-extrabold text-sm whitespace-nowrap shrink-0 ${col}">${sign}${esc(t.currency || "TWD")} ${Math.abs(Number(t.amount || 0)).toLocaleString()}</div>
                </button>
              `;
            }).join("") : `<div class="text-center text-slate-400 py-6">此分類目前沒有紀錄</div>`}
          </div>
        </div>
      </div>
    `;

    sheet.querySelector("#msum-close").onclick = () => sheet.remove();
    const logicToggle = sheet.querySelector("#msum-logic-toggle");
    if (logicToggle) {
      logicToggle.onclick = () => { logicExpanded = !logicExpanded; renderInner(); };
    }
    sheet.querySelectorAll(".msum-tab").forEach(b => {
      b.onclick = () => { activeMode = b.dataset.mmode; renderInner(); };
    });
    sheet.querySelectorAll(".msum-row").forEach(b => {
      b.onclick = () => {
        const tx = curList[parseInt(b.dataset.midx, 10)];
        if (tx) { sheet.remove(); openQuickSheet(tx, null); }
      };
    });
  };

  sheet.addEventListener("click", (e) => { if (e.target === sheet) sheet.remove(); });
  document.body.appendChild(sheet);
  renderInner();
}


function isDuplicateTxPair(a, b, mode = "standard") {
  if (!a || !b || a.id === b.id) return false;
  const dA = normalizeIsoDate(a.date);
  const dB = normalizeIsoDate(b.date);
  if (!dA || dA !== dB) return false;
  if (String(a.type || "") !== String(b.type || "")) return false;
  const amtA = Math.abs(Number(a.amount || 0));
  const amtB = Math.abs(Number(b.amount || 0));
  if (Math.abs(amtA - amtB) > 0.001) return false;
  if (String(a.account || "") !== String(b.account || "")) return false;
  if (String(a.toAccount || "") !== String(b.toAccount || "")) return false;
  if (String(a.mainCat || "") !== String(b.mainCat || "")) return false;
  if (String(a.subCat || "") !== String(b.subCat || "")) return false;
  if (String(a.name || "").trim() !== String(b.name || "").trim()) return false;
  if (String(a.note || "").trim() !== String(b.note || "").trim()) return false;
  const invA = String(a.invoiceNo || "").trim().toUpperCase();
  const invB = String(b.invoiceNo || "").trim().toUpperCase();
  if (invA !== invB) return false;
  if (mode === "strict") {
    return String(a.time || "") === String(b.time || "");
  }
  return true;
}

function findDuplicateGroups(txList, mode = "standard") {
  const sorted = (txList || []).slice().sort((a, b) => txToTimestamp(a) - txToTimestamp(b));
  const visited = new Set();
  const groups = [];

  for (let i = 0; i < sorted.length; i++) {
    const base = sorted[i];
    if (!base || visited.has(base.id)) continue;
    const cluster = [base];
    for (let j = i + 1; j < sorted.length; j++) {
      const cand = sorted[j];
      if (!cand || visited.has(cand.id)) continue;
      if (isDuplicateTxPair(base, cand, mode)) {
        cluster.push(cand);
      }
    }
    if (cluster.length > 1) {
      cluster.forEach(x => visited.add(x.id));
      // Keep the first (earliest) copy, mark rest as duplicates to remove
      groups.push({
        keep: cluster[0],
        remove: cluster.slice(1)
      });
    }
  }
  return groups;
}

function openDeduplicateTxModal(defaultMonthList, allBookList, monthStr) {
  document.getElementById("dedup-tx-modal")?.remove();
  let scope = "month"; // "month" | "all"
  let matchMode = "standard"; // "standard" | "strict"

  const wrap = document.createElement("div");
  wrap.id = "dedup-tx-modal";
  wrap.setAttribute("role", "dialog");
  wrap.setAttribute("aria-modal", "true");
  wrap.className = "fixed inset-0 z-[72] bg-black/65 flex items-end sm:items-center justify-center p-0 sm:p-4";

  const renderModal = async () => {
    const st = window.__FINANCE_APP__?.getState?.();
    const isSh = st?.activeBookId && st.activeBookId !== "personal";
    const pool = scope === "all"
      ? (isSh ? (st.sharedTx || allBookList) : (st.personalTx || allBookList))
      : defaultMonthList;

    const groups = findDuplicateGroups(pool, matchMode);
    const totalRemove = groups.reduce((acc, g) => acc + g.remove.length, 0);

    wrap.innerHTML = `
      <div class="modal-sheet w-full max-w-lg px-5 max-h-[90vh] text-xs">
        <div class="flex justify-between items-center border-b">
          <div>
            <h3 class="text-base font-bold text-cyan-400">偵測與清理重複明細</h3>
            <div class="text-[11px] text-slate-400 mt-0.5">每組重複紀錄會自動保留 1 筆，僅刪除多餘的重複項</div>
          </div>
          <button type="button" id="dedup-close" class="text-slate-400 p-1">✕</button>
        </div>

        <div class="modal-scroll-body space-y-2.5">
          <div class="flex items-center justify-between gap-2">
            <div class="flex gap-1">
              <button type="button" data-dscope="month" class="dedup-scope px-2.5 py-1 rounded-lg font-bold ${scope === "month" ? "btn-primary" : "btn-secondary"}">當月 (${esc(monthStr)})</button>
              <button type="button" data-dscope="all" class="dedup-scope px-2.5 py-1 rounded-lg font-bold ${scope === "all" ? "btn-primary" : "btn-secondary"}">已載入全部</button>
            </div>
            <div class="flex gap-1">
              <button type="button" data-dmode="standard" class="dedup-mode px-2 py-1 rounded-lg font-bold ${matchMode === "standard" ? "btn-primary" : "btn-secondary"}">同日同內容</button>
              <button type="button" data-dmode="strict" class="dedup-mode px-2 py-1 rounded-lg font-bold ${matchMode === "strict" ? "btn-primary" : "btn-secondary"}">含同時間</button>
            </div>
          </div>

          <div class="p-2.5 rounded-xl bg-amber-500/10 border border-amber-500/30 flex items-center justify-between gap-2">
            <div>
              <div class="font-bold text-amber-400">找到 ${groups.length} 組重複，共 ${totalRemove} 筆多餘紀錄</div>
              <div class="text-[11px] text-slate-300 mt-0.5">比對項目：日期、類型、金額、帳戶、類別、名稱、備註與發票號碼</div>
            </div>
            ${scope === "month" ? `<button type="button" id="dedup-load-all" class="px-2.5 py-1.5 rounded-lg btn-secondary font-bold shrink-0">載入全歷史</button>` : ""}
          </div>

          <div class="space-y-1.5">
            ${groups.length ? groups.map((g, idx) => {
              const k = g.keep;
              return `
                <div class="p-2.5 rounded-xl bg-slate-800/40 border space-y-1">
                  <div class="flex justify-between items-center gap-2 font-bold text-sm">
                    <span class="truncate">${esc(k.name || k.subCat || k.mainCat || k.type)}</span>
                    <span class="text-rose-400 shrink-0">刪 ${g.remove.length} 筆（留 1 筆）</span>
                  </div>
                  <div class="text-[11px] text-slate-400 truncate">${esc(normalizeIsoDate(k.date))} ${esc(k.time || "")} · ${esc(k.type)} · ${esc(k.account || "")} · ${esc(k.currency || "TWD")} ${Math.abs(Number(k.amount || 0)).toLocaleString()}${k.note ? " · " + esc(k.note) : ""}</div>
                </div>`;
            }).join("") : `<div class="text-center text-slate-400 py-8">目前範圍內未發現重複明細</div>`}
          </div>
        </div>

        <div class="modal-sticky-foot">
          <button type="button" id="dedup-exec-btn" ${totalRemove === 0 ? "disabled" : ""} class="w-full py-3 rounded-xl btn-primary font-bold ${totalRemove === 0 ? "opacity-40" : ""}">
            ${totalRemove > 0 ? `確認刪除 ${totalRemove} 筆重複紀錄` : "沒有可清理的重複紀錄"}
          </button>
        </div>
      </div>
    `;

    wrap.querySelector("#dedup-close").onclick = () => wrap.remove();
    wrap.querySelectorAll(".dedup-scope").forEach(b => {
      b.onclick = () => { scope = b.dataset.dscope; renderModal(); };
    });
    wrap.querySelectorAll(".dedup-mode").forEach(b => {
      b.onclick = () => { matchMode = b.dataset.dmode; renderModal(); };
    });
    wrap.querySelector("#dedup-load-all")?.addEventListener("click", async () => {
      window.showToast("正在載入全部歷史明細...");
      await window.__FINANCE_APP__?.ensureAllTxLoaded?.(false);
      scope = "all";
      renderModal();
    });

    wrap.querySelector("#dedup-exec-btn")?.addEventListener("click", async () => {
      if (!totalRemove || !auth.currentUser?.uid) return;
      if (!confirm(`確定要刪除這 ${totalRemove} 筆重複紀錄嗎？（每組皆會保留 1 筆原始紀錄）`)) return;
      const execBtn = wrap.querySelector("#dedup-exec-btn");
      execBtn.disabled = true;
      execBtn.textContent = "正在清理重複紀錄...";
      try {
        const uid = auth.currentUser.uid;
        const bookId = st?.activeBookId || "personal";
        const isSh = bookId !== "personal";
        let deletedCnt = 0;

        for (const g of groups) {
          for (const dup of g.remove) {
            if (!dup || !dup.id) continue;
            if (isSh) await deleteDoc(doc(db, "sharedBooks", bookId, "transactions", dup.id));
            else await deleteDoc(doc(db, "users", uid, "transactions", dup.id));
            window.__FINANCE_APP__?.removeLocalTx?.(dup.id, bookId);
            if (dup.hasPhoto) {
              PhotoDB.del(dup.id).catch(() => {});
              revokePhotoUrlById(dup.id);
            }
            deletedCnt++;
          }
        }
        wrap.remove();
        window.showToast(`已清理 ${deletedCnt} 筆重複明細`);
      } catch (err) {
        execBtn.disabled = false;
        execBtn.textContent = `確認刪除 ${totalRemove} 筆重複紀錄`;
        window.showToast("清理失敗：" + ((err && err.message) || "請檢查網路後再試"), true);
      }
    });
  };

  wrap.addEventListener("click", (e) => { if (e.target === wrap) wrap.remove(); });
  document.body.appendChild(wrap);
  renderModal();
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
  alignSelectedDayToMonth(ymObj, monthAll);

  const isTransferOrAdvance = (tx) => {
    if (!tx) return false;
    const tp = String(tx.type || "").trim();
    if (["轉帳", "轉出", "轉入", "餘額調整", "代付"].includes(tp)) return true;
    const mc = String(tx.mainCat || "").trim();
    const sc = String(tx.subCat || "").trim();
    const nm = String(tx.name || "").trim();
    const tg = String(tx.tags || "").toLowerCase();
    if (["代付", "轉帳", "轉帳/調整", "餘額調整"].includes(mc)) return true;
    if (["代付", "轉帳", "轉帳/調整", "餘額調整"].includes(sc)) return true;
    if (["轉帳/調整", "餘額調整"].includes(nm)) return true;
    return tg.includes("代付");
  };

  let expSum = 0, incSum = 0;
  let excludedOutSum = 0, excludedInSum = 0, excludedCnt = 0;
  monthAll.forEach(tx => {
    const amt = Math.abs(Number(tx.amount || 0));
    if (isTransferOrAdvance(tx)) {
      excludedCnt++;
      if (tx.type === "轉入" || tx.type === "收入") excludedInSum += amt;
      else excludedOutSum += amt;
      return;
    }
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

  const sumCard = document.getElementById("sticky-month-summary");
  if (sumCard) {
    sumCard.style.cursor = "pointer";
    sumCard.onclick = () => openMonthSummaryDetailSheet(monthStr, monthAll, expSum, incSum, excludedCnt, excludedOutSum, excludedInSum);
  }
  renderMozeCalendar(ymObj, monthAll);
  updateModeButtons();

  const kw = searchQuery.trim().toLowerCase();
  const filtered = monthAll.filter(tx => {
    if (ledgerViewMode === "day" && normalizeIsoDate(tx.date) !== selectedIsoDay) return false;
    if (activeTypeFilter !== "ALL" && tx.type !== activeTypeFilter) return false;
    if (!kw) return true;
    const hay = `${tx.name || ""} ${tx.mainCat || ""} ${tx.subCat || ""} ${tx.merchant || ""} ${tx.account || ""} ${tx.tags || ""} ${tx.invoiceNo || ""}`.toLowerCase();
    return hay.includes(kw);
  });

  prunePhotoUrlCache(new Set(filtered.filter(t => t.hasPhoto).map(t => t.id)));

  const cntEl = document.getElementById("txt-tx-count");
  if (cntEl) cntEl.textContent = `${filtered.length} 筆`;
  const dedupBtn = document.getElementById("btn-open-dedup-tx");
  if (dedupBtn) {
    dedupBtn.onclick = (ev) => {
      ev.stopPropagation();
      openDeduplicateTxModal(monthAll, sourceList, monthStr);
    };
  }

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
            <div class="flex justify-between items-center px-2 py-0.5 text-xs font-bold text-slate-400 border-b">
              <span>${esc(dKey)}</span>
              <span>日支出 NT$ ${Math.round(dayExp).toLocaleString()}</span>
            </div>`;
        }

        items.forEach(tx => {
          const isOut = (tx.type === "支出" || tx.type === "轉出" || tx.type === "應付款項");
          const isXfer = (tx.type === "轉帳" || tx.type === "轉出" || tx.type === "轉入");
          const sign = isXfer ? "" : (isOut ? "-" : "+");
          const colorCls = isXfer ? "text-cyan-400" : (isOut ? "text-rose-400" : "text-emerald-400");
          const vis = detectCategoryVisual(tx.mainCat, tx.subCat);
          const dotColor = vis.color || catColor(tx.mainCat);
          const initialChar = vis.glyph || (tx.mainCat || tx.type || "帳").slice(0, 1);
          const iconKey = tx.subCat ? makeSubIconKey(tx.mainCat || "", tx.subCat) : makeMainIconKey(tx.mainCat || "");
          const cachedIconUrl = iconKey ? catIconUrlCache.get(iconKey) : "";

          const wrap = document.createElement("div");
          wrap.className = "swipe-row-wrap";
          wrap.innerHTML = `
            <div class="swipe-action-bg">
              <span class="text-cyan-400">→ 編輯</span>
              <span class="text-rose-400">刪除 ←</span>
            </div>
            <div class="swipe-row-content px-3 py-2 flex justify-between items-center gap-2.5">
              <div class="tx-cat-avatar w-8 h-8 rounded-full overflow-hidden flex items-center justify-center text-white font-extrabold text-xs shrink-0" data-icon-key="${esc(iconKey)}" style="background-color:${cachedIconUrl ? "transparent" : dotColor}">
                ${cachedIconUrl ? `<img src="${cachedIconUrl}" alt="" style="width:100%;height:100%;object-fit:cover;border-radius:50%;display:block">` : esc(initialChar)}
              </div>
              <div class="min-w-0 flex-1">
                <div class="text-sm font-bold truncate leading-snug">${esc(tx.name || tx.subCat || tx.mainCat || tx.type)}${tx.hasPhoto ? ` <span class="qe-photo-badge" title="照片">📷</span>` : ""}</div>
                <div class="text-xs text-slate-400 truncate leading-tight mt-0.5">${esc(tx.mainCat || "")}${tx.subCat ? " · " + esc(tx.subCat) : ""} · ${esc(tx.account || "")}${tx.toAccount ? " → " + esc(tx.toAccount) : ""}${tx.project ? " · #" + esc(tx.project) : ""}${tx.invoiceNo ? ` · <button type="button" class="tx-inv-pill inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded bg-amber-500/15 text-amber-400 font-bold" data-txid="${esc(tx.id)}">🧾${esc(tx.invoiceNo)}</button>` : ""}${tx.note ? " · " + esc(tx.note) : ""}</div>
              </div>
              <div class="text-sm font-extrabold whitespace-nowrap shrink-0 ${colorCls}">${sign}${esc(tx.currency || "TWD")} ${Math.abs(Number(tx.amount || 0)).toLocaleString()}</div>
            </div>`;

          const avEl = wrap.querySelector(".tx-cat-avatar");
          if (avEl && iconKey && !cachedIconUrl) {
            hydrateCategoryIconEl(avEl, iconKey, tx.mainCat || "", tx.subCat || "");
          }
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
              window.__FINANCE_APP__?.removeLocalTx?.(tx.id, bookId);
              if (tx.hasPhoto) { PhotoDB.del(tx.id).catch(() => {}); revokePhotoUrlById(tx.id); }

              window.showToast("已刪除紀錄", false, async () => {
                const restoredRef = isShared
                  ? await addDoc(collection(db, "sharedBooks", bookId, "transactions"), backupCopy)
                  : await addDoc(collection(db, "users", uid, "transactions"), backupCopy);
                window.__FINANCE_APP__?.upsertLocalTx?.({ id: restoredRef.id, ...backupCopy }, bookId);
                window.showToast("已復原紀錄");
              });
            } else if (lockedAxis === "x" && curDx > 55) {
              openQuickSheet(tx, null);
            }
            curDx = 0;
            lockedAxis = null;
          });
          content.querySelector(".tx-inv-pill")?.addEventListener("click", (ev) => {
            ev.stopPropagation();
            openSimulatedInvoicePopup(tx.invoiceNo, tx);
          });
          content.addEventListener("click", () => openQuickSheet(tx, null));
          grpWrap.appendChild(wrap);
        });

        listEl.appendChild(grpWrap);
      });
    }
  }

  const liveMap = computeLiveAccountBalances(state, mIdx, monthStr);
  const fxRates = state.forexRates || { JPY: 0.21, KRW: 0.024, USD: 32.2 };
  const getFx = (accOrName = "") => getFxInfo(accOrName, fxRates);

  let nonSec = 0, secMkt = 0;
  const cats = {};
  const archivedItems = [];
  const assetsEl = document.getElementById("assets-list");
  if (assetsEl) {
    assetsEl.innerHTML = "";
    const accList = state.globalData?.assets?.accounts || [];
    if (!accList.length) {
      assetsEl.innerHTML = `<div class="glass-card p-5 text-center text-xs text-slate-400">尚未建立任何帳戶，請點上方「+ 新增帳戶」開始設定您的現金、銀行或信用卡帳戶。</div>`;
    } else {
      accList.forEach(acc => {
        if (isSkippedAccount(state, acc)) return;
        const val = liveMap[acc.name] !== undefined ? liveMap[acc.name] : Number(acc.values?.[mIdx] || 0);
        const fx = getFx(acc);
        const twdVal = val * fx.rate;
        const exclTotal = isAccExcludedFromTotal(acc);
        const itemObj = { ...acc, val, fx, twdVal, exclTotal };
        if (acc.archived) {
          archivedItems.push(itemObj);
          return;
        }
        const { isSec } = accountKind(acc);
        if (!exclTotal) {
          if (isSec) secMkt += twdVal;
          else nonSec += twdVal;
        }
        if (!cats[acc.category]) cats[acc.category] = [];
        cats[acc.category].push(itemObj);
      });
    }

    const s = state.globalData?.salary || {};
    const port = state.portfolioByMonth?.[monthStr] || [];
    let portMktTwd = 0;
    let secCost = 0;
    port.forEach(x => {
      const isUsd = x.currency === "USD" || (!String(x.ticker || "").endsWith(".TW") && !String(x.ticker || "").endsWith(".TWO") && /^[A-Z]/.test(String(x.ticker || "")));
      const rate = isUsd ? (fxRates.USD || 32.2) : 1;
      portMktTwd += (Number(x.price) || 0) * (Number(x.shares) || 0) * rate;
      secCost += (Number(x.cost) || 0) * rate;
    });
    if (port.length > 0 && portMktTwd > 0 && secMkt === 0) {
      secMkt = portMktTwd;
    }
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
      card.innerHTML = `<div class="flex justify-between text-xs text-slate-400 font-bold pb-1 border-b"><span>${esc(cName)}</span><span>NT$ ${Math.round(sub).toLocaleString()}</span></div>`;
      items.forEach(it => {
        const rowWrap = document.createElement("div");
        rowWrap.className = "asset-swipe-wrap";
        rowWrap.innerHTML = `
          <div class="asset-swipe-bg text-xs font-extrabold">
            <button type="button" class="btn-adj-acc px-2.5 py-1 rounded-lg btn-primary text-[11px]">調整餘額</button>
            <button type="button" class="btn-adj-acc px-2.5 py-1 rounded-lg btn-primary text-[11px]">調整餘額</button>
          </div>
          <div class="asset-swipe-fg flex justify-between items-center py-1.5 px-1 border-b last:border-0 cursor-pointer ${it.exclTotal ? "opacity-55 grayscale" : ""}">
            <div class="min-w-0 flex-1 pr-2">
              <div class="flex items-center gap-1.5 min-w-0">
                <span class="text-sm font-medium truncate ${it.exclTotal ? "text-slate-400" : ""}">${esc(it.name)}</span>
                <span class="cur-chip cur-${it.fx.cur} shrink-0">${it.fx.cur}</span>
                ${it.exclTotal ? `<span class="text-[10px] px-1.5 py-0.5 rounded bg-slate-500/20 text-slate-400 font-bold shrink-0">不計入總額</span>` : ""}
              </div>
              ${(() => {
                const { isSec } = accountKind(it);
                if (!isSec) return "";
                const hList = (state.portfolioByMonth?.[monthStr] || []).filter(p => p.account === it.name);
                if (!hList.length) return `<div class="text-[10px] text-amber-400 mt-0.5">尚未連動持股（點上方「持股管理」維護）</div>`;
                const hCost = hList.reduce((s, p) => s + (Number(p.cost) || 0), 0);
                return `<div class="text-[10px] text-slate-400 mt-0.5">持股 ${hList.length} 檔 · 成本 ${it.fx.sym}${Math.round(hCost).toLocaleString()}</div>`;
              })()}
            </div>
            <div class="text-right shrink-0 flex items-center gap-1.5">
              <div>
                <span class="font-bold whitespace-nowrap ${it.val < 0 ? "text-rose-400" : ""}">${it.fx.sym} ${Math.round(it.val).toLocaleString()}</span>
                ${(() => {
                  const { isSec } = accountKind(it);
                  const hList = isSec ? (state.portfolioByMonth?.[monthStr] || []).filter(p => p.account === it.name) : [];
                  if (!hList.length) return "";
                  const hCost = hList.reduce((s, p) => s + (Number(p.cost) || 0), 0);
                  const pl = Math.round(it.val - hCost);
                  return `<div class="text-[10px] font-bold ${pl >= 0 ? "text-emerald-400" : "text-rose-400"}">${pl >= 0 ? "+" : ""}${it.fx.sym}${pl.toLocaleString()}</div>`;
                })()}
              </div>
              <span class="text-slate-400 text-xs">›</span>
            </div>
          </div>`;
        const fg = rowWrap.querySelector(".asset-swipe-fg");
        let sx = 0, sy = 0, dxCur = 0, axis = null, didSwipe = false;
        fg.addEventListener("touchstart", (e) => {
          sx = e.touches[0].clientX; sy = e.touches[0].clientY; dxCur = 0; axis = null; didSwipe = false;
        }, { passive: true });
        fg.addEventListener("touchmove", (e) => {
          const dx = e.touches[0].clientX - sx;
          const dy = e.touches[0].clientY - sy;
          if (!axis && (Math.abs(dx) > 10 || Math.abs(dy) > 10)) axis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
          if (axis === "x") {
            dxCur = dx;
            didSwipe = true;
            rowWrap.classList.add("swiping");
            fg.style.transform = `translateX(${Math.max(-76, Math.min(76, dxCur))}px)`;
          }
        }, { passive: true });
        fg.addEventListener("touchend", () => {
          if (axis === "x" && Math.abs(dxCur) > 45) {
            fg.style.transform = `translateX(${dxCur > 0 ? 72 : -72}px)`;
          } else {
            fg.style.transform = "";
            rowWrap.classList.remove("swiping");
          }
          axis = null; dxCur = 0;
        });
        fg.addEventListener("click", () => {
          if (didSwipe) { didSwipe = false; return; }
          if (fg.style.transform) {
            fg.style.transform = "";
            rowWrap.classList.remove("swiping");
            return;
          }
          openAccountLedgerSheet(it, mIdx, monthStr);
        });
        rowWrap.querySelectorAll(".btn-adj-acc").forEach(b => b.addEventListener("click", (ev) => {
          ev.stopPropagation();
          fg.style.transform = "";
          rowWrap.classList.remove("swiping");
          openAdjustAccountBalanceSheet(it, mIdx, monthStr);
        }));
        card.appendChild(rowWrap);
      });
      assetsEl.appendChild(card);
    }

    if (archivedItems.length > 0) {
      const archCard = document.createElement("div");
      archCard.className = "glass-card p-3 space-y-2 text-sm";
      const isOpen = !!window.__archivedCardExpanded;
      archCard.innerHTML = `
        <button type="button" id="btn-toggle-archived-acc" class="w-full flex justify-between items-center text-xs text-slate-400 font-extrabold py-0.5">
          <span>${isOpen ? "−" : "+"} 封存 (${archivedItems.length})</span>
          <span>不計入總額</span>
        </button>
        <div id="archived-acc-list" class="${isOpen ? "space-y-1 pt-1 border-t" : "hidden"}"></div>`;
      const archListEl = archCard.querySelector("#archived-acc-list");
      archivedItems.forEach(it => {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "w-full flex justify-between items-center py-1.5 px-1.5 rounded-xl bg-slate-800/30 border-b last:border-0 text-left opacity-65 grayscale";
        row.innerHTML = `
          <div class="min-w-0 flex-1 pr-2">
            <div class="flex items-center gap-1.5 min-w-0">
              <span class="text-sm font-medium truncate text-slate-300">${esc(it.name)}</span>
              <span class="cur-chip cur-${it.fx.cur} shrink-0">${it.fx.cur}</span>
            </div>
          </div>
          <span class="font-bold whitespace-nowrap text-slate-400 shrink-0">${it.fx.sym} ${Math.round(it.val).toLocaleString()} ›</span>`;
        row.addEventListener("click", () => openAccountLedgerSheet(it, mIdx, monthStr));
        archListEl.appendChild(row);
      });
      archCard.querySelector("#btn-toggle-archived-acc")?.addEventListener("click", () => {
        window.__archivedCardExpanded = !window.__archivedCardExpanded;
        patchLedgerAndBalances();
      });
      assetsEl.appendChild(archCard);
    }
  }

  // ===== 卡費補水：僅顯示 category === "信用卡"，排除電子票證（悠遊卡等） =====
  const gapEl = document.getElementById("card-gap-list");
  if (gapEl) {
    let savedMap = {};
    try { savedMap = JSON.parse(localStorage.getItem(CARD_BANK_MAP_KEY) || "{}"); } catch (e) {}
    const excludedCards = getCardGapExcludedList();

    const allAccs = (state.globalData?.assets?.accounts || []).filter(a => !isSkippedAccount(state, a));
    const allCreditCards = allAccs.filter(a => a.category === "信用卡");
    const cards = allCreditCards.filter(a => !excludedCards.includes(a.name));
    const hiddenCardAccs = allCreditCards.filter(a => excludedCards.includes(a.name));
    const banks = allAccs.filter(a => a.category === "銀行" || a.category === "現金");

    const defaultPairs = {
      "台新GOGO卡": "台新Richart網銀",
      "聯邦賴點卡": "NewNewBank",
      "國泰CUBE卡": "國泰交割戶",
      "彰銀MY購卡": "彰化銀行(信用)",
      "永豐DaWAY": "永豐銀行",
      "中國信託秀泰卡": "中國信託HB",
      "玉山Unicard": "玉山銀行"
    };

    const restoreBarHtml = hiddenCardAccs.length ? `
      <div class="p-2 rounded-xl bg-slate-800/40 border flex items-center justify-between gap-2 text-[11px]">
        <span class="text-slate-400">已隱藏 ${hiddenCardAccs.length} 張信用卡試算</span>
        <button type="button" id="btn-restore-cardgap" class="px-2.5 py-1 rounded-lg btn-secondary font-bold text-cyan-400">全部恢復顯示</button>
      </div>` : "";

    if (!cards.length) {
      gapEl.innerHTML = restoreBarHtml + `<div class="text-xs text-slate-400 py-4 text-center">目前沒有顯示中的信用卡試算（僅篩選「信用卡」分類，已排除悠遊卡等電子票證）。</div>`;
    } else if (!banks.length) {
      gapEl.innerHTML = restoreBarHtml + `<div class="text-xs text-slate-400 py-4 text-center">請先新增至少一個「銀行」或「現金」帳戶作為扣款帳戶。</div>`;
    } else {
      gapEl.innerHTML = restoreBarHtml + cards.map(c => {
        const chosenBank = savedMap[c.name] || (banks.find(b => b.name === defaultPairs[c.name])?.name) || banks[0].name;
        const bBal = Number(liveMap[chosenBank] || 0);
        const cDue = Math.abs(Number(liveMap[c.name] || 0));
        const need = Math.max(0, cDue - bBal);
        return `
          <div class="p-2.5 rounded-xl border ${need > 0 ? "bg-rose-500/10 border-rose-500/30" : "bg-slate-800/40"} text-xs space-y-1.5">
            <div class="flex justify-between items-center gap-2 font-bold text-sm">
              <span class="truncate">${esc(c.name)}</span>
              <div class="flex items-center gap-2 shrink-0">
                <span class="${need > 0 ? "text-rose-400" : "text-emerald-400"}">${need > 0 ? "需補 NT$ " + Math.round(need).toLocaleString() : "餘額充足"}</span>
                <button type="button" data-hide-card="${esc(c.name)}" class="hide-card-gap px-2 py-0.5 rounded-lg btn-secondary text-slate-300 text-xs font-bold" title="僅從補水試算移除，不刪除原帳戶">移除</button>
              </div>
            </div>
            <div class="flex items-center justify-between gap-2 text-slate-400">
              <div class="flex items-center gap-1 min-w-0">
                <span class="shrink-0">扣款戶：</span>
                <select data-card="${esc(c.name)}" class="card-bank-sel p-1 text-xs font-semibold truncate">
                  ${banks.map(b => `<option value="${esc(b.name)}" ${b.name === chosenBank ? "selected" : ""}>${esc(b.name)} ($${Math.round(Number(liveMap[b.name] || 0)).toLocaleString()})</option>`).join("")}
                </select>
              </div>
              <span class="shrink-0">應繳：$${Math.round(cDue).toLocaleString()}</span>
            </div>
          </div>`;
      }).join("");

      gapEl.querySelectorAll(".card-bank-sel").forEach(sel => {
        sel.addEventListener("change", () => {
          savedMap[sel.dataset.card] = sel.value;
          try { localStorage.setItem(CARD_BANK_MAP_KEY, JSON.stringify(savedMap)); } catch (e) {}
          patchLedgerAndBalances();
        });
      });

      gapEl.querySelectorAll(".hide-card-gap").forEach(btn => {
        btn.addEventListener("click", () => excludeFromCardGap(btn.dataset.hideCard));
      });
    }

    gapEl.querySelector("#btn-restore-cardgap")?.addEventListener("click", () => {
      saveCardGapExcludedList([]);
      patchLedgerAndBalances();
      window.showToast("已恢復所有信用卡至補水試算");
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
      return `<div class="flex items-center justify-between text-xs py-0.5 border-b last:border-0">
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
  const colsCnt = Math.max(1, series.length);
  barsBox.innerHTML = `<div style="display:grid;grid-template-columns:repeat(${colsCnt},minmax(0,1fr));gap:8px;align-items:end;height:132px;padding-top:16px">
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
  const deltaHtml = `<div class="flex items-center justify-between text-xs font-semibold pt-2 border-t">
    <span class="text-slate-400">較上月（${esc(prev.label)}）</span>
    <span style="color:${up ? "var(--green)" : "var(--red)"}">${up ? "▲ +" : "▼ -"}NT$ ${Math.abs(Math.round(delta)).toLocaleString()}（${up ? "+" : "-"}${Math.abs(pct).toFixed(1)}%）</span>
  </div>`;

  lineBox.innerHTML = `
    <svg viewBox="0 0 ${w} ${h}" style="width:100%;height:auto;overflow:visible">
      <defs>
        <linearGradient id="qe-nw-grad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" style="stop-color:var(--accent);stop-opacity:.22" />
          <stop offset="100%" style="stop-color:var(--accent);stop-opacity:0" />
        </linearGradient>
      </defs>
      <path d="${areaPath}" fill="url(#qe-nw-grad)" />
      <polyline fill="none" style="stroke:var(--accent)" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" points="${linePts}" />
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

let qeCatExpanded = false;
let fanDrag = null;
let fanExpanded = null;
let fanHotMain = null;
let fanHotSub = null;
let fanOriginX = 0;
const FAN_RING_R = [214, 272, 330, 388, 446];
const FAN_SEP_R = 184;
const FAN_NODE_H = 44;
const SVG_NS = "http://www.w3.org/2000/svg";

function fanMainPos(i, n) {
  const cnt = Math.max(2, n);
  const deg = -165 + (150 * i) / (cnt - 1);
  const rad = (deg * Math.PI) / 180;
  const r = i % 2 === 0 ? 92 : 160;
  return { deg, fx: Math.cos(rad) * r, fy: Math.sin(rad) * r };
}
function fanLabelW(label) { return Math.min(124, 34 + 14 * String(label || "").length); }
function fanBounds(vw, originX) {
  const ox = originX || vw / 2;
  return { minFx: -(ox - 44), maxFx: vw - ox - 44, maxUp: Math.max(260, window.innerHeight - 190) };
}
function fanRingPoints(r, vw, originX) {
  const b = fanBounds(vw, originX), pts = [];
  for (let deg = -176; deg <= -4; deg += 1.5) {
    const rad = (deg * Math.PI) / 180;
    const fx = Math.cos(rad) * r, fy = Math.sin(rad) * r;
    if (fx < b.minFx - 20 || fx > b.maxFx + 20 || -fy > b.maxUp + 20) { pts.push(null); continue; }
    pts.push([fx, fy]);
  }
  return pts;
}
function fanRingPath(r, vw, originX) {
  let d = "", pen = false;
  fanRingPoints(r, vw, originX).forEach(pt => {
    if (!pt) { pen = false; return; }
    d += `${pen ? "L" : "M"}${pt[0].toFixed(1)},${pt[1].toFixed(1)} `;
    pen = true;
  });
  return d.trim();
}
function fanDrawRings(usedRings) {
  const svg = document.getElementById("qe-fan-svg");
  if (!svg) return;
  svg.querySelectorAll(".qe-ring").forEach(n => n.remove());
  const vw = window.innerWidth;
  const add = (r, cls) => {
    const d = fanRingPath(r, vw, fanOriginX);
    if (!d) return;
    const el = document.createElementNS(SVG_NS, "path");
    el.setAttribute("d", d);
    el.setAttribute("class", "qe-ring " + cls);
    svg.insertBefore(el, svg.firstChild);
  };
  add(FAN_SEP_R, "sep");
  [...usedRings].sort((a, b) => a - b).forEach(ri => add(FAN_RING_R[ri] + 29, "orbit"));
}

function fanSubLayout(subs, parentDeg, vw, originX) {
  const count = subs.length;
  const b = fanBounds(vw, originX);
  const mains = [];
  for (let i = 0; i < 6; i++) mains.push({ ...fanMainPos(i, 6), w: 96 });

  const widths = subs.map(fanLabelW);
  const avgW = widths.reduce((a, c) => a + c, 0) / (widths.length || 1);
  const maxW = Math.max(...widths, 60);
  const baseW = Math.min(maxW, avgW * 1.25 + 8);

  const cands = [];
  FAN_RING_R.forEach((r, ri) => {
    for (let deg = -168; deg <= -12; deg += 3) {
      const rad = (deg * Math.PI) / 180;
      const fx = Math.cos(rad) * r, fy = Math.sin(rad) * r;
      if (fx < b.minFx || fx > b.maxFx || -fy > b.maxUp) continue;
      cands.push({ ri, deg, fx, fy, w: baseW, score: Math.abs(deg - parentDeg) + ri * 45 });
    }
  });
  cands.sort((x, y) => x.score - y.score);

  const overlap = (a, o, f) =>
    Math.abs(a.fx - o.fx) < ((a.w + o.w) / 2) * f + 6 && Math.abs(a.fy - o.fy) < FAN_NODE_H * Math.max(f, .8);

  let chosen = [];
  for (const f of [1, .88, .76, .64]) {
    chosen = [];
    for (const c of cands) {
      if (chosen.length >= count) break;
      if (mains.some(m => overlap(c, m, f))) continue;
      if (chosen.some(o => overlap(c, o, f))) continue;
      chosen.push(c);
    }
    if (chosen.length >= count) break;
  }
  if (chosen.length < count) {
    const rest = cands.filter(c => !chosen.includes(c));
    for (const c of rest) { if (chosen.length >= count) break; chosen.push(c); }
  }
  chosen.sort((x, y) => x.ri - y.ri || x.deg - y.deg);
  return chosen.map((c, i) => ({ i, fx: c.fx, fy: c.fy, ri: c.ri }));
}

function fanTick() {
  try { window.haptic ? window.haptic(6) : (navigator.vibrate && navigator.vibrate(6)); } catch (e) {}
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
  el.style.setProperty("--cc", color || "#528580");
  if (el._key !== key) {
    el.classList.remove("on");
    void el.getBoundingClientRect();
    el._key = key;
  }
  el.classList.add("on");
}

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
    t = `滑向子類別（回中央「＋」可重選主類別）`;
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
  if (layer) { layer.querySelectorAll(".qe-sub").forEach(n => n.remove()); layer.classList.remove("has-sub"); }
  document.querySelectorAll("#qe-fan-svg .qe-ring").forEach(n => n.remove());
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
  const layout = fanSubLayout(it.subs, node._deg, window.innerWidth, fanOriginX);
  layer.classList.add("has-sub");
  fanDrawRings(new Set(layout.map(p => p.ri)));
  layout.forEach(p => {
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

  const btn = document.getElementById("qe-center-fan-btn");
  if (btn) {
    const br = btn.getBoundingClientRect();
    if (Math.hypot(x - (br.left + br.width / 2), y - (br.top + br.height / 2)) < 46) {
      if (fanExpanded) collapseFanSubs();
      setFanHot(null, null);
      return;
    }
  }

  if (fanExpanded) {
    const onParent = fanHit(".qe-main", x, y) === fanExpanded;
    setFanHot(onParent ? fanExpanded : null, null);
    return;
  }

  const main = fanHit(".qe-main", x, y);
  if (main) {
    expandFanSubs(main);
    if (main !== fanHotMain || fanHotSub) fanTick();
    setFanHot(main, null);
    return;
  }
  setFanHot(null, null);
}

function fanDragRelease() {
  const d = fanDrag;
  fanDrag = null;
  if (!d || !d.long || !fanOpen) return;
  if (fanHotSub && fanExpanded) { fanCommit(fanExpanded._item, fanHotSub._sub); return; }
  if (fanHotMain) { fanCommit(fanHotMain._item); return; }
  if (d.moved) closeFanMenu();
}

function openFanMenu() {
  const fanLayer = document.getElementById("qe-fan-layer");
  const backdrop = document.getElementById("qe-fan-backdrop");
  const btn = document.getElementById("qe-center-fan-btn");
  if (!fanLayer || !backdrop) return;

  const items = getTopFanItems();
  fanLayer.innerHTML = '<svg id="qe-fan-svg" aria-hidden="true"><path id="qe-line-stem" pathLength="1"></path><path id="qe-line-sub" pathLength="1"></path></svg>';
  fanExpanded = null; fanHotMain = null; fanHotSub = null;
  fanLayer.classList.remove("has-sub");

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
    const mp = fanMainPos(i, items.length);
    const deg = mp.deg, fx = mp.fx, fy = mp.fy;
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

function setKeypadCollapsed(collapsed) {
  const card = document.getElementById("qe-sheet-card");
  const label = document.getElementById("qe-kp-bar-label");
  if (!card) return;
  card.classList.toggle("is-kp-collapsed", !!collapsed);
  if (label) label.textContent = collapsed ? "展開計算機鍵盤（加減乘除）" : "收合計算機鍵盤";
}

function buildQuickEntryUI() {
  if (document.getElementById("qe-modal")) return;
  bindCategoryIconManagerUI();

  const setCalExpanded = (v) => {
    if (calendarExpanded === v) return;
    calendarExpanded = v;
    patchLedgerAndBalances();
    if (window.lucide) window.lucide.createIcons();
  };
  document.getElementById("cal-drag-handle")?.addEventListener("click", () => setCalExpanded(!calendarExpanded));
  (() => {
    const card = document.getElementById("moze-calendar-card");
    if (!card) return;
    let sx = 0, sy = 0, on = false;
    card.addEventListener("touchstart", (e) => {
      if (e.touches.length !== 1) { on = false; return; }
      sx = e.touches[0].clientX; sy = e.touches[0].clientY; on = true;
    }, { passive: true });
    card.addEventListener("touchend", (e) => {
      if (!on) return; on = false;
      const t = e.changedTouches[0], dx = t.clientX - sx, dy = t.clientY - sy;
      if (Math.abs(dy) > 28 && Math.abs(dy) > Math.abs(dx) * 1.3) {
        setCalExpanded(dy > 0);
        return;
      }
      if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.3) {
        const stepDays = dx < 0 ? 7 : -7;
        const [sy0, sm0, sd0] = (selectedIsoDay || formatIsoDate(new Date())).split("-").map(Number);
        const baseD = new Date(sy0 || new Date().getFullYear(), (sm0 || (new Date().getMonth() + 1)) - 1, sd0 || new Date().getDate());
        baseD.setDate(baseD.getDate() + stepDays);
        const nextIso = formatIsoDate(baseD);
        selectedIsoDay = nextIso;
        ledgerViewMode = "day";
        const selMonth = document.getElementById("select-month");
        if (selMonth) {
          const targetYm = nextIso.slice(0, 7);
          let foundIdx = -1;
          Array.from(selMonth.options).forEach((o, i) => {
            const ym = parseYmKeyFromLabel(o.text).replace("/", "-");
            if (ym === targetYm) foundIdx = i;
          });
          if (foundIdx >= 0 && selMonth.value !== String(foundIdx)) {
            selMonth.value = String(foundIdx);
            selMonth.dispatchEvent(new Event("change"));
            window.__FINANCE_APP__?.ensureMonthLoaded?.(targetYm, false).then(() => patchLedgerAndBalances());
            return;
          }
        }
        patchLedgerAndBalances();
      }
    }, { passive: true });
  })();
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
    <div id="qe-sheet-card" class="qe-sheet is-kp-collapsed w-full max-w-md text-xs">
      <div id="qe-grabber-zone" class="flex flex-col items-center cursor-grab pt-1.5">
        <div class="w-10 h-1.5 rounded-full bg-slate-400/40"></div>
      </div>

      <div class="qe-head">
        <button id="qe-close-btn" type="button" aria-label="關閉視窗" class="qe-round-btn"><i data-lucide="x" class="w-4 h-4"></i></button>
        <div class="qe-title" id="qe-title">新增記錄</div>
        <button id="qe-save-top" type="button" aria-label="儲存" class="qe-round-btn"><i data-lucide="check" class="w-4 h-4"></i></button>
      </div>

      <div class="qe-tabs">
        ${["支出", "收入", "轉帳"].map(t => `<button type="button" data-qtype="${t}" class="qe-type-btn">${t}</button>`).join("")}
        <button id="qe-more-toggle" type="button" class="hidden" aria-hidden="true" tabindex="-1">進階欄位</button>
      </div>

      <div id="qe-body">
        <div class="flex items-center gap-1.5 overflow-x-auto" id="qe-presets-bar"></div>

        <div id="qe-xfer-visual-card" class="hidden">
          <div class="qe-xfer-node">
            <div id="qe-xfer-from-ico" class="qe-xfer-circle">轉</div>
            <div id="qe-xfer-from-name" class="text-xs font-extrabold truncate w-full">現金</div>
            <div id="qe-xfer-from-bal" class="text-[10px] font-bold text-cyan-400 truncate w-full">$0</div>
          </div>
          <div class="flex items-center justify-center">
            <button type="button" id="qe-xfer-swap-btn" class="qe-xfer-swap-btn" title="交換轉出與轉入帳戶" aria-label="交換帳戶">⇄</button>
          </div>
          <div class="qe-xfer-node">
            <div id="qe-xfer-to-ico" class="qe-xfer-circle is-to">入</div>
            <div id="qe-xfer-to-name" class="text-xs font-extrabold truncate w-full">銀行</div>
            <div id="qe-xfer-to-bal" class="text-[10px] font-bold text-amber-400 truncate w-full">$0</div>
          </div>
        </div>

        <div id="qe-main-chips" class="qe-cat-grid"></div>
        <div id="qe-sub-chips" class="flex flex-wrap items-center gap-1.5"></div>

        <div id="qe-xfer-split-row" class="hidden qe-xfer-split-row">
          <div class="qe-xfer-amt-box">
            <span class="text-[10px] font-bold text-slate-400">轉出金額</span>
            <div class="flex items-center justify-between gap-1">
              <span id="qe-xfer-from-cur" class="cur-chip cur-TWD text-[10px]">TWD</span>
              <span id="qe-xfer-out-preview" class="text-base font-extrabold text-cyan-400">0</span>
            </div>
          </div>
          <div class="qe-xfer-amt-box is-to">
            <span class="text-[10px] font-bold text-slate-400">轉入金額</span>
            <div class="flex items-center justify-between gap-1">
              <span id="qe-xfer-to-cur" class="cur-chip cur-TWD text-[10px]">TWD</span>
              <span id="qe-xfer-in-preview" class="text-base font-extrabold text-amber-400">0</span>
            </div>
          </div>
        </div>

        <div id="qe-single-amt-row" class="qe-amt-row">
          <div class="qe-photo-wrap">
            <label for="qe-photo-inp" title="附加照片（只存在這台裝置）" class="qe-photo-tile"><i data-lucide="camera" class="w-5 h-5"></i><span>照片</span></label>
            <input type="file" id="qe-photo-inp" accept="image/*" class="hidden">
            <div id="qe-photo-preview" class="hidden qe-photo-prev">
              <img id="qe-photo-thumb" alt="">
              <button type="button" id="qe-photo-remove" aria-label="移除照片">×</button>
            </div>
          </div>
          <div class="qe-amt-col">
            <div class="qe-amt-box">
              <select id="qe-cur-sel" aria-label="選擇幣別" class="qe-cur-pill cur-chip cur-TWD" style="cursor:pointer;border:1px solid currentColor;padding:3px 6px;border-radius:8px;font-size:11.5px;font-weight:800;background:var(--btn-sec-bg)">
                ${SUPPORTED_CURRENCIES.map(c => `<option value="${c}">${c}</option>`).join("")}
              </select>
              <input type="text" inputmode="decimal" id="qe-amount-display" aria-label="輸入金額" class="qe-amount-inp" placeholder="0" autocomplete="off">
            </div>
            <div class="qe-name-box">
              <input type="text" id="qe-name-input" placeholder="名稱（可選）">
              <button type="button" id="qe-save-combo-btn" class="qe-star" title="存為雲端常用組合" aria-label="存為常用組合"><i data-lucide="star" class="w-3.5 h-3.5"></i></button>
            </div>
          </div>
        </div>

        <div class="flex items-center justify-between gap-2">
          <div class="qe-summary min-w-0 truncate" id="qe-sel-summary">支出 · 飲食 · 午餐</div>
          
        </div>
        <div id="qe-invoice-badge-wrap" class="hidden"></div>

        <div id="qe-advanced-panel" class="qe-field-grid">
          <label class="qe-field"><span id="qe-acc-label">帳戶</span><select id="qe-acc-sel" aria-label="選擇帳戶"></select></label>
          <div id="qe-xfer-to-wrap" class="qe-field hidden"><span>轉入帳戶</span><select id="qe-to-acc-sel" aria-label="轉入帳戶"></select></div>
          <label id="qe-fee-wrap" class="qe-field"><span>額外費用（手續費）</span><input type="number" inputmode="decimal" id="qe-fee-inp" aria-label="手續費" placeholder="0"></label>
          <label class="qe-field"><span>商家</span><input type="text" id="qe-merchant-inp" aria-label="商家" placeholder="選填"></label>
          <label class="qe-field"><span>專案</span><select id="qe-proj-sel" aria-label="專案"></select></label>
          <div class="qe-field full qe-date-field">
            <span>日期</span>
            <div class="flex items-center gap-1.5 min-w-0">
              <button type="button" id="qe-date-today" class="px-2 py-1 rounded-lg btn-primary text-[11px] font-bold shrink-0">今天</button>
              <button type="button" id="qe-date-yest" class="px-2 py-1 rounded-lg btn-secondary text-[11px] font-bold shrink-0">昨天</button>
              <input type="date" id="qe-date-inp" aria-label="選擇日期" class="qe-date-input">
            </div>
          </div>
          <label class="qe-field"><span>時間</span><input type="time" id="qe-time-inp" aria-label="時間"></label>
          <label class="qe-field"><span>標籤</span><input type="text" id="qe-tags-inp" aria-label="標籤" placeholder="#標籤"></label>
          <label class="qe-field full"><span>備註（無發票時可記錄明細內容）</span><input type="text" id="qe-note-inp" aria-label="備註" placeholder="例：買貓砂與罐頭、停車費..."></label>
        </div>
      </div>

      <div id="qe-keypad-wrap">
        <button id="qe-kp-bar" type="button" class="qe-kp-bar" aria-label="展開或收合計算機鍵盤">
          <span class="qe-kp-pill"></span>
          <span id="qe-kp-bar-label">展開計算機鍵盤（加減乘除）</span>
        </button>
        <div class="qe-pad qe-calc-pad">
          ${["7","8","9","⌫","4","5","6","×","1","2","3","÷",".","0","-","+"].map(k => `
            <button type="button" data-key="${k}" class="qe-key-btn">${esc(k)}</button>
          `).join("")}
        </div>
        <div class="qe-pad qe-calc-pad">
          <button type="button" data-key="C" class="qe-key-btn">C</button>
          <button type="button" data-key="=" class="qe-key-btn font-extrabold">=</button>
          <span></span>
          <span></span>
        </div>
        <div class="qe-action-bar">
          <button id="qe-save-again-btn" type="button" class="btn-secondary">再記一筆</button>
          <button id="qe-save-btn" type="button" class="btn-primary">完成儲存</button>
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(sheet);
  if (window.lucide) lucide.createIcons();

  const amtInp = document.getElementById("qe-amount-display");
  amtInp?.addEventListener("input", () => {
    calcExpr = amtInp.value.replace(/[^\d.+\-*/×÷]/g, "");
    if (amtInp.value !== calcExpr) amtInp.value = calcExpr;
    updateQuickSummary();
    if (pendingInvoiceNo) renderInvoiceBadge();
  });
  amtInp?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      amtInp.blur();
      if (/[+\-*/×÷]/.test(calcExpr)) handleCalcKey("=");
    }
  });

  const kpBar = document.getElementById("qe-kp-bar");
  if (kpBar) {
    let kpStartY = 0, kpDragged = false;
    kpBar.addEventListener("pointerdown", (e) => {
      kpStartY = e.clientY;
      kpDragged = false;
      try { kpBar.setPointerCapture(e.pointerId); } catch (err) {}
    });
    kpBar.addEventListener("pointermove", (e) => {
      if (!kpStartY) return;
      const dy = e.clientY - kpStartY;
      if (dy > 14) {
        kpDragged = true;
        setKeypadCollapsed(true);
      } else if (dy < -14) {
        kpDragged = true;
        setKeypadCollapsed(false);
      }
    });
    kpBar.addEventListener("pointerup", () => {
      const wasDragged = kpDragged;
      kpStartY = 0;
      kpDragged = false;
      if (!wasDragged) {
        const isCollapsed = document.getElementById("qe-sheet-card")?.classList.contains("is-kp-collapsed");
        setKeypadCollapsed(!isCollapsed);
      }
    });
    kpBar.addEventListener("pointercancel", () => {
      kpStartY = 0;
      kpDragged = false;
    });
  }

  sheet.addEventListener("click", (e) => {
    if (e.target === sheet) sheet.classList.add("hidden");
  });
  document.getElementById("qe-close-btn").addEventListener("click", () => sheet.classList.add("hidden"));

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

  const curSel = document.getElementById("qe-cur-sel");
  curSel?.addEventListener("change", () => {
    currentCurrency = curSel.value || "TWD";
    currencyManual = true;
    syncCurrencySelectUI();
    updateQuickSummary();
  });

  const dateInp = document.getElementById("qe-date-inp");
  const btnToday = document.getElementById("qe-date-today");
  const btnYest = document.getElementById("qe-date-yest");
  const syncDateChips = () => {
    const todayStr = formatIsoDate(new Date());
    const yestStr = formatIsoDate(new Date(Date.now() - 86400000));
    btnToday.className = `px-2 py-1 rounded-lg text-[11px] font-bold shrink-0 ${dateInp.value === todayStr ? "btn-primary" : "btn-secondary"}`;
    btnYest.className = `px-2 py-1 rounded-lg text-[11px] font-bold shrink-0 ${dateInp.value === yestStr ? "btn-primary" : "btn-secondary"}`;
  };
  btnToday.addEventListener("click", () => { dateInp.value = formatIsoDate(new Date()); syncDateChips(); });
  btnYest.addEventListener("click", () => { dateInp.value = formatIsoDate(new Date(Date.now() - 86400000)); syncDateChips(); });
  dateInp.addEventListener("change", syncDateChips);

  document.getElementById("qe-acc-sel").addEventListener("change", () => {
    currencyManual = false;
    updateQuickSummary();
  });
  document.getElementById("qe-to-acc-sel").addEventListener("change", () => updateQuickSummary());
  document.getElementById("qe-save-btn").addEventListener("click", () => commitQuickTx(false));
  document.getElementById("qe-save-top").addEventListener("click", () => commitQuickTx(false));
  document.getElementById("qe-save-again-btn").addEventListener("click", () => commitQuickTx(true));
  document.getElementById("qe-save-combo-btn").addEventListener("click", saveCurrentAsPreset);
  document.getElementById("qe-toggle-sim-inv-btn")?.addEventListener("click", () => {
    if (currentType !== "支出") {
      return window.showToast("模擬發票樣式僅提供支出紀錄使用", true);
    }
    manualSimInvoiceOpen = !manualSimInvoiceOpen;
    renderInvoiceBadge();
    if (manualSimInvoiceOpen) openSimulatedInvoicePopup(pendingInvoiceNo);
  });
}

function syncCurrencySelectUI() {
  const curSel = document.getElementById("qe-cur-sel");
  if (!curSel) return;
  curSel.value = currentCurrency;
  curSel.className = `qe-cur-pill cur-chip cur-${currentCurrency}`;
}

function refreshTransferVisualCard() {
  const card = document.getElementById("qe-xfer-visual-card");
  if (!card) return;
  const fromAcc = document.getElementById("qe-acc-sel")?.value || "現金";
  const toAcc = document.getElementById("qe-to-acc-sel")?.value || "";
  const st = window.__FINANCE_APP__?.getState?.();
  const selMonth = document.getElementById("select-month");
  const mIdx = parseInt(selMonth?.value || "0", 10);
  const monthStr = selMonth?.options?.[selMonth.selectedIndex]?.text || "";
  const liveMap = st?.globalData ? computeLiveAccountBalances(st, mIdx, monthStr) : {};
  const fxRates = st?.forexRates;

  const setSide = (prefix, accName) => {
    const ico = document.getElementById(`qe-xfer-${prefix}-ico`);
    const nm = document.getElementById(`qe-xfer-${prefix}-name`);
    const bal = document.getElementById(`qe-xfer-${prefix}-bal`);
    const ch = Array.from((accName || "帳").trim())[0] || "帳";
    if (ico) ico.textContent = ch;
    if (nm) nm.textContent = accName || "未選擇";
    if (bal) {
      const fx = getFxInfo(accName, fxRates);
      const v = Math.round(Number(liveMap[accName] || 0));
      bal.textContent = `${v >= 0 ? "+" : ""}${fx.sym}${v.toLocaleString()}`;
    }
  };
  setSide("from", fromAcc);
  setSide("to", toAcc);

  const swapBtn = document.getElementById("qe-xfer-swap-btn");
  if (swapBtn && !swapBtn.dataset.bound) {
    swapBtn.dataset.bound = "1";
    swapBtn.onclick = () => {
      const aSel = document.getElementById("qe-acc-sel");
      const bSel = document.getElementById("qe-to-acc-sel");
      if (!aSel || !bSel) return;
      const tmp = aSel.value;
      aSel.value = bSel.value;
      bSel.value = tmp;
      currencyManual = false;
      updateQuickSummary();
    };
  }
}

function setQuickType(t) {
  currentType = t;
  document.querySelectorAll(".qe-type-btn").forEach(b => {
    const active = b.dataset.qtype === t;
    b.classList.toggle("is-on", active);
    b.classList.toggle("bg-cyan-500/25", active);
    b.classList.toggle("text-cyan-400", active);
  });
  const isXfer = (t === "轉帳");
  const isInc = (t === "收入");

  // 轉帳顯示雙圓帳戶卡與轉出/轉入金額列，隱藏分類格；收入/支出顯示分類格與單一金額列
  const xferCard = document.getElementById("qe-xfer-visual-card");
  const xferSplit = document.getElementById("qe-xfer-split-row");
  const singleRow = document.getElementById("qe-single-amt-row");
  const mainChips = document.getElementById("qe-main-chips");
  const subChips = document.getElementById("qe-sub-chips");
  if (xferCard) { xferCard.classList.toggle("hidden", !isXfer); xferCard.style.display = isXfer ? "" : "none"; }
  if (xferSplit) { xferSplit.classList.toggle("hidden", !isXfer); xferSplit.style.display = isXfer ? "" : "none"; }
  if (singleRow) { singleRow.classList.toggle("hidden", isXfer); singleRow.style.display = isXfer ? "none" : ""; }
  if (mainChips) { mainChips.classList.toggle("hidden", isXfer); mainChips.style.display = isXfer ? "none" : ""; }
  if (subChips) { subChips.classList.toggle("hidden", isXfer); subChips.style.display = isXfer ? "none" : ""; }

  if (!isXfer) {
    const state = window.__FINANCE_APP__?.getState?.();
    const cats = state?.categories || {};
    if (isInc) {
      const incKeys = Object.keys(cats).filter(k => /薪|收|獎|股|息|利|退|紅/.test(k));
      const pool = incKeys.length ? incKeys : ["薪水", "投資收益", "獎金", "退款", "其他"];
      if (!pool.includes(selectedMainCat)) {
        selectedMainCat = pool[0];
        selectedSubCat = (cats[selectedMainCat]?.[0]) || selectedMainCat;
      }
    } else if (selectedMainCat === "收入") {
      const expKeys = Object.keys(cats).filter(k => k !== "收入");
      selectedMainCat = expKeys[0] || "飲食";
      selectedSubCat = (cats[selectedMainCat]?.[0]) || "午餐";
    }
    renderCategoryChips();
  }

  const accLbl = document.getElementById("qe-acc-label");
  if (accLbl) accLbl.textContent = isXfer ? "轉出帳戶" : (isInc ? "入帳帳戶" : "帳戶");
  const xferToWrap = document.getElementById("qe-xfer-to-wrap");
  if (xferToWrap) {
    xferToWrap.classList.toggle("hidden", !isXfer);
    xferToWrap.style.display = isXfer ? "" : "none";
  }
  document.getElementById("qe-fee-wrap")?.classList.toggle("full", isXfer);

  const accSel = document.getElementById("qe-acc-sel");
  const toSel = document.getElementById("qe-to-acc-sel");
  if (isXfer && accSel.value === toSel.value) {
    const other = Array.from(toSel.options).find(o => o.value !== accSel.value);
    if (other) toSel.value = other.value;
  }
  const simBtn = document.getElementById("qe-toggle-sim-inv-btn");
  if (simBtn) simBtn.classList.toggle("hidden", t !== "支出");
  if (t !== "支出" && manualSimInvoiceOpen) { manualSimInvoiceOpen = false; }
  renderInvoiceBadge();
  updateQuickSummary();
}

function handleCalcKey(k) {
  if (k === "C") calcExpr = "";
  else if (k === "⌫") calcExpr = calcExpr.slice(0, -1);
  else if (k === "=") {
    const res = evaluateSafeMath(calcExpr);
    calcExpr = isFinite(res) ? String(Math.round(res * 100) / 100) : "";
  } else if (k === ".") {
    const seg = calcExpr.split(/[+\-×÷*/]/).pop();
    if (seg.includes(".")) return;
    calcExpr += seg === "" ? "0." : ".";
  } else {
    calcExpr += k;
  }
  const amtEl = document.getElementById("qe-amount-display");
  if (amtEl) amtEl.value = calcExpr;
  updateQuickSummary();
  if (pendingInvoiceNo) renderInvoiceBadge();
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
  selectedSubCat = seed?.subCat || (cats[selectedMainCat]?.[0]) || "午餐";

  const accs = getAccountList();
  const catKey = `${selectedMainCat}::${selectedSubCat}`;
  const remEntry = lastCatAccMap[catKey];
  const remAcc = typeof remEntry === "string" ? remEntry : remEntry?.account;
  const remProj = !editTx && typeof remEntry === "object" ? remEntry?.project : undefined;
  const defaultAcc = seed?.account || remAcc || accs[0] || "現金";
  const defaultToAcc = editTx?.toAccount || accs.find(a => a !== defaultAcc) || accs[0] || "現金";

  if (seed?.currency && SUPPORTED_CURRENCIES.includes(seed.currency)) {
    currentCurrency = seed.currency;
    currencyManual = true;
  } else {
    currentCurrency = detectCurrencyByAccount(defaultAcc);
    currencyManual = false;
  }

  const accSel = document.getElementById("qe-acc-sel");
  const toSel = document.getElementById("qe-to-acc-sel");
  const optsHtml = accs.map(a => `<option value="${esc(a)}">${esc(a)}</option>`).join("");
  accSel.innerHTML = optsHtml;
  toSel.innerHTML = optsHtml;
  accSel.value = defaultAcc;
  toSel.value = defaultToAcc;

  const targetProj = editTx ? (editTx.project || "") : (presetSeed?.project !== undefined ? presetSeed.project : (remProj || ""));
  const projSel = document.getElementById("qe-proj-sel");
  projSel.innerHTML = `<option value="">無專案</option>` + (state.projects || []).map(p => `<option value="${esc(p.name)}" ${p.name === targetProj ? "selected" : ""}>${esc(p.name)}</option>`).join("");

  const dateInp = document.getElementById("qe-date-inp");
  dateInp.value = normalizeDateForInput(editTx?.date || presetSeed?.date);
  manualSimInvoiceOpen = false;
  pendingInvoiceNo = (!editTx && presetSeed?.invoiceNo) ? String(presetSeed.invoiceNo).trim() : (editTx?.invoiceNo || "");
  renderInvoiceBadge();

  document.getElementById("qe-date-today").className = `px-2 py-1 rounded-lg text-[11px] font-bold shrink-0 ${dateInp.value === formatIsoDate(new Date()) ? "btn-primary" : "btn-secondary"}`;
  document.getElementById("qe-date-yest").className = `px-2 py-1 rounded-lg text-[11px] font-bold shrink-0 ${dateInp.value === formatIsoDate(new Date(Date.now() - 86400000)) ? "btn-primary" : "btn-secondary"}`;

  document.getElementById("qe-name-input").value = seed?.name || "";
  document.getElementById("qe-merchant-inp").value = editTx?.merchant || seed?.merchant || "";
  {
    const nowD = new Date();
    document.getElementById("qe-time-inp").value = editTx?.time || `${String(nowD.getHours()).padStart(2, "0")}:${String(nowD.getMinutes()).padStart(2, "0")}`;
  }
  document.getElementById("qe-title").textContent = editTx ? "編輯記錄" : "新增記錄";
  document.getElementById("qe-fee-inp").value = editTx?.fee || "";
  document.getElementById("qe-tags-inp").value = editTx?.tags || "";
  document.getElementById("qe-note-inp").value = editTx?.note || seed?.note || "";
  const amtEl = document.getElementById("qe-amount-display");
  if (amtEl) amtEl.value = calcExpr;

  resetPhotoUI();
  if (editTx?.hasPhoto && editTx.id) {
    PhotoDB.get(editTx.id).then(blob => { if (blob && editingTxSnapshot?.id === editTx.id && !pendingPhotoBlob) showPhotoPreview(blob); }).catch(() => {});
  }

  // 預設收合自訂計算機鍵盤，點擊金額框直接彈出手機原生數字鍵盤
  setKeypadCollapsed(true);
  renderPresetsBar();
  renderCategoryChips();
  setQuickType(currentType);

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
      if (p.account) {
        document.getElementById("qe-acc-sel").value = p.account;
        currencyManual = false;
      }
      if (p.name) document.getElementById("qe-name-input").value = p.name;
      const amtEl = document.getElementById("qe-amount-display");
      if (amtEl) amtEl.value = calcExpr;
      renderCategoryChips();
      setQuickType(currentType);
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

  const LIMIT = 10;
  let visible = orderedMains;
  const needToggle = orderedMains.length > LIMIT;
  if (needToggle && !qeCatExpanded) {
    visible = orderedMains.slice(0, LIMIT - 1);
    if (selectedMainCat && !visible.includes(selectedMainCat) && orderedMains.includes(selectedMainCat)) {
      visible[visible.length - 1] = selectedMainCat;
    }
  }
  mRow.innerHTML = visible.map(m => {
    const vis = detectCategoryVisual(m, "");
    const mKey = makeMainIconKey(m);
    const cachedUrl = catIconUrlCache.get(mKey);
    const innerHtml = cachedUrl
      ? `<img src="${cachedUrl}" alt="" style="width:100%;height:100%;object-fit:cover;border-radius:50%;display:block">`
      : esc(vis.glyph);
    const bgStyle = cachedUrl ? "background:transparent" : `--cc:${vis.color}`;
    return `
      <button type="button" data-m="${esc(m)}" data-mkey="${esc(mKey)}" style="${bgStyle}" class="qe-m-chip qe-cat-tile ${m === selectedMainCat ? "is-on" : ""}">
        <span class="qe-cat-ico">${innerHtml}</span><span class="qe-cat-name">${esc(m)}</span>
      </button>
    `;
  }).join("") + (needToggle ? `
    <button type="button" data-toggle="1" class="qe-cat-tile more">
      <span class="qe-cat-ico">${qeCatExpanded ? "︿" : "﹀"}</span><span class="qe-cat-name">${qeCatExpanded ? "收合" : "更多"}</span>
    </button>` : "");

  mRow.querySelectorAll(".qe-m-chip").forEach(btn => {
    const mKey = btn.dataset.mkey;
    const mName = btn.dataset.m;
    const icoEl = btn.querySelector(".qe-cat-ico");
    if (mKey && icoEl && !catIconUrlCache.get(mKey)) {
      hydrateCategoryIconEl(icoEl, mKey, mName, "").then(() => {
        if (catIconUrlCache.get(mKey)) btn.style.background = "transparent";
      });
    }
  });

  const subs = cats[selectedMainCat] || ["一般"];
  if (!subs.includes(selectedSubCat)) selectedSubCat = subs[0] || "一般";
  sRow.style.setProperty("--cc", catColor(selectedMainCat));
  sRow.classList.add("qe-sub-row");
  sRow.innerHTML = subs.map((sub, i) => {
    const sKey = makeSubIconKey(selectedMainCat, sub);
    const cachedSubUrl = catIconUrlCache.get(sKey);
    const subVis = detectCategoryVisual(selectedMainCat, sub);
    const dotHtml = cachedSubUrl
      ? `<img src="${cachedSubUrl}" alt="" style="width:16px;height:16px;object-fit:cover;border-radius:50%;display:inline-block;margin-right:4px;vertical-align:middle">`
      : `<span style="display:inline-flex;align-items:center;justify-content:center;width:15px;height:15px;border-radius:50%;background:${subVis.color};color:#fff;font-size:9px;font-weight:800;margin-right:4px;vertical-align:middle">${esc(subVis.glyph)}</span>`;
    return `<button type="button" data-s="${esc(sub)}" data-skey="${esc(sKey)}" style="--cc:${catColor(selectedMainCat)}" class="qe-s-chip qe-sub-chip px-3 py-1.5 rounded-lg text-xs font-semibold ${i % 2 ? "alt" : ""} ${sub === selectedSubCat ? "is-on" : ""}">${dotHtml}<span>${esc(sub)}</span></button>`;
  }).join("");

  sRow.querySelectorAll(".qe-s-chip").forEach(btn => {
    const sKey = btn.dataset.skey;
    if (sKey && !catIconUrlCache.has(sKey)) {
      CatIconDB.get(sKey).then(blob => {
        if (blob) {
          const u = URL.createObjectURL(blob);
          catIconUrlCache.set(sKey, u);
          catIconMetaCache.set(sKey, "custom");
          if (btn.isConnected) {
            const dot = btn.firstElementChild;
            if (dot) dot.outerHTML = `<img src="${u}" alt="" style="width:16px;height:16px;object-fit:cover;border-radius:50%;display:inline-block;margin-right:4px;vertical-align:middle">`;
          }
        } else {
          catIconUrlCache.set(sKey, "");
        }
      }).catch(() => {});
    }
  });

  mRow.querySelectorAll("[data-toggle]").forEach(b => {
    b.addEventListener("click", () => { qeCatExpanded = !qeCatExpanded; renderCategoryChips(); });
  });
  mRow.querySelectorAll(".qe-m-chip").forEach(b => {
    b.addEventListener("click", () => {
      selectedMainCat = b.dataset.m;
      selectedSubCat = (cats[selectedMainCat]?.[0]) || "一般";
      const remembered = lastCatAccMap[`${selectedMainCat}::${selectedSubCat}`];
      if (remembered) {
        const remAcc = typeof remembered === "string" ? remembered : remembered.account;
        const remProj = typeof remembered === "object" ? remembered.project : undefined;
        if (remAcc) {
          document.getElementById("qe-acc-sel").value = remAcc;
          currencyManual = false;
        }
        if (!editingTxSnapshot && remProj !== undefined) {
          const pSel = document.getElementById("qe-proj-sel");
          if (pSel) pSel.value = remProj || "";
        }
      }
      renderCategoryChips();
      updateQuickSummary();
    });
  });

  sRow.querySelectorAll(".qe-s-chip").forEach(b => {
    b.addEventListener("click", () => {
      selectedSubCat = b.dataset.s;
      const remembered = lastCatAccMap[`${selectedMainCat}::${selectedSubCat}`];
      if (remembered) {
        const remAcc = typeof remembered === "string" ? remembered : remembered.account;
        const remProj = typeof remembered === "object" ? remembered.project : undefined;
        if (remAcc) {
          document.getElementById("qe-acc-sel").value = remAcc;
          currencyManual = false;
        }
        if (!editingTxSnapshot && remProj !== undefined) {
          const pSel = document.getElementById("qe-proj-sel");
          if (pSel) pSel.value = remProj || "";
        }
      }
      renderCategoryChips();
      updateQuickSummary();
    });
  });
}

function updateQuickSummary() {
  const acc = document.getElementById("qe-acc-sel")?.value || "現金";
  const toAcc = document.getElementById("qe-to-acc-sel")?.value || "";
  const isXfer = currentType === "轉帳";
  const accPart = isXfer ? `${acc} → ${toAcc}` : acc;
  if (!currencyManual) {
    currentCurrency = detectCurrencyByAccount(acc);
  }
  syncCurrencySelectUI();
  let fxHint = "";
  if (currentCurrency !== "TWD") {
    const val = /[+\-*/×÷]/.test(calcExpr) ? evaluateSafeMath(calcExpr) : parseFloat(calcExpr);
    const fxRates = window.__FINANCE_APP__?.getState?.()?.forexRates || { JPY: 0.21, KRW: 0.024, USD: 32.2 };
    const rate = fxRates[currentCurrency] || 1;
    if (isFinite(val) && val > 0) {
      fxHint = ` · 約 NT$ ${Math.round(val * rate).toLocaleString()}`;
    } else {
      fxHint = ` · 幣別 ${currentCurrency}`;
    }
  }
  if (isXfer) {
    refreshTransferVisualCard();
    const rawNum = /[+\-*/×÷]/.test(calcExpr) ? evaluateSafeMath(calcExpr) : (parseFloat(calcExpr) || 0);
    const numClean = isFinite(rawNum) ? Math.max(0, rawNum) : 0;
    const fromCur = detectCurrencyByAccount(acc);
    const toCur = detectCurrencyByAccount(toAcc);
    const fxRates = window.__FINANCE_APP__?.getState?.()?.forexRates || { JPY: 0.21, KRW: 0.024, USD: 32.2 };
    const rFrom = fromCur === "TWD" ? 1 : (fxRates[fromCur] || 1);
    const rTo = toCur === "TWD" ? 1 : (fxRates[toCur] || 1);
    const convertedIn = fromCur === toCur ? numClean : (Math.round(((numClean * rFrom) / (rTo || 1)) * 100) / 100);
    const fCurEl = document.getElementById("qe-xfer-from-cur");
    const tCurEl = document.getElementById("qe-xfer-to-cur");
    const outPrev = document.getElementById("qe-xfer-out-preview");
    const inPrev = document.getElementById("qe-xfer-in-preview");
    if (fCurEl) { fCurEl.textContent = fromCur; fCurEl.className = `cur-chip cur-${fromCur} text-[10px]`; }
    if (tCurEl) { tCurEl.textContent = toCur; tCurEl.className = `cur-chip cur-${toCur} text-[10px]`; }
    if (outPrev) outPrev.textContent = numClean.toLocaleString();
    if (inPrev) inPrev.textContent = convertedIn.toLocaleString();
  }
  document.getElementById("qe-sel-summary").textContent = isXfer
    ? `轉帳 · ${accPart}${fxHint}`
    : `${currentType} · ${selectedMainCat} · ${selectedSubCat} · ${accPart}${fxHint}`;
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
  const rawInput = document.getElementById("qe-amount-display")?.value ?? calcExpr;
  calcExpr = String(rawInput || "").trim();
  if (/[+\-*/×÷]/.test(calcExpr)) handleCalcKey("=");
  const amt = parseFloat(calcExpr);
  if (isNaN(amt) || amt <= 0) return alert("請先輸入大於 0 的金額");

  const state = window.__FINANCE_APP__.getState();
  const uid = auth.currentUser.uid;
  const now = new Date();
  const acc = document.getElementById("qe-acc-sel").value;
  const isXfer = currentType === "轉帳";
  const toAcc = isXfer ? document.getElementById("qe-to-acc-sel").value : "";
  if (isXfer && (!acc || !toAcc || acc === toAcc)) {
    return alert("請選擇兩個不同的轉出與轉入帳戶");
  }

  const finalMainCat = isXfer ? "其他" : selectedMainCat;
  const finalSubCat = isXfer ? "轉帳/調整" : selectedSubCat;
  const chosenCur = document.getElementById("qe-cur-sel")?.value || currentCurrency || detectCurrencyByAccount(acc);
  const nameVal = document.getElementById("qe-name-input").value.trim() || (isXfer ? `${acc}→${toAcc}` : finalSubCat);
  const projVal = document.getElementById("qe-proj-sel").value || "";
  const tagsVal = document.getElementById("qe-tags-inp").value.trim() || "";
  const noteVal = document.getElementById("qe-note-inp").value.trim() || "";
  const feeVal = parseFloat(document.getElementById("qe-fee-inp").value) || 0;
  const pickedDate = document.getElementById("qe-date-inp").value || formatIsoDate(now);
  const merchantVal = document.getElementById("qe-merchant-inp").value.trim();
  const timeInpVal = document.getElementById("qe-time-inp").value || "";

  selectedIsoDay = pickedDate;
  ledgerViewMode = "day";
  if (!isXfer) {
    lastCatAccMap[`${selectedMainCat}::${selectedSubCat}`] = { account: acc, project: projVal };
    recentCats = [selectedMainCat, ...recentCats.filter(c => c !== selectedMainCat)].slice(0, 8);
    saveLocalMeta();
  }

  const bookId = state.activeBookId;
  const isShared = bookId !== "personal";
  let savedTxId = null;
  let finalTxRecord = null;

  if (editingTxSnapshot) {
    const origTime = timeInpVal || editingTxSnapshot.time || `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    const parsedTs = Date.parse(`${pickedDate.replace(/-/g, "/")} ${origTime}`);
    const payload = {
      ...editingTxSnapshot,
      type: currentType,
      account: acc,
      toAccount: toAcc,
      currency: chosenCur,
      amount: amt,
      fee: feeVal,
      mainCat: finalMainCat,
      subCat: finalSubCat,
      name: nameVal,
      merchant: merchantVal,
      date: pickedDate,
      time: origTime,
      ts: !isNaN(parsedTs) ? parsedTs : (editingTxSnapshot.ts || Date.now()),
      project: projVal,
      tags: tagsVal,
      note: noteVal,
      invoiceNo: pendingInvoiceNo || "",
      hasPhoto: pendingPhotoBlob ? true : (pendingPhotoRemoved ? false : !!editingTxSnapshot.hasPhoto),
      updatedAt: now.toISOString()
    };
    delete payload.id;

    if (isShared) await updateDoc(doc(db, "sharedBooks", bookId, "transactions", editingTxSnapshot.id), payload);
    else await updateDoc(doc(db, "users", uid, "transactions", editingTxSnapshot.id), payload);
    savedTxId = editingTxSnapshot.id;
    finalTxRecord = { id: savedTxId, ...payload };
    editingTxSnapshot = null;
  } else {
    const timeStr = timeInpVal || `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    const parsedTs = Date.parse(`${pickedDate.replace(/-/g, "/")} ${timeStr}`);
    const payload = {
      type: currentType,
      account: acc,
      toAccount: toAcc,
      currency: chosenCur,
      amount: amt,
      fee: feeVal,
      discount: 0,
      mainCat: finalMainCat,
      subCat: finalSubCat,
      name: nameVal,
      merchant: merchantVal,
      date: pickedDate,
      time: timeStr,
      ts: !isNaN(parsedTs) ? parsedTs : Date.now(),
      project: projVal,
      tags: tagsVal,
      note: noteVal,
      payerEmail: state.currentUser.email,
      payerLabel: state.currentUser.email,
      hasPhoto: !!pendingPhotoBlob,
      ...(pendingInvoiceNo ? { invoiceNo: pendingInvoiceNo } : {}),
      updatedAt: now.toISOString()
    };

    const newRef = isShared
      ? await addDoc(collection(db, "sharedBooks", bookId, "transactions"), payload)
      : await addDoc(collection(db, "users", uid, "transactions"), payload);
    savedTxId = newRef.id;
    finalTxRecord = { id: savedTxId, ...payload };
  }

  if (savedTxId) {
    try {
      if (pendingPhotoBlob) { await PhotoDB.put(savedTxId, pendingPhotoBlob); revokePhotoUrlById(savedTxId); }
      else if (pendingPhotoRemoved) { await PhotoDB.del(savedTxId); revokePhotoUrlById(savedTxId); }
    } catch (e) {
      window.showToast("記帳已儲存，但照片存入本機失敗（可能儲存空間不足）", true);
    }
  }
  resetPhotoUI();
  pendingInvoiceNo = "";
  renderInvoiceBadge();

  if (finalTxRecord) {
    window.__FINANCE_APP__?.upsertLocalTx?.(finalTxRecord, bookId);
  }

  window.showToast(`已儲存 ${currentType} ${chosenCur} ${amt.toLocaleString()}`);

  if (keepOpen) {
    calcExpr = "";
    const amtEl = document.getElementById("qe-amount-display");
    if (amtEl) amtEl.value = "";
    document.getElementById("qe-name-input").value = "";
    document.getElementById("qe-merchant-inp").value = "";
    document.getElementById("qe-fee-inp").value = "";
    document.getElementById("qe-tags-inp").value = "";
    document.getElementById("qe-note-inp").value = "";
  } else {
    document.getElementById("qe-modal").classList.add("hidden");
  }
}

loadLocalMeta();

window.__openQuickSheet = (tx, seed) => openQuickSheet(tx, seed);

function goHome() {
  const ledgerTab = document.querySelector('nav .tabbar-item[data-tab="tab-ledger"]');
  if (ledgerTab && !ledgerTab.classList.contains("active")) ledgerTab.click();
  goToToday();
}
window.__goHomeLedger = goHome;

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
window.addEventListener("finance:dataReady", () => { bootQuickEntry(); goHome(); });
window.addEventListener("finance:monthChanged", () => {
  bootQuickEntry();
  patchLedgerAndBalances();
});
window.addEventListener("finance:render", () => {
  bootQuickEntry();
  patchLedgerAndBalances();
});
window.addEventListener("finance:logout", () => {
  clearAllPhotoUrlCache();
  for (const [, u] of catIconUrlCache.entries()) {
    if (u) try { URL.revokeObjectURL(u); } catch (e) {}
  }
  catIconUrlCache.clear();
  catIconMetaCache.clear();
  qeBooted = false;
});
bootQuickEntry();

function openAdjustAccountBalanceSheet(accItem, mIdx, monthStr) {
  document.getElementById("acc-adj-sheet")?.remove();
  const curVal = Math.round(Number(accItem.val || 0));
  const sheet = document.createElement("div");
  sheet.id = "acc-adj-sheet";
  sheet.setAttribute("role", "dialog");
  sheet.setAttribute("aria-modal", "true");
  sheet.className = "fixed inset-0 z-[65] bg-black/60 flex items-end sm:items-center justify-center p-0 sm:p-4";
  sheet.innerHTML = `
    <div class="modal-sheet w-full max-w-md p-5 space-y-3 text-xs">
      <div class="flex justify-between items-center border-b pb-2.5">
        <h3 class="text-base font-bold">調整餘額 · ${esc(accItem.name)}</h3>
        <button type="button" id="adj-close" class="text-slate-400 p-1">✕</button>
      </div>
      <div class="text-slate-400">目前帳面餘額：<b class="text-slate-100">${esc(accItem.fx.sym)} ${curVal.toLocaleString()}</b>（${esc(accItem.fx.cur)}）</div>
      <label class="block">
        <span class="text-slate-400">實際餘額（輸入後自動計算差額）</span>
        <input id="adj-target-inp" type="number" inputmode="decimal" step="any" class="w-full p-2.5 mt-1 font-bold" value="${curVal}">
      </label>
      <div id="adj-diff-txt" class="text-xs font-bold text-cyan-400">差額：0</div>
      <div class="grid grid-cols-2 gap-2 pt-1">
        <button type="button" id="adj-save-snap" class="py-2.5 rounded-xl btn-secondary font-bold">更新當月快照</button>
        <button type="button" id="adj-save-tx" class="py-2.5 rounded-xl btn-primary font-bold">記一筆餘額調整</button>
      </div>
    </div>`;
  document.body.appendChild(sheet);
  const close = () => sheet.remove();
  sheet.addEventListener("click", (e) => { if (e.target === sheet) close(); });
  sheet.querySelector("#adj-close").onclick = close;
  const inp = sheet.querySelector("#adj-target-inp");
  const diffEl = sheet.querySelector("#adj-diff-txt");
  const refreshDiff = () => {
    const target = parseFloat(inp.value);
    const d = isNaN(target) ? 0 : Math.round((target - curVal) * 100) / 100;
    diffEl.textContent = `差額：${d > 0 ? "+" : ""}${d.toLocaleString()} ${accItem.fx.cur}`;
  };
  inp.addEventListener("input", refreshDiff);
  refreshDiff();

  sheet.querySelector("#adj-save-snap").onclick = async () => {
    const target = parseFloat(inp.value);
    if (isNaN(target)) return window.showToast("請輸入有效數字", true);
    const st = window.__FINANCE_APP__?.getState?.();
    const targetAcc = st?.globalData?.assets?.accounts?.find(a => a.name === accItem.name);
    if (!targetAcc) return;
    targetAcc.values[mIdx] = target;
    await window.__FINANCE_APP__?.saveOverview?.();
    close();
    patchLedgerAndBalances();
    window.showToast(`已更新「${accItem.name}」餘額`);
  };

  sheet.querySelector("#adj-save-tx").onclick = async () => {
    const target = parseFloat(inp.value);
    if (isNaN(target)) return window.showToast("請輸入有效數字", true);
    const diff = Math.round((target - curVal) * 100) / 100;
    if (diff === 0) { close(); return window.showToast("金額未變更"); }
    const uid = auth.currentUser?.uid;
    if (!uid) return window.showToast("尚未登入", true);
    const now = new Date();
    const isInc = diff > 0;
    const payload = {
      type: isInc ? "收入" : "支出",
      account: accItem.name,
      toAccount: "",
      currency: accItem.fx.cur,
      amount: Math.abs(diff),
      fee: 0,
      discount: 0,
      mainCat: "其他",
      subCat: "轉帳/調整",
      name: `餘額調整（盤點 ${target.toLocaleString()}）`,
      merchant: "",
      date: selectedIsoDay || formatIsoDate(now),
      time: `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`,
      ts: Date.now(),
      project: "",
      tags: "#餘額調整",
      payerEmail: auth.currentUser?.email || "",
      payerLabel: auth.currentUser?.email || "",
      hasPhoto: false,
      updatedAt: now.toISOString()
    };
    const ref = await addDoc(collection(db, "users", uid, "transactions"), payload);
    window.__FINANCE_APP__?.upsertLocalTx?.({ id: ref.id, ...payload }, "personal");
    close();
    window.showToast(`已記錄餘額調整 ${isInc ? "+" : "-"}${Math.abs(diff).toLocaleString()}`);
  };
}
