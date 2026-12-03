/**
 * Registers "Bai Bai" as a previous name of booking BKC-baibai-20261108
 * (now "Huangfu Zifu"), so the normal hourly invoice/receipt automation matches
 * the payout row "Bai, Bai" (NET ฿4,383.12) again. Idempotent.
 * Run once from the Apps Script editor; the next hourly pass creates the invoice+receipt
 * (or run createInvoiceReceiptHuangfuZifu20261203 to do it right now — whichever runs
 * first marks the payout done, the other then skips it).
 */
function seedGuestAliasHuangfuZifu20261203() {
  const added = addGuestAlias_('BKC-baibai-20261108', 'Bai Bai');
  Logger.log(added ? 'DONE — alias "Bai Bai" saved for BKC-baibai-20261108' : 'Already registered — nothing to do');
  Logger.log('Aliases now: ' + JSON.stringify(getProp_(PROP_KEY_GUEST_ALIASES)));
}
