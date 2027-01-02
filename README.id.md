<div align="center">

<img src="assets/banner.svg" alt="Spanduk Gargantuan: The Story Teller" width="100%" />

# Gargantuan: The Story Teller

**Aplikasi cerita interaktif berbasis AI yang tenang, privat, dan berjalan penuh di komputermu.**

<p>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-%3E%3D22-2c5b4e?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 22 atau lebih baru" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/Lisensi-MIT-8c6229?style=flat-square" alt="Lisensi MIT" /></a>
  <img src="https://img.shields.io/badge/Dependensi-Nol-3d4450?style=flat-square" alt="Tanpa dependensi runtime" />
  <img src="https://img.shields.io/badge/Penyimpanan-100%25%20Lokal-2c5b4e?style=flat-square" alt="Penyimpanan 100 persen lokal" />
  <img src="https://img.shields.io/badge/Bahasa-English%20%7C%20Indonesia-8c6229?style=flat-square" alt="English dan Bahasa Indonesia" />
</p>

<p>
  <a href="README.md">English</a> | <strong>Bahasa Indonesia</strong>
</p>

</div>

---

Gargantuan mengubah catatan dunia ceritamu menjadi kisah interaktif yang bisa dimainkan bab demi bab. Kamu menulis latar, karakter, dan aturan dunia sekali. Narator AI membalas di dalam dunia itu, menjaga konsistensi adegan aktif, dan tetap menyerahkan ucapan serta pilihan karaktermu kepadamu.

## Keunggulan utama

- **Sepenuhnya lokal dan privat.** Semua dunia, riwayat cerita, ringkasan, dan key tersimpan di folder `data/` di komputermu sendiri. Tidak ada akun cloud, tidak ada langganan, dan tidak ada pelacakan. API key selalu tersamarkan di antarmuka dan tidak dikirim balik ke browser.
- **Dwibahasa penuh.** Ganti seluruh antarmuka antara Bahasa Indonesia dan English dengan satu klik. Narator otomatis membalas mengikuti bahasa yang kamu pakai saat bercerita.
- **Tiga provider bawaan gratis.** Buka **Pengaturan AI**, pilih tab **Provider Bawaan**, dan kelola tiga layanan Gemini gratis dari komunitas langsung dari satu panel. Hanya satu layanan yang aktif dalam satu waktu sehingga port tidak bentrok. Panel ini menampilkan alamat endpoint lengkap dengan tombol salin, mengecek pembaruan repo sumber, dan mencoba ulang hingga tiga kali bila balasan datang kosong.
- **Bebas pakai provider pilihanmu.** Pindah antar **Provider Bawaan**, **Gemini**, **Groq**, **OpenAI-Compatible**, **Anthropic**, atau model **Lokal** melalui Ollama dan LM Studio.
- **Nyaman untuk sesi baca panjang.** Mode terang bernuansa kertas hangat dan mode gelap arang lembut menyesuaikan scrollbar, tipografi, serta ruang baca di desktop, tablet, dan ponsel.

## Fitur inti

### Dunia dan kesinambungan cerita
- **Dokumen lore multi-catatan:** pisahkan sejarah, lokasi, faksi, dan aturan dunia ke beberapa catatan bernama di tiap dunia.
- **Deskripsi singkat dunia:** tulis premis singkat untuk kartu dunia di beranda atau buat otomatis dengan AI dari catatan lore, sehingga aturan mentah tidak tampil di depan.
- **Banner sampul dunia:** buat gambar sampul landscape memakai Cloudflare Workers AI (termasuk FLUX.1 schnell dan SDXL, tersedia paket gratis) dari prompt buatan sendiri atau prompt visual hasil rangkuman lore oleh AI. Gambar disimpan lokal di `data/assets/worlds/` dan tampil pada kartu beranda serta halaman dunia.
- **Mode lore padat:** padatkan catatan panjang dengan satu klik lalu pilih antara **Lore Penuh** dan **Lore Padat** kapan saja.
- **Preset skenario mulai cepat:** simpan pembuka cerita favorit dan mulai sesi baru dalam satu klik.
- **Status adegan tersemat:** sematkan waktu, lokasi, dan karakter yang hadir agar narator selalu mengikuti konteks adegan aktif.
- **Ringkasan otomatis bergulir:** cerita panjang tetap terjaga lewat ringkasan otomatis yang bisa kamu ubah kapan pun.
- **Narator menghormati pemain:** instruksi narator mengikuti catatan duniamu dan tidak mengambil alih tindakan, dialog, atau pikiran karaktermu.

