/**
 * MeterSync.gs — ยกเลิกการดึงเลขมิเตอร์จาก Apartmentery แล้ว
 * เหลือฟังก์ชันไว้ให้ทริกเกอร์รายวันเดิมลบตัวเองในรอบถัดไป
 */
function syncMeterReadingsToBot() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'syncMeterReadingsToBot') ScriptApp.deleteTrigger(t);
  });
}
