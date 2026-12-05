/**
 * ASHA RO WATER — Automatic Daily Google Drive Backup Script
 * ------------------------------------------------------------------
 * Yeh script har roz raat 11 PM - 12 AM (IST) ke beech aapke live
 * Render server se poora database (.json) download karke aapke
 * Google Drive ke "ASHA_RO_WATER_BACKUPS" folder me save karti hai.
 *
 * Setup kaise karein (Sirf 1 baar, 2 minute):
 * 1. Browser me https://script.google.com kholein aur "New project" dabayein.
 * 2. Purana code hatakar yeh poora code paste karein aur Save (Ctrl+S) karein.
 * 3. Upar dropdown me "setupDailyBackup" chunein aur "Run" dabayein.
 *    (Google permission maange to Allow karein — pehla backup turant Drive me aa jayega!)
 */

const BACKUP_API_URL = "https://asha-ro-water.onrender.com/api/admin/export-db";
const DRIVE_FOLDER_NAME = "ASHA_RO_WATER_BACKUPS";

function runDailyBackupToDrive() {
  let responseText = "";
  let lastErr = null;

  // Retry up to 2 times in case of temporary network hiccup
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const resp = UrlFetchApp.fetch(BACKUP_API_URL, {
        muteHttpExceptions: true,
        followRedirects: true
      });
      if (resp.getResponseCode() === 200) {
        responseText = resp.getContentText();
        break;
      }
      lastErr = new Error("HTTP " + resp.getResponseCode());
    } catch (e) {
      lastErr = e;
    }
    Utilities.sleep(3000);
  }

  if (!responseText) {
    throw new Error("Backup download failed: " + (lastErr ? lastErr.message : "Empty response"));
  }

  // Validate JSON before saving so error HTML never overwrites a backup
  const db = JSON.parse(responseText);
  if (!db || !Array.isArray(db.customers)) {
    throw new Error("Invalid backup JSON: customers array missing");
  }

  const folder = getOrCreateBackupFolder_(DRIVE_FOLDER_NAME);
  const todayIST = Utilities.formatDate(new Date(), "Asia/Kolkata", "yyyy-MM-dd");
  const datedFileName = "asha_ro_water_backup_" + todayIST + ".json";
  const latestFileName = "LATEST_BACKUP.json";

  upsertDriveJsonFile_(folder, datedFileName, responseText);
  upsertDriveJsonFile_(folder, latestFileName, responseText);

  const txCount = Array.isArray(db.transactions) ? db.transactions.length : 0;
  const custCount = db.customers.length;
  const tankLitres = (db.settings && db.settings.tank_current_litres !== undefined)
    ? db.settings.tank_current_litres
    : "-";

  Logger.log(
    "✅ Backup Saved! File: " + datedFileName +
    " | Customers: " + custCount +
    " | Transactions: " + txCount +
    " | Tank: " + tankLitres + "L"
  );
}

/**
 * Ek baar run karein: roz raat 11 PM - 12 AM IST ka automatic trigger
 * set ho jayega aur aaj ka pehla backup turant Google Drive me save hoga.
 */
function setupDailyBackup() {
  // Remove duplicate triggers for this handler
  const triggers = ScriptApp.getProjectTriggers();
  for (let i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === "runDailyBackupToDrive") {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }

  // Schedule daily backup between 11 PM and 12 AM IST
  ScriptApp.newTrigger("runDailyBackupToDrive")
    .timeBased()
    .everyDays(1)
    .atHour(23)
    .inTimezone("Asia/Kolkata")
    .create();

  // Run immediately once to verify and create first backup right now
  runDailyBackupToDrive();
  Logger.log("🎉 Daily Auto-Backup (11 PM - 12 AM IST) successfully activated!");
}

function getOrCreateBackupFolder_(name) {
  const folders = DriveApp.getFoldersByName(name);
  if (folders.hasNext()) {
    return folders.next();
  }
  return DriveApp.createFolder(name);
}

function upsertDriveJsonFile_(folder, fileName, content) {
  const files = folder.getFilesByName(fileName);
  if (files.hasNext()) {
    const file = files.next();
    file.setContent(content);
    return file;
  }
  return folder.createFile(fileName, content, MimeType.PLAIN_TEXT);
}
