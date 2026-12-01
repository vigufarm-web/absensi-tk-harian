# Absensi TK Harian · VIGU Farm

Aplikasi pendaftaran dan absensi tenaga kerja harian. Karyawan memakai QR pada name tag. HP yang sama bisa dipakai bergantian.

## Mulai di komputer

Butuh Node.js 24 atau lebih baru.

1. Jalankan `npm ci` dan `npm test`.
2. Salin `.env.example` menjadi `.env`. Isi `ADMIN_PASSWORD` minimal 12 karakter. Kosongkan `APP_ORIGIN` dan pilih `HOST=127.0.0.1` untuk uji lokal.
3. Jalankan `node --env-file=.env server.mjs`.
4. Buka `http://127.0.0.1:3000/`. Panel admin ada di `/admin`.

## Alur kerja

1. Admin masuk ke panel **Karyawan → Daftar karyawan**, isi nama dan divisi, lalu ambil foto dari kamera HP atau pilih foto dari perangkat. Aplikasi otomatis memperkecil foto menjadi JPEG sebelum mengunggahnya.
2. Setelah menyimpan pendaftaran, periksa data dan isi nomor rekening. **Setujui dan buat QR** membuka name tag berisi nama perusahaan, foto, nama karyawan, dan QR. Klik **Cetak name tag**. Sampaikan PIN Cek Absen secara pribadi. Gunakan **Ganti QR dan PIN** jika kartu perlu diganti. Riwayat absensi tetap tercatat pada kode karyawan yang sama.
3. Dari lokasi kantor, buka **Area absensi** dan klik **Simpan dari GPS**. Aplikasi menyimpan pusat berdasarkan posisi perangkat. Geser lingkaran lewat pengatur radius atau isi jaraknya dalam meter, lalu pilih **Simpan area**. Pusat juga bisa dipilih dengan klik peta.
4. Karyawan buka **Absensi** dan scan QR. Jam pertama adalah masuk. Sebelum tiga jam, pemindaian ulang menampilkan waktu masuk. Tepat tiga jam atau lebih, pemindaian berikutnya mencatat keluar. Hari mengikuti WIB. Satu hari hanya punya satu pasangan masuk dan keluar.
5. Karyawan buka **Cek Absen**, scan name tag, lalu isi PIN. Pilih bulan, tahun, dan periode 1–15, 16–akhir bulan, atau sebulan penuh. Rekap menampilkan foto, jumlah hari masuk, dan tabel jam masuk serta keluar. Unduh hasil sebagai Excel (.xlsx) atau PDF.
6. Di menu **Rekap**, admin dapat memilih periode atau rentang tanggal serta menyaring karyawan, divisi, dan status. File Excel dan PDF memuat ringkasan dan rincian harian sesuai filter. Untuk absensi belum lengkap, masukkan jam keluar dan alasan jika ada bukti.
7. Saat verifikasi, nama lengkap atau nomor rekening yang cocok memunculkan peringatan. Setelah memeriksa data, admin dapat mengonfirmasi kecocokan dan melanjutkan. **Hapus karyawan** memindahkan data ke arsip, membatalkan QR, dan menyimpan riwayat absensi.

## Publikasi GitHub Pages

