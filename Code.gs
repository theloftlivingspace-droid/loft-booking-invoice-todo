/**
 * ============================================================
 *  The Loft Living Space — Booking & Invoice To-Do Webapp
 * ------------------------------------------------------------
 *  v2 — improved cross-sheet matching
 *   - allNameParts(): ดึงทุก word ≥3 chars จากชื่อ (รองรับ "Last, First", "FIRST LAST", Thai)
 *   - roomNum(): แยกเลขห้อง 3 หลักออกจาก "205 Allure", "113 Legacy" ฯลฯ
 *   - makeMatchKeys(): สร้าง key ทั้งแบบ name|date และ date|room พร้อม ±2 วัน window
 *   - copyText ใน Booking card: copy "ชื่อแขก / Channel" ครบ
 * ============================================================
 */

// ===== CONFIG =====
const SOURCE_SHEET_ID = '1XbTJLhecql_HNqyE80Hc6h30A2_elIxliudF4e6Rlz0';

const SRC_BOOKING_SHEET = 'Sheet1';
const SRC_PAYOUT_SHEET = 'Payout_Income_Log';

const PAYOUT_STATUSES_FOR_INVOICE = [
  'โอนแล้ว',
  'โอนแล้ว (Resolution Payout)',
  '✅ Matched - Airbnb payout',
  '✅ Matched - Booking.com remittance',
  '✅ Matched - Expedia remittance',
  '✅ Matched - Trip.com settlement',
  '✅ Matched - Direct/Extranet',
  '✅ Matched - PayPal direct booking',
];

const PROP_KEY_BOOKING_DONE = 'booking_done_v1';
const PROP_KEY_INVOICE_DONE = 'invoice_done_v1';
// resId -> [previous guest names]. A guest can be renamed after booking (e.g. Booking.com
// "Reservation Modification" email), while the payout/bank row keeps the ORIGINAL name — without
// this the invoice name-guard never matches and no invoice/receipt is created (Huangfu Zifu, 2026-12-03).
const PROP_KEY_GUEST_ALIASES = 'guest_aliases_v1';
const PROP_KEY_BOOKING_SEEN = 'booking_seen_v1';
const PROP_KEY_INVOICE_SEEN = 'invoice_seen_v1';
// invoiceKey -> "aptBookingId:invoiceId" (compact — same 9KB Script Properties
// limit applies as invoice_done_v1, see safeSetInvoiceApartmenteryIdsMap_).
const PROP_KEY_INVOICE_APT_IDS = 'invoice_apt_ids_v1';

// Manual room overrides keyed by confCode — an escape hatch for edge cases
// the general batch auto-pick logic (see findRoomForGuest below) can't
// handle on its own, e.g. a placeholder-guest adjustment with no other
// resolvable entry in the same batch to pick a room from. Empty by default.
const MANUAL_INVOICE_ROOM_OVERRIDES = {
  // Jade Salazar stay 2 (2026-08-30 → 08-31, early checkout from a
  // 2-night booking). findRoomByName()'s Sheet1 lookup kept losing to a
  // false-positive cr: (date+room) match against unrelated bookings
  // (Jeff Sun checking into 204 same day; Supa Rungrueangsorakarn
  // checking out of 205 same day) even though Sheet1 already has the
  // correct row (resId ABB-jadesalaza-20260830, room 203 Allure).
  // Confirmed with Nathan 2026-09-15: guest actually stayed in 203.
  // (Separately: the real Apartmentery booking behind this invoice,
  // 331831, was mistakenly created under room 205's unit — left as-is
  // since it's already invoiced/paid and apartmentery's edit form has no
  // way to move a booking's unit; this override only fixes what the
  // dashboard *displays* as the room, not the Apartmentery record.)
  'HMC8M2YBBY': '203',
};

/* ============================================================
 *  Web app entry point
 *  GET ?action=getData        → JSON API (for Vercel/React)
 *  GET ?action=setBookingDone&id=X&done=true  → JSON
 *  GET ?action=setInvoiceDone&id=X&done=true  → JSON
 *  GET ?action=setNote&id=X&note=TEXT         → JSON (write Note col in Sheet1)
 *  GET (no action)            → serve HTML webapp
 * ============================================================ */
function doGet(e) {
  try {
    return doGet_(e);
  } catch (err) {
    return jsonResponse_({ ok: false, error: String(err), stack: err && err.stack ? String(err.stack).substring(0, 500) : '' });
  }
}

/* ============================================================
 *  POST entry point — used for binary/file uploads
 *  POST body (JSON): { action: 'uploadDoc', room, checkin, resId, fileName, mimeType, base64Data }
 *  POST body (JSON): { action: 'deleteDoc', fileId }
 *  POST body (JSON): { action: 'updateCheckin', resId, newCheckin: 'YYYY-MM-DD' }
 *  GET  ?action=getAllDocs    → JSON map of resId -> DocFile[]
 * ============================================================ */
function doPost(e) {
  DEFER_SLOW_WORK_ = true; // คำขอจาก dashboard: จัดสีชีท/ซิงก์ Apartmentery ทำหลังบ้าน
  try {
    const body = JSON.parse(e.postData.contents);
    const action = body.action;

    if (action === 'uploadDoc') {
      return jsonResponse_(uploadDoc_(body));
    }
    if (action === 'deleteDoc') {
      return jsonResponse_(deleteDoc_(body));
    }
    if (action === 'markCheckedIn') {
      return jsonResponse_(markCheckedIn_(body));
    }
    if (action === 'earlyCheckout') {
      return jsonResponse_(earlyCheckout_(body));
    }
    if (action === 'updateCheckout') {
      return jsonResponse_(updateCheckoutDate_(body));
    }
    if (action === 'updateCheckin') {
      return jsonResponse_(updateCheckinDate_(body));
    }
    if (action === 'moveGuestRoom') {
      return jsonResponse_(moveGuestRoom_(body));
    }
    if (action === 'rentReceipt') {
      return jsonResponse_(processRentReceipts_(body));
    }

    return jsonResponse_({ ok: false, error: 'Unknown POST action: ' + action });
  } catch (err) {
    return jsonResponse_({ ok: false, error: String(err), stack: err && err.stack ? String(err.stack).substring(0, 500) : '' });
  }
}

// "Loft Documents" root folder — contains ONE SUBFOLDER PER BOOKING, named
// exactly "{roomNum}_{checkin}_{resId}" (matching folderKey() in CheckInOut.tsx).
// This is the folder structure that was actually in use all along; the flat
// single-folder + separate 'Docs' sheet scheme below it (in git history) was
// a wrong re-implementation that never saw any of the pre-existing documents.
const DOCS_ROOT_FOLDER_ID = '1fc3X-hmf1tUyCxTAbG6HxAN0qzrNyj4H'; // "Loft Documents"
const DOCS_SHEET_NAME = 'Docs'; // kept only as a supplementary upload log, not the source of truth

function getDocsRootFolder_() {
  return DriveApp.getFolderById(DOCS_ROOT_FOLDER_ID);
}

function docsKey_(room, checkin, resId) {
  return String(room || '') + '_' + formatCellDate_(checkin) + '_' + (String(resId) || 'noid');
}

function getOrCreateBookingDocsFolder_(room, checkin, resId) {
  const root = getDocsRootFolder_();
  const key = docsKey_(room, checkin, resId);
  const existing = root.getFoldersByName(key);
  if (existing.hasNext()) return existing.next();
  return root.createFolder(key);
}

function fileToDocFile_(f) {
  const fileId = f.getId();
  return {
    fileId: fileId,
    fileName: f.getName(),
    mimeType: f.getMimeType(),
    url: 'https://drive.google.com/file/d/' + fileId + '/view',
    downloadUrl: 'https://drive.google.com/uc?export=download&id=' + fileId,
    previewUrl: 'https://drive.google.com/file/d/' + fileId + '/preview',
    uploadedAt: f.getDateCreated().toISOString(),
  };
}

function getOrCreateDocsSheet_() {
  const ss = SpreadsheetApp.openById(SOURCE_SHEET_ID);
  let sheet = ss.getSheetByName(DOCS_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(DOCS_SHEET_NAME);
    sheet.appendRow(['ResId', 'Room', 'Checkin', 'FileId', 'FileName', 'MimeType', 'UploadedAt']);
  }
  return sheet;
}

function uploadDoc_(body) {
  const room = body.room || '';
  const checkin = body.checkin || '';
  const resId = body.resId || '';
  const fileName = body.fileName || 'document';
  const mimeType = body.mimeType || 'application/octet-stream';
  const base64Data = body.base64Data || '';

  if (!resId || !base64Data) {
    return { ok: false, error: 'Missing resId or base64Data' };
  }

  let blob;
  try {
    const decoded = Utilities.base64Decode(base64Data);
    blob = Utilities.newBlob(decoded, mimeType, fileName);
  } catch (err) {
    return { ok: false, error: 'Invalid base64 data: ' + String(err) };
  }

  const folder = getOrCreateBookingDocsFolder_(room, checkin, resId);
  const file = folder.createFile(blob);
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);

  const fileId = file.getId();
  const uploadedAt = new Date().toISOString();

  // supplementary log only — not read back by getAllDocs_
  try {
    getOrCreateDocsSheet_().appendRow([resId, room, checkin, fileId, fileName, mimeType, uploadedAt]);
  } catch (e) { /* non-fatal */ }
  allDocsCacheAdd_(folder.getName(), fileToDocFile_(file));

  return {
    ok: true,
    fileId: fileId,
    fileName: fileName,
    mimeType: mimeType,
    url: 'https://drive.google.com/file/d/' + fileId + '/view',
    downloadUrl: 'https://drive.google.com/uc?export=download&id=' + fileId,
    previewUrl: 'https://drive.google.com/file/d/' + fileId + '/preview',
    uploadedAt: uploadedAt,
  };
}

function deleteDoc_(body) {
  const fileId = body.fileId || '';
  if (!fileId) return { ok: false, error: 'Missing fileId' };

  try {
    DriveApp.getFileById(fileId).setTrashed(true);
  } catch (err) {
    return { ok: false, error: 'Could not delete file: ' + String(err) };
  }

  try {
    const sheet = getOrCreateDocsSheet_();
    const data = sheet.getDataRange().getValues();
    for (let i = data.length - 1; i >= 1; i--) {
      if (data[i][3] === fileId) { sheet.deleteRow(i + 1); break; }
    }
  } catch (e) { /* non-fatal */ }
  allDocsCacheRemove_(fileId);

  return { ok: true };
}

// ---------------------------------------------------------------------------
// All-docs index cache.
//
// Why the old 60s CacheService entry never helped:
//   1) 60s is shorter than the gap between visits, so almost every call was a
//      cold full-Drive scan (O(all bookings ever made) Drive calls).
//   2) The whole JSON went into ONE cache key, and CacheService silently
//      rejects values >100KB — once the doc index grew past that, nothing was
//      ever cached at all.
// Now: chunked cache (each chunk well under 100KB), 6h TTL (the CacheService
// max), patched in place on upload/delete, and re-warmed hourly by a trigger
// (AllDocsWarmTrigger.gs) so a user-facing request is almost never cold.
// ---------------------------------------------------------------------------
const ALLDOCS_CACHE_KEY = 'allDocs_v2';
const ALLDOCS_CACHE_TTL = 6 * 60 * 60; // seconds — CacheService max
const ALLDOCS_CHUNK_CHARS = 30000;     // <=~90KB even if every char is 3-byte UTF-8 (Thai names)

function readAllDocsCache_() {
  try {
    const cache = CacheService.getScriptCache();
    const n = parseInt(cache.get(ALLDOCS_CACHE_KEY + ':n') || '', 10);
    if (!n) return null;
    const keys = [];
    for (let i = 0; i < n; i++) keys.push(ALLDOCS_CACHE_KEY + ':' + i);
    const got = cache.getAll(keys);
    let str = '';
    for (const k of keys) {
      if (got[k] == null) return null; // a chunk expired/evicted → treat as miss
      str += got[k];
    }
    return JSON.parse(str);
  } catch (e) { return null; }
}

function writeAllDocsCache_(result) {
  try {
    const str = JSON.stringify(result);
    const n = Math.ceil(str.length / ALLDOCS_CHUNK_CHARS);
    const entries = {};
    for (let i = 0; i < n; i++) {
      entries[ALLDOCS_CACHE_KEY + ':' + i] = str.substr(i * ALLDOCS_CHUNK_CHARS, ALLDOCS_CHUNK_CHARS);
    }
    entries[ALLDOCS_CACHE_KEY + ':n'] = String(n);
    CacheService.getScriptCache().putAll(entries, ALLDOCS_CACHE_TTL);
  } catch (e) { /* best-effort — next call just scans again */ }
}

function invalidateAllDocsCache_() {
  try {
    const cache = CacheService.getScriptCache();
    const n = parseInt(cache.get(ALLDOCS_CACHE_KEY + ':n') || '0', 10) || 0;
    const keys = [ALLDOCS_CACHE_KEY + ':n', 'allDocs_v1'];
    for (let i = 0; i < n; i++) keys.push(ALLDOCS_CACHE_KEY + ':' + i);
    cache.removeAll(keys);
  } catch (e) { /* best-effort */ }
}

// Keep the cached index correct after an upload/delete WITHOUT discarding it
// (discarding would make the very next page load pay for a full cold scan).
function allDocsCacheAdd_(folderKey, docFile) {
  try {
    const c = readAllDocsCache_();
    if (!c || !c.docs) return; // nothing cached — next scan/warm run will include it
    (c.docs[folderKey] = c.docs[folderKey] || []).push(docFile);
    writeAllDocsCache_(c);
  } catch (e) { invalidateAllDocsCache_(); }
}

function allDocsCacheRemove_(fileId) {
  try {
    const c = readAllDocsCache_();
    if (!c || !c.docs) return;
    Object.keys(c.docs).forEach(function (k) {
      c.docs[k] = c.docs[k].filter(function (d) { return d.fileId !== fileId; });
      if (!c.docs[k].length) delete c.docs[k];
    });
    writeAllDocsCache_(c);
  } catch (e) { invalidateAllDocsCache_(); }
}

function scanAllDocs_() {
  const root = getDocsRootFolder_();
  const subfolders = root.getFolders();
  const docs = {}; // "{room}_{checkin}_{resId}" -> DocFile[]  (matches folderKey() in CheckInOut.tsx)
  while (subfolders.hasNext()) {
    const sub = subfolders.next();
    const files = sub.getFiles();
    const list = [];
    while (files.hasNext()) list.push(fileToDocFile_(files.next()));
    if (list.length) docs[sub.getName()] = list;
  }
  return { ok: true, docs: docs };
}

function getAllDocs_() {
  const cached = readAllDocsCache_();
  if (cached) return cached;
  const result = scanAllDocs_();
  writeAllDocsCache_(result);
  return result;
}

// Run by the hourly trigger (see AllDocsWarmTrigger.gs) so users rarely hit a cold scan.
function warmAllDocsCache_() {
  writeAllDocsCache_(scanAllDocs_());
}

/* ============================================================
 *  Check-in / Check-out persisted status
 * ------------------------------------------------------------
 *  Previously the frontend only tracked this in browser localStorage,
 *  so a check-in marked on the staff's phone never showed up on the
 *  admin's own device — nothing was ever written to a shared sheet.
 *  This sheet is now the single source of truth, read by getRoomStatus_().
 * ============================================================ */
const STATUS_SHEET_NAME = 'CheckStatus';

// Call after any write that changes what getRoomStatus_() returns (check-in,
// checkout, room move, cancel, ...) so Calendar/Check-in-out see it on their
// very next load instead of waiting out the cache TTL.
function invalidateRoomStatusCache_() {
  try { CacheService.getScriptCache().remove('roomStatus_v1'); } catch (e) { /* best-effort */ }
}

function getOrCreateStatusSheet_(existingSs) {
  const ss = existingSs || SpreadsheetApp.openById(SOURCE_SHEET_ID);
  let sheet = ss.getSheetByName(STATUS_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(STATUS_SHEET_NAME);
    sheet.appendRow(['ResId', 'CheckedInAt', 'CheckedOutAt', 'IsEarlyCheckout', 'NewCheckoutDate']);
  }
  return sheet;
}

function findStatusRow_(sheet, resId) {
  const data = sheet.getDataRange().getValues();
  for (let i = 1; i < data.length; i++) {
    if (String(data[i][0]) === resId) return i + 1; // 1-indexed sheet row
  }
  return -1;
}

function markCheckedIn_(body) {
  const resId = String(body.resId || '');
  if (!resId) return { ok: false, error: 'Missing resId' };

  const sheet = getOrCreateStatusSheet_();
  const row = findStatusRow_(sheet, resId);
  const now = new Date().toISOString();
  if (row === -1) {
    sheet.appendRow([resId, now, '', '', '']);
  } else {
    sheet.getRange(row, 2).setValue(now);
  }
  invalidateRoomStatusCache_();
  return { ok: true, resId: resId, checkedInAt: now };
}

/**
 * Shared Apartmentery-sync step for anything that shrinks/moves a booking's
 * checkout date in Sheet1 (early checkout, extend-date edit). Looks up the
 * booking's Apartmentery bookingId (backfilling it via guest-name match if
 * missing), then pushes the new end date to the live Apartmentery calendar.
 * Returns a result object that the caller should merge into its own return
 * value — never throws; all failure modes come back as apartmenteryNote.
 */
