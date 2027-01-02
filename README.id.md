<div align="center">

<img src="assets/banner.svg" alt="Spanduk Gargantuan: The Story Teller" width="100%" />

# Gargantuan: The Story Teller

**Tulis duniamu sekali. Mainkan bab demi bab langsung dari komputermu.**

<p>
  <a href="https://github.com/NarakaProject/Gargantuan-The-Story-Teller/releases/tag/v2.1.0"><img src="https://img.shields.io/badge/Versi-v2.1.0-2c5b4e?style=flat-square" alt="Versi v2.1.0" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-%3E%3D22-2c5b4e?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 22 atau lebih baru" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/Lisensi-MIT-8c6229?style=flat-square" alt="Lisensi MIT" /></a>
  <img src="https://img.shields.io/badge/Dependensi-Nol-3d4450?style=flat-square" alt="Tanpa dependensi runtime" />
  <img src="https://img.shields.io/badge/Penyimpanan-Lokal-2c5b4e?style=flat-square" alt="Penyimpanan lokal" />
  <img src="https://img.shields.io/badge/Bahasa-English%20%7C%20Indonesia-8c6229?style=flat-square" alt="English dan Bahasa Indonesia" />
</p>

<p>
  <a href="README.md">English</a> | <strong>Bahasa Indonesia</strong>
</p>

</div>

---

Gargantuan adalah aplikasi cerita interaktif berbasis AI yang tenang dan berfokus pada penyimpanan lokal. Kamu menyusun latar, karakter, dan aturan dunia di satu ruang kerja, memilih provider AI yang ingin dipakai, lalu memainkan adegan demi adegan tanpa kehilangan kendali atas ucapan maupun keputusan karaktermu.

Tidak ada akun Gargantuan, tidak ada langganan, dan tidak ada dependensi runtime. Semuanya berjalan dari satu server Node.js di komputermu dalam Bahasa Indonesia atau English.

## Tampilan aplikasi

<table>
  <tr>
    <td width="50%" align="center">
      <img src="screenshot/02-story-interface.png" alt="Antarmuka baca dan cerita" width="100%" /><br />
      <sub><strong>Antarmuka cerita:</strong> narasi streaming, aksi per giliran, dan pemilih model cepat.</sub>
    </td>
    <td width="50%" align="center">
      <img src="screenshot/01-world-overview.png" alt="Halaman ringkasan dunia" width="100%" /><br />
      <sub><strong>Ringkasan dunia:</strong> banner sampul, premis singkat, catatan lore bertab, dan mulai cepat.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="screenshot/03-world-editor.png" alt="Modal Ubah Dunia tab Preset Skenario" width="100%" /><br />
      <sub><strong>Editor dunia:</strong> 3 tab terpisah untuk ringkasan, lore, dan preset skenario.</sub>
    </td>
    <td width="50%" align="center">
      <img src="screenshot/04-ai-settings.png" alt="Modal Pengaturan AI" width="100%" /><br />
      <sub><strong>Pengaturan AI:</strong> API key tersamarkan, daftar model langsung, dan provider fallback.</sub>
    </td>
  </tr>
</table>

## Dari membangun dunia hingga bercerita

1. **Bangun duniamu.** Simpan sejarah, lokasi, karakter, faksi, dan aturan dunia sebagai catatan bernama di satu workspace.
2. **Pilih titik mulai.** Pakai preset skenario untuk pembuka cerita sekali klik, atau mulai dari sesi kosong kapan saja.
3. **Pilih narator.** Hubungkan API cloud, model lokal lewat Ollama atau LM Studio, atau salah satu dari tiga layanan Gemini komunitas.
4. **Mainkan ceritamu.** Baca balasan streaming dengan tipografi nyaman, ganti model di tengah cerita, dan pegang penuh kendali karaktermu.
5. **Lanjutkan kapan saja.** Rolling summary, konteks adegan terkunci, dan file JSON lokal menjaga ceritamu tetap siap dilanjutkan.

## Fitur inti

### Dunia dan kesinambungan cerita
- **Dokumen lore multi-catatan:** pisahkan lokasi, lini masa, karakter, dan aturan dunia dalam tab bernama di tiap dunia.
- **Deskripsi singkat dunia:** tampilkan premis singkat di beranda (tulis sendiri atau buat dengan AI) agar aturan mentah tidak memenuhi kartu dunia.
- **Banner sampul dunia:** buat banner landscape dengan Cloudflare Workers AI (termasuk FLUX.1 schnell dan SDXL) dari prompt sendiri atau prompt teks hasil rangkuman lore.
- **Lore Penuh atau Lore Padat:** padatkan catatan panjang menjadi referensi ringkas dan beralih antara **Lore Penuh** dan **Lore Padat** kapan saja.
- **Konteks adegan terkunci:** kunci waktu, lokasi, dan karakter yang hadir agar narator selalu mengikuti kondisi adegan aktif.
- **Rolling summary:** cerita panjang mempertahankan ringkasan yang bisa diedit untuk membawa kejadian penting dari bab sebelumnya.

### Pengalaman membaca dan bermain
- **Balasan streaming:** teks muncul bertahap lengkap dengan indikator berpikir, tombol **Berhenti**, dan spanduk coba lagi yang menjaga draf pesanmu tetap aman saat gagal.
- **Format baca rapi:** teks tebal, miring, kutipan, daftar, kode inline, dan garis pemisah tampil bersih di mode terang kertas hangat maupun mode gelap arang lembut.
- **Aksi per giliran:** ulangi, salin, edit (mengulang cabang cerita dari titik itu), atau urungkan giliran terakhir langsung di bawah balasan.
- **Pemilih model cepat:** ganti provider atau model dari tombol ringkas di bawah kotak ketik tanpa membuka menu pengaturan.
- **Narator menghormati pemain:** instruksi bawaan mengikuti lore duniamu dan tidak mengambil alih dialog, tindakan, atau pilihan karaktermu.
- **Cadangan portabel:** ganti nama atau hapus cerita dari sidebar, sembunyikan sidebar saat ingin fokus membaca, serta ekspor atau impor dunia (beserta catatan, preset, dan banner) maupun cerita dalam format JSON.

