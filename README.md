# Level Air Toren — ESP32 + HC-SR04

Monitoring level air toren: HC-SR04 di tutup atas toren membaca jarak ke permukaan air, ESP32 menghitung level secara robust lalu publish via MQTT ke **EMQX Cloud**. Dashboard **Vite + React** (desain mengikuti Apple HIG macOS/iOS) menampilkannya, ter-host di **GitHub Pages** lewat **GitHub Actions**. Firmware **single-file** di `src/main.cpp`, kredensial di **`src/secrets.h` (di-gitignore)**, provisioning WiFi via hotspot setup otomatis, dan update firmware via **GitHub Releases OTA**. Tahap ini **monitoring saja** — auto pompa menyusul.

```
HC-SR04 ──GPIO13/14── ESP32 ──WiFi── EMQX Cloud ──MQTT/WebSocket── React dashboard (localhost / GitHub Pages)
  level  → toren/level        log serial → toren/log        perintah OTA ← toren/cmd
  web log lokal: http://<ip-esp32>/logs  dan  /api/logs
```

## Struktur

```
platformio.ini               build ESP32 (partisi min_spiffs = dual slot OTA)
src/main.cpp                 firmware single-file (semua logika di satu file)
src/secrets.h                kredensial LOKAL (di-gitignore — jangan commit)
src/secrets.h.example        template secrets yang boleh ter-commit
web/                         dashboard Vite + React
  .env.example               template config MQTT browser
  capacitor.config.json      konfigurasi app Android (Capacitor)
  android/                   project Android native (APK dari web UI yang sama)
  scripts/                   generator ikon launcher Android
.github/workflows/ci-cd.yml  build firmware + web + APK, deploy Pages, rilis OTA/APK saat tag v*
```

## Dev vs Prod (terpisah tegas)

| Aspek | Dev | Prod |
|---|---|---|
| Web | `npm run dev` di localhost — **MQTT mati total**, mode simulasi lokal | GitHub Pages / APK — MQTT aktif ke EMQX Cloud |
| Topik MQTT | tidak dipakai (label `toren-dev/…` saja) | `toren/level`, `toren/log`, `toren/cmd`, `toren/status` |
| Firmware | `pio run -e esp32dev` — tanpa MQTT, cukup Serial + web LAN (`/logs`, `/api/status`), log DEBUG | `pio run -e esp32prod` (default) — MQTT hemat (publish saat berubah/heartbeat 60 dtk), log INFO, OTA terjadwal |
| Badge UI | `DEV` oranye di navbar | `PROD` hijau di navbar |

## Kredensial: secrets.h + NVS (hotspot setup)

Urutan prioritas konfigurasi: **NVS (hasil hotspot setup) > `src/secrets.h` > default kosong**.

1. Salin template lalu isi hanya di file lokal:
   `cp src/secrets.h.example src/secrets.h` — `secrets.h` sudah di `.gitignore`.
2. Isi `SECRET_WIFI_SSID/PASSWORD`, `SECRET_MQTT_HOST/PORT/USER/PASSWORD`, `SECRET_GITHUB_OWNER/REPO`.
3. Reflash sekali. Boot berikutnya ESP32 memakai WiFi dari secrets/NVS.

**Hotspot setup otomatis:** bila belum ada WiFi tersimpan (NVS kosong & secrets kosong) atau WiFi tersimpan gagal dihubungi dalam 15 detik saat boot, ESP32 menyalakan AP `Toren-Air-Setup-XXXX` + captive portal `http://192.168.4.1`. Isi WiFi, MQTT/EMQX, dan GitHub OTA di halaman itu → **tersimpan ke NVS** → ESP32 restart dan langsung terhubung. Tombol “Hapus tersimpan” mengembalikan ke mode setup. Mengganti `secrets.h` tanpa menghapus NVS tidak menimpa nilai tersimpan.

## Firmware: wiring & build

```
HC-SR04: VCC -> 5V | TRIG -> GPIO13 | ECHO -> GPIO14 LEWAT divider 1k/2k (sensor 5V, ESP32 3.3V!) | GND bersama
```

```powershell
pio run                                        # build -> .pio/build/esp32dev/firmware.bin
pio run --target upload --upload-port COM3     # sesuaikan port ESP32 kamu
pio device monitor                             # serial log 115200
```

Casing sensor melindungi dari cipratan, **bukan** dari kelembaban udara toren — kondensasi tetap sampai ke muka transduser. Karena itu firmware tidak pernah percaya satu ping pun.

### Pipeline pengukuran (anti edge-case)

Setiap publish = satu burst, bukan satu ping:

