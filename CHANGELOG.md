# Changelog

## 2.1.0-rv

- Panggilan suara/video dan room kini bawaan fork lewat subpath `yowtech/voip` (`createCallManager(sock)`: buat call link lalu join, join call link yang ada, group call, jawab panggilan), tanpa perlu memasang `baileys-voip` atau alias `overrides` di proyek pemakai. Mesinnya WASM whatsapp-rust yang diadaptasi dari `baileys-voip` 0.1.2 (MIT, atribusi di `lib/Voip/NOTICE.md`), dimuat malas saat manager dibuat; `node-datachannel` (MPL-2.0) menjadi `optionalDependencies` agar jalur media relay ikut terpasang otomatis bersama Yowtech dan kegagalan platformnya tidak menggagalkan instalasi. Mesin WASM disimpan sebagai teks base64 ter-gzip (`lib/Voip/pkg/yowtech_voip_bg.wasm.gz.b64.*`) dan di-decode saat runtime, sehingga repo tetap teks dan tidak ada file biner yang perlu diunduh terpisah. Ukuran paket naik sekitar 4,3 MB (WASM) dan instalasi bertambah binary platform `node-datachannel` sekitar 9–13 MB di disk. Media relay tetap butuh UDP keluar dari host/panel.

## 2.0.0-cv

- Dukungan host untuk plugin panggilan `baileys-voip` (bot join room audio/video): ekspor publik `readTcToken`/`issueTcTokenIfNeeded`, `sock.getStatus()`, dan `sock.setCallStanzaHandler(handler)` (handler melihat stanza `<call>` sebelum diparse dan dapat mengambil alih ack dengan `{ ack: 'handled' }`; kegagalan handler jatuh ke ack generik). Aditif, tanpa perubahan perilaku bila handler tidak dipasang.
- Stiker animasi terdeteksi otomatis: stiker tunggal WebP beranimasi kini dikirim dengan `isAnimated: true` tanpa perlu diset manual (nilai eksplisit dari pemanggil tetap dihormati), termasuk hasil konversi di sticker pack.
- Dependency `music-metadata` dibuang agar paket lebih ringan. Durasi audio (`seconds`) kini dihitung lewat peer opsional `audio-decode` yang sudah dipakai untuk waveform; tanpa peer itu audio tetap terkirim, hanya tanpa durasi otomatis. Stiker audio tidak terpengaruh.

## 2.0.0-mv

- Ekspor publik baru `readViewOnce(sock, quotedMsg, { store })` dan `unwrapViewOnceMessage`: membaca media/teks View Once dari salinan store/cache yang paling lengkap, dengan satu kali media-retry (re-upload) bila URL CDN hilang atau 404/410, batas ukuran, dan error beralasan (`data.reason`). `assertMediaContent` kini mengenal `ptvMessage` agar media-retry PTV tidak gagal.

- Identitas fork dibersihkan jadi mark Yowtech sendiri: namespace API lama diganti `sock.yowtech` (status/grup/privasi/newsletter/tautan plus plugin/middleware/hooks/router dalam satu namespace), event `yowtech.call-log`, opsi config `yowtechCompat`, ekspor `YowtechPluginManager`, dan `Browsers.yowtech`. Ini perubahan breaking untuk pemakai namespace lama; atribusi lisensi upstream di LICENSE tetap dipertahankan dan copyright Yowtech ditambahkan.

## 2.0.0-rv

- Mulai lini versi 2 dari basis pairing stabil 1.0.8-rv: versi WhatsApp Web 2.3000.1051815529 kini satu sumber (`lib/Defaults/version.js`) untuk Defaults dan fallback `fetchLatestBaileysVersion`/`fetchLatestWaWebVersion`, menutup akar 405 pairing akibat fallback basi, dengan regression test kesamaan versi.
- Retry receipt melaporkan kode error dekripsi asli (bukan hardcode `0`) dan tidak lagi mengirim NACK 500 setelah retry receipt.
- `makeKeyedMutex` mendapat `exclusive()` aditif untuk drain semua key saat shutdown.

Perubahan penting untuk paket `yowtech` dicatat di sini.

## 1.1.2-cv

- Kembalikan versi WhatsApp Web ke 2.3000.1051815529; 1058247641 ditolak server dengan 405 saat pairing.

## 1.1.1-cv

- Perbarui versi WhatsApp Web ke 2.3000.1058247641; versi lama ditolak server dengan error 405 saat pairing.

## 1.1.0-cv

