# Changelog

## Unreleased

- AiRich sources: block `sources` dan citation inline kini metadata asli `richResponseSourcesMetadata.sources[]` + `GenAISearchCitationItem`, bukan teks markdown; URL kosong error tanpa fallback vendor.
- AiRich suggestions: pill `GenAIFollowUpSuggestionPillPrimitive` di layout ActionRow, bukan teks markdown.
- AiRich envelope: `botMetadata.botResponseId` kini sama dengan unified `response_id`.
- AiRich capture: `decodeAIRich`/`aiRichCapture.parse` mem-parse wrapped+direct, unified JSON/base64, unknown primitive tetap raw, flatten teks, redaksi secret, URL incoming tidak di-fetch.
- AiRich primitive baru: image `GenAIImagePrimitive`+MediaItem, video `GenAIImaginePrimitive` ANIMATE, tip/footer `GenAIMetadataTextPrimitive`, latex composer, widget 3P, footerAction.
- AiRich layout baru: VStack, Grid, ActionRow selain Single/HScroll.
- AiRich field dilengkapi: product `price_display_string/description/retailer_id/thumbnail{mime,width,height}`, post caption/subtitle/likes/comments/shares/source/url.
- AiRich reels/post: hardcode `is_verified`/counts/source dihapus, hanya diisi bila caller memberikan.
- AiRich markdown diperluas: `:::suggest/tip/footer/video/product/image`, fenced code, tabel markdown, gambar inline, link, citation `[](url)`, latex `$$...$$`.
- AiRich eksperimen opt-in: `direct:true` field 97 tanpa wrapper dan `unifiedEncoding:'json'|'base64'`; default tetap wrapped base64, render belum terbukti panel.
- AiRich live-edit builder opt-in: `createAiRichBuilder` add/addSection/addSubmessage/insertAt/replace/send/sendEdit, image status GENERATING.
- Buttons: `buttonsMessage` mentah yang membawa `locationMessage` diteruskan apa adanya, tidak lagi throw Invalid media type; bentuk buttons lain tetap perilaku sebelumnya.
- Interactive: `options.contextInfo` disalin utuh ke `interactiveMessage.contextInfo` (mention/quoted/newsletter tidak hilang), digabung di atas contextInfo konten.

## 2.2.2-cv — 26 Desember 2026

- AiRich composer opt-in `sock.yowtech.aiRich` (text/code/table/product/post/reels/sources/suggestions, reel carousel submessage type 9) dan parser markdown subset `:::post`/`:::reels`; default mati, URL media wajib https publik.
- Capture AiRich masuk opt-in `aiRichCapture`: bounded, redaksi token/secret, lokal saja.
- Username socket opt-in `username()`: check/set/delete/PIN/findByUsername, fail-closed sampai query_id MEX terverifikasi diberikan.
- HD profile picture opt-in `hdProfilePicture`: byte asli JPEG/PNG tanpa crop/resize lewat IQ w:profile:picture.
- Auth store adapter opsional Redis/Postgres/MySQL/Mongo (KV) tanpa dependency wajib; driver diimpor dinamis dan error jelas bila belum terpasang.
- Sticker pipeline opt-in `stickerPipeline`: deteksi WebP/Lottie, builder Lottie, stiker bersuara lewat stickerAudio.
- Scheduler persisten opt-in + `broadcastPaced` rate limiter; file job mode 0600, tulis atomik.
- Auto-reject call opt-in `autoRejectCall` dengan allowlist.
- HTML app builder opt-in `htmlApp`: sanitasi ketat (script/handler/URL javascript dibuang) + fallback teks. PERINGATAN: permukaan keamanan besar, default mati, jangan aktifkan untuk HTML tak tepercaya.
- Native flow opt-in `nativeFlow`: reply/URL/copy/call button, list single_select, carousel; tanpa OTP/payment.
- Audit exec: satu-satunya spawn adalah ffmpeg extractVideoThumb dengan arg-array, path/seek/dimensi divalidasi, protocol whitelist file; tidak ada shell injection ditemukan.