- 2 ping pemanasan dibuang, lalu **15 ping** berjarak 75 ms (HC-SR04 minta ≥60 ms).
- Sampel timeout, jarak <2 cm / >400 cm, atau lebih jauh dari titik kosong +15 cm → invalid.
- Outlier (cipratan, pantulan dinding, busa) dibuang dengan **median + MAD**; bila level stabil sudah ada, sampel di luar *tracking gate* (±4–15 cm dari level terakhir) diabaikan dulu.
- Lonjakan mustahil dalam satu interval ditahan sampai **terkonfirmasi 3 burst** (serangga lewat/sensor bergeser tidak langsung mengubah level; pergeseran permanen tetap diterima dan ditandai di log).
- `quality`/`qualityScore`/`spreadCm` dan counter diagnostik ikut di payload; burst tanpa echo valid menerbitkan `valid:false` (+ level terakhir sebagai `stale:true`), bukan level karangan.
- Kompensasi suhu memakai rumus kecepatan suara `331,3 + 0,606·T` dengan `AIR_TEMP_CELSIUS` (asumsi 28 °C — tiap 10 °C meleset ~1,8% jarak; sesuaikan dengan kondisi toren atau tambahkan sensor suhu nanti).

**Kalibrasi** di `CALIBRATION_POINTS` (`src/main.cpp`): pasangan (jarak sensor→air, persen level) terurut dari toren kosong ke penuh aman. Default dua titik `{120 cm, 0%}` → `{20 cm, 100%}`. Toren silinder cukup dua titik; toren mengerucut tambahkan titik tengah agar persennya terhadap volume akurat. Persen di sini adalah persen dari rentang kosong→penuh-aman yang dikalibrasi.

Payload MQTT (`toren/level`, retained):

```json
{"device":"esp32-toren-01","firmwareVersion":"0.1.0","valid":true,"stale":false,
 "quality":"good","qualityScore":88,"levelPercent":42.5,"distanceCm":63.2,
 "candidateDistanceCm":63.0,"waterHeightCm":56.8,"spreadCm":0.42,
 "validSamples":15,"totalSamples":15,"inlierSamples":14,"rejectedSamples":1,
 "tempC":28.0,"tempSource":"assumed","sensorEmptyCm":120,"sensorFullCm":20,
 "diagBursts":128,"diagInvalidBursts":2,"diagRejectedSamples":31,
 "diagStepRejections":1,"diagSuspectedShifts":0,"consecutiveInvalid":0,
 "rssi":-54,"heapFree":198000,"uptimeMs":640000}
```

### Logging di mana-mana

Format satu baris: `[uptimeMs][LEVEL][TAG ] pesan`, level default `DEBUG`.

| Jalur | Cara akses |
|---|---|
| Serial USB | `pio device monitor` (115200) — semua event: boot/reset reason, WiFi, portal, sensor per-burst, MQTT, OTA, diagnostik 60 dtk |
| Web LAN ESP32 | `http://<ip-esp32>/logs` (auto-refresh) dan `/api/logs` (JSON) — ring-buffer 96 baris terakhir |
| MQTT | topik `toren/log` — event penting + flush trace boot setelah connect |
| Dashboard | panel **Log Serial** (filter level, jeda, bersih) subscribe `toren/log` |

Serial monitor juga command shell: `help`, `status`, `sensor`, `ota`, `ping <teks>`, `loglevel ERROR|WARN|INFO|DEBUG`, `restart`.

### GitHub OTA

1. Atur `SECRET_GITHUB_OWNER/REPO` (atau lewat hotspot setup). Repo harus **publik** agar ESP32 bisa mengunduh tanpa token.
2. Rilis = push tag: `git tag v0.2.0 && git push origin v0.2.0`. CI menimpa `FIRMWARE_VERSION` dari tag, build firmware, lalu membuat GitHub Release berisi `firmware.bin` (+ `.sha256`).
3. ESP32 memeriksa `releases/latest` 20 detik setelah boot, lalu tiap 6 jam — atau kapan saja lewat MQTT `toren/cmd` berisi `{"action":"ota"}` / perintah serial `ota`. Tag lebih baru → unduh HTTPS → tulis partisi OTA → restart.
4. Partisi `min_spiffs.csv` menyediakan dua slot app ~1,875 MB; firmware saat ini ~1,42 MB (72% slot, termasuk CA bundle).

Koneksi TLS (EMQX & GitHub) **terverifikasi** terhadap Mozilla CA bundle bawaan ESP32 (`useBuiltinCACertBundle()`) — mencakup rantai DigiCert (EMQX), Sectigo (GitHub API), dan Let's Encrypt (host unduhan release). Tidak ada lagi `setInsecure()` di firmware.

## Dashboard (localhost dulu)

```powershell
cd web
npm install
copy .env.example .env.local   # isi VITE_MQTT_WS_URL dari konsol EMQX Cloud
npm run dev                    # http://127.0.0.1:5173
```

