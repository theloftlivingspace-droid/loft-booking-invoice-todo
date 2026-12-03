/**
 * CreateInvoiceReceiptHuangfuZifu20261203.gs
 * -----------------------------------------------------------------------
 * WHY: the SCB payout for Booking.com #5062908920 (room 210, 10→20 Nov 2026,
 * NET ฿4,383.12) was detected on 2026-12-01 under the OLD guest name
 * "Bai, Bai". After the guest's name was changed to "Huangfu Zifu" in Sheet1
 * (2026-11-11), autoCreateApartmenteryInvoicesAndReceipts() rejects the match:
 * its name guard requires the payout's guest name to resemble the booking's
 * guest name, and "Bai, Bai" shares no word with "Huangfu Zifu" — so the
 * payout row is skipped forever ("no linked apartmentery booking yet").
 *
 * THIS SCRIPT creates that one invoice + receipt directly against Apartmentery
 * booking <resId BKC-baibai-20261108>, exactly the way the automation would,
 * then marks the payout invoice item done.
 *
 * STEP 1 (read-only):  previewInvoiceReceiptHuangfuZifu20261203
 * STEP 2 (writes):     createInvoiceReceiptHuangfuZifu20261203
 * Both abort unless EXACTLY ONE matching, not-yet-done payout item is found.
 */

const _HZ_RESID    = 'BKC-baibai-20261108';
const _HZ_CHECKIN  = '2026-11-10';
const _HZ_NET      = 4383.12;

function _findHuangfuZifuPayoutItem20261203_() {
  const ss = SpreadsheetApp.openById(SOURCE_SHEET_ID);
  const todayStr = Utilities.formatDate(new Date(), 'Asia/Bangkok', 'yyyy-MM-dd');
  const items = getInvoiceToCreate_(ss, todayStr).filter(inv =>
    /\bbai\b/i.test(String(inv.guest || '')) &&
    String(inv.checkin) === _HZ_CHECKIN &&
    Math.abs(Number(inv.net) - _HZ_NET) < 0.01
  );
  return { todayStr, items };
}

function previewInvoiceReceiptHuangfuZifu20261203() {
  const { items } = _findHuangfuZifuPayoutItem20261203_();
  const aptId = getApartmenteryBookingId_(_HZ_RESID);
  Logger.log(`Apartmentery booking id for ${_HZ_RESID}: ${aptId || '(none!)'}`);
  Logger.log(`Matching payout items: ${items.length}`);
  items.forEach(i => Logger.log(`  key=${i.invoiceKey} room=${i.room} guest="${i.guest}" ${i.checkin}→${i.checkout} net=${i.net} done=${i.done}`));
  Logger.log(items.length === 1 && !items[0].done && aptId
    ? 'READY — run createInvoiceReceiptHuangfuZifu20261203'
    : 'NOT READY — send me this log');
}

function createInvoiceReceiptHuangfuZifu20261203() {
  const { todayStr, items } = _findHuangfuZifuPayoutItem20261203_();
  if (items.length !== 1) { Logger.log(`ABORT — expected 1 payout item, found ${items.length}. Nothing written.`); return; }
  const inv = items[0];
  if (inv.done) { Logger.log('ABORT — this payout item is already marked done (invoice/receipt may exist already). Check Apartmentery.'); return; }

  const aptBookingId = getApartmenteryBookingId_(_HZ_RESID);
  if (!aptBookingId) { Logger.log('ABORT — no Apartmentery booking id on ' + _HZ_RESID); return; }

  // Room: use the booking's room, not the payout's combined room field.
  const room = '210';
  const outcome = processPayoutToReceiptForRoom(room, aptBookingId, inv.net, todayStr, 0);
  if (!outcome || outcome.skipped) { Logger.log('SKIPPED — ' + (outcome && outcome.reason)); return; }

  setInvoiceDone(inv.invoiceKey, true);
  setInvoiceApartmenteryIds(inv.invoiceKey, aptBookingId, outcome.invoiceId);
  invalidateDashboardCache_();
  Logger.log(`DONE — Apartmentery booking ${aptBookingId}, invoice ${outcome.invoiceId}, net ${inv.net}, paid date ${todayStr}`);
}
