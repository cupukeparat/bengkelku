"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { pool, migrate, hashPin, checkPin, weakPin, newPin, normPhone, newId } = require("./db");

const wa = require("./wa");

const COLLECTIONS = ["orders", "customers", "parts", "expenses", "settings"];
const SESSION_MS = 30 * 864e5;
const MAX_BODY = 256 * 1024;
const MAX_FILE = 10 * 1024 * 1024;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
// Aktifkan TRUST_PROXY=1 hanya kalau server ini berada di belakang reverse proxy (Caddy/Nginx).
const TRUST_PROXY = process.env.TRUST_PROXY === "1";
const SECURE = process.env.COOKIE_SECURE === "1";
const INDEX = fs.readFileSync(path.join(__dirname, "public", "index.html"));
const NOTA_JS = fs.readFileSync(path.join(__dirname, "public", "nota.js"));

class HttpError extends Error {
  constructor(status, code, message) { super(message || code); this.status = status; this.code = code; }
}
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const parse = (v) => (typeof v === "string" ? JSON.parse(v) : v);

function send(res, status, body, headers) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}
async function readRaw(req, max, message) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > max) throw new HttpError(413, "too_large", message); chunks.push(c); }
  return Buffer.concat(chunks);
}
async function readBody(req) {
  // Wajib JSON: form dari situs lain tidak bisa mengirim tipe ini tanpa izin CORS.
  if (!/^application\/json/i.test(req.headers["content-type"] || "")) throw new HttpError(415, "bad_type");
  const raw = await readRaw(req, MAX_BODY);
  let b; try { b = JSON.parse(raw.toString("utf8")); } catch { throw new HttpError(400, "bad_json"); }
  if (!isObj(b)) throw new HttpError(400, "bad_json");
  return b;
}

// ---------- sesi & login ----------
function cookieToken(req) {
  const m = /(?:^|;\s*)bengkel_sesi=([0-9a-f]{64})/.exec(req.headers.cookie || "");
  return m && m[1];
}
const cookie = (v, maxAge) => `bengkel_sesi=${v}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${SECURE ? "; Secure" : ""}`;
async function currentUser(req) {
  const t = cookieToken(req);
  if (!t) return null;
  const [r] = await pool.query(
    "SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>? AND u.active=1", [sha(t), Date.now()]);
  return r[0] || null;
}
const publicMe = (u) => ({ id: u.id, name: u.name, role: u.role, mustChange: !!u.must_change });

const fails = new Map(); // kunci -> {n, until}
const clientIp = (req) => (TRUST_PROXY && String(req.headers["x-forwarded-for"] || "").split(",").pop().trim()) || req.socket.remoteAddress;
setInterval(() => { const now = Date.now(); for (const [k, v] of fails) if (v.until < now) fails.delete(k); }, 60000).unref();
function assertNotLocked(keys) {
  for (const [k, max] of keys) {
    const f = fails.get(k);
    if (f && f.n >= max && f.until > Date.now())
      throw new HttpError(429, "locked", `Terlalu banyak percobaan salah. Coba lagi dalam ${Math.ceil((f.until - Date.now()) / 60000)} menit.`);
  }
}
function addFail(keys) {
  for (const [k] of keys) {
    let f = fails.get(k);
    if (!f || f.until < Date.now()) f = { n: 0 };
    f.n++; f.until = Date.now() + 5 * 60000; fails.set(k, f);
  }
}
let dummyHash;
async function login(req, res) {
  const b = await readBody(req);
  const phone = normPhone(b.phone), pin = String(b.pin || "");
  const keys = [["p:" + phone, 5], ["i:" + clientIp(req), 20]];
  assertNotLocked(keys);
  addFail(keys); // dihitung dulu supaya percobaan serentak tidak lolos; dihapus kalau PIN benar
  const [r] = await pool.query("SELECT * FROM users WHERE phone=?", [phone]);
  const u = r[0];
  dummyHash = dummyHash || await hashPin("000000");
  const ok = await checkPin(pin, u ? u.pin_hash : dummyHash);
  if (!u || !ok) throw new HttpError(401, "bad_login", "No. HP atau PIN salah.");
  if (!u.active) throw new HttpError(403, "inactive", "Akun ini dinonaktifkan. Hubungi admin.");
  fails.delete(keys[0][0]); fails.delete(keys[1][0]);
  const token = crypto.randomBytes(32).toString("hex");
  await pool.query("DELETE FROM sessions WHERE expires_at<?", [Date.now()]);
  await pool.query("INSERT INTO sessions VALUES (?,?,?)", [sha(token), u.id, Date.now() + SESSION_MS]);
  await pool.query("UPDATE users SET last_login=UTC_TIMESTAMP() WHERE id=?", [u.id]);
  broadcast("pengguna");
  send(res, 200, publicMe(u), { "Set-Cookie": cookie(token, SESSION_MS / 1000) });
}

