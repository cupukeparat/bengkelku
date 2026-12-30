"use strict";
// Butuh database kosong khusus uji: DB_NAME harus berakhiran _test. Isinya dihapus.
const { test, before, after } = require("node:test");
const assert = require("node:assert");
if (!/_test$/.test(process.env.DB_NAME || "")) throw new Error("Set DB_NAME ke database khusus uji (berakhiran _test).");
const { pool, migrate, hashPin } = require("../db");
const { server } = require("../server");
let base;
const jar = {};
async function call(who, method, url, body, headers) {
  const r = await fetch(base + "/api/" + url, { method, headers: { ...(jar[who] ? { cookie: jar[who] } : {}), ...(body ? { "content-type": "application/json" } : {}), ...headers }, body: body && JSON.stringify(body) });
  const c = r.headers.get("set-cookie"); if (c) jar[who] = c.split(";")[0];
  return { status: r.status, body: await r.json() };
}
before(async () => {
  await migrate(); await require("../wa").migrate();
  for (const t of ["sessions", "users", "docs", "expense_files"]) await pool.query("DELETE FROM " + t);
  await pool.query("INSERT INTO users (id,name,phone,role,pin_hash) VALUES ('a1','Eko','628111111111','admin',?)", [await hashPin("482913")]);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = "http://127.0.0.1:" + server.address().port;
});
after(async () => { server.closeAllConnections(); server.close(); await pool.end(); });

