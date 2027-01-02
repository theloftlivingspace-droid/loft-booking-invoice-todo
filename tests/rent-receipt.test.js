// Run: node tests/rent-receipt.test.js   (GAS file loaded in a vm sandbox; only pure helpers are exercised)
const fs = require('fs'), vm = require('vm'), assert = require('assert');
const ctx = {};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(__dirname + '/../RentReceipt.gs', 'utf8'), ctx);
const { rentReceiptHostAllowed_: hostOk, parseRentInvoicePublicPage_: parse, parseUnitBookingIds_: bookings, evaluateRentRoom_: evalRoom } = ctx;

// ---- host allow-list (SSRF guard)
assert.ok(hostOk('https://aprty.co/i/abc'));
assert.ok(hostOk('https://apartmentery.com/i/Dee7YK5am'));
assert.ok(!hostOk('http://aprty.co/i/abc'));
assert.ok(!hostOk('https://aprty.co.evil.com/i/abc'));
assert.ok(!hostOk('https://evil.com/?https://aprty.co/'));
assert.ok(!hostOk('https://user@aprty.co/i/x'));
assert.ok(!hostOk(''));

// ---- public invoice page (shape of the real page for room 310)
const html = `<html><head><title>apartmentery - อพาร์ทเม้นท์เทอรี่</title>
<meta property="og:title" content="ใบแจ้งหนี้ ห้อง 310 – 4,272.00 บาท"></head><body>
<h3>ใบแจ้งหนี้ (Invoice)</h3>
<p>ห้อง (Unit) : 310</p>
<p>หมายเลขใบแจ้งหนี้ (Invoice Number) : <b>IVB051672612010028</b></p>
<table><tr><td>รวมทั้งหมด (Total)</td><td><b>4,272.00</b></td></tr></table></body></html>`;
const p = parse(html);
assert.deepStrictEqual({ ...p }, { invoiceNo: 'IVB051672612010028', room: '310', total: 4272, dueDate: null, looksPaid: false });
assert.strictEqual(parse('<html>not an invoice</html>'), null);
assert.strictEqual(parse(''), null);
assert.strictEqual(parse(html.replace('IVB051672612010028', 'XX')), null); // no invoice number -> unreadable
assert.strictEqual(parse(html.replace('</body>', '<p>ชำระแล้ว</p></body>')).looksPaid, true);

// ---- booking ids from the unit's calendar
const cal = `events: [
 { title: 'A', start: '2024-04-01', end: '2024-04-02', url: '/user/branch/5167/unit/1/booking/111/edit' },
 { title: 'B', start: '2026-06-01', end: '2026-06-02', url: '/user/branch/5167/unit/1/booking/222/edit' },
 { title: 'B again', start: '2026-07-01', end: '2026-07-02', url: '/user/branch/5167/unit/1/booking/222' }]`;
const b = bookings(cal);
assert.strictEqual(JSON.stringify(b.map(x => x.id)), '["222","111"]'); // de-duplicated, newest first
assert.strictEqual(bookings('nothing').length, 0);

// ---- decision per room
const room = { roomNumber: '310', invoiceLink: 'https://apartmentery.com/i/Dee7YK5am', amount: 4272 };
assert.deepStrictEqual({ ...evalRoom(room, p, false) }, { ok: true });
assert.strictEqual(evalRoom(room, null, false).reason, 'public_page_unreadable');
assert.ok(evalRoom({ ...room, roomNumber: '311' }, p, false).reason.startsWith('room_mismatch'));
assert.ok(evalRoom({ ...room, amount: 4000 }, p, false).reason.startsWith('amount_mismatch'));
assert.strictEqual(evalRoom(room, { ...p, looksPaid: true }, false).reason, 'invoice_already_paid');
assert.strictEqual(evalRoom(room, p, true).reason, 'already_receipted_by_this_system');

// ---- receipt signals on the invoice detail page
const detect = ctx.detectReceiptSignals_;
const paidPage = '<a href="/user/branch/5167/unit/1/booking/2/invoice/3/receipt/45678">ดูใบเสร็จรับเงิน</a>';
const unpaidPage = '<a href="/user/branch/5167/unit/1/booking/2/invoice/3/receipt/add">ออกใบเสร็จ</a>';
const sp = detect(paidPage), su = detect(unpaidPage);
assert.strictEqual(sp.hasReceipt, true);
assert.strictEqual(su.hasReceipt, false);
assert.strictEqual(su.addReceiptLink, true);
assert.strictEqual(detect('').hasReceipt, false);
assert.strictEqual(detect('<p>ดูใบเสร็จรับเงิน</p>').hasReceipt, true); // text only
assert.ok(sp.receiptHrefs[0].includes('/receipt/#')); // ids masked in the report