// ---------- sinkron langsung (Server-Sent Events) ----------
const clients = new Set();
function broadcast(col) {
  for (const c of clients) if (!["expenses", "wa"].includes(col) || c.role === "admin") c.res.write(`data: ${col}\n\n`);
}
function dropUser(id) { for (const c of clients) if (c.id === id) c.res.end(); }
setInterval(() => { for (const c of clients) c.res.write(": ping\n\n"); }, 25000).unref();

// ---------- pengguna ----------
const iso = (d) => (d ? new Date(d).toISOString() : null);
async function listUsers(me) {
  const [r] = await pool.query("SELECT id,name,phone,role,active,must_change,DATE_FORMAT(last_login,'%Y-%m-%dT%H:%i:%sZ') AS last_login FROM users");
  return r.map((u) => (me.role === "admin"
    ? { id: u.id, name: u.name, phone: u.phone, role: u.role, active: !!u.active, mustChange: !!u.must_change, lastLogin: iso(u.last_login) }
    : { id: u.id, name: u.name, role: u.role, active: !!u.active }));
}
function userFields(b) {
  const name = String(b.name || "").trim(), phone = normPhone(b.phone);
  if (!name || name.length > 120) throw new HttpError(400, "invalid", "Nama tidak valid.");
  if (phone.length < 10 || phone.length > 15) throw new HttpError(400, "invalid", "No. HP tidak valid.");
  if (b.role !== "admin" && b.role !== "montir") throw new HttpError(400, "invalid", "Peran tidak valid.");
  return { name, phone, role: b.role };
}
const dupPhone = (e) => { throw e.code === "ER_DUP_ENTRY" ? new HttpError(409, "duplicate", "No. HP itu sudah dipakai pengguna lain.") : e; };

async function users(req, res, me, id, action) {
  if (me.role !== "admin") throw new HttpError(403, "forbidden");
  if (req.method === "POST" && !id) {
    const f = userFields(await readBody(req)), pin = newPin(), nid = newId();
    await pool.query("INSERT INTO users (id,name,phone,role,pin_hash) VALUES (?,?,?,?,?)", [nid, f.name, f.phone, f.role, await hashPin(pin)]).catch(dupPhone);
    broadcast("pengguna");
    return send(res, 200, { id: nid, ...f, pin });
  }
  const [r] = await pool.query("SELECT * FROM users WHERE id=?", [id]);
  if (!r[0]) throw new HttpError(404, "not_found");
  if (req.method === "POST" && action === "pin") {
    await readBody(req);
    const pin = newPin();
    await pool.query("UPDATE users SET pin_hash=?, must_change=1, active=1 WHERE id=?", [await hashPin(pin), id]);
    await pool.query("DELETE FROM sessions WHERE user_id=?", [id]);
    dropUser(id); broadcast("pengguna");
    return send(res, 200, { pin });
  }
  if (req.method === "PATCH" && !action) {
    const b = await readBody(req), f = userFields(b), active = b.active !== false;
    if (id === me.id && (f.role !== "admin" || !active)) throw new HttpError(400, "invalid", "Anda tidak bisa menurunkan akun sendiri.");
    await pool.query("UPDATE users SET name=?,phone=?,role=?,active=? WHERE id=?", [f.name, f.phone, f.role, active, id]).catch(dupPhone);
    if (!active) await pool.query("DELETE FROM sessions WHERE user_id=?", [id]);
    if (!active || f.role !== r[0].role) dropUser(id);
    broadcast("pengguna");
    return send(res, 200, { ok: true });
  }
  if (req.method === "DELETE" && !action) {
    if (id === me.id) throw new HttpError(400, "invalid", "Anda tidak bisa menghapus akun sendiri.");
    await pool.query("DELETE FROM users WHERE id=?", [id]);
    dropUser(id); broadcast("pengguna");
    return send(res, 200, { ok: true });
  }
  throw new HttpError(405, "method");
}

