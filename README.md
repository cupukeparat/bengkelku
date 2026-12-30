# Bengkel MUHIKU

Sistem manajemen bengkel mobil: servis (work order), pelanggan, stok sparepart, biaya, laba/rugi, nota, dan pengguna dengan peran Admin atau Montir.

## Isi repo

| File | Isi |
|---|---|
| `index.html` | Seluruh aplikasi (HTML, CSS, dan JavaScript tanpa framework) |
| `db-rules.json` | Salinan aturan akses database yang dipakai di claude.ai |

## Menjalankan

Aplikasi ini berjalan sebagai Artifact di claude.ai. Login akun dan database memakai layanan bawaan platform itu (`window.claude`, kemampuan `user` dan `db`).

Kalau `index.html` dibuka langsung dari komputer atau lewat GitHub Pages, yang muncul hanya layar "Masuk dulu", karena layanan tersebut tidak tersedia di luar claude.ai. Untuk hosting sendiri, bagian login dan database perlu diganti dengan backend.

## Koleksi database

`orders` (servis), `customers` (pelanggan), `parts` (sparepart), `expenses` (biaya), `pengguna` (akun PIN), `staff` (montir), `settings` (pengaturan).

Data bengkel tidak disimpan di repo ini.

## Tingkat akses di `db-rules.json`

- `interact`: Contributor (Montir) ke atas
- `admin`: Editor atau pemilik (Admin)

Pembatasan menu berdasarkan PIN hanya berlaku di tampilan. Yang dijaga server adalah aturan di atas.
