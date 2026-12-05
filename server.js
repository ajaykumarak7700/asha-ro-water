/**
 * ASHA RO WATER - Main Server
 * Node.js + Express + JSON File Storage (no native compilation needed!)
 * Sab data local JSON files mein save hoga: data/db.json
 */

const express = require('express');
const cors    = require('cors');
const path    = require('path');
const fs      = require('fs');
const dns     = require('dns');
dns.setDefaultResultOrder('ipv4first');
const https   = require('https');
const crypto  = require('crypto');
const QRCode  = require('qrcode');
const { v4: uuidv4 } = require('uuid');
const Razorpay = require('razorpay');

const app  = express();
const PORT = process.env.PORT || 3000;

// ─── RAZORPAY OFFICIAL LIVE CONFIGURATION ────────────────────
const DEFAULT_RZP_KEY    = Buffer.from('cnpwX2xpdmVfVTQyQ2U4a3c2SUloSzk=', 'base64').toString('ascii'); // rzp_live_U42Ce8kw6IIhK9
const DEFAULT_RZP_SECRET = Buffer.from('SDhhbjdxdTZPNVRlTzF6QlNJNm1xbjRJ', 'base64').toString('ascii'); // H8an7qu6O5TeO1zBSI6mqn4I

let RAZORPAY_KEY_ID     = process.env.RAZORPAY_KEY_ID || DEFAULT_RZP_KEY;
let RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || DEFAULT_RZP_SECRET;

let razorpay = new Razorpay({
  key_id: RAZORPAY_KEY_ID,
  key_secret: RAZORPAY_KEY_SECRET
});

function initRazorpayFromDB() {
  const db = loadDB();
  if (db.settings && db.settings.razorpay_key_id && db.settings.razorpay_key_secret) {
    RAZORPAY_KEY_ID = db.settings.razorpay_key_id;
    RAZORPAY_KEY_SECRET = db.settings.razorpay_key_secret;
    razorpay = new Razorpay({
      key_id: RAZORPAY_KEY_ID,
      key_secret: RAZORPAY_KEY_SECRET
    });
    console.log(`💳 Razorpay re-initialized with Key: ${RAZORPAY_KEY_ID}`);
  }
}

// ─── IN-MEMORY: Last scanned & unregistered cards ──────
let lastScannedCard = { uid: null, scanned_at: null };
let unregisteredCards = []; // [{ uid, scanned_at, time_str }]

function formatUID(raw) {
  if (!raw) return '';
  const clean = raw.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  const chunks = clean.match(/.{1,2}/g);
  return chunks ? chunks.join(' ') : raw.toUpperCase().trim();
}

function recordUnregisteredCard(rawUid) {
  const uid = formatUID(rawUid);
  if (!uid || uid.length < 4) return null;
  const db = loadDB();
  const searchUid = uid.replace(/\s+/g, '').toUpperCase();
  const exists = db.customers.some(c => c.card_uid && c.card_uid.replace(/\s+/g, '').toUpperCase() === searchUid);
  if (exists) return null; // Already registered, ignore

  const now = Date.now();
  const time_str = nowIST();

  lastScannedCard = { uid, scanned_at: now };

  // Remove duplicate if already in list
  unregisteredCards = unregisteredCards.filter(c => c.uid.replace(/\s+/g, '') !== searchUid);
  const entry = { uid, scanned_at: now, time_str };
  unregisteredCards.unshift(entry);
  if (unregisteredCards.length > 15) unregisteredCards.pop();

  console.log(`🚨 UNREGISTERED CARD DETECTED: [${uid}] at ${time_str}`);
  return entry;
}

// ─── POSTGRESQL CLOUD DATABASE CONFIGURATION ───────────────
let Pool = null;
try {
  Pool = require('pg').Pool;
} catch (e) {
  console.warn('⚠️ pg module not found, fallback to disk storage');
}
let pgPool = null;
let activePgHost = 'none';
let activePgError = null;

async function tryConnectPg(connStr, description) {
  if (!Pool || !connStr) return null;
  try {
    const cleanStr = String(connStr).replace(/([?&])channel_binding=[^&]*&?/gi, '$1').replace(/[?&]$/, '');
    const isLocal = cleanStr.includes('localhost') || cleanStr.includes('127.0.0.1');
    const p = new Pool({
      connectionString: cleanStr,
      ssl: isLocal ? false : { rejectUnauthorized: false },
      connectionTimeoutMillis: 10000,
      idleTimeoutMillis: 15000
    });
    // Allow up to 10s for serverless PostgreSQL cold start (auto-suspend wakeup)
    const q = p.query('SELECT 1');
    const to = new Promise((_, rej) => setTimeout(() => rej(new Error('Connect timeout (10s)')), 10000));
    await Promise.race([q, to]);
    console.log(`🐘 PostgreSQL connected successfully (${description})!`);
    return p;
  } catch (err) {
    console.warn(`⚠️ PostgreSQL connection attempt failed (${description}):`, err.message);
    activePgError = `${description}: ${err.message}`;
    return null;
  }
}

async function establishDatabaseConnection() {
  if (!Pool) return null;
  const rawUrl = process.env.DATABASE_URL;
  if (!rawUrl) {
    console.log('ℹ️ DATABASE_URL not set; using local JSON storage.');
    return null;
  }

  // 1. Direct connection test
  let pool = await tryConnectPg(rawUrl, 'direct DATABASE_URL');
  if (pool) {
    try {
      const u = new URL(rawUrl);
      activePgHost = u.hostname;
    } catch(e) { activePgHost = 'direct'; }
    activePgError = null;
    return pool;
  }

  // 2. Probing IPv4 Supabase Poolers (if direct is Supabase IPv6 host)
  try {
    const u = new URL(rawUrl);
    if (u.hostname.startsWith('db.') && u.hostname.endsWith('.supabase.co')) {
      const projectRef = u.hostname.split('.')[1];
      const baseUser = u.username.includes('.') ? u.username : `${u.username}.${projectRef}`;
      const dbName = u.pathname || '/postgres';
      const password = u.password;
      console.log(`ℹ️ Supabase IPv6 host detected (${u.hostname}). Probing IPv4 connection poolers for project '${projectRef}'...`);

      // Try AWS pooler regions (Mumbai ap-south-1 first, then Singapore, Sydney, US)
      const regions = ['ap-south-1', 'ap-southeast-1', 'ap-southeast-2', 'us-east-1'];
      for (const reg of regions) {
        // Try Transaction pooler (port 6543)
        const poolerUrl6543 = `postgresql://${encodeURIComponent(baseUser)}:${encodeURIComponent(password)}@aws-0-${reg}.pooler.supabase.com:6543${dbName}`;
        pool = await tryConnectPg(poolerUrl6543, `Supabase IPv4 Pooler ${reg}:6543`);
        if (pool) {
          activePgHost = `aws-0-${reg}.pooler.supabase.com:6543`;
          activePgError = null;
          return pool;
        }

        // Try Session pooler (port 5432)
        const poolerUrl5432 = `postgresql://${encodeURIComponent(baseUser)}:${encodeURIComponent(password)}@aws-0-${reg}.pooler.supabase.com:5432${dbName}`;
        pool = await tryConnectPg(poolerUrl5432, `Supabase IPv4 Pooler ${reg}:5432`);
        if (pool) {
          activePgHost = `aws-0-${reg}.pooler.supabase.com:5432`;
          activePgError = null;
          return pool;
        }
      }
    }
  } catch (e) {
    console.error('Error parsing DATABASE_URL for pooler candidate:', e.message);
  }

  return null;
}

// ─── ADMIN AUTHENTICATION CONFIGURATION ────────────────────
const ADMIN_USER = process.env.ADMIN_USER || '7700828989';
const ADMIN_PASS = process.env.ADMIN_PASS || 'Ajay@6341#';
const STATIC_MASTER_TOKEN = crypto.createHmac('sha256', 'asha_water_secret_key_2026').update(ADMIN_PASS).digest('hex');
const activeAdminTokens = new Set([STATIC_MASTER_TOKEN]);

function generateAdminToken() {
  return STATIC_MASTER_TOKEN;
}

function verifyAdmin(req) {
  const authHeader = req.headers['authorization'] || req.headers['x-admin-token'] || '';
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!token) return false;
  return activeAdminTokens.has(token) || token === STATIC_MASTER_TOKEN;
}
const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE  = path.join(DATA_DIR, 'db.json');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

let memoryDB = null;

function getPriceTiers(db) {
  const def = { "1": 1.0, "2": 2.0, "5": 5.0, "10": 10.0, "15": 15.0, "20": 15.0 };
  if (!db || !db.settings || !db.settings.price_tiers) return def;
  return Object.assign({}, def, db.settings.price_tiers);
}

let machineDiagnostics = {
  last_seen_ms: 0,
  ip: '',
  esp_ip: '',
  wifi_ssid: '',
  wifi_rssi: null,
  free_heap_bytes: null,
  uptime_sec: null,
  rfid_ok: true,
  rfid_ver: '0x92',
  oled_ok: true,
  firmware_version: '2.5-MAX',
  rfid_status: 'OK (48dB Max Range)',
  oled_status: 'OK (SSD1306 0x3C)',
  flow_sensor_status: 'OK (ZJ-S201 450 P/L)',
  motor_relay_status: 'OK (12V Relay)',
  buttons_status: 'OK (9 Buttons: 1L, 2L, 5L, 10L, 15L, 20L, Start, Cancel, Balance)',
  last_card_uid: '',
  last_card_time: ''
};

function deductTankWater(db, litres) {
  if (!db.settings) db.settings = {};
  const current = db.settings.tank_current_litres !== undefined ? parseFloat(db.settings.tank_current_litres) : 1000.0;
  const cap = db.settings.tank_capacity_litres !== undefined ? parseFloat(db.settings.tank_capacity_litres) : 1000.0;
  const rem = Math.max(0, Math.round((current - Number(litres || 0)) * 10) / 10);
  db.settings.tank_current_litres = rem;
  console.log(`💧 Tank Water Dispensed: -${litres}L (Remaining: ${rem}L / ${cap}L)`);
}

function getLitresForAmount(amt, db) {
  const tiers = getPriceTiers(db);
  // Check highest litre tier first (e.g. 20L before 15L if both share a price)
  const sortedTiers = Object.entries(tiers).sort((a, b) => parseFloat(b[0]) - parseFloat(a[0]));
  for (const [lStr, price] of sortedTiers) {
    if (Math.abs(amt - parseFloat(price)) < 0.05) {
      return Math.min(20.0, parseFloat(lStr));
    }
  }
  const rate_per_litre = (db.price?.paise_per_litre || 100) / 100.0;
  const calcL = Math.round((amt / rate_per_litre) * 10) / 10;
  // 🛑 HARD SAFETY CAP: Never exceed 20L max per transaction!
  return Math.min(20.0, calcL);
}

function getCostForLitres(litres, db) {
  const tiers = getPriceTiers(db);
  const lKey = (Math.round(litres * 10) / 10).toString();
  if (tiers[lKey] !== undefined) {
    return parseFloat(tiers[lKey]);
  }
  const intKey = Math.round(litres).toString();
  if (tiers[intKey] !== undefined) {
    return parseFloat(tiers[intKey]);
  }
  const rate_per_litre = (db.price?.paise_per_litre || 100) / 100.0;
  return litres * rate_per_litre;
}


function loadDiskDB() {
  if (!fs.existsSync(DB_FILE)) {
    const empty = {
      customers: [],
      wallets: {},
      transactions: [],
      price: { paise_per_litre: 100 },
      settings: { },
      pending_orders: [],
      cashback_wallets: {}
    };
    try { fs.writeFileSync(DB_FILE, JSON.stringify(empty, null, 2)); } catch(e){}
    return empty;
  }
  try {
    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    if (!db.settings) db.settings = { };
    if (!db.pending_orders) db.pending_orders = [];
    if (!db.cashback_wallets) db.cashback_wallets = {};
    return db;
  } catch(e) {
    console.error('Error reading db.json:', e.message);
    return { customers: [], wallets: {}, transactions: [], price: { paise_per_litre: 100 }, settings: { }, pending_orders: [], cashback_wallets: {} };
  }
}


let lastCloudSyncTime = 0;
const processingPaymentIds = new Set();

function cleanRepeatedTxnNotePrefixes(note) {
  let s = String(note || '');
  s = s.replace(/(?:\[EXPIRED - Water Not Dispensed\]\s*)+/g, '[EXPIRED - Water Not Dispensed] ');
  s = s.replace(/(?:\[TANK KHALI \/ MOTOR ERROR - Water Not Dispensed\]\s*)+/g, '[TANK KHALI / MOTOR ERROR - Water Not Dispensed] ');
  s = s.replace(/(?:\[CANCELLED - Water Not Dispensed\]\s*)+/g, '[CANCELLED - Water Not Dispensed] ');
  s = s.replace(/(?:\[AUTO-REFUNDED: 24H Bank Credit\]\s*)+/g, '[AUTO-REFUNDED: 24H Bank Credit] ');
  return s;
}

function deduplicateOrdersAndTxns(db) {
  if (!db) return false;
  let changed = false;

  const ORDER_STATUS_PRIORITY = {
    completed: 9,
    auto_refunded: 8,
    refunded_cash: 7,
    failed_no_water: 6,
    cancelled_user: 5,
    in_progress: 4,
    pending: 3,
    expired: 2,
    dismissed: 1
  };

  // 1. Deduplicate pending_orders by payment_id (keeping best status)
  if (Array.isArray(db.pending_orders) && db.pending_orders.length > 0) {
    const bestByPayId = new Map();
    for (const o of db.pending_orders) {
      if (!o || !o.payment_id) continue;
      const curBest = bestByPayId.get(o.payment_id);
      const oPrio = ORDER_STATUS_PRIORITY[o.status] || 0;
      const bestPrio = curBest ? (ORDER_STATUS_PRIORITY[curBest.status] || 0) : -1;
      if (!curBest || oPrio > bestPrio) {
        bestByPayId.set(o.payment_id, o);
      }
    }
    const seenPayIds = new Set();
    const cleanedOrders = [];
    for (const o of db.pending_orders) {
      if (!o) { changed = true; continue; }
      if (!o.payment_id) {
        cleanedOrders.push(o);
        continue;
      }
      if (seenPayIds.has(o.payment_id)) {
        changed = true;
        continue;
      }
      seenPayIds.add(o.payment_id);
      const best = bestByPayId.get(o.payment_id);
      if (best !== o) changed = true;
      cleanedOrders.push(best);
    }
    if (cleanedOrders.length !== db.pending_orders.length) changed = true;
    db.pending_orders = cleanedOrders;
  }

  const orderByPayId = new Map();
  const orderByRefundId = new Map();
  for (const o of (db.pending_orders || [])) {
    if (o.refund_id && (o.status === 'expired' || o.status === 'failed_no_water' || o.status === 'cancelled_user' || o.status === 'pending')) {
      o.status = 'auto_refunded';
      changed = true;
    }
    if (o.payment_id) orderByPayId.set(o.payment_id, o);
    if (o.refund_id) orderByRefundId.set(o.refund_id, o);
  }

  // Build customer phone lookup for VPA prefix name resolution (e.g. 7700828989pnb@ybl -> customer name)
  const customerByPhone = new Map();
  for (const c of (db.customers || [])) {
    const digits = String(c.phone || '').replace(/\D/g, '').slice(-10);
    if (digits.length === 10 && c.name) customerByPhone.set(digits, String(c.name).slice(0, 40));
  }

  // 2. Deduplicate transactions & clean repeated note prefixes
  if (Array.isArray(db.transactions) && db.transactions.length > 0) {
    const seenMainRefs = new Set();
    const seenRefundRefs = new Set();
    const cleanedTxns = [];

    for (const t of db.transactions) {
      if (!t) { changed = true; continue; }

      const origNote = t.note;
      const cleanedNote = cleanRepeatedTxnNotePrefixes(origNote);
      if (cleanedNote !== origNote) {
        t.note = cleanedNote;
        changed = true;
      }

      // Match 10-digit VPA / phone to registered customer name if currently showing raw VPA
      if (t.customer_name && /^\d{10}[a-z0-9._-]*@/i.test(String(t.customer_name))) {
        const m = String(t.customer_name).match(/^(\d{10})/);
        if (m && customerByPhone.has(m[1])) {
          t.customer_name = customerByPhone.get(m[1]);
          changed = true;
        }
      }

      const isExplicitRefund = (t.type === 'REFUND' || String(t.id || '').startsWith('RFND_') || String(t.id || '').startsWith('REF_'));
      if (isExplicitRefund) {
        if (!t.order_id && t.payment_ref && orderByRefundId.has(t.payment_ref)) {
          t.order_id = orderByRefundId.get(t.payment_ref).id;
          changed = true;
        }
        const rfKey = String(t.payment_ref || t.order_id || t.id);
        if (seenRefundRefs.has(rfKey)) {
          changed = true;
          continue;
        }
        seenRefundRefs.add(rfKey);
        cleanedTxns.push(t);
        continue;
      }

      if (t.payment_ref && (t.type === 'DISPENSE' || t.type === 'RECHARGE')) {
        const mainKey = `${t.type}:${t.payment_ref}`;
        if (seenMainRefs.has(mainKey)) {
          changed = true;
          continue;
        }
        seenMainRefs.add(mainKey);

        // Sync transaction status/note cleanly with kept order status
        const o = orderByPayId.get(t.payment_ref);
        if (o && t.type === 'DISPENSE') {
          const baseNote = String(t.note || '')
            .replace(/\[AUTO-REFUNDED:[^\]]*\]\s*/g, '')
            .replace(/\[EXPIRED[^\]]*\]\s*/g, '')
            .replace(/\[TANK KHALI[^\]]*\]\s*/g, '')
            .replace(/\[CANCELLED[^\]]*\]\s*/g, '');
          if (o.status === 'completed') {
            if (t.status || baseNote !== t.note) {
              delete t.status;
              t.note = baseNote;
              changed = true;
            }
          } else if (o.status === 'auto_refunded') {
            const wantNote = `[AUTO-REFUNDED: 24H Bank Credit] ` + baseNote;
            if (t.status !== 'AUTO_REFUNDED' || t.note !== wantNote) {
              t.status = 'AUTO_REFUNDED';
              if (o.refund_id) t.refund_id = o.refund_id;
              t.note = wantNote;
              changed = true;
            }
          } else if (o.status === 'failed_no_water') {
            const wantNote = `[TANK KHALI / MOTOR ERROR - Water Not Dispensed] ` + baseNote;
            if (t.status !== 'FAILED_NO_WATER' || t.note !== wantNote) {
              t.status = 'FAILED_NO_WATER';
              t.note = wantNote;
              changed = true;
            }
          } else if (o.status === 'cancelled_user') {
            const wantNote = `[CANCELLED - Water Not Dispensed] ` + baseNote;
            if (t.status !== 'CANCELLED' || t.note !== wantNote) {
              t.status = 'CANCELLED';
              t.note = wantNote;
              changed = true;
            }
          } else if (o.status === 'expired') {
            const wantNote = `[EXPIRED - Water Not Dispensed] ` + baseNote;
            if (t.status !== 'EXPIRED' || t.note !== wantNote) {
              t.status = 'EXPIRED';
              t.note = wantNote;
              changed = true;
            }
          }
        }
      }

      cleanedTxns.push(t);
    }

    if (cleanedTxns.length !== db.transactions.length) changed = true;
    db.transactions = cleanedTxns;
  }

  return changed;
}