// ---------- data ----------
async function listDocs(me, col) {
  if (col === "pengguna") return listUsers(me);
  if (!COLLECTIONS.includes(col)) throw new HttpError(404, "not_found");
  if (col === "expenses" && me.role !== "admin") throw new HttpError(403, "forbidden");
  const [r] = await pool.query("SELECT id,data FROM docs WHERE collection=?", [col]);
  return r.map((d) => {
    const o = { ...parse(d.data), id: d.id };
    if (col === "parts" && me.role !== "admin") delete o.buyPrice;
    return o;
  });
}
// Yang boleh diubah montir pada servis. Kolom lain (pembayaran, diskon, pelanggan) dipertahankan dari data lama.
const MONTIR_ORDER = ["status", "mechanic", "bay", "nextKm", "nextDate", "notes", "services", "parts", "log", "lastBy", "updatedAt", "doneAt", "stockApplied"];
const MONTIR_STATUS = ["antri", "dikerjakan", "menunggu", "selesai"];
function montirWrite(me, col, method, prev, b) {
  if (!prev) throw new HttpError(403, "forbidden");
  if (col === "orders" && method === "PUT") {
    if ((prev.mechanic && prev.mechanic !== me.name) || !MONTIR_STATUS.includes(prev.status) || !MONTIR_STATUS.includes(b.status)
      || (b.mechanic && b.mechanic !== me.name)) throw new HttpError(403, "forbidden");
    const next = { ...prev };
    for (const k of MONTIR_ORDER) if (k in b) next[k] = b[k];
    return next;
  }
  const keys = Object.keys(b);
  if (method === "PATCH" && col === "parts" && keys.length === 1 && isObj(b.stock)) return null;
  if (method === "PATCH" && col === "customers" && keys.length === 1 && Array.isArray(b.vehicles)) return null;
  throw new HttpError(403, "forbidden");
}
function merge(prev, b) {
  const next = { ...prev };
  for (const [k, v] of Object.entries(b)) {
    // {stock:{inc:-2}} menambah/mengurangi di server, supaya dua perangkat tidak saling menimpa stok.
    if (isObj(v) && Object.keys(v).length === 1 && typeof v.inc === "number" && Number.isFinite(v.inc)) next[k] = (Number(prev[k]) || 0) + v.inc;
    else next[k] = v;
  }
  return next;
}
async function writeDoc(req, res, me, col, id) {
  if (!COLLECTIONS.includes(col)) throw new HttpError(404, "not_found");
  if (!ID_RE.test(id)) throw new HttpError(400, "invalid");
  const admin = me.role === "admin";
  if (!admin && ["expenses", "settings"].includes(col)) throw new HttpError(403, "forbidden");
  if (req.method === "DELETE") {
    if (!admin) throw new HttpError(403, "forbidden");
    await pool.query("DELETE FROM docs WHERE collection=? AND id=?", [col, id]);
    if (col === "expenses") await pool.query("DELETE FROM expense_files WHERE expense_id=?", [id]);
  } else if (req.method === "PUT" || req.method === "PATCH") {
    const b = await readBody(req); delete b.id;
    const c = await pool.getConnection();
    let saved;
    try {
      await c.beginTransaction();
      const [r] = await c.query("SELECT data FROM docs WHERE collection=? AND id=? FOR UPDATE", [col, id]);
      const prev = r[0] ? parse(r[0].data) : null;
      if (req.method === "PATCH" && !prev) throw new HttpError(404, "not_found");
      let next = admin ? null : montirWrite(me, col, req.method, prev, b);
      if (!next) next = req.method === "PATCH" ? merge(prev, b) : b;
      await c.query("INSERT INTO docs (collection,id,data,updated_by) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE data=VALUES(data), updated_by=VALUES(updated_by)",
        [col, id, JSON.stringify(next), me.id]);
      // Dokumen yang diganti atau dilepas dari catatan ini ikut dihapus.
      if (col === "expenses" && typeof next.taxInvoice === "boolean")
        await c.query("DELETE FROM expense_files WHERE expense_id=? AND id<>?", [id, String((next.taxInvoice && next.taxFile && next.taxFile.id) || "")]);
      await c.commit();
      saved = [prev, next];
    } catch (e) { await c.rollback(); throw e; } finally { c.release(); }
    if (col === "orders" && admin) wa.orderSaved(id, ...saved).catch((e) => console.error("Nota WA otomatis:", e.message));
  } else throw new HttpError(405, "method");
  broadcast(col);
  send(res, 200, { ok: true });
}

