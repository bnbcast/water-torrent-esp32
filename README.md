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
| Web | `npm run dev` di localhost — bila `VITE_MQTT_WS_URL` di `.env.local` kosong dan tidak ada USB tersambung, dashboard tampil **Offline** (tidak ada level/log contoh); bila diisi, MQTT aktif juga di dev (badge tetap `DEV`). Alternatif data asli: USB bridge (lihat bawah) | GitHub Pages / APK — MQTT aktif ke EMQX Cloud |
| Topik MQTT | tidak dipakai (label `toren-dev/…` saja) | `toren/level`, `toren/log`, `toren/cmd`, `toren/status` |
| Firmware | `pio run -e esp32dev` — tanpa MQTT, cukup Serial + web LAN (`/logs`, `/api/status`), log DEBUG | `pio run -e esp32prod` (default) — MQTT hemat (publish saat berubah/heartbeat 60 dtk), log INFO, OTA terjadwal |
| Badge UI | `DEV` oranye di navbar | `PROD` hijau di navbar |
| Navigasi halaman | sama: hash `#ringkasan` (dashboard), `#/3d` (Tangki 3D), `#/log` (Log Serial khusus), `#/ultrasonic` (Uji Ultrasonik) - rute hash sisi klien, bekerja di localhost/Pages/APK tanpa rewrite server | sama |

## Kredensial: secrets.h + NVS (hotspot setup)

Prioritas konfigurasi **berbeda per kelompok**:

- **WiFi & GitHub OTA:** NVS (hasil hotspot setup) > `src/secrets.h` > default kosong — bisa diganti runtime tanpa reflash.
- **MQTT (host, port, user, password, topik): TERKUNCI ke `src/secrets.h` saat build.** Firmware tidak pernah membaca MQTT dari NVS dan halaman hotspot setup hanya menampilkannya read-only — tidak ada setting runtime mana pun yang bisa mengubah server MQTT. Ganti hanya dengan mengubah `secrets.h` lalu reflash.

1. Salin template lalu isi hanya di file lokal:
   `cp src/secrets.h.example src/secrets.h` — `secrets.h` sudah di `.gitignore`.
2. Isi `SECRET_WIFI_SSID/PASSWORD`, `SECRET_MQTT_HOST/PORT/USER/PASSWORD`, `SECRET_GITHUB_OWNER/REPO`.
3. Reflash sekali. Boot berikutnya ESP32 memakai WiFi dari secrets/NVS dan MQTT dari secrets.h.

Di CI, `src/secrets.h` firmware **digenerate otomatis** dari repo variables `VITE_MQTT_WS_URL` (hostnya diturunkan dari URL itu, port firmware selalu 8883/TLS), `VITE_MQTT_USERNAME`, `VITE_MQTT_PASSWORD`, `VITE_GITHUB_OWNER`, `VITE_GITHUB_REPO` — jadi firmware rilis dan dashboard web selalu memakai kredensial EMQX yang sama. WiFi di CI sengaja placeholder: WiFi tetap provisioning runtime lewat hotspot setup per perangkat.

**Hotspot setup otomatis:** bila belum ada WiFi tersimpan (NVS kosong & secrets kosong) atau WiFi tersimpan gagal dihubungi dalam 15 detik saat boot, ESP32 menyalakan AP `Toren-Air-Setup-XXXX` + captive portal `http://192.168.4.1`. Isi WiFi dan GitHub OTA di halaman itu → **tersimpan ke NVS** → ESP32 restart dan langsung terhubung (MQTT langsung memakai kredensial build-time). Tombol “Hapus tersimpan” mengembalikan ke mode setup. Mengganti `secrets.h` tanpa menghapus NVS tidak menimpa WiFi/GitHub tersimpan — tetapi MQTT selalu mengikuti `secrets.h` pada build terakhir.

## Firmware: wiring & build