function syncApartmenteryCheckoutDate_(resId, room, guest, checkin, newCheckout) {
  if (DEFER_SLOW_WORK_) {
    queueDeferred_('checkout:' + resId, { type: 'checkout', resId: resId, room: room, guest: guest, checkin: checkin, newCheckout: newCheckout });
    return { apartmenterySynced: false, apartmenteryQueued: true };
  }
  const result = { apartmenterySynced: false };
  try {
    var aptId = getApartmenteryBookingId_(resId);
    if (!aptId) {
      var foundId = findApartmenteryBookingIdForRoomByGuest_(room, guest, checkin);
      if (foundId) {
        aptId = foundId;
        setApartmenteryBookingId_(resId, foundId);
        result.apartmenteryBackfilled = true;
        triggerStyleSheet1_();
      }
    }
    if (aptId) {
      // Extending an existing booking can run into the same phantom-day
      // collision as creating a new one — a room's own earlier cancelled-
      // before-arrival booking still occupies a single day on apartmentery's
      // calendar (see _buildCancelledPhantomDatesByRoom_/
      // _dodgeApartmenteryPhantomDates_ in ApartmenteryAutomation.gs). That
      // path was only wired into new-booking creation, not into extending
      // an existing checkout — found 2026-08-23: room 203 / Hasan Workman
      // couldn't push several successive extension requests past 21 Aug
      // because Jerry Ritschard's cancelled-before-arrival booking sat at
      // 24 Aug in the same room, and every push silently failed at
      // "this booking collides with another" with nothing surfacing past
      // the generic apartmenteryNote toast.
      var targetCheckout = newCheckout;
      var dodgeNote = '';
      try {
        var phantoms = _getCancelledPhantomDatesForRoom_(roomNum_(room));
        if (phantoms.size > 0) {
          var dodged = _dodgeApartmenteryPhantomDates_(
            roomNum_(room), checkin, newCheckout,
            (function () { var m = {}; m[roomNum_(room)] = phantoms; return m; })()
          );
          // Only the endDate-truncate branch is meaningful here — startDate
          // is never re-sent by updateApartmenteryBookingEndDate (it always
          // resubmits the booking's existing stored startDate untouched),
          // so a startDate-dodge from the helper would be silently ignored
          // anyway; only act on it if it actually changed the endDate.
          if (dodged.endDate !== newCheckout) {
            targetCheckout = dodged.endDate;
            dodgeNote = dodged.note;
          }
        }
      } catch (e) {
        Logger.log(`syncApartmenteryCheckoutDate_: phantom-dodge check failed for room ${room}, proceeding without it — ${e.message}`);
      }

      const r = updateApartmenteryBookingEndDateForRoom(room, aptId, targetCheckout);
      if (r && r.skipped) {
        result.apartmenteryNote = r.reason;
      } else {
        result.apartmenterySynced = true;
        if (dodgeNote) result.apartmenteryNote = dodgeNote;
      }
    } else {
      result.apartmenteryNote = 'no apartmentery bookingId yet — nothing to sync';
    }
  } catch (e) {
    if (isApartmenterySessionExpiredError(e)) {
      result.apartmenteryNote = 'Apartmentery session expired — update the date there manually';
    } else {
      result.apartmenteryNote = 'Apartmentery sync failed: ' + e;
    }
  }
  return result;
}

/**
 * Cancelled-before-arrival dates (checkin===checkout) for ONE room, read
 * straight from Sheet1 — the single-room equivalent of
 * _buildCancelledPhantomDatesByRoom_ in ApartmenteryAutomation.gs, used
 * here because syncApartmenteryCheckoutDate_ only ever needs one room's
 * phantom set, not a full-sheet map built for every room at once.
 */
function _getCancelledPhantomDatesForRoom_(targetRoomNum) {
  const set = new Set();
  const ss = SpreadsheetApp.openById(SOURCE_SHEET_ID);
  const src = ss.getSheetByName('Sheet1');
  const data = src.getDataRange().getValues();
  const header = data[0];
  const idx = indexMap_(header, ['เลขห้อง', 'เช็คอิน', 'เช็คเอาท์', APARTMENTERY_BOOKING_ID_COL_HEADER]);
  if (idx['เลขห้อง'] < 0) return set;
  for (let i = 1; i < data.length; i++) {
    const room = String(data[i][idx['เลขห้อง']] || '').trim();
    // 0-night rows count whether or not already marked ยกเลิก (see
    // _buildCancelledPhantomDatesByRoom_); the ci===co check below filters them.
    if (roomNum_(room) !== targetRoomNum) continue;
    // A cancelled row only actually occupies a day on apartmentery's
    // calendar if an apartmentery booking was ever created for it in the
    // first place (has a bookingId). Found 2026-08-23: Marouane Boumaiz's
    // cancelled-before-arrival row (203, 16 Aug) has an EMPTY bookingId —
    // it was cancelled in Sheet1 before autoCreateApartmenteryBookings
    // ever ran for it, so there was never anything on apartmentery's
    // calendar to collide with. The dodge logic doesn't know that and
    // was treating it as a real blocker anyway, truncating Hasan
    // Workman's extension all the way down to 15 Aug instead of the
    // correct 23 Aug (only Jerry Ritschard's 24 Aug — bookingId 329281,
    // a real apartmentery booking that got cancelled after creation —
    // actually blocks anything).
    const bookingId = idx[APARTMENTERY_BOOKING_ID_COL_HEADER] >= 0
      ? String(data[i][idx[APARTMENTERY_BOOKING_ID_COL_HEADER]] || '').trim() : '';
    if (!bookingId) continue;
    const ci = idx['เช็คอิน'] >= 0 ? formatCellDate_(data[i][idx['เช็คอิน']]) : '';
    const co = idx['เช็คเอาท์'] >= 0 ? formatCellDate_(data[i][idx['เช็คเอาท์']]) : '';
    if (ci && co && ci === co) set.add(ci);
  }
  return set;
}

function earlyCheckout_(body) {
  const resId = String(body.resId || '');
  if (!resId) return { ok: false, error: 'Missing resId' };

  const now = new Date().toISOString();
  const isEarly = !!body.isEarly;
  const todayBKK = Utilities.formatDate(new Date(), 'Asia/Bangkok', 'yyyy-MM-dd');
  const newCheckout = String(body.newCheckout || todayBKK);

  // 1) Log to the CheckStatus sheet (existing behavior — per-device/audit trail)
  const sheet = getOrCreateStatusSheet_();
  // ── Idempotency guard ──────────────────────────────────────────────────
  // ถ้า resId นี้เคย checkout ไปแล้วด้วย newCheckout เดียวกัน (CheckedOutAt
  // มีค่าอยู่แล้ว + NewCheckoutDate ตรงกัน) ถือว่าเป็นการยิงซ้ำ (เช่น เปิด
  // แดชบอร์ดพร้อมกัน 2 แท็บ/อุปกรณ์ แล้ว auto-checkout ทั้งคู่แข่งกันยิงก่อน
  // state จะ sync) → ข้าม LINE notify ซ้ำ แต่ยัง log ทับ timestamp ไว้เผื่อ
  // อยากรู้ว่ามีการยิงซ้ำเกิดขึ้นจริง
  //
  // read-check-write ทั้งก้อนต้องอยู่ใน script lock เดียวกัน ไม่งั้น 2
  // requests ที่มาใกล้ๆ กัน (2 แท็บ/อุปกรณ์) จะอ่าน "ยังไม่เคย checkout"
  // พร้อมกันได้ทั้งคู่ก่อนที่อีกฝั่งจะเขียนเสร็จ → ยิง LINE ซ้ำ (บั๊กที่เจอจริง)
  var alreadyNotified = false;
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const row = findStatusRow_(sheet, resId);
    if (row === -1) {
      sheet.appendRow([resId, '', now, isEarly ? 'TRUE' : 'FALSE', newCheckout]);
    } else {
      var prevCheckedOutAt = sheet.getRange(row, 3).getValue();
      var prevNewCheckout  = String(sheet.getRange(row, 5).getValue() || '');
      if (prevCheckedOutAt && prevNewCheckout === newCheckout) {
        alreadyNotified = true;
      }
      sheet.getRange(row, 3).setValue(now);
      sheet.getRange(row, 4).setValue(isEarly ? 'TRUE' : 'FALSE');
      sheet.getRange(row, 5).setValue(newCheckout);
    }
  } finally {
    lock.releaseLock();
  }
  if (alreadyNotified) {
    invalidateRoomStatusCache_();
    return { ok: true, resId: resId, checkedOutAt: now, duplicate: true };
  }

  // 2) Also update the real checkout date in Sheet1 (Loft_Reservations_Master)
  //    so occupancy/availability reflects the checkout immediately, not just
  //    the CheckStatus log.
  var sheet1Updated = false;
  var syncResult = { apartmenterySynced: false };
  try {
    const ss  = SpreadsheetApp.openById(SOURCE_SHEET_ID);
    const src = ss.getSheetByName(SRC_BOOKING_SHEET);
    if (src) {
      const data   = src.getDataRange().getValues();
      const header = data[0];
      const idx    = indexMap_(header, ['ResId', 'เลขห้อง', 'เช็คเอาท์', 'ชื่อแขก', 'เช็คอิน']);
      if (idx.ResId >= 0 && idx['เช็คเอาท์'] >= 0) {
        for (var i = 1; i < data.length; i++) {
          if (String(data[i][idx.ResId] || '').trim() === resId) {
            var roomNum  = idx['เลขห้อง'] >= 0 ? String(data[i][idx['เลขห้อง']] || '').trim() : '';
            var guest    = idx['ชื่อแขก']  >= 0 ? String(data[i][idx['ชื่อแขก']]  || '').trim() : '';
            // formatCellDate_ ให้ผลเป็น YYYY-MM-DD เสมอ (ไม่ว่า cell จะเป็น
            // Date object หรือ string) — ต้องใช้ตัวนี้แทนการอ่าน raw value
            // เพราะ findApartmenteryBookingIdForRoomByGuest_ (เรียกจาก
            // syncApartmenteryCheckoutDate_ ด้านล่าง) ต้องการรูปแบบนี้เป๊ะๆ
            // ถึงจะ match วันที่บนปฏิทิน Apartmentery ได้
            var checkin  = idx['เช็คอิน']  >= 0 ? formatCellDate_(data[i][idx['เช็คอิน']]) : '';
            var currentCheckoutYMD = formatCellDate_(data[i][idx['เช็คเอาท์']]);
            var dateUnchanged = !!currentCheckoutYMD && currentCheckoutYMD === newCheckout;

            // แจ้งกลุ่มแม่บ้านผ่าน LINE bot ทุกครั้งที่มีการเช็คเอาท์ — ไม่ว่า
            // จะเป็นวันปกติหรือก่อนกำหนด (อันนี้แยกจากเรื่อง sheet1/apartmentery
            // ด้านล่าง ยังคงแจ้งเหมือนเดิมไม่เปลี่ยน)
            try {
              var props    = PropertiesService.getScriptProperties();
              var botUrl   = props.getProperty('BOT_URL')   || 'https://hotel-line-bot.onrender.com';
              var adminTok = props.getProperty('ADMIN_TOKEN') || 'apt2025@secret';
              notifyMaidBot_('/api/checkout-notify', {
                method: 'post',
                contentType: 'application/json',
                payload: JSON.stringify({ room: roomNum, guest: guest, checkin: checkin, checkout: newCheckout }),
                headers: { 'x-admin-token': adminTok },
                muteHttpExceptions: true
              }, 'เช็คเอาท์ ห้อง ' + roomNum + ' ' + guest);
            } catch (e) { Logger.log('checkout-notify LINE error: ' + e); }

            // ── เช็คเอาท์ตามวันปกติ (วันที่ไม่เปลี่ยน) ──────────────────
            // ถ้า newCheckout ตรงกับวันเช็คเอาท์ที่บันทึกไว้ใน Sheet1 อยู่แล้ว
            // แปลว่านี่คือ auto-checkout วันปกติ ไม่ใช่การเปลี่ยนแปลงจริง —
            // Sheet1 ถูกต้องอยู่แล้วและ Apartmentery ก็ไม่เคยถูกแก้ให้ผิดไป
            // ตั้งแต่แรก จึงไม่ต้องเขียนซ้ำหรือยิง sync ไป Apartmentery เลย
            // (ต้องมีการเปลี่ยนแปลงจริงจาก admin dashboard เท่านั้น — เช่น
            // เช็คเอาท์ก่อนกำหนด/แก้วันที่/ยกเลิก — ถึงจะต้องแตะสองที่นี้)
            if (dateUnchanged) {
              syncResult = { apartmenterySynced: true, dateUnchanged: true };
              break;
            }

            src.getRange(i + 1, idx['เช็คเอาท์'] + 1).setValue(newCheckout);
            sheet1Updated = true;

            // Push the shrunk date to the live Apartmentery calendar too —
            // same sync updateCheckoutDate_ does, so early-checkout via the
            // dashboard button (or auto-checkout on inspection) doesn't
            // silently drift out of sync with Apartmentery like it used to.
            syncResult = syncApartmenteryCheckoutDate_(resId, roomNum, guest, checkin, newCheckout);

            break;
          }
        }
      }
    }
    if (sheet1Updated) triggerStyleSheet1_();
  } catch (e) {
    Logger.log('earlyCheckout_ Sheet1 update error: ' + e);
  }

  invalidateRoomStatusCache_();
  return Object.assign({
    ok: true, resId: resId, checkedOutAt: now, newCheckout: newCheckout, sheet1Updated: sheet1Updated
  }, syncResult);
}

/**
 * Manual "edit checkout date" action — for cases where Little Hotelier
 * changes a guest's checkout date (e.g. an extended stay) but does NOT
 * send a modification email, so the Gmail-parsing pipeline never sees it.
 * Nathan enters the new checkout date by hand in the-loft-admin, which
 * calls this to:
 *   1) update the เช็คเอาท์ cell in Sheet1 — the source of truth that
 *      every other view (room-status grid, KPI cards, CheckInOut) reads.
 *   2) if the booking already has an Apartmentery bookingId, push the new
 *      end date there too, reusing updateApartmenteryBookingEndDateForRoom
 *      — the same "set end date" call the same-day-turnover buffer logic
 *      already uses to shrink bookings; it works equally well to extend.
 *   3) refuse the change if it would overlap another booking already on
 *      the same room — that's a real conflict Nathan has to resolve with
 *      the guest/OTA first, not something to silently paper over.
 * LINE notification to the maid group is fired from the client after a
 * successful save (same pattern as setNote / saveNote in CheckInOut.tsx),
 * not from here.
 */
function updateCheckoutDate_(body) {
  const resId = String(body.resId || '').trim();
  const newCheckout = String(body.newCheckout || '').trim();
  if (!resId) return { ok: false, error: 'resId required' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(newCheckout)) return { ok: false, error: 'newCheckout must be YYYY-MM-DD' };

  const ss  = SpreadsheetApp.openById(SOURCE_SHEET_ID);
  const src = ss.getSheetByName(SRC_BOOKING_SHEET);
  if (!src) return { ok: false, error: 'Sheet1 not found' };

  const data   = src.getDataRange().getValues();
  const header = data[0];
  const idx    = indexMap_(header, ['ResId', 'เลขห้อง', 'เช็คเอาท์', 'ชื่อแขก', 'เช็คอิน']);
  if (idx.ResId < 0 || idx['เช็คเอาท์'] < 0) return { ok: false, error: 'required columns not found' };

  var rowIdx = -1, room = '', guest = '', checkin = '', oldCheckout = '';
  for (var i = 1; i < data.length; i++) {
    if (String(data[i][idx.ResId] || '').trim() === resId) {
      rowIdx = i;
      room = String(data[i][idx['เลขห้อง']] || '').trim();
      guest = idx['ชื่อแขก'] >= 0 ? String(data[i][idx['ชื่อแขก']] || '').trim() : '';
      checkin = idx['เช็คอิน'] >= 0 ? formatCellDate_(data[i][idx['เช็คอิน']]) : '';
      oldCheckout = formatCellDate_(data[i][idx['เช็คเอาท์']]);
      break;
    }
  }
  if (rowIdx === -1) return { ok: false, error: 'resId not found: ' + resId };
  if (/ยกเลิก|cancel/i.test(room)) return { ok: false, error: 'booking is cancelled' };
  if (newCheckout === oldCheckout) {
    // Idempotent retry: a previous attempt may have written the sheet but timed
    // out on the client/proxy side (Apartmentery sync is slow), so the UI never
    // saw success. Don't error — re-run the (idempotent) Apartmentery sync so a
    // cut-off sync gets finished, and report success.
    triggerStyleSheet1_();
  syncApartmenteryCheckoutDate_(resId, room, guest, checkin, newCheckout);
    invalidateRoomStatusCache_();
    return {
      ok: true, alreadyApplied: true, apartmenteryQueued: true, resId: resId, room: room, guest: guest, checkin: checkin,
      oldCheckout: oldCheckout, newCheckout: newCheckout
    };
  }

  // Conflict check — only matters when extending: another booking on the
  // same room could already start somewhere inside [oldCheckout, newCheckout).
  if (newCheckout > oldCheckout) {
    const rn = roomNum_(room);
    for (var j = 1; j < data.length; j++) {
      if (j === rowIdx) continue;
      const otherRoom = String(data[j][idx['เลขห้อง']] || '').trim();
      if (/ยกเลิก|cancel/i.test(otherRoom)) continue;
      if (roomNum_(otherRoom) !== rn) continue;
      const otherCheckin = idx['เช็คอิน'] >= 0 ? formatCellDate_(data[j][idx['เช็คอิน']]) : '';
      if (!otherCheckin) continue;
      if (otherCheckin >= oldCheckout && otherCheckin < newCheckout) {
        return {
          ok: false,
          error: 'conflict',
          conflict: {
            resId: String(data[j][idx.ResId] || '').trim(),
            guest: idx['ชื่อแขก'] >= 0 ? String(data[j][idx['ชื่อแขก']] || '').trim() : '',
            checkin: otherCheckin,
          }
        };
      }
    }
  }

  src.getRange(rowIdx + 1, idx['เช็คเอาท์'] + 1).setValue(newCheckout);
  triggerStyleSheet1_();
  syncApartmenteryCheckoutDate_(resId, room, guest, checkin, newCheckout);

  invalidateRoomStatusCache_();
  return {
    ok: true, apartmenteryQueued: true, resId: resId, room: room, guest: guest, checkin: checkin,
    oldCheckout: oldCheckout, newCheckout: newCheckout
  };
}

