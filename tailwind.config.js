/** 掃描 App 內所有會出現 class 的檔案；產生的 tailwind.css 取代原本的 CDN 即時編譯 */
module.exports = {
  content: ["./index.html", "./quick-entry.js", "./stage3-addons.js", "./features.js", "./layout.js", "./themes.js"],
  theme: { extend: {} },
  safelist: [
    { pattern: /^text-(rose|emerald|cyan|amber|indigo|sky|violet|pink|blue|slate)-(300|400|500)$/ },
    { pattern: /^bg-(rose|emerald|cyan|amber|indigo|sky|violet|pink|blue)-(500)$/ }
  ],
  plugins: []
};