## Provider yang didukung

| Provider | Jenis koneksi | Yang dibutuhkan | Catatan |
| --- | --- | --- | --- |
| **Community Provider Hub** | Jembatan lokal ke layanan web | Repo pihak ketiga di `service/` + cookie Gemini | Tiga layanan komunitas gratis yang aktif bergantian |
| **Gemini** | API cloud | Gemini API key | Rotasi banyak key dan daftar model langsung |
| **Groq** | API cloud | Groq API key | Inferensi cepat dengan rotasi dan provider fallback |
| **OpenAI-Compatible** | API cloud atau kustom | Base URL + API key | Cocok untuk OpenAI, OpenRouter, dan endpoint sejenis |
| **Anthropic** | API cloud | Anthropic API key | Mendukung Messages API asli |
| **Lokal (Ollama / LM Studio)** | Inferensi lokal | Server lokal + model terunduh | Konteks cerita tetap berada di komputermu |
| **Cloudflare Workers AI** | API gambar cloud | Account ID + API token | Opsional, hanya untuk membuat banner sampul dunia |

Untuk provider cloud, tempel key biasa atau baris berlabel seperti `Akun 1 | key`. Saat satu key terkena batas penggunaan, Gargantuan otomatis beralih ke key berikutnya dan dapat memakai provider fallback bila diaktifkan.

## Community Provider Hub

Tab **Provider Bawaan** berfungsi sebagai panel pengelola untuk tiga proyek open-source komunitas Gemini. Gargantuan menjaga hanya satu layanan yang aktif pada satu waktu agar port lokal tidak bentrok, menampilkan alamat endpoint dengan tombol salin, mengecek pembaruan repo sumber, menyinkronkan cookie dari satu formulir, dan mencoba ulang hingga tiga kali bila balasan datang kosong.

> Ketiga integrasi ini adalah **proyek komunitas pihak ketiga, bukan layanan resmi Gargantuan**. Ketiganya tidak dibundel di dalam repositori ini. Ketersediaan, kestabilan, dan batas penggunaannya sepenuhnya bergantung pada upstream masing-masing serta layanan web Google.

Untuk memakainya, letakkan repositori tersebut di folder lokal `service/` (diabaikan oleh Git):

1. **[gemini-web2api-go](https://github.com/zexadev/gemini-web2api-go)** oleh **zexadev**: layanan web Gemini berbasis Go dengan daftar model bawaan dan pembacaan key lokal otomatis.
2. **[gemini-web2api](https://github.com/Sophomoresty/gemini-web2api)** oleh **Sophomoresty**: layanan web Gemini berbasis Python yang ringan.
3. **[Gemini-API](https://github.com/HanaokaYuzu/Gemini-API)** oleh **HanaokaYuzu**: wrapper Python untuk fitur web Gemini yang dihubungkan lewat jembatan lokal ringan.

Dukung para pengembangnya dengan memberi bintang (star) di repositori mereka, mengirim laporan bug yang membantu, dan mengikuti pembaruan mereka.

## Cara mulai cepat

### Yang perlu disiapkan
- **Node.js 22 atau lebih baru**.
- **Koneksi internet** saat menggunakan provider cloud atau Community Provider Hub.
- **Ollama atau LM Studio** terpasang terpisah beserta minimal satu model bila kamu ingin inferensi sepenuhnya lokal.

### Menjalankan secara lokal

1. Clone repositori ini lalu jalankan servernya:
   ```bash
   git clone https://github.com/NarakaProject/Gargantuan-The-Story-Teller.git
   cd Gargantuan-The-Story-Teller
   npm start
   ```
2. Buka **http://127.0.0.1:4310** di browser.
3. Klik **Pengaturan AI** di kiri bawah untuk memasukkan API key cloud, menghubungkan server **Lokal**, atau memilih layanan di **Provider Bawaan**.
4. Buka dunia contoh (*The Lantern Quay*) atau buat duniamu sendiri untuk mulai bercerita.

Pintasan keyboard: `Enter` untuk mengirim pesan, `Shift + Enter` untuk baris baru, dan `Esc` untuk menutup modal yang terbuka.

## Privasi dan lisensi

Gargantuan bersifat **local-first pada sisi penyimpanan**, tanpa backend cloud milik Gargantuan:

- Seluruh dunia, cerita, ringkasan, banner, dan pengaturan disimpan di folder lokal `data/`.
- Kamu tidak perlu membuat akun Gargantuan, dan tidak ada pelacakan atau langganan bawaan.
- **Tujuan inferensi mengikuti provider yang kamu pilih.** Jika memakai provider remote (Gemini, Groq, OpenAI-Compatible, Anthropic, Cloudflare Workers AI, atau layanan web komunitas), prompt dan konteks cerita terkait dikirim ke layanan tersebut. Untuk inferensi sepenuhnya lokal, gunakan Ollama atau LM Studio.
- API key yang tersimpan selalu disamarkan di antarmuka dan tidak dikirim kembali ke browser dalam bentuk teks asli.
- Folder `data/` dan `service/` dikecualikan dari Git agar cerita pribadi dan kredensial tidak ikut ter-commit.

Gargantuan bersifat open source di bawah **[Lisensi MIT](LICENSE)**, Hak Cipta (c) 2027 **NarakaProject**. Ketiga repositori pihak ketiga di atas tetap tunduk pada lisensinya masing-masing.
