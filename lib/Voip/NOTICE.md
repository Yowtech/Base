# Third-party notices — lib/Voip

Dukungan panggilan suara/video Yowtech (`yowtech/voip`) diadaptasi dari
`baileys-voip` 0.1.2 (WhiskeySockets/Baileys, `packages/voip`), berlisensi MIT.
Copyright (c) 2025 Rajeh Taher/WhiskeySockets. Teks lisensi MIT lengkap ada di
`LICENSE` pada root paket ini dan wajib dipertahankan.

Mesin panggilannya (`pkg/yowtech_voip_bg.wasm`, didistribusikan sebagai teks base64 ter-gzip `pkg/yowtech_voip_bg.wasm.gz.b64.*` dan di-decode saat runtime) adalah stack VoIP
[whatsapp-rust](https://github.com/oxidezap/whatsapp-rust) yang dikompilasi ke
WebAssembly: signaling panggilan, state machine, roster grup dan rotasi kunci,
SRTP, RTP/RTCP, STUN, codec MLow dan Opus, mixer grup, dan packetization H.264.
Codec Opus di dalam WASM memakai `opus1`, port Rust murni dari libopus
(BSD-3-Clause).

Perubahan Yowtech pada adaptasi ini: import host diarahkan ke API Yowtech
sendiri (bukan paket `baileys`), nama modul/file diganti mark Yowtech, tester
dan dependency `qrcode-terminal` tidak disertakan, dan `node-datachannel`
(MPL-2.0, libdatachannel) dinyatakan sebagai `optionalDependencies` Yowtech
agar terpasang otomatis bersama Yowtech; ia hanya dimuat saat panggilan dibuat.

Nama modul impor di dalam binary WASM (`./baileys_voip_bg.js`) adalah bagian dari artefak hasil kompilasi dan tidak dapat diganti tanpa membangun ulang Rust-nya; kunci itu dipertahankan di glue `pkg/yowtech_voip.js` agar cocok dengan binary.
