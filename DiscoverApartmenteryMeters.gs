/**
 * DiscoverApartmenteryMeters.gs — สำรวจว่าเลขมิเตอร์ไฟของห้อง The Loft อยู่หน้าไหนของ Apartmentery
 *
 * สำคัญ: ห้อง The Loft ถูกจดมิเตอร์ในสาขา "ณัฐนาฏ" (branch 5167) ไม่ใช่สาขา The Loft (6801 = APARTMENTERY_BRANCH_ID)
 * อ่านอย่างเดียว: ใช้ GET เท่านั้น ไม่กรอก/ส่งฟอร์ม ไม่แก้ข้อมูลใด ๆ
 *
 * วิธีใช้: เปิด Apps Script editor → เลือกฟังก์ชัน discoverApartmenteryMeters → Run → เปิด Execution log
 *         แล้วคัดลอก log ทั้งหมดส่งให้ Claude (มีชื่อผู้เช่าได้บางส่วนจากหน้าตาราง — ตรวจก่อนส่งถ้าไม่สะดวก)
 */
function discoverApartmenteryMeters() {
  const NATNART = '5167';
  const LOFT_ROOMS = ['103', '108', '113', '203', '204', '205', '209', '210', '214', '300'];
  const METER_RE = /meter|elect|utilit|มิเตอร์|ค่าไฟ|จดเลข/i;
  const BAD_RE = /delete|remove|logout|signout|cancel|destroy/i;

  const get = function (path) {
    try {
      const res = _apartmenteryFetch_(path, { method: 'get' });
      return { code: res.getResponseCode(), html: res.getContentText() };
    } catch (e) {
      return { code: 'ERR ' + e.message, html: '' };
    }
  };
  const anchors = function (html) {
    const out = [], re = /<a\b[^>]*href="([^"#]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = re.exec(html)) !== null) out.push({ href: m[1], text: m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() });
    return out;
  };
  const strip = function (html) { return html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ''); };

  // 1) หน้าตั้งต้นของสาขา ณัฐนาฏ (และสาขา The Loft เพื่อเทียบโครงเมนู)
  const roots = ['/user/branch/' + NATNART, '/user/branch/' + NATNART + '/unit', '/user/branch/' + APARTMENTERY_BRANCH_ID];
  const meterLinks = {}, unitIds = {}, menu = {};
  roots.forEach(function (path) {
    const r = get(path);
    Logger.log('GET %s → %s (%s ตัวอักษร)', path, r.code, r.html.length);
    anchors(r.html).forEach(function (a) {
      if (a.href.indexOf('/user/') === 0 && !BAD_RE.test(a.href)) menu[a.href] = a.text.slice(0, 40);
      if (METER_RE.test(a.href + ' ' + a.text) && !BAD_RE.test(a.href)) meterLinks[a.href] = a.text;
      // รหัสห้อง (unit id) ของห้อง The Loft ในสาขา ณัฐนาฏ
      const um = a.href.match(/\/user\/branch\/5167\/unit\/(\d+)/);
      if (um) LOFT_ROOMS.forEach(function (room) { if (new RegExp('(^|\\D)' + room + '(\\D|$)').test(a.text)) unitIds[room] = um[1] + ' ← "' + a.text.slice(0, 30) + '"'; });
    });
  });
  Logger.log('เมนู/ลิงก์ภายใน (%s): %s', Object.keys(menu).length, JSON.stringify(menu).slice(0, 5000));
  Logger.log('ลิงก์ที่เกี่ยวกับมิเตอร์: %s', JSON.stringify(meterLinks));
  Logger.log('unit id ของห้อง The Loft ในสาขา ณัฐนาฏ: %s', JSON.stringify(unitIds));

  // 2) เดาชื่อหน้าที่พบบ่อย (GET อย่างเดียว บันทึกแค่รหัสตอบกลับ)
  ['/meter', '/meters', '/meter-reading', '/electricity', '/utility', '/utilities', '/invoice/meter'].forEach(function (suffix) {
    const p = '/user/branch/' + NATNART + suffix, r = get(p);
    Logger.log('เดาหน้า %s → %s', p, r.code);
    if (r.code === 200 && !meterLinks[p]) meterLinks[p] = '(เดา)';
  });

  // 3) เปิดหน้ามิเตอร์ที่เจอ (ไม่เกิน 4 หน้า) ดูโครงสร้าง: ฟอร์ม/ช่องกรอก/ตัวเลือกเดือน/แถวตาราง
  Object.keys(meterLinks).filter(function (h) { return h.indexOf('/user/') === 0; }).slice(0, 4).forEach(function (path) {
    const r = get(path), html = strip(r.html);
    Logger.log('==== GET %s → %s ====', path, r.code);
    Logger.log('forms/inputs/selects: %s', (html.match(/<(input|select|form)\b[^>]*>/gi) || []).slice(0, 40).join('\n'));
    Logger.log('ตัวเลือกใน select: %s', (html.match(/<option\b[^>]*>[\s\S]*?<\/option>/gi) || []).slice(0, 24).join(' ').replace(/\s+/g, ' '));
    const rows = html.match(/<tr\b[\s\S]*?<\/tr>/gi) || [];
    Logger.log('จำนวนแถวตาราง: %s', rows.length);
    Logger.log('แถวตัวอย่าง: %s', rows.slice(0, 6).join('\n').replace(/\s+/g, ' ').slice(0, 4000));
    const hits = LOFT_ROOMS.filter(function (room) { return html.indexOf('>' + room + '<') >= 0 || html.indexOf(room + ' ') >= 0; });
    Logger.log('พบเลขห้อง The Loft ในหน้านี้: %s', hits.join(','));
  });
}