Tautan karyawan adalah [Absensi TK Harian](https://vigufarm-web.github.io/absensi-tk-harian/). Panel admin ada di [halaman admin](https://vigufarm-web.github.io/absensi-tk-harian/admin/). GitHub Pages menyajikan tampilan. Worker Cloudflare dan database D1 khusus Absensi menyimpan data dan memeriksa izin. Halaman tetap dalam mode pratinjau hingga koneksi disetel.

### Cloudflare D1 Free

1. Masuk ke akun Cloudflare paket Free melalui `npx wrangler@4 login`. Buat database khusus dengan `npx wrangler@4 d1 create absensi-tk-harian --location apac`.
2. Salin UUID database dari hasil Wrangler. Jalankan `node scripts/configure-d1.mjs UUID_DATABASE`.
3. Jalankan `npx wrangler@4 d1 migrations apply ABSENSI_DB --remote --config cloudflare/wrangler.local.json`.
4. Aktifkan subdomain Workers gratis di Cloudflare jika diminta. Terbitkan Worker dengan `npx wrangler@4 deploy --config cloudflare/wrangler.local.json`. API menolak permintaan operasional sampai rahasia Worker disetel.
5. Di **Settings → Variables and Secrets** pada Worker, tambahkan `ADMIN_PASSWORD` (kata sandi minimal 12 karakter untuk akun `OJORA`) dan `PIN_SECRET` (nilai acak rahasia, minimal 32 karakter). Pilih jenis **Secret**. Jangan taruh di GitHub. Jangan mengganti `PIN_SECRET` rutin karena PIN lama akan ikut berhenti berlaku.
6. Uji `/api/public` pada URL Worker. Tambah variabel GitHub Actions `CLOUDFLARE_API_URL` dengan origin Worker. Jalankan workflow **Terbitkan GitHub Pages**. Masuk ke panel admin untuk menentukan area absensi.

Satu aplikasi memakai satu D1 khusus. Batas penyimpanan dan baca/tulis mengikuti paket Free. Gunakan foto profil terkompresi, satu per pendaftaran. Akses admin hanya aktif di tab yang digunakan untuk masuk.

Jika bundling Wrangler terhalang izin filesystem, kirim modul langsung memakai `node scripts/upload-d1-worker.mjs`. Perintah membaca `CLOUDFLARE_ACCOUNT_ID` dan `CLOUDFLARE_API_TOKEN` dari lingkungan. Gunakan token akun dengan izin **Workers Scripts: Edit** untuk langkah unggah ini. `--dry-run` memeriksa paket tanpa menghubungi Cloudflare.

### Supabase (opsional)

1. Siapkan proyek Supabase privat. Jalankan [install.sql](supabase/install.sql) di SQL Editor. Migrasi membuat skema `absensi_tkh` tersendiri. Pengguna API tidak dapat membaca tabel secara langsung.
2. Buat akun admin di **Authentication → Users**. Dari SQL Editor, daftarkan akun yang sudah ada:

   ```sql
   insert into absensi_tkh.admins(user_id)
   select id from auth.users where email = 'EMAIL_ADMIN'
   on conflict do nothing;
   ```

3. Di GitHub **Settings → Secrets and variables → Actions → Variables**, isi `SUPABASE_PROJECT_URL` dan `SUPABASE_PUBLISHABLE_KEY`. Hanya gunakan kunci berawalan `sb_publishable_`. Jangan simpan kunci secret atau kata sandi di GitHub.
4. Jalankan workflow **Terbitkan GitHub Pages**. Buka panel admin, masuk dengan akun Supabase, lalu atur area absensi pada peta. Sesi admin disimpan dalam memori tab dan berakhir saat halaman dimuat ulang atau token kedaluwarsa.

## Hosting mandiri (opsional)

Aplikasi juga dapat berjalan sebagai satu proses Node atau container Docker dengan volume persisten.

Contoh Docker. Buat satu volume persisten, lalu jalankan container di belakang reverse proxy HTTPS. Atur DNS dan ganti `absensi.example.com` dengan domain yang digunakan.

```sh
docker volume create absensi-tk-harian
docker build -t absensi-tk-harian .
docker run -d --name absensi-tk-harian --restart unless-stopped \
  --env-file .env -p 127.0.0.1:3000:3000 \
  -v absensi-tk-harian:/data absensi-tk-harian
```

Gunakan `APP_ORIGIN=https://absensi.example.com`, `HOST=0.0.0.0`, dan `DATA_DIR=/data` di `.env` produksi. Untuk Compose, jalankan satu replika dengan volume yang sama. SQLite menyimpan foto bersama data. Cadangkan dengan alat backup SQLite yang mendukung WAL, atau hentikan proses sebelum menyalin direktori data. Batasi akses volume dan cadangan ke admin.

Sebelum membagikan link, uji Android dan iPhone dengan name tag hasil cetak. Coba di dalam, di tepi, dan di luar area. Sesuaikan radius setelah melihat ketelitian GPS di kantor.

## Privasi dan batas

- Nomor rekening tidak masuk QR, name tag, atau hasil scan. Foto dan rekap dibuka melalui PIN atau sesi admin. Kata sandi disimpan di pengaturan server. PIN awal hanya tampil saat aktivasi atau penggantian kartu.
- QR yang difoto bisa dipakai orang lain dari area kantor selama aktif. GPS web membaca posisi perangkat dan bukan bukti identitas. Jika QR tersebar, admin dapat mengganti QR dan PIN dengan tetap mempertahankan kode karyawan.
- Akses kamera dan GPS memerlukan HTTPS di HP. Browser dapat menolak posisi dekat batas atau saat akurasi rendah. Jam server dipakai untuk mencatat waktu dan batas tiga jam.
- Sistem mencatat satu giliran per tanggal WIB. Penghitungan upah, nilai HK, dan sinkronisasi Payroll belum ditambahkan.