```
HC-SR04: VCC -> 5V | TRIG -> GPIO13 | ECHO -> GPIO14 LEWAT divider 1k/2k (sensor 5V, ESP32 3.3V!) | GND bersama
Relay SRD-05VDC x2 (opsional, otomasi pompa): VCC -> 5V (daya >=1A disarankan) | GND bersama | IN1 -> GPIO26 (pompa isi) | IN2 -> GPIO27 (output bebas, mis. pompa buang) — modul aktif LOW (IN LOW = ON), kontak 10A/250VAC resistif saja: pompa induktif <=~3A + RC snubber + sekring, wiring 220V terpisah dari sisi SELV dan tidak boleh disentuh saat bertegangan
```

```powershell
pio run                                        # build env default (esp32prod) -> .pio/build/esp32prod/firmware.bin
pio run -e esp32dev                            # build dev -> .pio/build/esp32dev/firmware.bin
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
- `quality`/`qualityScore`/`spreadCm` ikut di payload; counter diagnostik lengkap (burst/sample/step-rejection) tersedia lewat `/api/status` dan log serial, tidak di setiap publish (payload hemat bandwidth). Burst tanpa echo valid menerbitkan `valid:false` (+ level terakhir sebagai `stale:true`), bukan level karangan.
- Kompensasi suhu memakai rumus kecepatan suara `331,3 + 0,606·T` dengan `AIR_TEMP_CELSIUS` (asumsi 28 °C — tiap 10 °C meleset ~1,8% jarak; sesuaikan dengan kondisi toren atau tambahkan sensor suhu nanti).

**Kalibrasi** di `DEFAULT_CAL_POINTS` (`src/main.cpp`): pasangan (jarak sensor→air, persen level) terurut dari toren kosong ke penuh aman. Default dua titik `{120 cm, 0%}` → `{20 cm, 100%}`. Toren silinder cukup dua titik; toren mengerucut tambahkan titik tengah agar persennya terhadap volume akurat. Persen di sini adalah persen dari rentang kosong→penuh-aman yang dikalibrasi. Titik kosong/penuh juga bisa ditimpa runtime dari serial/MQTT (`cal empty` / `cal full` memakai pengukuran stabil terakhir; bentuk numerik `cal empty <cm>` / `cal full <cm>` memakai jarak hasil meteran langsung tanpa perlu kuras/isi toren — semuanya tersimpan di NVS, dan tersedia juga sebagai alat kalibrasi di UI dashboard); validasi jarak minimal antar-titik hanya **> 2 cm**, jadi toren kecil (mis. wadah 250 ml dengan tinggi belasan cm) tetap bisa dikalibrasi. Firmware juga mengklasifikasikan pandangan sensor otomatis (`sensorView` di payload): `air` bila beam mengenai permukaan dalam rentang toren (tinggi air, persen, dan volume dihitung dari kedua titik), `di-luar` bila pantulan datang dari target yang lebih jauh dari dasar toren (sensor tidak sedang menghadap air — level tidak dihitung, payload `levelPercent`/`waterHeightCm`/`volumeLiter` menjadi `null`), serta `no-echo`/`menunggu` bila tidak ada pantulan.

### Kapasitas & volume: 250 ml sampai 4000 L+

Persen level saja sering tidak cukup — firmware dan dashboard mendukung estimasi volume isi:

- **Dashboard:** kartu **Ukuran Wadah** berisi tombol preset 1 klik untuk kalibrasi + kapasitas: `Gelas`, `Ember 20 L`, lalu 15 toren Penguin TB dari `300 L` sampai `15.000 L`. Sumber data: *Katalog Penguin Indonesia — Catalog Residential Digital 2026*, TB Tank hlm. 12–13, <https://penguin.id/wp-content/uploads/2026/12/Catalog-Residential-Digital-121426.pdf>. Semua diameter/tinggi eksternal (cm) dan kapasitas (liter) diambil dari tabel katalog tersebut; angka preset dihitung dengan asumsi sensor HC-SR04 terpasang di tutup atas menghadap lurus ke bawah, alas toren datar, dan bentuk silinder:

  - `emptyCm` = tinggi katalog − 4 cm (tebal tutup/posisi muka sensor di bawah bibir atas).
  - `tinggi air 100%` = liter katalog × 1000 ÷ (π × (Ø/2)²) — tinggi air untuk volume nominal katalog pada penampang silinder.
  - `fullCm` = `emptyCm` − `tinggi air 100%` — celah aman sensor ke permukaan saat 100%.
  - Level dihitung linear terhadap jarak (`%` = posisi permukaan dalam rentang `fullCm..emptyCm`), lalu volume = `%` × kapasitas katalog; preset tidak mengoreksi bentuk lengkung bibir/dasar toren maupun penyusutan volume katalog.

  | Preset | Model | Ø × tinggi (cm) | Kapasitas | Kosong (`emptyCm`) | Penuh (`fullCm`) | Tinggi air 100% | Catatan |
  |---|---|---|---|---|---|---|---|
  | 300 L | TB 32 | 69 × 97 | 300 L | 93,0 cm | 12,8 cm | 80,2 cm | |
  | 520 L | TB 55 | 83 × 118 | 520 L | 114,0 cm | 17,9 cm | 96,1 cm | |
  | 650 L | TB 70 | 88 × 135,5 | 650 L | 131,5 cm | 24,6 cm | 106,9 cm | |
  | 800 L | TB 80 | 83 × 177 | 800 L | 173,0 cm | 25,1 cm | 147,9 cm | Ø sempit: pasang sensor tepat di tengah (kerucut pantul 15° ≈ 92,7 cm > Ø 83 cm) |
  | 1.050 L | TB 110 | 105 × 142 | 1.050 L | 138,0 cm | 16,7 cm | 121,3 cm | |
  | 1.200 L | TB 120 | 105 × 163 | 1.200 L | 159,0 cm | 20,4 cm | 138,6 cm | |
  | 1.550 L | TB 160 | 116 × 168 | 1.550 L | 164,0 cm | 17,3 cm | 146,7 cm | |
  | 2.000 L | TB 200 | 144 × 156,4 | 2.000 L | 152,4 cm | 29,6 cm | 122,8 cm | |
  | 2.250 L | TB 220 | 144 × 175 | 2.250 L | 171,0 cm | 32,8 cm | 138,2 cm | |
  | 3.100 L | TB 300 | 144 × 228 | 3.100 L | 224,0 cm | 33,7 cm | 190,3 cm | |
  | 4.100 L | TB 400 | 165 × 227 | 4.100 L | 223,0 cm | 31,3 cm | 191,7 cm | mencakup toren 4.000 L |
  | 5.100 L | TB 500 | 185 × 235 | 5.100 L | 231,0 cm | 41,3 cm | 189,7 cm | |
  | 8.000 L | TB 800 | 216 × 264 | 8.000 L | 260,0 cm | 41,7 cm | 218,3 cm | |
  | 11.000 L | TB 1000 | 216 × 351,5 | 11.000 L | 347,5 cm | 47,3 cm | 300,2 cm | celah penuh mulai mepet jangkauan 400 cm, tetap valid |
  | 15.000 L | TB 1500 | 269 × 317 | 15.000 L | 313,0 cm | 49,1 cm | 263,9 cm | |

  TB 2000 (19.800 L, tinggi 412 cm) dan TB 3000 (30.000 L, tinggi 434 cm) tidak dimasukkan karena jarak kosongnya melampaui jangkauan maksimum HC-SR04 400 cm; keduanya tetap bisa dikalibrasi manual dengan meteran. Toren dengan bentuk kerucut/bertingkat atau kapasitas berbeda tetap bisa memakai koreksi manual: input `Kosong`/`Penuh`/`Kapasitas wadah` di dashboard selalu menampilkan angka aktif (mis. `120`, `20`, `798,01`); klik angka tersebut, edit, lalu tekan **Set** — atau pakai perintah `cal empty <cm>` / `cal full <cm>` / `cal preset <kosongCm> <penuhCm> [liter]`. Diagram wadah ringkas di kartu menampilkan posisi sensor, celah penuh (`fullCm`), tinggi air 100%, jarak kosong, dan nilai yang sedang terbaca. Bila perangkat belum tersambung, input tidak berubah dan muncul peringatan (tidak ada nilai palsu). Saat perintah `cal preset` diterima device, ketiga angka tersimpan di NVS dan telemetri berikutnya memperbarui input, diagram, serta catatan sumber; untuk input kapasitas manual tanpa device terhubung, nilai disimpan lokal di browser (`localStorage`).
- **Firmware `tank <liter>`:** set kapasitas 0–100000 L (0 = estimasi volume mati). Payload mengirim `volumeLiter` = persen × kapasitas dengan presisi `%.3f` dan `tankCapacityLiters` (juga `%.3f`) agar wadah kecil tetap terbaca akurat.
- **Firmware `tank auto <diameterCm>`:** untuk toren silinder vertikal, kapasitas dihitung dari diameter (30–300 cm) × tinggi terkalibrasi kosong→penuh.
- **Firmware `volcal` (kalibrasi tuang):** `volcal start <liter-ember>` (ember 1–200 L) → tuang per ember, `volcal add` tiap tuangan → `volcal done [full]` membangun tabel jarak→liter (maks. 16 titik, interpolasi piecewise-linear, tersimpan di NVS). Bila tabel ada, `volumeLiter` diambil dari tabel, bukan dari persen × kapasitas.

Payload MQTT (`toren/level`, retained):

```json
{"device":"esp32-toren-01","firmwareVersion":"0.1.0","env":"prod","valid":true,"stale":false,
 "quality":"excellent","qualityScore":88,"levelPercent":56.8,"levelState":"normal","sensorHealth":"excellent",
 "distanceCm":63.2,"waterHeightCm":56.8,"spreadCm":0.42,"volumeLiter":568.000,"tankCapacityLiters":1000.000,
 "validSamples":15,"totalSamples":15,"tempC":28.0,"sensorEmptyCm":120,"sensorFullCm":20,
 "vinMv":5012,"vbatMv":3871,"chipTempC":47.5,"epochSec":1730000000,"ntpSynced":true,
 "bootCount":128,"resetReason":"POWERON","brownoutCount":2,"wdtCount":1,"panicCount":0,
 "rssi":-54,"heapFree":198000,"uptimeMs":640000}
