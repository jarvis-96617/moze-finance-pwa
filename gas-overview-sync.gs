/**
 * 資產 / 薪資分配 雙向同步（貼進你現有的 GAS 專案，新增一個檔案即可）
 *
 * 1) 在你現有的 doPost(e) 裡、「驗證 idToken 之後」加入兩行（跟 syncLedger 並列）：
 *      if (body.action === 'syncOverview') return jsonOut_(syncOverview_(body));
 *      if (body.action === 'readOverview') return jsonOut_(readOverview_(body));
 *    （jsonOut_ 若你已有類似的回傳函式就沿用；沒有的話用檔案最下方那個）
 *
 * 2) 重新部署：部署 > 管理部署作業 > 編輯 > 版本選「新版本」。
 *
 * 這份程式只會讀寫兩個新分頁：「App_帳戶總覽」「App_薪資分配」，
 * 不會動到你原本的薪水計算分頁。
 */
var OV_ACCOUNTS_SHEET = 'App_帳戶總覽';
var OV_SALARY_SHEET = 'App_薪資分配';
var OV_SALARY_KEYS = ['baseSalary', 'pension', 'overtime', 'dailyExpense', 'subscription',
                      'mortgage', 'investment', 'luna', 'totalSalary', 'savings', 'investCost'];

function getOrCreateSheet_(name) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  return ss.getSheetByName(name) || ss.insertSheet(name);
}

function syncOverview_(body) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var assets = body.assets || { months: [], accounts: [] };
    var months = assets.months || [];
    var accounts = assets.accounts || [];

    var sh = getOrCreateSheet_(OV_ACCOUNTS_SHEET);
    sh.clearContents();
    var rows = [['分類', '帳戶'].concat(months)];
    accounts.forEach(function (a) {
      var vals = months.map(function (_, i) { return Number((a.values || [])[i]) || 0; });
      rows.push([a.category || '', a.name || ''].concat(vals));
    });
    sh.getRange(1, 1, rows.length, rows[0].length).setValues(rows);
    sh.setFrozenRows(1);

    var salary = body.salary || {};
    var sh2 = getOrCreateSheet_(OV_SALARY_SHEET);
    sh2.clearContents();
    var rows2 = [['項目'].concat(months)];
    OV_SALARY_KEYS.forEach(function (k) {
      var arr = Array.isArray(salary[k]) ? salary[k] : [];
      rows2.push([k].concat(months.map(function (_, i) { return Number(arr[i]) || 0; })));
    });
    sh2.getRange(1, 1, rows2.length, rows2[0].length).setValues(rows2);
    sh2.setFrozenRows(1);

    return { status: 'success' };
  } finally {
    lock.releaseLock();
  }
}

function readOverview_(body) {
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(OV_ACCOUNTS_SHEET);
  if (!sh || sh.getLastRow() < 1) return { status: 'error', message: 'Sheet 尚無資料，請先在 App 按「推送到 Sheet」' };

  var data = sh.getDataRange().getValues();
  var months = data[0].slice(2).map(String);
  var accounts = data.slice(1).filter(function (r) { return String(r[1]).trim() !== ''; }).map(function (r) {
    return {
      category: String(r[0]),
      name: String(r[1]),
      values: months.map(function (_, i) { return Number(r[2 + i]) || 0; })
    };
  });

  var salary = {};
  var sh2 = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(OV_SALARY_SHEET);
  if (sh2 && sh2.getLastRow() > 1) {
    sh2.getDataRange().getValues().slice(1).forEach(function (r) {
      var key = String(r[0]);
      if (OV_SALARY_KEYS.indexOf(key) >= 0) {
        salary[key] = months.map(function (_, i) { return Number(r[1 + i]) || 0; });
      }
    });
  }
  return { status: 'success', assets: { months: months, accounts: accounts }, salary: salary };
}

// 若你的專案已有回傳 JSON 的函式，可刪掉這個
function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