/**
 * Pushes a new check-in (startDate) to the matching Apartmentery booking.
 * Finds the booking id the same way syncApartmenteryCheckoutDate_ does
 * (stored id first, else lookup by room + guest + the OLD check-in date).
 * Never throws — failures come back as apartmenteryNote for the dashboard.
 */
function syncApartmenteryCheckinDate_(resId, room, guest, oldCheckin, newCheckin) {
  if (DEFER_SLOW_WORK_) {
    queueDeferred_('checkin:' + resId, { type: 'checkin', resId: resId, room: room, guest: guest, oldCheckin: oldCheckin, newCheckin: newCheckin });
    return { apartmenterySynced: false, apartmenteryQueued: true };
  }
  const result = { apartmenterySynced: false };
  try {
    var aptId = getApartmenteryBookingId_(resId);
    if (!aptId) {
      var foundId = findApartmenteryBookingIdForRoomByGuest_(room, guest, oldCheckin);
      if (foundId) {
        aptId = foundId;
        setApartmenteryBookingId_(resId, foundId);
        result.apartmenteryBackfilled = true;
        triggerStyleSheet1_();
      }
    }
    if (!aptId) {
      result.apartmenteryNote = 'no apartmentery bookingId yet — nothing to sync';
      return result;
    }
    const r = updateApartmenteryBookingStartDateForRoom(room, aptId, newCheckin);
    if (r && r.skipped) {
      result.apartmenteryNote = r.reason;
    } else {
      result.apartmenterySynced = true;
    }
  } catch (e) {
    if (isApartmenterySessionExpiredError(e)) {
      result.apartmenteryNote = 'Apartmentery session expired — update the date there manually';
    } else {
      result.apartmenteryNote = 'Apartmentery sync failed: ' + e;
    }
  }
  return result;
}

/* ============================================================
 *  updateCheckinDate_ — edit a booking's CHECK-IN date from the admin
 *  dashboard (counterpart of updateCheckoutDate_).
 *
 *  POST { action:'updateCheckin', resId, newCheckin:'YYYY-MM-DD' }
 *
 *  Writes Sheet1's check-in column, then pushes the new startDate to the
 *  matching Apartmentery booking (syncApartmenteryCheckinDate_). A failed
 *  Apartmentery push (session expired, same-day-turnover collision, ...)
 *  does not undo the sheet write; it comes back as apartmenterySynced:false
 *  + apartmenteryNote.
 *
 *  Conflict check: moving check-in EARLIER adds nights [newCheckin,
 *  oldCheckin) — rejected if another live booking in the same room
 *  overlaps that window. Moving LATER only frees nights, so no check.
 *  Response shape on conflict matches the dashboard:
 *  { ok:false, error:'conflict', conflict:{ resId, guest, checkout } }
 * ============================================================ */
function updateCheckinDate_(body) {
  const resId = String(body.resId || '').trim();
  const newCheckin = String(body.newCheckin || '').trim();
  if (!resId) return { ok: false, error: 'resId required' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(newCheckin)) return { ok: false, error: 'newCheckin must be YYYY-MM-DD' };

  const ss  = SpreadsheetApp.openById(SOURCE_SHEET_ID);
  const src = ss.getSheetByName(SRC_BOOKING_SHEET);
  if (!src) return { ok: false, error: 'Sheet1 not found' };

  const data   = src.getDataRange().getValues();
  const header = data[0];
  const idx    = indexMap_(header, ['ResId', 'เลขห้อง', 'เช็คเอาท์', 'ชื่อแขก', 'เช็คอิน']);
  if (idx.ResId < 0 || idx['เช็คอิน'] < 0 || idx['เช็คเอาท์'] < 0) return { ok: false, error: 'required columns not found' };

  var rowIdx = -1, room = '', guest = '', oldCheckin = '', checkout = '';
  for (var i = 1; i < data.length; i++) {
    if (String(data[i][idx.ResId] || '').trim() === resId) {
      rowIdx = i;
      room = String(data[i][idx['เลขห้อง']] || '').trim();
      guest = idx['ชื่อแขก'] >= 0 ? String(data[i][idx['ชื่อแขก']] || '').trim() : '';
      oldCheckin = formatCellDate_(data[i][idx['เช็คอิน']]);
      checkout = formatCellDate_(data[i][idx['เช็คเอาท์']]);
      break;
    }
  }
  if (rowIdx === -1) return { ok: false, error: 'resId not found: ' + resId };
  if (/ยกเลิก|cancel/i.test(room)) return { ok: false, error: 'booking is cancelled' };
  if (checkout && newCheckin >= checkout) return { ok: false, error: 'newCheckin must be before checkout (' + checkout + ')' };

  if (newCheckin === oldCheckin) {
    // Idempotent retry — sheet already has this date.
    // Re-run the (idempotent) Apartmentery sync so a cut-off earlier attempt
    // gets finished, same as updateCheckoutDate_'s retry path.
    const syncAgain = syncApartmenteryCheckinDate_(resId, room, guest, oldCheckin, newCheckin);
    invalidateRoomStatusCache_();
    return Object.assign({
      ok: true, alreadyApplied: true, resId: resId, room: room, guest: guest,
      oldCheckin: oldCheckin, newCheckin: newCheckin, checkout: checkout
    }, syncAgain);
  }

  if (newCheckin < oldCheckin) {
    const rn = roomNum_(room);
    for (var j = 1; j < data.length; j++) {
      if (j === rowIdx) continue;
      const otherRoom = String(data[j][idx['เลขห้อง']] || '').trim();
      if (/ยกเลิก|cancel/i.test(otherRoom)) continue;
      if (roomNum_(otherRoom) !== rn) continue;
      const otherCheckin  = formatCellDate_(data[j][idx['เช็คอิน']]);
      const otherCheckout = formatCellDate_(data[j][idx['เช็คเอาท์']]);
      if (!otherCheckin || !otherCheckout) continue;
      // other stay [otherCheckin, otherCheckout) overlaps the added nights
      // [newCheckin, oldCheckin)
      if (otherCheckin < oldCheckin && otherCheckout > newCheckin) {
        return {
          ok: false,
          error: 'conflict',
          conflict: {
            resId: String(data[j][idx.ResId] || '').trim(),
            guest: idx['ชื่อแขก'] >= 0 ? String(data[j][idx['ชื่อแขก']] || '').trim() : '',
            checkout: otherCheckout,
          }
        };
      }
    }
  }

  src.getRange(rowIdx + 1, idx['เช็คอิน'] + 1).setValue(newCheckin);
  triggerStyleSheet1_();

  // Sheet is now the source of truth; push the same change to Apartmentery.
  // A failure here never undoes the sheet write — it's reported in
  // apartmenteryNote so the dashboard can tell Nathan to fix it by hand.
  const syncResult = syncApartmenteryCheckinDate_(resId, room, guest, oldCheckin, newCheckin);

  invalidateRoomStatusCache_();
  return Object.assign({
    ok: true, resId: resId, room: room, guest: guest,
    oldCheckin: oldCheckin, newCheckin: newCheckin, checkout: checkout
  }, syncResult);
}

function getCheckStatusMap_(existingSs) {
  const sheet = getOrCreateStatusSheet_(existingSs);
  const data = sheet.getDataRange().getValues();
  const map = {};
  for (let i = 1; i < data.length; i++) {
    const resId = String(data[i][0] || '');
    if (!resId) continue;
    map[resId] = {
      checkedInAt: data[i][1] || '',
      checkedOutAt: data[i][2] || '',
    };
  }
  return map;
}

/* ============================================================
 *  TEMP DEBUG — inspect the real "Loft Documents" root: how many
 *  per-booking subfolders exist, and whether any files are sitting
 *  loose directly in the root (stray uploads from before this fix).
 *  Safe/read-only. Can be removed later.
 * ============================================================ */
function debugScanDocsFolder_() {
  const root = getDocsRootFolder_();

  const subfolders = root.getFolders();
  const subfolderInfo = [];
  let totalFilesInSubfolders = 0;
  while (subfolders.hasNext()) {
    const sub = subfolders.next();
    const files = sub.getFiles();
    let count = 0;
    while (files.hasNext()) { files.next(); count++; }
    totalFilesInSubfolders += count;
    subfolderInfo.push({ name: sub.getName(), fileCount: count });
  }

  const rootFiles = root.getFiles();
  const strayFilesInRoot = [];
  while (rootFiles.hasNext()) {
    const f = rootFiles.next();
    strayFilesInRoot.push({
      fileId: f.getId(),
      fileName: f.getName(),
      createdAt: f.getDateCreated().toISOString(),
      sizeBytes: f.getSize(),
    });
  }

  return {
    ok: true,
    rootFolderId: root.getId(),
    rootFolderUrl: root.getUrl(),
    totalSubfolders: subfolderInfo.length,
    totalFilesInSubfolders: totalFilesInSubfolders,
    subfolders: subfolderInfo,
    strayFilesInRoot: strayFilesInRoot, // uploaded before the folder-structure fix — need migrating
  };
}

/* One-time cleanup: move any files sitting loose in the root folder into
 * their correct per-booking subfolder, using the Docs sheet log (which
 * still recorded resId/room/checkin for every upload) to know where each
 * stray file belongs. Safe to call multiple times — already-migrated
 * files won't be in the root anymore. */
function migrateStrayRootFiles_() {
  const root = getDocsRootFolder_();
  const sheet = getOrCreateDocsSheet_();
  const data = sheet.getDataRange().getValues();

  const infoByFileId = {};
  for (let i = 1; i < data.length; i++) {
    const [resId, room, checkin, fileId] = data[i];
    if (fileId) infoByFileId[fileId] = { resId, room, checkin };
  }

  const rootFiles = root.getFiles();
  const moved = [];
  const skipped = [];
  while (rootFiles.hasNext()) {
    const f = rootFiles.next();
    const fileId = f.getId();
    const info = infoByFileId[fileId];
    if (!info) { skipped.push({ fileId: fileId, fileName: f.getName(), reason: 'no matching Docs sheet row' }); continue; }

    const target = getOrCreateBookingDocsFolder_(info.room, info.checkin, info.resId);
    target.addFile(f);
    root.removeFile(f);
    moved.push({ fileId: fileId, fileName: f.getName(), movedTo: target.getName() });
  }

  return { ok: true, moved: moved, skipped: skipped };
}

