/**
 * งานหลังบ้านหลังแก้วันเช็คเอาท์: จัดสีชีท + ซิงก์ Apartmentery
 * แยกออกมาให้ dashboard ได้คำตอบทันทีที่เขียนชีทเสร็จ
 */
const DEFERRED_PREFIX_ = 'deferredCheckout:';

function queueCheckoutSync_(job) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    // key ต่อ resId → แก้ซ้ำ ค่าล่าสุดทับค่าเก่า
    PropertiesService.getScriptProperties()
      .setProperty(DEFERRED_PREFIX_ + job.resId, JSON.stringify(job));
    const pending = ScriptApp.getProjectTriggers()
      .some(function (t) { return t.getHandlerFunction() === 'runDeferredCheckoutSync'; });
    if (!pending) ScriptApp.newTrigger('runDeferredCheckoutSync').timeBased().after(1000).create();
  } finally {
    lock.releaseLock();
  }
}

function runDeferredCheckoutSync() {
  const props = PropertiesService.getScriptProperties();
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  const jobs = [];
  try {
    ScriptApp.getProjectTriggers().forEach(function (t) {
      if (t.getHandlerFunction() === 'runDeferredCheckoutSync') ScriptApp.deleteTrigger(t);
    });
    const all = props.getProperties();
    Object.keys(all).forEach(function (k) {
      if (k.indexOf(DEFERRED_PREFIX_) !== 0) return;
      jobs.push(JSON.parse(all[k]));
      props.deleteProperty(k);
    });
  } finally {
    lock.releaseLock();
  }
  if (!jobs.length) return;

  try { triggerStyleSheet1_(); } catch (e) { Logger.log('styleSheet1: ' + e); }
  jobs.forEach(function (j) {
    const r = syncApartmenteryCheckoutDate_(j.resId, j.room, j.guest, j.checkin, j.newCheckout);
    if (r.apartmenterySynced) return;
    try {
      UrlFetchApp.fetch((props.getProperty('BOT_URL') || 'https://hotel-line-bot.onrender.com') + '/api/send-admin-alert', {
        method: 'post',
        contentType: 'application/json',
        headers: { 'x-admin-token': props.getProperty('ADMIN_TOKEN') },
        payload: JSON.stringify({ note: '⚠️ ซิงก์วันเช็คเอาท์เข้า Apartmentery ไม่สำเร็จ\nห้อง ' + j.room +
          ' ' + j.guest + '\nวันใหม่ ' + j.newCheckout + '\n' + (r.apartmenteryNote || '') }),
      });
    } catch (e) {
      Logger.log('admin alert: ' + e);
    }
  });
  invalidateRoomStatusCache_();
}
