/**
 * DiscoverApartmentRentInvoices20261207.gs
 * -----------------------------------------------------------------------
 * WHY: we want hotel-line-bot to create an Apartmentery RECEIPT automatically
 * when the admin presses "ยืนยัน" on a rent slip (apartment tenants' monthly
 * rent). Monthly rent invoices already exist in Apartmentery, so only the
 * receipt step is needed (createApartmenteryReceipt already exists).
 *
 * WHAT WE DON'T KNOW YET (and must not guess — a wrong receipt is hard to undo):
 *   - the branchId / unitId of the APARTMENT rooms (ROOM_TO_UNIT_ID only
 *     covers the 11 Loft rooms under branch 6801)
 *   - how a long-term tenant's contract appears (booking id per tenant?)
 *   - how a monthly invoice row shows "paid / has receipt" vs "unpaid"
 *
 * THIS FILE IS READ-ONLY: it only issues GET requests and writes to the
 * execution log. It creates, edits and deletes nothing in Apartmentery.
 *
 * HOW TO RUN (Apps Script editor, after deploy):
 *   1. Run discoverApartmenteryBranches()  -> read the log, find the apartment
 *      branch/unit ids.
 *   2. Put one apartment unit's ids into DISCOVER_RENT_ below (BRANCH_ID, UNIT_ID)
 *      and run discoverRentInvoicesForUnit().
 *   3. (optional, no ids needed) Put one room's public invoice link
 *      (aprty.co/i/...) into DISCOVER_RENT_.INVOICE_LINK and run
 *      discoverInvoiceLink() -> shows whether the link reveals the invoice /
 *      booking / unit ids and whether the page says paid or unpaid.
 *   4. Paste the relevant log lines back (names can be blanked out).
 *
 * Remove this file once the receipt automation is built.
 * -----------------------------------------------------------------------
 */

const DISCOVER_RENT_ = {
  BRANCH_ID: '',   // fill after step 1
  UNIT_ID: '',     // fill after step 1
  MAX_BOOKINGS: 4, // newest N bookings of the unit to inspect
  INVOICE_LINK: '' // e.g. 'https://aprty.co/i/xxxx' (copy from Billing Console -> จัดการห้อง)
};