function doGet_(e) {
  const action = e && e.parameter && e.parameter.action;

  if (action === 'debugFindPayPalInvoiceKeys0911') {
    // Diagnostic: fixKariRamseyWrongInvoice0911 reset invoiceKey
    // 'SCB-2026-09-11-6353.40#PP-20260902-KariRamsey' but reported
    // wasDone:false — meaning that specific key was never actually marked
    // done, so it isn't what produced the wrong invoice on booking 332073.
    // Lists every invoice_done_v1/invoice_apt_ids_v1 entry whose key
    // touches this batch (any key containing 'SCB-2026-09-11-6353.40' or
    // '332073'), to find the real one.
    var doneMapD = getProp_(PROP_KEY_INVOICE_DONE);
    var aptIdsMapD = getProp_(PROP_KEY_INVOICE_APT_IDS);
    var seenMapD = getProp_(PROP_KEY_INVOICE_SEEN);
    var hits = [];
    Object.keys(doneMapD).forEach(function(k) {
      if (k.indexOf('6353.40') >= 0 || k.indexOf('KariRamsey') >= 0 || k.indexOf('kariramsey') >= 0) {
        hits.push({ key: k, done: doneMapD[k], aptIds: aptIdsMapD[k] || null, seen: seenMapD[k] || null });
      }
    });
    Object.keys(aptIdsMapD).forEach(function(k) {
      if ((aptIdsMapD[k]+'').indexOf('332073') >= 0 && hits.every(function(h){return h.key!==k;})) {
        hits.push({ key: k, done: doneMapD[k] || false, aptIds: aptIdsMapD[k], seen: seenMapD[k] || null });
      }
    });
    return jsonResponse_({ ok: true, hits: hits });
  }

  if (action === 'compareKariRamseyCustomerIds0911') {
    // customerName came back blank for 332326, but the booking-list view
    // shows "Kari Ramsey / Booking" — so the label is coming from a linked
    // CUSTOMER record (customerType='existing' + customerId), not the
    // booking's own customerName field. Need to know whether 332073 (her
    // Booking.com stay) and 332326 (this Direct stay) share the SAME
    // customerId before touching anything — if shared, renaming the
    // customer record would wrongly relabel 332073 too.
    var unit0911cmp = getApartmenteryUnitForRoom('210');
    var s332073 = _getApartmenteryBookingEditFormState_(unit0911cmp.branchId, unit0911cmp.unitId, '332073');
    var s332326 = _getApartmenteryBookingEditFormState_(unit0911cmp.branchId, unit0911cmp.unitId, '332326');
    return jsonResponse_({ ok: true,
      b332073: { customerType: s332073.customerType, customerId: s332073.customerId, customerName: s332073.customerName },
      b332326: { customerType: s332326.customerType, customerId: s332326.customerId, customerName: s332326.customerName },
      sameCustomer: s332073.customerId === s332326.customerId && !!s332073.customerId
    });
  }

  if (action === 'checkKariRamseyDirectBookingName0911') {
    // Read-only check: what does booking 332326's customerName actually say
    // right now? Confirm before changing anything.
    var unit0911c = getApartmenteryUnitForRoom('210');
    var state0911c = _getApartmenteryBookingEditFormState_(unit0911c.branchId, unit0911c.unitId, '332326');
    return jsonResponse_({ ok: true, bookingId: '332326', customerName: state0911c.customerName,
      startDate: state0911c.startDate, endDate: state0911c.endDate });
  }

  if (action === 'fixKariRamseyDirectBookingName0911') {
    // Fixes booking 332326's customerName to follow the existing "Guest /
    // Channel" convention — should read "Kari Ramsey / Direct" since Sheet1
    // has this stay's Channel as 'Direct', not '/ Booking' (that label
    // belongs to her separate, earlier Booking.com stay, booking 332073).
    var unit0911 = getApartmenteryUnitForRoom('210');
    var result0911 = updateApartmenteryBookingCustomerName(unit0911.branchId, unit0911.unitId, '332326', 'Kari Ramsey / Direct');
    return jsonResponse_(result0911);
  }

  if (action === 'fixKariRamseyWrongInvoice0911') {
    // One-off: Kari Ramsey's PayPal invoice got auto-created against the
    // WRONG Apartmentery booking (332073, her earlier settled Sep1-15 stay)
    // instead of the correct one (332326, the Sep15-30 Direct/PayPal stay)
    // — this happened before Nathan's disambiguation fix (commit d469514)
    // landed. That fix prevents it going forward, but this invoiceKey is
    // still marked done and still points at the wrong aptBookingId/
    // invoiceId, so a retry would just skip it as "already done" instead of
    // creating a correct one. Clears both invoice_done_v1 and
    // invoice_apt_ids_v1 for this key. Does NOT touch Apartmentery itself —
    // there's no invoice-delete API here (deleteApartmenteryBooking_ only
    // works on never-invoiced bookings), so the wrong invoice on 332073
    // must be voided manually via the Apartmentery UI first. Safe to
    // re-run.
    var invoiceKey0911 = 'SCB-2026-09-11-6353.40#PP-20260902-KariRamsey';
    var doneMap0911 = getProp_(PROP_KEY_INVOICE_DONE);
    var wasDone0911 = !!doneMap0911[invoiceKey0911];
    delete doneMap0911[invoiceKey0911];
    setProp_(PROP_KEY_INVOICE_DONE, doneMap0911);
    var aptIdsMap0911 = getProp_(PROP_KEY_INVOICE_APT_IDS);
    var oldAptIds0911 = aptIdsMap0911[invoiceKey0911] || '(none)';
    delete aptIdsMap0911[invoiceKey0911];
    setProp_(PROP_KEY_INVOICE_APT_IDS, aptIdsMap0911);
    return jsonResponse_({ ok: true, invoiceKey: invoiceKey0911, wasDone: wasDone0911, oldAptIds: oldAptIds0911,
      note: 'Cleared. Next autoCreateApartmenteryInvoicesAndReceipts() run will create a fresh invoice against the correct booking (332326) — but only AFTER the wrong invoice on 332073 is voided manually on Apartmentery, or you will end up with two invoices for the same guest.' });
  }

  if (action === 'getData') {
    return jsonResponse_(getDashboardData());
  }

  if (action === 'getRevenueDashboard') {
    return jsonResponse_({ ok: true, ledger: getRevenueLedger_() });
  }

  if (action === 'getRoomStatus') {
    return jsonResponse_(getRoomStatus_());
  }

  if (action === 'getAllDocs') {
    return jsonResponse_(getAllDocs_());
  }

  if (action === 'debugScanDocsFolder') {
    return jsonResponse_(debugScanDocsFolder_());
  }

  if (action === 'debugMigrateStrayFiles') {
    return jsonResponse_(migrateStrayRootFiles_());
  }

  if (action === 'setBookingDone') {
    const id   = e.parameter.id   || '';
    const done = e.parameter.done === 'true';
    setBookingDone(id, done);
    triggerStyleSheet1_();
    invalidateDashboardCache_();
    return jsonResponse_({ ok: true });
  }

  if (action === 'setInvoiceDone') {
    const id   = e.parameter.id   || '';
    const done = e.parameter.done === 'true';
    setInvoiceDone(id, done);
    triggerStyleSheet1_();
    invalidateDashboardCache_();
    return jsonResponse_({ ok: true });
  }

  if (action === 'setNote') {
    DEFER_SLOW_WORK_ = true;
    const id   = e.parameter.id   || '';
    const note = e.parameter.note || '';
    // setBookingNote() already calls triggerStyleSheet1_() on success — a second
    // call here doubled the (blocking, ScriptLock-guarded) styleSheet1 POST and
    // pushed setNote past the admin proxy's ~22s timeout.
    const result = setBookingNote(id, note);
    invalidateDashboardCache_();
    return jsonResponse_(result);
  }

  if (action === 'cancelBooking') {
    DEFER_SLOW_WORK_ = true;
    const id = e.parameter.id || '';
    const result = cancelBooking_(id);
    invalidateDashboardCache_();
    return jsonResponse_(result);
  }

  // Read-only against Apartmentery (see getExistingApartmenteryInvoiceId_) —
  // exposed as a GET action so it can be triggered from a plain URL on
  // mobile, without opening the Apps Script editor. Defaults to a small
  // batch (15) so a single tap finishes well inside Safari's mobile
  // connection timeout (~60s) instead of the uncapped ~5 min budget —
  // 2026-07-30, Nathan's phone got "server stopped responding" without
  // this cap. Pass ?limit= to override; call again to keep going, using
  // the returned "remaining" count to know when you're done.
  if (action === 'backfillApartmenteryInvoiceIds') {
    const limit = e.parameter.limit ? parseInt(e.parameter.limit, 10) : 15;
    return jsonResponse_(backfillApartmenteryInvoiceIds(limit));
  }

  // WRITES to Apartmentery — creates real invoices/receipts for every
  // eligible Payout_Income_Log row not yet marked invoice_done_v1 (not
  // just the one row someone had in mind when tapping the link). Added
  // 2026-09-09 so Nathan doesn't have to wait for the hourly
  // runApartmenteryAutomation trigger after a manual Payout_Income_Log
  // backfill (e.g. HM82WNZE55 2nd Resolution Payout leg). Safe to re-run —
  // already-done invoiceKeys are skipped (see getInvoiceToCreate_'s
  // doneMap check) — but every tap is a real external write, so this is
  // intentionally NOT linked from anywhere automatic; only call it when
  // you mean to.
  if (action === 'runAutoCreateInvoices') {
    return jsonResponse_(autoCreateApartmenteryInvoicesAndReceipts());
  }

  // Fully read-only — doesn't touch Apartmentery at all, only cross-references
  // invoice_apt_ids_v1 against the sheet — so no batching/limit needed like
  // backfillApartmenteryInvoiceIds above.
  if (action === 'auditInvoiceApartmenteryIdsForDuplicates') {
    return jsonResponse_(auditInvoiceApartmenteryIdsForDuplicates());
  }

  // Also fully read/write-local-only (no Apartmentery calls) — safe to
  // trigger from mobile the same way.
  if (action === 'clearAmbiguousInvoiceApartmenteryIds') {
    return jsonResponse_(clearAmbiguousInvoiceApartmenteryIds());
  }

  // One-off diagnostic (2026-07-30) for building amount-based matching on
  // multi-invoice bookings — see debugFetchInvoiceListHtml_ for why.
  // One-off diagnostic (2026-09-03) for two Apartmentery sync errors —
  // see DiagnoseSyncErrors20260903.gs for full explanation. Phone-friendly:
  // returns { ok, log: [...] } instead of writing to Logger.
  if (action === 'diagnoseSyncErrors20260903') {
    return jsonResponse_(diagnoseSyncErrors20260903());
  }

  if (action === 'debugInvoiceListHtml') {
    const room = e.parameter.room || '';
    const bookingId = e.parameter.bookingId || '';
    const unit = getApartmenteryUnitForRoom(room);
    if (!unit) return jsonResponse_({ error: 'unknown room: ' + room });
    return jsonResponse_(debugFetchInvoiceListHtml_(unit.branchId, unit.unitId, bookingId));
  }

  // Read-only against Apartmentery — one fetch per unique bookingId
  // (the booking's actual edit form, not the calendar view — see
  // auditApartmenteryCheckoutDrift_'s comment for why that distinction
  // matters). Same mobile-timeout batching as backfillApartmenteryInvoiceIds:
  // pass ?limit= to override the default, call again using the returned
  // "remaining" count to know when you're done.
  if (action === 'auditApartmenteryCheckoutDrift') {
    const limit = e.parameter.limit ? parseInt(e.parameter.limit, 10) : 40;
    return jsonResponse_(Object.assign({ ok: true }, auditApartmenteryCheckoutDrift_(limit)));
  }

  // Manually re-triggers syncApartmenteryCheckoutDate_ for ONE resId using
  // Sheet1's current checkin/checkout — for cases where Sheet1 is already
  // correct but the push to apartmentery never landed (e.g. it kept
  // failing on a phantom-day collision before the dodge fix existed) and
  // there's nothing left to "change" to re-trigger updateCheckoutDate_'s
  // normal save-in-the-UI path (it no-ops when newCheckout === current
  // Sheet1 value). ?resId=... required. Goes through the same
  // collision-safe / phantom-dodge path as every other checkout push.
  if (action === 'forceResyncApartmenteryCheckout') {
    const resId = String(e.parameter.resId || '').trim();
    if (!resId) return jsonResponse_({ ok: false, error: 'Missing resId' });
    const ss = SpreadsheetApp.openById(SOURCE_SHEET_ID);
    const src = ss.getSheetByName('Sheet1');
    const data = src.getDataRange().getValues();
    const header = data[0];
    const idx = indexMap_(header, ['ResId', 'เลขห้อง', 'ชื่อแขก', 'เช็คอิน', 'เช็คเอาท์']);
    let rowFound = null;
    for (let i = 1; i < data.length; i++) {
      if (String(data[i][idx.ResId] || '').trim() === resId) {
        rowFound = data[i];
        break;
      }
    }
    if (!rowFound) return jsonResponse_({ ok: false, error: `resId ${resId} not found in Sheet1` });
    const room = String(rowFound[idx['เลขห้อง']] || '').trim();
    const guest = String(rowFound[idx['ชื่อแขก']] || '').trim();
    const checkin = formatCellDate_(rowFound[idx['เช็คอิน']]);
    const checkout = formatCellDate_(rowFound[idx['เช็คเอาท์']]);
    const syncResult = syncApartmenteryCheckoutDate_(resId, room, guest, checkin, checkout);
    return jsonResponse_(Object.assign({ ok: true, resId, room, guest, checkin, checkout }, syncResult));
  }

  // Diagnostic: shows exactly which Sheet1 rows are being treated as
  // "phantom" cancelled-before-arrival days for a room — i.e. the full
  // resId/guest/date behind each entry _getCancelledPhantomDatesForRoom_
  // would return, not just the bare date. Built after
  // forceResyncApartmenteryCheckout dodged Hasan Workman's extension all
  // the way to 15 Aug instead of the expected 23 Aug (only Jerry
  // Ritschard's 24 Aug phantom was known about) — need to see what's
  // actually sitting at the earlier date before deciding what to do
  // about it. ?room=203 (bare room number or the full "203 Allure" label
  // both work, matched via roomNum_).
  if (action === 'listCancelledPhantomRowsForRoom') {
    const targetRoom = roomNum_(String(e.parameter.room || '').trim());
    if (!targetRoom) return jsonResponse_({ ok: false, error: 'Missing or unparseable ?room=' });
    const ss = SpreadsheetApp.openById(SOURCE_SHEET_ID);
    const src = ss.getSheetByName('Sheet1');
    const data = src.getDataRange().getValues();
    const header = data[0];
    const idx = indexMap_(header, ['ResId', 'เลขห้อง', 'ชื่อแขก', 'เช็คอิน', 'เช็คเอาท์', APARTMENTERY_BOOKING_ID_COL_HEADER]);
    const rows = [];
    for (let i = 1; i < data.length; i++) {
      const room = String(data[i][idx['เลขห้อง']] || '').trim();
      if (!/ยกเลิก|cancel/i.test(room)) continue;
      if (roomNum_(room) !== targetRoom) continue;
      const ci = idx['เช็คอิน'] >= 0 ? formatCellDate_(data[i][idx['เช็คอิน']]) : '';
      const co = idx['เช็คเอาท์'] >= 0 ? formatCellDate_(data[i][idx['เช็คเอาท์']]) : '';
      rows.push({
        resId: String(data[i][idx.ResId] || '').trim(),
        guest: idx['ชื่อแขก'] >= 0 ? String(data[i][idx['ชื่อแขก']] || '').trim() : '',
        room: room,
        checkin: ci,
        checkout: co,
        isPhantom: !!(ci && co && ci === co), // this is the only shape _getCancelledPhantomDatesForRoom_/the dodge helper actually treats as blocking
        bookingId: idx[APARTMENTERY_BOOKING_ID_COL_HEADER] >= 0 ? String(data[i][idx[APARTMENTERY_BOOKING_ID_COL_HEADER]] || '').trim() : ''
      });
    }
    return jsonResponse_({ ok: true, room: targetRoom, cancelledRows: rows });
  }

  // Writes to Apartmentery (via the same collision-safe
  // updateApartmenteryBookingEndDateForRoom the live pencil-edit path
  // uses) — call auditApartmenteryCheckoutDrift first to see what this
  // would change before triggering it. Same ?limit= batching as above.
  if (action === 'fixApartmenteryCheckoutDrift') {
    const limit = e.parameter.limit ? parseInt(e.parameter.limit, 10) : 40;
    return jsonResponse_(Object.assign({ ok: true }, fixApartmenteryCheckoutDrift_(limit)));
  }

  // Read-only diagnostic — same resolution logic as backfillApartmenteryInvoiceIds
  // but never writes anything, reports a specific reason per stuck invoiceKey.
  if (action === 'reportStuckApartmenteryInvoices') {
    const limit = e.parameter.limit ? parseInt(e.parameter.limit, 10) : 0;
    return jsonResponse_(reportStuckApartmenteryInvoices(limit));
  }

  // Read-only live scan (GET only against Apartmentery) for the real
  // duplicate-invoice bug — see scanForDuplicateAmountInvoicesLive doc
  // comment in ApartmenteryAutomation.gs. Capped like backfill/report above
  // to stay inside mobile Safari's connection timeout; pass ?limit= to
  // override, call again with no params change to keep going (order isn't
  // guaranteed stable between calls since it iterates a JS object's keys,
  // so for a full sweep prefer one uncapped run from the Apps Script editor).
  if (action === 'scanForDuplicateAmountInvoicesLive') {
    const limit = e.parameter.limit ? parseInt(e.parameter.limit, 10) : 20;
    return jsonResponse_(scanForDuplicateAmountInvoicesLive(limit));
  }

  // One-off (2026-08-20) — see FixDuplicateInvoiceKirillBogdanov20260820.gs
  // for full context. Repoints invoice_apt_ids_v1 only; does not touch
  // Apartmentery. Safe to call more than once.
  if (action === 'fixDuplicateInvoiceKirillBogdanov20260820') {
    return jsonResponse_(fixDuplicateInvoiceKirillBogdanov20260820());
  }

  if (action === 'findBooking331831Diag0915') {
    // Tap-to-run mobile link for findBooking331831Location20260915()
    // (FindBooking331831Location20260915.gs) — same read-only scan, just
    // returns JSON instead of Logger output so it's readable from a phone
    // browser with no Apps Script editor UI involved. GET only, no writes.
    var results0915 = [];
    var found0915 = false;
    Object.keys(ROOM_TO_UNIT_ID).forEach(function (roomNum) {
      var unitId = ROOM_TO_UNIT_ID[roomNum];
      var path = '/user/branch/' + APARTMENTERY_BRANCH_ID + '/unit/' + unitId + '/booking/331831/edit';
      var response;
      try {
        response = _apartmenteryFetch_(path, { method: 'get' });
      } catch (err) {
        results0915.push({ room: roomNum, unitId: unitId, error: String(err.message || err) });
        return;
      }
      var code = response.getResponseCode();
      if (code === 200) {
        found0915 = true;
        var html = response.getContentText();
        results0915.push({
          room: roomNum, unitId: unitId, httpCode: code,
          customerName: _extractInputValue_(html, 'customerName'),
          startDate: _extractInputValue_(html, 'startDate'),
          endDate: _extractInputValue_(html, 'endDate')
        });
      } else {
        results0915.push({ room: roomNum, unitId: unitId, httpCode: code });
      }
    });
    return jsonResponse_({ ok: true, bookingId: '331831', found: found0915, results: results0915 });
  }

  // Default: serve HTML webapp
  const template = HtmlService.createTemplateFromFile('Index');
  return template.evaluate()
    .setTitle('The Loft — Booking & Invoice To-Do')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

function jsonResponse_(data) {
  const output = ContentService.createTextOutput(JSON.stringify(data))
    .setMimeType(ContentService.MimeType.JSON);
  return output;
}

/* ============================================================
 *  Data loading
 * ============================================================ */
/**
 * Fills in apartmenteryBookingId on invoice items that don't already have
 * one from invoice_apt_ids_v1 (i.e. invoices created before that map
 * existed, or not yet backfilled by backfillApartmenteryInvoiceIds()).
 *
 * Matches each invoice to its booking the same way
 * autoCreateApartmenteryInvoicesAndReceipts does (matchKeys + name guard),
 * then reuses that booking's OWN "Apartmentery Booking ID" column value —
 * which is written the moment the booking itself is created in Apartmentery,
 * independent of whether an invoice/invoiceId has ever been recorded for it.
 * This lets the-loft-admin fall back to linking the 🧾/NET button straight to
 * the booking page (same URL as the guest-name link) instead of showing no
 * link at all, with zero extra Apartmentery HTTP calls — Nathan asked
 * 2026-07-30 why this couldn't be "simple like the booking link", and this
 * is that: no scrape needed for the fallback, only for the exact deep link.
 */
function fillInvoiceApartmenteryBookingIdsFallback_(bookingItems, invoiceItems) {
  const keyToAptBookingId = {};
  bookingItems.forEach(b => {
    if (!b.apartmenteryBookingId) return;
    (b.matchKeys || []).forEach(k => {
      if (!keyToAptBookingId[k]) keyToAptBookingId[k] = { aptBookingId: b.apartmenteryBookingId, guest: b.guest, aliases: b.guestAliases || [] };
    });
  });
  invoiceItems.forEach(inv => {
    if (inv.apartmenteryBookingId) return; // already persisted for real via invoice_apt_ids_v1
    for (const k of (inv.matchKeys || [])) {
      const candidate = keyToAptBookingId[k];
      if (!candidate) continue;
      if (!_guestMatchesCandidate_(inv.guest, candidate)) {
        continue;
      }
      inv.apartmenteryBookingId = candidate.aptBookingId;
      break;
    }
  });
  return invoiceItems;
}

/* ============================================================
 *  Dashboard (booking/invoice todo list) — reads Sheet1 + Script
 *  Properties on every load with no caching, unlike getRoomStatus_.
 *  Same class of problem: this only gets slower as Sheet1 grows, and on
 *  a slow/cold GAS run this is exactly what was timing out the Booking
 *  tab in the-loft-admin (api/gas-proxy.js). Short cache, invalidated by
 *  every mutating action below (setBookingDone, setInvoiceDone, setNote,
 *  cancelBooking) so marking something done still reflects immediately.
 * ============================================================ */
function getDashboardData() {
  const cache = CacheService.getScriptCache();
  const cacheKey = 'dashboardData_v1';
  const cached = cache.get(cacheKey);
  if (cached) return JSON.parse(cached);

  const ss = SpreadsheetApp.openById(SOURCE_SHEET_ID);
  const todayStr = formatDateYMD_(new Date());
  const booking = getBookingToAdd_(ss, todayStr);
  const invoice = fillInvoiceApartmenteryBookingIdsFallback_(booking, getInvoiceToCreate_(ss, todayStr));
  const result = {
    today: todayStr,
    booking: booking,
    invoice: invoice,
    pendingMatch: getPendingMatchPayouts_(ss),
  };
  try {
    cache.put(cacheKey, JSON.stringify(result), 20);
  } catch (e) {
    // Response too large for CacheService (100KB/key) — fine, just skip caching.
  }
  return result;
}

function invalidateDashboardCache_() {
  try { CacheService.getScriptCache().remove('dashboardData_v1'); } catch (e) { /* best-effort */ }
}

/* ============================================================
 *  Revenue dashboard (the-loft-admin "สรุปรายรับ" tab) — reads the
 *  Bank_Ledger tab of the SAME spreadsheet (SOURCE_SHEET_ID ===
 *  payout-income-log's MASTER_SHEET_ID). Bank_Ledger is built by
 *  payout-income-log's rebuildBankLedger()/buildDashboardTab(), but any
 *  script with access to the spreadsheet can read it — no cross-project
 *  call needed. Each row: date, ota (raw "SCB" — real OTA attribution is
 *  parsed client-side from `status`, e.g. "✅ Matched - Airbnb payout"),
 *  bookingId, guest, room, checkin, checkout, nights, gross, commission,
 *  net, status. Defensive: returns an empty ledger (not an error) if the
 *  tab doesn't exist yet or is empty, since that's a legitimate "no data
 *  synced yet" state, not a bug.
 * ============================================================ */
function getRevenueLedger_() {
  const ss = SpreadsheetApp.openById(SOURCE_SHEET_ID);
  const sheetL = ss.getSheetByName('Bank_Ledger');
  if (!sheetL || sheetL.getLastRow() < 2) return [];

  const dataL = sheetL.getDataRange().getValues();

  // Bank_Ledger sometimes has the SAME Booking ID (SCB reference) appear on
  // several rows: one row per guest in a multi-guest batch settlement PLUS
  // one combined row (Conf. Code / guest / room comma-joined) whose net
  // already equals the sum of the individual rows — rebuildBankLedger()'s
  // sub-row filter (notes starting with '↳') doesn't catch these because
  // the per-guest rows here are written with a full '✅ Matched - ...'
  // status/note, not '↳'. Naively de-duping to "first row wins" (as this
  // function used to) silently kept a single guest's partial amount and
  // discarded the rest — undercounting every batch payout. Fix: group by
  // Booking ID, and when a group has a combined (comma-joined Conf. Code)
  // row, keep only that one; otherwise keep the group as-is.
  const groups = {};
  const order = [];
  for (let i = 1; i < dataL.length; i++) {
    const row = dataL[i];
    const bid = String(row[2] || '').trim();
    if (!bid) continue;
    if (!groups[bid]) { groups[bid] = []; order.push(bid); }
    groups[bid].push(row);
  }

  const ledger = [];
  order.forEach(bid => {
    const grp = groups[bid];
    let rowsToKeep = grp;
    if (grp.length > 1) {
      const combined = grp.filter(r => String(r[3] || '').indexOf(',') >= 0);
      if (combined.length === 1) rowsToKeep = combined;
      // if there's no single unambiguous combined row, fall back to keeping
      // every row in the group rather than guessing — better to overcount
      // a rare edge case visibly than silently drop money.
    }
    rowsToKeep.forEach(row => {
      ledger.push({
        date: formatCellDate_(row[0]), ota: String(row[1] || ''), bookingId: bid,
        guest: String(row[4] || ''), room: String(row[5] || ''),
        checkin: formatCellDate_(row[6]), checkout: formatCellDate_(row[7]),
        nights: parseInt(row[8]) || 0,
        gross: parseFloat(String(row[9]).replace(/,/g, '')) || 0,
        commission: parseFloat(String(row[10]).replace(/,/g, '')) || 0,
        net: parseFloat(String(row[11]).replace(/,/g, '')) || 0,
        status: String(row[12] || ''),
        conf: String(row[3] || ''), note: String(row[13] || ''),
      });
    });
  });
  return ledger;
}

/* ============================================================
 *  Pending-match payouts — bank/OTA amounts already received but
 *  not yet reconciled to a booking (status not in
 *  PAYOUT_STATUSES_FOR_INVOICE and not marked ✅). Previously these
 *  only appeared in the Bank_Ledger sheet tab, invisible from the
 *  admin dashboard — money could arrive and go unnoticed unless the
 *  sheet was opened directly.
 * ============================================================ */
function getPendingMatchPayouts_(ss) {
  const src = ss.getSheetByName(SRC_PAYOUT_SHEET);
  if (!src) throw new Error('ไม่พบชีต: ' + SRC_PAYOUT_SHEET);

  const data = src.getDataRange().getValues();
  const header = data[0];
  const rows = data.slice(1).filter(r => r.join('').trim() !== '');

  const idx = indexMap_(header, [
    'วันที่ตรวจพบ', 'OTA', 'Booking ID', 'Conf. Code', 'ชื่อแขก', 'ห้อง',
    'เช็คอิน', 'เช็คเอาท์', 'ยอดรวม (THB)', 'NET (THB)', 'สถานะ', 'หมายเหตุ',
  ]);

  const out = rows.filter(r => {
    const ota    = String(r[idx.OTA] || '').trim();
    const notes  = String(r[idx.หมายเหตุ] || '').trim();
    const status = String(r[idx.สถานะ] || '').trim();
    const bid    = String(r[idx['Booking ID']] || '').trim();
    if (!ota) return false;
    if (/^\d/.test(ota) || bid === 'THB') return false;   // summary/footer rows
    if (notes.startsWith('↳')) return false;               // matched sub-rows
    if (status.startsWith('✅')) return false;              // already matched
    if (status.startsWith('ยกเลิก')) return false;          // cancelled — not owed, not pending
    // 'โอนแล้ว (PayPal→SCB)' marks a PayPal source row that matchSCBtoPayPal()
    // has already folded into a '↳'/summary SCB row pair elsewhere in the
    // sheet (see payout-income-log's PayPalDirectBooking.gs) — it's done,
    // just not via the ✅ prefix the other OTAs use, so it isn't caught by
    // the status.startsWith('✅') check above. Excluded here explicitly
    // rather than by adding it to PAYOUT_STATUSES_FOR_INVOICE below: that
    // array also drives which rows getInvoiceToCreate_() treats as
    // invoice-ready, and this row's NET is the PayPal *gross* amount
    // (pre-fee) — invoicing off it directly would bill the wrong amount.
    // The correct net-after-fee amount only exists on the summary row,
    // which already qualifies via '✅ Matched - PayPal direct booking'.
    // Found 2026-09-11 (Kari Ramsey / Florian Lintner stuck in Pending
    // Match indefinitely post-match, despite the summary row already ✅).
    if (status === 'โอนแล้ว (PayPal→SCB)') return false;
    if (status.startsWith('ซ้ำ')) return false;   // duplicate PayPal row retired by matchSCBtoPayPal()
    if (PAYOUT_STATUSES_FOR_INVOICE.includes(status)) return false; // already matched
    return true;
  }).map(r => ({
    ota: String(r[idx.OTA] || ''),
    guest: String(r[idx.ชื่อแขก] || ''),
    room: String(r[idx.ห้อง] || ''),
    detectedDate: formatCellDate_(r[idx['วันที่ตรวจพบ']]),
    checkin: formatCellDate_(r[idx.เช็คอิน]),
    checkout: formatCellDate_(r[idx.เช็คเอาท์]),
    net: r[idx['NET (THB)']] || r[idx['ยอดรวม (THB)']] || '',
    status: String(r[idx.สถานะ] || '') || 'รอ match',
    note: String(r[idx.หมายเหตุ] || ''),
  }));

  out.sort((a, b) => (a.detectedDate < b.detectedDate ? 1 : -1));
  return out;
}

function getBookingToAdd_(ss, todayStr) {
  const src = ss.getSheetByName(SRC_BOOKING_SHEET);
  if (!src) throw new Error('ไม่พบชีต: ' + SRC_BOOKING_SHEET);

  const data = src.getDataRange().getValues();
  const header = data[0];
  const rows = data.slice(1).filter(r => r.join('').trim() !== '');

  const idx = indexMap_(header, ['เลขห้อง', 'ชื่อแขก', 'เช็คอิน', 'เช็คเอาท์', 'Channel', 'ResId', 'Note', 'Apartmentery Booking ID', 'Adults', 'Children', 'Guests']);

  const doneMap = getProp_(PROP_KEY_BOOKING_DONE);
  const aliasMap = getProp_(PROP_KEY_GUEST_ALIASES);
  const seenMap = getProp_(PROP_KEY_BOOKING_SEEN);
  let seenChanged = false;

  const out = rows.map(r => {
    const resId   = String(r[idx.ResId] || '').trim();
    const guest   = String(r[idx['ชื่อแขก']] || '').trim();
    const checkin = formatCellDate_(r[idx['เช็คอิน']]);
    const room    = String(r[idx['เลขห้อง']] || '').trim();
    const channel = String(r[idx.Channel] || '').trim();

    let firstSeen = seenMap[resId];
    let isNewToday = false;
    if (!firstSeen) {
      firstSeen = todayStr; seenMap[resId] = todayStr;
      seenChanged = true; isNewToday = true;
    }

    const gc = guestCountsFromRow_(r, idx);
    return {
      resId, room, guest, checkin,
      checkout: formatCellDate_(r[idx['เช็คเอาท์']]),
      channel,
      adults: gc.adults, children: gc.children, guests: gc.guests,
      note: String(r[idx.Note] || ''),
      firstSeen, isNewToday,
      done: !!doneMap[resId],
      guestAliases: aliasMap[resId] || [],
      matchKeys: makeMatchKeys_(guest, checkin, room)
        .concat([].concat(...(aliasMap[resId] || []).map(a => makeMatchKeys_(a, checkin, room)))),
      apartmenteryBookingId: String(r[idx['Apartmentery Booking ID']] || '').trim(),
    };
  });

  if (seenChanged) setProp_(PROP_KEY_BOOKING_SEEN, seenMap);

  // Dedupe bookings that are the same stay parsed twice under different resIds
  // (e.g. guest name parsed as "Sol Galmes Pons" vs "Galmes Pons, Sol" → two different resIds,
  // same room + same checkin + same checkout). Keep the one with the earlier firstSeen
  // (i.e. detected first), or alphabetically-first resId as a tiebreaker.
  const dedupMap = {};
  out.forEach(b => {
    const dupKey = roomNum_(b.room) + '|' + b.checkin + '|' + b.checkout;
    const existing = dedupMap[dupKey];
    if (!existing) {
      dedupMap[dupKey] = b;
    } else if (b.firstSeen < existing.firstSeen || (b.firstSeen === existing.firstSeen && b.resId < existing.resId)) {
      dedupMap[dupKey] = b;
    }
  });
  const deduped = Object.values(dedupMap);

  deduped.reverse();
  return deduped;
}

function getInvoiceToCreate_(ss, todayStr) {
  const src = ss.getSheetByName(SRC_PAYOUT_SHEET);
  if (!src) throw new Error('ไม่พบชีต: ' + SRC_PAYOUT_SHEET);

  // Build a lookup index of all bookings (name parts → list of {room, checkin}) from Sheet1.
  // Used to resolve the REAL room of each guest in a multi-room invoice payout, since the
  // "ห้อง" field in Payout_Income_Log only ever stores the combined room list (e.g. "108, 204, 300")
  // for every guest in the payout, with no indication of who stayed in which room.
  const bookingIndex_ = buildBookingLookupIndex_(ss);

  const data = src.getDataRange().getValues();
  const header = data[0];
  const rows = data.slice(1).filter(r => r.join('').trim() !== '');

  const idx = indexMap_(header, [
    'วันที่ตรวจพบ', 'OTA', 'Booking ID', 'Conf. Code', 'ชื่อแขก', 'ห้อง',
    'เช็คอิน', 'เช็คเอาท์', 'คืน', 'ยอดรวม (THB)', 'Commission (THB)', 'NET (THB)', 'สถานะ', 'หมายเหตุ',
  ]);

  const matchedConfCodes = new Set();
  rows.forEach(r => {
    const status = String(r[idx.สถานะ] || '').trim();
    if (status.includes('Matched')) {
      String(r[idx['Conf. Code']] || '').split(',').forEach(c => matchedConfCodes.add(c.trim()));
    }
  });

  // Build set of bookingIds that have a summary row (Conf. Code contains comma)
  const summaryBookingIds = new Set();
  rows.forEach(r => {
    const confCode  = String(r[idx['Conf. Code']] || '').trim();
    const bookingId = String(r[idx['Booking ID']] || '').trim();
    if (confCode.includes(',') && bookingId) summaryBookingIds.add(bookingId);
  });

  const filtered = rows.filter(r => {
    const status    = String(r[idx.สถานะ] || '').trim();
    const confCode  = String(r[idx['Conf. Code']] || '').trim();
    const note      = String(r[idx.หมายเหตุ] || '').trim();
    const bookingId = String(r[idx['Booking ID']] || '').trim();
    if (note.startsWith('↳')) return false;
    if (!PAYOUT_STATUSES_FOR_INVOICE.includes(status)) return false;
    if (!status.includes('Matched') && matchedConfCodes.has(confCode)) return false;
    // Skip single-conf sub-rows when a multi-conf summary row exists for same bookingId
    if (!confCode.includes(',') && summaryBookingIds.has(bookingId)) return false;
    return true;
  });

  // Build subCiMap: conf code → {ci, co, nights} จาก single-conf rows ที่ถูก filter ออก
  // เพราะ summaryBookingIds (multi-conf total row มีอยู่แล้ว)
  // rows เหล่านี้มี ci/co จริงของแต่ละ guest — ต่างจาก total row ที่ ci/co เป็นของ guest แรก
  const subCiMap = {};
  rows.forEach(r => {
    const conf     = String(r[idx['Conf. Code']] || '').trim();
    const bookingId = String(r[idx['Booking ID']] || '').trim();
    // เฉพาะ single-conf rows ที่เป็นส่วนหนึ่งของ multi-guest payout
    if (!conf || conf.includes(',')) return;
    if (!summaryBookingIds.has(bookingId)) return;
    const ci  = formatCellDate_(r[idx.เช็คอิน]);
    const co  = formatCellDate_(r[idx.เช็คเอาท์]);
    const nts = r[idx.คืน] || '';
    if (ci) subCiMap[conf] = { ci, co, nights: nts };
  });

  const doneMap = getProp_(PROP_KEY_INVOICE_DONE);
  const seenMap = getProp_(PROP_KEY_INVOICE_SEEN);
  const aptIdsMap = getProp_(PROP_KEY_INVOICE_APT_IDS);
  let seenChanged = false;
  const out = [];

  filtered.forEach(r => {
    const bookingId    = String(r[idx['Booking ID']] || '').trim();
    const detectedDate = formatCellDate_(r[idx['วันที่ตรวจพบ']]);
    const room         = String(r[idx.ห้อง] || '');
    const checkin      = formatCellDate_(r[idx.เช็คอิน]);
    const checkout     = formatCellDate_(r[idx.เช็คเอาท์]);
    const nights       = r[idx.คืน] || '';
    const ota          = String(r[idx.OTA] || '');
    const status       = String(r[idx.สถานะ] || '');
    const totalNet     = r[idx['NET (THB)']] || '';
    const rawConfCode  = String(r[idx['Conf. Code']] || '');
    const rawGuestField= String(r[idx.ชื่อแขก] || '');
    const notes        = String(r[idx.หมายเหตุ] || '');

    const firstGuest    = rawGuestField.split(',')[0].trim();
    const firstConfCode = rawConfCode.split(',')[0].trim();

    // parse ทุก "Guest(conf) NET ฿amount" entry จาก notes
    // ทุก case: conf เดียว, conf ต่างกัน, conf ซ้ำ (split payout เช่น Nihel 81.17 + 2638.54)
    // รองรับเครื่องหมายลบทั้งก่อน฿ ("Adjustment -฿22.07") และหลัง฿ ("NET ฿-22.07"
    // ซึ่งเป็นรูปแบบจริงที่ parseAirbnbEmail เขียนลง sheet) — ไม่งั้น sub entry ที่เป็น
    // adjustment ลบจะหายไปจาก parsing เงียบๆ ทำให้ split ไม่ครบ — bug 2026-07-04 Nihel
    const subPattern = /([^|]+?)\(([^)]+)\)\s*(?:Adjustment\s+)?(?:NET\s+)?(-)?\s*฿(-)?([\d,]+\.?\d*)/g;
    const subs = [];
    let m;
    while ((m = subPattern.exec(notes)) !== null) {
      const _conf = m[2].trim();
      const _sub = subCiMap[_conf] || {};
      const _sign = (m[3] === '-' || m[4] === '-') ? -1 : 1;
      subs.push({ guest: m[1].trim(), confCode: _conf, net: _sign * parseFloat(m[5].replace(/,/g,'')), ci: _sub.ci || '', co: _sub.co || '', nights: _sub.nights || '' });
    }

    const entries = subs.length > 0 ? subs : [{ guest: firstGuest, confCode: firstConfCode, net: totalNet }];

    // เมื่อมีหลาย entries (multi-guest ใน 1 payout) และ room field มีหลายห้อง (comma-separated)
    // ห้ามเดาว่า room ตัวที่ i ตรงกับ entry ตัวที่ i ตามลำดับ — พบว่าลำดับใน room field
    // ไม่ได้สัมพันธ์กับลำดับ guest ใน notes เสมอไป (บางครั้งตรง บางครั้งสลับ)
    // วิธีที่แม่นยำกว่า: ค้นหา room จริงของ guest นั้นจาก booking sheet (Sheet1) โดยตรง
    // ด้วยชื่อ + checkin ใกล้เคียง (±3 วัน) ถ้าหาไม่เจอ fallback เป็น roomList ทั้งหมด
    // (กว้างกว่าเดิม แต่ยังดีกว่าเดาผิด)
    const roomList = room.split(',').map(r => r.trim()).filter(Boolean);
    // Channel === 'Direct' in Sheet1 means the stay is paid via PayPal only
    // (confirmed by Nathan 2026-09-11) — use that as a disambiguation signal
    // when a PayPal-sourced invoice has no date to match against and the
    // guest+room maps to more than one stay (see lookupRoomFromIndex_).
    const preferChannel = ota.indexOf('PayPal') >= 0 ? 'Direct' : null;
    function findRoomByName(guestName, entryCi) {
      return lookupRoomFromIndex_(bookingIndex_, guestName, entryCi || '', roomList, preferChannel);
    }

    // Adjustment/Resolution-type entries (e.g. Photography Adjustment) get
    // parsed with guest = 'Guest' — the literal placeholder parseAirbnbEmail
    // writes when a charge has no attributable guest (see payout-income-log's
    // own auto-pick logic, which does the same thing at the source). There's
    // nothing in Sheet1 to name-match 'Guest' against, so name lookup always
    // fails for these. Rather than hardcoding a room per confCode each time
    // this happens, auto-pick the room from another *real* entry already
    // resolved in the same batch — same principle as the source-side fix,
    // reapplied here since this function does its own separate room lookup
    // from the notes text and ignores the ↳ sub-rows entirely.
    let batchRoomCandidate = null;
    if (entries.length > 1) {
      for (let k = 0; k < entries.length; k++) {
        if (entries[k].guest === 'Guest') continue;
        const ci_k = (entries[k].ci) ? entries[k].ci : checkin;
        const found_k = findRoomByName(entries[k].guest || firstGuest, ci_k);
        if (found_k) { batchRoomCandidate = found_k; break; } // {room, checkin, checkout}
      }
    }
    // Always returns {room, checkin, checkout} — checkin/checkout are null
    // when we only know the room (manual override, 'Guest' placeholder, or
    // no Sheet1 match at all), non-null when resolved via findRoomByName so
    // the caller can backfill a blank invoice checkin (see lookupRoomFromIndex_).
    function findRoomForGuest(guestName, entryCi, entryConfCode) {
      if (entryConfCode && MANUAL_INVOICE_ROOM_OVERRIDES[entryConfCode]) {
        return { room: MANUAL_INVOICE_ROOM_OVERRIDES[entryConfCode], checkin: null, checkout: null };
      }
      const found = findRoomByName(guestName, entryCi);
      if (found) return found;
      if (guestName === 'Guest' && batchRoomCandidate) return { room: batchRoomCandidate.room, checkin: null, checkout: null };
      // หาไม่เจอใน Sheet1 (เช่น booking เก่าที่ถูกลบหลัง checkout) —
      // ห้ามคืน room string รวม (เช่น "363, 203") เพราะจะดู "ลิงค์ผิดห้อง"
      // ให้ flag ชัดเจนว่าไม่ทราบห้องแทน เพื่อให้ผู้ใช้ตรวจมือ
      return { room: '⚠️ ไม่ทราบห้อง (' + room + ')', checkin: null, checkout: null };
    }

    // invoiceKey: ถ้ามีหลาย entries และ conf ซ้ำ ใส่ index กำกับ (#0, #1)
    const confCount = {};
    entries.forEach(e => { confCount[e.confCode] = (confCount[e.confCode] || 0) + 1; });
    const confIdx = {};

    entries.forEach((entry, i) => {
      const hasDupeConf = confCount[entry.confCode] > 1;
      const ci2 = confIdx[entry.confCode] = (confIdx[entry.confCode] || 0);
      confIdx[entry.confCode]++;
      const invoiceKey = entries.length > 1
        ? bookingId + '#' + entry.confCode + (hasDupeConf ? '#' + ci2 : '')
        : bookingId;
      let firstSeen = seenMap[invoiceKey];
      let isNewSeen = false;
      if (!firstSeen) {
        firstSeen = todayStr; seenMap[invoiceKey] = todayStr;
        seenChanged = true; isNewSeen = true;
      }
      const entryGuest = entry.guest || firstGuest;
      // ใช้ ci/co/nights ของ entry (จาก sub-row) ถ้ามี ไม่งั้น fallback total row
      const entryCheckin  = (entries.length > 1 && entry.ci)      ? entry.ci      : checkin;
      const entryCheckout = (entries.length > 1 && entry.co)      ? entry.co      : checkout;
      const entryNights   = (entries.length > 1 && entry.nights)  ? entry.nights  : nights;
      // Look up the real room whenever we have >1 possible room to disambiguate
      // (multi-guest payout, see comment above), OR whenever the parsed "ห้อง"
      // field itself is unusable (e.g. literal "?" — parser couldn't read it
      // off the OTA email at all). Previously this fallback only ran for
      // multi-guest split entries, so a single-guest row with room="?" had no
      // way to ever resolve — it just stayed "?" forever, even when a clear
      // name+date match existed in Sheet1 (bug 2026-07-06: 佰顺's non-refundable
      // cancellation payout, conf HMFTY4YTTK, stuck at "ห้อง ?" despite the
      // cancelled booking ABB-e4bdb0e9a1-20260705 being an exact name+date match).
      const roomNeedsLookup = (entries.length > 1 && roomList.length > 1) || !roomNum_(room);
      const lookup = roomNeedsLookup ? findRoomForGuest(entryGuest, entryCheckin, entry.confCode) : { room, checkin: null, checkout: null };
      const entryRoom = lookup.room;
      // Backfill a blank stay date from the matched Sheet1 booking (PayPal
      // direct-booking rows have no dates of their own — see
      // lookupRoomFromIndex_ header comment) so matchKeys below get a real
      // date instead of '', which is what let a resolved room still show
      // "No booking"/never auto-invoice even though Sheet1 had the booking
      // (Kari Ramsey / Florian Lintner, flagged by Nathan 2026-09-11).
      const resolvedCheckin  = entryCheckin  || lookup.checkin  || '';
      const resolvedCheckout = entryCheckout || lookup.checkout || '';
      const aptIdsRaw = aptIdsMap[invoiceKey] || '';
      const aptIdsParts = aptIdsRaw.split(':');
      out.push({
        invoiceKey, bookingId, room: entryRoom,
        guest: entryGuest,
        checkin: resolvedCheckin, checkout: resolvedCheckout, nights: entryNights,
        net: entries.length > 1 ? entry.net : totalNet,
        isSplitFromMulti: entries.length > 1,
        splitIndex: entries.length > 1 ? (i + 1) : null,
        splitTotal: entries.length > 1 ? entries.length : null,
        groupNet: entries.length > 1 ? totalNet : null,
        ota, status, detectedDate,
        detectedToday: detectedDate === todayStr,
        firstSeen, isNewInList: isNewSeen,
        done: !!doneMap[invoiceKey],
        matchKeys: makeMatchKeys_(entryGuest, resolvedCheckin, entryRoom),
        apartmenteryBookingId: aptIdsParts[0] || '',
        apartmenteryInvoiceId: aptIdsParts[1] || '',
      });
    });
  });

  if (seenChanged) setProp_(PROP_KEY_INVOICE_SEEN, seenMap);
  out.sort((a, b) => {
    if (a.detectedDate !== b.detectedDate) return a.detectedDate < b.detectedDate ? 1 : -1;
    return a.guest < b.guest ? -1 : 1;
  });
  return out;
}

