/**
 * RentReceipt.gs
 * -----------------------------------------------------------------------
 * Create the Apartmentery RECEIPT for monthly apartment rent when the admin
 * presses "ยืนยัน" on a slip in hotel-line-bot's Billing Console.
 *
 * Monthly rent invoices already exist in Apartmentery (branch 5167 "ณัฐนาฏ").
 * The console stores, per room, the PUBLIC invoice link of the current month
 * (column "ลิงก์สาธารณะ" of the monthly Excel upload). We use that link as the key:
 *   link -> public invoice page -> invoice number / room / total
 *        -> unit id (fixed map below, cross-checked against the page)
 *        -> booking + invoice ids (found by looking for the invoice number
 *           on the unit's invoice pages)
 *        -> createApartmenteryReceipt()
 *
 * SAFETY (a wrong receipt is hard to undo):
 *   - default mode is 'preview': nothing is written to Apartmentery.
 *   - 'create' only runs if Script Property RENT_RECEIPT_ALLOW_CREATE === 'true'.
 *   - every step must verify, otherwise the room is SKIPPED with a reason
 *     (admin does it by hand); nothing is guessed.
 *   - idempotent per invoice number (Script Property rentReceipt:<invoiceNo>).
 *   - links are only fetched from aprty.co / apartmentery.com over https.
 *   - the web-app action requires Script Property RENT_RECEIPT_SECRET.
 *
 * Late fees (100 baht/day after the 7th) are NOT part of the invoice; the
 * receipt is created for the invoice's outstanding amount only.
 * -----------------------------------------------------------------------
 */

const RENT_RECEIPT_BRANCH_ID = '5167';

// room -> unitId in branch 5167 (from Apartmentery list_units, 2026-12-10).
// The public page's "ห้อง (Unit)" must equal the room, so a stale entry cannot misfire.
const RENT_RECEIPT_UNIT_IDS = {
  '101': '121613',
  '102': '121614',
  '103': '121615',
  '104': '121616',
  '105': '121617',
  '106': '121618',
  '107': '121619',
  '108': '121620',
  '110': '121622',
  '111': '121623',
  '112': '121624',
  '113': '121625',
  '201': '121627',
  '202': '121628',
  '203': '121629',
  '204': '121630',
  '205': '121631',
  '206': '121632',
  '207': '121633',
  '208': '121634',
  '209': '121635',
  '210': '121636',
  '211': '121637',
  '212': '121638',
  '213': '121639',
  '214': '121640',
  '300': '121642',
  '301': '121643',
  '302': '121644',
  '303': '121645',
  '304': '121646',
  '305': '121647',
  '306': '121648',
  '307': '121649',
  '308': '121650',
  '309': '121651',
  '310': '121652',
  '311': '121653',
  '312': '121654',
  '313': '121655',
  '314': '121656',
  '315': '121657',
  '316': '121658',
  '401': '121659',
  '402': '121660',
  '403': '121661',
  '404': '121662',
  '405': '121663',
  '406': '121664',
  '407': '121665',
  '408': '121666',
  '409': '121667',
  '410': '121668',
  '411': '121669',
  '412': '121670',
  '413': '121671',
  '414': '121672',
  '415': '121673',
  '416': '121674',
  '501': '121675',
  '502': '121676',
  '503': '121677',
  '504': '121678',
  '505': '121679',
  '506': '121680',
  '507': '121681',
  '508': '121682',
  '509': '121683',
  '510': '121684',
  '511': '121685',
  '512': '121686',
  '513': '121687',
  '514': '121688',
  '515': '121689',
  '516': '121690'
};

const RENT_RECEIPT_ALLOWED_HOSTS_ = ['aprty.co', 'apartmentery.com'];

/* ---------- pure helpers (unit-tested in tests/rent-receipt.test.js) ---------- */

