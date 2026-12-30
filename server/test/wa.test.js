"use strict";
// Memakai Fonnte tiruan di mesin sendiri. DB_NAME harus berakhiran _test; isinya dihapus.
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
if (!/_test$/.test(process.env.DB_NAME || "")) throw new Error("Set DB_NAME ke database khusus uji (berakhiran _test).");
const got = []; let reply;
const fake = http.createServer((q, r) => {
  let b = ""; q.on("data", (c) => (b += c)).on("end", () => {
    got.push({ url: q.url, auth: q.headers.authorization, ...Object.fromEntries(new URLSearchParams(b)) });
    if (reply === "putus") return q.socket.destroy();
    r.end(JSON.stringify(reply));
  });
});
const Nota = require("../public/nota.js");
let wa, db;
const put = (col, id, d) => db.pool.query("REPLACE INTO docs (collection,id,data) VALUES (?,?,?)", [col, id, JSON.stringify(d)]);
const NOW = Date.parse("2026-12-30T03:00:00Z"); // 10.00 WIB
const order = (x) => ({ no: "WO-1", plate: "H 1 AB", vehicle: "Avanza", customerName: "Budi", customerId: "c1", phone: "0812-0000-0001", status: "diambil", paid: true, payMethod: "QRIS",
  createdAt: "2026-07-01T01:00:00Z", doneAt: "2026-07-01T03:00:00Z", services: [{ name: "Ganti oli", price: 50000 }], parts: [{ name: "Oli", qty: 2, price: 100000 }], discount: 10000, ...x });
before(async () => {
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  process.env.FONNTE_URL = "http://127.0.0.1:" + fake.address().port;
  db = require("../db"); wa = require("../wa");
  await db.migrate(); await wa.migrate();
});
beforeEach(async () => {
  for (const t of ["docs", "wa_log", "wa_config"]) await db.pool.query("DELETE FROM " + t);
  got.length = 0; reply = { status: true, id: ["1"] };
  assert.equal(await wa.saveConfig({ token: "token-uji-123", autoReminder: true, autoNota: true, leadDays: 3, hour: 9 }), null);
});
after(async () => { fake.closeAllConnections(); fake.close(); await db.pool.end(); });

test("tanggal servis berikutnya", () => {
  assert.equal(Nota.addMonths("2026-08-31", 6), "2027-02-28");
  assert.equal(Nota.nextDate({ doneAt: "2026-06-30T18:00:00Z" }, {}), "2027-01-01"); // sudah 1 Juli di WIB
  assert.equal(Nota.nextDate({ doneAt: "2026-06-30T18:00:00Z", nextDate: "2026-10-05" }, {}), "2026-10-05");
  assert.equal(Nota.nextKm({ nextKm: "75.000" }), "75.000");
});
test("isi dan tujuan nota", async () => {
  await put("orders", "o1", order());
  assert.equal((await wa.sendNota("o1", false)).ok, true);
  const m = got[0];
  assert.deepEqual([m.url, m.auth, m.target, m.countryCode], ["/send", "token-uji-123", "6281200000001", "0"]);
  assert.match(m.message, /Subtotal: Rp 250\.000\nDiskon: -Rp 10\.000\n\*TOTAL: Rp 240\.000\*\nStatus: LUNAS \(QRIS\)/);
  assert.match(m.message, /Servis berikutnya: 1 Januari 2027/);
});
test("nota otomatis hanya sekali, saat baru lunas", async () => {
  await put("orders", "o1", order());
  await wa.orderSaved("o1", order({ paid: false }), order());
  await wa.orderSaved("o1", order({ paid: false }), order());
  await wa.orderSaved("o1", order(), order());
  await wa.orderSaved("o1", null, order({ contoh: true }));
  assert.equal(got.length, 1);
});
test("pengingat otomatis terkirim sekali saja", async () => {
  await put("orders", "o1", order());
  await Promise.all([wa.tick(NOW), wa.tick(NOW)]);
  await wa.saveConfig({}); await wa.tick(NOW + 60000);
  assert.equal(got.length, 1);
  assert.match(got[0].message, /Halo Budi[\s\S]*Avanza \(H 1 AB\)[\s\S]*1 Januari 2027/);
});
for (const [name, setup] of Object.entries({
  "belum waktunya": () => put("orders", "o1", order({ doneAt: "2026-07-20T03:00:00Z" })),
  "sudah lewat lebih dari 14 hari": () => put("orders", "o1", order({ doneAt: "2026-05-01T03:00:00Z" })),
  "mobil sedang di bengkel lagi": async () => { await put("orders", "o1", order()); await put("orders", "o2", order({ plate: "H 1  AB", status: "antri", createdAt: "2026-12-29T01:00:00Z", doneAt: undefined })); },
  "pelanggan menolak pengingat": async () => { await put("orders", "o1", order()); await put("customers", "c1", { name: "Budi", noReminder: true }); },
  "data contoh": () => put("orders", "o1", order({ contoh: true })),
  "nomor kosong": () => put("orders", "o1", order({ phone: "" })),
})) test("pengingat tidak dikirim: " + name, async () => { await setup(); await wa.saveConfig({}); await wa.tick(NOW); assert.equal(got.length, 0); });
test("di luar jam kirim atau dimatikan", async () => {
  await put("orders", "o1", order());
  await wa.tick(Date.parse("2026-12-30T01:59:00Z")); await wa.tick(Date.parse("2026-12-30T12:00:00Z"));
  await wa.saveConfig({ autoReminder: false }); await wa.tick(NOW);
  assert.equal(got.length, 0);
});
test("ditolak Fonnte: alasan dicatat dan dicoba lagi sejam kemudian", async () => {
  await put("orders", "o1", order()); reply = { status: false, reason: "insufficient quota" };
  assert.match((await wa.tick(NOW)).message, /Kuota/);
  await wa.saveConfig({}); await wa.tick(NOW + 60000); assert.equal(got.length, 1);
  await db.pool.query("UPDATE wa_log SET next_try=0"); reply = { status: true };
  await wa.saveConfig({}); assert.equal((await wa.tick(NOW + 72e5)).ok, true);
});
test("jawaban terputus: tidak dikirim ulang", async () => {
  await put("orders", "o1", order()); reply = "putus";
  assert.equal((await wa.tick(NOW)).ok, false); reply = { status: true };
  await wa.saveConfig({}); await wa.tick(NOW + 72e5);
  assert.equal(got.length, 1); assert.equal((await wa.overview()).log[0].status, "unknown");
});
test("token tidak pernah ikut terkirim ke halaman", async () => {
  const o = await wa.overview();
  assert.equal(o.hasToken, true); assert.ok(!JSON.stringify(o).includes("token-uji"));
  await wa.saveConfig({ clearToken: true }); assert.equal((await wa.overview()).autoReminder, false);
});
test("cek sambungan", async () => {
  reply = { status: true, device: "62812", device_status: "disconnect", quota: 5 };
  assert.equal((await wa.test()).ok, false);
  reply = { ...reply, device_status: "connect" }; assert.equal((await wa.test()).ok, true);
});