```

`volumeLiter` bernilai `null` bila kapasitas belum diatur dan belum ada tabel `volcal`. Counter diagnostik lengkap tetap tersedia lewat `/api/status`.

### Simulasi 3D toren & jangkauan ultrasonik

Halaman **Tangki 3D** (`#/3d`) memvisualisasikan posisi sensor, permukaan air, dan jangkauan pancaran ultrasonik di dalam toren — untuk memahami apakah pemasangan HC-SR04 sudah aman atau terlalu dekat ke dinding/permukaan air:

| Elemen halaman | Arti |
|---|---|
| Toren transparan | Bentuk wadah; permukaan air di dalamnya mengikuti level terkini |
| HC-SR04 di tutup atas | Sensor menghadap ke bawah, titik awal pengukuran jarak |
| Kerucut pancaran (*beam cone*) | Area sapuan ultrasonik dari sensor menuju permukaan air |
| Cincin echo | Titik pantulan pada permukaan air, searah jarak terukur terkini |

**Cara membaca jangkauan (cm):**

| Jarak sensor → permukaan air | Makna |
|---|---|
| `< 2 cm` | *Blind zone* — terlalu dekat, sensor tidak dapat mengukur dengan andal |
| `2–400 cm` | Rentang ukur HC-SR04; jarak inilah yang dikonversi firmware menjadi persen level/volume |
| `> 400 cm` | Di luar jangkauan maksimum sensor |
| Peringatan pantulan dinding (`> 70%`) | Lebar kerucut di permukaan air sudah melebihi ~70% diameter toren — pantulan dari dinding berisiko mendominasi echo dan membuat bacaan kurang andal; pertimbangkan memasang sensor lebih ke tengah atau memilih toren/sensor dengan rentang lebih sesuai |