function rentReceiptHostAllowed_(url) {
  const m = String(url || '').trim().match(/^https:\/\/([^\/?#:]+)(?:[\/?#]|$)/i);
  if (!m) return false;
  const host = m[1].toLowerCase();
  return RENT_RECEIPT_ALLOWED_HOSTS_.indexOf(host) !== -1;
}

const RENT_THAI_MONTHS_ = { 'ม.ค.': 1, 'ก.พ.': 2, 'มี.ค.': 3, 'เม.ย.': 4, 'พ.ค.': 5, 'มิ.ย.': 6, 'ก.ค.': 7, 'ส.ค.': 8, 'ก.ย.': 9, 'ต.ค.': 10, 'พ.ย.': 11, 'ธ.ค.': 12 };

/** "07","ม.ค.","2027" -> "2027-01-07" (Buddhist years >2400 converted); unknown month -> null. */
function rentThaiDateToIso_(day, monthText, year) {
  const mo = RENT_THAI_MONTHS_[String(monthText).trim()];
  if (!mo) return null;
  let y = Number(year);
  if (y > 2400) y -= 543;
  return y + '-' + ('0' + mo).slice(-2) + '-' + ('0' + Number(day)).slice(-2);
}

/**
 * Invoices for the NEXT cycle can already exist (e.g. a Feb-7 set issued on 1 Jan next to the Jan-7 set).
 * An invoice is the current one only if its due MONTH is not later than the month of (paid date + 7 days)
 * (invoices are issued 7 days before the due date). Returns true when the invoice may be receipted now.
 */
function rentInvoiceIsCurrentCycle_(dueDateIso, paidDateIso) {
  const due = String(dueDateIso || '').match(/^(\d{4})-(\d{2})-\d{2}$/);
  const paid = String(paidDateIso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!due || !paid) return false;
  const limit = new Date(Date.UTC(Number(paid[1]), Number(paid[2]) - 1, Number(paid[3]) + 7));
  const limitYm = limit.getUTCFullYear() * 100 + (limit.getUTCMonth() + 1);
  return Number(due[1]) * 100 + Number(due[2]) <= limitYm;
}

/** Reads a public invoice page (html) -> { invoiceNo, room, total, looksPaid } or null. */
function parseRentInvoicePublicPage_(html) {
  const raw = String(html || '');
  const text = raw.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
  const noMatch = text.match(/\b(IV[A-Z]{0,3}\d{10,})\b/);
  const titleMatch = (raw.match(/<title>([^<]*)<\/title>/i) || [])[1] || '';
  const ogMatch = raw.match(/og:title["'][^>]*content=["']([^"']+)["']/i) || raw.match(/content=["']([^"']+)["'][^>]*og:title/i);
  const heading = (ogMatch && ogMatch[1]) || text;
  const tm = heading.match(/ใบแจ้งหนี้\s+ห้อง\s+(\S+)\s+[–-]\s+([\d,]+\.\d{2})\s*บาท/) || text.match(/ใบแจ้งหนี้\s+ห้อง\s+(\S+)\s+[–-]\s+([\d,]+\.\d{2})\s*บาท/);
  const roomMatch = text.match(/ห้อง\s*\(Unit\)\s*:\s*(\S+)/);
  const totalMatch = text.match(/รวมทั้งหมด\s*\(Total\)\s*([\d,]+\.\d{2})/);
  const dueMatch = text.match(/กำหนดชำระเงิน\s*\(Payment Due Date\)\s*:\s*(\d{1,2})\s+(\S+)\s+(\d{4})/) || text.match(/กำหนดชำระ\s+(\d{1,2})\s+(\S+)\s+(\d{4})/);
  const room = (roomMatch && roomMatch[1]) || (tm && tm[1]) || null;
  const totalStr = (totalMatch && totalMatch[1]) || (tm && tm[2]) || null;
  if (!noMatch || !room || !totalStr) return null;
  return {
    invoiceNo: noMatch[1],
    room: String(room).trim(),
    total: parseFloat(totalStr.replace(/,/g, '')),
    dueDate: dueMatch ? rentThaiDateToIso_(dueMatch[1], dueMatch[2], dueMatch[3]) : null,
    looksPaid: /ชำระแล้ว|ชำระครบ|\bPAID\b/i.test(text) || /ใบเสร็จรับเงิน\s*\(Receipt\)/i.test(titleMatch + ' ' + heading)
  };
}

/** fullCalendar events of a unit's booking page -> [{id,start,end}] newest start first. */
function parseUnitBookingIds_(html) {
  const blockRe = /\{\s*title:\s*'((?:[^'\\]|\\.)*)'[\s\S]*?start:\s*'([^']*)'[\s\S]*?end:\s*'([^']*)'[\s\S]*?url:\s*'([^']*)'\s*\}/g;
  const seen = {}, out = [];
  let m;
  while ((m = blockRe.exec(String(html || ''))) !== null) {
    const idm = m[4].match(/\/booking\/(\d+)/);
    if (idm && !seen[idm[1]]) { seen[idm[1]] = true; out.push({ id: idm[1], start: m[2], end: m[3] }); }
  }
  out.sort(function (a, b) { return a.start < b.start ? 1 : a.start > b.start ? -1 : 0; });
  return out;
}

/**
 * Looks at an invoice DETAIL page (cookie session) for signs that a receipt already exists.
 * Conservative: any receipt link / "view receipt" text => treat as already receipted (also
 * covers partly paid invoices; those are left to the admin).
 * Returns { hasReceipt, receiptHrefs:[..max 3], receiptMentions, addReceiptLink }.
 * receiptHrefs/receiptMentions are reported in preview results so the page markup can be verified
 * (urls only, no tenant data).
 */
function detectReceiptSignals_(html) {
  const raw = String(html || '');
  const hrefs = [];
  const re = /href=["']([^"']*receipt[^"']*)["']/gi;
  let m;
  while ((m = re.exec(raw)) !== null) { if (hrefs.indexOf(m[1]) === -1) hrefs.push(m[1]); }
  const existing = hrefs.filter(function (h) { return /\/receipt\/\d+/.test(h); });
  const addReceiptLink = hrefs.some(function (h) { return /\/receipt\/add/.test(h); });
  const text = raw.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' ');
  const mentions = (text.match(/ใบเสร็จ/g) || []).length;
  const viewText = /ดูใบเสร็จรับเงิน/.test(text);
  return {
    hasReceipt: existing.length > 0 || viewText,
    receiptHrefs: hrefs.slice(0, 3).map(function (h) { return h.replace(/\d{4,}/g, '#'); }),
    receiptMentions: mentions,
    addReceiptLink: addReceiptLink
  };
}

/**
 * Which invoices of a booking to open to look for the invoice number:
 * same total, NEWEST first (ids grow over time; the list page order is not guaranteed), at most `max`.
 * Long-running tenants have dozens of invoices with the same total, so taking "the first few" misses the current one.
 */
function pickInvoiceCandidates_(invoices, total, max) {
  return (invoices || [])
    .filter(function (inv) { return Math.abs(Number(inv.amount) - total) < 1; })
    .sort(function (a, b) { return Number(b.invoiceId) - Number(a.invoiceId); })
    .slice(0, max || 8);
}

/** Shorter field list for LINE: drops the "input:" prefix and collapses otherN.desc/price (7 extra-charge rows). */
function compactFormFieldNames_(names) {
  const out = [], seen = {};
  (names || []).forEach(function (n) {
    let x = String(n).replace(/^input:/, '');
    x = x.replace(/^other\d+\.(desc|price)$/, 'otherN.$1');
    if (!seen[x]) { seen[x] = true; out.push(x); }
  });
  return out;
}

/** Public share code of an invoice found anywhere in a page ("…/i/AbCdEf123"), or null. */
function extractInvoicePublicCode_(html) {
  const m = String(html || '').match(/(?:apartmentery\.com|aprty\.co)\/i\/([A-Za-z0-9]{6,14})/);
  return m ? m[1] : null;
}

/** All distinct public share codes found in a page (order kept, max 5). */
function extractAllInvoicePublicCodes_(html) {
  const re = /(?:apartmentery\.com|aprty\.co)\/i\/([A-Za-z0-9]{6,14})/g;
  const out = [];
  let m;
  while ((m = re.exec(String(html || ''))) !== null) { if (out.indexOf(m[1]) === -1) out.push(m[1]); }
  return out.slice(0, 5);
}

/** First invoice number that appears in a page (a detail page shows its own number first), or null. */
function firstInvoiceNoInPage_(html) {
  const m = String(html || '').match(/\b(IV[A-Z]{0,3}\d{10,})\b/);
  return m ? m[1] : null;
}

/**
 * A public page may be used for an invoice only if it is really that invoice:
 * its invoice number is the first one on the detail page AND its total equals the total on the list row.
 */
function publicPageMatchesInvoice_(pub, detailHtml, listTotal) {
  if (!pub || !pub.invoiceNo) return false;
  if (firstInvoiceNoInPage_(detailHtml) !== pub.invoiceNo) return false;
  return Math.abs(Number(pub.total) - Number(listTotal)) < 1;
}

/**
 * Due date from an invoice DETAIL page (cookie session) by keyword, as "YYYY-MM-DD", or null.
 * Accepts 2027-01-07, 07/01/2027 (dd/MM/yyyy, Buddhist years converted) and "07 ม.ค. 2027".
 */
function extractDueDateFromDetail_(html) {
  const text = String(html || '').replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
  const kw = /(กำหนดชำระเงิน|กำหนดชำระ|ครบกำหนด|Payment Due Date|Due Date|Due)/gi;
  let k;
  while ((k = kw.exec(text)) !== null) {
    const after = text.substr(k.index + k[0].length, 60);
    let m = after.match(/(\d{4})-(\d{2})-(\d{2})/);
    if (m) return m[1] + '-' + m[2] + '-' + m[3];
    m = after.match(/(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})/);
    if (m) { let y = Number(m[3]); if (y > 2400) y -= 543; return y + '-' + ('0' + Number(m[2])).slice(-2) + '-' + ('0' + Number(m[1])).slice(-2); }
    m = after.match(/(\d{1,2})\s+(\S+)\s+(\d{4})/);
    if (m) { const iso = rentThaiDateToIso_(m[1], m[2], m[3]); if (iso) return iso; }
  }
  return null;
}