// ---------- dokumen faktur pajak ----------
const FILE_TYPES = [["application/pdf", "%PDF-"], ["image/jpeg", "\xff\xd8\xff"], ["image/png", "\x89PNG\r\n\x1a\n"]];
async function files(req, res, me, id) {
  if (me.role !== "admin") throw new HttpError(403, "forbidden");
  if (!ID_RE.test(id || "")) throw new HttpError(400, "invalid");
  if (req.method === "GET") { // id = dokumen
    const [r] = await pool.query("SELECT name,type,content FROM expense_files WHERE id=?", [id]);
    if (!r[0]) throw new HttpError(404, "not_found", "Dokumen tidak ditemukan.");
    const name = encodeURIComponent(r[0].name).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16));
    res.writeHead(200, { "Content-Type": r[0].type, "Content-Length": r[0].content.length, "Cache-Control": "private, no-store", "Content-Disposition": `inline; filename*=UTF-8''${name}` });
    return res.end(r[0].content);
  }
  if (req.method !== "POST") throw new HttpError(405, "method");
  // id = catatan biaya. Tipe dibatasi juga supaya form dari situs lain tidak bisa mengirim (lihat readBody).
  const t = FILE_TYPES.find(([m]) => m === String(req.headers["content-type"] || "").toLowerCase());
  const bad = new HttpError(415, "bad_type", "Dokumen harus berupa PDF, JPG, atau PNG.");
  if (!t) throw bad;
  const content = await readRaw(req, MAX_FILE, "Ukuran dokumen maksimal 10 MB.");
  if (content.subarray(0, t[1].length).toString("latin1") !== t[1]) throw bad;
  let name = ""; try { name = decodeURIComponent(req.headers["x-file-name"] || ""); } catch { /* pakai nama bawaan */ }
  name = [...name.replace(/[\x00-\x1f\x7f/\\]/g, "").trim()].slice(0, 150).join("") || "faktur-pajak";
  // Unggahan yang catatannya tidak jadi disimpan dibersihkan setelah sehari.
  await pool.query("DELETE f FROM expense_files f LEFT JOIN docs d ON d.collection='expenses' AND d.id=f.expense_id WHERE d.id IS NULL AND f.created_at < NOW() - INTERVAL 1 DAY");
  const fid = newId();
  // execute: isi dikirim sebagai biner, bukan teks SQL yang dua kali lebih besar.
  await pool.execute("INSERT INTO expense_files (id,expense_id,name,type,content) VALUES (?,?,?,?,?)", [fid, id, name, t[0], content]);
  send(res, 200, { id: fid, name, type: t[0], size: content.length });
}