// ---- due date + current-cycle rule (two invoice sets can exist: Jan-7 and Feb-7)
const realPage = `<meta property="og:title" content="ใบแจ้งหนี้ ห้อง 310 – 4,272.00 บาท"><body>ห้อง (Unit) : 310
หมายเลขใบแจ้งหนี้ (Invoice Number) : IVB051672612010028
วันที่ออกใบแจ้งหนี้ (Invoice Issue Date) : 01 ธ.ค. 2026
กำหนดชำระเงิน (Payment Due Date) : 07 ธ.ค. 2026
รวมทั้งหมด (Total) 4,272.00</body>`;
assert.strictEqual(parse(realPage).dueDate, '2026-12-07');
assert.strictEqual(parse(realPage.replace('07 ธ.ค. 2026', '07 ม.ค. 2570')).dueDate, '2027-01-07'); // พ.ศ.
assert.strictEqual(parse(realPage.replace('07 ธ.ค. 2026', '07 xxx 2026')).dueDate, null);
const cyc = ctx.rentInvoiceIsCurrentCycle_;
assert.strictEqual(cyc('2027-01-07', '2027-01-02'), true);  // Jan set, paid 2 Jan
assert.strictEqual(cyc('2027-02-07', '2027-01-02'), false); // Feb set issued early: not yet
assert.strictEqual(cyc('2027-01-07', '2027-01-20'), true);  // overdue Jan invoice still current
assert.strictEqual(cyc('2027-02-07', '2027-01-20'), false);
assert.strictEqual(cyc('2027-02-07', '2027-01-25'), true);  // from ~25 Jan (+7d) the Feb invoice may be paid
assert.strictEqual(cyc('2026-12-07', '2027-01-02'), true);  // older overdue invoice
assert.strictEqual(cyc('2027-01-15', '2027-01-02'), true);  // other due days in the same month
assert.strictEqual(cyc('2027-01-07', '2026-12-28'), true);  // paid before year end, invoice due in January
assert.strictEqual(cyc(null, '2027-01-02'), false);
assert.strictEqual(cyc('2027-01-07', 'bad'), false);
const pg = { room: '310', total: 4272, looksPaid: false, invoiceNo: 'X', dueDate: '2027-02-07' };
assert.strictEqual(evalRoom(room, pg, false, '2027-01-02').reason, 'invoice_not_current_cycle(due=2027-02-07)');
assert.strictEqual(evalRoom(room, { ...pg, dueDate: null }, false, '2027-01-02').reason, 'due_date_unreadable');
assert.strictEqual(evalRoom(room, { ...pg, dueDate: '2027-01-07' }, false, '2027-01-02').ok, true);
assert.strictEqual(evalRoom(room, pg, false).ok, true); // old call shape (no paidDate) unchanged

// ---- pick the current-cycle invoice among a room's recent invoices (Jan-7 vs Feb-7 sets)
const pickCur = ctx.pickCurrentCycleInvoice_;
const items = [
  { invoiceId: '3042142', dueDate: '2027-02-07', hasReceipt: false },  // Feb set, issued early (lower id!)
  { invoiceId: '3042218', dueDate: '2027-01-07', hasReceipt: false },  // Jan set
  { invoiceId: '2996300', dueDate: '2026-12-07', hasReceipt: true },
  { invoiceId: '3000000', dueDate: null, hasReceipt: false },
];
assert.strictEqual(pickCur(items, '2027-01-02').invoiceId, '3042218'); // Jan 7, not Feb 7
assert.strictEqual(pickCur(items, '2027-01-28').invoiceId, '3042142'); // from ~25 Jan the Feb invoice is the current one
assert.strictEqual(pickCur([{ invoiceId: '1', dueDate: '2027-02-07' }], '2027-01-02'), null);
assert.strictEqual(pickCur([], '2027-01-02'), null);
assert.strictEqual(pickCur(undefined, '2027-01-02'), null);
assert.strictEqual(ctx.extractInvoicePublicCode_('<a href="https://apartmentery.com/i/Oee8qWoZX">x</a>'), 'Oee8qWoZX');
assert.strictEqual(ctx.extractInvoicePublicCode_('copy https://aprty.co/i/aGGMgyajn'), 'aGGMgyajn');
assert.strictEqual(ctx.extractInvoicePublicCode_('nothing'), null);
const dd = ctx.extractDueDateFromDetail_;
assert.strictEqual(dd('<td>วันครบกำหนด</td><td>07/01/2027</td>'), '2027-01-07');
assert.strictEqual(dd('<span>กำหนดชำระ</span> 07 ม.ค. 2027'), '2027-01-07');
assert.strictEqual(dd('Due Date: 2027-01-07'), '2027-01-07');
assert.strictEqual(dd('กำหนดชำระ 07/01/2570'), '2027-01-07');
assert.strictEqual(dd('<td>วันที่ออก</td><td>01/01/2027</td>'), null); // issue date is not a due date
assert.strictEqual(dd(''), null);