/**
 * From a booking's recent invoices pick the one to receipt for the current cycle:
 * the LATEST due date that is still <= the cycle limit (see rentInvoiceIsCurrentCycle_), ignoring invoices without a readable due date.
 * items: [{ invoiceId, invoiceNo, dueDate, hasReceipt }] -> item or null.
 */
function pickCurrentCycleInvoice_(items, paidDateIso) {
  let best = null;
  (items || []).forEach(function (it) {
    if (!it || !it.dueDate || !rentInvoiceIsCurrentCycle_(it.dueDate, paidDateIso)) return;
    if (!best || it.dueDate > best.dueDate || (it.dueDate === best.dueDate && Number(it.invoiceId) > Number(best.invoiceId))) best = it;
  });
  return best;
}

/**
 * Decides whether one room may get a receipt, from what the PUBLIC page says.
 * room = { roomNumber, invoiceLink, amount } as stored in the console.
 * Returns { ok:true } or { ok:false, reason }.
 */
function evaluateRentRoom_(room, page, alreadyDone, paidDate) {
  if (!page) return { ok: false, reason: 'public_page_unreadable' };
  if (String(page.room) !== String(room.roomNumber)) return { ok: false, reason: 'room_mismatch(page=' + page.room + ')' };
  if (!(Math.abs(page.total - Number(room.amount)) < 1)) return { ok: false, reason: 'amount_mismatch(page=' + page.total + ', console=' + room.amount + ')' };
  if (page.looksPaid) return { ok: false, reason: 'invoice_already_paid' };
  if (paidDate !== undefined) {
    if (!page.dueDate) return { ok: false, reason: 'due_date_unreadable' };
    if (!rentInvoiceIsCurrentCycle_(page.dueDate, paidDate)) return { ok: false, reason: 'invoice_not_current_cycle(due=' + page.dueDate + ')' };
  }
  if (alreadyDone) return { ok: false, reason: 'already_receipted_by_this_system' };
  return { ok: true };
}