/* ============================================================
 *  Room status — full Sheet1 dump for Check-in/Out PMS view
 *  (ไม่ filter/dedupe เหมือน getBookingToAdd_ เพราะ tab นี้ต้องเห็นทุก
 *   stay ที่ checked-in อยู่ หรือกำลังจะเข้า ไม่ใช่แค่ booking ที่ยังไม่ add invoice)
 * ============================================================ */
function getRoomStatus_() {
  // Cache the whole response — this used to open the spreadsheet TWICE
  // (once here, once inside getCheckStatusMap_) and read two full sheets
  // from scratch on every single Calendar/dashboard load, with zero
  // caching. That's the main cause of slow page loads: every tab switch
  // re-paid the full GAS+Sheets round trip. A short cache makes repeat
  // navigation near-instant while staying fresh enough for day-to-day use.
  const cache = CacheService.getScriptCache();
  const cacheKey = 'roomStatus_v1';
  const cached = cache.get(cacheKey);
  if (cached) return JSON.parse(cached);

  const ss = SpreadsheetApp.openById(SOURCE_SHEET_ID);
  const src = ss.getSheetByName(SRC_BOOKING_SHEET);
  if (!src) throw new Error('ไม่พบชีต: ' + SRC_BOOKING_SHEET);

  const data = src.getDataRange().getValues();
  const header = data[0];
  const rows = data.slice(1).filter(r => r.join('').trim() !== '');
  const idx = indexMap_(header, ['เลขห้อง', 'ชื่อแขก', 'เช็คอิน', 'เช็คเอาท์', 'Channel', 'ResId', 'Note', 'Adults', 'Children', 'Guests']);
  const statusMap = getCheckStatusMap_(ss); // reuse the already-open spreadsheet — avoid a 2nd openById

  const stays = rows.map(r => {
    const resId = String(r[idx.ResId] || '').trim();
    const st = statusMap[resId] || {};
    const gc = guestCountsFromRow_(r, idx);
    return {
      adults:       gc.adults,
      children:     gc.children,
      guests:       gc.guests,
      room:         String(r[idx['เลขห้อง']] || '').trim(),
      guest:        String(r[idx['ชื่อแขก']] || '').trim(),
      checkin:      formatCellDate_(r[idx['เช็คอิน']]),
      checkout:     formatCellDate_(r[idx['เช็คเอาท์']]),
      channel:      String(r[idx.Channel] || '').trim(),
      resId:        resId,
      note:         String(r[idx.Note] || '').trim(),
      checkedInAt:  st.checkedInAt || '',
      checkedOutAt: st.checkedOutAt || '',
    };
  }).filter(s => s.checkin && s.checkout);

  const result = { today: formatDateYMD_(new Date()), stays };
  try {
    // 20s TTL: long enough to absorb repeat tab-switches/re-mounts, short
    // enough that a check-in/move/cancel is reflected almost immediately.
    cache.put(cacheKey, JSON.stringify(result), 20);
  } catch (e) {
    // Response too large for CacheService (100KB/key) — fine, just skip caching.
  }
  return result;
}

