"use strict";
// WhatsApp lewat Fonnte (https://docs.fonnte.com/api-send-message/).
const { pool, normPhone } = require("./db");
const Nota = require("./public/nota.js");

const API = process.env.FONNTE_URL || "https://api.fonnte.com";
const DONE = ["selesai", "diambil"];
const GRACE_DAYS = 14;   // lewat dari ini pengingat otomatis tidak dikirim lagi, supaya data lama tidak dikirimi massal
const LAST_HOUR = 19;    // tidak mengirim otomatis mulai jam 19.00 WIB
const MAX_ATTEMPTS = 5;
const DEFAULTS = { token: "", autoNota: false, autoReminder: false, leadDays: 3, hour: 9, template: "" };
const parse = (v) => (typeof v === "string" ? JSON.parse(v) : v);
let notify = () => {};

async function migrate() {
  await pool.query(`CREATE TABLE IF NOT EXISTS wa_config (id TINYINT NOT NULL PRIMARY KEY, data JSON NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS wa_log (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    kind ENUM('nota','reminder') NOT NULL,
    order_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    dedupe_key VARCHAR(90) CHARACTER SET ascii COLLATE ascii_bin NULL UNIQUE,
    phone VARCHAR(20) NOT NULL,
    label VARCHAR(255) NOT NULL,
    status ENUM('sending','sent','failed','unknown') NOT NULL,
    reason VARCHAR(255) NULL,
    attempts INT NOT NULL DEFAULT 1,
    next_try BIGINT NOT NULL DEFAULT 0,
    updated_at BIGINT NOT NULL,
    KEY (updated_at)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
}
async function config() {
  const [r] = await pool.query("SELECT data FROM wa_config WHERE id=1");
  return { ...DEFAULTS, ...(r[0] ? parse(r[0].data) : {}) };
}
async function saveConfig(b) {
  const c = await config();
  if (typeof b.token === "string" && b.token.trim()) {
    if (!/^[\x21-\x7e]{6,200}$/.test(b.token.trim())) return "Token tidak valid.";
    c.token = b.token.trim();
  }
  if (b.clearToken === true) c.token = "";
  for (const k of ["autoNota", "autoReminder"]) if (typeof b[k] === "boolean") c[k] = b[k];
  if (b.leadDays !== undefined) c.leadDays = Math.min(30, Math.max(0, Math.round(Number(b.leadDays) || 0)));
  if (b.hour !== undefined) c.hour = Math.min(LAST_HOUR - 1, Math.max(7, Math.round(Number(b.hour) || 9)));
  if (typeof b.template === "string") c.template = b.template.trim() === Nota.REMINDER ? "" : b.template.trim().slice(0, 2000);
  if (!c.token) c.autoNota = c.autoReminder = false;
  await pool.query("INSERT INTO wa_config VALUES (1,?) ON DUPLICATE KEY UPDATE data=VALUES(data)", [JSON.stringify(c)]);
  nextScan = 0;
  notify();
  return null;
}

const REASONS = [[/token/i, "Token Fonnte salah."], [/disconnect/i, "WhatsApp di Fonnte terputus. Scan ulang QR di fonnte.com."],
  [/quota/i, "Kuota Fonnte habis."], [/target/i, "Nomor WhatsApp tidak valid."]];
const explain = (r) => (REASONS.find(([re]) => re.test(r)) || [0, "Ditolak Fonnte: " + String(r || "tanpa alasan").slice(0, 150)])[1];
async function call(path, token, fields) {
  const r = await fetch(API + path, { method: "POST", headers: { Authorization: token }, body: new URLSearchParams(fields), signal: AbortSignal.timeout(20000) });
  const d = await r.json();
  if (typeof d !== "object" || d === null) throw new Error("jawaban tidak dikenal");
  return d;
}
const accepted = (d) => d.status === true || d.status === "true";
async function test() {
  const { token } = await config();
  if (!token) return { ok: false, message: "Token Fonnte belum diisi." };
  let d;
  try { d = await call("/device", token, {}); } catch { return { ok: false, message: "Fonnte tidak bisa dihubungi. Coba lagi." }; }
  if (!accepted(d)) return { ok: false, message: explain(d.reason) };
  const on = d.device_status === "connect";
  return { ok: on, message: on ? "Tersambung." : "Token benar, tetapi WhatsApp belum tersambung. Scan QR di fonnte.com.", device: String(d.device || ""), quota: d.quota, package: String(d.package || "") };
}

// Mengirim satu pesan dan mencatatnya. Dengan `key`, pesan yang sama tidak pernah terkirim dua kali.
async function deliver({ kind, order, message, key }) {
  const { token } = await config();
  if (!token) return { ok: false, message: "Token Fonnte belum diisi. Buka menu WhatsApp." };
  const phone = normPhone(order.phone);
  if (phone.length < 10 || phone.length > 15) return { ok: false, message: "No. HP pelanggan belum diisi atau tidak valid." };
  const label = [order.customerName, order.plate].filter(Boolean).join(" · ").slice(0, 255), now = Date.now();
  let id;
  const [ins] = await pool.query("INSERT IGNORE INTO wa_log (kind,order_id,dedupe_key,phone,label,status,updated_at) VALUES (?,?,?,?,?,'sending',?)", [kind, order.id, key || null, phone, label, now]);
  if (ins.affectedRows) id = ins.insertId;
  else {
    // Sudah pernah dicoba: hanya yang pasti gagal yang boleh diulang.
    const [up] = await pool.query("UPDATE wa_log SET status='sending',phone=?,label=?,attempts=attempts+1,updated_at=? WHERE dedupe_key=? AND status='failed'", [phone, label, now, key]);
    if (!up.affectedRows) return { ok: false, message: "Pesan ini sudah pernah dikirim." };
    const [r] = await pool.query("SELECT id FROM wa_log WHERE dedupe_key=?", [key]); id = r[0].id;
  }
  let status, reason = null;
  try {
    const d = await call("/send", token, { target: phone, message, countryCode: "0" });
    if (accepted(d)) status = "sent"; else { status = "failed"; reason = explain(d.reason); }
  } catch (e) {
    // Sambungan ditolak berarti pesan belum sampai. Selain itu (mis. timeout) mungkin sudah diterima, jadi tidak diulang otomatis.
    const before = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"].includes(e.cause && e.cause.code);
    status = before ? "failed" : "unknown";
    reason = before ? "Fonnte tidak bisa dihubungi." : "Jawaban Fonnte tidak diterima. Cek riwayat di fonnte.com sebelum mengirim ulang.";
  }
  await pool.query("UPDATE wa_log SET status=?,reason=?,next_try=?,updated_at=? WHERE id=?", [status, reason, status === "failed" ? Date.now() + 36e5 : 0, Date.now(), id]);
  notify();
  return { ok: status === "sent", message: reason || "Pesan masuk antrian WhatsApp." };
}

async function shop() {
  const [r] = await pool.query("SELECT data FROM docs WHERE collection='settings' AND id='bengkel'");
  return r[0] ? parse(r[0].data) : {};
}
async function getOrder(id) {
  const [r] = await pool.query("SELECT data FROM docs WHERE collection='orders' AND id=?", [id]);
  return r[0] ? { ...parse(r[0].data), id } : null;
}
async function sendNota(id, auto) {
  const o = await getOrder(id);
  if (!o) return { ok: false, message: "Servis tidak ditemukan." };
  return deliver({ kind: "nota", order: o, message: Nota.wa(o, await shop()), key: auto ? "nota:" + id : null });
}
// Dipanggil setelah servis disimpan: kirim nota sekali saat servis selesai dan baru saja lunas.
async function orderSaved(id, prev, next) {
  const ready = (o) => !!(o && o.paid && DONE.includes(o.status));
  if (next.contoh || !ready(next) || ready(prev)) return;
  if ((await config()).autoNota) await sendNota(id, true);
}

// Servis terakhir setiap mobil yang jadwal berikutnya ada di antara dua tanggal.
async function schedule(from, to) {
  const s = await shop(), last = new Map();
  const [os] = await pool.query("SELECT id,data FROM docs WHERE collection='orders'");
  for (const r of os) {
    const o = { ...parse(r.data), id: r.id }, k = String(o.plate || "").replace(/\s/g, "");
    if (!k || o.contoh) continue;
    const p = last.get(k);
    if (!p || String(o.createdAt) > String(p.createdAt)) last.set(k, o);
  }
  const [cs] = await pool.query("SELECT id,data FROM docs WHERE collection='customers'");
  const cust = new Map(cs.map((c) => [c.id, parse(c.data)]));
  const list = [];
  for (const o of last.values()) {
    if (!DONE.includes(o.status) || !o.doneAt) continue; // mobil sedang di bengkel
    const c = cust.get(o.customerId);
    if (c && c.noReminder) continue;
    if (c && c.phone) o.phone = c.phone;
    const due = Nota.nextDate(o, s);
    if (due >= from && due <= to) list.push({ due, order: o });
  }
  return { shop: s, list: list.sort((a, b) => (a.due < b.due ? -1 : 1)) };
}
async function sendReminder(id) {
  const { shop: s, list } = await schedule("0000-00-00", "9999-99-99");
  const x = list.find((v) => v.order.id === id);
  if (!x) return { ok: false, message: "Mobil ini sudah diservis lagi atau pengingatnya dimatikan." };
  return deliver({ kind: "reminder", order: x.order, message: Nota.reminder((await config()).template, x.order, s), key: "reminder:" + id });
}

let nextScan = 0, busy = false;
async function tick(now = Date.now()) { // satu pesan per menit, supaya nomor bengkel tidak dianggap spam
  if (busy || now < nextScan) return null;
  busy = true;
  try {
    const c = await config();
    const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: Nota.TZ, hour: "2-digit", hourCycle: "h23" }).format(now));
    if (!c.token || !c.autoReminder || hour < c.hour || hour >= LAST_HOUR) return null;
    const today = Nota.ymd(now), { list } = await schedule(Nota.addDays(today, -GRACE_DAYS), Nota.addDays(today, c.leadDays));
    const [log] = await pool.query("SELECT order_id,status,attempts,next_try FROM wa_log WHERE kind='reminder'");
    const seen = new Map(log.map((l) => [l.order_id, l]));
    const x = list.find(({ order }) => {
      const l = seen.get(order.id), p = normPhone(order.phone).length;
      return p >= 10 && p <= 15 && (!l || (l.status === "failed" && l.attempts < MAX_ATTEMPTS && Number(l.next_try) <= now));
    });
    if (!x) { nextScan = now + 15 * 60000; return null; }
    return await sendReminder(x.order.id);
  } finally { busy = false; }
}

async function overview() {
  const c = await config(), today = Nota.ymd(Date.now());
  const { shop: s, list } = await schedule(Nota.addDays(today, -60), Nota.addDays(today, 30));
  const [log] = await pool.query("SELECT id,kind,order_id AS orderId,phone,label,status,reason,updated_at AS at FROM wa_log ORDER BY updated_at DESC LIMIT 50");
  const [sent] = await pool.query("SELECT order_id,status FROM wa_log WHERE kind='reminder'");
  const st = new Map(sent.map((x) => [x.order_id, x.status]));
  const { token, template, ...rest } = c;
  return { ...rest, hasToken: !!token, template: template || Nota.REMINDER, months: Nota.months(s), graceDays: GRACE_DAYS, today,
    due: list.map(({ due, order: o }) => ({ id: o.id, due, name: o.customerName, plate: o.plate, vehicle: o.vehicle, phone: normPhone(o.phone), status: st.get(o.id) || null })),
    log: log.map((l) => ({ ...l, at: Number(l.at) })) };
}
function start(onChange) {
  notify = onChange;
  setInterval(() => tick().catch((e) => console.error("Pengingat WA:", e.message)), 60000).unref();
}
module.exports = { migrate, saveConfig, test, sendNota, sendReminder, orderSaved, overview, tick, start };
