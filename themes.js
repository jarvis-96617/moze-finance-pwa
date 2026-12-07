/* themes.js — 配色 / 分區風格 / 密度 設定（放在 <head>，index.html 內主題腳本之後） */
(function () {
  var K = { palette: "paletteKey", sections: "sectionStyle", density: "densityKey" };
  var PALETTES = [
    ["", "預設鼠尾草綠", "#f6f7f9", "#4a7c78", "#101520", "#7fb5b0"],
    ["white", "純白極簡", "#ffffff", "#2f3b4c", "#121214", "#d5dae2"],
    ["paper", "紙張米", "#f7f3ea", "#6b5a42", "#171410", "#d6c4a2"],
    ["graphite", "石墨灰", "#f2f2f3", "#4b4b52", "#161617", "#c9c9d0"],
    ["oled", "OLED 純黑", "#fafafa", "#1f2937", "#000000", "#e6e6e6"],
    ["seasalt", "海鹽藍灰", "#f2f6f8", "#47738d", "#0e1519", "#8fbad2"],
    ["mist", "霧綠", "#f2f6f2", "#4f7f66", "#0e1511", "#93c4a6"],
    ["sand", "暖沙", "#f8f4ee", "#a0663f", "#18130f", "#dba983"],
    ["lavender", "薰衣草灰", "#f6f5f9", "#6f649a", "#131219", "#b7aedc"],
    ["rose", "玫瑰灰", "#f9f5f5", "#9d5f69", "#181213", "#d9a3ab"],
    ["midnight", "午夜藍", "#f2f4f9", "#3d5a99", "#0a101e", "#8fb0ec"]
  ];
  var root = document.documentElement;
  function get(k, d) { try { return localStorage.getItem(k) || d; } catch (e) { return d; } }
  function set(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }

  function syncMeta() {
    var meta = document.getElementById("meta-theme-color"); if (!meta) return;
    var bg = getComputedStyle(root).getPropertyValue("--bg").trim();
    if (bg) meta.setAttribute("content", bg);
  }
  function apply() {
    var p = get(K.palette, "");
    if (p) root.setAttribute("data-palette", p); else root.removeAttribute("data-palette");
    root.setAttribute("data-sections", get(K.sections, "card"));
    root.setAttribute("data-density", get(K.density, "normal"));
    syncMeta();
  }
  apply();
  new MutationObserver(syncMeta).observe(root, { attributes: true, attributeFilter: ["data-theme"] });

  function isDark() { return root.getAttribute("data-theme") === "dark"; }

  function buildModal() {
    var m = document.createElement("div");
    m.id = "theme-picker-modal"; m.setAttribute("role", "dialog"); m.setAttribute("aria-modal", "true");
    m.className = "hidden fixed inset-0 z-50 bg-black/60 flex items-end sm:items-center justify-center p-0 sm:p-4";
    m.innerHTML =
      '<div class="modal-sheet w-full max-w-md p-5 space-y-4 text-sm" style="max-height:88vh;overflow:auto">' +
      '<div class="flex items-center justify-between"><h3 class="text-base font-bold">配色與版面</h3>' +
      '<button type="button" aria-label="關閉視窗" id="tp-close" class="text-slate-400 p-1">✕</button></div>' +
      '<div><div class="text-xs font-bold text-slate-400 mb-2">配色（日間／夜間皆適用）</div><div class="tp-grid" id="tp-grid"></div></div>' +
      '<div><div class="text-xs font-bold text-slate-400 mb-2">分區風格</div><div class="tp-seg" id="tp-sections">' +
      '<button type="button" data-v="card">卡片</button><button type="button" data-v="line">細線</button></div></div>' +
      '<div><div class="text-xs font-bold text-slate-400 mb-2">介面密度</div><div class="tp-seg" id="tp-density">' +
      '<button type="button" data-v="normal">標準</button><button type="button" data-v="compact">緊湊</button></div></div>' +
      '<div class="text-[11px] text-slate-400">日間／夜間仍可在「外觀」按鈕切換；設定只存在這台裝置。</div></div>';
    document.body.appendChild(m);
    m.addEventListener("click", function (e) { if (e.target === m) close(); });
    m.querySelector("#tp-close").addEventListener("click", close);
    m.querySelector("#tp-sections").addEventListener("click", function (e) {
      var v = e.target.getAttribute && e.target.getAttribute("data-v"); if (!v) return;
      set(K.sections, v); apply(); render();
    });
    m.querySelector("#tp-density").addEventListener("click", function (e) {
      var v = e.target.getAttribute && e.target.getAttribute("data-v"); if (!v) return;
      set(K.density, v); apply(); render();
    });
    m.querySelector("#tp-grid").addEventListener("click", function (e) {
      var b = e.target.closest && e.target.closest(".tp-item"); if (!b) return;
      set(K.palette, b.getAttribute("data-p")); apply(); render();
    });
    return m;
  }
  function render() {
    var m = document.getElementById("theme-picker-modal"); if (!m) return;
    var cur = get(K.palette, ""), dark = isDark(), html = "";
    PALETTES.forEach(function (p) {
      html += '<button type="button" class="tp-item' + (p[0] === cur ? " on" : "") + '" data-p="' + p[0] + '">' +
        '<span class="tp-sw" style="background:' + (dark ? p[4] : p[2]) + ';--sw-ac:' + (dark ? p[5] : p[3]) + '"></span>' + p[1] + "</button>";
    });
    m.querySelector("#tp-grid").innerHTML = html;
    [["#tp-sections", get(K.sections, "card")], ["#tp-density", get(K.density, "normal")]].forEach(function (x) {
      m.querySelectorAll(x[0] + " button").forEach(function (b) { b.classList.toggle("on", b.getAttribute("data-v") === x[1]); });
    });
  }
  function open() {
    var m = document.getElementById("theme-picker-modal") || buildModal();
    render(); m.classList.remove("hidden");
  }
  function close() { var m = document.getElementById("theme-picker-modal"); if (m) m.classList.add("hidden"); }

  document.addEventListener("DOMContentLoaded", function () {
    var b = document.getElementById("btn-open-themes");
    if (b) b.addEventListener("click", open);
    syncMeta();
  });
})();