### Pengalaman bermain
- **Balasan streaming langsung:** teks muncul bertahap lengkap dengan indikator berpikir dan tombol **Berhenti** yang responsif.
- **Format baca rapi:** teks tebal, miring, kutipan, daftar, sorotan inline, dan garis pemisah adegan tampil nyaman saat dibaca.
- **Aksi cepat per giliran:** ulangi balasan, salin, ubah pesan (otomatis mengulang cabang cerita dari titik itu), atau urungkan giliran terakhir langsung di bawah pesan.
- **Pengganti model cepat:** pindah provider atau model di tengah cerita lewat tombol ringkas di bawah kotak pesan tanpa membuka jendela pengaturan.
- **Pemulihan aman saat gagal:** bila permintaan gagal atau timeout, spanduk coba lagi muncul sementara draf pesanmu tetap aman di kotak ketik.

### Provider, kerapian, dan cadangan data
- **Banyak API key dengan rotasi otomatis:** tempel banyak key sekaligus (baris biasa atau berlabel seperti `Akun 1 | key`). Saat satu key terkena batas penggunaan, Gargantuan otomatis beralih ke key berikutnya dan dapat pindah ke provider cadangan bila diaktifkan.
- **Daftar model langsung:** muat daftar model yang tersedia dan uji koneksi langsung dari Pengaturan AI.
- **Beranda dan ringkasan dunia:** lihat seluruh dunia, cerita terbaru, mode lore aktif, dan preset mulai cepat dari satu tempat.
- **Kelola cerita di sidebar:** ganti nama atau hapus cerita langsung dari sidebar, dan sembunyikan menu samping kapan saja agar fokus membaca.
- **Ekspor dan impor JSON portabel:** cadangkan atau bagikan dunia (termasuk catatan, preset, dan banner sampulnya) maupun cerita satuan dengan satu klik. File ekspor tidak pernah memuat API key atau pengaturan pribadi.

## Cara mulai cepat

1. Pastikan **Node.js 22 atau lebih baru** sudah terpasang di komputermu.
2. Clone repositori ini lalu jalankan aplikasinya:
   ```bash
   git clone https://github.com/NarakaProject/Gargantuan-The-Story-Teller.git
   cd Gargantuan-The-Story-Teller
   npm start
   ```
3. Buka **http://127.0.0.1:4310** di browser.
4. Klik **Pengaturan AI** di kiri bawah untuk memilih **Provider Bawaan**, menghubungkan model **Lokal** (Ollama / LM Studio), atau memasukkan API key milikmu sendiri.
5. Coba dunia contoh bawaan (*The Lantern Quay*) atau buat duniamu sendiri lalu mulai cerita pertamamu.

Pintasan: `Enter` untuk mengirim pesan, `Shift + Enter` untuk baris baru, dan `Esc` untuk menutup jendela yang terbuka.

## Tiga provider bawaan gratis dan kredit

Tab **Provider Bawaan** bekerja bersama tiga proyek open-source komunitas berikut. Ketiga proyek pihak ketiga ini tidak dibundel di dalam repositori ini. Letakkan ketiganya di folder lokal `service/` (sudah dikecualikan dari Git) untuk menjalankan, mengganti, mengecek, dan memperbaruinya langsung dari dalam Gargantuan:

1. **[gemini-web2api-go](https://github.com/zexadev/gemini-web2api-go)** oleh **zexadev**: layanan web Gemini berbasis Go yang cepat dengan daftar model bawaan dan pembacaan key lokal otomatis.
2. **[gemini-web2api](https://github.com/Sophomoresty/gemini-web2api)** oleh **Sophomoresty**: layanan web Gemini berbasis Python yang ringan dan mudah diperbarui.
3. **[Gemini-API](https://github.com/HanaokaYuzu/Gemini-API)** oleh **HanaokaYuzu**: library Python untuk fitur web Google Gemini yang dihubungkan ke Gargantuan lewat jembatan lokal ringan.

Mari dukung karya mereka. Kunjungi tautan di atas, beri bintang (star) pada repositori mereka, kirim laporan bug yang membantu, dan dukung pengembangnya bila provider ini bermanfaat bagi ceritamu.

Layanan berbasis web gratis terkadang dapat mengembalikan respons kosong atau tidak stabil tergantung kondisi upstream. Gargantuan mencoba ulang otomatis hingga tiga kali saat balasan kosong dan menyediakan tombol pindah layanan sekali klik.

## Privasi dan lisensi

Seluruh dunia, cerita, pengaturan, dan API key disimpan secara lokal di folder `data/`. Folder `data/` dan `service/` berada di luar Git sehingga cerita dan kredensial pribadimu tetap aman di komputermu.

Gargantuan bersifat open source di bawah **[Lisensi MIT](LICENSE)**, Hak Cipta (c) 2027 **NarakaProject**. Ketiga repositori pihak ketiga di atas tetap tunduk pada lisensinya masing-masing.