/* ============================================================
 *  Booking lookup index — resolves real room for multi-room invoices
 * ------------------------------------------------------------
 *  Payout_Income_Log stores one combined "ห้อง" field (e.g. "108, 204, 300")
 *  for ALL guests in a multi-room payout — there's no per-guest room data there.
 *  To resolve which guest stayed in which room, we look up the REAL booking
 *  record from Sheet1 by name + checkin proximity, restricted to rooms that
 *  are actually listed in this invoice's room field (extra safety net).
 * ============================================================ */
function buildBookingLookupIndex_(ss) {
  const src = ss.getSheetByName(SRC_BOOKING_SHEET);
  if (!src) return {};
  const data = src.getDataRange().getValues();
  const header = data[0];
  const rows = data.slice(1).filter(r => r.join('').trim() !== '');
  const idx = indexMap_(header, ['เลขห้อง', 'ชื่อแขก', 'เช็คอิน', 'เช็คเอาท์', 'Channel']);

  const index = {}; // namePart -> [{room, checkin, checkout, channel}]
  rows.forEach(r => {
    const guest = String(r[idx['ชื่อแขก']] || '').trim();
    const room  = String(r[idx['เลขห้อง']] || '').trim();
    const rn    = roomNum_(room);
    const checkin  = formatCellDate_(r[idx['เช็คอิน']]);
    const checkout = formatCellDate_(r[idx['เช็คเอาท์']]);
    const channel  = String(r[idx.Channel] || '').trim();
    if (!rn || !checkin) return;
    allNameParts_(guest).forEach(p => {
      if (!index[p]) index[p] = [];
      index[p].push({ room: rn, checkin, checkout, channel });
    });
  });
  return index;
}

// Returns {room, checkin, checkout} of the best-matching Sheet1 booking, or
// null if none found. Used to be room-only — but PayPal direct-booking rows
// (see getInvoiceToCreate_) have no checkin date of their own (PayPal doesn't
// report stay dates), which left entryCheckin '' even after the room was
// correctly resolved here by name. makeMatchKeys_() bakes checkin into every
// key ('n:name|date', 'cr:date|room'), so an empty date can never intersect
// the booking's real dated keys — the invoice permanently shows "No booking"
// in the-loft-admin and autoCreateApartmenteryInvoicesAndReceipts() skips it
// forever, even though the Sheet1 row exists (confirmed by Nathan 2026-09-11,
// Kari Ramsey/Florian Lintner — booking was added from the original Little
// Hotelier email, room resolved correctly, but matchKeys never lined up).
// Returning the matched checkin/checkout lets the caller backfill the blank
// invoice dates before building matchKeys, instead of discarding them here.
function lookupRoomFromIndex_(index, guestName, invoiceCheckin, allowedRoomList, preferChannel) {
  const parts = allNameParts_(guestName);
  const allowedNums = allowedRoomList.map(roomNum_).filter(Boolean);

  // No date to disambiguate by at all (multi-guest total row, or a PayPal
  // row — PayPal payment notifications never carry stay dates). Only safe
  // to auto-resolve the checkin/checkout when this guest+room maps to
  // exactly ONE known stay, UNLESS preferChannel narrows it down further —
  // Nathan confirmed (2026-09-11) that a Sheet1 Channel of 'Direct' means
  // the stay is paid via PayPal ONLY, so a PayPal-sourced invoice can
  // confidently pick the 'Direct'-channel stay among same-guest+room
  // candidates even when there's more than one (e.g. Kari Ramsey had a
  // Sep1-15 stay on one channel AND a separate Sep15-30 'Direct' stay in
  // the same room 210 — without this, auto-pick-first grabbed the wrong,
  // already-settled one instead of the Direct/PayPal one).
  if (!invoiceCheckin) {
    const byRoom = {}; // room -> Set of "checkin|checkout|channel"
    parts.forEach(p => {
      (index[p] || []).forEach(c => {
        if (allowedNums.length && allowedNums.indexOf(c.room) === -1) return;
        if (!byRoom[c.room]) byRoom[c.room] = new Set();
        byRoom[c.room].add(c.checkin + '|' + c.checkout + '|' + (c.channel || ''));
      });
    });
    const rooms = Object.keys(byRoom);
    if (!rooms.length) return null;
    const room = rooms[0];
    let stays = Array.from(byRoom[room]).map(s => {
      const [checkin, checkout, channel] = s.split('|');
      return { checkin, checkout, channel };
    });
    if (stays.length > 1 && preferChannel) {
      const narrowed = stays.filter(s => s.channel === preferChannel);
      if (narrowed.length === 1) stays = narrowed;
    }
    if (stays.length === 1) {
      return { room, checkin: stays[0].checkin, checkout: stays[0].checkout };
    }
    return { room, checkin: null, checkout: null }; // still ambiguous — room only
  }

  let best = null, bestDist = Infinity;
  parts.forEach(p => {
    const candidates = index[p] || [];
    candidates.forEach(c => {
      // Only consider rooms that are actually part of this invoice's room list —
      // never assign a room the invoice didn't even mention.
      if (allowedNums.length && allowedNums.indexOf(c.room) === -1) return;
      const dist = Math.abs(daysDiff_(invoiceCheckin, c.checkin));
      if (dist <= 3 && dist < bestDist) {
        bestDist = dist;
        best = c;
      }
    });
  });
  return best;
}

function daysDiff_(a, b) {
  try {
    const da = new Date(a + 'T00:00:00Z');
    const db = new Date(b + 'T00:00:00Z');
    return (da.getTime() - db.getTime()) / 86400000;
  } catch (e) {
    return 999;
  }
}

/* ============================================================
 *  Matching key builder — v2
 *  สร้าง key หลายแบบ:
 *    "n:{namePart}|{date}"  — name word + checkin (±2 วัน)
 *    "cr:{date}|{roomNum}"  — checkin + room number (±2 วัน)
 * ============================================================ */
function makeMatchKeys_(guest, checkin, room) {
  const parts = allNameParts_(guest);   // all words ≥3 chars
  const rn    = roomNum_(room);         // 3-digit room number
  const ci    = String(checkin || '').trim().substring(0, 10);
  const dates = ciDates_(ci);           // ci ±2 days

  const keys = [];
  parts.forEach(p => {
    dates.forEach(dt => keys.push('n:' + p + '|' + dt));
  });
  if (rn) {
    dates.forEach(dt => keys.push('cr:' + dt + '|' + rn));
  }
  return keys;
}