test("alur lengkap admin dan montir", async (t) => {
  await t.test("tanpa login ditolak", async () => {
    for (const u of ["me", "data/orders", "events", "wa"]) assert.equal((await call("x", "GET", u)).status, 401);
  });
  await t.test("PIN awal wajib diganti", async () => {
    assert.equal((await call("admin", "POST", "login", { phone: "0811-1111-111", pin: "482913" })).body.mustChange, true);
    assert.equal((await call("admin", "GET", "data/orders")).body.code, "must_change");
    assert.equal((await call("admin", "POST", "pin", { pin: "123456" })).status, 400);
    assert.equal((await call("admin", "POST", "pin", { pin: "735194" })).status, 200);
    assert.equal((await call("admin", "GET", "data/orders")).status, 200);
  });
  await t.test("buat montir, nomor ganda ditolak", async () => {
    const r = await call("admin", "POST", "users", { name: "Joko", phone: "081222222222", role: "montir" });
    assert.match(r.body.pin, /^\d{6}$/);
    assert.equal((await call("admin", "POST", "users", { name: "X", phone: "6281222222222", role: "montir" })).status, 409);
    await call("joko", "POST", "login", { phone: "081222222222", pin: r.body.pin });
    assert.equal((await call("joko", "POST", "pin", { pin: "604817" })).status, 200);
  });
  await t.test("hash PIN tidak pernah dikirim", async () => {
    assert.ok(!/pin_?hash|salt/i.test(JSON.stringify((await call("admin", "GET", "data/pengguna")).body)));
    assert.ok(!/phone/.test(JSON.stringify((await call("joko", "GET", "data/pengguna")).body)));
  });
  await t.test("batas akses montir dijaga server", async () => {
    await call("admin", "PUT", "data/expenses/e1", { amount: 5 });
    await call("admin", "PUT", "data/parts/p1", { name: "Oli", stock: 10, buyPrice: 100, sellPrice: 150 });
    await call("admin", "PUT", "data/orders/o1", { status: "antri", plate: "H 1 AB", paid: false, discount: 0, mechanic: "" });
    await call("admin", "PUT", "data/orders/o2", { status: "antri", mechanic: "Budi" });
    assert.equal((await call("joko", "GET", "data/expenses")).status, 403);
    assert.equal((await call("joko", "GET", "data/parts")).body[0].buyPrice, undefined);
    for (const [m, u, b] of [["PUT", "data/settings/bengkel", { name: "x" }], ["PUT", "data/expenses/e2", { amount: 1 }], ["DELETE", "data/orders/o1"], ["PUT", "data/orders/baru", { status: "antri" }],
      ["PUT", "data/orders/o2", { status: "selesai" }], ["PUT", "data/orders/o1", { status: "diambil" }], ["PUT", "wa", { autoNota: true }], ["POST", "wa/nota/o1", {}], ["PATCH", "data/parts/p1", { sellPrice: 1 }], ["POST", "users", { name: "Z", phone: "081299999999", role: "admin" }]])
      assert.equal((await call("joko", m, u, b)).status, 403, m + " " + u);
    assert.equal((await call("joko", "PUT", "data/orders/o1", { status: "dikerjakan", mechanic: "Joko", paid: true, discount: 999 })).status, 200);
    const o = (await call("admin", "GET", "data/orders")).body.find((x) => x.id === "o1");
    assert.deepEqual([o.status, o.mechanic, o.paid, o.discount, o.plate], ["dikerjakan", "Joko", false, 0, "H 1 AB"]);
  });
  await t.test("potong stok serentak tidak saling menimpa", async () => {
    await Promise.all(Array.from({ length: 8 }, (_, i) => call(i % 2 ? "joko" : "admin", "PATCH", "data/parts/p1", { stock: { inc: -1 } })));
    assert.equal((await call("admin", "GET", "data/parts")).body[0].stock, 2);
  });
  await t.test("perubahan dikirim langsung ke perangkat lain", async () => {
    const r = await fetch(base + "/api/events", { headers: { cookie: jar.joko } }), rd = r.body.getReader();
    await rd.read();
    await call("admin", "PUT", "data/expenses/e3", { amount: 1 });
    await call("admin", "PATCH", "data/parts/p1", { minStock: 1 });
    assert.equal(new TextDecoder().decode((await rd.read()).value), "data: parts\n\n");
    await rd.cancel();
  });
  await t.test("dokumen faktur pajak", async () => {
    const pdf = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.from([0, 255, 128, 39, 92])]);
    const up = async (who, type, body, id = "b1") => {
      const r = await fetch(base + "/api/files/" + id, { method: "POST", headers: { cookie: jar[who], "content-type": type, "x-file-name": encodeURIComponent("Faktur é (1).pdf") }, body });
      return { status: r.status, body: await r.json() };
    };
    const get = (who, id) => fetch(base + "/api/files/" + id, { headers: jar[who] ? { cookie: jar[who] } : {} });
    assert.equal((await up("joko", "application/pdf", pdf)).status, 403);
    assert.equal((await up("admin", "text/html", pdf)).status, 415);
    assert.equal((await up("admin", "image/png", pdf)).status, 415);
    assert.equal((await up("admin", "application/pdf", Buffer.concat([pdf, Buffer.alloc(10 * 1024 * 1024)]))).status, 413);
    const f1 = (await up("admin", "application/pdf", pdf)).body;
    assert.equal(f1.name, "Faktur é (1).pdf");
    await call("admin", "PUT", "data/expenses/b1", { amount: 1, taxInvoice: true, taxFile: f1 });
    const r = await get("admin", f1.id);
    assert.equal(r.headers.get("content-type"), "application/pdf");
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), pdf);
    assert.equal((await get("joko", f1.id)).status, 403);
    assert.equal((await get("x", f1.id)).status, 401);
    const f2 = (await up("admin", "application/pdf", pdf)).body; // diganti: yang lama hilang
    await call("admin", "PUT", "data/expenses/b1", { amount: 1, taxInvoice: true, taxFile: f2 });
    assert.deepEqual([(await get("admin", f1.id)).status, (await get("admin", f2.id)).status], [404, 200]);
    await call("admin", "DELETE", "data/expenses/b1");
    assert.equal((await get("admin", f2.id)).status, 404);
  });
  await t.test("form lintas situs ditolak", async () => {
    const r = await fetch(base + "/api/logout", { method: "POST", headers: { cookie: jar.admin, "content-type": "text/plain" }, body: "{}" });
    assert.equal(r.status, 415);
  });
  await t.test("akun nonaktif langsung kehilangan akses", async () => {
    const id = (await call("admin", "GET", "data/pengguna")).body.find((u) => u.name === "Joko").id;
    assert.equal((await call("admin", "PATCH", "users/" + id, { name: "Joko", phone: "081222222222", role: "montir", active: false })).status, 200);
    assert.equal((await call("joko", "GET", "me")).status, 401);
    assert.equal((await call("admin", "DELETE", "users/a1")).status, 400);
  });
  await t.test("salah PIN 5 kali dikunci, juga kalau serentak", async () => {
    const rs = await Promise.all(Array.from({ length: 8 }, () => call("z", "POST", "login", { phone: "081222222222", pin: "000001" })));
    assert.equal(rs.filter((r) => r.status === 401).length, 5);
    assert.equal(rs.filter((r) => r.status === 429).length, 3);
  });
  await t.test("logout mencabut sesi", async () => {
    const old = jar.admin; await call("admin", "POST", "logout", {});
    jar.old = old; assert.equal((await call("old", "GET", "me")).status, 401);
  });
});