- Sistem opt-in `stickerAudio`: stiker bersuara lewat pesan induk `stickerMessage` + anak audio `associatedChildMessage` dengan `messageAssociation` tipe `STICKER_ANNOTATION` (11), mengikuti pola asosiasi album/image-poll; kedua media diunggah terenkripsi sebelum relay. API `sock.yowtech.stickerAudio(chat, stickerBuffer, audioBuffer, options?)`, default mati — aktifkan lewat `yowtechCompat: { stickerAudio: true }` atau `sock.yowtech.stickerAudio.enable(true)`, pemanggilan saat mati melempar error.
- Sistem opt-in `normalizeAnimatedSticker(buffer, { maxBytes, maxDuration })`: normalisasi stiker animasi ke 512x512 WebP muat `maxBytes` (default 500KB) dan `maxDuration` ms (default 10000) memakai ekstraksi frame per halaman `sharp` + encode WebP animasi, tanpa ffmpeg; kualitas/frame-rate diturunkan iteratif, frame/durasi dibatasi, dan sidecar frame pertama tetap terpasang saat hasil normalisasi diunggah.

## 2.2.2-mv

- Sistem opt-in `deadEvent`: saklar global default mati; saat aktif trigger `group-participants.update` (welcome/goodbye/promote/demote) tidak disampaikan ke listener SC/user, sementara konsumen internal (CubeSolver, AutoLog V2, groupMetadataCache, in-memory store) tetap menerima agar state library tetap benar. API `yowtechCompat: { deadEvent: true }` dan `sock.yowtech.deadEvent(true|false)`; tanpa argumen mengembalikan status `{ active, suppressed }`.

- Sistem opt-in `cubeSolver`: peta identitas LID ↔ nomor (dari JidResolver + MentionJid Conan) yang belajar pasangan dari `participantAlt`/`remoteJidAlt`/mention/quoted, bounded LRU+TTL, per-socket, default mati. Bila aktif, CubeLens me-resolve sender/mention/quoted yang hanya membawa LID ke nomor 62 asli dari pasangan yang dipelajari sebelumnya; nomor tidak pernah dikarang dan CubeLens tanpa solver tidak berubah.
- Sistem opt-in `mediaCache`/`rememberMedia`: cache recall media bounded (dari MediaCache Conan) per-socket, in-memory, `maxEntries` 200/`maxBytes` 64MB/`maxEntryBytes` 16MB/TTL 1 jam, mode buffer + descriptor untuk unduhan/kirim-ulang quoted/RVO, kredensial descriptor tidak di-log; default mati tanpa listener.

- Sistem opt-in `cubeLens`: serializer pesan bawaan Yowtech bentuk `m` seperti Conan (sender/target LID-vs-nomor bersih, mention/quote, parsing command, helper reply/react/download), default mati; serialisasi otomatis lewat event `yowtech.cubelens` hanya bila diaktifkan, role owner/premium dari opsi/callback tanpa akses database.

- Sistem opt-in `mediaSizeGuard`: gerbang ukuran media download/upload, default mati. Perlindungan unduhan hanya lewat `guard.download(...)` dan `sock.downloadMediaMessage` yang terbungkus; ekspor standalone `downloadMediaMessage` tidak tercakup batas guard. Mode stream diputus penghitung byte saat melewati batas (deklarasi kecil yang bohong tertahan), deklarasi hilang/invalid dan plain Long ditangani strict, unggahan fail-closed bila ukuran tidak bisa dipastikan.
- Sistem opt-in `stanzaSizeMonitor`: pengamat ukuran stanza dua arah, default mati, hanya logging ringkas tanpa isi stanza dan tidak memblokir. Frame masuk mentah diukur persis dari `byteLength` lewat event `message` socket (terikat ulang saat reconnect), stanza keluar diestimasi early-exit dengan angka batas bawah yang jujur.
- Sistem opt-in `autoLogMessagesV2Action` dan revisi `autoLogMessages`: log dipisah per scope dan per ID chat (tiap grup/private file sendiri), bounded, default mati; file log lama yang tercampur tidak dipindah/dibaca/ditulis lagi, dan semantik `path` v1 kini base path.
- AutoLog diperketat sesudah review: domain chat tak dikenal masuk bucket `unknown/` (tidak lagi diam-diam private), rotasi ring tail-read (tidak membaca file utuh), toggle enable/disable/dispose terserialisasi tanpa baris hilang/dobel, karakter kontrol dibuang agar satu action satu baris, bound `maxFiles`/`maxTotalBytes` ketat walau burst (termasuk file yang masih antre), dan stem file anti-tabrakan dengan sufiks hash untuk ID yang disanitasi.