// ---------- WhatsApp (Fonnte) ----------
async function whatsapp(req, res, me, action, id) {
  if (me.role !== "admin") throw new HttpError(403, "forbidden");
  if (!action && req.method === "GET") return send(res, 200, await wa.overview());
  if (!action && req.method === "PUT") {
    const err = await wa.saveConfig(await readBody(req));
    if (err) throw new HttpError(400, "invalid", err);
    return send(res, 200, { ok: true });
  }
  if (req.method !== "POST") throw new HttpError(405, "method");
  await readBody(req);
  if (action === "test" && !id) return send(res, 200, await wa.test());
  if (action === "nota" && id) return send(res, 200, await wa.sendNota(id, false));
  if (action === "reminder" && id) return send(res, 200, await wa.sendReminder(id));
  throw new HttpError(404, "not_found");
}

// ---------- rute ----------
async function handle(req, res) {
  const p = new URL(req.url, "http://x").pathname;
  if (!p.startsWith("/api/")) {
    if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "method");
    if (p === "/nota.js") {
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache" });
      return res.end(req.method === "HEAD" ? undefined : NOTA_JS);
    }
    if (p !== "/" && p !== "/index.html") throw new HttpError(404, "not_found");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache",
      "Content-Security-Policy": "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'" });
    return res.end(req.method === "HEAD" ? undefined : INDEX);
  }
  const [, , a, b, c, extra] = p.split("/");
  if (extra !== undefined) throw new HttpError(404, "not_found");
  if (a === "health") { await pool.query("SELECT 1"); return send(res, 200, { ok: true }); }
  if (a === "login" && req.method === "POST") return login(req, res);
  const me = await currentUser(req);
  if (!me) throw new HttpError(401, "unauthenticated");
  if (a === "me" && req.method === "GET") return send(res, 200, publicMe(me));
  if (a === "logout" && req.method === "POST") {
    await readBody(req);
    await pool.query("DELETE FROM sessions WHERE token_hash=?", [sha(cookieToken(req))]);
    return send(res, 200, { ok: true }, { "Set-Cookie": cookie("", 0) });
  }
  if (a === "pin" && req.method === "POST") {
    const { pin } = await readBody(req);
    if (typeof pin !== "string" || !/^\d{6}$/.test(pin) || weakPin(pin)) throw new HttpError(400, "invalid", "PIN harus 6 angka dan tidak mudah ditebak.");
    await pool.query("UPDATE users SET pin_hash=?, must_change=0 WHERE id=?", [await hashPin(pin), me.id]);
    await pool.query("DELETE FROM sessions WHERE user_id=? AND token_hash<>?", [me.id, sha(cookieToken(req))]);
    broadcast("pengguna");
    return send(res, 200, { ok: true });
  }
  if (me.must_change) throw new HttpError(403, "must_change", "Ganti PIN dulu.");
  if (a === "events" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
    res.write("retry: 3000\n\n");
    const cl = { id: me.id, role: me.role, res }; clients.add(cl);
    return req.on("close", () => clients.delete(cl));
  }
  if (a === "wa") return whatsapp(req, res, me, b, c);
  if (a === "files" && !c) return files(req, res, me, b);
  if (a === "users") return users(req, res, me, b, c);
  if (a === "data" && b && !c && req.method === "GET") return send(res, 200, await listDocs(me, b));
  if (a === "data" && b && c) return writeDoc(req, res, me, b, c);
  throw new HttpError(404, "not_found");
}

const server = http.createServer((req, res) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  handle(req, res).catch((e) => {
    if (!(e instanceof HttpError)) console.error(new Date().toISOString(), req.method, req.url, e);
    if (res.headersSent) return res.end();
    send(res, e.status || 500, { code: e.code && e.status ? e.code : "server_error", message: e.status ? e.message : "Kesalahan server." });
  });
});

if (require.main === module) {
  migrate().then(() => wa.migrate()).then(() => {
    wa.start(() => broadcast("wa"));
    const port = Number(process.env.PORT || 3000), host = process.env.HOST || "127.0.0.1";
    server.listen(port, host, () => console.log(`Bengkel MUHIKU berjalan di http://${host}:${port}`));
  }).catch((e) => { console.error("Gagal menyambung ke database:", e.message); process.exit(1); });
}
module.exports = { server };