function allNameParts_(raw) {
  raw = String(raw || '').trim();
  // ก่อนหน้านี้ regex ไม่รองรับอักษร Cyrillic (А-Яа-яЁё) — ชื่อรัสเซีย/ยูเครน
  // (เช่น "Глеп Бабич") ถูก strip จนเหลือ '' ทุกคำ ทำให้ allNameParts_ คืน []
  // และ lookupRoomFromIndex_ หา match ไม่เจอเลย → flag เป็น "ไม่ทราบห้อง" เสมอ
  // แม้ booking จะมีอยู่จริงใน Sheet1 ก็ตาม — bug พบ 2026-09-02 (Глеп Бабич)
  // เพิ่ม Hangul (เกาหลี) + kana (ญี่ปุ่น) — ก่อนหน้านี้ regex ด้านล่าง strip อักษรเกาหลีทิ้งหมด
  // ชื่อ "도희 강" เหลือ token ว่าง → allNameParts_ คืน [] → "ไม่ทราบห้อง" ทั้งที่ booking
  // อยู่ใน Sheet1 (bug พบ 2026-11-01, 도희 강 / 300 Luxury, payout รวมกับ 203 Allure)
  const CJK = /[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/;
  const tokens = raw.split(/[\s,\/\\]+/)
    .map(p => p.toLowerCase().replace(/[^a-z0-9ก-๙\u0400-\u04ff\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/g, ''))
    .filter(Boolean);
  const parts = tokens.filter(p => CJK.test(p) ? p.length >= 2 : p.length >= 3);
  // ชื่อจีน/ญี่ปุ่นที่คั่นด้วยช่องว่างทีละตัว (เช่น "苗 何") แตกเป็น token ยาว 1 ตัวอักษร
  // ซึ่งถูก filter ≥2 ทิ้งหมด → allNameParts_ คืน [] → "ไม่ทราบห้อง" (bug พบ 2026-09-28, 苗 何 / 204)
  // แก้: รวม token CJK ล้วนเข้าด้วยกันเป็นชื่อเดียว (ทั้งลำดับปกติและกลับด้าน กันชื่อ-นามสกุลสลับ)
  const cjkTokens = tokens.filter(p => /^[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]+$/.test(p));
  if (cjkTokens.length >= 2) {
    [cjkTokens.join(''), cjkTokens.slice().reverse().join('')].forEach(j => {
      if (j.length >= 2 && parts.indexOf(j) === -1) parts.push(j);
    });
  }
  return parts;
}

function roomNum_(room) {
  const m = String(room || '').match(/\b(\d{3})\b/);
  return m ? m[1] : String(room || '').replace(/[^0-9]/g, '').substring(0, 3);
}

function ciDates_(ci) {
  const dates = [ci];
  if (!ci || ci.length < 10) return dates;
  try {
    const d = new Date(ci + 'T00:00:00Z');
    for (let delta = -4; delta <= 4; delta++) {
      if (delta === 0) continue;
      const d2 = new Date(d.getTime() + delta * 86400000);
      dates.push(d2.toISOString().substring(0, 10));
    }
  } catch (e) {}
  return dates;
}

/* ============================================================
 *  Checkbox state mutation
 * ============================================================ */
function setBookingDone(resId, done) {
  const map = getProp_(PROP_KEY_BOOKING_DONE);
  if (done) map[resId] = true; else delete map[resId];
  safeSetBookingDoneMap_(map);
  return true;
}

/**
 * booking_done_v1 is a single Script Properties value (9KB limit) that has
 * accumulated every resId ever marked done since the automation started,
 * with nothing ever pruned. Once it gets close to 9KB, setProperty() throws
 * and setBookingDone() was failing silently — the apartmentery booking gets
 * created (bookingId written to the sheet) but the row never gets marked
 * done, and it stays stuck forever because autoCreateApartmenteryBookings()
 * skips any resId that already has a bookingId before it would ever retry
 * setBookingDone(). Root-caused 2026-07-12 via the ABB-zhgggtr-20260712 row.
 *
 * Fix: if the write fails, prune the oldest entries (by the trailing
 * YYYYMMDD in the resId, when present) until it fits, then retry once.
 */
function safeSetBookingDoneMap_(map) {
  try {
    setProp_(PROP_KEY_BOOKING_DONE, map);
  } catch (err) {
    Logger.log(`safeSetBookingDoneMap_: setProp_ failed (${err.message}) — pruning booking_done_v1 and retrying`);
    pruneBookingDoneMap_(map);
    setProp_(PROP_KEY_BOOKING_DONE, map);
  }
}

function pruneBookingDoneMap_(map) {
  const SAFE_BYTES = 8000; // headroom under the ~9216 byte Script Properties limit
  const dated = Object.keys(map).map(key => {
    const m = key.match(/(\d{8})$/); // resIds mostly end in a YYYYMMDD date
    return { key: key, date: m ? m[1] : '00000000' }; // undated keys pruned first
  });
  dated.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0); // oldest first
  let removed = 0;
  let i = 0;
  while (Utilities.newBlob(JSON.stringify(map)).getBytes().length > SAFE_BYTES && i < dated.length) {
    delete map[dated[i].key];
    removed++;
    i++;
  }
  Logger.log(`pruneBookingDoneMap_: removed ${removed} old entries from booking_done_v1`);
}

/**
 * Repair tool for rows already stuck by the bug above: any resId that has
 * an apartmentery bookingId written to Sheet1 (booking was actually created)
 * but is missing from booking_done_v1 (the done-write silently failed) gets
 * marked done now. Safe to re-run any time — run once from the Apps Script
 * editor after this deploy to fix already-stuck rows like ABB-zhgggtr-20260712.
 */
// Public wrapper — repairStuckDoneFlags_ ends in _ so Apps Script treats it
// as private and hides it from the editor's "Select function" Run dropdown.
// Run THIS one instead from the dropdown/Run button.
function runRepairStuckDoneFlags() {
  repairStuckDoneFlags_();
}

function repairStuckDoneFlags_() {
  const ss = SpreadsheetApp.openById(SOURCE_SHEET_ID);
  const src = ss.getSheetByName(SRC_BOOKING_SHEET);
  if (!src) { Logger.log('repairStuckDoneFlags_: Sheet1 not found'); return; }
  const data = src.getDataRange().getValues();
  const header = data[0];
  const idx = indexMap_(header, ['ResId', APARTMENTERY_BOOKING_ID_COL_HEADER]);
  if (idx.ResId < 0 || idx[APARTMENTERY_BOOKING_ID_COL_HEADER] < 0) {
    Logger.log('repairStuckDoneFlags_: required columns not found');
    return;
  }
  const doneMap = getProp_(PROP_KEY_BOOKING_DONE);
  let fixed = 0;
  for (let i = 1; i < data.length; i++) {
    const resId = String(data[i][idx.ResId] || '').trim();
    const bookingId = String(data[i][idx[APARTMENTERY_BOOKING_ID_COL_HEADER]] || '').trim();
    if (resId && bookingId && !doneMap[resId]) {
      doneMap[resId] = true;
      fixed++;
      Logger.log(`repairStuckDoneFlags_: marking ${resId} done (has apartmentery bookingId ${bookingId})`);
    }
  }
  if (fixed > 0) safeSetBookingDoneMap_(doneMap);
  Logger.log(`repairStuckDoneFlags_: fixed ${fixed} stuck row(s)`);
}

function setInvoiceDone(invoiceKey, done) {
  const map = getProp_(PROP_KEY_INVOICE_DONE);
  if (done) map[invoiceKey] = true; else delete map[invoiceKey];
  safeSetInvoiceDoneMap_(map);
  return true;
}

/**
 * invoice_done_v1 is subject to the exact same 9KB Script Properties limit
 * as booking_done_v1 (see safeSetBookingDoneMap_ above), but this map is
 * written from inside autoCreateApartmenteryInvoicesAndReceipts() AFTER
 * processPayoutToReceiptForRoom() has already created the real invoice +
 * receipt in Apartmentery. If setProp_ throws here, the exception is caught
 * by the outer try/catch as a generic error — the invoiceKey never gets
 * marked done, so the next automation run will see it as still pending and
 * call processPayoutToReceiptForRoom() again, creating a DUPLICATE invoice.
 * This is worse than the booking_done_v1 case (which only stalls the
 * checkbox) — added 2026-07-15 after room 204 / Eaint Phoo Htet (booking
 * 326414) was found stuck in "ค้างสร้าง invoice".
 */
function safeSetInvoiceDoneMap_(map) {
  try {
    setProp_(PROP_KEY_INVOICE_DONE, map);
  } catch (err) {
    Logger.log(`safeSetInvoiceDoneMap_: setProp_ failed (${err.message}) — pruning invoice_done_v1 and retrying`);
    pruneInvoiceDoneMap_(map);
    setProp_(PROP_KEY_INVOICE_DONE, map);
  }
}

function pruneInvoiceDoneMap_(map) {
  const SAFE_BYTES = 8000; // headroom under the ~9216 byte Script Properties limit
  const dated = Object.keys(map).map(key => {
    // invoiceKey is usually a bare apartmentery bookingId (numeric) or
    // "bookingId#confCode(#n)" for split multi-guest payouts — neither
    // carries a reliable date, so fall back to numeric bookingId order
    // (older Apartmentery bookingIds are numerically smaller) as a proxy
    // for "oldest first", same intent as pruneBookingDoneMap_'s date sort.
    const bidPart = String(key).split('#')[0];
    const n = parseInt(bidPart, 10);
    return { key: key, sortKey: isNaN(n) ? 0 : n };
  });
  dated.sort((a, b) => a.sortKey - b.sortKey);
  let removed = 0;
  let i = 0;
  while (Utilities.newBlob(JSON.stringify(map)).getBytes().length > SAFE_BYTES && i < dated.length) {
    delete map[dated[i].key];
    removed++;
    i++;
  }
  Logger.log(`pruneInvoiceDoneMap_: removed ${removed} old entries from invoice_done_v1`);
}

/**
 * Repair tool mirroring runRepairStuckDoneFlags(), for invoice_done_v1.
 * Marks any invoiceKey done if a real invoice already exists for it in
 * Apartmentery (avoids re-marking things that were never actually created).
 * Run this manually once from the Apps Script editor if invoices are
 * suspected stuck due to the bug above — check Apartmentery directly first
 * to confirm which bookingIds already have an invoice before running.
 */
function runRepairStuckInvoiceDoneFlags(knownCreatedInvoiceKeys) {
  const doneMap = getProp_(PROP_KEY_INVOICE_DONE);
  let fixed = 0;
  (knownCreatedInvoiceKeys || []).forEach(key => {
    if (!doneMap[key]) { doneMap[key] = true; fixed++; }
  });
  if (fixed > 0) safeSetInvoiceDoneMap_(doneMap);
  Logger.log(`runRepairStuckInvoiceDoneFlags: fixed ${fixed} stuck invoice key(s)`);
}

/**
 * Persists the Apartmentery bookingId + invoiceId that processPayoutToReceiptForRoom()
 * just created for this invoiceKey, so the frontend can link the 🧾 button
 * straight to https://apartmentery.com/user/branch/.../booking/{aptBookingId}/invoice/{invoiceId}
 * instead of only jumping to the Invoice To Create tab. Mirrors setInvoiceDone's
 * call site exactly (see autoCreateApartmenteryInvoicesAndReceipts in
 * ApartmenteryAutomation.gs) — call right after setInvoiceDone(invoiceKey, true).
 */
function setInvoiceApartmenteryIds(invoiceKey, aptBookingId, invoiceId) {
  if (!invoiceKey || !aptBookingId || !invoiceId) return false;
  const map = getProp_(PROP_KEY_INVOICE_APT_IDS);
  map[invoiceKey] = aptBookingId + ':' + invoiceId;
  safeSetInvoiceApartmenteryIdsMap_(map);
  return true;
}

// Same 9KB Script Properties ceiling as invoice_done_v1 — see
// safeSetInvoiceDoneMap_ above for why this must never throw uncaught
// (an uncaught throw here would just mean the 🧾 link doesn't work for
// this invoice, which is much lower-stakes than a duplicated invoice,
// but still worth pruning gracefully rather than losing the whole map).
function safeSetInvoiceApartmenteryIdsMap_(map) {
  try {
    setProp_(PROP_KEY_INVOICE_APT_IDS, map);
  } catch (err) {
    Logger.log(`safeSetInvoiceApartmenteryIdsMap_: setProp_ failed (${err.message}) — pruning invoice_apt_ids_v1 and retrying`);
    pruneInvoiceApartmenteryIdsMap_(map);
    setProp_(PROP_KEY_INVOICE_APT_IDS, map);
  }
}

function pruneInvoiceApartmenteryIdsMap_(map) {
  const SAFE_BYTES = 8000;
  const dated = Object.keys(map).map(key => {
    const bidPart = String(key).split('#')[0];
    const n = parseInt(bidPart, 10);
    return { key: key, sortKey: isNaN(n) ? 0 : n };
  });
  dated.sort((a, b) => a.sortKey - b.sortKey);
  let removed = 0;
  let i = 0;
  while (Utilities.newBlob(JSON.stringify(map)).getBytes().length > SAFE_BYTES && i < dated.length) {
    delete map[dated[i].key];
    removed++;
    i++;
  }
  Logger.log(`pruneInvoiceApartmenteryIdsMap_: removed ${removed} old entries from invoice_apt_ids_v1`);
}

function setBookingNote(resId, note) {
  if (!resId) return { ok: false, error: 'resId required' };
  const ss  = SpreadsheetApp.openById(SOURCE_SHEET_ID);
  const src = ss.getSheetByName(SRC_BOOKING_SHEET);
  if (!src) return { ok: false, error: 'Sheet1 not found' };
  const data   = src.getDataRange().getValues();
  const header = data[0];
  const idx    = indexMap_(header, ['ResId', 'Note']);
  if (idx.ResId < 0) return { ok: false, error: 'ResId column not found' };
  if (idx.Note  < 0) return { ok: false, error: 'Note column not found' };
  for (var i = 1; i < data.length; i++) {
    if (String(data[i][idx.ResId] || '').trim() === resId) {
      src.getRange(i + 1, idx.Note + 1).setValue(note);
      triggerStyleSheet1_();
      return { ok: true };
    }
  }
  return { ok: false, error: 'resId not found: ' + resId };
}

function cancelBooking_(resId) {
  if (!resId) return { ok: false, error: 'resId required' };
  const ss  = SpreadsheetApp.openById(SOURCE_SHEET_ID);
  const src = ss.getSheetByName(SRC_BOOKING_SHEET);
  if (!src) return { ok: false, error: 'Sheet1 not found' };
  const data   = src.getDataRange().getValues();
  const header = data[0];
  const idx    = indexMap_(header, ['ResId', 'เลขห้อง', 'เช็คเอาท์', 'ชื่อแขก', 'เช็คอิน']);
  if (idx.ResId < 0) return { ok: false, error: 'ResId column not found' };
  if (idx['เลขห้อง'] < 0) return { ok: false, error: 'เลขห้อง column not found' };
  for (var i = 1; i < data.length; i++) {
    if (String(data[i][idx.ResId] || '').trim() === resId) {
      const currentRoom = String(data[i][idx['เลขห้อง']] || '').trim();
      // ถ้า mark ยกเลิกแล้วให้ข้าม (idempotent)
      if (/ยกเลิก|cancel/i.test(currentRoom)) return { ok: true, alreadyCancelled: true };
      const newRoom = currentRoom + ' ยกเลิก';
      var todayBKK = Utilities.formatDate(new Date(), 'Asia/Bangkok', 'yyyy-MM-dd');
      var guest     = String(data[i][idx['ชื่อแขก']] || '').trim();
      var checkin   = idx['เช็คอิน']  >= 0 ? String(data[i][idx['เช็คอิน']]  || '').trim() : '';
      var checkinYMD = formatCellDate_(checkin) || checkin;
      var checkoutRaw = idx['เช็คเอาท์'] >= 0 ? data[i][idx['เช็คเอาท์']] : '';
      var checkoutYMD = formatCellDate_(checkoutRaw) || String(checkoutRaw || '').trim();

      // ยังไม่ถึงวันเช็คอิน (ยกเลิกล่วงหน้า) → เช็คเอาท์ = วันเช็คอิน (เหลือ 0 คืน)
      // เลยวันเช็คเอาท์เดิมไปแล้ว (แขกออกไปแล้วจริง ไม่ว่าจะตรงกำหนดหรือเช็คเอาท์
      // ก่อนแล้วผ่าน earlyCheckout_) → ไม่แตะวันเช็คเอาท์เลย เก็บวันที่อยู่จริงไว้
      // (เดิมโค้ดตรงนี้จะเขียนทับเป็นวันนี้เสมอทุกกรณีที่เลยวันเช็คอินไปแล้ว ทำให้
      // ปฏิทินโชว์วันที่ผิดถ้ากดยกเลิกหลังจากแขกเช็คเอาท์ไปแล้วจริง — แก้ 2026-08-25)
      // ระหว่างเข้าพักอยู่จริง (เช็คอินแล้ว ยังไม่ถึงวันเช็คเอาท์เดิม) → เช็คเอาท์ =
      // วันนี้ (ยกเลิกกลางคัน ต้องปล่อยห้องตั้งแต่วันนี้)
      var notYetArrived   = !!(checkinYMD && checkinYMD > todayBKK);
      var alreadyDeparted = !notYetArrived && !!(checkoutYMD && checkoutYMD <= todayBKK);
      var newCheckoutYMD;
      if (notYetArrived) {
        newCheckoutYMD = checkinYMD;
      } else if (alreadyDeparted) {
        newCheckoutYMD = checkoutYMD;
      } else {
        newCheckoutYMD = todayBKK;
      }

      src.getRange(i + 1, idx['เลขห้อง'] + 1).setValue(newRoom);
      if (idx['เช็คเอาท์'] >= 0) {
        src.getRange(i + 1, idx['เช็คเอาท์'] + 1).setValue(newCheckoutYMD);
      }
      triggerStyleSheet1_();

      // Apartmentery: ใช้ตรรกะเดียวกับ Sheet1 ข้างบน — end date = วันเช็คอิน
      // (ไม่ใช่ checkin+1 เหมือนเดิม) ถ้ายังไม่ถึงวันเช็คอิน, หรือ = วันนี้ ถ้าเข้าพักแล้ว
      var aptEndDate = newCheckoutYMD || todayBKK;

      // ใช้ syncApartmenteryCheckoutDate_ ตัวกลางเดียวกับ earlyCheckout_ /
      // updateCheckoutDate_ — เดิมจุดนี้เขียน logic แยกเองและส่ง checkin
      // แบบดิบ (raw cell value) เข้า guest-name-match fallback แทนที่จะเป็น
      // checkinYMD ที่ format แล้ว ทำให้ตอนเซลล์เช็คอินเป็น Date object
      // (ปกติของชีทนี้) การหา bookingId ด้วยชื่อแขก+วันที่จะไม่ match เลย
      // และ apartmentery จะไม่ถูกซิงก์แบบเงียบๆ — เหมือนบั๊กที่เจอใน
      // earlyCheckout_ ก่อนหน้านี้
      var syncResult = syncApartmenteryCheckoutDate_(resId, currentRoom, guest, checkinYMD, aptEndDate);
      var apartmenterySynced = syncResult.apartmenterySynced;
      var apartmenteryNote = syncResult.apartmenteryNote || '';

      // แจ้งกลุ่มแม่บ้านผ่าน LINE bot
      try {
        var props     = PropertiesService.getScriptProperties();
        var botUrl    = props.getProperty('BOT_URL')   || 'https://hotel-line-bot.onrender.com';
        var adminTok  = props.getProperty('ADMIN_TOKEN') || 'apt2025@secret';
        notifyMaidBot_('/api/cancel-notify', {
          method: 'post',
          contentType: 'application/json',
          payload: JSON.stringify({ room: currentRoom, guest: guest, checkin: checkin, checkout: newCheckoutYMD }),
          headers: { 'x-admin-token': adminTok },
          muteHttpExceptions: true
        }, 'ยกเลิกการจอง ห้อง ' + currentRoom + ' ' + guest);
      } catch(e) { Logger.log('LINE notify error: ' + e); }
      invalidateRoomStatusCache_();
      return {
        ok: true, room: newRoom, checkoutUpdated: newCheckoutYMD,
        apartmenteryEndDate: aptEndDate,
        apartmenterySynced: apartmenterySynced, apartmenteryNote: apartmenteryNote
      };
    }
  }
  return { ok: false, error: 'resId not found: ' + resId };
}

/* ============================================================
 *  Trigger styleSheet1 on payout-income-log GAS (fire-and-forget)
 * ============================================================ */
function triggerStyleSheet1_() {
  if (DEFER_SLOW_WORK_) { queueDeferred_('style', { type: 'style' }); return; }
  // Retries on top of the original fire-and-forget POST — a single network
  // blip / webapp cold start used to leave a row's pink "missing ID" /
  // italic formatting stuck forever (col I gets its value via a plain
  // setValue() in setApartmenteryBookingId_, so nothing else ever repaints
  // it until styleSheet1() actually runs again). 3 attempts with backoff;
  // only truly gives up — loudly — if all 3 fail.
  var PAYOUT_GAS_URL = 'https://script.google.com/macros/s/AKfycbxATx-qQyGBbDYhL--m7wid6PhNGecvDzAEt_9rVdix_xKZO1N3JePp7wOsbElDu0s/exec';
  var MAX_ATTEMPTS = 3;
  var BACKOFF_MS = [1000, 3000]; // between attempt 1→2 and 2→3

  for (var attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      var resp = UrlFetchApp.fetch(PAYOUT_GAS_URL, {
        method: 'post',
        contentType: 'application/json',
        payload: JSON.stringify({ action: 'styleSheet1' }),
        muteHttpExceptions: true,
        followRedirects: true,
      });
      var code = resp.getResponseCode();
      var bodyText = resp.getContentText();
      var parsedOk = false;
      if (code === 200) {
        // payout-income-log's styleSheet1 now holds a ScriptLock — a busy
        // lock still responds HTTP 200 but with {ok:false, skipped:true} in
        // the body (nothing actually ran). Must check body.ok, not just the
        // HTTP status, or a lock-contention skip silently looks like success
        // and this retrier never fires again — row sits with stale styling.
        try {
          var parsed = JSON.parse(bodyText);
          parsedOk = parsed && parsed.ok === true;
        } catch (parseErr) {
          parsedOk = false; // unparseable body — treat as failure, retry
        }
      }
      if (parsedOk) {
        if (attempt > 1) Logger.log('triggerStyleSheet1_: succeeded on attempt ' + attempt);
        return;
      }
      Logger.log('triggerStyleSheet1_: attempt ' + attempt + '/' + MAX_ATTEMPTS +
        ' non-success response (http ' + code + ') — ' + bodyText.substring(0, 200));
    } catch (e) {
      Logger.log('triggerStyleSheet1_: attempt ' + attempt + '/' + MAX_ATTEMPTS + ' error — ' + e);
    }
    if (attempt < MAX_ATTEMPTS) Utilities.sleep(BACKOFF_MS[attempt - 1]);
  }

  // All attempts failed — this is the case that used to vanish silently.
  // Log loudly so it's visible in the executions dashboard, and stash a
  // marker in Script Properties so the next successful run (of anything
  // that happens to call triggerStyleSheet1_ again) isn't the only thing
  // standing between a row and permanently-wrong formatting.
  Logger.log('triggerStyleSheet1_: FAILED after ' + MAX_ATTEMPTS + ' attempts — Sheet1 formatting is now ' +
    'stale (rows with a newly-written Apartmentery Booking ID may still show the pink "missing ID" style ' +
    'until styleSheet1() is run manually or by the next trigger that succeeds).');
  try {
    PropertiesService.getScriptProperties().setProperty('styleSheet1_lastTriggerFailedAt', new Date().toISOString());
  } catch (e2) { /* non-fatal */ }
}