/* ---------- Apartmentery access (GAS only) ---------- */

function rentReceiptFetchPublicPage_(link) {
  if (!rentReceiptHostAllowed_(link)) throw new Error('link host not allowed');
  const res = UrlFetchApp.fetch(String(link).trim(), { method: 'get', followRedirects: true, muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) return null;
  return parseRentInvoicePublicPage_(res.getContentText());
}

/** Finds { bookingId, invoiceId } of the invoice number on the unit's invoice pages, or null. */
function rentReceiptFindInvoice_(unitId, invoiceNo, total) {
  const bres = _apartmenteryFetch_('/user/branch/' + RENT_RECEIPT_BRANCH_ID + '/unit/' + unitId + '/booking', { method: 'get' });
  if (bres.getResponseCode() !== 200) return { error: 'unit_booking_page_http_' + bres.getResponseCode() };
  const bookings = parseUnitBookingIds_(bres.getContentText()).slice(0, 3);
  if (!bookings.length) return { error: 'no_booking_found_for_unit' };
  const seen = []; // per booking: "invoices on the list page / candidates opened"
  for (let i = 0; i < bookings.length; i++) {
    const all = getExistingApartmenteryInvoices_(RENT_RECEIPT_BRANCH_ID, unitId, bookings[i].id);
    const invoices = pickInvoiceCandidates_(all, total, 8);
    seen.push(all.length + '/' + invoices.length);
    for (let j = 0; j < invoices.length; j++) {
      const path = '/user/branch/' + RENT_RECEIPT_BRANCH_ID + '/unit/' + unitId + '/booking/' + bookings[i].id + '/invoice/' + invoices[j].invoiceId;
      const r = _apartmenteryFetch_(path, { method: 'get' });
      if (r.getResponseCode() === 200 && r.getContentText().indexOf(invoiceNo) !== -1) {
        return { bookingId: bookings[i].id, invoiceId: invoices[j].invoiceId, signals: detectReceiptSignals_(r.getContentText()) };
      }
    }
  }
  return { error: 'invoice_number_not_found_in_apartmentery(bookings=' + bookings.length + ', invoices/opened=' + seen.join(';') + ')' };
}

/**
 * The console link points at another cycle's invoice (e.g. the Feb-7 set issued early). Look at the room's
 * newest invoices and pick the one due in the current cycle. Returns { bookingId, invoiceId, invoiceNo, dueDate,
 * signals, total } or { error }.
 */
function rentReceiptFindCurrentCycleInvoice_(unitId, paidDateIso) {
  const bres = _apartmenteryFetch_('/user/branch/' + RENT_RECEIPT_BRANCH_ID + '/unit/' + unitId + '/booking', { method: 'get' });
  if (bres.getResponseCode() !== 200) return { error: 'unit_booking_page_http_' + bres.getResponseCode() };
  const bookings = parseUnitBookingIds_(bres.getContentText()).slice(0, 2);
  if (!bookings.length) return { error: 'no_booking_found_for_unit' };
  const diag = [];
  for (let i = 0; i < bookings.length; i++) {
    const all = getExistingApartmenteryInvoices_(RENT_RECEIPT_BRANCH_ID, unitId, bookings[i].id)
      .sort(function (a, b) { return Number(b.invoiceId) - Number(a.invoiceId); })
      .slice(0, 10);
    const items = [];
    all.forEach(function (inv) {
      const path = '/user/branch/' + RENT_RECEIPT_BRANCH_ID + '/unit/' + unitId + '/booking/' + bookings[i].id + '/invoice/' + inv.invoiceId;
      const r = _apartmenteryFetch_(path, { method: 'get' });
      if (r.getResponseCode() !== 200) return;
      const html = r.getContentText();
      const listTotal = Number(inv.amount);
      let due = null, no = firstInvoiceNoInPage_(html), total = listTotal;
      const codes = extractAllInvoicePublicCodes_(html);
      for (let c = 0; c < Math.min(codes.length, 3) && !due; c++) {
        try {
          const pub = rentReceiptFetchPublicPage_('https://apartmentery.com/i/' + codes[c]);
          // never trust a page just because the code is on the detail page (it may be another invoice's link)
          if (publicPageMatchesInvoice_(pub, html, listTotal)) { due = pub.dueDate; no = pub.invoiceNo; }
        } catch (e) { /* try the next code / fall back to the detail page text */ }
      }
      if (!due) due = extractDueDateFromDetail_(html);
      const sig = detectReceiptSignals_(html);
      items.push({ invoiceId: inv.invoiceId, invoiceNo: no, dueDate: due, total: total, hasReceipt: sig.hasReceipt, signals: sig, bookingId: bookings[i].id });
    });
    diag.push(all.length + '/' + items.length + '/' + items.filter(function (x) { return x.dueDate; }).length);
    const best = pickCurrentCycleInvoice_(items, paidDateIso);
    if (best) return { bookingId: best.bookingId, invoiceId: best.invoiceId, invoiceNo: best.invoiceNo, dueDate: best.dueDate, signals: best.signals, total: best.total };
  }
  return { error: 'current_cycle_invoice_not_found(invoices/opened/withDue=' + diag.join(';') + ')' };
}

/* ---------- main entry ---------- */

/**
 * body = { secret, mode:'preview'|'create', paymentId, paidDate:'YYYY-MM-DD', method:'transfer',
 *          rooms:[{ roomNumber, invoiceLink, amount, note? }] }  // note: string replaces the branch default receipt note (''=empty)
 * Returns { ok, mode, results:[{ roomNumber, status, reason?, invoiceNo?, receiptId? }] }
 * status: would_create | created | skipped | error
 */
function processRentReceipts_(body, opts) {
  const props = PropertiesService.getScriptProperties();
  const trusted = !!(opts && opts.trusted === true); // only set by functions run from the editor by the owner
  if (!trusted) {
    const secret = props.getProperty('RENT_RECEIPT_SECRET');
    if (!secret || body.secret !== secret) return { ok: false, error: 'unauthorized' };
  }

  const wantCreate = body.mode === 'create';
  const canCreate = props.getProperty('RENT_RECEIPT_ALLOW_CREATE') === 'true';
  const mode = wantCreate && canCreate ? 'create' : 'preview';
  const note = wantCreate && !canCreate ? 'create requested but RENT_RECEIPT_ALLOW_CREATE is not true: ran as preview' : undefined;
  const rooms = Array.isArray(body.rooms) ? body.rooms.slice(0, 20) : [];
  const results = [];

  rooms.forEach(function (room) {
    const roomNumber = String(room.roomNumber || '').trim();
    const res = { roomNumber: roomNumber, status: 'skipped' };
    results.push(res);
    try {
      const unitId = RENT_RECEIPT_UNIT_IDS[roomNumber];
      if (!unitId) { res.reason = 'unknown_room'; return; }
      const page = rentReceiptFetchPublicPage_(room.invoiceLink);
      const doneKey = page ? 'rentReceipt:' + page.invoiceNo : null;
      const paidDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body.paidDate || '')) ? body.paidDate : Utilities.formatDate(new Date(), 'Asia/Bangkok', 'yyyy-MM-dd');
      const verdict = evaluateRentRoom_(room, page, doneKey ? !!props.getProperty(doneKey) : false, paidDate);
      if (page) { res.invoiceNo = page.invoiceNo; res.dueDate = page.dueDate; }
      let found;
      if (!verdict.ok && /^invoice_not_current_cycle/.test(verdict.reason)) {
        // the console link is another cycle's invoice (e.g. the Feb-7 set): use the room's invoice due in the current cycle
        found = rentReceiptFindCurrentCycleInvoice_(unitId, paidDate);
        if (found.error) { res.reason = verdict.reason + '; ' + found.error; return; }
        if (Math.abs(found.total - Number(room.amount)) >= 1) { res.reason = 'current_cycle_invoice_amount_differs(' + found.total + ' vs console ' + room.amount + ')'; return; }
        res.switchedFrom = res.invoiceNo; res.invoiceNo = found.invoiceNo || null; res.dueDate = found.dueDate;
        if (found.invoiceNo && props.getProperty('rentReceipt:' + found.invoiceNo)) { res.reason = 'already_receipted_by_this_system'; return; }
      } else if (!verdict.ok) { res.reason = verdict.reason; return; }
      else {
        found = rentReceiptFindInvoice_(unitId, page.invoiceNo, page.total);
        if (found.error) { res.reason = found.error; return; }
      }
      if (found.signals) res.signals = found.signals;
      if (found.signals && found.signals.hasReceipt) { res.reason = 'invoice_already_has_receipt'; return; }

      const note = typeof room.note === 'string' ? room.note.substring(0, 500) : undefined;
      if (note !== undefined) {
        // report whether the form has a note field (it currently has none: then the note is left blank, not the branch default)
        const formHtml = _apartmenteryFetch_('/user/branch/' + RENT_RECEIPT_BRANCH_ID + '/unit/' + unitId + '/booking/' + found.bookingId +
          '/invoice/' + found.invoiceId + '/receipt/add', { method: 'get' }).getContentText();
        res.noteField = findReceiptNoteFieldName_(formHtml) || 'none(note left blank)';
      }

      if (mode === 'preview') { res.status = 'would_create'; res.bookingId = found.bookingId; res.invoiceId = found.invoiceId; return; }

      const made = createApartmenteryReceipt(RENT_RECEIPT_BRANCH_ID, unitId, found.bookingId, found.invoiceId, body.paidDate, body.method || 'transfer', note);
      props.setProperty('rentReceipt:' + (res.invoiceNo || (page && page.invoiceNo) || found.invoiceId), JSON.stringify({ receiptId: made.receiptId, paymentId: body.paymentId || null, at: new Date().toISOString() }));
      res.status = 'created';
      res.receiptId = made.receiptId;
    } catch (err) {
      res.status = 'error';
      res.reason = isApartmenterySessionExpiredError(err) ? 'session_expired' : String(err && err.message || err).substring(0, 200);
    }
  });

  return { ok: true, mode: mode, note: note, results: results };
}

