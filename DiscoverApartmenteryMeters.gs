/**
 * DiscoverApartmenteryMeters.gs — สำรวจว่า Apartmentery เก็บเลขมิเตอร์ไฟไว้หน้าไหน
 * อ่านอย่างเดียว (GET เท่านั้น) ไม่แก้ข้อมูลใด ๆ
 *
 * วิธีใช้: เปิด Apps Script editor → เลือกฟังก์ชัน discoverApartmenteryMeters → Run
 * แล้วคัดลอก Execution log ทั้งหมดส่งให้ Claude
 */
function discoverApartmenteryMeters() {
  const branch = '/user/branch/' + APARTMENTERY_BRANCH_ID;
  const pages = [branch, branch + '/unit', branch + '/unit/' + ROOM_TO_UNIT_ID['205']];
  const found = {};

  pages.forEach(function (path) {
    const res = _apartmenteryFetch_(path, { method: 'get' });
    Logger.log('GET %s → %s', path, res.getResponseCode());
    const re = /<a\b[^>]*href="([^"#]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    const html = res.getContentText();
    let m;
    while ((m = re.exec(html)) !== null) {
      const text = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      if (/meter|elect|utilit|มิเตอร์|ค่าไฟ|จดเลข/i.test(m[1] + ' ' + text)) found[m[1]] = text;
    }
  });

  const links = Object.keys(found);
  Logger.log('ลิงก์ที่เกี่ยวกับมิเตอร์: %s', JSON.stringify(found));

  // เปิดดูโครงหน้า (ไม่เกิน 3 หน้า) — เฉพาะลิงก์ภายในที่ไม่ใช่ action ลบ
  links.filter(function (h) { return h.indexOf('/user/') === 0 && !/delete|remove/i.test(h); })
    .slice(0, 3)
    .forEach(function (path) {
      const res = _apartmenteryFetch_(path, { method: 'get' });
      const html = res.getContentText().replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, '');
      const fields = html.match(/<(input|select|form)\b[^>]*>/gi) || [];
      const rows = html.match(/<tr\b[\s\S]*?<\/tr>/gi) || [];
      Logger.log('GET %s → %s', path, res.getResponseCode());
      Logger.log('fields: %s', fields.slice(0, 40).join('\n'));
      Logger.log('rows: %s', rows.slice(0, 5).join('\n').slice(0, 4000));
    });
}