Diameter kerucut (Ø) **bertambah sebanding jarak**: makin jauh permukaan air dari sensor, makin lebar pula sapuan di permukaan — inilah yang memicu peringatan pantulan dinding di atas pada toren sempit/tinggi.

Sudut kerucut yang digambar adalah **sudut setengah 15° dari sumbu sensor (kerucut penuh 30°)**, sesuai spesifikasi HC-SR04 — bukan 7,5° (itu mengecilkan jejak cone 2× dan menunda peringatan dinding secara keliru). Jejak di permukaan: `Ø ≈ 0,54 × d` (`2·d·tan15°`):

| d | Ø cone @15° |
|---|---|
| 20 cm (penuh, default) | ≈ 11 cm |
| 100 cm | ≈ 54 cm |
| 120 cm (kosong, default) | ≈ 64 cm |
| 400 cm (maksimum) | ≈ 214 cm |

Contoh peringatan dinding: toren Ø100 cm → peringatan terpicu saat `d > ≈131 cm`; Ø80 cm → `d > ≈105 cm` (sudah sebelum titik kosong default 120 cm); Ø50 cm → `d > ≈65 cm`. Peringatan hanya tampil bila diameter toren diketahui (diatur/diestimasi dari kapasitas) dan zona dalam jangkauan.

