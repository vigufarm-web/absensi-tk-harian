# Absensi Karyawan · VIGU Farm

Aplikasi pendaftaran dan absensi tenaga kerja harian. Karyawan memakai QR pada name tag. HP yang sama bisa dipakai bergantian.

## Mulai di komputer

Butuh Node.js 24 atau lebih baru.

1. Jalankan `npm ci` dan `npm test`.
2. Salin `.env.example` menjadi `.env`. Isi `ADMIN_PASSWORD` minimal 12 karakter. Kosongkan `APP_ORIGIN` dan pilih `HOST=127.0.0.1` untuk uji lokal.
3. Jalankan `node --env-file=.env server.mjs`.
4. Buka `http://127.0.0.1:3000/`. Panel admin ada di `/admin`.

## Alur kerja

1. Admin masuk ke panel **Karyawan → Daftar karyawan**, isi nama dan divisi, lalu ambil foto dari kamera HP atau pilih foto dari perangkat. Aplikasi otomatis memperkecil foto menjadi JPEG sebelum mengunggahnya.
2. Setelah menyimpan pendaftaran, periksa data dan isi nomor rekening. **Setujui dan buat QR** membuka kartu ID potret 54 × 86 mm untuk tali leher. Sisi depan berisi logo, foto, nama, divisi, dan kode karyawan sebagai NIK. Sisi belakang memuat QR absensi. Kedua sisi memiliki panduan lubang bulat di posisi yang sama. Buka **Pilih kartu untuk dicetak** untuk mencetak beberapa karyawan sekaligus. Tata letak berdampingan memuat empat kartu per halaman A4 lanskap. Tata letak terpisah memuat delapan kartu per pasang halaman depan dan belakang dengan urutan kolom belakang yang terbalik agar sejajar. Gunakan **Cetak / Simpan PDF** dengan skala 100%. Untuk depan–belakang pada satu kertas, pilih tata letak terpisah dan balik sisi pendek. Gunakan **Ganti QR** jika kode kartu perlu diganti. Riwayat absensi tetap tercatat pada kode karyawan yang sama.
3. Dari lokasi kantor, buka **Area absensi** dan klik **Simpan dari GPS**. Aplikasi menyimpan pusat berdasarkan posisi perangkat. Geser lingkaran lewat pengatur radius atau isi jaraknya dalam meter, lalu pilih **Simpan area**. Pusat juga bisa dipilih dengan klik peta.
4. Karyawan buka **Absensi** dan scan QR di area absensi. Hasil scan menampilkan foto, nama, dan jam yang tercatat. Jam pertama adalah masuk. Sebelum tiga jam, pemindaian ulang menampilkan waktu masuk. Tepat tiga jam atau lebih, pemindaian berikutnya mencatat keluar. Hari mengikuti WIB. Satu hari hanya punya satu pasangan masuk dan keluar.
5. Karyawan buka **Cek Absen** lalu scan name tag untuk melihat status dan jam masuk serta keluar pada hari berjalan menurut WIB.
6. Di menu **Rekap**, admin dapat memilih periode atau rentang tanggal serta menyaring karyawan, divisi, dan status. Matriks harian memakai merah untuk nol absen, kuning untuk satu kali absen, dan hijau untuk jam masuk serta keluar. Tanggal mendatang dan sebelum karyawan terdaftar tampil netral. File Excel dan PDF memuat matriks, ringkasan, dan rincian. Durasi dan total jam memakai format jam:menit dari catatan lengkap, tanpa pengurangan istirahat. Untuk absensi belum lengkap, masukkan jam keluar dan alasan jika ada bukti.
7. Saat verifikasi, nama lengkap atau nomor rekening yang cocok memunculkan peringatan. Setelah memeriksa data, admin dapat mengonfirmasi kecocokan dan melanjutkan. **Hapus karyawan** memindahkan data ke arsip, membatalkan QR, dan menyimpan riwayat absensi.
8. Kolom **Aktivitas** mencatat perangkat untuk jam masuk dan jam keluar. Perangkat baru diberi nama berdasarkan karyawan yang pertama berhasil absen dari browser itu. Tiap catatan masuk atau keluar yang sah bernilai 0,5 hari kerja. Rekap menampilkan peringatan jika beberapa perangkat melaporkan koordinat yang sama persis pada hari yang sama. Periksa peringatan sebelum menyimpulkan penyebabnya.

## Publikasi GitHub Pages

