/**
 * MeterSync.gs — ดึงเลขมิเตอร์ไฟของห้อง The Loft จาก Apartmentery (สาขา ณัฐนาฏ 5167) แล้วส่งเข้า hotel-line-bot
 *
 * ทำไมสาขา ณัฐนาฏ: เลขมิเตอร์ของห้อง The Loft ถูกจดรวมกับห้องอื่นของอาคารในสาขา ณัฐนาฏ (ไม่ใช่สาขา The Loft 6801)
 * Apartmentery ฝั่งนี้ GET อย่างเดียว ไม่ส่งฟอร์ม ไม่แก้ข้อมูล · ส่งเลขเข้าบอทที่ POST /api/meter/import (x-admin-token)
 * บอทเลือกเลขที่ตรงสิ้นเดือนของแต่ละ stay, ไม่ทับเลขที่แม่บ้านจดเอง, เรียกซ้ำได้ปลอดภัย
 *
 * วิธีเริ่มใช้ (ทำตามลำดับ):
 *   1) รัน previewMeterSync()      — ดูเลขที่อ่านได้ใน Execution log (ยังไม่ส่งอะไรเข้าบอท)
 *   2) รัน syncMeterReadingsToBot() ครั้งเดียว — ส่งเข้าบอทจริง (ตรวจผลใน LINE แอดมิน/แท็บค่าไฟ)
 *   3) รัน installMeterSyncTrigger() — ตั้งให้ทำงานทุกวัน ~13:00 (บอทรับเฉพาะช่วงสิ้นเดือน-1 ถึง +3 วัน ที่เหลือข้ามเอง)
 * Script Properties ที่ใช้: BOT_URL, ADMIN_TOKEN (มีอยู่แล้ว)
 */
const METER_SYNC_BRANCH_ID = '5167';
const METER_SYNC_ROOMS = ['103', '108', '113', '203', '204', '205', '209', '210', '214', '300'];
const METER_SYNC_KEEP = 8;   // เลขล่าสุดต่อห้องที่ส่งให้บอท
const METER_THAI_MONTHS_ = { 'ม.ค.': 1, 'ก.พ.': 2, 'มี.ค.': 3, 'เม.ย.': 4, 'พ.ค.': 5, 'มิ.ย.': 6, 'ก.ค.': 7, 'ส.ค.': 8, 'ก.ย.': 9, 'ต.ค.': 10, 'พ.ย.': 11, 'ธ.ค.': 12 };

/** หน้า "บันทึกเลขมิเตอร์พร้อมกันหลายห้อง": <td id="unit_121615">103</td> → { '103': '121615' } */
function parseMeterUnitMap_(html) {
  const map = {};
  const re = /<td\s+id="unit_(\d+)"[^>]*>\s*([^<]*?)\s*<\/td>/gi;
  let m;
  while ((m = re.exec(html)) !== null) map[m[2]] = m[1];
  return map;
}

/** หน้า "ประวัติการบันทึกเลขมิเตอร์ไฟฟ้า" ของห้อง → [{date:'2026-12-01', time:'11:27:21', value:5019}] เรียงใหม่→เก่า */
function parseMeterHistoryHtml_(html) {
  const out = [];
  const re = /<td[^>]*>\s*(\d{1,2})\s+(\S+)\s+(\d{4})\s+เวลา\s+(\d{2}:\d{2}:\d{2})\s*<\/td>\s*<td[^>]*>\s*([\d,]+(?:\.\d+)?)\s*<\/td>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const mon = METER_THAI_MONTHS_[m[2]];
    if (!mon) continue;
    let y = parseInt(m[3], 10);
    if (y > 2400) y -= 543;   // เผื่อหน้าแสดงปี พ.ศ.
    const pad = function (n) { return (n < 10 ? '0' : '') + n; };
    out.push({ date: y + '-' + pad(mon) + '-' + pad(parseInt(m[1], 10)), time: m[4], value: Number(m[5].replace(/,/g, '')) });
  }
  out.sort(function (a, b) { return (b.date + b.time).localeCompare(a.date + a.time); });
  return out;
}