/**
 * Run from the Apps Script editor to try it without hotel-line-bot.
 * Runs as the script owner, so no secret is needed. Always PREVIEW (never writes).
 * Edit the room / link / amount below to try another room.
 */
function previewRentReceiptManually() {
  const out = processRentReceipts_({
    mode: 'preview',
    rooms: [{ roomNumber: '310', invoiceLink: 'https://apartmentery.com/i/Dee7YK5am', amount: 4272 }]
  }, { trusted: true });
  Logger.log(JSON.stringify(out, null, 2));
}

/**
 * Run ONCE from the editor: creates the web-app secret (Script Property
 * RENT_RECEIPT_SECRET) so nothing has to be typed in Project Settings.
 * The value is written to the execution log once: copy it into Render as
 * env var RENT_RECEIPT_SECRET. Does not overwrite an existing secret.
 */
function initRentReceiptSecret() {
  const props = PropertiesService.getScriptProperties();
  if (props.getProperty('RENT_RECEIPT_SECRET')) {
    Logger.log('RENT_RECEIPT_SECRET is already set (not changed).');
    return;
  }
  const secret = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  props.setProperty('RENT_RECEIPT_SECRET', secret);
  Logger.log('RENT_RECEIPT_SECRET created. Copy it to Render (env RENT_RECEIPT_SECRET). Do not paste it in chat: ' + secret);
}

