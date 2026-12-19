# Perubahan keamanan: validasi harga di server + kunci QR meja

## 1. Total pesanan divalidasi server (tanpa Cloud Functions)
- Panel admin menyalin harga menu aktif ke dokumen `settings/prices` (otomatis, tiap menu berubah; muncul toast "Harga menu disinkronkan").
- `firestore.rules` menolak pesanan bila ada item yang id/nama/harganya tidak sama dengan daftar itu, qty bukan bilangan bulat 1..99, atau `total` / `count` tidak sama dengan jumlah item. Batas 20 jenis menu per pesanan (keranjang pelanggan ikut dibatasi).
- Bila admin mengubah harga saat pelanggan sedang membuka menu, pesanan ditolak dan aplikasi memuat ulang menu lalu meminta pelanggan memeriksa keranjang.
- Tagihan meja (mode bayar setelah makan): admin kini mendapat konfirmasi bahaya bila total tagihan tidak sama dengan jumlah pesanan di server.

## 2. QR meja memuat kunci rahasia
- Tiap meja punya kunci acak di `tableKeys/{idMeja}` (hanya admin yang bisa membaca). QR menjadi `index.html?meja=ID&k=KUNCI`.
- Membuka sesi baru = satu batch yang menulis tiket `sessionTickets/{idMeja}` dan memperbarui meja. Aturan memeriksa kunci di tiket terhadap kunci meja di server; tiket hanya berlaku pada batch yang sama.
- Admin: tombol **Ganti kunci** di jendela QR (bila QR bocor). Kunci dibuat otomatis untuk meja lama saat panel admin dibuka.

## Urutan pemasangan (penting)
1. Salin semua file ke hosting.
2. Terbitkan aturan: `firebase deploy --only firestore:rules`.
3. **Login ke panel admin sekali.** Ini membuat `settings/prices` dan kunci semua meja. Sebelum itu pelanggan belum bisa memesan.
4. Buka menu Meja, **cetak ulang semua QR** (QR lama tanpa kunci tidak bisa membuka sesi baru).
5. Jalankan uji aturan (lihat `tests/rules.test.js`) di emulator sebelum dipakai di kedai.

## Batasan yang masih ada (jujur)
- `sessionId` meja yang sedang terisi masih terbaca publik (koleksi `tables` dibaca pelanggan). Orang yang memantau Firestore bisa menumpang memesan ke meja yang sedang terisi. Penutupnya: Firebase Anonymous Auth + daftar anggota sesi (perubahan lebih besar, tahap berikutnya).
- Pelanggan kedua yang bergabung ke sesi yang sudah hidup tidak memerlukan kunci (ia hanya membaca sesi yang ada).
- Pembayaran tagihan (`payments`) tetap berisi total dari HP pelanggan; pengamannya konfirmasi admin di atas.
- Aturan ini belum dijalankan di emulator pada sesi pembuatan (emulator tidak bisa diunduh di lingkungan kerja). Uji dulu.