Waktu echo bolak-balik: `t = 2d/c` dengan `c = 331,3 + 0,606·T` m/s (≈58 µs per cm pada 343 m/s; firmware memakai asumsi tetap 28 °C → 348,27 m/s, ≈57,4 µs/cm).

**Penanda kalibrasi** `kosong` dan `penuh` menandai posisi permukaan air pada titik kalibrasi firmware (`sensorEmptyCm`/`sensorFullCm`, default `{120 cm, 0%}` → `{20 cm, 100%}` — lihat **Kalibrasi** di atas). Air di bawah penanda kosong atau di atas penanda penuh berarti level berada di luar rentang terkalibrasi.

**Kontrol halaman:**

| Kontrol | Fungsi |
|---|---|
| Drag (geser) | Orbit — mengelilingi toren untuk melihat dari berbagai sudut |
| Scroll / pinch | Zoom — memperbesar/memperkecil tampilan |
| Tombol **Putar otomatis** | Putaran kamera otomatis; matikan untuk memeriksa detail pada sudut tertentu |

Halaman Tangki 3D di-muat *lazy* (chunk Three.js terpisah) dan hanya bila browser mendukung WebGL2; bila tidak tersedia, halaman menampilkan pesan WebGL2 tidak didukung — gauge 2D di Ringkasan tetap tampil seperti biasa dan dashboard tidak terganggu.

**Sumber data:**

| Mode | Sumber bacaan |
|---|---|
| Live | Payload MQTT `toren/level` (produksi / dev dengan `VITE_MQTT_WS_URL` terisi) atau langsung dari ESP32 lewat USB bridge / Web Serial (dev) — jarak, level, dan volume asli perangkat |
| Offline | Tidak ada USB/MQTT terhubung — status bar menampilkan **Offline**, gauge kosong; halaman 3D menampilkan data terakhir yang diterima atau menunggu data — tidak ada level contoh lokal |

#### Halaman Uji Ultrasonik (`#/ultrasonic`)

Bangku uji skematis **sensor → papan target** untuk memeriksa zona buta, jejak cone, dan waktu echo — bukan permukaan air toren. Modul HC-SR04 digambar diperbesar agar terbaca; penggaris, papan target 60×60 cm, dan jarak digambar dalam cm sebenarnya. Cone yang meluber melewati papan pada jarak jauh (Ø cone = ukuran papan pada ≈112 cm; ≈214 cm pada 400 cm) adalah fisika yang benar, bukan error.

| Kontrol | Fungsi |
|---|---|
| Mode **Live** | Posisi papan mengikuti `distanceCm` asli perangkat (MQTT); tanpa data valid papan menunggu (offline) |
| Mode **Manual** + slider | Jarak target uji 10–400 cm diatur operator — murni visualisasi bangku, tidak mengirim perintah ke ESP32 dan tidak mengubah kalibrasi |
| Tombol **Ping** | Animasi pulsa ultrasonik pergi ke papan lalu kembali sebagai echo |
| **Sweep** | Lompat berurutan ke setpoint **10 → 50 → 100 → 200 → 300 → 400 cm**, lalu melingkar kembali ke 10 |