/** อ่านเลขล่าสุดของทุกห้อง The Loft จาก Apartmentery → { readings: { '205': [...] }, errors: [...] } */
function fetchLoftMeterReadings_() {
  const readings = {}, errors = [];
  const bulk = _apartmenteryFetch_('/user/branch/' + METER_SYNC_BRANCH_ID + '/unit/meter/elect/add', { method: 'get' });
  const unitMap = parseMeterUnitMap_(bulk.getContentText());
  METER_SYNC_ROOMS.forEach(function (room) {
    const unitId = unitMap[room];
    if (!unitId) { errors.push('ไม่พบรหัสห้อง ' + room + ' ในสาขา ณัฐนาฏ'); return; }
    try {
      const res = _apartmenteryFetch_('/user/branch/' + METER_SYNC_BRANCH_ID + '/unit/' + unitId + '/meter/elect', { method: 'get' });
      const rows = parseMeterHistoryHtml_(res.getContentText());
      if (!rows.length) { errors.push('ห้อง ' + room + ': อ่านตารางประวัติมิเตอร์ไม่ได้ (หน้าเว็บอาจเปลี่ยน)'); return; }
      readings[room] = rows.slice(0, METER_SYNC_KEEP);
    } catch (e) {
      errors.push('ห้อง ' + room + ': ' + e.message);
    }
  });
  return { readings: readings, errors: errors };
}

/** ดูเลขที่อ่านได้ (ยังไม่ส่งอะไรเข้าบอท) */
function previewMeterSync() {
  const data = fetchLoftMeterReadings_();
  Object.keys(data.readings).sort().forEach(function (room) {
    Logger.log('ห้อง %s: %s', room, data.readings[room].slice(0, 4).map(function (r) { return r.date + ' ' + r.time + ' = ' + r.value; }).join(' | '));
  });
  Logger.log('ข้อผิดพลาด: %s', data.errors.length ? data.errors.join(' ; ') : '(ไม่มี)');
}

/** อ่านเลข + ส่งเข้าบอท (ทริกเกอร์รายวันเรียกฟังก์ชันนี้) */
function syncMeterReadingsToBot() {
  const props = PropertiesService.getScriptProperties();
  const botUrl = props.getProperty('BOT_URL') || 'https://hotel-line-bot.onrender.com';
  const adminToken = props.getProperty('ADMIN_TOKEN') || 'apt2025@secret';
  let data;
  try {
    data = fetchLoftMeterReadings_();
  } catch (e) {
    meterSyncAlert_(botUrl, adminToken, '⚠️ ดึงเลขมิเตอร์จาก Apartmentery ไม่สำเร็จ: ' + e.message + '\n(ล็อกอิน Apartmentery หมดอายุหรือหน้าเว็บเปลี่ยน) กรอกเลขสิ้นเดือนเองได้ที่ แม่บ้าน › ค่าไฟ');
    throw e;
  }
  if (Object.keys(data.readings).length === 0) {
    meterSyncAlert_(botUrl, adminToken, '⚠️ ดึงเลขมิเตอร์จาก Apartmentery ไม่ได้เลยสักห้อง: ' + data.errors.slice(0, 3).join(' ; '));
    return;
  }
  const res = UrlFetchApp.fetch(botUrl + '/api/meter/import', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { 'x-admin-token': adminToken },
    payload: JSON.stringify({ readings: data.readings }),
  });
  const code = res.getResponseCode();
  Logger.log('POST /api/meter/import → %s %s', code, res.getContentText().slice(0, 600));
  if (code !== 200) meterSyncAlert_(botUrl, adminToken, '⚠️ ส่งเลขมิเตอร์เข้าบอทไม่สำเร็จ (HTTP ' + code + ') — กรอกเลขสิ้นเดือนเองได้ที่ แม่บ้าน › ค่าไฟ');
  if (data.errors.length) meterSyncAlert_(botUrl, adminToken, '⚠️ ดึงเลขมิเตอร์บางห้องไม่ได้: ' + data.errors.slice(0, 4).join(' ; '));
}

function meterSyncAlert_(botUrl, adminToken, note) {
  try {
    UrlFetchApp.fetch(botUrl + '/api/send-admin-alert', {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { 'x-admin-token': adminToken }, payload: JSON.stringify({ note: note }),
    });
  } catch (e) { Logger.log('ส่งแจ้งเตือนแอดมินไม่สำเร็จ: ' + e.message); }
}

/** ตั้งทริกเกอร์รายวัน ~13:00 (ลบตัวเก่าของฟังก์ชันนี้ก่อน รันซ้ำได้ปลอดภัย) */
function installMeterSyncTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'syncMeterReadingsToBot') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('syncMeterReadingsToBot').timeBased().atHour(13).everyDays(1).create();
  Logger.log('ตั้งทริกเกอร์ syncMeterReadingsToBot รายวัน ~13:00 แล้ว');
}
