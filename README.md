# Yowtech

Library klien WhatsApp Web milik Yowtech, dengan adapter auth state opsional, helper newsletter/JID, namespace API `sock.yowtech`, ImagePoll, dan builder Rich UI eksperimental. Ini bukan SDK resmi WhatsApp/Meta dan tidak berafiliasi dengan WhatsApp atau Meta.

[![npm version](https://img.shields.io/npm/v/yowtech)](https://www.npmjs.com/package/yowtech)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522.5-339933)](https://nodejs.org/)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

## Rilis terbaru: `2.2.2-cv` (dist-tag `latest`)

Perubahan terbaru:

- Lini versi 2 dari basis pairing stabil 1.0.8-rv; versi WhatsApp Web satu sumber, menutup akar 405 pairing akibat fallback basi.
- Identitas package, namespace API (`sock.yowtech`), dan browser profile memakai mark **Yowtech** sendiri.
- Memperkeras retry pesan, download/upload media, auth state, app-state/history sync, store/event buffer, dan helper Rich/Yowtech.
- Menghapus fallback URL donasi serta provenance/signature Meta AI buatan dari helper Rich.
- `resolveJid` untuk target eksplisit sekarang fail-closed agar tidak salah penerima.
- CI dan workflow publish membangun serta menguji artefak dari commit yang sama.
- Format Rich UI/ImagePoll tetap eksperimental dan bergantung dukungan server/klien WhatsApp; validasi pada staging sebelum produksi.

Belum rilis (Unreleased):

- Buttons: `buttonsMessage` mentah ber-`locationMessage` diteruskan apa adanya.
- Interactive: `options.contextInfo` disalin utuh ke `interactiveMessage` (mention/quoted/newsletter aman).

Rincian perubahan tersedia di [CHANGELOG.md](CHANGELOG.md).

## Persyaratan

- Node.js **22.5 atau lebih baru**.
- Akun WhatsApp yang dapat dipasangkan ke WhatsApp Web.
- Penggunaan mengikuti ketentuan WhatsApp dan hukum setempat. Hindari pengiriman massal yang tidak diminta; pembatasan akun tetap ditentukan oleh WhatsApp.

## Instalasi

```bash
npm install yowtech
```

## Mulai cepat

Simpan kredensial hanya pada penyimpanan lokal yang aman. Jangan commit folder `auth_info` ke Git.

```js
import makeWASocket, { useMultiFileAuthState } from 'yowtech'

const { state, saveCreds } = await useMultiFileAuthState('./auth_info')
const sock = makeWASocket({ auth: state })

sock.ev.on('creds.update', saveCreds)
sock.ev.on('connection.update', ({ connection, qr }) => {
  if (qr) console.log('Pindai QR dengan WhatsApp:', qr)
  if (connection) console.log('Status koneksi:', connection)
})

sock.ev.on('messages.upsert', async ({ messages, type }) => {
  if (type !== 'notify') return
  const message = messages[0]
  if (message?.message?.conversation === 'ping') {
    await sock.sendMessage(message.key.remoteJid, { text: 'pong' })
  }
})
```

API utama mengikuti pola `makeWASocket` Baileys dan mencakup socket/event emitter, pesan, grup/komunitas, media, newsletter, store, WABinary, dan WAProto yang diekspor paket. Lihat deklarasi pada `lib/` dan `WAProto/` untuk tanda tangan lengkap setiap API.

## In-memory store dan `contacts.getAll`

`makeInMemoryStore()` mengumpulkan chat, kontak, pesan, metadata grup, presence, label, dan asosiasi label dari event socket.

```js
import makeWASocket, { makeInMemoryStore, useMultiFileAuthState } from 'yowtech'

const store = makeInMemoryStore()
const { state, saveCreds } = await useMultiFileAuthState('./auth_info')
const sock = makeWASocket({ auth: state })
store.bind(sock.ev)
sock.ev.on('creds.update', saveCreds)

// Kontak tetap dapat diakses dengan pola yang sudah ada:
const contact = store.contacts['123456789@s.whatsapp.net']

// API baru, async dan mengembalikan array snapshot:
const allContacts = await store.contacts.getAll()
const firstHundred = await store.contacts.getAll(100)
```

`limit` boleh tidak diberikan. Jika diberikan, nilainya harus bilangan bulat positif yang aman (`Number.isSafeInteger`). Nilai `0`, negatif, desimal, `NaN`, dan tak hingga akan ditolak. Fungsi ini hanya mengembalikan kontak yang saat itu ada di in-memory store; ia tidak meminta daftar kontak baru dari server. Seperti store Baileys in-memory lainnya, data di dalamnya tidak persisten kecuali aplikasi menyimpan dan memulihkannya sendiri.

## API tambahan `sock.yowtech`

Setiap socket hasil `makeWASocket()` memperoleh namespace additive `sock.yowtech` (status, grup, privasi, newsletter, tautan, plugin, middleware, hooks, router).

### `noSelfSync`

Opsional untuk mencegah salinan sinkronisasi ke perangkat tertaut pada pengiriman tertentu:

```js
await sock.sendMessage(jid, { text: 'Pesan tanpa salinan ke perangkat tertaut' }, {
  noSelfSync: true
})
```

Tanpa opsi ini perilaku sebelumnya dipertahankan. Opsi diteruskan melalui jalur album media dan retry terkait. Chat ke akun sendiri tetap diperlakukan sebagai self-chat.

### CubeLens (serializer bawaan)

Serializer pesan khas Yowtech, bentuk `m` seperti sistem Conan, supaya plugin tidak parsing nomor/sender/target sendiri-sendiri. Panggilan manual selalu eksplisit; serialisasi otomatis hanya bila diaktifkan:

```js
const m = await sock.yowtech.cubeLens(rawMessage, {
  owners: ['6281234567890'],
  prefixes: /^[./#!]/
})
m.number        // nomor bersih pengirim (LID dipasangkan ke nomor bila alt tersedia)
m.sender        // JID bersih tanpa device suffix
m.mentionedNumber
m.quoted?.number
m.isCmd; m.command; m.args
await m.reply('halo')

// otomatis: yowtechCompat: { cubeLens: true } atau { cubeLens: { auto: true, owners: [...] } }
sock.ev.on('yowtech.cubelens', ({ messages }) => { /* m[] siap pakai */ })
```

Default mati: tanpa `yowtechCompat.cubeLens`, tidak ada serialisasi otomatis dan perilaku socket tidak berubah. Role partner/premium tidak dibaca dari database — isi lewat opsi `owners`/`premium`/`roles` (array atau callback). Metadata grup (isAdmin/isBotAdmin) hanya bila opsi `groupMetadata: 'cache' | 'fetch'` dipilih.

### CubeSolver (peta identitas LID ↔ nomor)

Pasangan CubeLens: CubeLens membaca satu pesan, CubeSolver mengingat pasangan identitas antar-pesan. Sekali WhatsApp mengirim pasangan LID + nomor (`participantAlt`/`remoteJidAlt`), pasangan itu dipelajari; pesan berikutnya yang hanya membawa LID tetap ter-resolve ke nomor 62 asli di `m.number`/`m.phone`/`m.mentionedNumber`/`m.quoted.number`. Nomor tidak pernah dikarang — LID yang belum pernah berpasangan tetap fallback ke ID LID.

```js
const sock = makeWASocket({
  yowtechCompat: {
    cubeSolver: true,                 // atau { maxEntries, ttlMs }
    cubeLens: { auto: true, owners: ['6281234567890'] }
    // alternatif: cubeLens: { auto: true, solver: true }
  }
})
sock.yowtech.cubeSolver.numberFor('123456789012345@lid') // nomor bila sudah dipelajari
sock.yowtech.cubeSolver.numberFor('123456@lid')
sock.yowtech.cubeSolver.jidFor('123456@lid')    // JID nomor bila dikenal, LID tetap LID bila tidak
sock.yowtech.cubeSolver(false)                  // matikan + lepas listener
```

Default mati: tanpa aktivasi tidak ada listener dan CubeLens berperilaku persis seperti sebelumnya. Instance per-socket, bounded (`maxEntries` default 5000 LRU, `ttlMs` default 30 hari), device suffix dibuang.

### MediaCache / rememberMedia (memori media)

Mengingat media yang pernah dilihat/dikirim supaya bisa dipakai lagi (kirim ulang/quote/unduh) tanpa unduh ulang, termasuk media quoted yang `url`/`directPath`-nya dihapus WhatsApp. Opt-in, per-socket, in-memory saja, bounded nyata: `maxEntries` default 200, `maxBytes` total 64MB, `maxEntryBytes` 16MB, TTL default 1 jam (umur URL media), LRU. Descriptor media (termasuk kredensial unduhan) tidak pernah di-log dan tidak muncul di `stats()`/`list()`.

```js
const sock = makeWASocket({ yowtechCompat: { mediaCache: true } })
// media masuk otomatis diingat sebagai descriptor chat:id
const entry = sock.yowtech.mediaCache.recall(messageId)        // atau recallMedia(chatJid, messageId)
if (entry) await sock.sendMessage(chatJid, entry.content())
sock.yowtech.mediaCache(false)                  // matikan + lepas listener
```

Default mati: tanpa aktivasi tidak ada listener dan tidak ada media yang ditahan di memori.

### deadEvent (matikan trigger event grup)

Saklar global opt-in, default mati. Saat aktif, trigger `group-participants.update` (welcome/goodbye/promote/demote/leave) tidak disampaikan ke listener SC/user, jadi kartu welcome/promote diam dari sumbernya. Konsumen internal library tetap menerima: CubeSolver tetap belajar pasangan LID, AutoLog V2 tetap mencatat, groupMetadataCache dan in-memory store tetap update. Event lain (pesan, reaksi, presence) tidak terpengaruh.

```js
const sock = makeWASocket({ yowtechCompat: { deadEvent: true } })
// atau runtime:
sock.yowtech.deadEvent(true)    // matikan trigger event grup
sock.yowtech.deadEvent(false)   // hidupkan lagi
sock.yowtech.deadEvent()        // { active, suppressed }
```

Tanpa aktivasi, `sock.ev.emit` tidak disentuh sama sekali.

### stickerAudio (stiker bersuara + normalisasi stiker animasi)

Opt-in, default mati. Mengirim stiker sebagai pesan induk, lalu audio sebagai pesan anak terasosiasi (`associatedChildMessage` + `messageAssociation` tipe `STICKER_ANNOTATION` 11, pola yang sama dengan album/image-poll). Kedua media diunggah terenkripsi lewat pipeline media biasa sebelum apa pun di-relay, jadi kegagalan upload audio tidak meninggalkan stiker setengah terkirim.

```js
const sock = makeWASocket({ yowtechCompat: { stickerAudio: true } })
// atau runtime: sock.yowtech.stickerAudio.enable(true)

const { key, sticker, audio } = await sock.yowtech.stickerAudio(
  chatJid, stickerBuffer, audioBuffer,
  { seconds: 3 } // opsional: audioMimetype, ptt, messageId, quoted, normalize
)

// Normalisasi stiker animasi ke 512x512 WebP <= 500KB (sharp, tanpa ffmpeg):
const normalized = await sock.yowtech.normalizeAnimatedSticker(buffer, {
  maxBytes: 500 * 1024, // default
  maxDuration: 10_000   // milidetik, default
})
await sock.yowtech.stickerAudio(chatJid, normalized, audioBuffer)
```

Tanpa aktivasi, `stickerAudio(...)` dan `normalizeAnimatedSticker(...)` melempar error dan perilaku socket tidak berubah. Normalisasi mengekstrak frame per halaman dengan peer opsional `sharp`, lalu menurunkan kualitas/frame-rate secara iteratif sampai muat; stiker animasi hasil normalisasi tetap mendapat `firstFrameLength`/`firstFrameSidecar` saat diunggah. Butuh `sharp` terpasang di SC/panel untuk normalisasi (pengiriman stiker+audio sendiri tidak).

### AutoLog (`autoLogMessages` + `autoLogMessagesV2Action`)

Opt-in, default mati. `autoLogMessages` mencatat transkrip pesan, `autoLogMessagesV2Action` mencatat tiap action user (pesan, reaksi, edit, hapus, poll-vote, presence, peserta grup, reaksi newsletter):

```js
const sock = makeWASocket({
  yowtechCompat: {
    autoLogMessages: { path: 'logs/messages.txt' },
    autoLogMessagesV2Action: { dir: 'logs/actions' }
  }
})
// atau runtime: sock.yowtech.autoLogMessages({ path: 'logs/messages.txt' })
// matikan: await sock.yowtech.autoLogMessages(false)
```

File dipisah per scope **dan per ID chat** — tiap grup dan tiap private file sendiri, tidak campur: `logs/messages/private/<nomor>.txt`, `logs/messages/group/<groupId>.txt`, `logs/messages/status/<poster>.txt`, `logs/messages/newsletter/<id>.txt`, `logs/messages/broadcast/<id>.txt` (V2 sama di bawah `logs/actions/`). Domain chat yang tidak dikenali masuk bucket `unknown/<id>.txt`, tidak pernah diam-diam dianggap private. ID yang harus disanitasi mendapat sufiks hash agar dua chat berbeda tidak tabrakan jadi satu file. Satu action = satu baris fisik; karakter kontrol di pushName/ringkasan/ID dibuang.

Bounded dan ketat walau burst: ring per file `maxBytes` (default 5MB, rotasi tail-read), maksimal `maxFiles` file (default 500) dan `maxTotalBytes` total (default 100MB) — file tertua di-prune duluan, baris antre file yang ter-prune dibuang dan terhitung di `stats().prunedQueued`; antrean memori dibatasi `maxQueueBytes` (default 1MB). Toggle enable/disable/dispose terserialisasi agar tidak ada baris hilang/dobel atau listener/timer bocor.

### Status

```js
const entries = sock.yowtech.status.list({
  owner: ownerJid,
  kinds: ['image', 'video'],
  limit: 20
})

await sock.yowtech.status.like({ statusId, owner: ownerJid })
await sock.yowtech.status.react({ statusId, owner: ownerJid, emoji: '🔥' })

const result = await sock.yowtech.status.apply({
  targets: [ownerJid],
  action: 'react',
  emoji: '💜',
  intervalMs: 500
})

const downloaded = await sock.yowtech.status.download({
  chatJid: 'status@broadcast',
  kinds: ['image'],
  limit: 10
})
```

Cache status media bersifat in-memory, default maksimum 1.000 entri selama 24 jam, dan hanya melihat pesan yang diterima ketika socket berjalan. Hasil unduhan berbentuk `{ entry, bytes }[]`. `maxBytes` diperiksa setelah setiap file selesai diunduh, bukan sebagai batas memori sebelum download.

### Status grup dan blocklist

```js
await sock.yowtech.group.deleteStatus({
  groupJid,
  messageId,
  participant: authorJid,
  options: { noSelfSync: true }
})

await sock.yowtech.privacy.sendBlockList({
  to: destinationJid,
  title: 'Blocked contacts'
})
```

WhatsApp tetap menerapkan izin admin grup saat status grup dihapus.

### Evaluasi tautan grup

Helper ini **tidak** memasang moderasi otomatis. Panggil secara eksplisit dari handler aplikasi jika memang dikehendaki:

```js
const result = await sock.yowtech.links.evaluateGroupLink(message, {
  kinds: [
    'tiktok', 'instagram', 'facebook', 'whatsapp_channel',
    'whatsapp_group_invite', 'telegram', 'generic'
  ]
})

if (result.action === 'deleted') console.log('Tautan dihapus:', result.url)
```

Admin/pemilik grup diizinkan secara default. Perilaku dapat disesuaikan lewat `isAllowedSender` atau `deleteMessage: false`. Jangan memasang handler duplikat jika aplikasi sudah memiliki aturan tautan sendiri.

### Newsletter status dan call-log

Socket menyediakan metode newsletter native seperti `newsletterSendStatus`, `newsletterReactStatus`, `newsletterRevokeStatus`, dan `newsletterFetchStatuses`; `sock.yowtech.newsletter` menambahkan helper untuk unggah media dan pola akses yang konsisten.

```js
sock.ev.on('yowtech.call-log', record => {
  console.log(record.callId, record.result, record.duration)
})
```

Pemanggilan `sendStatus({ resolveServerId: true })` menunggu ID server hingga 8 detik secara default; WhatsApp mungkin tidak mengirim ID dalam jangka tersebut.

Helper `sock.yowtech` bersifat opt-in; gunakan target eksplisit untuk aksi massal dan jangan meneruskan blocklist atau status privat ke chat lain tanpa persetujuan pemilik data.

### `mediaSizeGuard` dan `stanzaSizeMonitor` (opt-in)

Keduanya default mati; aktifkan lewat `sock.yowtech.mediaSizeGuard({ maxBytes })` / `sock.yowtech.stanzaSizeMonitor({ maxBytes })`.

Perlindungan unduhan `mediaSizeGuard` hanya berlaku lewat entry point yang dijaga: `guard.download(message, type, options)` dan, bila ada di socket, `sock.downloadMediaMessage` yang terbungkus guard. Memanggil ekspor standalone `downloadMediaMessage` langsung **tidak** tercakup batas guard. Mode stream dijaga penghitung byte yang memutus aliran saat melewati batas, jadi deklarasi `fileLength` kecil yang bohong tidak bisa mengalir melewati batas; unggahan lewat `sock.waUploadToServer` yang terbungkus ditolak sebelum jalan bila oversize atau ukurannya tidak bisa dipastikan (fail-closed, kecuali `failOpen: true` dipilih sadar). Pengecualian yang disadari: unggahan media internal di dalam `sock.sendMessage` tidak melewati `waUploadToServer` terbungkus, jadi **tidak** tercakup batas guard — guard hanya menegakkan batas pada entry point yang disebut di atas.

`stanzaSizeMonitor` hanya mengamati dan mencatat ringkas (tanpa isi stanza): stanza keluar lewat `sendNode` diestimasi dengan early-exit, frame masuk mentah diukur persis dari `byteLength`-nya. Ia tidak memblokir apa pun.

## Backport sistem dan helper tambahan

### Adapter auth state cache-manager dan MongoDB

Kedua adapter menerima objek backend yang sudah dibuat oleh aplikasi; paket `yowtech` tidak menambahkan dependency cache-manager atau MongoDB. Auth state berisi kredensial sensitif—amankan backend, batasi akses, dan jangan menulis nilainya ke log.

```js
import { makeCacheManagerAuthState } from 'yowtech'

const { state, saveCreds, clearState } = await makeCacheManagerAuthState(cache, 'bot-production')
const sock = makeWASocket({ auth: state })
sock.ev.on('creds.update', saveCreds)
```

Cache harus menyediakan `get`, `set`, dan `del`. `clearState()` juga memerlukan `cache.keys()` atau `cache.store.keys()` agar hanya key dengan prefix sesi tersebut yang dihapus. Adapter tidak menetapkan TTL sendiri; kebijakan expiry mengikuti backend cache. Untuk MongoDB gunakan collection driver resmi dan session key yang unik per bot; indeks unik `{ sessionId: 1, key: 1 }` disarankan. `clearState()` Mongo menghapus hanya dokumen dengan `sessionId` tersebut.

```js
import { useMongoAuthState } from 'yowtech'

const { state, saveCreds, clearState } = await useMongoAuthState(collection, 'bot-production')
const sock = makeWASocket({ auth: state })
sock.ev.on('creds.update', saveCreds)
```

Adapter ini menyediakan persistence, bukan distributed lock. Jangan menjalankan dua proses aktif yang menulis sesi WhatsApp yang sama tanpa koordinasi/lock pada aplikasi.

### Resolver JID dari konteks pesan

```js
import { resolveJid, resolveJids } from 'yowtech'

const recipient = await resolveJid(sock, message, explicitTarget)
if (recipient) await sock.sendMessage(recipient, { text: 'Halo' })

const recipients = await resolveJids(sock, message, [targetA, targetB])
```

Urutan kandidat adalah target eksplisit, mention, pengirim pesan kutipan, lalu sender/participant/JID pesan. Helper menormalisasi PN, mencoba pemetaan LID native dan metadata grup, serta mengembalikan `null` jika nomor tidak bisa dipastikan; ia tidak menebak nomor.

### Restart WebSocket dan timer ephemeral grup

```js
await sock.ws.restart()

const ephemeralSock = makeWASocket({ auth: state, autoGroupEphemeral: true })
```

`restart()` mengganti transport WebSocket yang dimiliki socket dan menunggu penutupan dengan timeout terbatas. Gunakan saat ada kebutuhan pemulihan eksplisit dan tetap pantau `connection.update`. `autoGroupEphemeral` default-nya mati agar perilaku lama tetap sama; bila aktif, pengiriman grup tanpa `options.ephemeralExpiration` akan mencoba mewarisi `ephemeralDuration` metadata grup. Metadata dicache singkat, nilai caller selalu menang, dan kegagalan lookup kembali ke pengiriman normal.

### Newsletter/channel messages dan analytics

```js
import { makeNewsletterUtils } from 'yowtech'

const newsletter = makeNewsletterUtils(sock)
await newsletter.sendNewsletterText(channelJid, 'Pembaruan hari ini')
await newsletter.sendNewsletterImage(channelJid, { url: 'https://example.com/poster.jpg' }, 'Poster')
await newsletter.sendNewsletterReact(channelJid, serverMessageId, '👍')

const updates = await sock.newsletterFetchUpdates(channelJid, 20, 0, 0)
// [{ serverId, views, reactions: [{ code, count }] }]
```

Facade juga menyediakan helper video/PTV, audio, dokumen, stiker, buttons, list, CTA URL, edit, dan delete. `newsletterFetchUpdates` hanya mengembalikan analytics; ia tidak mendekripsi atau mengunduh isi pesan. Bentuk stanza/response analytics dapat berubah di server WhatsApp—validasi pada channel staging sebelum diandalkan.

### Event MEX grup

```js
sock.ev.on('limit-sharing.update', update => console.log(update))
sock.ev.on('community-owner.update', update => console.log(update))
```

Event ini hanya diterbitkan bila payload MEX memenuhi struktur minimum; payload yang hilang atau malformed diabaikan dengan warning. Format MEX tidak terdokumentasi dan dapat berubah, jadi jangan menjadikannya satu-satunya sumber data otorisasi atau audit.

## Panggilan suara/video dan room (`yowtech/voip`)

Bot dapat membuat dan masuk room chat audio/video, memulai group call, dan
menjawab panggilan, tanpa paket tambahan di proyek pemakai: cukup
`npm install yowtech`. Mesin panggilannya bawaan paket ini (WASM, dimuat malas
hanya saat manager dibuat), dan `node-datachannel` untuk jalur media relay
(DTLS/SCTP/WebRTC di atas UDP) dinyatakan sebagai `optionalDependencies`
sehingga ikut terpasang otomatis; bila platform tidak didukung, instalasi
Yowtech tetap berhasil dan hanya panggilan yang gagal dengan error jelas.

```js
import { createCallManager } from 'yowtech/voip'

const calls = createCallManager(sock)
const link = await calls.createCallLink('audio') // { token, url }
const call = await calls.joinCallLink(link.url)   // bot masuk room
await call.setMuted(true)
```

Untuk meneliti signaling panggilan (mis. stanza saat chat audio grup
dibuat dari HP, yang tidak pernah lewat pesan chat), aktifkan logger stanza
panggilan opt-in. Logger ini hanya mengamati: tidak mengambil alih ack dan
tidak mengubah handler mesin VoIP. Payload binary dan atribut token/key
disensor secara bawaan.

```js
const sock = makeWASocket({ callStanzaLogger: true })
// atau kapan saja: sock.setCallStanzaLogger({ sink: entry => console.log(entry.xml) })
// ... buat chat audio dari HP ...
console.log(sock.getCallStanzaLog().map(e => e.xml).join('\n\n'))
sock.setCallStanzaLogger(false)
```

Media relay berjalan di atas UDP keluar; panel/hosting yang memblokir UDP akan
gagal di tahap relay walau link room berhasil dibuat. "Voice Chat" grup asli
WhatsApp (room tanpa dering) tidak dapat dimasuki; yang bisa adalah group call
biasa dan call link. Provenance dan lisensi mesin panggilan ada di
`lib/Voip/NOTICE.md`.

## Pengujian

```bash
npm ci
npm test
```

Tes lokal memverifikasi helper store dan kompatibilitas. Tes tersebut tidak menggantikan validasi dengan akun staging. Uji newsletter, retry, penghapusan status grup, dan penerimaan call-log pada akun staging sebelum dipakai di produksi. Jangan gunakan kredensial WhatsApp pribadi sebagai data tes yang dibagikan.

## Provenance dan lisensi

Paket ini adalah fork komunitas dari `PROTECTION-JAVA/Protection`, yang merupakan turunan ekosistem Baileys. Perubahan fork Yowtech bersifat additive; lihat riwayat Git untuk asal tiap perubahan. MIT notices yang ada di [LICENSE](LICENSE) wajib tetap disertakan. Mengganti badge atau teks branding proyek tidak menghapus hak cipta maupun kewajiban atribusi upstream.

ImagePoll, Rich WebUI, RichMenu UI, dan A2UI pada kandidat ini diadaptasi dengan izin pengguna dari [RennZSync/baileys](https://github.com/RennZSync/baileys), lalu disusun ulang agar memakai WAProto, send pipeline, dan pola API Yowtech.

Dukungan panggilan `yowtech/voip` diadaptasi dari `baileys-voip` (WhiskeySockets, MIT) dengan mesin WASM whatsapp-rust; lihat `lib/Voip/NOTICE.md`.

ZapO-js (`rexxzyid/zapo`) adalah proyek terpisah dengan implementasi, transport, dan model store yang berbeda. Versi ini hanya mengadaptasi kebutuhan kecil `contacts.getAll` ke store Baileys secara lokal; tidak menggunakan source tree ZapO atau dependency-nya. Jangan menganggap paket ini memiliki API atau fitur ZapO yang belum didokumentasikan di sini.

## Kontribusi dan pelaporan masalah

Laporkan masalah melalui [Issues](https://github.com/Yowtech/Base/issues) dengan versi Node.js, versi paket, log yang sudah disensor, dan langkah reproduksi minimal. Jangan unggah QR, session credentials, nomor telepon, token, atau isi pesan pribadi.


## ImagePoll dan Rich UI eksperimental

Fitur berikut bersifat opt-in dan hanya menggunakan metode baru; `sendMessage` standar dan perilaku fork yang sudah ada tetap sama. Dukungan server/klien WhatsApp untuk format ini dapat berubah. Jalankan pengujian dengan akun staging sebelum dipakai pada bot produksi.

### ImagePoll

`sendImagePoll` mengunggah satu gambar untuk setiap opsi, mengirim poll V3, lalu mengirim media opsi yang ditautkan ke poll tersebut. Input gambar mengikuti format media yang diterima Yowtech (`Buffer`, URL, atau path yang didukung media helper).

```js
await sock.sendImagePoll(groupJid, {
  name: 'Pilih desain',
  selectableCount: 1,
  options: [
    { name: 'Versi A', image: './design-a.jpg' },
    { name: 'Versi B', image: './design-b.jpg' }
  ]
})
```

Setiap opsi memerlukan nama non-kosong dan gambar. Library mengirim beberapa stanza secara berurutan, sehingga helper mengembalikan objek poll utama; pastikan bot mengizinkan relay beberapa pesan untuk satu operasi.

### Rich WebUI

Rich WebUI membungkus HTML inline dalam primitive Rich Response internal. Batas HTML adalah 64 KiB. Kirim hanya HTML yang kamu percayai; keberhasilan relay tidak menjamin UI akan dirender pada aplikasi penerima.

```js
await sock.sendInlineWebUI(
  jid,
  '<!doctype html><html><body><h1>Menu</h1></body></html>',
  'Menu interaktif'
)
```

Utility `buildWebuiMessage({ html, title, ... })` membangun protobuf tanpa mengirim. `sendInlineWebUI(sock, jid, html, title, options)` juga tersedia sebagai helper tingkat utilitas.

### RichMenu UI

`richMenu` mendukung judul, gambar, CTA/toast, carousel/row, disclaimer, dan footer URL. Tombol RichMenu berasal dari format GenAI internal WhatsApp: CTA dapat menampilkan toast, tetapi bukan quick-reply/callback yang mengirim respons ke bot.

```js
await sock.richMenu(jid, {
  header: { title: 'Pusat bantuan' },
  body: {
    title: 'Pilih topik',
    buttons: [
      { label: 'Panduan', toast: 'Membuka panduan' },
      { label: 'Kontak admin' }
    ]
  },
  footer: { text: 'Buka dokumentasi', url: 'https://example.com/docs' }
})
```

`buildRichMenuMessage(content)` menghasilkan protobuf tanpa relay. `sendRichMenu(sock, jid, content, options)` menyediakan helper tingkat utilitas.

### A2UI

A2UI menyediakan builder deklaratif `Text`, `Image`, `Video`, `Button`, `Card`, `Column`, `Row`, `Divider`, `CheckBox`, `TextField`, dan `ChoicePicker`, serta `listCard`. Format `BloksWidget` dan node `<biz>` adalah detail internal, bukan API resmi WhatsApp.

```js
import makeWASocket, { A2UI } from 'yowtech'

const ui = new A2UI()
const title = ui.text('Halo dari bot', { variant: 'h1' })
const detail = ui.text('Pilih tindakan')
const card = ui.card(detail)
ui.root([title, card])

await sock.sendA2UI(jid, { a2ui: ui, bodyText: 'Konten A2UI' })
```

Builder dapat digunakan terpisah melalui `sendA2UIWidget(client, jid, options)`. Tes lokal memastikan protobuf dapat di-encode/decode dan relay memakai socket Yowtech; tes tersebut tidak menguji penerimaan WhatsApp atau tampilan pada klien tertentu.

### Chat theme, BloksWidget, InteractiveBuilder

```js
import { InteractiveBuilder } from 'yowtech'

// Tema chat (preset/stock/default/clear) lewat proto CHAT_THEME_SETTING
await sock.setChatTheme(jid, { preset: '<colorSchemeId>', stock: '<stockImageId>' })
await sock.setChatTheme(jid, 'default')
await sock.clearChatTheme(jid)
// atau content key: await sock.sendMessage(jid, { chatTheme: { stock: '<id>' } })

// BloksWidget sebagai content key (field 8), bisa di samping nativeFlow
await sock.sendMessage(jid, { text: 'Katalog', bloksWidget: { data: { type: 'list_card', items: [] }, fallback: 'Buka katalog' } })

// Builder fluent di atas content key yang sama
const content = new InteractiveBuilder()
  .body('Pilih menu')
  .quickReply('menu', 'Menu')
  .urlButton('Website', 'https://example.com')
  .footer('footer')
  .build()
await sock.sendMessage(jid, content)
```

Id preset/stock tema adalah id opak WhatsApp dari pemanggil. Album (`{ album: [...] }`) kini divalidasi penuh sebelum parent di-relay. Penerimaan/tampilan di klien WhatsApp tidak diuji oleh tes lokal.


### Wave-3 opt-in systems (default OFF)

Aktifkan per sistem lewat `yowtechCompat: { aiRich: true, aiRichCapture: true, username: true, hdProfilePicture: true, stickerPipeline: true, scheduler: { file: 'jobs.json' }, autoRejectCall: true, htmlApp: true, nativeFlow: true }` atau runtime `sock.yowtech.wave3.enable('aiRich')`. Pemanggilan saat mati melempar error.

- `sock.yowtech.aiRich.send(jid, blocks, options?)` / `sendMarkdown(jid, text, options?)`: composer AiRich text/code/table/product/post/reels/image/video/tip/footer/latex/widget/footerAction/sources/suggestions, layout Single/HScroll/VStack/Grid/ActionRow; sources jadi `richResponseSourcesMetadata.sources[]` + citation asli, suggestions jadi pill ActionRow, `botResponseId` sama dengan `response_id`; media wajib URL https publik, data URI ditolak, verified/counts reels-post hanya dari caller.
- `sock.yowtech.aiRich.builder(options?)`: live-edit builder `add/addSection/addSubmessage/insertAt/replace/send/sendEdit`; image `status:'GENERATING'` didukung.
- Opsi eksperimen AiRich (opt-in, bukan default): `direct:true` mengirim `richResponseMessage` top-level field 97 tanpa wrapper, `unifiedEncoding:'json'` mengganti base64; render WhatsApp asli belum terbukti panel.
- `sock.yowtech.aiRichCapture`: capture payload AiRich masuk bounded + `parse(message)`/`aiRich.decode(message)` (wrapped/direct, unified JSON/base64, unknown primitive raw, flatten teks), token/secret teredaksi, URL incoming tidak di-fetch, lokal saja.
- `sock.yowtech.username()`: check/set/delete/PIN/findByUsername; fail-closed sampai `queryIds` MEX terverifikasi diberikan.
- `sock.yowtech.hdProfilePicture(jid, buffer)`: foto profil byte asli tanpa crop.
- Auth store: `useRedisAuthState`/`usePostgresAuthState`/`useMysqlAuthState`/`useMongoKvAuthState` + `loadAuthDriver`; driver opsional, install manual.
- `sock.yowtech.stickerPipeline`: deteksi WebP/Lottie, builder Lottie, sound sticker lewat stickerAudio.
- `sock.yowtech.scheduler()` + `broadcastPaced(targets, send, { delayMs })`: job persisten dan pacing broadcast.
- `sock.yowtech.autoRejectCall`: tolak panggilan masuk otomatis dengan allowlist.
- `sock.yowtech.htmlApp.build(html)`: builder HTML tersanitasi + fallback teks. **Peringatan keamanan:** HTML di bubble adalah permukaan serangan; default mati, jangan render HTML tak tepercaya.
- `sock.yowtech.nativeFlow.send(jid, { text, buttons, list, cards })`: reply/URL/copy/call, list, carousel; tanpa OTP/payment.