- Bundle adaptasi WhiskeySockets: metadata community `<group><parent/>`, parser USync bot profile, meta node view-once, skip record app-state yang gagal decode, addressing retry ke device LID sendiri, metadata media newsletter (thumbnail/durasi/waveform), dan structured log offline_preview.

## 1.0.10-rv

- Force-refresh session LID hanya untuk mapping yang baru/berubah; LID yang sudah dikenal tidak lagi mengganti session aktif pada setiap device-cache miss.
- Aggregate vote poll kini mendukung `pollCreationMessageV5` dan `pollCreationMessageV6`.
- Notifikasi grup `w:gp2` mempertahankan `pushName` dari atribut `notify` pada stub/message yang dihasilkan.

## 1.0.9-rv

- Menyamakan identitas repo/package sebagai Yowtech Baileys dan menghapus metadata bot lama dari package library.
- Memperbaiki retry cache agar hanya pesan keluar yang dapat dikirim ulang.
- Memperkeras media URL/download/upload, verifikasi integritas media, auth state, app-state/history sync, retry, store, event buffer, dan offline queue.
- Menghapus fallback donasi serta provenance/signature Meta AI buatan dari helper Rich.
- Membuat `resolveJid` fail-closed untuk target eksplisit dan memperketat helper Yowtech/Rich/A2UI.
- Menambahkan CI, build CommonJS yang reproducible dari source repo, pemeriksaan isi tarball, dan workflow publish dari commit aktual.

## 1.0.8-rv

- Rilis package Yowtech sebelumnya pada dist-tag `rv`.

## 1.0.7-rv — release version

- Menyelaraskan metadata versi paket dan dokumentasi rilis.
- Tidak ada perubahan API, dependency, atau perilaku runtime pada rilis ini.
- Seluruh 56 test lokal lulus sebelum publish.

## 1.0.6-rv — release version

- Memigrasikan sub-platform Windows dari `WIN32` yang sudah retired ke `WIN_HYBRID` mengikuti upstream Baileys.
- Seluruh 56 test lokal lulus sebelum publish.

## 1.0.5-rv — diterbitkan 2026-10-20

- Menambahkan `sock.sendImagePoll(jid, { name, options: [{ name, image }], selectableCount? })`; helper mengunggah gambar per opsi, mengirim poll image V3, dan mengaitkan setiap media dengan parent poll. Poll teks lama tidak diubah.
- Menambahkan `sock.sendInlineWebUI(...)` dan utility `buildWebuiMessage`/`sendInlineWebUI`. Payload Rich WebUI dibatasi 64 KiB HTML dan diserialisasi sebagai protobuf bytes/enum Yowtech.
- Menambahkan `sock.richMenu(...)` dengan builder `buildRichMenuMessage`/`sendRichMenu` untuk CTA, carousel/row, gambar, disclaimer, dan footer URL.
- Menambahkan `A2UI` builder deklaratif serta `sock.sendA2UI(...)`/`sendA2UIWidget(...)`; menyelaraskan `BloksWidget.fallback = 4` pada source schema dengan generated runtime yang sudah mendukung field tersebut.
- Adaptasi fitur dilakukan dengan izin pengguna dari [RennZSync/baileys](https://github.com/RennZSync/baileys), lalu disusun ulang agar sesuai dengan WAProto dan send pipeline Yowtech.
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
- Menyegarkan dokumentasi paket dan API kompatibilitas Yowtech, termasuk batasan yang belum diuji pada akun WhatsApp langsung.
- Membersihkan placeholder satu huruf dan arsip ZIP lama yang tidak digunakan dari repo/paket.
- Pembaruan `getAll` merupakan adaptasi kecil, target-native, yang terinspirasi dari API store ZapO-js. Kode ZapO, transport, protokol, dan paket-paketnya tidak digabungkan atau dijadikan dependency.
- Tidak mengubah protokol, identitas client jaringan, autentikasi, atau fingerprint koneksi.

## 1.0.2-rv

- Menambahkan permukaan kompatibilitas Yowtech yang bersifat additive melalui `sock.yowtech`.
- Mendukung opsi `noSelfSync` untuk pengiriman pesan, termasuk jalur album/retry.
- Menambahkan helper status, penghapusan status grup, pengiriman blocklist, evaluasi tautan grup secara eksplisit, helper status newsletter, dan normalisasi event call-log.
- Memperkeras pemeriksaan rilis npm manual.

Lihat [README.md](README.md) untuk panduan penggunaan.
