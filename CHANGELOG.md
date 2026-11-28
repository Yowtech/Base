# Changelog

Perubahan penting untuk paket `yowtech` dicatat di sini.

## Unreleased

## 1.0.9-rv — release version

- Memperbaiki retry 1:1 dan grup agar participant hanya dienkripsi sekali, dengan validasi sesi sebelum enkripsi khusus retry.
- Meneruskan error stream unduhan media ke stream dekripsi dan menutup kedua sisi pipeline ketika gagal.
- Menambahkan API opt-in `pollVote`/`encryptPollVote` untuk mengirim atau menarik suara poll dengan enkripsi LID/PN tervalidasi; metadata vote dan atribut retry diselaraskan.
- Build CommonJS dan 69 tes lokal lulus pada Node.js 22; penerimaan stanza/poll langsung oleh WhatsApp belum diverifikasi.

## 1.0.8-rv — release version

- Mengabaikan host placeholder `a.whatsapp.net` saat membentuk URL unduhan dari `directPath`; host CDN valid dan opsi `host` eksplisit tetap dipertahankan.
- Menambahkan entrypoint CommonJS root untuk Node.js 20+, dengan build CJS yang menjaga `libsignal` sebagai dependency eksternal.
- Memperbaiki fallback bahasa default pada rich-response code block agar kode JavaScript dapat dibuat tanpa mutasi binding `const`.

## 1.0.7-rv — release version

- Menyelaraskan metadata versi paket dan dokumentasi rilis.
- Tidak ada perubahan API, dependency, atau perilaku runtime pada rilis ini.
- Seluruh 56 test lokal lulus sebelum publish.

## 1.0.6-rv — release version

- Memigrasikan sub-platform Windows dari `WIN32` yang sudah retired ke `WIN_HYBRID` mengikuti upstream Baileys.
- Menandai paket ini sebagai release version (`rv`); fitur belum dinyatakan sebagai complete version (`cv`).
- Seluruh 56 test lokal lulus sebelum publish.

## 1.0.5-cv — port patch fork kompatibel

- Memperbarui client revision WhatsApp Web ke `1051815529`.
- Meng-upgrade koneksi socket ke mode hybrid native WebSocket pada runtime yang mendukungnya dengan fallback `ws`, termasuk normalisasi event binary, timeout handshake, dan cleanup socket lama.
- Menambahkan dukungan native flow bisnis `form_message` tanpa mengubah flow lama `review_and_pay` dan `payment_info`.
- Menambahkan konstanta `WEBSOCKET_STATES` secara additive untuk kompatibilitas adapter WebSocket lintas runtime.
- Merapikan pemakaian direktori temporary pada enkripsi media.
- API Yowtech 1.0.5-rv dipertahankan dan perubahan tetap additive.

## 1.0.5-rv — diterbitkan 2026-10-20

- Menambahkan `sock.sendImagePoll(jid, { name, options: [{ name, image }], selectableCount? })`; helper mengunggah gambar per opsi, mengirim poll image V3, dan mengaitkan setiap media dengan parent poll. Poll teks lama tidak diubah.
- Menambahkan `sock.sendInlineWebUI(...)` dan utility `buildWebuiMessage`/`sendInlineWebUI`. Payload Rich WebUI dibatasi 64 KiB HTML dan diserialisasi sebagai protobuf bytes/enum Yowtech.
- Menambahkan `sock.richMenu(...)` dengan builder `buildRichMenuMessage`/`sendRichMenu` untuk CTA, carousel/row, gambar, disclaimer, dan footer URL.
- Menambahkan `A2UI` builder deklaratif serta `sock.sendA2UI(...)`/`sendA2UIWidget(...)`; menyelaraskan `BloksWidget.fallback = 4` pada source schema dengan generated runtime yang sudah mendukung field tersebut.
- Fitur disusun ulang agar sesuai dengan WAProto dan send pipeline Yowtech.
- Seluruh API baru bersifat opt-in; tidak mengganti `sendMessage`, noSelfSync, newsletter, atau adapter auth yang ada. Tidak ada dependency baru atau penggantian WAProto generated files.
- Tes unit/protobuf/relay lokal lulus 57/57 dengan mock upload/relay. Rendering, penerimaan server, dan perilaku lintas versi klien WhatsApp belum diverifikasi pada akun live.

## 1.0.4-rv — diterbitkan 2026-10-19

- Menambahkan `makeCacheManagerAuthState(cache, sessionKey)` dan `useMongoAuthState(collection, sessionKey)` sebagai adapter auth state opsional. Keduanya memakai BufferJSON, pemulihan protobuf AppState, isolasi sesi, dan `clearState`; tidak menambah dependency backend.
- Menambahkan `resolveJid` dan `resolveJids` untuk target/mention/pesan kutipan/sender, dengan pemetaan LID native dan fallback metadata grup. Hasil yang tak dapat dipastikan adalah `null`, bukan nomor tebakan.
- Menambahkan `makeNewsletterUtils(sock)` untuk convenience send/edit/delete/reaction newsletter, serta `sock.newsletterFetchUpdates(jid, count, after, since)` yang mengembalikan views dan reaksi tanpa mengunduh isi pesan.
- Menambahkan `sock.ws.restart()` dengan timeout penutupan terbatas, perlindungan restart bersamaan, dan penyaringan event dari koneksi lama.
- Menambahkan `autoGroupEphemeral: true` sebagai opsi opt-in. Durasi ephemeral grup diwarisi hanya ketika pemanggil tidak memberi `ephemeralExpiration`; metadata dicache singkat dan kegagalan lookup tidak menghalangi pengiriman normal.
- Menambahkan event `limit-sharing.update` dan `community-owner.update` dari payload MEX yang valid; parser mengabaikan payload malformed.
- Analytics newsletter dan event MEX bergantung pada stanza/payload server yang tidak terdokumentasi dan belum diuji pada akun/channel live. Validasi pada staging sebelum produksi.
- Mempertahankan API lama secara additive. Tidak menggabungkan seluruh fork sumber, tidak menambah dependency baru, dan tidak mengubah fingerprint atau protokol transport.

## 1.0.3-rv — persiapan rilis

- Menambahkan `store.contacts.getAll(limit?)` pada in-memory store. API ini mengembalikan snapshot array kontak; `limit` harus bilangan bulat positif yang aman. Nilai invalid ditolak dengan error `invalid query limit`.
- Menjaga kompatibilitas lama: kontak tetap dapat diakses melalui `store.contacts[jid]`; metode `getAll` non-enumerable sehingga tidak masuk ke `Object.keys()` atau serialisasi store.
- Menyegarkan dokumentasi paket dan API kompatibilitas Yowtech.
- Membersihkan placeholder satu huruf dan arsip ZIP lama yang tidak digunakan dari repo/paket.
- Pembaruan `getAll` merupakan adaptasi kecil yang tetap lokal pada store Yowtech.
- Tidak mengubah protokol, identitas client jaringan, autentikasi, atau fingerprint koneksi.

## 1.0.2-rv

- Menambahkan helper kompatibilitas Yowtech yang bersifat additive.
- Mendukung opsi `noSelfSync` untuk pengiriman pesan, termasuk jalur album/retry.
- Menambahkan helper status, penghapusan status grup, pengiriman blocklist, evaluasi tautan grup secara eksplisit, helper status newsletter, dan normalisasi event call-log.
- Memperkeras pemeriksaan rilis npm manual.

Lihat [README.md](README.md) untuk panduan penggunaan dan catatan kompatibilitas yang lebih rinci.
