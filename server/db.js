"use strict";
const mysql = require("mysql2/promise");
const crypto = require("crypto");
const { promisify } = require("util");
const scrypt = promisify(crypto.scrypt);

const host = process.env.DB_HOST || "127.0.0.1";
const pool = mysql.createPool({
  host,
  // Login bawaan MySQL 8 butuh ini tanpa TLS. Aman hanya karena koneksinya tidak keluar dari mesin sendiri.
  allowPublicKeyRetrieval: ["127.0.0.1", "localhost", "::1"].includes(host),
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || "bengkel",
  password: process.env.DB_PASSWORD || "",
  database: process.env.DB_NAME || "bengkel",
  charset: "utf8mb4_unicode_ci",
  connectionLimit: 10,
});

async function migrate() {
  // Data aplikasi disimpan per dokumen (JSON) dalam koleksi: orders, customers, parts, expenses, settings.
  await pool.query(`CREATE TABLE IF NOT EXISTS docs (
    collection VARCHAR(32) NOT NULL,
    id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    data JSON NOT NULL,
    updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    updated_by VARCHAR(64) NULL,
    PRIMARY KEY (collection, id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS users (
    id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
    name VARCHAR(120) NOT NULL,
    phone VARCHAR(20) NOT NULL UNIQUE,
    role ENUM('admin','montir') NOT NULL,
    active TINYINT(1) NOT NULL DEFAULT 1,
    pin_hash VARCHAR(255) NOT NULL,
    must_change TINYINT(1) NOT NULL DEFAULT 1,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_login DATETIME NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await pool.query(`CREATE TABLE IF NOT EXISTS sessions (
    token_hash CHAR(64) CHARACTER SET ascii NOT NULL PRIMARY KEY,
    user_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    expires_at BIGINT NOT NULL,
    KEY (user_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // Dokumen faktur pajak disimpan di database supaya ikut backup harian.
  await pool.query(`CREATE TABLE IF NOT EXISTS expense_files (
    id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
    expense_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    name VARCHAR(200) NOT NULL,
    type VARCHAR(40) NOT NULL,
    content MEDIUMBLOB NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY (expense_id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
}

async function hashPin(pin) {
  const salt = crypto.randomBytes(16);
  return salt.toString("hex") + ":" + (await scrypt(pin, salt, 32)).toString("hex");
}
async function checkPin(pin, stored) {
  const [salt, hash] = stored.split(":");
  return crypto.timingSafeEqual(await scrypt(pin, Buffer.from(salt, "hex"), 32), Buffer.from(hash, "hex"));
}
const weakPin = (p) => /^(\d)\1+$/.test(p) || "0123456789".includes(p) || "9876543210".includes(p);
function newPin() {
  let p;
  do p = String(crypto.randomInt(1e6)).padStart(6, "0"); while (weakPin(p));
  return p;
}
function normPhone(v) {
  let d = String(v || "").replace(/\D/g, "");
  if (d.startsWith("0")) d = "62" + d.slice(1);
  else if (d.startsWith("8")) d = "62" + d;
  return d;
}
const newId = () => crypto.randomBytes(12).toString("hex");

module.exports = { pool, migrate, hashPin, checkPin, weakPin, newPin, normPhone, newId };