- Socket: ping server `urn:xmpp:ping` kini dijawab iq result dengan id yang sama, jadi koneksi tidak kena kick stream error ping.
- Socket: event yang ter-buffer untuk batch offline kini di-flush sebelum close dilaporkan, jadi event yang sudah di-ack tidak hilang saat koneksi berakhir di tengah batch; listener yang throw tidak menyembunyikan close.
- Socket: `close()` kini terminate sesudah grace 2 detik bila peer tidak menjawab close frame, jadi koneksi half-open tidak lagi menggantung reconnect sekitar 30 detik; `send()` saat belum tersambung melaporkan error lewat callback.
- Media cache: cache hit tidak lagi mewarisi field per-pesan dari pesan pertama (caption, contextInfo/mentions, viewOnce, ptt, gifPlayback, backgroundArgb), dan bentuk video/ptv mengikuti pesan baru, jadi media yang sama tidak membawa caption penerima sebelumnya.

## 2.2.2-rv

- Crypto: `aesDecryptGCM` memvalidasi auth tag 16 byte (`authTagLength`), jadi tag terpotong tidak lagi diterima.
- Crypto: padding PKCS#7 divalidasi penuh dan `r=0` ditolak, jadi plaintext rusak tidak lolos diam-diam.
- MEX Argo: decoder Argo untuk balasan MEX newsletter format binary/argo (jalur profil Android), JSON tetap dipertahankan dan error jadi Boom 502.
- Sistem opt-in `stanzaDiffRecorder`: merekam diff stanza untuk diagnosis, default mati dan bounded.
- Sistem opt-in `downloadQueue`: antrean unduhan media dengan batas konkurensi, default mati.
- Sistem opt-in `deviceWatcher`: memantau perubahan device sesi multi-device, default mati.
- Sistem opt-in `reconnectBackoff`: backoff reconnect yang lebih cerdas, default mati.
- Sistem opt-in `editHistory`: menyimpan riwayat edit pesan secara bounded, default mati.
- Sistem opt-in `logRotation`: rotasi log cerdas di panel, default mati.
- Sistem opt-in `crashReport`: membundel laporan crash untuk diagnosis, default mati.
- Sticker: `firstFrameLength`/`firstFrameSidecar` dihitung saat enkripsi untuk stiker animasi, jadi klien bisa menampilkan frame pertama dan tidak lagi menunjukkan placeholder download yang tidak bisa dipencet.
- Sticker: `stickerSentTs` kini diset di semua jalur enkripsi, bukan hanya newsletter.
- Group status: stanza `<status>` grup ditangkap, didekripsi, lalu di-upsert sebagai pesan bertanda `isGroupStatus` (hybrid CB + pesan), jadi plugin moderasi seperti AntiSwGc cukup mendengar `messages.upsert`.
- Isi 2.2.1-cv ikut terbawa.

## 2.2.1-mv

- VoIP relay transport: opsi eksperimental opt-in `relayTransport: 'udp' | 'tcp' | 'auto'` pada `createCallManager(sock, { relayTransport })`; `auto` mencoba UDP dulu lalu retry sekali lewat ICE-TCP (`enableIceTcp` + kandidat remote TCP passive ke port relay yang sama) untuk host/panel yang memblokir UDP keluar. Default tetap UDP; belum terverifikasi apakah relay WhatsApp menerima ICE-TCP, jadi ini jalur uji panel, bukan jaminan media tersambung.
- Isi 2.2.1-rv ikut terbawa: migrasi gap aman WhiskeySockets/Elaina/chaeulso/ntzck (TOKEN_MAP, JID lossless, registration ID 14 bit, poll hash, reporting token, sender device, status ack, chat theme, BloksWidget, album, InteractiveBuilder, dual ESM/CJS).

## 2.2.1-rv