Kartu HUD menampilkan jarak efektif, zona, waktu echo (µs, dari `tempC` payload — firmware selalu 28,0 °C), Ø cone di target, serta kualitas **live** dari sensor; mode Manual mengabaikan validitas sensor live (target sintetis selalu dianggap valid agar bangku tetap bisa dipakai tanpa echo).

### Logging di mana-mana

Format satu baris: `[uptimeMs][LEVEL][TAG ] pesan`, level default `INFO` di prod dan `DEBUG` di dev.

| Jalur | Cara akses |
|---|---|
| Serial USB | `pio device monitor` (115200) — semua event: boot/reset reason, WiFi, portal, sensor per-burst, MQTT, OTA, diagnostik 60 dtk |
| Web LAN ESP32 | `http://<ip-esp32>/logs` (auto-refresh) dan `/api/logs` (JSON) — ring-buffer 96 baris terakhir |
| MQTT | topik `toren/log` — event penting + flush trace boot setelah connect |
| Dashboard | panel **Log Serial** (filter level, jeda, bersih) subscribe `toren/log` |

Serial monitor juga command shell:

| Perintah | Fungsi |
|---|---|
| `help` | daftar perintah |
| `status` | ringkasan WiFi/MQTT/sensor/level |
| `sensor` / `sensor test` | picu pengukuran burst baru (publish) / self-test burst |
| `wifi` / `wifi scan` / `wifi status` | status WiFi / pindai jaringan (STA sesaat terganggu) / status WiFi |
| `mqtt` / `mqtt status` | status koneksi MQTT (host/port/topik; kredensial tidak pernah ditampilkan) |
| `power` / `listrik` | tegangan input/baterai (bila divider terpasang) + suhu chip |
| `time` | paksa sinkronisasi NTP sekarang |
| `tank` / `tank <liter>` / `tank auto <diameterCm>` / `tank reset` | tampilkan kapasitas / atur kapasitas 0–100000 L / dari diameter 30–300 cm / reset ke 0 |
| `cal` / `cal show` / `cal empty [cm]` / `cal full [cm]` / `cal preset <kosongCm> <penuhCm> [liter]` / `cal reset` | tampilkan kalibrasi / titik aktif / simpan pengukuran stabil — atau jarak meteran `<cm>` — sebagai titik kosong/penuh / terapkan preset kosong+penuh+kapasitas sekaligus / reset ke default |
| `volcal start <liter-ember>` / `volcal add` / `volcal done [full]` / `volcal show` / `volcal reset` | kalibrasi tuang jarak→liter (`add` menolak jarak yang tidak lebih kecil dari titik sebelumnya) |
| `ota` | periksa & unduh firmware terbaru dari GitHub Releases |
| `ping` / `ping <teks>` | log diagnostik / gema teks apa adanya dengan tag `PONG` ke log MQTT (tes jalur perintah) |
| `loglevel ERROR\|WARN\|INFO\|DEBUG` | ubah level log runtime |
| `realtime on\|off` | publish tiap burst (~1-2 dtk, default aktif) / hemat: hanya saat berubah + heartbeat 60 dtk |
| `relay1 on\|off\|auto` / `relay2 on\|off\|auto` | kontrol relay SRD: relay 1 = pompa isi, relay 2 = output bebas (mis. pompa buang/lampu); manual on/off atau auto mengikuti ambang level; interlock — satu ON memaksa lain OFF; boot selalu OFF (fail-safe) |
| `relay thresholds <rendah%> <tinggi%>` | ambang auto (default 20/90): relay1 isi ON ≤rendah, OFF ≥tinggi; relay2 kebalikannya (ON ≥tinggi, OFF ≤rendah). Pengaman auto: berhenti bila level tidak bergerak >10 menit atau total menyala >4 jam (cukup untuk toren 4.000 L), lalu terkunci OFF sampai level aman atau mode Auto dipilih lagi |
| `restart` | restart ESP32 |

Perintah yang sama juga diterima lewat MQTT `toren/cmd` (payload teks polos, mis. `ota`, `ping`, `tank 1000` — dan bentuk lama `{"action":"ota"}` tetap dikenali).

### GitHub OTA