/* ============================================================
 * ============================================================ */
function indexMap_(header, keys) {
  const map = {};
  keys.forEach(k => { map[k] = header.indexOf(k); });
  return map;
}

/**
 * จำนวนแขกจากแถว Sheet1 (คอลัมน์ Adults / Children / Guests ที่ hotel-line-bot เขียน)
 * คืน { adults, children, guests } — ทั้งสามเป็น null ถ้าไม่มีข้อมูล (UI แสดง "ไม่ระบุ")
 * ถ้าแอดมินกรอกเฉพาะ Guests (รวม) เอง ใช้ยอดรวมนั้น และ adults/children เป็น 0
 */
function guestCountsFromRow_(r, idx) {
  function n(i) {
    if (i === undefined || i === null || i < 0) return null;
    const v = parseInt(String(r[i] === undefined || r[i] === null ? '' : r[i]).trim(), 10);
    return isNaN(v) ? null : v;
  }
  const a = n(idx.Adults), c = n(idx.Children), t = n(idx.Guests);
  if (a === null && c === null && t === null) return { adults: null, children: null, guests: null };
  const adults = a === null ? 0 : a, children = c === null ? 0 : c;
  return { adults: adults, children: children, guests: (t !== null && t > 0) ? t : adults + children };
}

/** ข้อความจำนวนแขกสำหรับโน้ต: "3 ท่าน (ผู้ใหญ่ 2 / เด็ก 1)" | "2 ท่าน" | '' ถ้าไม่ทราบ */
function guestsLabel_(b) {
  if (!b || !b.guests) return '';
  if (b.children > 0 && b.adults > 0) return b.guests + ' ท่าน (ผู้ใหญ่ ' + b.adults + ' / เด็ก ' + b.children + ')';
  if (b.children > 0) return b.guests + ' ท่าน (เด็ก ' + b.children + ')';
  return b.guests + ' ท่าน';
}

function formatCellDate_(val) {
  if (!val) return '';
  if (Object.prototype.toString.call(val) === '[object Date]') return formatDateYMD_(val);
  const s = String(val).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  // ISO string with T (e.g. "2026-03-26T17:00:00.000Z") → use local Bangkok date
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
    const d = new Date(s);
    if (!isNaN(d.getTime())) return formatDateYMD_(d);
  }
  const d = new Date(s);
  if (!isNaN(d.getTime())) return formatDateYMD_(d);
  return s;
}

function formatDateYMD_(d) {
  return Utilities.formatDate(d, 'Asia/Bangkok', 'yyyy-MM-dd');
}

// รับ 'YYYY-MM-DD' แล้วบวกจำนวนวัน คืนค่าเป็น 'YYYY-MM-DD' (Bangkok)
function addDaysYMD_(ymd, days) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || '').trim());
  if (!m) return '';
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  d.setUTCDate(d.getUTCDate() + days);
  return Utilities.formatDate(d, 'Asia/Bangkok', 'yyyy-MM-dd');
}

function normalizeCode_(s) {
  return String(s || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/* ============================================================
 *  GitHub integration helpers
 * ============================================================ */
// setupGithubToken() ถูกลบออกแล้ว — ฟังก์ชันนี้เขียนทับ GITHUB_TOKEN ด้วย placeholder
// string ทุกครั้งที่ถูกรัน (โดยตั้งใจหรือไม่ตั้งใจ) ทำให้ token จริงที่ตั้งไว้หายไป
// ตั้งค่า GITHUB_TOKEN ผ่าน Project Settings → Script Properties โดยตรงเท่านั้น

function testGithubToken() {
  const token = PropertiesService.getScriptProperties().getProperty('GH_TOKEN_V2');
  Logger.log('Token length: ' + (token ? token.length : 'null'));
  Logger.log('Token first 10: ' + (token ? token.substring(0,10) : 'null'));
  Logger.log('Token last 5: ' + (token ? token.substring(token.length-5) : 'null'));
  Logger.log('Has whitespace: ' + (token ? /\s/.test(token) : 'null'));
  const res = UrlFetchApp.fetch('https://api.github.com/repos/theloftlivingspace-droid/loft-booking-invoice-todo', {
    headers: { Authorization: 'token ' + token },
    muteHttpExceptions: true
  });
  Logger.log('Status: ' + res.getResponseCode());
  Logger.log(res.getContentText().slice(0, 300));
}

function pushToGithub() {
  const token = PropertiesService.getScriptProperties().getProperty('GH_TOKEN_V2');
  if (!token) throw new Error('ไม่พบ GH_TOKEN_V2 — ใส่ใน Script Properties ก่อน');

  const REPO = 'theloftlivingspace-droid/loft-booking-invoice-todo';
  const BRANCH = 'main';
  const API = 'https://api.github.com';
  const headers = {
    'Authorization': 'token ' + token,
    'Content-Type': 'application/json',
    'User-Agent': 'Apps-Script-Pusher'
  };

  function ghFetch(method, path, data) {
    const res = UrlFetchApp.fetch(API + path, {
      method, headers,
      payload: data ? JSON.stringify(data) : undefined,
      muteHttpExceptions: true
    });
    const json = JSON.parse(res.getContentText());
    if (res.getResponseCode() >= 400) throw new Error(path + ': ' + JSON.stringify(json).slice(0, 200));
    return json;
  }

  function makeBlob(content) {
    const encoded = Utilities.base64Encode(Utilities.newBlob(content, 'text/plain', 'f').getBytes());
    return ghFetch('post', '/repos/' + REPO + '/git/blobs', { content: encoded, encoding: 'base64' }).sha;
  }

  const scriptId = ScriptApp.getScriptId();
  const exportUrl = 'https://www.googleapis.com/drive/v3/files/' + scriptId + '/export?mimeType=application/vnd.google-apps.script%2Bjson';
  const exportRes = UrlFetchApp.fetch(exportUrl, {
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
    muteHttpExceptions: true
  });
  if (exportRes.getResponseCode() !== 200) throw new Error('Export failed: ' + exportRes.getContentText().slice(0, 200));

  const files = JSON.parse(exportRes.getContentText()).files || [];
  const treeItems = files
    .filter(f => ['server_js','html','json'].includes(f.type))
    .map(f => {
      const path = f.name === 'appsscript' ? 'appsscript.json' : f.name + (f.type === 'html' ? '.html' : f.type === 'json' ? '.json' : '.gs');
      const sha = makeBlob(f.source);
      Logger.log('📄 ' + path + ' → ' + sha.slice(0,8));
      return { path, mode: '100644', type: 'blob', sha };
    });

  const refRes = UrlFetchApp.fetch(API + '/repos/' + REPO + '/git/ref/heads/' + BRANCH, { headers });
  const latestSha = JSON.parse(refRes.getContentText()).object.sha;
  const commitRes = UrlFetchApp.fetch(API + '/repos/' + REPO + '/git/commits/' + latestSha, { headers });
  const baseTree = JSON.parse(commitRes.getContentText()).tree.sha;

  const newTreeRes = UrlFetchApp.fetch(API + '/repos/' + REPO + '/git/trees', {
    method: 'post', headers,
    payload: JSON.stringify({ base_tree: baseTree, tree: treeItems })
  });
  const newTreeSha = JSON.parse(newTreeRes.getContentText()).sha;

  const now = Utilities.formatDate(new Date(), 'Asia/Bangkok', 'yyyy-MM-dd HH:mm');
  const newCommitRes = UrlFetchApp.fetch(API + '/repos/' + REPO + '/git/commits', {
    method: 'post', headers,
    payload: JSON.stringify({ message: 'Auto-push from Apps Script ' + now, tree: newTreeSha, parents: [latestSha] })
  });
  const newCommitSha = JSON.parse(newCommitRes.getContentText()).sha;

  UrlFetchApp.fetch(API + '/repos/' + REPO + '/git/refs/heads/' + BRANCH, {
    method: 'patch', headers,
    payload: JSON.stringify({ sha: newCommitSha, force: false })
  });

  Logger.log('✅ Pushed ' + treeItems.length + ' files to GitHub: ' + newCommitSha);
  return newCommitSha;
}

/** Remember a booking's previous guest name(s) so payout/invoice matching still recognises it. Idempotent. */
function addGuestAlias_(resId, oldName) {
  const map = getProp_(PROP_KEY_GUEST_ALIASES);
  const list = map[resId] || [];
  const norm = x => String(x || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!norm(oldName) || list.some(a => norm(a) === norm(oldName))) return false;
  list.push(String(oldName).trim());
  map[resId] = list;
  setProp_(PROP_KEY_GUEST_ALIASES, map);
  return true;
}

function getProp_(key) {
  const raw = PropertiesService.getScriptProperties().getProperty(key);
  return raw ? JSON.parse(raw) : {};
}

function setProp_(key, obj) {
  PropertiesService.getScriptProperties().setProperty(key, JSON.stringify(obj));
}

/* ============================================================
 *  pullFromGithub — ดึง Code.gs + Index.html จาก GitHub
 *  แล้ว overwrite ไฟล์ใน Apps Script project นี้ทันที
 *
 *  รันจาก Apps Script editor ▶ Run > pullFromGithub
 *  ไม่ต้อง deploy — เห็นผลทันทีหลัง reload web app
 * ============================================================ */
function pullFromGithub() {
  const token = PropertiesService.getScriptProperties().getProperty('GITHUB_TOKEN');
  if (!token) throw new Error('ไม่พบ GITHUB_TOKEN — รัน setupGithubToken() ก่อน');

  const REPO   = 'theloftlivingspace-droid/loft-booking-invoice-todo';
  const BRANCH = 'main';
  const API    = 'https://api.github.com';
  const ghHeaders = { Authorization: 'token ' + token, 'User-Agent': 'Apps-Script-Puller' };

  function ghGet(path) {
    const res = UrlFetchApp.fetch(API + path, { headers: ghHeaders, muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) throw new Error('GitHub GET ' + path + ' → ' + res.getResponseCode());
    return JSON.parse(res.getContentText());
  }

  // ดึง file list จาก tree ล่าสุด
  const ref    = ghGet('/repos/' + REPO + '/git/ref/heads/' + BRANCH);
  const commit = ghGet('/repos/' + REPO + '/git/commits/' + ref.object.sha);
  const tree   = ghGet('/repos/' + REPO + '/git/trees/' + commit.tree.sha);

  // Export project เพื่อดู file list ปัจจุบัน
  const scriptId = ScriptApp.getScriptId();
  const exportUrl = 'https://www.googleapis.com/drive/v3/files/' + scriptId +
    '/export?mimeType=application/vnd.google-apps.script%2Bjson';
  const exportRes = UrlFetchApp.fetch(exportUrl, {
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
    muteHttpExceptions: true
  });
  if (exportRes.getResponseCode() !== 200)
    throw new Error('Export failed: ' + exportRes.getContentText().slice(0, 200));

  const project = JSON.parse(exportRes.getContentText());
  const files   = project.files || [];

  // Map GitHub tree → { filename: content }
  const ghFiles = {};
  tree.tree.forEach(function(item) {
    if (item.type !== 'blob') return;
    // map: Code.gs → server_js "Code", Index.html → html "Index"
    const name = item.path;
    if (name === 'Code.gs' || name === 'Index.html') {
      const blob = ghGet('/repos/' + REPO + '/git/blobs/' + item.sha);
      ghFiles[name] = Utilities.newBlob(
        Utilities.base64Decode(blob.content.replace(/[\s]/g, '')),
        'text/plain'
      ).getDataAsString();
    }
  });

  Logger.log('📥 ดึงจาก GitHub: ' + Object.keys(ghFiles).join(', '));

  // Overwrite files ใน project
  files.forEach(function(f) {
    if (f.type === 'server_js' && f.name === 'Code' && ghFiles['Code.gs']) {
      f.source = ghFiles['Code.gs'];
      Logger.log('✅ Updated: Code.gs (' + f.source.length + ' chars)');
    }
    if (f.type === 'html' && f.name === 'Index' && ghFiles['Index.html']) {
      f.source = ghFiles['Index.html'];
      Logger.log('✅ Updated: Index.html (' + f.source.length + ' chars)');
    }
  });

  // Push กลับเข้า Apps Script via Drive API
  const importUrl = 'https://www.googleapis.com/upload/drive/v3/files/' + scriptId +
    '?uploadType=media&mimeType=application/vnd.google-apps.script%2Bjson';
  const importRes = UrlFetchApp.fetch(importUrl, {
    method: 'patch',
    headers: {
      Authorization: 'Bearer ' + ScriptApp.getOAuthToken(),
      'Content-Type': 'application/vnd.google-apps.script+json'
    },
    payload: JSON.stringify(project),
    muteHttpExceptions: true
  });

  if (importRes.getResponseCode() !== 200)
    throw new Error('Import failed: ' + importRes.getContentText().slice(0, 300));

  Logger.log('🎉 pullFromGithub สำเร็จ! Reload web app เพื่อเห็นผล');
  return 'OK';
}