- WABinary TOKEN_MAP: map token kini tanpa prototype dan lookup dijaga, jadi string `constructor`/`toString` tidak lagi rusak saat encode.
- WABinary JID: string hanya di-encode sebagai JID bila lossless; alamat mirip JID yang akan berubah kini dikirim apa adanya.
- Registration ID: ID registrasi baru memakai penuh 14 bit, bukan hanya satu byte.
- Poll: hash opsi polling memakai base64, jadi vote dari bytes proto tidak lagi jatuh ke Unknown.
- Reporting token: pesan terbungkus/edited mempertahankan isi dalamnya, varint 64-bit aman, dan input rusak ditolak tanpa bypass batas.
- Sender device: device pengirim dikecualikan dari distribusi sender-key grup/status dan cache device dipisah per akun PN/LID.
- Status ack: stanza status masuk di-ack, ack ganda didedupe, dan stream error ack 500 diperlakukan sebagai koneksi tertutup 428 agar bisa reconnect.

- Chat theme: `sock.setChatTheme(jid, theme)` / `sock.clearChatTheme(jid)` (plus ekspor `buildChatThemeSetting`/`buildChatThemeMessage`/`setChatTheme`/`clearChatTheme` dan content key `{ chatTheme }`) memakai proto yang sudah ada (`ProtocolMessage` tipe `CHAT_THEME_SETTING` 34 + `ChatThemeSetting`): preset `colorSchemeId`, wallpaper `stock`/`default`/`solid`/`custom`, dan `clear`. Id preset/stock adalah id opak dari pemanggil, tidak dibuat-buat.
- BloksWidget: content key `{ bloksWidget, text?, footer?, nativeFlow? }` dan `buildBloksWidget(input)` (string data, object data, widget eksplisit, atau builder A2UI) menormalisasi ke `InteractiveMessage.bloksWidget` field 8, termasuk di samping tombol nativeFlow/carousel, dengan node biz yang sesuai.
- Album: `validateAlbumContent(album)` memvalidasi semua item (tepat satu image/video, 2-30 media) sebelum parent `albumMessage` di-relay, jadi item tidak valid tidak meninggalkan album setengah terkirim.
- InteractiveBuilder: builder fluent ramping (`body`/`quickReply`/`urlButton`/`copyButton`/`callButton`/`carousel`/`bloks`/`aiRich`) di atas content key lokal yang sudah ada; `build()` menghasilkan content biasa untuk `sendMessage`, tanpa mengubah `MessageBuilder`.
- Perbaikan kecil: content nativeFlow/carousel tanpa text/media tidak lagi gagal `Invalid media type`, dan header media kartu carousel tidak lagi hilang saat kartu memakai `text`.

## 2.2.0-rv

- WABinary decode: `readInt` kini unsigned, jadi panjang `BINARY_32` besar memicu end-of-stream dan kursor tidak mundur; stanza rusak/berbahaya tidak lagi lolos sebagai panjang negatif.
- Relay peer: pesan `category=peer` tidak lagi dibungkus `deviceSentMessage`, sesuai perilaku WhatsApp Web untuk pesan peer/AppState.
- Relay LID: kirim langsung ke LID remote tanpa device tujuan terenkripsi kini gagal Boom 422, bukan sukses palsu tanpa penerima.

## 2.1.0-cv

- Member label: `showAdminBadge` kini ada di proto Yowtech (`MemberLabel` field 3, bool, mengikuti proto WhatsApp upstream), jadi label anggota grup bisa menampilkan badge admin beneran dan field itu tidak lagi dibuang saat encode.
- Member label API: `sock.updateMemberLabel()` menerima opsi `showAdminBadge` (opsi objek, boolean, atau bentuk objek label) tanpa mematahkan pemanggilan lama; label kosong kini dikirim sebagai `tag_reason: user_delete` agar penghapusan label dikenali server.

## 2.1.0-mv