1. Atur `SECRET_GITHUB_OWNER/REPO` (atau lewat hotspot setup). Repo harus **publik** agar ESP32 bisa mengunduh tanpa token.
2. Rilis = push tag: `git tag v0.2.0 && git push origin v0.2.0`. CI menimpa `FIRMWARE_VERSION` dari tag, build firmware, lalu membuat GitHub Release berisi `firmware.bin` (+ `.sha256`).
3. ESP32 memeriksa `releases/latest` 20 detik setelah boot, lalu tiap 6 jam — atau kapan saja lewat MQTT `toren/cmd` berisi `{"action":"ota"}` / perintah serial `ota`. Tag lebih baru → unduh HTTPS → tulis partisi OTA → restart.
4. Partisi `min_spiffs.csv` menyediakan dua slot app ~1,875 MB; firmware saat ini ~1,4 MB (≈73% slot, termasuk CA bundle).

Koneksi TLS (EMQX & GitHub) **terverifikasi** terhadap Mozilla CA bundle bawaan ESP32 (`useBuiltinCACertBundle()`) — mencakup rantai DigiCert (EMQX), Sectigo (GitHub API), dan Let's Encrypt (host unduhan release). Tidak ada lagi `setInsecure()` di firmware.

## Dashboard (localhost dulu)

```powershell
cd web
npm install
copy .env.example .env.local   # isi VITE_MQTT_WS_URL dari konsol EMQX Cloud
npm run dev                    # http://127.0.0.1:5173
```

- URL browser EMQX memakai **WebSocket** (`wss://...:8084/mqtt` — salin dari konsol EMQX Cloud, jangan menebak port). Kredensial di bundle Vite bersifat publik: pakai user MQTT terbatas read/subscribe topik toren.
- Tanpa `.env.local` (`VITE_MQTT_WS_URL` kosong) dan tanpa USB tersambung, dashboard tampil **Offline** — tidak ada level/log contoh. Isi `.env.local` untuk data MQTT asli, atau sambungkan USB bridge untuk data langsung dari ESP32 (lihat bawah).
- Topik log diturunkan otomatis: `toren/level` → `toren/log`.

### User dashboard terbatas (ACL) — langkah konsol EMQX

Kredensial yang tertanam di bundle live saat ini adalah user perangkat. Untuk produksi publik, buat user khusus dashboard di konsol EMQX Cloud (menu Authentication/Authorization), **jangan** pakai kredensial yang sama dengan firmware:

| Permission | Action | Topic |
|---|---|---|
| allow | subscribe | `toren/level` |
| allow | subscribe | `toren/log` |
| allow | subscribe | `toren/status` |
| allow | publish | `toren/cmd` |

Setelah user dashboard dibuat, set repo variables `VITE_MQTT_USERNAME` + `VITE_MQTT_PASSWORD` ke user baru itu, lalu redeploy (push commit kecil atau jalankan ulang workflow). Catatan penting: CI memakai repo variables yang **sama** untuk menggenerate `secrets.h` firmware (host MQTT diturunkan dari `VITE_MQTT_WS_URL`), jadi firmware rilis akan memakai user dashboard itu juga — terenkripsi sebagai default build-time yang terkunci dan tidak bisa diubah dari perangkat. Bila firmware harus tetap memakai user perangkat terpisah, buat variable tambahan khusus firmware dan sesuaikan langkah *Generate src/secrets.h* di `.github/workflows/ci-cd.yml`. Kredensial dashboard tetap terlihat di bundle JS publik — ACL di atas itulah proteksi sebenarnya (tidak bisa publish level palsu atau mengakses topik lain).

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

Butuh JDK 21 dan Android SDK 36 (compile/target SDK 36, minSdk 24). Ikon launcher adaptif/legacy serta splash Android memakai logo gelombang biru dari `web/assets/icon.png`; generate ulang kapan pun dengan `python scripts/generate-android-icons.py` (butuh Pillow).

> **Urutan build→sync→assemble wajib dijalankan utuh setiap perubahan web** (shortcut: `npm run android:apk`). Melewatkan `cap sync android` sesudah `npm run build` membuat APK berisi bundle lama dari `dist/` sebelumnya — di CI urutan ini sudah baku di job android.