Tautan karyawan adalah [Absensi Karyawan](https://vigufarm-web.github.io/absensi-tk-harian/). Panel admin ada di [halaman admin](https://vigufarm-web.github.io/absensi-tk-harian/admin/). GitHub Pages menyajikan tampilan. Worker Cloudflare dan database D1 khusus Absensi menyimpan data dan memeriksa izin. Halaman tetap dalam mode pratinjau hingga koneksi disetel.

### Cloudflare D1 Free

1. Masuk ke akun Cloudflare paket Free melalui `npx wrangler@4 login`. Buat database khusus dengan `npx wrangler@4 d1 create absensi-tk-harian --location apac`.
2. Salin UUID database dari hasil Wrangler. Jalankan `node scripts/configure-d1.mjs UUID_DATABASE`.
3. Jalankan `npx wrangler@4 d1 migrations apply ABSENSI_DB --remote --config cloudflare/wrangler.local.json`.
4. Aktifkan subdomain Workers gratis di Cloudflare jika diminta. Terbitkan Worker dengan `npx wrangler@4 deploy --config cloudflare/wrangler.local.json`. API menolak permintaan operasional sampai rahasia Worker disetel.
5. Di **Settings → Variables and Secrets** pada Worker, tambahkan `ADMIN_PASSWORD` (kata sandi minimal 12 karakter untuk akun `OJORA`) dan `PIN_SECRET` (nilai acak rahasia minimal 32 karakter untuk pembatasan percobaan). Pilih jenis **Secret**. Simpan kedua nilai di Cloudflare.
6. Uji `/api/public` pada URL Worker. Tambah variabel GitHub Actions `CLOUDFLARE_API_URL` dengan origin Worker. Jalankan workflow **Terbitkan GitHub Pages**. Masuk ke panel admin untuk menentukan area absensi.

Absensi memakai satu D1 utama dan dapat membaca hingga empat D1 arsip. Batas penyimpanan dan baca/tulis mengikuti paket Free. Gunakan foto profil terkompresi, satu per pendaftaran. Akses admin hanya aktif di tab yang digunakan untuk masuk.

Jika bundling Wrangler terhalang izin filesystem, kirim modul langsung memakai `node scripts/upload-d1-worker.mjs`. Perintah membaca `CLOUDFLARE_ACCOUNT_ID` dan `CLOUDFLARE_API_TOKEN` dari lingkungan. Gunakan token akun dengan izin **Workers Scripts: Edit** untuk langkah unggah ini. `--dry-run` memeriksa paket tanpa menghubungi Cloudflare.

#### Arsip absensi

Saat database utama mendekati batas, tambahkan binding `ABSENSI_ARCHIVE_1` sampai `ABSENSI_ARCHIVE_4` sesuai kebutuhan. Siapkan schema arsip dengan tiga migrasi D1 pertama. Salin hanya absensi masuk dan pulang yang lengkap, beserta aktivitas perangkat dan koreksi terkait. Pertahankan ID karyawan dan perangkat. Untuk referensi karyawan di arsip, salin nama dan divisi dengan foto kosong. Profil aktif, rekening, QR, dan catatan yang masih perlu dikoreksi berada di database utama.

Tambahkan variabel Worker `ABSENSI_ARCHIVES` berupa JSON. Contoh satu arsip untuk Januari–Juni 2026:

```json
[{"slot":1,"from":"2026-01-01","to":"2026-06-30"}]
```

Rentang harus terpisah tanpa tanggal yang tumpang tindih. Gunakan tanggal yang sudah lewat minimal dua hari agar shift lintas tengah malam selesai. Setelah menyiapkan salinan, periksa jumlah baris, pasangan masuk/pulang, aktivitas, dan rekap di tab admin sebelum mempertimbangkan pengurangan data di database utama. Rekap mengambil data dari database utama dan arsip yang relevan. Saat satu catatan ada di keduanya, versi database utama yang tampil. Pencatatan scan dan koreksi tetap memakai database utama.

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

- Nomor rekening disimpan di panel admin. Foto muncul setelah pemindaian absensi diterima di area kantor. Cek Absen hanya mengembalikan nama, tanggal dan jam hari berjalan.
- QR yang difoto bisa dipakai orang lain dari area kantor selama aktif. GPS web membaca posisi perangkat. Jika QR tersebar, admin dapat mengganti QR dengan tetap mempertahankan kode karyawan.
- Akses kamera dan GPS memerlukan HTTPS di HP. Browser dapat menolak posisi dekat batas atau saat akurasi rendah. Jam server dipakai untuk mencatat waktu dan batas tiga jam.
- Sistem mencatat satu giliran per tanggal WIB. Penghitungan upah, nilai HK, dan sinkronisasi Payroll belum ditambahkan.
