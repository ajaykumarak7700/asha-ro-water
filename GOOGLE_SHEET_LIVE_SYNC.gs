/**
 * ASHA RO WATER — Live Google Sheet Sync + Built-in Full Backup
 * ---------------------------------------------------------------------
 * Setup (Sirf 1 baar, 2 minute):
 * 1. Google Sheets (https://sheets.google.com) me ek nayi Blank Sheet kholein.
 *    Naam rakhein: "ASHA RO WATER - Live Hisab"
 * 2. Upar menu me: Extensions -> Apps Script kholein.
 * 3. Purana code hatakar yeh poora code paste karein aur Save (Ctrl+S) karein.
 * 4. Upar neela button "Deploy" -> "New deployment" dabayein:
 *    - Type: "Web app"
 *    - Execute as: "Me"
 *    - Who has access: "Anyone"
 *    - "Deploy" dabayein -> Permission "Allow" karein -> jo Web App URL mile
 *      use copy karke Admin Panel -> Settings -> "Live Google Sheet URL" me save karein!
 */

function doGet() {
  return ContentService
    .createTextOutput(JSON.stringify({ ok: true, service: "ASHA RO WATER Live Sheet Sync Active" }))
    .setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return jsonResponse_({ success: false, message: "Empty POST payload" });
    }
    const payload = JSON.parse(e.postData.contents);
    applyLivePayloadToSpreadsheet_(payload);
    return jsonResponse_({
      success: true,
      synced_at: payload.synced_at_ist || "",
      txns: (payload.transactions || []).length,
      customers: (payload.customers || []).length
    });
  } catch (err) {
    return jsonResponse_({ success: false, message: err.message });
  } finally {
    lock.releaseLock();
  }
}

function applyLivePayloadToSpreadsheet_(payload) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();

  // 1. Daily Hisab (Date-wise register)
  const dailyRows = (payload.daily_history || []).map(function(d) {
    return [
      String(d.date || ""),
      Number(d.card_recharge_rs || 0),
      Number(d.card_water_rs || 0),
      Number(d.online_water_rs || 0),
      Number(d.total_water_rs || 0),
      Number(d.total_cash_in_rs || 0),
      Number(d.refunded_rs || 0),
      Number(d.total_water_count || 0)
    ];
  });
  writeTableSheet_(
    ss,
    "Daily Hisab",
    ["तारीख (Date)", "कार्ड रिचार्ज (₹)", "कार्ड पानी (₹)", "ऑनलाइन QR पानी (₹)", "कुल पानी बिक्री (₹)", "कुल कैश इन (₹)", "रिफंड (₹)", "कुल ऑर्डर"],
    dailyRows,
    "#0369a1"
  );

  // 2. Transactions (Complete ledger newest first)
  const txnRows = (payload.transactions || []).map(function(t) {
    return [
      String(t.date_ist || ""),
      String(t.created_at || ""),
      String(t.customer_name || ""),
      String(t.customer_phone || ""),
      String(t.card_uid || ""),
      String(t.category_label || t.type || ""),
      Number(t.amount_rs || 0),
      String(t.note || ""),
      String(t.id || "")
    ];
  });
  writeTableSheet_(
    ss,
    "Transactions",
    ["तारीख (Date)", "दिनांक व समय (IST)", "ग्राहक का नाम", "मोबाइल नं.", "कार्ड UID / QR", "प्रकार (Category)", "राशि (₹)", "विवरण (Note)", "Txn ID"],
    txnRows,
    "#0284c7"
  );

  // 3. Customers & Wallet Balances
  const custRows = (payload.customers || []).map(function(c) {
    return [
      String(c.name || ""),
      String(c.phone || ""),
      String(c.card_uid || ""),
      Number(c.balance_rs || 0),
      Number(c.cashback_rs || 0),
      String(c.status || "active"),
      String(c.created_at || ""),
      String(c.id || "")
    ];
  });
  writeTableSheet_(
    ss,
    "Customers",
    ["ग्राहक का नाम", "मोबाइल नं.", "कार्ड UID", "बैलेंस (₹)", "कैशबैक (₹)", "स्टेटस", "रजिस्टर तारीख", "Customer ID"],
    custRows,
    "#059669"
  );

  // 4. Tank & Live Status
  const tInfo = payload.tank || {};
  const statusRows = [
    ["आखिरी लाइव सिंक (IST)", String(payload.synced_at_ist || "")],
    ["टंकी में बचा पानी (Litres)", Number(tInfo.current_litres || 0)],
    ["टंकी की कुल क्षमता (Litres)", Number(tInfo.capacity_litres || 1000)],
    ["प्रति लीटर रेट (₹)", Number(tInfo.price_per_litre_rs || 1)],
    ["कुल ग्राहक (Cards)", Number((payload.customers || []).length)],
    ["कुल ट्रांज़ैक्शन", Number((payload.transactions || []).length)]
  ];
  writeTableSheet_(ss, "Tank & Status", ["विवरण", "मौजूदा मान"], statusRows, "#475569");

  // 5. _RAW_BACKUP (Full JSON split safely into 40,000-char chunks so never exceeds 50k cell limit)
  if (payload.raw_db_json) {
    const rawStr = String(payload.raw_db_json);
    const chunkSize = 40000;
    const chunkRows = [];
    for (let i = 0; i < rawStr.length; i += chunkSize) {
      chunkRows.push([chunkRows.length + 1, rawStr.substring(i, i + chunkSize)]);
    }
    writeTableSheet_(
      ss,
      "_RAW_BACKUP",
      ["Part (" + String(payload.synced_at_ist || "") + ")", "Full JSON Backup Chunks (Restore Ready)"],
      chunkRows,
      "#1e293b"
    );
  }
}

function writeTableSheet_(ss, sheetName, headers, rows, headerHex) {
  let sheet = ss.getSheetByName(sheetName);
  if (!sheet) {
    sheet = ss.insertSheet(sheetName);
  }
  sheet.clearContents();

  const headerRange = sheet.getRange(1, 1, 1, headers.length);
  headerRange.setValues([headers]);
  headerRange.setBackground(headerHex || "#0284c7");
  headerRange.setFontColor("#ffffff");
  headerRange.setFontWeight("bold");
  sheet.setFrozenRows(1);

  if (rows && rows.length > 0) {
    sheet.getRange(2, 1, rows.length, headers.length).setValues(rows);
  }
}

/**
 * Optional Helper: Agar kabhi _RAW_BACKUP tab se poora JSON wapas chahiye
 * ya server par restore karna ho to is function ko check kar sakte hain.
 */
function getFullBackupJsonFromSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName("_RAW_BACKUP");
  if (!sheet) throw new Error("_RAW_BACKUP sheet nahi mili!");
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) throw new Error("Backup khali hai!");
  const vals = sheet.getRange(2, 2, lastRow - 1, 1).getValues();
  const fullJson = vals.map(function(r) { return String(r[0] || ""); }).join("");
  Logger.log("Backup JSON length: " + fullJson.length);
  return fullJson;
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
