# Bengkel MUHIKU

Sistem manajemen bengkel mobil: servis (work order), pelanggan, stok sparepart, biaya, laba/rugi, nota, dan pengguna dengan peran Admin atau Montir.

## Isi repo

| File | Isi |
|---|---|
| `index.html` | Seluruh aplikasi (HTML, CSS, dan JavaScript tanpa framework) |
| `db-rules.json` | Salinan aturan akses database yang dipakai di claude.ai |
| `server/` | Versi untuk server sendiri: backend Node.js + MySQL dan halamannya (`server/public/index.html`) |
| `deploy/install.sh` | Skrip pemasangan di VPS Ubuntu/Debian |

## Versi server sendiri

Pasang di VPS sebagai root: `bash deploy/install.sh bengkel.domain.com` (atau tanpa domain untuk percobaan lewat `http://IP:3000`). Jalankan lagi perintah yang sama untuk memperbarui.

Password database dibuat acak dan disimpan di `/etc/bengkelku.env` di VPS, tidak di repo. Backup harian ada di `/var/backups/bengkelku`.

Uji API (isi database ini dihapus): `DB_NAME=bengkel_test DB_USER=... DB_PASSWORD=... npm test` di folder `server`.

### WhatsApp lewat Fonnte

Menu **WhatsApp** (khusus admin) mengirim nota dan pengingat servis rutin. Token perangkat Fonnte diisi di menu itu, disimpan di database, dan tidak pernah dikirim kembali ke browser. Pengiriman otomatis mati sampai dinyalakan admin. Zona waktu: WIB. Kodenya di `server/wa.js`; isi nota di `server/public/nota.js`.

## Versi claude.ai (`index.html` di folder utama)

Aplikasi ini berjalan sebagai Artifact di claude.ai. Login akun dan database memakai layanan bawaan platform itu (`window.claude`, kemampuan `user` dan `db`).

Kalau `index.html` dibuka langsung dari komputer atau lewat GitHub Pages, yang muncul hanya layar "Masuk dulu", karena layanan tersebut tidak tersedia di luar claude.ai. Untuk hosting sendiri, pakai versi di folder `server/`.

## Koleksi database

`orders` (servis), `customers` (pelanggan), `parts` (sparepart), `expenses` (biaya), `pengguna` (akun PIN), `staff` (montir), `settings` (pengaturan).

Data bengkel tidak disimpan di repo ini.

## Tingkat akses di `db-rules.json`

- `interact`: Contributor (Montir) ke atas
- `admin`: Editor atau pemilik (Admin)

Di versi claude.ai, pembatasan menu berdasarkan PIN hanya berlaku di tampilan. Yang dijaga server adalah aturan di atas.
