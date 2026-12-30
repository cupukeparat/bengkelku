// Teks nota dan jadwal servis berikutnya. Dipakai bersama oleh halaman (browser) dan server.
(function (root) {
  "use strict";
  const TZ = "Asia/Jakarta";
  const num = (v) => { const n = Number(String(v == null ? "" : v).replace(/[^\d.-]/g, "")); return isFinite(n) ? n : 0; };
  const rp = (n) => "Rp " + Math.round(Number(n) || 0).toLocaleString("id-ID");
  const svc = (o) => (o.services || []).reduce((a, s) => a + num(s.price), 0);
  const prt = (o) => (o.parts || []).reduce((a, p) => a + num(p.qty) * num(p.price), 0);
  const total = (o) => Math.max(0, svc(o) + prt(o) - num(o.discount));
  const pad = (n) => String(n).padStart(2, "0");
  // Tanggal kalender WIB (YYYY-MM-DD) dari waktu ISO atau Date.
  const ymd = (t) => new Date(t).toLocaleDateString("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });
  const tgl = (d) => new Date(d + "T12:00:00+07:00").toLocaleDateString("id-ID", { timeZone: TZ, day: "numeric", month: "long", year: "numeric" });
  function addMonths(d, k) {
    const [y, m, day] = d.split("-").map(Number), last = new Date(Date.UTC(y, m + k, 0));
    return last.getUTCFullYear() + "-" + pad(last.getUTCMonth() + 1) + "-" + pad(Math.min(day, last.getUTCDate()));
  }
  const addDays = (d, k) => new Date(Date.parse(d + "T00:00:00Z") + k * 864e5).toISOString().slice(0, 10);
  const months = (s) => Math.min(36, Math.max(1, Math.round(num(s && s.serviceMonths)) || 6));
  const nextDate = (o, s) => (/^\d{4}-\d{2}-\d{2}$/.test(o.nextDate || "") ? o.nextDate : addMonths(ymd(o.doneAt || o.createdAt || Date.now()), months(s)));
  const nextKm = (o) => (num(String(o.nextKm || "").replace(/\./g, "")) ? num(String(o.nextKm).replace(/\./g, "")).toLocaleString("id-ID") : "");
  function wa(o, s) {
    const L = ["*NOTA SERVIS*", "*" + (s.name || "Bengkel MUHIKU") + "*"];
    if (s.address) L.push(s.address);
    if (s.phone) L.push("Telp/WA " + s.phone);
    L.push("", "No: " + o.no, "Tanggal: " + tgl(ymd(o.doneAt || o.createdAt)), "Nama: " + (o.customerName || "-"),
      "Mobil: " + [o.plate, o.vehicle].filter(Boolean).join(" / "));
    if (o.km) L.push("Odometer: " + o.km + " km");
    if ((o.services || []).length) { L.push("", "*Jasa*"); o.services.forEach((x) => L.push("• " + x.name + ": " + rp(num(x.price)))); }
    if ((o.parts || []).length) { L.push("", "*Sparepart*"); o.parts.forEach((x) => L.push("• " + x.name + " x" + num(x.qty) + ": " + rp(num(x.qty) * num(x.price)))); }
    L.push("");
    if (num(o.discount)) L.push("Subtotal: " + rp(svc(o) + prt(o)), "Diskon: -" + rp(num(o.discount)));
    L.push("*TOTAL: " + rp(total(o)) + "*", "Status: " + (o.paid ? "LUNAS (" + (o.payMethod || "Tunai") + ")" : "BELUM DIBAYAR"));
    if (o.notes) L.push("", "Catatan: " + o.notes);
    if (o.doneAt) L.push("", "Servis berikutnya: " + tgl(nextDate(o, s)) + (nextKm(o) ? " atau KM " + nextKm(o) : ""));
    L.push("", "Terima kasih atas kepercayaan Anda.");
    return L.join("\n");
  }
  const REMINDER = "Halo {nama},\n\nSudah waktunya servis rutin untuk mobil {mobil} ({plat}). Jadwalnya {jadwal}.\n\nSilakan balas pesan ini atau datang ke {bengkel} untuk mengatur waktu servis.\n\nKalau mobil sudah diservis, abaikan pesan ini. Terima kasih.";
  function reminder(tpl, o, s) {
    const v = { nama: o.customerName || "Pelanggan", mobil: o.vehicle || "Anda", plat: o.plate || "-", bengkel: s.name || "Bengkel MUHIKU", telepon: s.phone || "",
      jadwal: tgl(nextDate(o, s)) + (nextKm(o) ? " atau saat odometer mencapai " + nextKm(o) + " km" : "") };
    return (tpl || REMINDER).replace(/\{(\w+)\}/g, (m, k) => (k in v ? v[k] : m));
  }
  const api = { wa, reminder, REMINDER, nextDate, nextKm, tgl, ymd, addDays, addMonths, months, TZ };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.Nota = api;
})(this);