/**
 * Run from the Apps Script editor (no need to type anything in Project Settings):
 *  - enableRentReceiptCreate():  allows the web app to create receipts for real (Script Property RENT_RECEIPT_ALLOW_CREATE=true).
 *    hotel-line-bot must ALSO have RENT_RECEIPT_MODE=create, otherwise nothing is created.
 *  - disableRentReceiptCreate(): back to preview only.
 *  - rentReceiptStatus():        shows the current settings in the log (never prints the secret).
 */
function enableRentReceiptCreate() {
  PropertiesService.getScriptProperties().setProperty('RENT_RECEIPT_ALLOW_CREATE', 'true');
  Logger.log('RENT_RECEIPT_ALLOW_CREATE = true. Receipts are created for real once hotel-line-bot runs with RENT_RECEIPT_MODE=create.');
  rentReceiptStatus();
}

function disableRentReceiptCreate() {
  PropertiesService.getScriptProperties().deleteProperty('RENT_RECEIPT_ALLOW_CREATE');
  Logger.log('RENT_RECEIPT_ALLOW_CREATE removed: preview only.');
  rentReceiptStatus();
}

function rentReceiptStatus() {
  const props = PropertiesService.getScriptProperties();
  Logger.log('RENT_RECEIPT_ALLOW_CREATE = ' + (props.getProperty('RENT_RECEIPT_ALLOW_CREATE') || '(not set)'));
  Logger.log('RENT_RECEIPT_SECRET is ' + (props.getProperty('RENT_RECEIPT_SECRET') ? 'set' : 'NOT set'));
}
