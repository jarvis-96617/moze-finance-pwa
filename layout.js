/* layout.js — 主畫面精簡：專案預算獨立頁、搜尋展開 */
(function () {
  function $(id) { return document.getElementById(id); }
  document.addEventListener("DOMContentLoaded", function () {
    var page = $("project-page");
    $("btn-project-back")?.addEventListener("click", function () { page.classList.add("hidden"); });
    $("btn-project-manage")?.addEventListener("click", function () {
      page.classList.add("hidden");
      $("btn-open-manage")?.click();
    });
    var wrap = $("tx-search-wrap"), inp = $("inp-tx-search");
    $("btn-toggle-search")?.addEventListener("click", function () {
      var willOpen = wrap.classList.contains("hidden");
      wrap.classList.toggle("hidden", !willOpen);
      if (willOpen && inp) inp.focus();
    });
    if (inp) inp.addEventListener("input", function () { if (inp.value) wrap.classList.remove("hidden"); });
  });
})();