CI membangun APK debug yang sama di setiap push/PR (job **Build Android APK (Capacitor)**, Node 24 + JDK 21 + SDK 36) dan, untuk tag `v*`, APK itu ikut terunggah ke GitHub Release sebagai `toren-level.apk` (versi Android di-stamp dari tag). APK CI adalah debug-signed - aman untuk sideload/uji perangkat, bukan untuk Play Store. Untuk rilis Play Store, bangun `bundleRelease` dengan keystore upload-mu sendiri (file `*.keystore`/`keystore.properties` sudah di-gitignore).

Penandatanganan debug memakai keystore lokal `web/android/keystore/debug.p12` bila ada (di-gitignore - jangan commit kunci apa pun). Di CI, pasang keystore lewat GitHub Actions secret `ANDROID_KEYSTORE_BASE64` (base64 file keystore) plus opsional `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD` (default debug: kata sandi `android`, alias `androiddebugkey`) supaya APK antar-rilis bisa saling update; tanpa secret, CI memakai debug signing standar yang tanda tangannya berubah tiap run. `versionCode` di-stamp dari nomor run CI (selalu naik) dan `versionName` dari tag (atau `main-<sha>`), jadi APK terbaru tidak pernah ditolak sebagai downgrade. Bila HP masih menyimpan APK lama dengan tanda tangan berbeda, uninstall sekali, lalu instal ulang.

Catatan unduhan: artifact di halaman Actions selalu berupa ZIP (batasan GitHub). Untuk file `.apk` langsung tanpa ZIP, APK terbaru selalu terpublish di release bergulir: <https://github.com/bnbcast/water-torrent-esp32/releases/download/latest-apk/toren-level.apk> (diperbarui otomatis tiap push ke `main`).

## Firebase (nonaktif sementara)

Sinkronisasi cloud (login Google + Firestore untuk pengaturan & histori) sedang **dinonaktifkan**. Kode tetap ada di `web/src/firebase.js` dan `web/src/lib/cloudSync.js`, tetapi tanpa konfigurasi semua fitur cloud menjadi no-op dan tombol Cloud disembunyikan - dashboard, USB, dan MQTT tetap berjalan normal.

Untuk mengaktifkan lagi nanti:

1. Buat `firebase-applet-config.json` di root repo (file lokal, di-gitignore) berisi config Firebase web, atau isi env `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`, `VITE_FIREBASE_PROJECT_ID`, `VITE_FIREBASE_STORAGE_BUCKET`, `VITE_FIREBASE_MESSAGING_SENDER_ID`, `VITE_FIREBASE_APP_ID`, `VITE_FIREBASE_FIRESTORE_DB_ID` saat build.
2. Paket `firebase` sudah ada di `web/package.json`; jalankan `npm install` bila belum.
3. Terapkan aturan Firestore dari `DRAFT_firestore.rules` (lihat `security_spec.md`).

## GitHub hosting + CI/CD

Workflow `.github/workflows/ci-cd.yml` berjalan tiap push/PR/tag:

- **firmware**: generate `src/secrets.h` dari repo variables `VITE_MQTT_*`/`VITE_GITHUB_*` (MQTT firmware terkunci ke nilai ini), build PlatformIO (+ stamp versi dari tag), unggah `firmware.bin` sebagai artifact.
- **release** (tag `v*` saja): buat GitHub Release untuk OTA.
- **web**: build Vite dengan config MQTT dari *repository variables* (`Settings → Secrets and variables → Actions → Variables`).
- **deploy** (push `main` saja): publish ke GitHub Pages. Aktifkan `Settings → Pages → Source: GitHub Actions`.

## Desain UI

Antarmuka mengikuti **Apple Human Interface Guidelines (macOS + iOS)**: material vibrancy/translucent pada sidebar dan pill status, grouped-inset cards dengan hairline separator ala iOS Settings, segmented control, hierarki tipografi Large Title dengan font stack sistem (`-apple-system`/`SF Pro`), system blue, dark mode mengikuti sistem, panel log ala Console.app, dan layout responsif (sidebar macOS di desktop, chrome kompak ala iOS di mobile).
