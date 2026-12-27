/**
 * งานช้าหลังแก้ข้อมูลจาก dashboard (จัดสีชีท + ซิงก์ Apartmentery)
 * แยกออกมาให้ dashboard ได้คำตอบทันทีที่เขียนชีทเสร็จ
 */
var DEFER_SLOW_WORK_ = false; // เปิดเฉพาะคำขอจาก dashboard (doPost / setNote / cancelBooking)
var DEFERRED_PREFIX_ = 'deferred:';

function queueDeferred_(key, job) {
  const lock = LockService.getScriptLock();
  const alreadyLocked = lock.hasLock();
  if (!alreadyLocked) lock.waitLock(10000);
  try {
    const props = PropertiesService.getScriptProperties();
    // แก้เช็คอินซ้ำก่อนงานรัน → เก็บวันเดิมค่าแรกไว้
    const prev = props.getProperty(DEFERRED_PREFIX_ + key);
    if (prev && job.type === 'checkin') job.oldCheckin = JSON.parse(prev).oldCheckin;
    props.setProperty(DEFERRED_PREFIX_ + key, JSON.stringify(job));
    const pending = ScriptApp.getProjectTriggers()
      .some(function (t) { return t.getHandlerFunction() === 'runDeferredCheckoutSync'; });
    if (!pending) ScriptApp.newTrigger('runDeferredCheckoutSync').timeBased().after(1000).create();
  } finally {
    if (!alreadyLocked) lock.releaseLock();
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
    if (j.type === 'style') return;
    if (j.type === 'aptDelete') {
      try {
        handleOrphanedPreInvoiceAptBooking_(j.booking, j.aptBookingId); // ลบไม่สำเร็จจะแจ้งแอดมินเอง
      } catch (e) {
        alertAdmin_('ลบ booking เก่าบน Apartmentery ไม่สำเร็จ ' + j.booking.resId + ' id ' + j.aptBookingId + '\n' + e);
      }
      return;
    }
    var r;
    try {
      r = j.type === 'checkin'
        ? syncApartmenteryCheckinDate_(j.resId, j.room, j.guest, j.oldCheckin, j.newCheckin)
        : syncApartmenteryCheckoutDate_(j.resId, j.room, j.guest, j.checkin, j.newCheckout);
    } catch (e) {
      r = { apartmenterySynced: false, apartmenteryNote: String(e) };
    }
    if (r.apartmenterySynced) return;
    alertAdmin_('ซิงก์วันเช็ค' + (j.type === 'checkin' ? 'อิน' : 'เอาท์') + 'เข้า Apartmentery ไม่สำเร็จ\nห้อง ' +
      j.room + ' ' + j.guest + '\nวันใหม่ ' + (j.newCheckin || j.newCheckout) + '\n' + (r.apartmenteryNote || ''));
  });
  invalidateRoomStatusCache_();
}

function alertAdmin_(text) {
  try {
    const props = PropertiesService.getScriptProperties();
    UrlFetchApp.fetch((props.getProperty('BOT_URL') || 'https://hotel-line-bot.onrender.com') + '/api/send-admin-alert', {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-admin-token': props.getProperty('ADMIN_TOKEN') },
      payload: JSON.stringify({ note: '⚠️ ' + text }),
    });
  } catch (e) {
    Logger.log('admin alert: ' + e);
  }
}

/** ส่งข้อความแม่บ้านผ่านบอต ถ้าไม่สำเร็จแจ้งแอดมิน */
function notifyMaidBot_(path, options, label) {
  try {
    const props = PropertiesService.getScriptProperties();
    const res = UrlFetchApp.fetch((props.getProperty('BOT_URL') || 'https://hotel-line-bot.onrender.com') + path, options);
    if (res.getResponseCode() >= 300) throw new Error('HTTP ' + res.getResponseCode());
  } catch (e) {
    alertAdmin_('ส่งข้อความแม่บ้านไม่สำเร็จ: ' + label + '\n' + e);
  }
}