- URL browser EMQX memakai **WebSocket** (`wss://...:8084/mqtt` — salin dari konsol EMQX Cloud, jangan menebak port). Kredensial di bundle Vite bersifat publik: pakai user MQTT terbatas read/subscribe topik toren.
- Tanpa `.env.local`, dashboard jalan **mode simulasi** (level + log contoh) supaya UI dan panel Log Serial bisa dites sebelum EMQX jadi.
- Topik log diturunkan otomatis: `toren/level` → `toren/log`.

### User dashboard terbatas (ACL) — langkah konsol EMQX

Kredensial yang tertanam di bundle live saat ini adalah user perangkat. Untuk produksi publik, buat user khusus dashboard di konsol EMQX Cloud (menu Authentication/Authorization), **jangan** pakai kredensial yang sama dengan firmware:

| Permission | Action | Topic |
|---|---|---|
| allow | subscribe | `toren/level` |
| allow | subscribe | `toren/log` |
| allow | subscribe | `toren/status` |
| allow | publish | `toren/cmd` |

Setelah user dashboard dibuat, set repo variables `VITE_MQTT_USERNAME` + `VITE_MQTT_PASSWORD` ke user baru itu, lalu redeploy (push commit kecil atau jalankan ulang workflow). Firmware tetap memakai user perangkat dari `secrets.h`. Catatan: kredensial dashboard tetap terlihat di bundle JS publik — ACL di atas itulah proteksi sebenarnya (tidak bisa publish level palsu atau mengakses topik lain).

### USB bridge lokal (dev)

Dashboard dev bisa terhubung langsung ke ESP32 lewat kabel USB — log asli device tampil di panel Log Serial dan tombol Ping/Cek WiFi/Cek MQTT/Listrik/Sensor dikirim lewat USB, bukan simulasi:

```powershell
npm run dev        # terminal 1: dashboard http://127.0.0.1:5173
npm run dev:usb    # terminal 2: bridge serial -> ws://127.0.0.1:8787 (auto-deteksi CH340, argumen opsional COMx)
```

Di Chrome/Edge desktop, tombol **Hubungkan USB** (Web Serial) juga tersedia sebagai jalur langsung browser tanpa bridge.

## Android APK (Capacitor)

Web UI yang sama dibungkus jadi aplikasi Android lewat Capacitor (`web/android/`, app ID `com.torenair.level`).

```powershell
cd web
npm install
npm run build                 # vite build -> dist/
npx cap sync android          # salin dist/ ke project Android
cd android
.\gradlew.bat assembleDebug   # Windows; di macOS/Linux: ./gradlew assembleDebug
# APK: android/app/build/outputs/apk/debug/app-debug.apk
```

Butuh JDK 21 dan Android SDK 36 (compile/target SDK 36, minSdk 24). Ikon launcher droplet digenerate ulang kapan pun dengan `python scripts/generate-android-icons.py` (butuh Pillow).

CI membangun APK debug yang sama di setiap push/PR (job **Build Android APK (Capacitor)**, Node 24 + JDK 21 + SDK 36) dan, untuk tag `v*`, APK itu ikut terunggah ke GitHub Release sebagai `toren-level.apk` (versi Android di-stamp dari tag). APK CI adalah debug-signed — aman untuk sideload/uji perangkat, bukan untuk Play Store. Untuk rilis Play Store, bangun `bundleRelease` dengan keystore upload-mu sendiri (file `*.keystore`/`keystore.properties` sudah di-gitignore).

Catatan unduhan: artifact di halaman Actions selalu berupa ZIP (batasan GitHub). Untuk file `.apk` langsung tanpa ZIP, APK terbaru selalu terpublish di release bergulir: <https://github.com/bnbcast/water-torrent-esp32/releases/download/latest-apk/toren-level.apk> (diperbarui otomatis tiap push ke `main`).

## GitHub hosting + CI/CD

Workflow `.github/workflows/ci-cd.yml` berjalan tiap push/PR/tag:

- **firmware**: build PlatformIO (+ stamp versi dari tag), unggah `firmware.bin` sebagai artifact.
- **release** (tag `v*` saja): buat GitHub Release untuk OTA.
- **web**: build Vite dengan config MQTT dari *repository variables* (`Settings → Secrets and variables → Actions → Variables`).
- **deploy** (push `main` saja): publish ke GitHub Pages. Aktifkan `Settings → Pages → Source: GitHub Actions`.

## Desain UI

Antarmuka mengikuti **Apple Human Interface Guidelines (macOS + iOS)**: material vibrancy/translucent pada sidebar dan pill status, grouped-inset cards dengan hairline separator ala iOS Settings, segmented control, hierarki tipografi Large Title dengan font stack sistem (`-apple-system`/`SF Pro`), system blue, dark mode mengikuti sistem, panel log ala Console.app, dan layout responsif (sidebar macOS di desktop, chrome kompak ala iOS di mobile).