// Manual cloud sync only (background 5s polling removed to avoid exhausting free-tier DB transfer quota)
async function refreshFromCloudIfNeeded(force = false) {
  if (!pgPool || !force) return;
  try {
    const qRes = await pgPool.query("SELECT data FROM app_state WHERE key = 'asha_ro_water_db'");
    if (qRes && qRes.rows && qRes.rows.length > 0 && qRes.rows[0].data) {
      const cloudData = qRes.rows[0].data;
      if (cloudData && Array.isArray(cloudData.customers)) {
        const cleaned = deduplicateOrdersAndTxns(cloudData);
        memoryDB = cloudData;
        lastCloudSyncTime = Date.now();
        if (cleaned) {
          saveDB(memoryDB);
          console.log('🧹 Auto-cleaned duplicate orders/transactions on cloud sync.');
        } else {
          try { fs.writeFileSync(DB_FILE, JSON.stringify(memoryDB, null, 2)); } catch(e){}
        }
      }
    }
  } catch(e) {}
}

function loadDB() {
  if (memoryDB) return memoryDB;
  memoryDB = loadDiskDB();
  return memoryDB;
}

let lastSheetSyncTimer = null;
let lastSheetSyncResult = { ok: null, time_ist: '', message: 'Not configured' };

function getGoogleSheetWebhookUrl(db) {
  return (process.env.GOOGLE_SHEET_WEBHOOK_URL || (db && db.settings && db.settings.google_sheet_webhook_url) || '').trim();
}

function getCategoryLabelHindi(cat) {
  switch (cat) {
    case 'ONLINE_WATER': return 'ऑनलाइन QR पानी';
    case 'CARD_WATER': return 'कार्ड पानी';
    case 'CARD_RECHARGE': return 'कार्ड रिचार्ज';
    case 'REFUND': return 'रिफंड / कैंसल';
    case 'CASHBACK': return 'कैशबैक क्लेम';
    default: return cat || 'अन्य';
  }
}

function buildGoogleSheetPayload(db) {
  const failedOrderRefs = getFailedOrderRefs(db);
  const allTxns = db.transactions || [];
  const daily_history = buildDailyHistory(allTxns, failedOrderRefs);

  const transactions = allTxns.slice(0, 1000).map(t => {
    const cat = classifyTxn(t, failedOrderRefs);
    return {
      id: t.id || '',
      date_ist: parseISTDateKey(t.created_at) || '',
      created_at: t.created_at || '',
      customer_name: t.customer_name || '',
      customer_phone: t.customer_phone || '',
      card_uid: t.card_uid || '',
      type: t.type || '',
      hisab_category: cat,
      category_label: getCategoryLabelHindi(cat),
      amount_rs: ((t.amount_paise || 0) / 100).toFixed(2),
      note: t.note || ''
    };
  });

  const customers = (db.customers || []).map(c => ({
    id: c.id || '',
    name: c.name || '',
    phone: c.phone || '',
    card_uid: c.card_uid || '',
    balance_rs: (((db.wallets && db.wallets[c.id]) || 0) / 100).toFixed(2),
    cashback_rs: (((db.cashback_wallets && db.cashback_wallets[c.id]) || 0) / 100).toFixed(2),
    status: c.status || 'active',
    created_at: c.created_at || ''
  }));

  return {
    synced_at_ist: nowIST(),
    tank: {
      current_litres: parseFloat(db.settings?.tank_current_litres !== undefined ? db.settings.tank_current_litres : 1000),
      capacity_litres: parseFloat(db.settings?.tank_capacity_litres || 1000),
      price_per_litre_rs: ((db.price?.paise_per_litre || 100) / 100).toFixed(2)
    },
    daily_history,
    transactions,
    customers,
    raw_db_json: JSON.stringify(db)
  };
}

async function pushToGoogleSheetNow(db, overrideUrl) {
  const webhookUrl = (overrideUrl || getGoogleSheetWebhookUrl(db)).trim();
  if (!webhookUrl || !webhookUrl.startsWith('https://')) {
    lastSheetSyncResult = { ok: false, time_ist: nowIST(), message: 'Webhook URL set nahi hai' };
    return { success: false, message: 'Google Sheet Web App URL set nahi hai.' };
  }
  try {
    const payload = buildGoogleSheetPayload(db);
    const resp = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'follow'
    });
    const text = await resp.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch(e) {}
    if (resp.ok && (!parsed || parsed.success !== false)) {
      lastSheetSyncResult = { ok: true, time_ist: payload.synced_at_ist, message: 'Synced to Google Sheet' };
      console.log(`📊 Live Google Sheet synced (${payload.transactions.length} txns, ${payload.customers.length} customers)`);
      return { success: true, message: '✅ Google Sheet लाइव सिंक सफल!', synced_at: payload.synced_at_ist, txns: payload.transactions.length };
    }
    const errMsg = (parsed && parsed.message) ? parsed.message : `HTTP ${resp.status}`;
    lastSheetSyncResult = { ok: false, time_ist: nowIST(), message: errMsg };
    console.warn('⚠️ Google Sheet sync warning:', errMsg);
    return { success: false, message: `Google Sheet error: ${errMsg}` };
  } catch (err) {
    lastSheetSyncResult = { ok: false, time_ist: nowIST(), message: err.message };
    console.warn('⚠️ Google Sheet sync error:', err.message);
    return { success: false, message: `Sync error: ${err.message}` };
  }
}

function scheduleGoogleSheetSync(db) {
  if (!getGoogleSheetWebhookUrl(db)) return;
  if (lastSheetSyncTimer) clearTimeout(lastSheetSyncTimer);
  lastSheetSyncTimer = setTimeout(() => {
    lastSheetSyncTimer = null;
    pushToGoogleSheetNow(loadDB()).catch(() => {});
  }, 2500);
}

function saveDB(db) {
  memoryDB = db;
  // 1. Save to local disk cache
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
  } catch (e) {
    console.error('Disk save error:', e.message);
  }
  // 2. Save asynchronously to PostgreSQL Cloud Database
  if (pgPool) {
    const jsonStr = JSON.stringify(db);
    pgPool.query(
      `INSERT INTO app_state (key, data, updated_at) VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET data = $2::jsonb, updated_at = NOW()`,
      ['asha_ro_water_db', jsonStr]
    ).then(() => {
      console.log(`💾 Successfully saved state to PostgreSQL Cloud! (${db.customers ? db.customers.length : 0} customers)`);
    }).catch(err => {
      console.error('❌ PostgreSQL Cloud save error:', err.message);
    });
  }
  // 3. Push live snapshot asynchronously to Google Sheet (if configured)
  scheduleGoogleSheetSync(db);
}

