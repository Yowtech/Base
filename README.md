# Yowtech Baileys

Fork komunitas berbasis Baileys untuk WhatsApp Web, dengan adapter auth state opsional, helper newsletter/JID, API kompatibilitas Yowtech, ImagePoll, dan builder Rich UI eksperimental. Ini bukan SDK resmi WhatsApp/Meta dan tidak berafiliasi dengan WhatsApp atau Meta.

[![npm version](https://img.shields.io/npm/v/yowtech)](https://www.npmjs.com/package/yowtech)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520-339933)](https://nodejs.org/)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

## Rilis terbaru: `1.0.8-cv` (complete version)

Perubahan terbaru:

- Memperbaiki pemeriksaan signature Noise/account agar menolak signature tidak valid, serta mencegah domain hosted terbawa ke device lain.
- Menangani retry receipt multi-ID per ID dan menghitung jatah retry sekali untuk setiap ID yang diterima.
- Mempertahankan entrypoint dan kompatibilitas paket `1.0.8-rv`; tidak menambah dependency atau mengubah API publik.
- Rilis `1.0.8-rv` sebelumnya memperbaiki host placeholder media dan menambahkan entrypoint CommonJS root.
- Rilis `1.0.6-rv` memperbarui sub-platform Windows dari `WIN32` yang sudah retired ke `WIN_HYBRID`.
- Menambahkan adapter auth state opsional untuk cache-manager dan MongoDB, dengan namespace sesi serta serialisasi buffer/protobuf.
- Menambahkan `resolveJid`/`resolveJids`, facade pengiriman pesan newsletter, dan polling analytics newsletter.
- Menambahkan `sock.ws.restart()` yang bounded/concurrency-safe, serta pewarisan timer ephemeral grup yang opt-in (`autoGroupEphemeral: true`).
- Menambahkan ImagePoll beserta hash opsi gambar dan asosiasi media; poll teks yang sudah ada tidak diubah.
- Menambahkan builder/send API opt-in untuk Rich WebUI, RichMenu, dan A2UI di atas WAProto Yowtech.
- Format Rich UI/ImagePoll bergantung dukungan server dan klien WhatsApp; tes lokal memeriksa protobuf dan relay mock, bukan rendering live. Validasi pada staging sebelum produksi.
- Fitur ditambahkan secara additive, tanpa dependency baru, tanpa mengganti WAProto generated Yowtech, dan tanpa mengubah default `sendMessage` atau transport.

Rincian perubahan tersedia di [CHANGELOG.md](CHANGELOG.md).

## Persyaratan

- Node.js **20 atau lebih baru**.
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

Untuk aplikasi CommonJS pada Node.js 20 atau lebih baru, gunakan entrypoint root berikut:

```js
const { default: makeWASocket, useMultiFileAuthState } = require('yowtech')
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

## Opsi pengiriman tambahan

### `noSelfSync`

Opsional untuk mencegah salinan sinkronisasi ke perangkat tertaut pada pengiriman tertentu:

```js
await sock.sendMessage(jid, { text: 'Pesan tanpa salinan ke perangkat tertaut' }, {
  noSelfSync: true
})
```

Tanpa opsi ini perilaku sebelumnya dipertahankan. Opsi diteruskan melalui jalur album media dan retry terkait. Chat ke akun sendiri tetap diperlakukan sebagai self-chat.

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

## Pengujian

```bash
npm install
npm test
```

Tes lokal memverifikasi helper store dan kompatibilitas. Tes tersebut tidak menggantikan validasi dengan akun staging. Uji newsletter, retry, penghapusan status grup, dan penerimaan call-log pada akun staging sebelum dipakai di produksi. Jangan gunakan kredensial WhatsApp pribadi sebagai data tes yang dibagikan.

## Provenance dan lisensi

Paket ini dikelola dan dikembangkan oleh Yowtech di atas ekosistem Baileys. Perubahan Yowtech bersifat additive; lihat riwayat Git untuk detail perubahan. MIT notices yang ada di [LICENSE](LICENSE) wajib tetap disertakan.

ImagePoll, Rich WebUI, RichMenu UI, dan A2UI disusun ulang agar memakai WAProto, send pipeline, dan pola API Yowtech.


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