/** Step 1: list branch ids and unit ids visible to the stored session. */
function discoverApartmenteryBranches() {
  ['/user/branch', '/user'].forEach(function (path) {
    var res;
    try {
      res = _apartmenteryFetch_(path, { method: 'get' });
    } catch (err) {
      Logger.log('GET ' + path + ' -> ' + err.message);
      return;
    }
    var code = res.getResponseCode();
    Logger.log('GET ' + path + ' -> HTTP ' + code);
    if (code !== 200) return;
    var html = res.getContentText();
    var seen = {};
    var re = /\/user\/branch\/(\d+)(?:\/unit\/(\d+))?[^"']*["'][^>]*>([^<]{0,80})/g;
    var m;
    while ((m = re.exec(html)) !== null) {
      var key = m[1] + '/' + (m[2] || '');
      if (seen[key]) continue;
      seen[key] = true;
      Logger.log('  branch=' + m[1] + (m[2] ? ' unit=' + m[2] : '') + '  text="' + m[3].trim() + '"');
    }
    if (!Object.keys(seen).length) Logger.log('  (no branch/unit links found on this page)');
  });

  // Units of the known Loft branch, only to show what a unit listing looks like.
  try {
    var r = _apartmenteryFetch_('/user/branch/' + APARTMENTERY_BRANCH_ID + '/unit', { method: 'get' });
    Logger.log('GET /user/branch/' + APARTMENTERY_BRANCH_ID + '/unit -> HTTP ' + r.getResponseCode());
  } catch (err) {
    Logger.log('unit listing failed: ' + err.message);
  }
}

/** Step 2: for one unit, list its newest bookings and each booking's invoices (+ receipt state). */
function discoverRentInvoicesForUnit() {
  var b = DISCOVER_RENT_.BRANCH_ID, u = DISCOVER_RENT_.UNIT_ID;
  if (!b || !u) { Logger.log('Fill DISCOVER_RENT_.BRANCH_ID and UNIT_ID first.'); return; }

  var res = _apartmenteryFetch_('/user/branch/' + b + '/unit/' + u + '/booking', { method: 'get' });
  Logger.log('GET unit booking page -> HTTP ' + res.getResponseCode());
  if (res.getResponseCode() !== 200) return;
  var html = res.getContentText();

  // Same inline fullCalendar events the existing helpers parse.
  var blockRe = /\{\s*title:\s*'((?:[^'\\]|\\.)*)'[\s\S]*?start:\s*'([^']*)'[\s\S]*?end:\s*'([^']*)'[\s\S]*?url:\s*'([^']*)'\s*\}/g;
  var bookings = [], m;
  while ((m = blockRe.exec(html)) !== null) {
    var idm = m[4].match(/\/booking\/(\d+)/);
    if (idm) bookings.push({ id: idm[1], title: m[1], start: m[2], end: m[3] });
  }
  Logger.log('bookings parsed: ' + bookings.length);
  bookings.slice(-DISCOVER_RENT_.MAX_BOOKINGS).forEach(function (bk) {
    Logger.log('- booking ' + bk.id + ' | title="' + bk.title + '" | ' + bk.start + ' -> ' + bk.end);
    var inv;
    try {
      inv = _apartmenteryFetch_('/user/branch/' + b + '/unit/' + u + '/booking/' + bk.id + '/invoice', { method: 'get' });
    } catch (err) { Logger.log('    invoice list failed: ' + err.message); return; }
    if (inv.getResponseCode() !== 200) { Logger.log('    invoice list HTTP ' + inv.getResponseCode()); return; }
    var rows = inv.getContentText().split(/<tr>/);
    var n = 0;
    rows.forEach(function (row) {
      var idMatch = row.match(/\/invoice\/(\d+)"/);
      var amt = row.match(/<td class="text-center">\s*([\d,]+\.\d{2})\s*<\/td>/);
      if (!idMatch || !amt) return;
      n++;
      var hasReceiptLink = /\/invoice\/\d+\/receipt(?!\/add)/.test(row);
      var hasAddReceipt = /\/receipt\/add/.test(row);
      var texts = row.replace(/<[^>]+>/g, '|').replace(/\|+/g, '|').replace(/\s+/g, ' ').trim();
      Logger.log('    invoice ' + idMatch[1] + ' amount=' + amt[1] +
        ' receiptLink=' + hasReceiptLink + ' addReceiptLink=' + hasAddReceipt +
        ' row="' + texts.substring(0, 160) + '"');
    });
    if (!n) Logger.log('    (0 invoice rows parsed)');
  });
}

/**
 * Step 3 (optional): follow a public invoice link and log what it reveals.
 * Plain GETs, NO session cookie sent (public link), redirects followed by hand
 * so every hop is visible. Logs ids, status words and the amount only —
 * not the page body, so no tenant details end up in the log.
 */
function discoverInvoiceLink() {
  var url = DISCOVER_RENT_.INVOICE_LINK;
  if (!url) { Logger.log('Fill DISCOVER_RENT_.INVOICE_LINK first.'); return; }

  var finalHtml = '';
  for (var hop = 0; hop < 6; hop++) {
    var res = UrlFetchApp.fetch(url, { method: 'get', followRedirects: false, muteHttpExceptions: true });
    var code = res.getResponseCode();
    var loc = res.getHeaders()['Location'] || res.getHeaders()['location'] || '';
    Logger.log('hop ' + hop + ': HTTP ' + code + ' ' + url + (loc ? '  -> ' + loc : ''));
    if (code >= 300 && code < 400 && loc) {
      url = loc.indexOf('http') === 0 ? loc : (url.match(/^https?:\/\/[^\/]+/)[0] + loc);
      continue;
    }
    finalHtml = res.getContentText();
    break;
  }
  if (!finalHtml) { Logger.log('no final page body'); return; }

  function ids(re) {
    var out = {}, m;
    while ((m = re.exec(finalHtml)) !== null) out[m[1]] = true;
    return Object.keys(out).slice(0, 5).join(',') || '-';
  }
  Logger.log('final url: ' + url);
  Logger.log('branch ids: ' + ids(/\/branch\/(\d+)/g));
  Logger.log('unit ids: ' + ids(/\/unit\/(\d+)/g));
  Logger.log('booking ids: ' + ids(/\/booking\/(\d+)/g));
  Logger.log('invoice ids: ' + ids(/\/invoice\/(\d+)/g));
  Logger.log('receipt ids: ' + ids(/\/receipt\/(\d+)/g));
  var words = ['ชำระแล้ว', 'ค้างชำระ', 'รอชำระ', 'ใบเสร็จ', 'PAID', 'Paid', 'Unpaid', 'Receipt'];
  Logger.log('status words present: ' + (words.filter(function (w) { return finalHtml.indexOf(w) !== -1; }).join(', ') || '-'));
  var amt = finalHtml.match(/([\d,]+\.\d{2})/);
  Logger.log('first amount on page: ' + (amt ? amt[1] : '-') + ' | page length: ' + finalHtml.length);
}