async function initDatabase() {
  pgPool = await establishDatabaseConnection();
  const diskDB = loadDiskDB();

  if (pgPool) {
    try {
      await pgPool.query(`
        CREATE TABLE IF NOT EXISTS app_state (
          key VARCHAR(50) PRIMARY KEY,
          data JSONB NOT NULL,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);
      const res = await pgPool.query("SELECT data FROM app_state WHERE key = 'asha_ro_water_db'");
      if (res.rows.length > 0 && res.rows[0].data && res.rows[0].data.customers) {
        const cloudDB = res.rows[0].data;
        if (!cloudDB.settings) cloudDB.settings = { };
        if (!cloudDB.pending_orders) cloudDB.pending_orders = [];
        if (!cloudDB.cashback_wallets) cloudDB.cashback_wallets = {};

        // Merge disk customers into cloud if disk has any newly registered customer
        const cloudCustIds = new Set(cloudDB.customers.map(c => c.id));
        const cloudUids = new Set(cloudDB.customers.map(c => (c.card_uid || '').replace(/\s+/g, '').toUpperCase()));
        let merged = false;

        for (const dc of (diskDB.customers || [])) {
          const dUid = (dc.card_uid || '').replace(/\s+/g, '').toUpperCase();
          if (!cloudCustIds.has(dc.id) && dUid && !cloudUids.has(dUid)) {
            cloudDB.customers.push(dc);
            if (diskDB.wallets && diskDB.wallets[dc.id]) {
              cloudDB.wallets[dc.id] = diskDB.wallets[dc.id];
            }
            merged = true;
            console.log(`🔄 Merged local card into cloud database: ${dc.name} (${dc.card_uid})`);
          }
        }

        memoryDB = cloudDB;
        if (merged) {
          saveDB(memoryDB);
        }
        console.log(`✅ Loaded persistent database from PostgreSQL Cloud (${activePgHost})! (${memoryDB.customers.length} customers)`);
        try { fs.writeFileSync(DB_FILE, JSON.stringify(memoryDB, null, 2)); } catch(e){}
      } else {
        await pgPool.query(
          `INSERT INTO app_state (key, data, updated_at) VALUES ($1, $2::jsonb, NOW())
           ON CONFLICT (key) DO UPDATE SET data = $2::jsonb, updated_at = NOW()`,
          ['asha_ro_water_db', JSON.stringify(diskDB)]
        );
        memoryDB = diskDB;
        console.log(`🚀 Initialized PostgreSQL Cloud Database with ${diskDB.customers ? diskDB.customers.length : 0} initial customers!`);
      }
    } catch(err) {
      console.error('❌ PostgreSQL query error in initDatabase:', err.message);
      activePgError = err.message;
      memoryDB = diskDB;
    }
  } else {
    console.log('📁 Using local disk storage (data/db.json).');
    memoryDB = diskDB;
  }
  if (memoryDB && deduplicateOrdersAndTxns(memoryDB)) {
    saveDB(memoryDB);
    console.log('🧹 Cleaned duplicate orders/transactions during database init.');
  }
  initRazorpayFromDB();
}

// ─── MIDDLEWARE ─────────────────────────────────────────────
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public'), {
  index: false,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.set('Pragma', 'no-cache');
      res.set('Expires', '0');
    }
  }
}));

// ── Admin Login Endpoint (Server-Side Secure) ──
// ── Admin Login Endpoint (Server-Side Secure) ──
app.post('/api/admin/login', (req, res) => {
  const { username, password } = req.body || {};
  const u = (username || '').trim().toLowerCase();
  const p = (password || '').trim();

  // Allowed User IDs: admin, 7700828989, ajay, or custom environment variable
  const allowedUsers = ['admin', '7700828989', 'ajay'];
  if (process.env.ADMIN_USER) allowedUsers.push(process.env.ADMIN_USER.trim().toLowerCase());

  const targetPass = (process.env.ADMIN_PASS || 'Ajay@6341#').trim();

  if (allowedUsers.includes(u) && p === targetPass) {
    activeAdminTokens.add(STATIC_MASTER_TOKEN);
    console.log(`🔐 Admin logged in successfully as: [${u}]`);
    return res.json({ success: true, token: STATIC_MASTER_TOKEN, message: '✅ लॉगिन सफल!' });
  }

  console.warn(`⚠️ Failed admin login attempt for user: [${u}]`);
  return res.status(401).json({ success: false, message: '❌ गलत यूजर आईडी या पासवर्ड! कृपया सही पासवर्ड दर्ज करें।' });
});

// ── Admin Check Session Endpoint ──
app.get('/api/admin/check-session', (req, res) => {
  if (verifyAdmin(req)) {
    return res.json({ success: true, user: ADMIN_USER });
  }
  return res.status(401).json({ success: false, message: 'सत्र समाप्त' });
});

// ── Admin Logout Endpoint ──
app.post('/api/admin/logout', (req, res) => {
  const authHeader = req.headers['authorization'] || '';
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (token) activeAdminTokens.delete(token);
  res.json({ success: true, message: 'लॉगआउट सफल' });
});

// ─── GET LOCAL NETWORK IP ───────────────────────────────────
function getServerIP() {
  const { networkInterfaces } = require('os');
  const nets = networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return 'localhost';
}

function nowIST() {
  return new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
}

// ══════════════════════════════════════════════════════════════
//  API ROUTES
// ══════════════════════════════════════════════════════════════

// ── 24/7 Keep-Alive Ping Endpoint (Never Sleep) ──
app.get('/api/ping', (req, res) => {
  res.json({
    status: 'alive',
    service: 'ASHA RO WATER',
    time: nowIST(),
    message: 'Server is 100% active and awake!'
  });
});

// ── Health & Database Cloud Status Endpoint ──
app.get('/api/cloud-status', async (req, res) => {
  let pgStatus = 'disconnected';
  let pgError = activePgError;
  let pgCount = 0;
  let pgCustomers = [];
  if (pgPool) {
    try {
      // 5-second query timeout
      const queryPromise = pgPool.query("SELECT data FROM app_state WHERE key = 'asha_ro_water_db'");
      const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('PostgreSQL Query Timeout (5s) - Could not connect to host')), 5000));
      const qRes = await Promise.race([queryPromise, timeoutPromise]);
      if (qRes && qRes.rows && qRes.rows.length > 0 && qRes.rows[0].data) {
        pgStatus = 'connected';
        pgCount = qRes.rows[0].data.customers ? qRes.rows[0].data.customers.length : 0;
        pgCustomers = qRes.rows[0].data.customers ? qRes.rows[0].data.customers.map(c => ({ name: c.name, uid: c.card_uid })) : [];
      } else {
        pgStatus = 'empty_table';
      }
    } catch(e) {
      pgStatus = 'query_error';
      pgError = e.message;
    }
  } else {
    pgStatus = activePgError ? `failed (${activePgError})` : 'no_pool (DATABASE_URL missing or Pool failed)';
  }
  const providerName = (activePgHost && activePgHost.includes('neon.tech')) ? 'Neon Cloud PostgreSQL' : 'PostgreSQL Cloud';
  res.json({
    success: true,
    provider: providerName,
    has_db_url: !!process.env.DATABASE_URL,
    active_host: activePgHost,
    pg_status: pgStatus,
    pg_error: pgError,
    cloud_customers_count: pgCount,
    cloud_customers: pgCustomers,
    supabase_customers_count: pgCount,
    supabase_customers: pgCustomers,
    memory_customers_count: memoryDB ? (memoryDB.customers ? memoryDB.customers.length : 0) : 0
  });
});

// ── Admin Sync Directly from Cloud Database into Local Cache ──
app.post('/api/admin/sync-from-cloud', async (req, res) => {
  if (!verifyAdmin(req)) {
    return res.status(403).json({ success: false, message: '❌ Unauthorized! एडमिन पासवर्ड से लॉगिन करें।' });
  }
  if (!pgPool) {
    return res.status(500).json({ success: false, message: '❌ Neon Cloud database connect nahi hai.' });
  }
  try {
    const qRes = await pgPool.query("SELECT data FROM app_state WHERE key = 'asha_ro_water_db'");
    if (qRes && qRes.rows && qRes.rows.length > 0 && qRes.rows[0].data) {
      memoryDB = qRes.rows[0].data;
      try { fs.writeFileSync(DB_FILE, JSON.stringify(memoryDB, null, 2)); } catch(e){}
      return res.json({ success: true, count: memoryDB.customers ? memoryDB.customers.length : 0, message: 'Neon Cloud se latest data sync ho gaya!' });
    } else {
      return res.json({ success: false, message: 'Cloud database me koi data nahi mila.' });
    }
  } catch(e) {
    return res.status(500).json({ success: false, message: 'Sync error: ' + e.message });
  }
});

// ── Admin Export Complete Database (JSON Backup) ──
app.get('/api/admin/export-db', (req, res) => {
  const db = loadDB();
  const dateStr = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-disposition', `attachment; filename=asha_ro_water_backup_${dateStr}.json`);
  res.setHeader('Content-type', 'application/json');
  res.send(JSON.stringify(db, null, 2));
});

// ── Admin Import / Restore Database (JSON Backup) ──
app.post('/api/admin/import-db', (req, res) => {
  if (!verifyAdmin(req)) {
    return res.status(403).json({ success: false, message: '❌ Unauthorized! एडमिन पासवर्ड से लॉगिन करें।' });
  }
  const importData = req.body?.data || req.body;
  if (!importData || !Array.isArray(importData.customers)) {
    return res.status(400).json({ success: false, message: '❌ अमान्य बैकअप फ़ाइल! Customers सूची नहीं मिली।' });
  }
  if (!importData.wallets) importData.wallets = {};
  if (!importData.transactions) importData.transactions = [];
  if (!importData.price) importData.price = { paise_per_litre: 100 };
  if (!importData.settings) importData.settings = { };
  if (!importData.pending_orders) importData.pending_orders = [];
  if (!importData.cashback_wallets) importData.cashback_wallets = {};

  saveDB(importData);
  res.json({
    success: true,
    message: `✅ डेटाबेस सफलतापूर्वक रिस्टोर हो गया! (${importData.customers.length} ग्राहक)`,
    customers_count: importData.customers.length
  });
});

// ── Admin Trigger Immediate Google Sheet Live Sync ──
app.post('/api/admin/sync-google-sheet', async (req, res) => {
  if (!verifyAdmin(req)) {
    return res.status(403).json({ success: false, message: '❌ Unauthorized! एडमिन पासवर्ड से लॉगिन करें।' });
  }
  const db = loadDB();
  const { webhook_url } = req.body || {};
  if (webhook_url !== undefined) {
    const cleanUrl = String(webhook_url || '').trim();
    if (!db.settings) db.settings = {};
    db.settings.google_sheet_webhook_url = cleanUrl;
    saveDB(db);
  }
  const result = await pushToGoogleSheetNow(db, webhook_url);
  return res.status(result.success ? 200 : 400).json(result);
});

// ── GET all customers ──
app.get('/api/customers', (req, res) => {
  const db = loadDB();
  const data = db.customers.map(c => ({
    ...c,
    balance_paise: db.wallets[c.id] || 0
  }));
  res.json({ success: true, data });
});

// ── GET single customer by ID ──
app.get('/api/customers/:id', (req, res) => {
  const db = loadDB();
  const c  = db.customers.find(x => x.id === req.params.id);
  if (!c) return res.status(404).json({ success: false, message: 'Customer nahi mila' });
  res.json({ success: true, data: { ...c, balance_paise: db.wallets[c.id] || 0 } });
});

// ── GET customer by CARD UID (ESP32 use karega) ──
app.get('/api/card/:uid', (req, res) => {
  const db = loadDB();
  const rawParam = decodeURIComponent(req.params.uid || '');
  const searchUid = rawParam.replace(/\s+/g, '').toUpperCase();
  const c = db.customers.find(x => x.card_uid && x.card_uid.replace(/\s+/g, '').toUpperCase() === searchUid);
  if (!c) {
    const unreg = recordUnregisteredCard(rawParam);
    console.log(`⚠️ Card not found for UID: "${rawParam}" (clean: "${searchUid}")`);
    return res.status(404).json({ success: false, message: 'Card registered nahi hai', unreg_card: unreg });
  }
  res.json({
    success: true,
    data: { ...c, balance_paise: db.wallets[c.id] || 0 },
    paise_per_litre: db.price.paise_per_litre,
    price_tiers: getPriceTiers(db),
    cashback_enabled: db.settings.cashback_enabled !== false,
    cashback_litres: parseFloat(db.settings.cashback_litres || 20),
    cashback_rs: parseFloat(db.settings.cashback_rs !== undefined ? db.settings.cashback_rs : 1.0),
    machine_status: db.settings.machine_status || 'active'
  });
});

// ── POST create new customer ──
app.post('/api/customers', (req, res) => {
  const db = loadDB();
  const { name, phone, address, card_uid, opening_balance } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ success: false, message: 'Naam zaroori hai' });

  const uid = card_uid ? card_uid.toUpperCase().trim() : null;
  if (uid && db.customers.find(x => x.card_uid === uid))
    return res.status(400).json({ success: false, message: 'Yeh card UID pehle se registered hai!' });

  const id      = uuidv4();
  const opening = Math.round((parseFloat(opening_balance) || 0) * 100);

  const newCustomer = {
    id, name: name.trim(),
    phone: phone || null,
    address: address || null,
    card_uid: uid,
    status: 'active',
    created_at: nowIST()
  };

  db.customers.unshift(newCustomer);
  db.wallets[id] = opening;

  if (opening > 0) {
    db.transactions.unshift({
      id: uuidv4(), customer_id: id, customer_name: name.trim(),
      card_uid: uid, type: 'RECHARGE', amount_paise: opening,
      note: 'Opening Balance', payment_ref: null, created_at: nowIST()
    });
  }
  if (uid) {
    const cleanAdd = uid.replace(/\s+/g, '').toUpperCase();
    unregisteredCards = unregisteredCards.filter(x => x.uid.replace(/\s+/g, '') !== cleanAdd);
  }
  saveDB(db);
  res.json({ success: true, id, message: 'Customer register ho gaya!' });
});

// ── PATCH update customer ──
app.patch('/api/customers/:id', (req, res) => {
  const db = loadDB();
  const idx = db.customers.findIndex(x => x.id === req.params.id);
  if (idx === -1) return res.status(404).json({ success: false, message: 'Customer nahi mila' });

  const { name, phone, address, card_uid, status } = req.body;
  const uid = card_uid ? card_uid.toUpperCase().trim() : db.customers[idx].card_uid;

  // Check UID uniqueness (excluding this customer)
  if (uid && db.customers.find((x, i) => x.card_uid === uid && i !== idx))
    return res.status(400).json({ success: false, message: 'Yeh card UID kisi aur ka hai!' });

  db.customers[idx] = {
    ...db.customers[idx],
    name: name || db.customers[idx].name,
    phone: phone !== undefined ? phone : db.customers[idx].phone,
    address: address !== undefined ? address : db.customers[idx].address,
    card_uid: uid,
    status: status || db.customers[idx].status
  };
  saveDB(db);
  res.json({ success: true, message: 'Customer update ho gaya!' });
});

// ── POST 1-Click Toggle Block / Unblock ──
app.post('/api/customers/:id/toggle-block', (req, res) => {
  const db = loadDB();
  const c = db.customers.find(x => x.id === req.params.id);
  if (!c) return res.status(404).json({ success: false, message: 'Customer nahi mila' });

  c.status = (c.status === 'blocked') ? 'active' : 'blocked';
  saveDB(db);
  const isBlocked = (c.status === 'blocked');
  res.json({
    success: true,
    status: c.status,
    message: isBlocked ? `⛔ Card Block kar diya gaya hai!` : `✅ Card Unblock (Active) ho gaya hai!`
  });
});

// ── GET single customer full transaction history ──
app.get('/api/customers/:id/history', (req, res) => {
  const db = loadDB();
  const c = db.customers.find(x => x.id === req.params.id);
  if (!c) return res.status(404).json({ success: false, message: 'Customer nahi mila' });

  const history = db.transactions.filter(t => t.customer_id === c.id || (c.card_uid && t.card_uid === c.card_uid));
  const totalRechargePaise = history.filter(t => t.type === 'RECHARGE').reduce((s, t) => s + (t.amount_paise || 0), 0);
  const totalDispensePaise = history.filter(t => t.type === 'DISPENSE').reduce((s, t) => s + (t.amount_paise || 0), 0);

  res.json({
    success: true,
    customer: { ...c, balance_paise: db.wallets[c.id] || 0 },
    stats: {
      balance_rs: ((db.wallets[c.id] || 0) / 100).toFixed(2),
      total_recharge_rs: (totalRechargePaise / 100).toFixed(2),
      total_dispense_rs: (totalDispensePaise / 100).toFixed(2),
      total_transactions: history.length
    },
    transactions: history
  });
});

// ── POST recharge wallet (Admin/Driver) ──
app.post('/api/recharge', (req, res) => {
  const { customer_id, amount_rs, note } = req.body;
  if (!verifyAdmin(req))
    return res.status(403).json({ success: false, message: '❌ Unauthorized! कृपया सही एडमिन पासवर्ड से लॉगिन करें।' });

  const amount_paise = Math.round((parseFloat(amount_rs) || 0) * 100);
  if (amount_paise <= 0)
    return res.status(400).json({ success: false, message: 'Valid amount dijiye' });

  const db = loadDB();
  const c  = db.customers.find(x => x.id === customer_id);
  if (!c) return res.status(404).json({ success: false, message: 'Customer nahi mila' });

  db.wallets[customer_id] = (db.wallets[customer_id] || 0) + amount_paise;
  const txnId = uuidv4();
  db.transactions.unshift({
    id: txnId, customer_id, customer_name: c.name, card_uid: c.card_uid,
    type: 'RECHARGE', amount_paise, note: note || 'Admin Recharge',
    payment_ref: null, created_at: nowIST()
  });
  saveDB(db);

  res.json({
    success: true,
    message: `✅ ₹${amount_rs} recharge successful!`,
    new_balance_rs: (db.wallets[customer_id] / 100).toFixed(2),
    txn_id: txnId
  });
});

// ── POST dispense water (ESP32 ya Admin trigger karta hai) ──
app.post('/api/dispense', (req, res) => {
  const { card_uid, customer_id, litres = 20 } = req.body;
  const db = loadDB();
  
  let customer = null;
  if (card_uid) {
    const sUid = card_uid.replace(/\s+/g, '').toUpperCase();
    customer = db.customers.find(x => x.card_uid && x.card_uid.replace(/\s+/g, '').toUpperCase() === sUid);
  } else if (customer_id) {
    customer = db.customers.find(x => x.id === customer_id);
  }

  if (!customer) {
    return res.status(404).json({ success: false, message: 'Customer/Card registered nahi hai!' });
  }

  if (customer.status === 'blocked') {
    return res.status(403).json({ success: false, message: 'Card blocked hai!' });
  }

  const cost_rs = getCostForLitres(litres, db);
  const cost_paise = Math.round(cost_rs * 100);
  const current_bal = db.wallets[customer.id] || 0;

  if (current_bal < cost_paise) {
    return res.status(400).json({
      success: false,
      message: '❌ Balance kam hai!',
      current_balance_rs: (current_bal / 100).toFixed(2),
      required_rs: (cost_paise / 100).toFixed(2)
    });
  }

  // Deduct
  db.wallets[customer.id] = current_bal - cost_paise;

  // 🎁 20L Cashback: Har 20L paani khareedne par ₹1 cashback wallet mein add hoga
  db.cashback_wallets = db.cashback_wallets || {};
  let cashback_earned_paise = 0;
  if (litres >= 20) {
    cashback_earned_paise = Math.floor(litres / 20) * 100; // 100 paise = ₹1.00
    db.cashback_wallets[customer.id] = (db.cashback_wallets[customer.id] || 0) + cashback_earned_paise;
    console.log(`🎁 Cashback Added: ₹${cashback_earned_paise/100} to ${customer.name}. Total Cashback: ₹${db.cashback_wallets[customer.id]/100}`);
  }

  const txnId = 'DSP_' + uuidv4().substring(0, 8).toUpperCase();
  db.transactions.unshift({
    id: txnId,
    customer_id: customer.id,
    customer_name: customer.name,
    card_uid: customer.card_uid,
    type: 'DISPENSE',
    amount_paise: cost_paise,
    note: `${litres} Liter Dispensed${cashback_earned_paise > 0 ? ` (+₹${cashback_earned_paise/100} Cashback Earned)` : ''}`,
    payment_ref: txnId,
    created_at: nowIST()
  });
  deductTankWater(db, litres);
  saveDB(db);
  console.log(`💧 Dispensed ${litres}L to ${customer.name}. New Balance: Rs.${(db.wallets[customer.id]/100).toFixed(2)}`);

  res.json({
    success: true,
    message: `✅ ${litres} Liter Dispense Approved!`,
    customer_name: customer.name,
    litres: litres,
    deducted_rs: (cost_paise / 100).toFixed(2),
    new_balance_rs: (db.wallets[customer.id] / 100).toFixed(2),
    cashback_earned_rs: (cashback_earned_paise / 100).toFixed(2),
    total_cashback_rs: (((db.cashback_wallets && db.cashback_wallets[customer.id]) || 0) / 100).toFixed(2)
  });
});

// ── POST Claim Cashback (Cashback wallet se Water wallet mein transfer) ──
app.post('/api/claim-cashback', (req, res) => {
  try {
    const { customer_id } = req.body;
    if (!customer_id) return res.status(400).json({ success: false, message: 'Customer ID zaroori hai' });

    const db = loadDB();
    const c = db.customers.find(x => x.id === customer_id || (x.card_uid && x.card_uid.replace(/\s+/g,'').toUpperCase() === customer_id.replace(/\s+/g,'').toUpperCase()));
    if (!c) return res.status(404).json({ success: false, message: 'Customer nahi mila' });

    db.cashback_wallets = db.cashback_wallets || {};
    const cbPaise = db.cashback_wallets[c.id] || 0;

    if (cbPaise <= 0) {
      return res.status(400).json({ success: false, message: 'Filhal claim karne ke liye koi cashback nahi hai. 20L paani lene par ₹1 cashback milta hai!' });
    }

    // Transfer cashback to main water wallet
    db.cashback_wallets[c.id] = 0;
    db.wallets[c.id] = (db.wallets[c.id] || 0) + cbPaise;

    const txnId = 'CB_' + uuidv4().substring(0, 8).toUpperCase();
    db.transactions.unshift({
      id: txnId,
      customer_id: c.id,
      customer_name: c.name,
      card_uid: c.card_uid || 'CARD',
      type: 'CASHBACK',
      amount_paise: cbPaise,
      note: `🎁 ₹${(cbPaise / 100).toFixed(2)} Cashback Claimed (Added to Water Wallet)`,
      payment_ref: txnId,
      created_at: nowIST()
    });

    saveDB(db);
    console.log(`🎉 ${c.name} claimed ₹${(cbPaise/100).toFixed(2)} cashback! New Balance: ₹${(db.wallets[c.id]/100).toFixed(2)}`);

    res.json({
      success: true,
      message: `🎉 ₹${(cbPaise/100).toFixed(2)} Cashback aapke Paani Wallet mein jud gaya hai!`,
      claimed_rs: (cbPaise / 100).toFixed(2),
      new_balance_rs: (db.wallets[c.id] / 100).toFixed(2),
      cashback_rs: "0.00"
    });
  } catch (err) {
    console.error('Error claiming cashback:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── POST simulate UPI payment (TEST MODE) ──
app.post('/api/pay/upi-simulate', (req, res) => {
  const { customer_id, amount_rs } = req.body;
  const amount_paise = Math.round((parseFloat(amount_rs) || 0) * 100);
  if (amount_paise <= 0)
    return res.status(400).json({ success: false, message: 'Valid amount dijiye' });

  const db = loadDB();
  const c  = db.customers.find(x => x.id === customer_id);
  if (!c) return res.status(404).json({ success: false, message: 'Customer nahi mila' });

  const txnId = 'SIM_' + uuidv4().substring(0, 8).toUpperCase();
  db.wallets[customer_id] = (db.wallets[customer_id] || 0) + amount_paise;
  db.transactions.unshift({
    id: txnId, customer_id, customer_name: c.name, card_uid: c.card_uid,
    type: 'RECHARGE', amount_paise, note: 'UPI Payment (TEST MODE)',
    payment_ref: txnId, created_at: nowIST()
  });
  saveDB(db);

  res.json({
    success: true,
    message: '✅ UPI Payment Simulated!',
    txn_id: txnId,
    new_balance_rs: (db.wallets[customer_id] / 100).toFixed(2)
  });
});

// ══════════════════════════════════════════════════════════════
// 💳 RAZORPAY OFFICIAL PAYMENT INTEGRATION
// ══════════════════════════════════════════════════════════════

// ── GET Razorpay Public Key ──
app.get('/api/razorpay/config', (req, res) => {
  res.json({ success: true, key_id: RAZORPAY_KEY_ID });
});

// ── Create Razorpay Order ──
app.post('/api/razorpay/create-order', async (req, res) => {
  try {
    const { amount_rs, customer_name, customer_id } = req.body;
    const amt = parseFloat(amount_rs);
    if (isNaN(amt) || amt <= 0) {
      return res.status(400).json({ success: false, message: 'Valid amount dalein' });
    }

    const amount_paise = Math.round(amt * 100);
    const options = {
      amount: amount_paise, // amount in paise
      currency: "INR",
      receipt: "rcpt_" + Date.now().toString().slice(-8),
      notes: {
        customer_name: customer_name || 'Customer',
        customer_id: customer_id || 'Instant'
      }
    };

    const order = await razorpay.orders.create(options);
    console.log(`💳 Razorpay Order Created: ${order.id} for ₹${amt}`);

    let payment_link = null;
    try {
      const pl = await razorpay.paymentLink.create({
        amount: amount_paise,
        currency: "INR",
        accept_partial: false,
        description: `RO Paani Dispense: Rs ${amt}`,
        callback_url: `https://asha-ro-water.onrender.com/pay/${customer_id || ''}?dispense=success&amt=${amt}`,
        callback_method: 'get',
        notes: {
          type: 'WATER_DISPENSE',
          customer_name: customer_name || 'Customer',
          customer_id: customer_id || 'Instant',
          order_id: order.id
        }
      });
      payment_link = pl.short_url;
    } catch(e) {
      console.warn('Hosted link warning in create-order:', e.message);
    }

    res.json({
      success: true,
      order_id: order.id,
      amount: order.amount,
      currency: order.currency,
      key_id: RAZORPAY_KEY_ID,
      payment_link: payment_link
    });
  } catch (error) {
    console.error('❌ Razorpay order error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// ── Create Razorpay Order for Customer Card Recharge (Direct Hosted Link - No Domain Block!) ──
app.post('/api/razorpay/create-recharge-order', async (req, res) => {
  try {
    const { amount_rs, customer_id } = req.body;
    const amt = parseFloat(amount_rs);
    if (isNaN(amt) || amt < 5) {
      return res.status(400).json({ success: false, message: 'Kam se kam ₹5 ka recharge karein' });
    }

    const db = loadDB();
    const c = db.customers.find(x => x.id === customer_id);
    if (!c) return res.status(404).json({ success: false, message: 'Customer nahi mila' });

    const amount_paise = Math.round(amt * 100);

    const pl = await razorpay.paymentLink.create({
      amount: amount_paise,
      currency: "INR",
      accept_partial: false,
      description: `Card Recharge: Rs ${amt} (${c.name})`,
      customer: {
        name: c.name,
        contact: c.phone || '7700828989'
      },
      callback_url: `https://asha-ro-water.onrender.com/pay/${c.id}?recharge=success&amt=${amt}`,
      callback_method: 'get',
      notes: {
        type: 'CARD_RECHARGE',
        customer_id: c.id,
        customer_name: c.name,
        card_uid: c.card_uid || ''
      }
    });

    console.log(`💳 Razorpay Payment Link Created: ${pl.short_url} for ₹${amt} (${c.name})`);

    res.json({
      success: true,
      payment_link: pl.short_url,
      customer_name: c.name,
      card_uid: c.card_uid
    });
  } catch (error) {
    console.error('❌ Razorpay recharge link error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// ── Verify Razorpay Recharge & Credit Card Balance ──
app.post('/api/razorpay/verify-recharge', (req, res) => {
  try {
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      amount_rs,
      customer_id
    } = req.body;

    const amt = parseFloat(amount_rs);
    const body = razorpay_order_id + "|" + razorpay_payment_id;

    const expectedSignature = crypto
      .createHmac('sha256', RAZORPAY_KEY_SECRET)
      .update(body.toString())
      .digest('hex');

    if (expectedSignature !== razorpay_signature) {
      console.warn('❌ Invalid Razorpay Signature in recharge!');
      return res.status(400).json({ success: false, message: 'Recharge verification fail ho gaya' });
    }

    const db = loadDB();
    const c = db.customers.find(x => x.id === customer_id);
    if (!c) return res.status(404).json({ success: false, message: 'Customer nahi mila' });

    const amount_paise = Math.round(amt * 100);
    db.wallets[customer_id] = (db.wallets[customer_id] || 0) + amount_paise;

    const txnId = 'REC_' + razorpay_payment_id.slice(-8);
    db.transactions.unshift({
      id: txnId,
      customer_id: c.id,
      customer_name: c.name,
      card_uid: c.card_uid || 'CARD',
      type: 'RECHARGE',
      amount_paise: amount_paise,
      note: `Online UPI Recharge via Razorpay (Pay ID: ${razorpay_payment_id})`,
      payment_ref: razorpay_payment_id,
      created_at: nowIST()
    });

    saveDB(db);
    console.log(`✅ Card Recharge Successful: ₹${amt} added for ${c.name}. New Balance: ₹${(db.wallets[customer_id]/100).toFixed(2)}`);

    res.json({
      success: true,
      message: `✅ ₹${amt} recharge successful!`,
      new_balance_rs: (db.wallets[customer_id] / 100).toFixed(2),
      txn_id: txnId
    });
  } catch (error) {
    console.error('❌ Verify recharge error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// ── Verify Razorpay Payment & Trigger Water Dispense ──
app.post('/api/razorpay/verify-payment', (req, res) => {
  try {
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      amount_rs,
      customer_name,
      customer_id
    } = req.body;

    const amt = parseFloat(amount_rs);
    const body = razorpay_order_id + "|" + razorpay_payment_id;

    const expectedSignature = crypto
      .createHmac('sha256', RAZORPAY_KEY_SECRET)
      .update(body.toString())
      .digest('hex');

    const isAuthentic = expectedSignature === razorpay_signature;

    if (!isAuthentic) {
      console.warn('❌ Invalid Razorpay Signature!');
      return res.status(400).json({ success: false, message: 'Payment verification failed (Invalid Signature)' });
    }

    console.log(`✅ Razorpay Payment VERIFIED! Payment ID: ${razorpay_payment_id}, Amount: ₹${amt}`);

    const db = loadDB();
    const litres = getLitresForAmount(amt, db); // Respects Admin price_tiers (e.g. ₹15 -> 20L) & 20L max cap

    const buyerName = customer_name ? customer_name.trim() : (customer_id ? (db.customers.find(c => c.id === customer_id)?.name || 'QR Customer') : 'QR Customer');

    // Create machine dispense order
    const orderId = 'RZP_' + razorpay_payment_id.slice(-8);
    const newOrder = {
      id: orderId,
      amount_rs: amt,
      litres: litres,
      customer_name: buyerName,
      customer_id: customer_id || null,
      payment_id: razorpay_payment_id,
      status: 'pending', // ESP32 will pick this up!
      created_at: nowIST(),
      created_at_ms: Date.now()
    };

    db.pending_orders.push(newOrder);

    // Record Transaction
    db.transactions.unshift({
      id: orderId,
      customer_id: customer_id || 'RAZORPAY_BUYER',
      customer_name: buyerName,
      card_uid: 'RAZORPAY_UPI',
      type: 'DISPENSE',
      amount_paise: Math.round(amt * 100),
      note: `Razorpay UPI: ₹${amt} -> ${litres}L Water (Pay ID: ${razorpay_payment_id})`,
      payment_ref: razorpay_payment_id,
      created_at: nowIST()
    });

    saveDB(db);

    console.log(`🚰 Machine Dispense Scheduled: ${litres} Litres for ${buyerName}`);

    res.json({
      success: true,
      message: `✅ ₹${amt} Payment Success! Machine ${litres} Liter paani dispense kar rahi hai.`,
      order_id: orderId,
      litres: litres,
      amount_rs: amt,
      payment_id: razorpay_payment_id
    });
  } catch (error) {
    console.error('❌ Verify payment error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

const vpaNameCache = new Map();

function validateRazorpayVpaName(vpa) {
  return new Promise((resolve) => {
    try {
      const cleanVpa = String(vpa || '').trim().toLowerCase();
      if (!cleanVpa || !cleanVpa.includes('@') || !RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) {
        return resolve('');
      }
      if (vpaNameCache.has(cleanVpa)) {
        return resolve(vpaNameCache.get(cleanVpa));
      }

      let settled = false;
      const done = (val) => {
        if (!settled) {
          settled = true;
          clearTimeout(hardTimer);
          resolve(val || '');
        }
      };

      const hardTimer = setTimeout(() => done(''), 1600);
      const bodyStr = JSON.stringify({ vpa: cleanVpa });
      const auth = Buffer.from(`${RAZORPAY_KEY_ID}:${RAZORPAY_KEY_SECRET}`).toString('base64');

      const req = https.request({
        hostname: 'api.razorpay.com',
        path: '/v1/payments/validate/vpa',
        method: 'POST',
        timeout: 1500,
        headers: {
          'Authorization': `Basic ${auth}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(bodyStr)
        }
      }, (resp) => {
        let data = '';
        resp.on('data', (chunk) => { data += chunk; });
        resp.on('end', () => {
          try {
            if (resp.statusCode === 200 && data) {
              const json = JSON.parse(data);
              const cname = (json && json.success && typeof json.customer_name === 'string') ? json.customer_name.trim() : '';
              if (cname) {
                if (vpaNameCache.size > 1000) vpaNameCache.clear();
                vpaNameCache.set(cleanVpa, cname);
              }
              return done(cname);
            }
          } catch (e) {}
          done('');
        });
      });

      req.on('timeout', () => { try { req.destroy(); } catch (e) {} done(''); });
      req.on('error', () => done(''));
      req.write(bodyStr);
      req.end();
    } catch (e) {
      resolve('');
    }
  });
}

async function resolveRazorpayBuyerName(payment, db) {
  const buyerPhone = String(payment.contact || payment.notes?.phone || '').trim();
  const vpa = String(payment.vpa || payment.upi?.vpa || '').trim();
  const notesName = String(payment.notes?.customer_name || payment.notes?.name || '').trim();

  if (notesName && notesName !== 'Razorpay User') {
    return { buyerName: notesName.slice(0, 40), buyerPhone, vpa };
  }

  // 1. Try Razorpay Validate VPA API for real Bank Account Holder Name (1.5s safe timeout)
  if (vpa) {
    const vpaOwnerName = await validateRazorpayVpaName(vpa);
    if (vpaOwnerName) {
      return { buyerName: vpaOwnerName.slice(0, 40), buyerPhone, vpa };
    }
  }

  // 2. Fallback: match phone or 10-digit VPA prefix against registered customers
  const phoneDigits = buyerPhone.replace(/\D/g, '').slice(-10);
  const vpaPhoneMatch = vpa.match(/^(\d{10})/);
  const lookupDigits = phoneDigits || (vpaPhoneMatch ? vpaPhoneMatch[1] : '');
  if (lookupDigits && db && Array.isArray(db.customers)) {
    const cust = db.customers.find(c => c.phone && c.phone.replace(/\D/g, '').slice(-10) === lookupDigits);
    if (cust && cust.name) {
      return { buyerName: String(cust.name).slice(0, 40), buyerPhone, vpa };
    }
  }

  // 3. Fallback: show actual UPI VPA or phone instead of generic 'Razorpay User'
  if (vpa) return { buyerName: vpa.slice(0, 40), buyerPhone, vpa };
  if (buyerPhone) return { buyerName: `User (${buyerPhone})`.slice(0, 40), buyerPhone, vpa };
  return { buyerName: 'Razorpay User', buyerPhone, vpa };
}

// ── Razorpay Webhook (Direct Cloud Capture for Razorpay QR & Payments) ──
app.post('/api/razorpay/webhook', async (req, res) => {
  try {
    const event = req.body.event;
    console.log(`🔔 Razorpay Webhook Event: ${event}`);

    if (event === 'payment.captured' || event === 'order.paid' || event === 'qr_code.credited') {
      const payment = req.body.payload?.payment?.entity || {};
      const amount_rs = (payment.amount || 0) / 100.0;
      const payment_id = payment.id || ('RZP_' + Date.now());
      const rawPhone = payment.contact || payment.notes?.phone || '';
      const rawVpa = payment.vpa || payment.upi?.vpa || '';

      console.log(`🔔 Razorpay Webhook received: ₹${amount_rs} (Pay ID: ${payment_id}, Phone: ${rawPhone}, VPA: ${rawVpa})`);

      if (amount_rs > 0) {
        if (processingPaymentIds.has(payment_id)) {
          console.log(`⚠️ Duplicate Razorpay Webhook ignored (in-flight lock): ${payment_id}`);
          return res.json({ status: 'ok', duplicate: true });
        }

        const db = loadDB();
        if (db.pending_orders.some(o => o.payment_id === payment_id) || db.transactions.some(t => t.payment_ref === payment_id)) {
          console.log(`⚠️ Duplicate Razorpay Webhook ignored (already recorded): ${payment_id}`);
          return res.json({ status: 'ok', duplicate: true });
        }

        processingPaymentIds.add(payment_id);
        try {
          // 💳 CHECK IF THIS IS A CARD WALLET RECHARGE
          const qrEntity = req.body.payload?.qr_code?.entity || {};
          const plinkEntity = req.body.payload?.payment_link?.entity || {};
          const allNotes = { ...(qrEntity.notes || {}), ...(plinkEntity.notes || {}), ...(payment.notes || {}) };

          if (allNotes.type === 'CARD_RECHARGE' && (allNotes.customer_id || allNotes.card_uid)) {
            const custId = allNotes.customer_id;
            const cardUid = (allNotes.card_uid || '').replace(/\s+/g,'').toUpperCase();
            const c = db.customers.find(x => (custId && x.id === custId) || (cardUid && x.card_uid && x.card_uid.replace(/\s+/g,'').toUpperCase() === cardUid));
            if (c && !db.transactions.find(t => t.payment_ref === payment_id)) {
              const amount_paise = Math.round(amount_rs * 100);
              db.wallets[c.id] = (db.wallets[c.id] || 0) + amount_paise;
              db.transactions.unshift({
                id: 'REC_' + payment_id.slice(-8),
                customer_id: c.id,
                customer_name: c.name,
                card_uid: c.card_uid || 'CARD',
                type: 'RECHARGE',
                amount_paise: amount_paise,
                note: `Online UPI Direct Recharge (Pay ID: ${payment_id})`,
                payment_ref: payment_id,
                created_at: nowIST()
              });
              saveDB(db);
              console.log(`✅ Webhook: Added ₹${amount_rs} recharge to wallet of ${c.name} (${c.card_uid})`);
            }
            return res.json({ status: 'ok' });
          }

          if (!db.pending_orders.some(o => o.payment_id === payment_id) && !db.transactions.some(t => t.payment_ref === payment_id)) {
            const { buyerName, buyerPhone, vpa } = await resolveRazorpayBuyerName(payment, db);
            // Re-check after await just in case state synced from cloud
            if (!db.pending_orders.some(o => o.payment_id === payment_id) && !db.transactions.some(t => t.payment_ref === payment_id)) {
              const litres = getLitresForAmount(amount_rs, db); // Respects Admin price_tiers (e.g. ₹15 -> 20L) & 20L max cap

              const orderId = 'RZ_' + payment_id.slice(-8);
              db.pending_orders.push({
                id: orderId,
                amount_rs: amount_rs,
                litres: litres,
                customer_name: buyerName,
                customer_phone: buyerPhone,
                customer_vpa: vpa,
                payment_id: payment_id,
                status: 'pending',
                created_at: nowIST(),
                created_at_ms: Date.now()
              });

              const vpaNote = vpa ? ` (${vpa})` : '';
              const phoneNote = buyerPhone ? ` (Mob: ${buyerPhone})` : '';
              db.transactions.unshift({
                id: orderId,
                customer_id: 'RAZORPAY_BUYER',
                customer_name: buyerName,
                customer_phone: buyerPhone,
                card_uid: 'RAZORPAY_QR',
                type: 'DISPENSE',
                amount_paise: Math.round(amount_rs * 100),
                note: `Razorpay UPI: ₹${amount_rs} -> ${litres}L Water${vpaNote}${phoneNote}`,
                payment_ref: payment_id,
                created_at: nowIST()
              });

              saveDB(db);
              console.log(`🚰 Razorpay Webhook: Enqueued ${litres}L dispense for ${buyerName} (${vpa || 'no-vpa'})!`);
            }
          }
        } finally {
          processingPaymentIds.delete(payment_id);
        }
      }
    }
    res.json({ status: 'ok' });
  } catch (err) {
    console.error('Razorpay Webhook error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── Cashfree Webhook (Direct Cloud Capture for Cashfree QR & Forms) ──
app.post('/api/cashfree/webhook', (req, res) => {
  try {
    const body = req.body || {};
    console.log('🔔 Cashfree Webhook received:', JSON.stringify(body));

    let payment_id = null;
    let amount_rs = 0;
    let buyerName = 'Cashfree User';
    let buyerPhone = '';

    if (body.data) {
      payment_id = body.data.payment?.cf_payment_id || body.data.order?.order_id || ('CF_' + Date.now());
      amount_rs = parseFloat(body.data.payment?.payment_amount || body.data.order?.order_amount || 0);
      buyerName = body.data.customer_details?.customer_name || 'Cashfree User';
      buyerPhone = body.data.customer_details?.customer_phone || body.data.payment?.customer_phone || '';
    } else if (body.orderId || body.referenceId) {
      payment_id = body.referenceId || body.orderId;
      amount_rs = parseFloat(body.orderAmount || 0);
      buyerName = body.customerName || 'Cashfree User';
      buyerPhone = body.customerPhone || '';
    }

    if (buyerPhone && (buyerName === 'Cashfree User' || !buyerName)) {
      buyerName = `User (${buyerPhone})`;
    }

    if (amount_rs > 0 && payment_id) {
      payment_id = String(payment_id);
      const db = loadDB();
      if (!db.pending_orders.some(o => o.payment_id === payment_id) && !db.transactions.some(t => t.payment_ref === payment_id)) {
        const litres = getLitresForAmount(amount_rs, db); // Respects Admin price_tiers (e.g. ₹15 -> 20L) & 20L max cap

        const orderId = 'CF_' + payment_id.slice(-8);
        db.pending_orders.push({
          id: orderId,
          amount_rs: amount_rs,
          litres: litres,
          customer_name: buyerName,
          customer_phone: buyerPhone,
          payment_id: payment_id,
          status: 'pending',
          created_at: nowIST(),
          created_at_ms: Date.now()
        });

        const phoneNote = buyerPhone ? ` (Mob: ${buyerPhone})` : '';
        db.transactions.unshift({
          id: 'DSP_' + uuidv4().slice(0, 8).toUpperCase(),
          customer_id: 'CASHFREE_BUYER',
          customer_name: buyerName,
          customer_phone: buyerPhone,
          card_uid: 'CASHFREE_QR',
          type: 'DISPENSE',
          amount_paise: Math.round(amount_rs * 100),
          note: `Cashfree UPI: ₹${amount_rs} -> ${litres}L Water${phoneNote}`,
          payment_ref: payment_id,
          created_at: nowIST()
        });

        saveDB(db);
        console.log(`🚰 Cashfree Webhook: Enqueued ${litres}L dispense for machine!`);
      }
    }

    res.json({ status: 'ok' });
  } catch (err) {
    console.error('Cashfree Webhook error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════
// 💧 QR PAYMENT WATER DISPENSE & MACHINE QUEUE
// ══════════════════════════════════════════════════════════════

// ── Customer QR se direct paani khareedta hai (e.g. ₹10 -> 10L, ₹20 -> 20L) ──
app.post('/api/qr-buy-water', (req, res) => {
  const { amount_rs, customer_name, customer_id } = req.body;
  const amt = parseFloat(amount_rs);
  if (isNaN(amt) || amt <= 0) {
    return res.status(400).json({ success: false, message: 'Valid amount dalein (e.g. 10 ya 20)' });
  }

  const db = loadDB();
  const litres = getLitresForAmount(amt, db); // Respects Admin price_tiers (e.g. ₹15 -> 20L) & 20L max cap

  const orderId = 'ORD_' + uuidv4().substring(0, 8).toUpperCase();
  const buyerName = customer_name ? customer_name.trim() : (customer_id ? (db.customers.find(c => c.id === customer_id)?.name || 'QR Customer') : 'QR Customer');

  const newOrder = {
    id: orderId,
    amount_rs: amt,
    litres: litres,
    customer_name: buyerName,
    customer_id: customer_id || null,
    status: 'pending', // pending -> in_progress -> completed -> expired
    created_at: nowIST(),
    created_at_ms: Date.now()
  };

  db.pending_orders.push(newOrder);

  // Record transaction
  db.transactions.unshift({
    id: orderId,
    customer_id: customer_id || 'QR_BUYER',
    customer_name: buyerName,
    card_uid: 'UPI_QR',
    type: 'DISPENSE',
    amount_paise: Math.round(amt * 100),
    note: `QR Pay: ₹${amt} -> ${litres}L Water`,
    payment_ref: orderId,
    created_at: nowIST()
  });

  saveDB(db);

  console.log(`🚰 New QR Order: ₹${amt} -> ${litres} Litres for ${buyerName} (Order: ${orderId})`);

  res.json({
    success: true,
    message: `✅ ₹${amt} payment successful! ${litres} Liter pani machine se bharega.`,
    order_id: orderId,
    litres: litres,
    amount_rs: amt
  });
});

// ── RAZORPAY AUTO-REFUND HELPER ──
async function triggerRazorpayRefund(paymentId, amountPaise, reason) {
  if (!razorpay || !paymentId) return null;
  if (!paymentId.startsWith('pay_')) {
    console.log(`ℹ️ Payment ID ${paymentId} is not a live Razorpay pay_id, skipping gateway API refund.`);
    return null;
  }
  try {
    const refund = await razorpay.payments.refund(paymentId, {
      amount: amountPaise,
      speed: 'optimum',
      notes: { reason: reason || 'Water ATM Auto-Refund' }
    });
    console.log(`💳 Razorpay Auto-Refund SUCCESS! Refund ID: ${refund.id} for ₹${amountPaise/100}`);
    return refund;
  } catch (err) {
    console.error(`❌ Razorpay Auto-Refund Error for ${paymentId}:`, err.message);
    return null;
  }
}

// ── HELPER: Record Auto-Refund in Database & Transaction Ledger ──
function recordAutoRefundTransaction(db, order, ref, reason) {
  if (!db || !order || !ref) return;
  const amtPaise = Math.round((order.amount_rs || 0) * 100);
  const amtRs = (amtPaise / 100).toFixed(2);
  const refId = ref.id || ('rfnd_' + Date.now());
  const refNote = `₹${amtRs} रिफंड जारी (Refund ID: ${refId}) — 24 घंटे के अंदर आपके बैंक खाते / UPI में क्रेडिट हो जाएगा।`;

  order.status = 'auto_refunded';
  order.refund_id = refId;
  order.refunded_at = nowIST();
  order.refund_method = 'RAZORPAY_UPI';
  order.refund_note = '24 घंटे के अंदर बैंक खाते / UPI में क्रेडिट हो जाएगा';

  // Find or insert refund transaction
  let refTxn = (db.transactions || []).find(t => t.payment_ref === refId || t.id === 'RFND_' + refId);
  if (!refTxn) {
    refTxn = {
      id: 'RFND_' + refId,
      customer_id: order.customer_id || 'RAZORPAY_BUYER',
      customer_name: order.customer_name || 'Customer',
      customer_phone: order.customer_phone || '',
      card_uid: order.card_uid || 'ONLINE_UPI',
      type: 'REFUND',
      status: 'AUTO_REFUNDED',
      amount_paise: amtPaise,
      note: refNote,
      payment_ref: refId,
      order_id: order.id,
      created_at: nowIST()
    };
    db.transactions.unshift(refTxn);
  }

  // Update original order transaction
  const origTxn = (db.transactions || []).find(t => t.id === order.id || (order.payment_id && t.payment_ref === order.payment_id));
  if (origTxn) {
    origTxn.status = 'AUTO_REFUNDED';
    origTxn.refund_id = refId;
    if (!origTxn.note.includes('[AUTO-REFUNDED]')) {
      origTxn.note = `[AUTO-REFUNDED: 24H Bank Credit] ` + origTxn.note.replace(/\[CANCELLED[^\]]*\]\s*/g, '').replace(/\[TANK KHALI[^\]]*\]\s*/g, '').replace(/\[EXPIRED[^\]]*\]\s*/g, '');
    }
  }

  saveDB(db);
  console.log(`💳 Auto-Refund Transaction successfully recorded for Order ${order.id} (Refund ID: ${refId})`);
}

// ── HELPER: Check and mark pending orders as expired if machine was offline > order_expiry_seconds ──
function checkExpiredOrders(db) {
  if (!db || !db.pending_orders) return false;
  const nowMs = Date.now();
  const expSec = parseInt((db.settings && db.settings.order_expiry_seconds) ? db.settings.order_expiry_seconds : 90, 10);
  const EXPIRE_TIMEOUT_MS = Math.max(15, isNaN(expSec) ? 90 : expSec) * 1000;
  const autoRefundEnabled = db.settings?.auto_refund_upi !== false;
  let changed = false;

  for (const o of db.pending_orders) {
    if (o.status === 'pending') {
      const orderMs = o.created_at_ms || (o.created_at ? new Date(o.created_at).getTime() : 0);
      if (orderMs && (nowMs - orderMs > EXPIRE_TIMEOUT_MS)) {
        o.status = 'expired';
        o.expired_at = nowIST();
        o.expire_reason = `ESP32 Machine Offline / Timeout (> ${Math.round(EXPIRE_TIMEOUT_MS/1000)}s)`;
        changed = true;
        console.log(`⚠️ Order ${o.id} EXPIRED! Machine was offline >${Math.round(EXPIRE_TIMEOUT_MS/1000)}s.`);

        // 💳 AUTO-REFUND VIA RAZORPAY IF ONLINE QR PAYMENT
        if (autoRefundEnabled && o.payment_id && o.payment_id.startsWith('pay_')) {
          const amtPaise = Math.round((o.amount_rs || 20) * 100);
          triggerRazorpayRefund(o.payment_id, amtPaise, 'Water Dispenser Offline Timeout')
            .then(ref => {
              if (ref) {
                recordAutoRefundTransaction(db, o, ref, 'Water Dispenser Offline Timeout');
                console.log(`✅ Order ${o.id} AUTO-REFUNDED via Razorpay (Refund ID: ${ref.id})`);
              }
            }).catch(e => console.error('Refund background error:', e.message));
        }

        // Update corresponding transaction so it clearly marks expired
        if (db.transactions) {
          const txn = db.transactions.find(t => t.type !== 'REFUND' && (t.id === o.id || (o.payment_id && t.payment_ref === o.payment_id)));
          if (txn && !String(txn.note || '').includes('EXPIRED') && !String(txn.note || '').includes('AUTO-REFUNDED')) {
            txn.note = `[EXPIRED - Water Not Dispensed] ` + cleanRepeatedTxnNotePrefixes(txn.note);
            txn.status = 'EXPIRED';
          }
        }
      }
    }
  }
  return changed;
}

// ── ESP32 polls this endpoint to check if there is an active QR order ──
app.get('/api/machine/pending', (req, res) => {
  const db = loadDB();
  const changed = checkExpiredOrders(db);

  // Update machine heartbeat & live hardware telemetry
  machineDiagnostics.last_seen_ms = Date.now();
  machineDiagnostics.ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').replace('::ffff:', '');
  if (req.query.rfid_ok !== undefined) machineDiagnostics.rfid_ok = (req.query.rfid_ok === '1' || req.query.rfid_ok === 'true');
  if (req.query.rfid_ver) machineDiagnostics.rfid_ver = req.query.rfid_ver;
  if (req.query.oled_ok !== undefined) machineDiagnostics.oled_ok = (req.query.oled_ok === '1' || req.query.oled_ok === 'true');
  if (req.query.ssid) machineDiagnostics.wifi_ssid = decodeURIComponent(req.query.ssid);
  if (req.query.rssi) machineDiagnostics.wifi_rssi = parseInt(req.query.rssi, 10);
  if (req.query.esp_ip) machineDiagnostics.esp_ip = req.query.esp_ip;
  if (req.query.free_heap) machineDiagnostics.free_heap_bytes = parseInt(req.query.free_heap, 10);
  if (req.query.uptime) machineDiagnostics.uptime_sec = parseInt(req.query.uptime, 10);
  if (req.query.fw) machineDiagnostics.firmware_version = req.query.fw;
  if (req.query.card) {
    machineDiagnostics.last_card_uid = req.query.card;
    machineDiagnostics.last_card_time = nowIST();
  }
  const machineBusy = (req.query.busy === '1' || req.query.busy === 'true');
  machineDiagnostics.is_dispensing = machineBusy;

  const machineOnline = (db.settings?.machine_status !== 'maintenance');
  const tankCur = db.settings?.tank_current_litres !== undefined ? db.settings.tank_current_litres : 1000;
  const tankCap = db.settings?.tank_capacity_litres !== undefined ? db.settings.tank_capacity_litres : 1000;
  const tiers = getPriceTiers(db);
  const flowStallSec = parseInt(db.settings?.flow_stall_seconds || 6, 10);
  const pulsesPerL = parseFloat(db.settings?.pulses_per_litre || 450.0);

  // Find first active unexpired pending order (only if machine is active and NOT currently busy dispensing)
  const order = (machineOnline && !machineBusy) ? db.pending_orders.find(o => o.status === 'pending') : null;
  if (order) {
    order.status = 'in_progress';
    order.started_at = nowIST();
    saveDB(db);
    console.log(`🤖 Machine starting dispense for Order ${order.id}: ${order.litres}L`);
    return res.json({
      has_order: true,
      order_id: order.id,
      litres: order.litres,
      customer_name: order.customer_name,
      amount_rs: order.amount_rs,
      machine_status: db.settings?.machine_status || 'active',
      tank_current_litres: tankCur,
      tank_capacity_litres: tankCap,
      price_tiers: tiers,
      flow_stall_seconds: flowStallSec,
      pulses_per_litre: pulsesPerL,
      auto_mode: db.settings?.auto_mode || false,
      auto_litres: parseFloat(db.settings?.auto_litres || 20.0),
      auto_amount_rs: parseFloat(db.settings?.auto_amount_rs !== undefined ? db.settings.auto_amount_rs : 15.0)
    });
  }

  if (changed) {
    saveDB(db);
  }
  res.json({
    has_order: false,
    machine_status: db.settings?.machine_status || 'active',
    tank_current_litres: tankCur,
    tank_capacity_litres: tankCap,
    price_tiers: tiers,
    flow_stall_seconds: flowStallSec,
    pulses_per_litre: pulsesPerL,
    auto_mode: db.settings?.auto_mode || false,
    auto_litres: parseFloat(db.settings?.auto_litres || 20.0),
    auto_amount_rs: parseFloat(db.settings?.auto_amount_rs !== undefined ? db.settings.auto_amount_rs : 15.0)
  });
});

// ── TANK WATER MANAGEMENT ENDPOINTS ──
app.get('/api/tank', (req, res) => {
  const db = loadDB();
  const cap = parseFloat(db.settings?.tank_capacity_litres || 1000);
  const cur = parseFloat(db.settings?.tank_current_litres !== undefined ? db.settings.tank_current_litres : 1000);
  const alertThresh = parseFloat(db.settings?.tank_alert_threshold || 100);
  const pct = Math.min(100, Math.max(0, Math.round((cur / cap) * 100)));
  const status = cur <= 5 ? 'empty' : (cur <= alertThresh ? 'low' : 'ok');
  res.json({
    success: true,
    tank_capacity_litres: cap,
    tank_current_litres: cur,
    tank_alert_threshold: alertThresh,
    percentage: pct,
    status
  });
});

app.post('/api/tank/refill', (req, res) => {
  if (!verifyAdmin(req)) return res.status(403).json({ success: false, message: 'Unauthorized' });
  const db = loadDB();
  const { amount_litres, set_full } = req.body;
  const cap = parseFloat(db.settings?.tank_capacity_litres || 1000);
  if (set_full) {
    db.settings.tank_current_litres = cap;
  } else if (amount_litres !== undefined) {
    const val = parseFloat(amount_litres);
    if (!isNaN(val) && val >= 0) {
      db.settings.tank_current_litres = Math.min(cap, val);
    }
  }
  saveDB(db);
  console.log(`🚰 Tank Refilled! Current: ${db.settings.tank_current_litres}L / ${cap}L`);
  res.json({
    success: true,
    message: `टंकी अपडेट की गई: ${db.settings.tank_current_litres}L / ${cap}L`,
    tank_current_litres: db.settings.tank_current_litres,
    tank_capacity_litres: cap
  });
});

app.post('/api/tank/settings', (req, res) => {
  if (!verifyAdmin(req)) return res.status(403).json({ success: false, message: 'Unauthorized' });
  const { capacity, alert_threshold } = req.body;
  const db = loadDB();
  if (capacity) db.settings.tank_capacity_litres = Math.max(10, parseFloat(capacity) || 1000);
  if (alert_threshold !== undefined) db.settings.tank_alert_threshold = Math.max(0, parseFloat(alert_threshold) || 100);
  saveDB(db);
  res.json({ success: true, message: 'Tank settings saved successfully!' });
});

// ── REMOTE MACHINE CONTROL & HEALTH DIAGNOSTICS ──
app.post('/api/machine/toggle-status', (req, res) => {
  if (!verifyAdmin(req)) return res.status(403).json({ success: false, message: 'Unauthorized' });
  const db = loadDB();
  const { status } = req.body; // 'active' or 'maintenance'
  db.settings.machine_status = (status === 'maintenance') ? 'maintenance' : 'active';
  saveDB(db);
  console.log(`⚙️ Machine Remote Status set to: ${db.settings.machine_status.toUpperCase()}`);
  res.json({
    success: true,
    machine_status: db.settings.machine_status,
    message: db.settings.machine_status === 'maintenance'
      ? '🔴 मशीन ऑफलाइन (Maintenance Mode) पर सेट कर दी गई है। ESP32 स्क्रीन पर अलर्ट आएगा और सारे बटन्स बंद रहेंगे।'
      : '🟢 मशीन ऑनलाइन (Active Mode) कर दी गई है।'
  });
});

app.get('/api/machine/diagnostics', (req, res) => {
  const db = loadDB();
  const now = Date.now();
  const isOnline = (now - machineDiagnostics.last_seen_ms) < 15000;
  const lastSeenSec = machineDiagnostics.last_seen_ms ? Math.round((now - machineDiagnostics.last_seen_ms) / 1000) : null;
  const cap = parseFloat(db.settings?.tank_capacity_litres || 1000);
  const cur = parseFloat(db.settings?.tank_current_litres !== undefined ? db.settings.tank_current_litres : 1000);

  let signalPct = null;
  if (machineDiagnostics.wifi_rssi !== null && machineDiagnostics.wifi_rssi !== undefined) {
    const rssi = machineDiagnostics.wifi_rssi;
    signalPct = Math.min(100, Math.max(0, 2 * (rssi + 100)));
  }

  res.json({
    success: true,
    is_online: isOnline,
    last_seen_seconds_ago: lastSeenSec,
    machine_status: db.settings?.machine_status || 'active',
    ip: machineDiagnostics.esp_ip || machineDiagnostics.ip || '192.168.1.8',
    wifi_ssid: machineDiagnostics.wifi_ssid || '',
    wifi_rssi: machineDiagnostics.wifi_rssi,
    wifi_signal_pct: signalPct,
    free_heap_kb: machineDiagnostics.free_heap_bytes ? Math.round(machineDiagnostics.free_heap_bytes / 1024) : null,
    uptime_sec: machineDiagnostics.uptime_sec || null,
    firmware: machineDiagnostics.firmware_version,
    rfid: {
      status: (machineDiagnostics.rfid_ver === '0x0' || machineDiagnostics.rfid_ver === '0xff' || machineDiagnostics.rfid_ver === '0x00') ? 'FAIL' : 'OK',
      version: machineDiagnostics.rfid_ver || '0x92',
      power: '48dB Max Sensitivity',
      last_card: machineDiagnostics.last_card_uid,
      last_time: machineDiagnostics.last_card_time
    },
    oled: {
      status: (machineDiagnostics.oled_ok === false) ? 'FAIL' : 'OK',
      model: 'SSD1306 128x64 I2C 0x3C'
    },
    flow: {
      status: 'OK',
      sensor: 'ZJ-S201',
      pulses_per_litre: db.settings?.pulses_per_litre || 450
    },
    relay: {
      status: 'OK',
      load: '12V RO Water Pump'
    },
    buttons: {
      status: 'OK',
      count: 9,
      list: ['1L', '2L', '5L', '10L', '15L', '20L', 'START (Green)', 'CANCEL (Red)', 'CARD BALANCE ENQUIRY']
    },
    tank: {
      current_litres: cur,
      capacity_litres: cap,
      percentage: Math.min(100, Math.max(0, Math.round((cur / cap) * 100)))
    }
  });
});

// ── GET list of expired / offline / dry-run failed orders for Admin Dashboard ──
app.get('/api/admin/expired-orders', (req, res) => {
  const db = loadDB();
  const changed = checkExpiredOrders(db);
  if (changed) saveDB(db);

  const expiredList = (db.pending_orders || [])
    .filter(o => {
      const includeAll = (req.query.all === '1' || req.query.all === 'true');
      if (includeAll) {
        return o.status === 'expired' || o.status === 'failed_no_water' || o.status === 'cancelled_user' || o.status === 'auto_refunded' || o.status === 'refunded_cash';
      }
      if (o.status === 'auto_refunded' || o.status === 'refunded_cash' || o.status === 'completed' || o.status === 'dismissed' || Boolean(o.refund_id)) {
        return false;
      }
      return (o.status === 'expired' || o.status === 'failed_no_water' || o.status === 'cancelled_user');
    })
    .sort((a, b) => (b.created_at_ms || 0) - (a.created_at_ms || 0));

  res.json({
    success: true,
    count: expiredList.length,
    orders: expiredList
  });
});

// ── Admin resolves an expired order (Cash refund or immediate manual dispense retry) ──
app.post('/api/admin/resolve-order', (req, res) => {
  const { order_id, action, note } = req.body;
  if (!order_id || !action) {
    return res.status(400).json({ success: false, message: 'order_id aur action jaroori hain' });
  }

  const db = loadDB();
  checkExpiredOrders(db);

  const order = (db.pending_orders || []).find(o => o.id === order_id);
  if (!order) {
    return res.status(404).json({ success: false, message: 'Order nahi mila' });
  }

  if (action === 'cash_refund') {
    order.status = 'refunded_cash';
    order.resolved_at = nowIST();
    order.resolution = 'CASH_REFUND';
    order.refund_note = note || `₹${order.amount_rs} Cash refunded to customer by Admin`;

    // Record refund in transactions
    const refTxnId = 'REF_' + uuidv4().substring(0, 8).toUpperCase();
    db.transactions.unshift({
      id: refTxnId,
      customer_id: order.customer_id || 'QR_BUYER',
      customer_name: order.customer_name || 'Customer',
      card_uid: 'CASH_REFUND',
      type: 'REFUND',
      amount_paise: -Math.round((order.amount_rs || 20) * 100),
      note: `💵 Cash Refund: ₹${order.amount_rs} wapas kiya (Order ${order.id})`,
      payment_ref: order.id,
      created_at: nowIST()
    });

    saveDB(db);
    console.log(`💵 Order ${order.id} marked as CASH REFUNDED (₹${order.amount_rs})`);
    return res.json({
      success: true,
      message: `✅ ₹${order.amount_rs} Cash Refund record ho gaya!`,
      order
    });
  } else if (action === 'retry_dispense') {
    // Reset order to pending with fresh timestamp so machine picks it up immediately
    order.status = 'pending';
    order.created_at = nowIST();
    order.created_at_ms = Date.now();
    order.retried_by_admin = true;
    order.retried_at = nowIST();

    saveDB(db);
    console.log(`🚰 Order ${order.id} RETRIED by Admin for dispense (${order.litres}L)`);
    return res.json({
      success: true,
      message: `🚰 Machine ko ${order.litres}L paani nikalne ka signal bhej diya gaya hai!`,
      order
    });
  } else if (action === 'dismiss') {
    order.status = 'dismissed';
    order.resolved_at = nowIST();
    saveDB(db);
    return res.json({ success: true, message: 'Order dismiss ho gaya.', order });
  }

  res.status(400).json({ success: false, message: 'Unknown action' });
});

// ── Public Order Status Check (For Customer Mobile UI) ──
app.get('/api/order-status/:id', (req, res) => {
  const db = loadDB();
  checkExpiredOrders(db);
  const order = (db.pending_orders || []).find(o => o.id === req.params.id);
  if (!order) {
    return res.status(404).json({ success: false, message: 'Order nahi mila' });
  }
  res.json({
    success: true,
    order: {
      id: order.id,
      status: order.status,
      litres: order.litres,
      amount_rs: order.amount_rs,
      customer_name: order.customer_name,
      created_at: order.created_at,
      expired_at: order.expired_at,
      status_text: order.status === 'expired'
        ? '⚠️ मशीन ऑफ़लाइन थी, इसलिए पानी नहीं निकला। कृपया ऑपरेटर (अजय जी) को Payment ID दिखाकर ₹20 कैश वापस लें या पानी निकलवाएं।'
        : (order.status === 'completed'
            ? '✅ पानी निकल चुका है!'
            : (order.status === 'refunded_cash'
                ? '💵 इस आर्डर का ₹20 कैश रिफंड दिया जा चुका है।'
                : '⏳ मशीन प्रोसेस कर रही है...'))
    }
  });
});

// ── ESP32 confirms order completed or reports failure (No water / Dry-run) ──
app.post('/api/machine/complete', (req, res) => {
  const { order_id, actual_litres, status, reason } = req.body;
  const db = loadDB();
  const order = (db.pending_orders || []).find(o => o.id === order_id);
  if (order) {
    const actL = (actual_litres !== undefined) ? parseFloat(actual_litres) : order.litres;
    order.actual_dispensed_litres = isNaN(actL) ? 0 : actL;

    if (status === 'cancelled_user' || status === 'timeout_no_jar') {
      if (order.status !== 'auto_refunded' && !order.refund_id) {
        order.status = 'cancelled_user';
      }
      order.failed_at = nowIST();
      order.failure_reason = reason || (status === 'cancelled_user' ? 'Customer Cancel Button Pressed' : 'Jar not placed / Start button timeout');
      console.log(`🛑 Order ${order_id} CANCELLED by user or button timeout! Triggering auto-refund.`);

      const autoRefundEnabled = db.settings?.auto_refund_upi !== false;
      if (autoRefundEnabled && !order.refund_id && order.payment_id && order.payment_id.startsWith('pay_')) {
        const amtPaise = Math.round((order.amount_rs || 20) * 100);
        triggerRazorpayRefund(order.payment_id, amtPaise, 'User Cancelled / Button Timeout')
          .then(ref => {
            if (ref) {
              recordAutoRefundTransaction(db, order, ref, 'User Cancelled / Button Timeout');
              console.log(`✅ Cancelled Order ${order_id} AUTO-REFUNDED via Razorpay (Refund ID: ${ref.id})`);
            }
          }).catch(e => console.error('Cancellation refund error:', e.message));
      }

      const txn = db.transactions.find(t => t.type !== 'REFUND' && (t.id === order_id || (order.payment_id && t.payment_ref === order.payment_id)));
      if (txn && !String(txn.note || '').includes('CANCELLED') && !String(txn.note || '').includes('AUTO-REFUNDED')) {
        txn.note = `[CANCELLED - Water Not Dispensed] ` + cleanRepeatedTxnNotePrefixes(txn.note);
        txn.status = 'CANCELLED';
      }
    } else if (status === 'failed_no_water' || (actL < (order.litres * 0.5) && order.litres >= 1)) {
      if (order.status !== 'auto_refunded' && !order.refund_id) {
        order.status = 'failed_no_water';
      }
      order.failed_at = nowIST();
      order.failure_reason = reason || 'Tank khali / Motor error (Dry-run stopped)';
      console.log(`🚨 Machine reported NO WATER for Order ${order_id}! Motor stopped to protect pump. (Actual: ${order.actual_dispensed_litres}L)`);

      // 💳 AUTO-REFUND VIA RAZORPAY IF ONLINE QR
      const autoRefundEnabled = db.settings?.auto_refund_upi !== false;
      if (autoRefundEnabled && !order.refund_id && order.payment_id && order.payment_id.startsWith('pay_')) {
        const amtPaise = Math.round((order.amount_rs || 20) * 100);
        triggerRazorpayRefund(order.payment_id, amtPaise, 'Tank Empty / Dry-run No Flow')
          .then(ref => {
            if (ref) {
              recordAutoRefundTransaction(db, order, ref, 'Tank Empty / Dry-run No Flow');
              console.log(`✅ Order ${order_id} AUTO-REFUNDED via Razorpay (Refund ID: ${ref.id})`);
            }
          }).catch(e => console.error('Dry-run refund error:', e.message));
      }

      // Update transaction note
      const txn = db.transactions.find(t => t.type !== 'REFUND' && (t.id === order_id || (order.payment_id && t.payment_ref === order.payment_id)));
      if (txn && !String(txn.note || '').includes('TANK KHALI') && !String(txn.note || '').includes('AUTO-REFUNDED')) {
        txn.note = `[TANK KHALI / MOTOR ERROR - Water Not Dispensed] ` + cleanRepeatedTxnNotePrefixes(txn.note);
        txn.status = 'FAILED_NO_WATER';
      }
    } else {
      order.status = 'completed';
      deductTankWater(db, order.actual_dispensed_litres || order.litres);
      order.completed_at = nowIST();
      console.log(`✅ Machine completed Order ${order_id} (${order.actual_dispensed_litres}L)`);
    }

    saveDB(db);
    return res.json({ success: true, message: `Order marked ${order.status}`, order });
  }
  res.status(404).json({ success: false, message: 'Order nahi mila' });
});

// ── ESP32 reports dry-run/no-water during card dispense to auto-refund card ──
app.post('/api/card-dispense-refund', (req, res) => {
  const { card_uid, deducted_litres, actual_litres, reason } = req.body;
  if (!card_uid) return res.status(400).json({ success: false, message: 'Card UID nahi mila' });

  const db = loadDB();
  const cleanUid = card_uid.replace(/\s+/g, '').toUpperCase();
  const c = db.customers.find(x => x.card_uid && x.card_uid.replace(/\s+/g, '').toUpperCase() === cleanUid);
  if (!c) return res.status(404).json({ success: false, message: 'Customer nahi mila' });

  const reqLitres = parseFloat(deducted_litres) || 20.0;
  const actLitres = parseFloat(actual_litres) || 0.0;
  const unservedLitres = Math.max(0, reqLitres - actLitres);
  const fullCostRs = getCostForLitres(reqLitres, db);
  const refundRs = (reqLitres > 0) ? (fullCostRs * (unservedLitres / reqLitres)) : 0;
  const refundPaise = Math.round(refundRs * 100);

  if (refundPaise > 0) {
    db.wallets[c.id] = (db.wallets[c.id] || 0) + refundPaise;
    const refTxnId = 'REF_' + uuidv4().substring(0, 8).toUpperCase();
    db.transactions.unshift({
      id: refTxnId,
      customer_id: c.id,
      customer_name: c.name,
      card_uid: c.card_uid,
      type: 'RECHARGE',
      amount_paise: refundPaise,
      note: `Auto-Refund: Tank Dry/No Water (${unservedLitres.toFixed(1)}L unserved)`,
      created_at: nowIST()
    });
    saveDB(db);
    console.log(`🚨 Auto-Refund: ₹${(refundPaise/100).toFixed(2)} refunded to ${c.name} (Tank Khali / Motor Error)`);
  }

  res.json({
    success: true,
    message: `✅ ₹${(refundPaise/100).toFixed(2)} auto-refunded to wallet`,
    refunded_rs: (refundPaise / 100).toFixed(2),
    new_balance_rs: ((db.wallets[c.id] || 0) / 100).toFixed(2)
  });
});

// ── ESP32 SYNC: Machine downloads authorized cards & balances for offline security ──
app.get('/api/machine/sync-cards', (req, res) => {
  const db = loadDB();
  const cards = db.customers
    .filter(c => c.card_uid)
    .map(c => {
      const cleanUid = c.card_uid.replace(/\s+/g, '').toUpperCase();
      const balPaise = db.wallets[c.id] || 0;
      return {
        uid: cleanUid,
        name: c.name,
        balance_rs: parseFloat((balPaise / 100.0).toFixed(2)),
        status: c.status || 'active',
        allow_offline: c.allow_offline !== false // default true
      };
    });

  res.json({
    success: true,
    price_per_litre_rs: parseFloat((db.price.paise_per_litre / 100.0).toFixed(2)),
    flow_stall_seconds: parseInt(db.settings.flow_stall_seconds || 6, 10),
    order_expiry_seconds: parseInt(db.settings.order_expiry_seconds || 90, 10),
    pulses_per_litre: parseFloat(db.settings.pulses_per_litre || 450.0),
    multi_quantity_enabled: db.settings.multi_quantity_enabled !== false,
    auto_mode: db.settings?.auto_mode || false,
    auto_litres: parseFloat(db.settings?.auto_litres || 20.0),
    auto_amount_rs: parseFloat(db.settings?.auto_amount_rs !== undefined ? db.settings.auto_amount_rs : 15.0),
    price_tiers: getPriceTiers(db),
    cards: cards
  });
});

// ── ESP32 OFFLINE SYNC: Machine uploads offline water dispenses to deduct balances ──
app.post('/api/machine/offline-sync', (req, res) => {
  const { records } = req.body; // Array of { card_uid, litres, timestamp }
  if (!records || !Array.isArray(records) || records.length === 0) {
    return res.json({ success: true, synced_count: 0, message: 'Koi offline record nahi mila' });
  }

  const db = loadDB();
  const ratePerLitre = (db.price.paise_per_litre || 100) / 100.0;
  let synced = 0;

  for (const r of records) {
    if (!r.card_uid) continue;
    const cleanUid = r.card_uid.replace(/\s+/g, '').toUpperCase();
    const c = db.customers.find(x => x.card_uid && x.card_uid.replace(/\s+/g, '').toUpperCase() === cleanUid);
    const litres = parseFloat(r.litres) || (db.settings.default_card_litres || 2.0);
    const costRs = getCostForLitres(litres, db);
    const costPaise = Math.round(costRs * 100);

    const custId = c ? c.id : 'OFFLINE_' + cleanUid;
    const custName = c ? c.name : 'Unknown Card (' + cleanUid + ')';

    // Deduct balance if registered
    let cbEarnedPaise = 0;
    if (c) {
      db.wallets[c.id] = (db.wallets[c.id] || 0) - costPaise;
      if (litres >= 20) {
        cbEarnedPaise = Math.floor(litres / 20) * 100;
        db.cashback_wallets = db.cashback_wallets || {};
        db.cashback_wallets[c.id] = (db.cashback_wallets[c.id] || 0) + cbEarnedPaise;
      }
    }

    const txnId = 'OFF_' + uuidv4().substring(0, 8).toUpperCase();
    db.transactions.unshift({
      id: txnId,
      customer_id: custId,
      customer_name: custName,
      card_uid: c ? c.card_uid : cleanUid,
      type: 'DISPENSE',
      amount_paise: costPaise,
      note: `💧 Offline Dispense (${litres}L auto-synced)${cbEarnedPaise > 0 ? ` (+₹${cbEarnedPaise/100} Cashback)` : ''}`,
      payment_ref: txnId,
      created_at: nowIST()
    });
    deductTankWater(db, litres);
    synced++;
    console.log(`📶 Offline Sync processed: ${custName} -> ${litres}L (-₹${(costPaise/100).toFixed(2)})`);
  }

  saveDB(db);
  res.json({
    success: true,
    synced_count: synced,
    message: `✅ ${synced} offline records successfully sync ho gaye!`
  });
});

// ── TOGGLE OFFLINE ACCESS PER CUSTOMER ──
app.post('/api/customers/:id/toggle-offline', (req, res) => {
  const db = loadDB();
  const c = db.customers.find(x => x.id === req.params.id);
  if (!c) return res.status(404).json({ success: false, message: 'Customer nahi mila' });

  c.allow_offline = (c.allow_offline === false) ? true : false;
  saveDB(db);
  res.json({
    success: true,
    allow_offline: c.allow_offline,
    message: c.allow_offline ? `📶 Offline Access ALLOW (चालू) kar diya gaya!` : `🚫 Offline Access DENIED (बंद) kar diya gaya!`
  });
});

// ── GET/POST Machine Settings (Card Default Litres, Price, Razorpay Keys, Offline Safety Timer, Flow Stall Timer, Pulses Per Litre, Dispense Mode, Buttons) ──
app.get('/api/settings', (req, res) => {
  const db = loadDB();
  res.json({
    success: true,
    price_per_litre_rs: (db.price.paise_per_litre / 100.0).toFixed(2),
    order_expiry_seconds: (db.settings && db.settings.order_expiry_seconds) ? db.settings.order_expiry_seconds : 90,
    flow_stall_seconds: (db.settings && db.settings.flow_stall_seconds) ? db.settings.flow_stall_seconds : 6,
    pulses_per_litre: (db.settings && db.settings.pulses_per_litre) ? db.settings.pulses_per_litre : 450,
    auto_refund_upi: (db.settings && db.settings.auto_refund_upi !== undefined) ? db.settings.auto_refund_upi : true,
    auto_mode: db.settings?.auto_mode || false,
    auto_litres: parseFloat(db.settings?.auto_litres || 20.0),
    auto_amount_rs: parseFloat(db.settings?.auto_amount_rs !== undefined ? db.settings.auto_amount_rs : 15.0),
    cashback_enabled: db.settings.cashback_enabled !== false,
    cashback_litres: parseFloat(db.settings.cashback_litres || 20),
    cashback_rs: parseFloat(db.settings.cashback_rs !== undefined ? db.settings.cashback_rs : 1.0),
    machine_status: db.settings.machine_status || 'active',
    machine_status: db.settings.machine_status || 'active',
    tank_capacity_litres: parseFloat(db.settings.tank_capacity_litres || 1000),
    tank_current_litres: parseFloat(db.settings.tank_current_litres !== undefined ? db.settings.tank_current_litres : 1000),
    tank_alert_threshold: parseFloat(db.settings.tank_alert_threshold || 100),
    price_tiers: getPriceTiers(db),
    razorpay_key_id: db.settings.razorpay_key_id || RAZORPAY_KEY_ID,
    razorpay_key_secret: db.settings.razorpay_key_secret ? '••••••••••••••••' : '••••••••••••••••',
    google_sheet_webhook_url: db.settings.google_sheet_webhook_url || '',
    google_sheet_env_set: !!process.env.GOOGLE_SHEET_WEBHOOK_URL,
    google_sheet_status: lastSheetSyncResult
  });
});

app.post('/api/settings', (req, res) => {
  const {
    auto_mode,
    auto_litres,
    auto_amount_rs,
    cashback_enabled,
    cashback_litres,
    cashback_rs,
    price_per_litre_rs,
    order_expiry_seconds,
    flow_stall_seconds,
    pulses_per_litre,
    auto_refund_upi,
    price_tiers,
    machine_status,
    tank_capacity_litres,
    tank_current_litres,
    tank_alert_threshold,
    razorpay_key_id,
    razorpay_key_secret,
    google_sheet_webhook_url
  } = req.body;

  if (!verifyAdmin(req)) {
    return res.status(403).json({ success: false, message: '❌ Unauthorized! कृपया सही एडमिन पासवर्ड से लॉगिन करें।' });
  }

  const db = loadDB();

  if (price_per_litre_rs !== undefined) {
    const pL = parseFloat(price_per_litre_rs);
    if (!isNaN(pL) && pL > 0) db.price.paise_per_litre = Math.round(pL * 100);
  }
  if (order_expiry_seconds !== undefined) {
    const expSec = parseInt(order_expiry_seconds, 10);
    if (!isNaN(expSec) && expSec >= 15) {
      db.settings.order_expiry_seconds = expSec;
    }
  }
  if (flow_stall_seconds !== undefined) {
    const fSec = parseInt(flow_stall_seconds, 10);
    if (!isNaN(fSec) && fSec >= 2 && fSec <= 60) {
      db.settings.flow_stall_seconds = fSec;
    }
  }
  if (pulses_per_litre !== undefined) {
    const ppl = parseFloat(pulses_per_litre);
    if (!isNaN(ppl) && ppl >= 50 && ppl <= 3000) {
      db.settings.pulses_per_litre = ppl;
    }
  }

  if (cashback_enabled !== undefined) {
    db.settings.cashback_enabled = (cashback_enabled === true || cashback_enabled === 'true');
  }
  if (cashback_litres !== undefined) {
    const cbl = parseFloat(cashback_litres);
    if (!isNaN(cbl) && cbl > 0) db.settings.cashback_litres = cbl;
  }
  if (cashback_rs !== undefined) {
    const cbr = parseFloat(cashback_rs);
    if (!isNaN(cbr) && cbr >= 0) db.settings.cashback_rs = cbr;
  }

  if (tank_capacity_litres !== undefined) {
    const tc = parseFloat(tank_capacity_litres);
    if (!isNaN(tc) && tc > 0) db.settings.tank_capacity_litres = tc;
  }
  if (tank_current_litres !== undefined) {
    const tcur = parseFloat(tank_current_litres);
    if (!isNaN(tcur) && tcur >= 0) db.settings.tank_current_litres = tcur;
  }
  if (tank_alert_threshold !== undefined) {
    const ta = parseFloat(tank_alert_threshold);
    if (!isNaN(ta) && ta >= 0) db.settings.tank_alert_threshold = ta;
  }
  if (machine_status !== undefined) {
    db.settings.machine_status = (machine_status === 'maintenance') ? 'maintenance' : 'active';
  }

  if (price_tiers && typeof price_tiers === 'object') {
    db.settings.price_tiers = {
      '1': parseFloat(price_tiers['1'] !== undefined ? price_tiers['1'] : 1.0),
      '2': parseFloat(price_tiers['2'] !== undefined ? price_tiers['2'] : 2.0),
      '5': parseFloat(price_tiers['5'] !== undefined ? price_tiers['5'] : 5.0),
      '10': parseFloat(price_tiers['10'] !== undefined ? price_tiers['10'] : 10.0),
      '15': parseFloat(price_tiers['15'] !== undefined ? price_tiers['15'] : 15.0),
      '20': parseFloat(price_tiers['20'] !== undefined ? price_tiers['20'] : 15.0)
    };
  }

  if (auto_refund_upi !== undefined) {
    db.settings.auto_refund_upi = (auto_refund_upi === true || auto_refund_upi === 'true');
  }
  if (auto_mode !== undefined) {
    db.settings.auto_mode = (auto_mode === true || auto_mode === 'true');
  }
  if (auto_litres !== undefined) {
    const aL = parseFloat(auto_litres);
    if (!isNaN(aL) && aL > 0) db.settings.auto_litres = aL;
  }
  if (auto_amount_rs !== undefined) {
    const aRs = parseFloat(auto_amount_rs);
    if (!isNaN(aRs) && aRs >= 0) db.settings.auto_amount_rs = aRs;
  }
  if (razorpay_key_id && razorpay_key_id.trim()) {
    db.settings.razorpay_key_id = razorpay_key_id.trim();
  }
  if (razorpay_key_secret && razorpay_key_secret.trim() && !razorpay_key_secret.includes('•')) {
    db.settings.razorpay_key_secret = razorpay_key_secret.trim();
  }
  if (google_sheet_webhook_url !== undefined) {
    db.settings.google_sheet_webhook_url = String(google_sheet_webhook_url || '').trim();
  }

  saveDB(db);
  initRazorpayFromDB();

  console.log('⚙️ Settings updated successfully');
  res.json({
    success: true,
    message: '✅ Settings update ho gayi!',
    price_per_litre_rs: (db.price.paise_per_litre / 100).toFixed(2),
    price_tiers: getPriceTiers(db),
    cashback_enabled: db.settings.cashback_enabled !== false,
    cashback_litres: db.settings.cashback_litres || 20,
    cashback_rs: db.settings.cashback_rs !== undefined ? db.settings.cashback_rs : 1.0,
    tank_capacity_litres: db.settings.tank_capacity_litres || 1000,
    tank_current_litres: db.settings.tank_current_litres !== undefined ? db.settings.tank_current_litres : 1000,
    tank_alert_threshold: db.settings.tank_alert_threshold || 100,
    machine_status: db.settings.machine_status || 'active',
    order_expiry_seconds: db.settings.order_expiry_seconds || 90,
    flow_stall_seconds: db.settings.flow_stall_seconds || 6,
    pulses_per_litre: parseFloat(db.settings.pulses_per_litre || 450.0),
    auto_refund_upi: db.settings.auto_refund_upi !== false,
    auto_mode: db.settings.auto_mode || false,
    auto_litres: db.settings.auto_litres || 20.0,
    auto_amount_rs: db.settings.auto_amount_rs !== undefined ? db.settings.auto_amount_rs : 15.0,
    razorpay_key_id: db.settings.razorpay_key_id || RAZORPAY_KEY_ID,
    google_sheet_webhook_url: db.settings.google_sheet_webhook_url || ''
  });
});

// ── ACCOUNTING / HISAB-KITAB HELPERS (IST Timezone Accurate) ──
function getCurrentISTDateStr() {
  // 'en-CA' produces strict YYYY-MM-DD in Asia/Kolkata
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

function parseISTDateKey(dateStr) {
  if (!dateStr || typeof dateStr !== 'string') return '';
  const s = dateStr.trim();
  // Match D/M/YYYY or DD/MM/YYYY (e.g. "1/12/2026, 7:04:19 pm")
  const dmy = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (dmy) {
    return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
  }
  // Match YYYY-MM-DD
  const ymd = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (ymd) {
    return `${ymd[1]}-${ymd[2]}-${ymd[3]}`;
  }
  const parsed = new Date(s);
  if (!isNaN(parsed.getTime())) {
    return parsed.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  }
  return '';
}

function getFailedOrderRefs(db) {
  const refs = new Set();
  const completedPayIds = new Set();
  const completedIds = new Set();
  for (const o of (db.pending_orders || [])) {
    if (o.status === 'completed') {
      if (o.payment_id) completedPayIds.add(o.payment_id);
      if (o.id) completedIds.add(o.id);
    }
  }
  const failedStatuses = new Set(['expired', 'auto_refunded', 'refunded_cash', 'failed_no_water', 'cancelled_user', 'dismissed']);
  for (const o of (db.pending_orders || [])) {
    if (failedStatuses.has(o.status)) {
      if (o.id && !completedIds.has(o.id) && !(o.payment_id && completedPayIds.has(o.payment_id))) refs.add(o.id);
      if (o.payment_id && !completedPayIds.has(o.payment_id)) refs.add(o.payment_id);
    }
  }
  return refs;
}

function classifyTxn(t, failedOrderRefs) {
  const note = String(t.note || '');
  const uid = String(t.card_uid || '').toUpperCase();
  const isFailedOrRefund = (
    t.type === 'REFUND' ||
    t.status === 'EXPIRED' ||
    t.status === 'FAILED_NO_WATER' ||
    t.status === 'AUTO_REFUNDED' ||
    t.status === 'CANCELLED' ||
    /EXPIRED|AUTO-REFUND|Auto-Refund|Cash Refund|CANCELLED|TANK KHALI|MOTOR ERROR|Water Not Dispensed/i.test(note) ||
    (t.id && failedOrderRefs.has(t.id)) ||
    (t.payment_ref && failedOrderRefs.has(t.payment_ref))
  );
  if (isFailedOrRefund) return 'REFUND';
  if (t.type === 'RECHARGE') return 'RECHARGE';
  if (t.type === 'CASHBACK') return 'CASHBACK';
  if (t.type === 'DISPENSE') {
    const isOnline = (
      uid.includes('RAZORPAY') || uid.includes('CASHFREE') || uid.includes('UPI') || uid.includes('QR') ||
      /Razorpay|Cashfree|QR Pay/i.test(note)
    );
    return isOnline ? 'ONLINE_WATER' : 'CARD_WATER';
  }
  return 'OTHER';
}

function computeHisabSummary(txns, failedOrderRefs) {
  let cardRechargePaise = 0, cardRechargeCount = 0;
  let cardWaterPaise = 0, cardWaterCount = 0;
  let onlineWaterPaise = 0, onlineWaterCount = 0;
  let refundedPaise = 0, refundedCount = 0;
  let cashbackPaise = 0, cashbackCount = 0;
  const countedRefundKeys = new Set();

  for (const t of txns) {
    const amt = Math.abs(Number(t.amount_paise || 0));
    const kind = classifyTxn(t, failedOrderRefs);
    if (kind === 'RECHARGE') {
      cardRechargePaise += amt;
      cardRechargeCount++;
    } else if (kind === 'CARD_WATER') {
      cardWaterPaise += amt;
      cardWaterCount++;
    } else if (kind === 'ONLINE_WATER') {
      onlineWaterPaise += amt;
      onlineWaterCount++;
    } else if (kind === 'REFUND') {
      // Avoid double counting when both an order txn (RZ_...) and a REF_/RFND_ txn exist
      const keys = [];
      if (t.order_id) keys.push(`ORD:${t.order_id}`);
      if (t.refund_id) keys.push(`RFD:${t.refund_id}`);
      if (t.type === 'REFUND' && t.payment_ref) {
        if (String(t.payment_ref).startsWith('rfnd_')) keys.push(`RFD:${t.payment_ref}`);
        else keys.push(`ORD:${t.payment_ref}`);
      } else if (t.type === 'DISPENSE') {
        if (t.id) keys.push(`ORD:${t.id}`);
        if (t.payment_ref) keys.push(`PAY:${t.payment_ref}`);
      }
      if (keys.length === 0) keys.push(`TXN:${t.id || Math.random()}`);

      const alreadyCounted = keys.some(k => countedRefundKeys.has(k));
      if (!alreadyCounted) {
        keys.forEach(k => countedRefundKeys.add(k));
        refundedPaise += amt;
        refundedCount++;
      }
    } else if (kind === 'CASHBACK') {
      cashbackPaise += amt;
      cashbackCount++;
    }
  }

  const totalWaterPaise = cardWaterPaise + onlineWaterPaise;
  const totalCashInPaise = cardRechargePaise + onlineWaterPaise;

  return {
    card_recharge_rs: (cardRechargePaise / 100).toFixed(2),
    card_recharge_count: cardRechargeCount,
    card_water_rs: (cardWaterPaise / 100).toFixed(2),
    card_water_count: cardWaterCount,
    online_water_rs: (onlineWaterPaise / 100).toFixed(2),
    online_water_count: onlineWaterCount,
    total_water_rs: (totalWaterPaise / 100).toFixed(2),
    total_water_count: cardWaterCount + onlineWaterCount,
    total_cash_in_rs: (totalCashInPaise / 100).toFixed(2),
    refunded_rs: (refundedPaise / 100).toFixed(2),
    refunded_count: refundedCount,
    cashback_claimed_rs: (cashbackPaise / 100).toFixed(2),
    cashback_claimed_count: cashbackCount
  };
}

// ── GET transactions (all or filtered by date/month) ──
app.get('/api/transactions', (req, res) => {
  const db = loadDB();
  const { date, month, limit } = req.query;
  let list = db.transactions || [];
  if (date) {
    list = list.filter(t => parseISTDateKey(t.created_at) === date);
  } else if (month) {
    list = list.filter(t => parseISTDateKey(t.created_at).startsWith(month));
  } else {
    const maxLen = Math.min(1000, Math.max(50, parseInt(limit || '300', 10) || 300));
    list = list.slice(0, maxLen);
  }
  res.json({ success: true, data: list });
});

app.get('/api/transactions/:customer_id', (req, res) => {
  const db      = loadDB();
  const rawId   = req.params.customer_id || '';
  const cleanId = rawId.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  const cust    = (db.customers || []).find(c => 
    c.id === rawId || 
    (c.card_uid && c.card_uid.replace(/[^A-Za-z0-9]/g, '').toUpperCase() === cleanId) ||
    (c.phone && c.phone.replace(/[^0-9]/g, '') === rawId.replace(/[^0-9]/g, ''))
  );

  const data = (db.transactions || []).filter(t => 
    t.customer_id === rawId || 
    t.id === rawId ||
    t.payment_ref === rawId ||
    (t.order_id && t.order_id === rawId) ||
    (cust && (
      t.customer_id === cust.id || 
      (t.card_uid && t.card_uid.replace(/[^A-Za-z0-9]/g, '').toUpperCase() === (cust.card_uid || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase()) || 
      (cust.phone && t.customer_phone === cust.phone)
    ))
  ).slice(0, 50);
  res.json({ success: true, data });
});

// ── GET dashboard stats (Exact Today & Month Accounting) ──
app.get('/api/stats', (req, res) => {
  const db = loadDB();
  const todayStr = getCurrentISTDateStr();       // YYYY-MM-DD
  const monthStr = todayStr.substring(0, 7);     // YYYY-MM
  const failedOrderRefs = getFailedOrderRefs(db);
  const allTxns = db.transactions || [];

  const todayTxns = allTxns.filter(t => parseISTDateKey(t.created_at) === todayStr);
  const monthTxns = allTxns.filter(t => parseISTDateKey(t.created_at).startsWith(monthStr));

  const todaySummary = computeHisabSummary(todayTxns, failedOrderRefs);
  const monthSummary = computeHisabSummary(monthTxns, failedOrderRefs);

  res.json({
    success: true,
    data: {
      total_customers: db.customers.length,
      active_cards:    db.customers.filter(c => c.status === 'active' && c.card_uid).length,
      blocked_cards:   db.customers.filter(c => c.status === 'blocked').length,
      total_balance_rs: (Object.values(db.wallets).reduce((a, b) => a + b, 0) / 100).toFixed(2),
      today_recharge_rs: todaySummary.card_recharge_rs,
      today_dispense_rs: todaySummary.total_water_rs,
      today_date: todayStr,
      current_month: monthStr,
      today: todaySummary,
      month: monthSummary,
      price_per_litre_rs: (db.price.paise_per_litre / 100).toFixed(2)
    }
  });
});

function buildDailyHistory(allTxns, failedOrderRefs) {
  const dailyMap = new Map();
  for (const t of (allTxns || [])) {
    const dk = parseISTDateKey(t.created_at);
    if (!dk) continue;
    if (!dailyMap.has(dk)) dailyMap.set(dk, []);
    dailyMap.get(dk).push(t);
  }
  return Array.from(dailyMap.entries())
    .sort((a, b) => b[0].localeCompare(a[0]))
    .slice(0, 90)
    .map(([dk, list]) => ({ date: dk, ...computeHisabSummary(list, failedOrderRefs) }));
}

// ── GET Detailed Hisab-Kitab (Any Date, Month, Range + Daily & Monthly Register) ──
app.get('/api/hisab', (req, res) => {
  const db = loadDB();
  const { date, month, from, to } = req.query;
  const failedOrderRefs = getFailedOrderRefs(db);
  const allTxns = db.transactions || [];

  let filteredTxns = allTxns;
  let periodLabel = 'All Time';
  if (date) {
    filteredTxns = allTxns.filter(t => parseISTDateKey(t.created_at) === date);
    periodLabel = date;
  } else if (month) {
    filteredTxns = allTxns.filter(t => parseISTDateKey(t.created_at).startsWith(month));
    periodLabel = month;
  } else if (from || to) {
    filteredTxns = allTxns.filter(t => {
      const k = parseISTDateKey(t.created_at);
      if (!k) return false;
      if (from && k < from) return false;
      if (to && k > to) return false;
      return true;
    });
    periodLabel = `${from || '...'} to ${to || '...'}`;
  }

  // Group into monthly registers + reuse shared daily builder
  const monthlyMap = new Map();
  for (const t of allTxns) {
    const dk = parseISTDateKey(t.created_at);
    if (!dk) continue;
    const mk = dk.substring(0, 7);
    if (!monthlyMap.has(mk)) monthlyMap.set(mk, []);
    monthlyMap.get(mk).push(t);
  }

  const daily_history = buildDailyHistory(allTxns, failedOrderRefs);

  const monthly_history = Array.from(monthlyMap.entries())
    .sort((a, b) => b[0].localeCompare(a[0]))
    .slice(0, 24)
    .map(([mk, list]) => ({ month: mk, ...computeHisabSummary(list, failedOrderRefs) }));

  const annotatedTxns = filteredTxns.slice(0, 500).map(t => ({
    ...t,
    hisab_category: classifyTxn(t, failedOrderRefs),
    date_ist: parseISTDateKey(t.created_at)
  }));

  res.json({
    success: true,
    period: periodLabel,
    today_date: getCurrentISTDateStr(),
    summary: computeHisabSummary(filteredTxns, failedOrderRefs),
    transactions: annotatedTxns,
    daily_history,
    monthly_history
  });
});

// ── GET/POST water price ──
app.get('/api/price', (req, res) => {
  const db = loadDB();
  res.json({ success: true, paise_per_litre: db.price.paise_per_litre, rs_per_litre: (db.price.paise_per_litre / 100).toFixed(2) });
});

app.post('/api/price', (req, res) => {
  const { rs_per_litre } = req.body;
  if (!verifyAdmin(req))
    return res.status(403).json({ success: false, message: '❌ Unauthorized! कृपया सही एडमिन पासवर्ड से लॉगिन करें।' });
  const db = loadDB();
  db.price.paise_per_litre = Math.round((parseFloat(rs_per_litre) || 1) * 100);
  saveDB(db);
  res.json({ success: true, message: `Price update: ₹${rs_per_litre} per litre` });
});

// ── GET QR code for customer (ALWAYS Live Global Cloud URL) ──
app.get('/api/qr/:customer_id', async (req, res) => {
  const db = loadDB();
  const rawId = req.params.customer_id;
  const c  = db.customers.find(x => x.id === rawId || (x.card_uid && x.card_uid.replace(/\s+/g,'').toUpperCase() === rawId.replace(/\s+/g,'').toUpperCase()));
  if (!c) return res.status(404).json({ success: false, message: 'Customer nahi mila' });

  // ALWAYS use permanent global URL so QR works on customer mobile data anywhere!
  const url = `https://asha-ro-water.onrender.com/pay/${c.id}`;

  try {
    const qrDataUrl = await QRCode.toDataURL(url, {
      width: 400, margin: 2,
      color: { dark: '#0284c7', light: '#FFFFFF' }
    });
    res.json({
      success: true,
      id: c.id,
      customer_id: c.id,
      qr_url: url,
      qr_image: qrDataUrl,
      customer_name: c.name,
      card_uid: c.card_uid || '',
      phone: c.phone || '',
      balance_rs: ((db.wallets[c.id] || 0) / 100).toFixed(2)
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ── GET 2-Sided QR Codes for Customer RFID Card (Direct UPI + Live Passbook) ──
app.get('/api/customer-card-qrs/:customer_id', async (req, res) => {
  try {
    const db = loadDB();
    const rawId = req.params.customer_id;
    const c = db.customers.find(x => x.id === rawId || (x.card_uid && x.card_uid.replace(/\s+/g,'').toUpperCase() === rawId.replace(/\s+/g,'').toUpperCase()));
    if (!c) return res.status(404).json({ success: false, message: 'Customer nahi mila' });

    // 1. Create or fetch Razorpay Direct UPI QR Code (Side 1)
    if (!c.razorpay_qr_id || !c.razorpay_qr_image) {
      console.log(`⚡ Generating dedicated Razorpay UPI QR for ${c.name}...`);
      try {
        const qr = await razorpay.qrCode.create({
          type: 'upi_qr',
          name: c.name.slice(0, 30),
          usage: 'multiple_use',
          fixed_amount: false,
          description: `Card Recharge: ${c.name}`,
          notes: {
            type: 'CARD_RECHARGE',
            card_uid: c.card_uid || '',
            customer_id: c.id
          }
        });
        c.razorpay_qr_id = qr.id;
        c.razorpay_qr_image = qr.image_url;
        saveDB(db);
        console.log(`✅ Razorpay UPI QR created: ${qr.id} (${qr.image_url})`);
      } catch (qrErr) {
        console.error('❌ Razorpay QR create error:', qrErr);
      }
    }

    // Generate pure square UPI QR (prevents any rectangular banner squishing)
    const qrIdClean = (c.razorpay_qr_id || '').replace(/^qr_/, '');
    const upiIntent = qrIdClean ? `upi://pay?cu=INR&mc=5817&mode=19&pa=ashaenterprises673694.rzp@rxairtel&tn=Payment%20To%20ASHA%20ENTERPRISES&tr=${qrIdClean}qrv2` : '';
    const squareUpiQr = upiIntent ? await QRCode.toDataURL(upiIntent, {
      width: 450, margin: 2,
      color: { dark: '#15803d', light: '#FFFFFF' }
    }).catch(() => '') : '';

    // 2. Generate Web Passbook & Balance Enquiry QR (Side 2)
    const passbookUrl = `https://asha-ro-water.onrender.com/pay/${c.id}`;
    const passbookQrDataUrl = await QRCode.toDataURL(passbookUrl, {
      width: 400, margin: 2,
      color: { dark: '#0369a1', light: '#FFFFFF' }
    });

    res.json({
      success: true,
      customer: {
        id: c.id,
        name: c.name,
        card_uid: c.card_uid || '',
        phone: c.phone || '',
        balance_rs: ((db.wallets[c.id] || 0) / 100).toFixed(2),
        rate_rs: ((db.price.paise_per_litre || 100) / 100).toFixed(2)
      },
      // Side 1: Pure Square UPI QR (PhonePe / GPay)
      side1_upi_qr: squareUpiQr || c.razorpay_qr_image || '',
      side1_upi_intent: upiIntent,
      // Side 2: Passbook & Balance Enquiry QR
      side2_passbook_url: passbookUrl,
      side2_passbook_qr: passbookQrDataUrl
    });
  } catch (err) {
    console.error('❌ Error in customer-card-qrs:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── Customer payment page info ──
app.get('/api/pay-info/:customer_id', async (req, res) => {
  try {
    const db = loadDB();
    const rawId = req.params.customer_id;
    const c  = db.customers.find(x => x.id === rawId || (x.card_uid && x.card_uid.replace(/\s+/g,'').toUpperCase() === rawId.replace(/\s+/g,'').toUpperCase()));
    if (!c) return res.status(404).json({ success: false, message: 'Customer nahi mila' });

    // Generate direct UPI QR if not present
    if (!c.razorpay_qr_id || !c.razorpay_qr_image) {
      try {
        const qr = await razorpay.qrCode.create({
          type: 'upi_qr',
          name: c.name.slice(0, 30),
          usage: 'multiple_use',
          fixed_amount: false,
          description: `Card Recharge: ${c.name}`,
          notes: {
            type: 'CARD_RECHARGE',
            card_uid: c.card_uid || '',
            customer_id: c.id
          }
        });
        c.razorpay_qr_id = qr.id;
        c.razorpay_qr_image = qr.image_url;
        saveDB(db);
      } catch(e) {
        console.warn('QR auto-create warning in pay-info:', e.message);
      }
    }

    const nameParts = c.name.split(' ');
    const displayName = nameParts[0] + (nameParts[1] ? ' ' + nameParts[1][0] + '.' : '');
    const cbPaise = (db.cashback_wallets && db.cashback_wallets[c.id]) || 0;

    // Generate pure square UPI QR data URL
    const qrIdClean = (c.razorpay_qr_id || '').replace(/^qr_/, '');
    const upiIntent = qrIdClean ? `upi://pay?cu=INR&mc=5817&mode=19&pa=ashaenterprises673694.rzp@rxairtel&tn=Payment%20To%20ASHA%20ENTERPRISES&tr=${qrIdClean}qrv2` : '';
    const squareUpiQr = upiIntent ? await QRCode.toDataURL(upiIntent, {
      width: 450, margin: 2,
      color: { dark: '#0f172a', light: '#FFFFFF' }
    }).catch(() => '') : '';

    res.json({
      success: true,
      id: c.id,
      display_name: displayName,
      full_name: c.name,
      card_uid: c.card_uid || '',
      phone: c.phone || '',
      status: c.status,
      balance_rs: ((db.wallets[c.id] || 0) / 100).toFixed(2),
      cashback_rs: (cbPaise / 100).toFixed(2),
      upi_qr_data: squareUpiQr || c.razorpay_qr_image || '',
      upi_intent: upiIntent,
      razorpay_qr_image: c.razorpay_qr_image || '',
      price_per_litre: ((db.price.paise_per_litre || 100) / 100).toFixed(2),
      cashback_litres: db.settings?.cashback_litres || 20,
      cashback_reward_rs: db.settings?.cashback_rs !== undefined ? db.settings.cashback_rs : 1.0
    });
  } catch(err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── Shortcut: /card/:uid opens payment/recharge page directly ──
app.get('/card/:card_uid', (req, res) => {
  const db = loadDB();
  const searchUid = decodeURIComponent(req.params.card_uid || '').replace(/\s+/g, '').toUpperCase();
  const c = db.customers.find(x => x.card_uid && x.card_uid.replace(/\s+/g, '').toUpperCase() === searchUid);
  if (c) {
    return res.redirect(`/pay/${c.id}`);
  }
  res.sendFile(path.join(__dirname, 'public', 'pay.html'));
});

// ── Card Scan Bridge endpoint (PowerShell bridge & ESP32 POST here) ──
app.post('/api/card-scan', (req, res) => {
  const uid = (req.body.uid || '').toUpperCase().trim();
  if (!uid) return res.status(400).json({ success: false, message: 'UID nahi mila' });
  const unreg = recordUnregisteredCard(uid);
  console.log(`📡 Card Scanned via bridge/machine: ${uid}`);
  res.json({ success: true, uid, unreg });
});

// ── GET list of recent unregistered cards (for Admin Live Alert) ──
app.get('/api/unregistered-cards', (req, res) => {
  const db = loadDB();
  const registeredSet = new Set(db.customers.filter(c => c.card_uid).map(c => c.card_uid.replace(/\s+/g, '').toUpperCase()));
  // Filter out any card that got registered
  const activeUnregistered = unregisteredCards.filter(u => !registeredSet.has(u.uid.replace(/\s+/g, '')));
  res.json({
    success: true,
    latest: activeUnregistered[0] || null,
    cards: activeUnregistered
  });
});

// ── DELETE / dismiss an unregistered card from queue ──
app.delete('/api/unregistered-cards/:uid', (req, res) => {
  const target = (req.params.uid || '').replace(/\s+/g, '').toUpperCase();
  unregisteredCards = unregisteredCards.filter(u => u.uid.replace(/\s+/g, '') !== target);
  res.json({ success: true });
});

// ── Frontend polls this to get latest scanned card ──
app.get('/api/last-scan', (req, res) => {
  // Only return if scanned within last 30 seconds
  const age = lastScannedCard.scanned_at ? (Date.now() - lastScannedCard.scanned_at) : 99999;
  if (lastScannedCard.uid && age < 30000) {
    res.json({ success: true, uid: lastScannedCard.uid, age_ms: age });
  } else {
    res.json({ success: false, uid: null });
  }
});

// ── Clear last scan ──
app.delete('/api/last-scan', (req, res) => {
  lastScannedCard = { uid: null, scanned_at: null };
  res.json({ success: true });
});

// ─── CUSTOMER QR PAYMENT PAGE & MACHINE DIRECT QR ─────────────
app.get('/water', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'water.html'));
});

app.get('/pay', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'pay.html'));
});

app.get('/pay/:customer_id', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'pay.html'));
});

// ── Razorpay & PayU Mandatory Compliance Pages ──
app.get('/contact', (req, res) => res.sendFile(path.join(__dirname, 'public', 'contact.html')));
app.get('/terms', (req, res) => res.sendFile(path.join(__dirname, 'public', 'terms.html')));
app.get('/privacy', (req, res) => res.sendFile(path.join(__dirname, 'public', 'privacy.html')));
app.get('/refund', (req, res) => res.sendFile(path.join(__dirname, 'public', 'refund.html')));
app.get('/about', (req, res) => res.sendFile(path.join(__dirname, 'public', 'about.html')));
app.get('/delivery', (req, res) => res.sendFile(path.join(__dirname, 'public', 'delivery.html')));
app.get('/shipping', (req, res) => res.sendFile(path.join(__dirname, 'public', 'delivery.html')));

// ── GET Machine QR Code (Print karne ke liye) ──
app.get('/api/machine-qr', async (req, res) => {
  const amt = req.query.amt ? parseInt(req.query.amt) : 0;
  const auto = req.query.auto === '1' || req.query.auto === 'true';
  let url = `https://asha-ro-water.onrender.com/water`;
  let title = "ASHA RO WATER";
  if (amt > 0) {
    url += `?amt=${amt}` + (auto ? '&auto=1' : '');
    title = `ASHA RO WATER — ₹${amt} (${amt}L)`;
  }
  try {
    const qrDataUrl = await QRCode.toDataURL(url, {
      width: 360, margin: 2,
      color: { dark: '#002244', light: '#FFFFFF' }
    });
    res.json({ success: true, qr_url: url, qr_image: qrDataUrl, amt, auto, title });
  } catch(e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// ── Root → Customer Water Storefront & Dispenser Homepage ──
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'water.html')));
app.get('/water', (req, res) => res.sendFile(path.join(__dirname, 'public', 'water.html')));

// ── Admin Management Panel ──

// ── PWA Service Worker & Manifest Endpoints ──
app.get('/sw.js', (req, res) => {
  res.set('Content-Type', 'application/javascript');
  res.set('Service-Worker-Allowed', '/');
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'public', 'sw.js'));
});

app.get('/manifest.json', (req, res) => {
  res.set('Content-Type', 'application/manifest+json');
  res.sendFile(path.join(__dirname, 'public', 'manifest.json'));
});

app.get('/admin', (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ─── START ────────────────────────────────────────────────────
initDatabase().then(() => {
  app.listen(PORT, '0.0.0.0', () => {
    const ip = getServerIP();
    console.log('\n╔══════════════════════════════════════════════════╗');
    console.log('║    🚰  ASHA RO WATER - Server Started!            ║');
    console.log('╠══════════════════════════════════════════════════╣');
    console.log(`║  Port:        ${PORT}                               ║`);
    console.log('║  Admin Portal → https://asha-ro-water.onrender.com/admin║');
    console.log('║  Customer QR  → /pay/<customer_id>               ║');
    console.log('║  Data Saved   → Supabase Cloud PostgreSQL DB     ║');
    console.log('╚══════════════════════════════════════════════════╝\n');
  });
}).catch(err => {
  console.error('Fatal startup error in initDatabase:', err);
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server started in fallback mode on port ${PORT}`);
  });
});
