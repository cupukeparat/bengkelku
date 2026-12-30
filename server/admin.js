"use strict";
// Membuat akun admin, atau membuat PIN baru kalau nomornya sudah terdaftar.
// Pakai: npm run admin -- "Nama Admin" 08123456789
const { pool, migrate, hashPin, newPin, normPhone, newId } = require("./db");
(async () => {
  const [name, rawPhone] = process.argv.slice(2);
  const phone = normPhone(rawPhone);
  if (!name || phone.length < 10 || phone.length > 15) {
    console.error('Pakai: npm run admin -- "Nama Admin" 08123456789');
    process.exitCode = 1;
    return;
  }
  await migrate();
  const pin = newPin();
  await pool.query(
    `INSERT INTO users (id,name,phone,role,pin_hash) VALUES (?,?,?,'admin',?)
     ON DUPLICATE KEY UPDATE name=VALUES(name), role='admin', active=1, pin_hash=VALUES(pin_hash), must_change=1`,
    [newId(), name, phone, await hashPin(pin)]);
  await pool.query("DELETE s FROM sessions s JOIN users u ON u.id=s.user_id WHERE u.phone=?", [phone]);
  console.log(`Admin : ${name}\nNo. HP: ${phone}\nPIN   : ${pin}\nPIN ini wajib diganti saat pertama masuk.`);
})().catch((e) => { console.error(e.message); process.exitCode = 1; }).finally(() => pool.end());