- Bundle P1 socket/receipt (adaptasi WhiskeySockets #3137/#3146/#3088/#3143/#3140/#3145/#3128/#3129): parameter routing `ED` kini benar-benar terkirim, hanya ke endpoint default `wss://web.whatsapp.com/ws/chat` dan tanpa memutasi URL pemanggil (sebelumnya kondisi protokol tidak pernah cocok sehingga ED tidak pernah terkirim); ping keep-alive yang gagal terkirim atau tidak dijawab menutup koneksi sebagai `connectionLost` walau frame lain masih masuk, balasan error tetap dianggap hidup; update kredensial tanpa nama tidak lagi mengirim `<presence/>` kosong yang membuat akun tampak online; kegagalan delivery receipt tidak lagi menelan pesan yang sudah terdekripsi (ack biasa lalu pesan tetap di-emit, receipt `hist_sync` gagal hanya di-log); receipt `sender` 1:1 kini dialamatkan ke device pengirim untuk PN/LID/hosted dengan `recipient` ternormalisasi; `shouldIgnoreJid` menilai pesan dari device sendiri berdasarkan penerimanya (pesan `peer` tidak pernah di-ignore) sehingga konfigurasi ignore/allowlist tidak membuang PDO recovery dan DSM/retry; macOS Desktop tidak lagi mengklaim sub-platform DARWIN yang ditutup server dengan 428; display pairing code dinormalisasi ke OS/browser yang dikenal WhatsApp (mis. `Browsers.yowtech` menjadi `Chrome (Mac OS)`), ekspor baru `getPairingCodePlatform`.
- Bundle P1 retry/Signal (adaptasi WhiskeySockets #3082/#3124/#3149/#3107/#3084/#3127/#3089/#3101/#3133): retry resend dienkripsi tepat sekali untuk requester (sebelumnya dobel `<enc>` ditolak server 479) dengan sesi requester dipastikan dulu; payload grup dipertahankan sesudah retry sukses agar device lain bisa meminta lagi, payload 1:1 dibersihkan per chat; budget retry request di-charge sekali di bawah lock per pesan dan count hasil increment dipakai langsung (tanpa re-read cache yang balapan), counter yang sudah habis tidak lagi dibersihkan, dan count dipulihkan dari cache durable sesudah reconnect (`restoreRetryCount`); budget batch receipt di-charge per id di muka sehingga id pertama yang habis tidak memblokir id lain; pesan Restricted chat (`sender_drop`) tidak lagi meminta placeholder resend ke HP; satu device yang pre-key-nya ditolak tidak lagi menggagalkan injeksi sesi device lain maupun seluruh pengiriman (salinan ke device sendiri opsional selama ada penerima tujuan, distribusi sender key yang gagal total tetap mengirim ke device yang sudah punya key, dan device yang gagal tidak lagi ditandai sudah punya sender key); mapping LID/PN hosted dan pasangan terbalik disimpan dengan arah yang benar dan lookup balik hosted LID berfungsi. Bug lokal `id` tak terdeklarasi di jalur resend retry yang bisa mengabort batch sesudah relay pertama juga diperbaiki.

- Logger stanza panggilan opt-in untuk riset signaling chat audio/group voice chat: aktifkan lewat config `callStanzaLogger` (`true` | fungsi sink | opsi) atau `sock.setCallStanzaLogger(...)`, ambil hasil dengan `sock.getCallStanzaLog()`, kosongkan dengan `sock.clearCallStanzaLog()`. Mencatat stanza `<call>` masuk (sebelum diparse dan sebelum handler VoIP, tanpa mengambil alih ack), stanza `<call>` keluar lewat `sendNode` termasuk `link_create` dan respons querynya, serta `<notification>` terkait panggilan. Mati secara bawaan; payload binary (kunci panggilan terenkripsi) tidak pernah dicatat mentah, hanya panjang byte + fingerprint sha256, dan atribut token/key disensor. Buffer memori terbatas (bawaan 200 entri) dan sink yang error tidak mengganggu socket. Ekspor publik: `createCallStanzaLogger`, `redactCallStanza`, `formatCallStanza`, `isCallRelatedNotification`. Aditif; `sock.setCallStanzaHandler` untuk mesin VoIP tidak berubah.
- Guard identitas panggilan: `learnIdentity` host VoIP tidak lagi menimpa mapping LID↔PN yang sudah dikenal dan berbeda, dan menolak klaim atas LID/PN sendiri dari offer (pola advisory upstream GHSA-gr39-hf76-ppfv; core `handleCall` Yowtech memang tidak pernah menyimpan mapping dari offer). Frame `<call>` juga tidak lagi dicetak mentah di `logger.trace` XML; jalur risetnya logger stanza tersensor di atas.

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