// ---- a public page is only trusted for the invoice it really belongs to
assert.strictEqual(JSON.stringify(ctx.extractAllInvoicePublicCodes_('a apartmentery.com/i/AAAAAA1 b aprty.co/i/BBBBBB2 c apartmentery.com/i/AAAAAA1')), '["AAAAAA1","BBBBBB2"]');
assert.strictEqual(ctx.firstInvoiceNoInPage_('x IVB051672701010052 y IVB051672701010051'), 'IVB051672701010052');
assert.strictEqual(ctx.firstInvoiceNoInPage_('none'), null);
const matches = ctx.publicPageMatchesInvoice_;
const detailHtml = 'หมายเลข IVB051672701010052 ... IVB051672701010051 (copy)';
assert.strictEqual(matches({ invoiceNo: 'IVB051672701010052', total: 4826 }, detailHtml, 4826), true);
assert.strictEqual(matches({ invoiceNo: 'IVB051672701010051', total: 4826 }, detailHtml, 4826), false); // another invoice's page (same total!)
assert.strictEqual(matches({ invoiceNo: 'IVB051672701010052', total: 5178 }, detailHtml, 4826), false); // total differs
assert.strictEqual(matches(null, detailHtml, 4826), false);

// ---- compact field list for LINE
const compact = ctx.compactFormFieldNames_;
assert.strictEqual(JSON.stringify(compact(['input:paidDate', 'input:other1.desc', 'input:other1.price', 'input:other2.desc', 'input:other2.price', 'textarea:receiptNote', 'select:x', 'input:paidDate'])), '["paidDate","otherN.desc","otherN.price","textarea:receiptNote","select:x"]');
assert.strictEqual(compact(undefined).length, 0);

// ---- candidate invoices: same total, newest first, capped
const pick = ctx.pickInvoiceCandidates_;
const many = []; for (let i = 1; i <= 20; i++) many.push({ invoiceId: String(1000 + i), amount: i % 2 ? 3848 : 100 });
const picked = pick(many, 3848, 8);
assert.strictEqual(picked.length, 8);
assert.strictEqual(picked[0].invoiceId, '1019'); // newest matching first, even if the page lists oldest first
assert.ok(picked.every(function (x) { return x.amount === 3848; }));
assert.strictEqual(pick([], 100).length, 0);
assert.strictEqual(pick(undefined, 100).length, 0);

// ---- receipt note field on the add-receipt form (ApartmenteryClient.gs)
const ctx2 = {}; vm.createContext(ctx2);
vm.runInContext(fs.readFileSync(__dirname + '/../ApartmenteryClient.gs', 'utf8'), ctx2);
const findNote = ctx2.findReceiptNoteFieldName_;
assert.strictEqual(findNote('<form><textarea class="x" name="receiptNote" rows="3"></textarea></form>'), 'receiptNote');
assert.strictEqual(findNote('<textarea name="comment"></textarea><textarea id="n" name="note"></textarea>'), 'note');
assert.strictEqual(findNote('<textarea name="comment"></textarea>'), null);
assert.strictEqual(findNote('<input name="note">'), 'note'); // text input (type defaults to text)
assert.strictEqual(findNote('<input type="text" class="x" name="receiptRemark">'), 'receiptRemark');
assert.strictEqual(findNote('<input type="checkbox" name="useReceiptNote" value="true">'), null); // the "use branch note" checkbox is not the note
assert.strictEqual(findNote('<input type="checkbox" name="note">'), null);
const listFields = ctx2.listFormFieldNames_;
assert.strictEqual(JSON.stringify(listFields('<form><input type="hidden" name="csrf" value="SECRET"><textarea name="a"></textarea><select name="b"></select><input name="csrf"></form>')), '["input:csrf","textarea:a","select:b"]'); // names only, never values
assert.strictEqual(findNote(''), null);

// ---- unit map sanity (spot checks against Apartmentery list_units, 2026-12-10)
const U = vm.runInContext('RENT_RECEIPT_UNIT_IDS', ctx);
assert.strictEqual(Object.keys(U).length, 75); // branch 5167 has 75 units
assert.strictEqual(U['310'], '121652'); assert.strictEqual(U['408'], '121666'); assert.strictEqual(U['514'], '121688');
assert.strictEqual(U['103'], '121615'); assert.strictEqual(U['300'], '121642'); assert.strictEqual(U['209'], '121635');
assert.strictEqual(U['109'], undefined);

console.log('rent-receipt tests passed (' + Object.keys(U).length + ' units mapped)');
