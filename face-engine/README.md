# Uji scan wajah Absensi Karyawan

Pemroses berjalan tanpa biaya per scan pada komputer yang menjalankannya. YuNet mendeteksi wajah, SFace membandingkan ciri, dan Open Model Zoo `anti-spoof-mn3` memeriksa tanda penggunaan foto. Urutan gerak kepala ditentukan server. MediaPipe di browser mengambil cuplikan saat arah kepala sesuai dan stabil. Pemindaian kamera web dan model ini perlu diuji terhadap foto cetak, foto di layar, rekaman, kemiripan wajah, dan kondisi cahaya kantor sebelum menggantikan QR.

Video berjalan di perangkat pengguna. Lima cuplikan JPEG dikirim lewat Worker ke pemroses untuk satu kali pemeriksaan. Aplikasi tidak menyimpan cuplikan atau video. Pemroses menyimpan templat ciri wajah dengan AES-GCM pada basis data SQLite lokal. D1 menyimpan kaitan ke ID karyawan dan sesi singkat. Admin mendaftarkan wajah secara langsung dari panel Karyawan dan bisa menghapus templat.

## Siapkan pemroses

Jalankan dari akar repo:

```powershell
python -m venv data/face-venv
data/face-venv/Scripts/python -m pip install -r face-engine/requirements.txt
node face-engine/download-models.mjs
data/face-venv/Scripts/python face-engine/server.py
```

Sebelum menjalankan server, isi `FACE_ENGINE_TOKEN` dengan nilai acak minimal 32 karakter dan `FACE_TEMPLATE_KEY` dengan 32 byte acak dalam bentuk 64 karakter heksadesimal. Simpan kunci templat di komputer pemroses. Gunakan kunci yang sama saat memulai ulang. Basis data disimpan di `data/face-templates.sqlite` dan port bawaan adalah 7486. Direktori, berkas, dan port dapat ditentukan lewat `FACE_MODEL_DIR`, `FACE_TEMPLATE_FILE`, dan `FACE_ENGINE_PORT`.

## Sambungkan ke Worker

1. Terapkan migrasi D1 `0004_face_scan.sql` dan `0005_face_queue.sql`. Terbitkan Worker dan GitHub Pages versi ini.
2. Sediakan alamat HTTPS menuju pemroses loopback dari Worker. Gunakan endpoint khusus pemroses pada komputer yang menyala ketika absensi berjalan.
3. Pada Worker, isi `FACE_ENGINE_URL` dengan alamat tersebut dan `FACE_ENGINE_TOKEN` dengan token yang sama. Isi `FACE_MODE=enrollment` untuk membuka pendaftaran wajah di admin sambil mempertahankan absensi QR.
4. Setelah pengujian kamera, lokasi, kecocokan, dan shift lintas tengah malam berhasil, isi `FACE_MODE=preferred`. Halaman karyawan menawarkan scan wajah terlebih dahulu dan tombol **Pakai QR cadangan**. Jalur QR tetap memakai kartu aktif, area absensi, dan aturan jam yang sama. Gunakan `FACE_MODE=required` hanya jika kantor ingin menonaktifkan semua jalur QR.

Dua sesi boleh memakai kamera dan pemroses bersamaan. Halaman membuka kamera saat giliran tiba. Tutup halaman untuk membatalkan giliran. Jika perangkat berhenti merespons, slot antrean atau kamera dilepas saat kedaluwarsa. Gangguan sementara setelah pengambilan wajah akan dicoba ulang memakai cuplikan yang sama.

Model diunduh dari [OpenCV Zoo](https://github.com/opencv/opencv_zoo) dan [OpenVINO Open Model Zoo](https://github.com/openvinotoolkit/open_model_zoo/tree/master/models/public/anti-spoof-mn3). Skrip memeriksa checksum sebelum menyimpan model.
