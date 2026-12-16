 // ============================================================================
// ESP32 Toren Air Level Monitor — Single-File Firmware v0.1.0-ota
// Features: HC-SR04 waterproof-case on toren lid, robust 15-ping burst pipeline
//           (median+MAD outlier rejection, tracking-gate, jump confirmation,
//           quality scoring, multi-point calibration) + temperature-compensated
//           distance, Captive Portal WiFi provisioning with NVS autosave,
//           MQTT/TLS publish to EMQX Cloud, GitHub Releases OTA polling,
//           dedicated leveled serial logging (Serial + MQTT log topic).
// Board: NodeMCU-32S / esp32dev (matches PlatformIO env esp32dev below)
// HC-SR04 VCC -> 5V | TRIG -> GPIO13 | ECHO -> GPIO14 via 1k/2k divider (3.3V!)
//           | GND -> common GND. Sensor faces DOWN from the toren lid.
// NOTE: casing protects against splashes only; toren humidity/condensation
//       reaches the transducer faces — firmware therefore tracks echo quality.
// ============================================================================
//
// WIFI PROVISIONING (otomatis, tanpa colok kabel / reflash):
//   1. Boot: ESP32 mencoba WiFi yang tersimpan di NVS (timeout 15 detik).
//   2. Jika belum ada jaringan tersimpan atau gagal connect, ESP32 menyalakan
//      hotspot "Toren-Air-Setup-XXXX" dan captive portal di http://192.168.4.1
//   3. Isi SSID + password WiFi + GitHub OTA di halaman itu (MQTT terkunci dari firmware),
//      tekan Simpan -> tersimpan otomatis ke NVS -> ESP32 restart -> connect.
//   4. Boot berikutnya langsung memakai jaringan tersimpan. Hotspot hanya
//      muncul lagi bila jaringan tersimpan gagal dihubungi saat boot.
//
// WIRING HC-SR04 -> ESP32
//   VCC  -> 5V (pin 5V USB/PSU ESP32)
//   TRIG -> GPIO13
//   ECHO -> GPIO14 LEWAT voltage divider 1k/2k (output HC-SR04 5V, ESP32 hanya 3.3V!)
//   GND  -> GND

#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <PubSubClient.h>
#include <WebServer.h>
#include <ESPmDNS.h>
#include <DNSServer.h>
#include <Preferences.h>
#include <HTTPClient.h>
#include <Update.h>
#include <esp_system.h>
#include <esp_task_wdt.h>
#include <math.h>
#include <stdarg.h>
#include <string.h>

// Kredensial lokal (WiFi/MQTT/GitHub) dibaca dari secrets.h yang di-gitignore.
// Tanpa file itu semua default kosong dan ESP32 masuk hotspot setup.
#if __has_include("secrets.h")
#include "secrets.h"
#endif
#ifndef SECRET_WIFI_SSID
#define SECRET_WIFI_SSID ""
#endif
#ifndef SECRET_WIFI_PASSWORD
#define SECRET_WIFI_PASSWORD ""
#endif
#ifndef SECRET_MQTT_HOST
#define SECRET_MQTT_HOST ""
#endif
#ifndef SECRET_MQTT_PORT
#define SECRET_MQTT_PORT 8883
#endif
#ifndef SECRET_MQTT_USER
#define SECRET_MQTT_USER ""
#endif
#ifndef SECRET_MQTT_PASSWORD
#define SECRET_MQTT_PASSWORD ""
#endif
#ifndef SECRET_GITHUB_OWNER
#define SECRET_GITHUB_OWNER ""
#endif
#ifndef SECRET_GITHUB_REPO
#define SECRET_GITHUB_REPO ""
#endif
// Opsional (kelistrikan): pin ADC1 untuk pembagi tegangan rel input 5V dan
// baterai. Default -1 = tidak dipasang (payload melaporkan null).
#ifndef VIN_SENSE_PIN
#define VIN_SENSE_PIN -1
#endif
#ifndef VBAT_SENSE_PIN
#define VBAT_SENSE_PIN -1
#endif

// Versi firmware yang tertanam. Rilis GitHub (tag vX.Y.Z) akan menimpa baris
// ini secara otomatis di CI sebelum firmware dibangun untuk release tersebut.
#define FIRMWARE_VERSION "0.1.0"

// ===================== KONFIGURASI DEFAULT (boleh dikosongkan) =====================
// WiFi & GitHub OTA: default awal dari secrets.h, bisa diganti runtime lewat
// hotspot setup (tersimpan di NVS) tanpa reflash.
// MQTT: TERKUNCI build-time. Host/port/user/password dari secrets.h; topik
// topik TIDAK dimuat dari NVS dan tidak bisa diubah dari hotspot setup/setting
// runtime mana pun — ganti hanya via secrets.h saat build (di CI digenerate
// dari repo variables VITE_MQTT_*). Kosongkan/isi "ISI_..." = belum ada default.
// Port 8883 = MQTT over TLS (otomatis). Port lain (mis. 1883) = plaintext.
static const char *DEFAULT_WIFI_SSID = SECRET_WIFI_SSID;
static const char *DEFAULT_WIFI_PASSWORD = SECRET_WIFI_PASSWORD;
static const char *DEFAULT_MQTT_HOST = SECRET_MQTT_HOST;
static const int DEFAULT_MQTT_PORT = SECRET_MQTT_PORT;
static const char *DEFAULT_MQTT_USER = SECRET_MQTT_USER;
static const char *DEFAULT_MQTT_PASSWORD = SECRET_MQTT_PASSWORD;

#ifdef ENV_DEV
static const char *DEFAULT_MQTT_TOPIC = "toren-dev/level";
static const char *DEVICE_ID = "esp32-toren-dev-01";
static const char *APP_ENV = "dev";
#else
static const char *DEFAULT_MQTT_TOPIC = "toren/level";
static const char *DEVICE_ID = "esp32-toren-01";
static const char *APP_ENV = "prod";
#endif

// GitHub OTA: repo publik pemilik rilis firmware.bin (default; bisa diganti
// lewat hotspot setup dan tersimpan di NVS). Tag release terbaru dibandingkan
// dengan FIRMWARE_VERSION. Kosong/"ISI_..." = OTA tidak aktif.
static const char *DEFAULT_GITHUB_OWNER = SECRET_GITHUB_OWNER;
static const char *DEFAULT_GITHUB_REPO = SECRET_GITHUB_REPO;

// Kalibrasi multi-titik (jarak sensor->permukaan air, persen level), urut dari
// jarak TERBESAR (toren kosong, 0%) ke jarak TERKECIL (penuh aman, 100%).
// Dua titik sudah cukup untuk toren silinder; tambahkan titik tengah bila
// bentuk toren mengerucut (mis. {95, 25}, {60, 60}) supaya persennya akurat
// terhadap volume, bukan hanya terhadap tinggi. Jarak penuh jangan < 5 cm.
struct CalPoint {
  float distanceCm;
  float levelPercent;
};
static const CalPoint DEFAULT_CAL_POINTS[] = {{120.0f, 0.0f}, {20.0f, 100.0f}};
static const int DEFAULT_CAL_POINT_COUNT =
    (int)(sizeof(DEFAULT_CAL_POINTS) / sizeof(DEFAULT_CAL_POINTS[0]));
// Titik kalibrasi aktif (RAM): dimulai dari default compile-time, lalu titik
// kosong/penuh bisa ditimpa dari NVS lewat perintah serial "cal empty/full".
static CalPoint calPoints[8];
static int calPointCount = DEFAULT_CAL_POINT_COUNT;
static void initCalibrationPoints() {
  calPointCount = DEFAULT_CAL_POINT_COUNT;
  if (calPointCount > 8) calPointCount = 8;
  memcpy(calPoints, DEFAULT_CAL_POINTS, sizeof(CalPoint) * calPointCount);
}

// Tabel kalibrasi volume bertingkat (tuang per ember): jarak -> liter.
// Dibangun lewat perintah "volcal start/add/done" dan disimpan di NVS,
// sehingga volume mengikuti bentuk toren asli tanpa perlu tahu kapasitasnya.
struct VolPoint {
  float distanceCm;
  float liters;
};
static VolPoint volPoints[16];
static int volPointCount = 0;
static float volBucketLiters = 20.0f;
static float volAddedLiters = 0.0f;
static bool volCalActive = false;

static float volumeForDistance(float distanceCm) {
  if (volPointCount < 2) return NAN;
  if (distanceCm >= volPoints[0].distanceCm) return volPoints[0].liters;
  for (int i = 1; i < volPointCount; i++) {
    if (distanceCm >= volPoints[i].distanceCm) {
      float d0 = volPoints[i - 1].distanceCm;
      float d1 = volPoints[i].distanceCm;
      float l0 = volPoints[i - 1].liters;
      float l1 = volPoints[i].liters;
      if (fabsf(d0 - d1) < 0.001f) return l1;
      float t = (d0 - distanceCm) / (d0 - d1);
      return l0 + (l1 - l0) * t;
    }
  }
  return volPoints[volPointCount - 1].liters;
}

// Suhu udara ASUMSI di dalam toren untuk kompensasi kecepatan suara bila tidak
// ada sensor suhu. Setiap 10 C meleset ~1,8% jarak; sesuaikan dengan kondisi
// nyata toren (di bawah atap siang hari bisa 35 C) atau tambahkan DS18B20.
static const float AIR_TEMP_CELSIUS = 28.0f;

// Kelistrikan opsional: rasio pembagi tegangan (Vout = Vin / rasio).
// VIN: rel 5V lewat 10k/10k -> rasio 2.0 (5V menjadi 2.5V di pin ADC).
// VBAT: baterai 4.2V lewat 20k/10k -> rasio 3.0 (4.2V menjadi 1.4V).
static const float VIN_DIVIDER_RATIO = 2.0f;
static const float VBAT_DIVIDER_RATIO = 3.0f;

// Pipeline pengukuran HC-SR04 (robust): satu publish = satu burst ping.
static const int PINGS_PER_BURST = 15;
static const int DISCARD_FIRST_PINGS = 2;       // ping pemanasan, dibuang
static const unsigned long PING_INTERVAL_MS = 60;  // minimum datasheet HC-SR04: burst ~1 dtk
static const int MIN_VALID_SAMPLES = 5;         // kurang dari ini burst dianggap tidak valid
static const float MIN_DISTANCE_CM = 2.0f;      // batas fisik HC-SR04
static const float MAX_DISTANCE_CM = 400.0f;    // batas fisik HC-SR04
static const float GATE_ABOVE_EMPTY_CM = 15.0f; // echo lebih jauh dari titik kosong = outlier
static const float ABOVE_FULL_MARGIN_CM = 5.0f; // jarak stabil < titik penuh - ini = di atas titik penuh

static const int TRIG_PIN = 13;
static const int ECHO_PIN = 14;
static const int LED_PIN = 2;
static const unsigned long PUBLISH_INTERVAL_MS = 2000;
static const unsigned long PING_TIMEOUT_US = 25000;  // ~4.3 m
static const unsigned long WIFI_CONNECT_TIMEOUT_MS = 15000;
static const unsigned long WIFI_DOWN_RESTART_MS = 15000;
static const char *PREFS_NAMESPACE = "toren-cfg";

// GitHub OTA: cek pertama 20 detik setelah boot (setelah WiFi/MQTT stabil),
// lalu tiap 6 jam. Bisa juga dipicu kapan saja lewat MQTT topik "<prefix>/cmd"
// dengan payload berisi kata "ota", mis. {"action":"ota"}.
static const unsigned long OTA_FIRST_CHECK_MS = 20000;
static const unsigned long OTA_CHECK_INTERVAL_MS = 6UL * 60UL * 60UL * 1000UL;
// =========================================================================

struct AppConfig {
  String wifiSsid;
  String wifiPassword;
  String mqttHost;
  int mqttPort;
  String mqttUser;
  String mqttPassword;
  String mqttTopic;
  String githubOwner;
  String githubRepo;
  float tankCapacityLiters = 0.0f;  // 0 = volume tidak diestimasi

  bool useTls() const { return mqttPort == 8883; }
};

static AppConfig cfg;
static Preferences prefs;
static WebServer server(80);
static DNSServer dnsServer;
static WiFiClientSecure secureClient;
static WiFiClient plainClient;
static PubSubClient mqtt;
static WiFiClientSecure otaApiClient;
static WiFiClientSecure otaDownloadClient;
static String cachedNetworkOptions;  // daftar SSID hasil scan, dibuat SEKALI sebelum AP naik
static bool otaRequested = false;    // dipicu dari perintah MQTT
static unsigned long lastOtaCheckMs = 0;
static unsigned long otaEarliestMs = 0;  // ditunda 5 menit setelah boot brownout

static bool isPlaceholder(const String &s) { return s.isEmpty() || s.startsWith("ISI_"); }

static String htmlEscape(const String &s) {
  String out = s;
  out.replace("&", "&amp;");
  out.replace("<", "&lt;");
  out.replace(">", "&gt;");
  out.replace("\"", "&quot;");
  out.replace("'", "&#39;");
  return out;
}

// ============================================================================
// Dedicated Logging (Serial + web ring-buffer + MQTT log topic)
// Format: [uptimeMs][LEVEL][TAG ] pesan
// - Serial monitor: semua level <= DEBUG (default) tercetak.
// - Web: GET /logs (halaman auto-refresh) dan GET /api/logs (JSON array),
//   membaca ring-buffer 96 baris terakhir di RAM.
// - MQTT: baris penting (WARN/ERROR + event INFO non-periodik) diteruskan ke
//   topik "<prefix>/log". Log boot sebelum MQTT connect di-buffer lalu
//   di-flush sekali oleh flushBootLogsToMqtt() agar trace boot tidak hilang.
// Password/kredensial TIDAK PERNAH ikut ke log.
// ============================================================================

enum class LogLevel : uint8_t { ERROR = 0, WARN = 1, INFO = 2, DEBUG = 3 };
#ifdef ENV_PROD
static LogLevel gLogLevel = LogLevel::INFO;  // prod: ringkas, hemat traffic log
#else
static LogLevel gLogLevel = LogLevel::DEBUG;  // dev: semua detail terlihat
#endif

static const char *levelToString(LogLevel lvl) {
  switch (lvl) {
    case LogLevel::ERROR: return "ERROR";
    case LogLevel::WARN:  return "WARN ";
    case LogLevel::INFO:  return "INFO ";
    default:              return "DEBUG";
  }
}

static const char *resetReasonToString(esp_reset_reason_t reason) {
  switch (reason) {
    case ESP_RST_POWERON:   return "POWERON";
    case ESP_RST_EXT:       return "EXTERNAL_PIN";
    case ESP_RST_SW:        return "SOFTWARE";
    case ESP_RST_PANIC:     return "PANIC";
    case ESP_RST_INT_WDT:   return "INT_WDT";
    case ESP_RST_TASK_WDT:  return "TASK_WDT";
    case ESP_RST_WDT:       return "OTHER_WDT";
    case ESP_RST_DEEPSLEEP: return "DEEPSLEEP";
    case ESP_RST_BROWNOUT:  return "BROWNOUT";
    case ESP_RST_SDIO:      return "SDIO";
    default:                return "UNKNOWN";
  }
}

// Ring-buffer log untuk web viewer (96 x 192 char = ~18 KB di RAM).
static constexpr int LOG_RING_CAP = 96;
static char gLogRing[LOG_RING_CAP][192];
static int gLogRingHead = 0;   // indeks tulis berikutnya
static int gLogRingCount = 0;  // jumlah baris valid (<= CAP)
#ifndef ENV_DEV
static bool gBootLogsFlushed = false;
#endif
static bool gPublishingLog = false;
static unsigned long lastLogForwardMs = 0;

static void logRingPush(const char *line) {
  strncpy(gLogRing[gLogRingHead], line, sizeof(gLogRing[0]) - 1);
  gLogRing[gLogRingHead][sizeof(gLogRing[0]) - 1] = '\0';
  gLogRingHead = (gLogRingHead + 1) % LOG_RING_CAP;
  if (gLogRingCount < LOG_RING_CAP) gLogRingCount++;
}

static const char *logRingAt(int idx) {
  int start = (gLogRingCount < LOG_RING_CAP) ? 0 : gLogRingHead;
  return gLogRing[(start + idx) % LOG_RING_CAP];
}

static String mqttPrefixTopic(const char *leaf) {
  String topic = cfg.mqttTopic.isEmpty() ? String(DEFAULT_MQTT_TOPIC) : cfg.mqttTopic;
  int slash = topic.lastIndexOf('/');
  String prefix = (slash > 0) ? topic.substring(0, slash) : topic;
  return prefix + "/" + leaf;
}

static void logf(LogLevel lvl, const char *tag, const char *fmt, ...) {
  if ((uint8_t)lvl > (uint8_t)gLogLevel) return;

  char msg[176];
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(msg, sizeof(msg), fmt, ap);
  va_end(ap);

  char line[256];
  snprintf(line, sizeof(line), "[%06lu][%s][%-5s] %s",
           (unsigned long)millis(), levelToString(lvl), tag, msg);

  Serial.println(line);
  logRingPush(line);

  // Hemat biaya broker: tag periodik (SENS/DIAG/WEB) hanya ke Serial+web lokal,
  // INFO di-throttle 250 ms; WARN/ERROR selalu diteruskan segera.
  const bool periodicTag = (strcmp(tag, "SENS") == 0 || strcmp(tag, "DIAG") == 0 ||
                            strcmp(tag, "WEB") == 0);
  const bool forward = !gPublishingLog && mqtt.connected() &&
                       ((uint8_t)lvl <= (uint8_t)LogLevel::WARN ||
                        (lvl == LogLevel::INFO && !periodicTag));
  if (forward) {
    unsigned long nowMs = millis();
    // CMD dikecualikan dari throttle: baris "Perintah serial diterima" adalah ack
    // yang ditunggu dashboard untuk memastikan perintah benar-benar sampai.
    bool throttled = (lvl == LogLevel::INFO && strcmp(tag, "CMD") != 0 &&
                      lastLogForwardMs > 0 && nowMs - lastLogForwardMs < 250UL);
    if (!throttled) {
      lastLogForwardMs = nowMs;
      gPublishingLog = true;
      mqtt.publish(mqttPrefixTopic("log").c_str(), line, false);
      gPublishingLog = false;
    }
  }
}

#define LOGE(tag, ...) logf(LogLevel::ERROR, tag, __VA_ARGS__)
#define LOGW(tag, ...) logf(LogLevel::WARN, tag, __VA_ARGS__)
#define LOGI(tag, ...) logf(LogLevel::INFO, tag, __VA_ARGS__)
#define LOGD(tag, ...) logf(LogLevel::DEBUG, tag, __VA_ARGS__)

// Kirim log yang tertahan sebelum MQTT terhubung (trace boot) ke topik log.
#ifndef ENV_DEV
static void flushBootLogsToMqtt() {
  if (gBootLogsFlushed || !mqtt.connected()) return;
  gBootLogsFlushed = true;
  gPublishingLog = true;
  int n = gLogRingCount;
  int start = (n > 20) ? (n - 20) : 0;  // hemat: hanya 20 baris terakhir yang dikirim
  String topic = mqttPrefixTopic("log");
  for (int i = start; i < n; i++) {
    mqtt.publish(topic.c_str(), logRingAt(i), false);
  }
  gPublishingLog = false;
  LOGI("LOG", "Boot log ter-flush ke MQTT: %d baris terakhir (dari %d termbuffer)", n - start, n);
}
#endif  // !ENV_DEV

// ----- Web serial-log viewer (server yang sama dengan captive portal) -----

static String jsonEscape(const String &s) {
  String out;
  out.reserve(s.length() + 8);
  for (size_t i = 0; i < s.length(); i++) {
    char c = s[i];
    if (c == '\\') out += "\\\\";
    else if (c == '"') out += "\\\"";
    else if (c == '\n') out += "\\n";
    else if (c == '\r') out += "\\r";
    else if ((uint8_t)c < 0x20) out += "?";
    else out += c;
  }
  return out;
}

static void handleLogsPage() {
  LOGD("WEB", "GET /logs dari %s", server.client().remoteIP().toString().c_str());
  String page = "<!doctype html><html lang='id'><head><meta charset='utf-8'>"
                "<meta http-equiv='refresh' content='3'>"
                "<meta name='viewport' content='width=device-width,initial-scale=1'>"
                "<title>Serial Log — Toren Air</title><style>"
                "body{margin:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;background:#1c1c1e;color:#e5e5e7}"
                "header{padding:14px 18px;font-weight:700;font-size:18px;border-bottom:1px solid #38383a}"
                "pre{margin:0;padding:14px 18px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;"
                "font-size:12.5px;line-height:1.55;white-space:pre-wrap;word-break:break-word}"
                "a{color:#0a84ff}</style></head><body>"
                "<header>Serial Log — Toren Air <small style='color:#98989f;font-weight:500'>(auto-refresh 3 dtk · "
                "<a href='/api/logs'>JSON</a>)</small></header><pre>";
  for (int i = 0; i < gLogRingCount; i++) {
    page += htmlEscape(logRingAt(i));
    page += "\n";
  }
  page += "</pre></body></html>";
  server.send(200, "text/html", page);
}

static void handleLogsApi() {
  LOGD("WEB", "GET /api/logs dari %s", server.client().remoteIP().toString().c_str());
  String out = "[";
  for (int i = 0; i < gLogRingCount; i++) {
    if (i > 0) out += ",";
    out += "\"" + jsonEscape(logRingAt(i)) + "\"";
  }
  out += "]";
  server.send(200, "application/json", out);
}

static bool gLogRoutesRegistered = false;
static bool gWebServerActive = false;  // server.begin() sudah dipanggil (mode STA normal)
static void handleApiStatus();
static void handleOtaCheckApi();

static void registerLogRoutes() {
  if (gLogRoutesRegistered) return;
  server.on("/logs", HTTP_GET, handleLogsPage);
  server.on("/api/logs", HTTP_GET, handleLogsApi);
  server.on("/api/status", HTTP_GET, handleApiStatus);
  server.on("/api/ota-check", HTTP_POST, handleOtaCheckApi);
  gLogRoutesRegistered = true;
}

static void pollSerial();  // didefinisikan di bagian loop; dipakai juga di portal setup
static void handleSerialCommand(char *line);  // dipakai juga oleh perintah MQTT (topik cmd)

// ------------------------- Konfigurasi di NVS -------------------------

static void loadConfig() {
  initCalibrationPoints();
  cfg.wifiSsid = DEFAULT_WIFI_SSID;
  cfg.wifiPassword = DEFAULT_WIFI_PASSWORD;
  cfg.mqttHost = DEFAULT_MQTT_HOST;
  cfg.mqttPort = DEFAULT_MQTT_PORT;
  cfg.mqttUser = DEFAULT_MQTT_USER;
  cfg.mqttPassword = DEFAULT_MQTT_PASSWORD;
  cfg.mqttTopic = DEFAULT_MQTT_TOPIC;
  cfg.githubOwner = DEFAULT_GITHUB_OWNER;
  cfg.githubRepo = DEFAULT_GITHUB_REPO;

  if (prefs.begin(PREFS_NAMESPACE, true)) {
    cfg.wifiSsid = prefs.getString("ssid", cfg.wifiSsid);
    cfg.wifiPassword = prefs.getString("wifi_pass", cfg.wifiPassword);
    // MQTT TERKUNCI ke default build-time (secrets.h): TIDAK dimuat dari NVS dan
    // tidak bisa diubah dari portal/setting runtime mana pun. Ganti hanya via
    // secrets.h saat build (CI menyuntikkannya dari repo variables).
    cfg.githubOwner = prefs.getString("gh_owner", cfg.githubOwner);
    cfg.githubRepo = prefs.getString("gh_repo", cfg.githubRepo);
    cfg.tankCapacityLiters = prefs.getFloat("tank_liters", cfg.tankCapacityLiters);
    float savedCalEmpty = prefs.getFloat("cal_empty", NAN);
    float savedCalFull = prefs.getFloat("cal_full", NAN);
    volBucketLiters = prefs.getFloat("vol_bucket", 20.0f);
    int savedVolN = prefs.getInt("vol_n", 0);
    if (savedVolN >= 2 && savedVolN <= 16) {
      VolPoint tmp[16];
      bool volOk = true;
      for (int i = 0; i < savedVolN; i++) {
        char kd[12], kl[12];
        snprintf(kd, sizeof(kd), "vol_d%d", i);
        snprintf(kl, sizeof(kl), "vol_l%d", i);
        tmp[i].distanceCm = prefs.getFloat(kd, NAN);
        tmp[i].liters = prefs.getFloat(kl, NAN);
        if (isnan(tmp[i].distanceCm) || isnan(tmp[i].liters)) volOk = false;
        if (i > 0 && (tmp[i].distanceCm >= tmp[i - 1].distanceCm ||
                      tmp[i].liters <= tmp[i - 1].liters)) {
          volOk = false;
        }
      }
      if (volOk) {
        volPointCount = savedVolN;
        memcpy(volPoints, tmp, sizeof(VolPoint) * savedVolN);
        LOGI("VOL", "Tabel volume NVS aktif: %d titik s.d. %.0f liter", volPointCount,
             volPoints[volPointCount - 1].liters);
      }
    }
    prefs.end();
    // Override kalibrasi NVS hanya untuk konfigurasi 2 titik agar tidak merusak
    // tabel multi-titik compile-time.
    if (calPointCount == 2 && !isnan(savedCalEmpty) && !isnan(savedCalFull) &&
        savedCalEmpty > savedCalFull + 2.0f && savedCalFull >= 2.0f) {
      calPoints[0].distanceCm = savedCalEmpty;
      calPoints[1].distanceCm = savedCalFull;
      LOGI("CAL", "Kalibrasi NVS aktif: kosong=%.1f cm penuh=%.1f cm", savedCalEmpty, savedCalFull);
    }
  }

  // Sanitasi: nilai NVS lama/rusak tidak boleh bikin firmware berperilaku aneh.
  cfg.wifiSsid.trim();
  cfg.mqttHost.trim();
  cfg.mqttUser.trim();
  cfg.mqttTopic.trim();
  cfg.githubOwner.trim();
  cfg.githubRepo.trim();
  if (cfg.mqttPort < 1 || cfg.mqttPort > 65535) cfg.mqttPort = DEFAULT_MQTT_PORT;
  if (cfg.mqttTopic.isEmpty()) cfg.mqttTopic = DEFAULT_MQTT_TOPIC;
  if (isnan(cfg.tankCapacityLiters) || cfg.tankCapacityLiters < 0.0f ||
      cfg.tankCapacityLiters > 100000.0f) {
    cfg.tankCapacityLiters = 0.0f;
  }

  LOGI("CFG", "WiFi tersimpan : %s", isPlaceholder(cfg.wifiSsid) ? "(belum ada)" : cfg.wifiSsid.c_str());
  LOGI("CFG", "MQTT broker    : %s:%d (topik %s)", cfg.mqttHost.c_str(), cfg.mqttPort, cfg.mqttTopic.c_str());
  LOGI("CFG", "GitHub OTA     : %s",
       isPlaceholder(cfg.githubOwner) || isPlaceholder(cfg.githubRepo)
           ? "(belum diatur)"
           : (cfg.githubOwner + "/" + cfg.githubRepo).c_str());
}

static void saveConfig() {
  if (prefs.begin(PREFS_NAMESPACE, false)) {
    prefs.putString("ssid", cfg.wifiSsid);
    prefs.putString("wifi_pass", cfg.wifiPassword);
    // MQTT tidak disimpan ke NVS: selalu dari default build-time (secrets.h).
    prefs.putString("gh_owner", cfg.githubOwner);
    prefs.putString("gh_repo", cfg.githubRepo);
    prefs.putFloat("tank_liters", cfg.tankCapacityLiters);
    prefs.putFloat("cal_empty", calPoints[0].distanceCm);
    prefs.putFloat("cal_full", calPoints[calPointCount - 1].distanceCm);
    prefs.end();
    LOGI("CFG", "Konfigurasi tersimpan ke NVS (ssid=%s mqtt=%s:%d topik=%s gh=%s/%s)",
         cfg.wifiSsid.c_str(), cfg.mqttHost.c_str(), cfg.mqttPort, cfg.mqttTopic.c_str(),
         cfg.githubOwner.c_str(), cfg.githubRepo.c_str());
  }
}

static void saveVolumeTable() {
  if (prefs.begin(PREFS_NAMESPACE, false)) {
    prefs.putInt("vol_n", volPointCount);
    prefs.putFloat("vol_bucket", volBucketLiters);
    for (int i = 0; i < volPointCount; i++) {
      char kd[12], kl[12];
      snprintf(kd, sizeof(kd), "vol_d%d", i);
      snprintf(kl, sizeof(kl), "vol_l%d", i);
      prefs.putFloat(kd, volPoints[i].distanceCm);
      prefs.putFloat(kl, volPoints[i].liters);
    }
    prefs.end();
    LOGI("VOL", "Tabel volume tersimpan ke NVS (%d titik, ember %.0f L).", volPointCount, volBucketLiters);
  }
}

// ------------------------- Koneksi WiFi (STA) -------------------------

static bool tryConnectWifi(const String &ssid, const String &password, unsigned long timeoutMs) {
  if (ssid.isEmpty()) return false;

  WiFi.mode(WIFI_STA);
  WiFi.persistent(false);  // kita simpan sendiri di NVS, jangan dobel di flash SDK
  WiFi.setSleep(false);
  WiFi.disconnect();
  delay(100);
  WiFi.begin(ssid.c_str(), password.isEmpty() ? nullptr : password.c_str());

  LOGI("WIFI", "Mencoba terhubung ke '%s' (timeout %lu dtk)...", ssid.c_str(),
       (unsigned long)(timeoutMs / 1000));
  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && (millis() - start) < timeoutMs) {
    delay(250);
  }
  if (WiFi.status() == WL_CONNECTED) {
    LOGI("WIFI", "Terhubung ke '%s' | IP=%s GW=%s RSSI=%d dBm CH=%ld",
         ssid.c_str(), WiFi.localIP().toString().c_str(), WiFi.gatewayIP().toString().c_str(),
         WiFi.RSSI(), (long)WiFi.channel());
    return true;
  }
  LOGW("WIFI", "Gagal terhubung ke '%s' (status=%d setelah %lu ms)",
       ssid.c_str(), (int)WiFi.status(), (unsigned long)(millis() - start));
  WiFi.disconnect();
  return false;
}

// ------------------------- Hotspot setup / captive portal -------------------------

static String portalPage() {
  String savedNote = isPlaceholder(cfg.wifiSsid)
                         ? "Belum ada jaringan tersimpan. Isi form lalu tekan Simpan."
                         : "Jaringan tersimpan saat ini: <b>" + htmlEscape(cfg.wifiSsid) + "</b>";

  String page = "<!doctype html><html lang='id'><head><meta charset='utf-8'>"
                "<meta name='viewport' content='width=device-width,initial-scale=1'>"
                "<title>Setup Toren Air</title><style>"
                "body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;"
                "margin:0;background:#f2f2f7;color:#1c1c1e}"
                "main{max-width:480px;margin:0 auto;padding:28px 18px 40px}"
                "h1{font-size:26px;letter-spacing:-.02em;margin:0 0 6px}"
                "p{color:#3c3c43;margin:0 0 18px;line-height:1.45}"
                "label{display:block;font-size:13px;font-weight:600;margin:16px 0 6px}"
                "input{width:100%;box-sizing:border-box;padding:12px;border-radius:10px;"
                "border:1px solid #c6c6cc;font-size:16px;background:#fff}"
                "button{width:100%;padding:13px;border:0;border-radius:12px;margin-top:22px;"
                "background:#007aff;color:#fff;font-size:16px;font-weight:600}"
                "button.danger{background:#fff;color:#ff3b30;border:1px solid #ff3b30}"
                "small{color:#6e6e73;display:block;margin-top:5px;line-height:1.4}"
                "</style></head><body><main>"
                "<h1>Setup Level Toren</h1><p>" +
                savedNote +
                " Setelah Simpan, ESP32 restart dan langsung terhubung. Pengaturan "
                "tersimpan otomatis — setup ini tidak perlu diulang.</p>"
                "<form method='post' action='/save'>"
                "<label for='ssid'>WiFi rumah</label>"
                "<input id='ssid' name='ssid' required list='ssids' autocomplete='off' value='" +
                htmlEscape(isPlaceholder(cfg.wifiSsid) ? String("") : cfg.wifiSsid) +
                "' placeholder='Nama WiFi'>"
                "<datalist id='ssids'>" +
                cachedNetworkOptions +
                "</datalist>"
                "<label for='wifi_pass'>Password WiFi</label>"
                "<input id='wifi_pass' name='wifi_pass' type='password' autocomplete='off' "
                "placeholder='Kosongkan bila tidak berubah / WiFi terbuka'>"
                "<h2 style='font-size:18px;margin:28px 0 0'>MQTT (terkunci dari firmware)</h2>"
                "<p>Server <b>" +
                htmlEscape(cfg.mqttHost) + ":" + String(cfg.mqttPort) +
                "</b> · topik <b>" + htmlEscape(cfg.mqttTopic) + "</b><br>"
                "<small>Kredensial MQTT tertanam dari secrets.h saat build (CI) dan tidak bisa diubah dari halaman ini.</small></p>"
                "<h2 style='font-size:18px;margin:28px 0 0'>GitHub OTA</h2>"
                "<label for='gh_owner'>Owner GitHub</label>"
                "<input id='gh_owner' name='gh_owner' autocomplete='off' value='" +
                htmlEscape(isPlaceholder(cfg.githubOwner) ? String("") : cfg.githubOwner) +
                "' placeholder='username-atau-org'>"
                "<label for='gh_repo'>Repo GitHub</label>"
                "<input id='gh_repo' name='gh_repo' autocomplete='off' value='" +
                htmlEscape(isPlaceholder(cfg.githubRepo) ? String("") : cfg.githubRepo) +
                "' placeholder='nama-repo'>"
                "<small>Release terbaru dari repo publik ini (asset firmware.bin) dipakai untuk update otomatis. "
                "Port 8883 dipakai sebagai TLS. Password WiFi kosong = tidak berubah.</small>"
                "<button type='submit'>Simpan &amp; Hubungkan</button>"
                "</form>"
                "<form method='post' action='/erase' "
                "onsubmit=\"return confirm('Hapus WiFi &amp; GitHub tersimpan lalu kembali ke hotspot setup?')\">"
                "<button type='submit' class='danger'>Hapus tersimpan &amp; restart ke setup</button>"
                "</form>"
                "</main></body></html>";
  return page;
}

static void handleSave() {
  String previousSsid = cfg.wifiSsid;

  String ssid = server.arg("ssid");
  ssid.trim();
  if (ssid.isEmpty()) {
    server.send(400, "text/plain", "SSID wajib diisi.");
    return;
  }

  String wifiPass = server.arg("wifi_pass");
  cfg.wifiSsid = ssid;
  if (wifiPass.length() > 0) {
    cfg.wifiPassword = wifiPass;
  } else if (ssid != previousSsid) {
    cfg.wifiPassword = "";  // ganti jaringan + password kosong = WiFi terbuka
  }

  // MQTT sengaja tidak dibaca dari form: terkunci ke default build-time (secrets.h)
  // dan tidak dapat diubah dari setting runtime mana pun.

  String ghOwner = server.arg("gh_owner");
  ghOwner.trim();
  if (ghOwner.length() > 0) cfg.githubOwner = ghOwner;

  String ghRepo = server.arg("gh_repo");
  ghRepo.trim();
  if (ghRepo.length() > 0) cfg.githubRepo = ghRepo;

  saveConfig();
  LOGI("PORTAL", "Form disimpan dari %s: ssid='%s' mqtt=%s:%d topik=%s gh=%s/%s (password tidak dicatat)",
       server.client().remoteIP().toString().c_str(), cfg.wifiSsid.c_str(), cfg.mqttHost.c_str(),
       cfg.mqttPort, cfg.mqttTopic.c_str(), cfg.githubOwner.c_str(), cfg.githubRepo.c_str());

  String msg = "<!doctype html><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'>"
               "<body style='font-family:-apple-system,Arial,sans-serif;padding:28px;line-height:1.5'>"
               "<h2>Tersimpan.</h2><p>ESP32 akan restart dan terhubung ke <b>" +
               htmlEscape(cfg.wifiSsid) +
               "</b>. Bila berhasil, hotspot setup ini hilang dan level mulai terkirim ke MQTT.</p>";
  server.send(200, "text/html", msg);
  delay(1200);
  ESP.restart();
}

static void handleErase() {
  LOGW("PORTAL", "Permintaan hapus konfigurasi dari %s", server.client().remoteIP().toString().c_str());
  if (prefs.begin(PREFS_NAMESPACE, false)) {
    prefs.clear();
    prefs.end();
  }
  server.send(200, "text/html",
              "<!doctype html><meta charset='utf-8'><body style='font-family:-apple-system,Arial,sans-serif;padding:28px'>"
              "<h2>Terhapus.</h2><p>ESP32 restart dan kembali ke hotspot setup.</p></body>");
  delay(1200);
  ESP.restart();
}

static void handleNotFound() {
  LOGD("PORTAL", "Captive redirect: %s dari %s", server.uri().c_str(),
       server.client().remoteIP().toString().c_str());
  // Captive-portal redirect: semua request asing diarahkan ke halaman setup.
  server.sendHeader("Location", "http://192.168.4.1/", true);
  server.send(302, "text/plain", "");
}

static void scanNetworksOnce() {
  // Scan dilakukan SEKALI sebelum AP naik: scan saat AP aktif bisa membuat
  // channel AP berpindah dan HP terputus di tengah jalan.
  WiFi.mode(WIFI_STA);
  WiFi.persistent(false);
  LOGI("WIFI", "Memindai jaringan WiFi di sekitar untuk halaman setup...");
  int n = WiFi.scanNetworks();
  cachedNetworkOptions = "";
  for (int i = 0; i < n; i++) {
    cachedNetworkOptions += "<option value=\"" + htmlEscape(WiFi.SSID(i)) + "\">";
    LOGD("WIFI", "  #%d '%s' RSSI=%d dBm CH=%ld enkripsi=%d",
         i + 1, WiFi.SSID(i).c_str(), (int)WiFi.RSSI(i), (long)WiFi.channel(i), (int)WiFi.encryptionType(i));
  }
  LOGI("WIFI", "Scan selesai: %d jaringan terdeteksi.", n);
}

static void startHotspotSetup() {
  uint64_t mac = ESP.getEfuseMac();
  char suffix[5];
  snprintf(suffix, sizeof(suffix), "%04X", (unsigned int)(mac & 0xFFFF));
  String apSsid = String("Toren-Air-Setup-") + suffix;

  scanNetworksOnce();

  WiFi.mode(WIFI_AP_STA);
  WiFi.persistent(false);
  WiFi.disconnect();

  IPAddress localIp(192, 168, 4, 1);
  IPAddress gateway(192, 168, 4, 1);
  IPAddress subnet(255, 255, 255, 0);
  WiFi.softAPConfig(localIp, gateway, subnet);
  WiFi.softAP(apSsid.c_str(), nullptr, 1, false, 4);

  dnsServer.start(53, "*", localIp);
  registerLogRoutes();
  server.on("/", HTTP_GET, []() { server.send(200, "text/html", portalPage()); });
  server.on("/save", HTTP_POST, handleSave);
  server.on("/erase", HTTP_POST, handleErase);
  server.onNotFound(handleNotFound);
  server.begin();

  LOGW("PORTAL", "=== HOTSPOT SETUP AKTIF ===");
  LOGW("PORTAL", "1) Hubungkan HP ke WiFi: %s (tanpa password)", apSsid.c_str());
  LOGW("PORTAL", "2) Buka http://192.168.4.1 lalu isi WiFi + GitHub OTA (MQTT terkunci dari firmware, tampil read-only), tekan Simpan.");
  LOGW("PORTAL", "Log serial juga bisa dilihat di http://192.168.4.1/logs");
  LOGI("PORTAL", "ESP32 menunggu di mode setup sampai formulir disimpan...");

  while (true) {
    dnsServer.processNextRequest();
    server.handleClient();
    pollSerial();
    delay(2);
  }
}

// ------------------------- Sensor HC-SR04: pipeline pengukuran -------------------------
//
// Edge cases yang ditangani di sini:
// - Ping pertama tidak stabil setelah sensor menyala   -> 2 ping pemanasan dibuang.
// - Timeout / tidak ada echo (kondensasi, busa, toren kosong) -> sampel invalid dihitung.
// - Echo dari dinding toren / pantulan ganda / cipratan -> outlier dibuang via median+MAD,
//   dan bila ada level terakhir yang stabil, sampel di luar "tracking gate" diabaikan.
// - Lonjakan mustahil dalam satu burst (serangga lewat, sensor bergeser) -> kandidat
//   harus terkonfirmasi 3 burst berurutan sebelum diterima sebagai level baru.
// - Permukaan bergelombang saat toren diisi -> spread antar-sampel besar -> quality turun,
//   smoothing diperlambat, bukan langsung bikin level lompat.
// - Jarak di luar batas fisis sensor (terlalu dekat < 2 cm / terlalu jauh) -> invalid.
// - Semua sampel buruk -> tidak ada level baru; output memakai nilai terakhir + flag stale.

struct Measurement {
  bool valid = false;
  float candidateDistanceCm = NAN;
  float spreadCm = NAN;  // stddev sampel inlier (indikator gelombang/noise)
  int validSamples = 0;
  int totalSamples = 0;
  int inlierSamples = 0;
  int rejectedSamples = 0;
  int qualityScore = 0;  // 0..100
  const char *quality = "no-echo";
  bool stepRejected = false;       // kandidat valid tapi ditahan estimator (lonjakan)
  bool suspectShiftAccepted = false;
};

// Diagnostik kumulatif (dikirim di setiap payload agar masalah sensor terlihat dari jauh).
static uint32_t diagTotalBursts = 0;
static uint32_t diagInvalidBursts = 0;
static uint32_t diagTotalSamples = 0;
static uint32_t diagRejectedSamples = 0;
static uint32_t diagStepRejections = 0;
static uint32_t diagSuspectedShifts = 0;
static uint32_t consecutiveInvalidBursts = 0;
static uint32_t diagMqttConnects = 0;
static uint32_t diagMqttFailures = 0;
static uint32_t diagPublishFailures = 0;
static bool ntpSynced = false;
static unsigned long publishIntervalMs = PUBLISH_INTERVAL_MS;
static bool realtimeMode = true;  // publish tiap burst (~1-2 dtk); matikan: perintah `realtime off`  // adaptif: 2 dtk saat muka air bergerak cepat
// Hemat biaya broker: publish MQTT hanya bila level berubah berarti / status berubah / heartbeat 60 dtk.
static bool hasPublished = false;
static bool lastPublishedValid = false;
static bool lastPublishedStale = false;
static float lastPublishedLevelPct = NAN;
static float lastPublishedDistanceCm = NAN;
static unsigned long lastPublishedMs = 0;

// Freeze detector: kandidat identik berulang-ulang = sensor/macut mencurigakan.
static bool hasPrevCandidate = false;
static float prevCandidateCm = NAN;
static uint32_t freezeCandidates = 0;

// Reset diagnostics: boot/brownout/WDT/panic counters persisten + crash blackbox.
static esp_reset_reason_t gResetReason = ESP_RST_UNKNOWN;
static bool gBrownoutDetected = false;
static uint32_t diagBootCount = 0;
static uint32_t diagBrownoutCount = 0;
static uint32_t diagWdtCount = 0;
static uint32_t diagPanicCount = 0;

struct CrashBlackbox {
  uint32_t magic;
  uint32_t upMs;
  float stableCm;
  float levelPct;
  uint32_t bootCount;
  char lastCmd[48];
};
static RTC_NOINIT_ATTR CrashBlackbox gCrashBox;
static const uint32_t CRASH_BLACKBOX_MAGIC = 0x54524E42UL;  // "TRNB"

static void loadDiagCounters(esp_reset_reason_t reason) {
  Preferences d;
  if (!d.begin("toren-diag", false)) return;
  diagBootCount = d.getUInt("boot", 0) + 1;
  bool isBrownout = (reason == ESP_RST_BROWNOUT);
  bool isWdt = (reason == ESP_RST_INT_WDT || reason == ESP_RST_TASK_WDT || reason == ESP_RST_WDT);
  bool isPanic = (reason == ESP_RST_PANIC);
  diagBrownoutCount = d.getUInt("brownout", 0) + (isBrownout ? 1 : 0);
  diagWdtCount = d.getUInt("wdt", 0) + (isWdt ? 1 : 0);
  diagPanicCount = d.getUInt("panic", 0) + (isPanic ? 1 : 0);
  d.putUInt("boot", diagBootCount);
  d.putUInt("brownout", diagBrownoutCount);
  d.putUInt("wdt", diagWdtCount);
  d.putUInt("panic", diagPanicCount);
  d.end();
}

static bool hasStableDistance;
static float stableDistanceCm;
static float levelPercentForDistance(float distanceCm);
static float clampPercent(float v);

static void updateCrashBlackbox(const char *lastCmd) {
  gCrashBox.magic = CRASH_BLACKBOX_MAGIC;
  gCrashBox.upMs = (uint32_t)millis();
  gCrashBox.stableCm = hasStableDistance ? stableDistanceCm : NAN;
  gCrashBox.levelPct = hasStableDistance ? clampPercent(levelPercentForDistance(stableDistanceCm)) : NAN;
  gCrashBox.bootCount = diagBootCount;
  strncpy(gCrashBox.lastCmd, lastCmd ? lastCmd : "-", sizeof(gCrashBox.lastCmd) - 1);
  gCrashBox.lastCmd[sizeof(gCrashBox.lastCmd) - 1] = '\0';
}

// Estimator level stabil (jarak sensor->permukaan dalam cm).
// hasStableDistance & stableDistanceCm dideklarasikan sebelum crash blackbox di atas.
static bool hasPendingDistance = false;
static float pendingDistanceCm = NAN;
static int pendingConfirmations = 0;
static unsigned long lastBurstMs = 0;
static unsigned long lastGoodMs = 0;

static float soundSpeedCmPerUs() {
  // Kecepatan suara di udara kering: 331,3 + 0,606 * T (m/s), dibagi 20000
  // karena echo adalah perjalanan pulang-pergi (2x jarak) dalam cm/us.
  return (331.3f + 0.606f * AIR_TEMP_CELSIUS) / 20000.0f;
}

// Baca tegangan rel lewat pembagi di pin ADC1; -1 bila pin tidak dipasang.
static int readVoltageMv(int pin, float dividerRatio) {
  if (pin < 0) return -1;
  int mv = analogReadMilliVolts((uint8_t)pin);
  if (mv <= 0) return -1;
  return (int)(mv * dividerRatio + 0.5f);
}

static bool pingOnce(float &distanceCm) {
  if (digitalRead(ECHO_PIN) == HIGH) return false;  // echo nyangkut / noise sebelum trigger

  digitalWrite(TRIG_PIN, LOW);
  delayMicroseconds(2);
  digitalWrite(TRIG_PIN, HIGH);
  delayMicroseconds(10);
  digitalWrite(TRIG_PIN, LOW);

  unsigned long duration = pulseIn(ECHO_PIN, HIGH, PING_TIMEOUT_US);
  if (duration == 0) return false;  // timeout: tidak ada echo

  float d = (float)duration * soundSpeedCmPerUs();
  if (d < MIN_DISTANCE_CM || d > MAX_DISTANCE_CM) return false;
  if (d > calPoints[0].distanceCm + GATE_ABOVE_EMPTY_CM) return false;
  distanceCm = d;
  return true;
}

static void sortFloats(float *a, int n) {
  for (int i = 1; i < n; i++) {
    float key = a[i];
    int j = i - 1;
    while (j >= 0 && a[j] > key) {
      a[j + 1] = a[j];
      j--;
    }
    a[j + 1] = key;
  }
}

static float medianOfSorted(const float *sorted, int n) {
  if (n <= 0) return NAN;
  return (n % 2 == 1) ? sorted[n / 2] : 0.5f * (sorted[n / 2 - 1] + sorted[n / 2]);
}

// Ping mentah TANPA gate kalibrasi, khusus saat burst invalid: membedakan
// "tidak ada pantulan sama sekali" (no-echo) dari "pantulan datang dari
// target yang lebih jauh dari dasar toren" (sensor tidak sedang menghadap
// air). Mengembalikan median jarak mentah, NAN bila semua ping timeout.
static float probeRawDistanceCm() {
  float samples[5];
  int n = 0;
  for (int i = 0; i < 7 && n < 5; i++) {
    if (digitalRead(ECHO_PIN) == HIGH) { delay(PING_INTERVAL_MS); continue; }
    digitalWrite(TRIG_PIN, LOW);
    delayMicroseconds(2);
    digitalWrite(TRIG_PIN, HIGH);
    delayMicroseconds(10);
    digitalWrite(TRIG_PIN, LOW);
    unsigned long duration = pulseIn(ECHO_PIN, HIGH, PING_TIMEOUT_US);
    if (duration > 0) {
      float d = (float)duration * soundSpeedCmPerUs();
      if (d >= MIN_DISTANCE_CM && d <= MAX_DISTANCE_CM) samples[n++] = d;
    }
    delay(PING_INTERVAL_MS);
  }
  if (n == 0) return NAN;
  sortFloats(samples, n);
  return medianOfSorted(samples, n);
}

static Measurement measureBurst() {
  Measurement m;
  diagTotalBursts++;

  float samples[PINGS_PER_BURST];
  int valid = 0;
  const int attempts = PINGS_PER_BURST + DISCARD_FIRST_PINGS;

  for (int i = 0; i < attempts; i++) {
    float d = NAN;
    bool ok = pingOnce(d);
    diagTotalSamples++;
    if (i >= DISCARD_FIRST_PINGS) {
      m.totalSamples++;
      if (ok && valid < PINGS_PER_BURST) {
        samples[valid++] = d;
      } else {
        m.rejectedSamples++;
      }
    }
    delay(PING_INTERVAL_MS);
  }

  m.validSamples = valid;
  if (valid < MIN_VALID_SAMPLES) {
    m.valid = false;
    m.quality = "no-echo";
    // Burst terlalu miskin data untuk diolah lebih jauh.
    diagRejectedSamples += (uint32_t)m.rejectedSamples;
    diagInvalidBursts++;
    consecutiveInvalidBursts++;
    return m;
  }
  consecutiveInvalidBursts = 0;

  float sorted[PINGS_PER_BURST];
  memcpy(sorted, samples, sizeof(float) * valid);
  sortFloats(sorted, valid);
  float median = medianOfSorted(sorted, valid);

  float deviations[PINGS_PER_BURST];
  for (int i = 0; i < valid; i++) deviations[i] = fabsf(samples[i] - median);
  sortFloats(deviations, valid);
  float mad = medianOfSorted(deviations, valid);
  float sigma = 1.4826f * mad;  // estimasi stddev robust dari MAD

  // Pilih sampel inlier. Bila ada level stabil, utamakan sampel yang dekat dengan
  // level itu (tracking gate) supaya echo dinding yang konstan tidak menarik hasil;
  // bila tidak cukup sampel di gate, jatuh ke outlier rejection global berbasis MAD.
  float selected[PINGS_PER_BURST];
  int selectedCount = 0;

  if (hasStableDistance) {
    float dtSec = (lastBurstMs == 0) ? 6.0f : (float)(millis() - lastBurstMs) / 1000.0f;
    float gate = 3.0f + 1.0f * dtSec;  // level nyata bergerak pelan; gate 4..15 cm
    if (gate < 4.0f) gate = 4.0f;
    if (gate > 15.0f) gate = 15.0f;
    for (int i = 0; i < valid; i++) {
      if (fabsf(samples[i] - stableDistanceCm) <= gate) selected[selectedCount++] = samples[i];
    }
    if (selectedCount < MIN_VALID_SAMPLES || selectedCount * 5 < valid * 2) {
      selectedCount = 0;  // gate terlalu sempit / level memang berubah: pakai jalur global
    }
  }

  if (selectedCount == 0) {
    float threshold = sigma * 4.0f;
    if (threshold < 2.0f) threshold = 2.0f;
    for (int pass = 0; pass < 2 && selectedCount == 0; pass++) {
      for (int i = 0; i < valid; i++) {
        if (fabsf(samples[i] - median) <= threshold) selected[selectedCount++] = samples[i];
      }
      if (selectedCount < MIN_VALID_SAMPLES || selectedCount * 2 < valid) {
        selectedCount = 0;
        threshold *= 2.0f;  // gelombang besar: longgarkan daripada membuang semua data
      }
    }
    if (selectedCount == 0) {
      // Jalan terakhir: pakai median apa adanya (burst tetap informatif, quality akan jelek).
      selected[0] = median;
      selectedCount = 1;
    }
  }

  float mean = 0.0f;
  for (int i = 0; i < selectedCount; i++) mean += selected[i];
  mean /= (float)selectedCount;

  float variance = 0.0f;
  for (int i = 0; i < selectedCount; i++) {
    float diff = selected[i] - mean;
    variance += diff * diff;
  }
  variance /= (float)selectedCount;

  m.valid = true;
  m.candidateDistanceCm = mean;
  m.spreadCm = sqrtf(variance);
  m.inlierSamples = selectedCount;
  m.rejectedSamples += (valid - selectedCount);
  diagRejectedSamples += (uint32_t)m.rejectedSamples;

  // Skor kualitas: rasio sampel valid, rasio inlier, dan sebaran (gelombang).
  float validRatio = (float)valid / (float)PINGS_PER_BURST;
  float inlierRatio = (float)selectedCount / (float)PINGS_PER_BURST;
  float score = 100.0f;
  score -= (1.0f - validRatio) * 40.0f;
  score -= (1.0f - inlierRatio) * 20.0f;
  if (m.spreadCm > 0.7f) {
    float penalty = (m.spreadCm - 0.7f) * 10.0f;
    if (penalty > 25.0f) penalty = 25.0f;
    score -= penalty;
  }
  if (score < 0.0f) score = 0.0f;
  if (score > 100.0f) score = 100.0f;
  m.qualityScore = (int)(score + 0.5f);
  m.quality = (m.qualityScore >= 85) ? "excellent"
              : (m.qualityScore >= 65) ? "good"
              : (m.qualityScore >= 40) ? "degraded"
                                       : "poor";
  return m;
}

// Self-test detail: 15 ping satu-satu dicatat (untuk diagnosa kabel/kondensasi).
static void sensorSelfTest() {
  LOGI("SENS", "=== Sensor self-test: 15 ping detail ===");
  int ok = 0;
  float sum = 0.0f;
  float minD = NAN;
  float maxD = NAN;
  for (int i = 0; i < 15; i++) {
    float d = NAN;
    bool good = pingOnce(d);
    if (good) {
      ok++;
      sum += d;
      if (isnan(minD) || d < minD) minD = d;
      if (isnan(maxD) || d > maxD) maxD = d;
      LOGD("SENS", "  ping #%02d OK %.2f cm", i + 1, d);
    } else {
      LOGD("SENS", "  ping #%02d TIMEOUT/invalid", i + 1);
    }
    delay(PING_INTERVAL_MS);
  }
  if (ok > 0) {
    LOGI("SENS", "Self-test selesai: %d/15 OK, rata-rata %.2f cm, rentang %.2f..%.2f cm, stabil-sekarang=%s",
         ok, sum / ok, minD, maxD,
         hasStableDistance ? String(stableDistanceCm, 1).c_str() : "-");
  } else {
    LOGW("SENS", "Self-test GAGAL total: 0/15 echo. Cek VCC/TRIG/ECHO/GND dan divider ECHO.");
  }
}

// Estimator: terima kandidat bila masuk akal secara fisis; lonjakan besar harus
// terkonfirmasi 3 burst berurutan (mengabaikan serangga lewat / toren tersenggol,
// tapi tetap bisa mengikuti bila sensor memang bergeser permanen).
static bool updateStableEstimate(Measurement &m, unsigned long nowMs, float dtSec) {
  if (!m.valid) return hasStableDistance;

  if (!hasStableDistance) {
    stableDistanceCm = m.candidateDistanceCm;
    hasStableDistance = true;
    hasPendingDistance = false;
    pendingConfirmations = 0;
    lastGoodMs = nowMs;
    return true;
  }

  float diff = m.candidateDistanceCm - stableDistanceCm;
  float maxPhysicalChange = 1.0f * dtSec;  // maks ~1 cm/detik perubahan muka air rumah tangga
  if (maxPhysicalChange < 5.0f) maxPhysicalChange = 5.0f;

  if (fabsf(diff) <= maxPhysicalChange) {
    float alpha = (m.qualityScore >= 85) ? 0.75f : (m.qualityScore >= 65) ? 0.60f
                  : (m.qualityScore >= 40) ? 0.45f
                                            : 0.30f;
    stableDistanceCm += alpha * diff;
    hasPendingDistance = false;
    pendingConfirmations = 0;
    lastGoodMs = nowMs;
    return true;
  }

  // Lonjakan mustahil untuk satu interval: tahan sampai terkonfirmasi.
  if (hasPendingDistance && fabsf(m.candidateDistanceCm - pendingDistanceCm) <= 3.0f) {
    pendingConfirmations++;
  } else {
    pendingDistanceCm = m.candidateDistanceCm;
    hasPendingDistance = true;
    pendingConfirmations = 1;
  }
  diagStepRejections++;

  if (pendingConfirmations >= 3) {
    stableDistanceCm = m.candidateDistanceCm;
    hasPendingDistance = false;
    pendingConfirmations = 0;
    diagSuspectedShifts++;
    m.suspectShiftAccepted = true;
    lastGoodMs = nowMs;
    return true;
  }

  m.stepRejected = true;
  m.quality = "jump-unconfirmed";
  return false;
}

static float levelPercentForDistance(float distanceCm) {
  if (distanceCm >= calPoints[0].distanceCm) {
    return calPoints[0].levelPercent;
  }
  for (int i = 1; i < calPointCount; i++) {
    if (distanceCm >= calPoints[i].distanceCm) {
      float d0 = calPoints[i - 1].distanceCm;
      float d1 = calPoints[i].distanceCm;
      float p0 = calPoints[i - 1].levelPercent;
      float p1 = calPoints[i].levelPercent;
      if (fabsf(d0 - d1) < 0.001f) return p1;
      float t = (d0 - distanceCm) / (d0 - d1);
      return p0 + (p1 - p0) * t;
    }
  }
  return calPoints[calPointCount - 1].levelPercent;
}

static float clampPercent(float v) {
  if (v < 0.0f) return 0.0f;
  if (v > 100.0f) return 100.0f;
  return v;
}

// ------------------------- GitHub OTA -------------------------
// Polling releases/latest milik repo publik yang diatur di NVS (portal setup).
// Bila tag inverted > FIRMWARE_VERSION, asset "firmware.bin" diunduh HTTPS
// lalu ditulis ke partisi OTA lewat Update, kemudian ESP32 restart.

static bool extractJsonStringAfterKey(const String &json, const String &key, int startPos, String &out) {
  int idx = json.indexOf(key, startPos);
  if (idx < 0) return false;
  int colon = json.indexOf(':', idx + (int)key.length());
  if (colon < 0) return false;
  int q1 = json.indexOf('"', colon + 1);
  if (q1 < 0) return false;
  int q2 = json.indexOf('"', q1 + 1);
  if (q2 < 0) return false;
  out = json.substring(q1 + 1, q2);
  return out.length() > 0;
}

static bool parseVersion(const String &input, int version[3]) {
  String s = input;
  s.trim();
  if (s.startsWith("v") || s.startsWith("V")) s = s.substring(1);
  int dash = s.indexOf('-');
  if (dash > 0) s = s.substring(0, dash);
  int plus = s.indexOf('+');
  if (plus > 0) s = s.substring(0, plus);
  if (s.length() == 0 || !isDigit((unsigned char)s[0])) return false;

  int p1 = s.indexOf('.');
  if (p1 < 0) {
    version[0] = s.toInt();
    version[1] = 0;
    version[2] = 0;
    return true;
  }
  int p2 = s.indexOf('.', p1 + 1);
  version[0] = s.substring(0, p1).toInt();
  version[1] = (p2 < 0) ? s.substring(p1 + 1).toInt() : s.substring(p1 + 1, p2).toInt();
  version[2] = (p2 < 0) ? 0 : s.substring(p2 + 1).toInt();
  return true;
}

static int compareVersions(const int a[3], const int b[3]) {
  for (int i = 0; i < 3; i++) {
    if (a[i] != b[i]) return (a[i] > b[i]) ? 1 : -1;
  }
  return 0;
}

static bool downloadAndApplyUpdate(const String &url, int expectedSize) {
  LOGI("OTA", "Mengunduh firmware dari GitHub Releases...");
  otaDownloadClient.useBuiltinCACertBundle();  // verifikasi CA GitHub (Mozilla bundle ESP32)
  HTTPClient http;
  http.setUserAgent(String(DEVICE_ID) + "/" + FIRMWARE_VERSION);
  http.setTimeout(15000);
  http.setFollowRedirects(HTTPC_STRICT_FOLLOW_REDIRECTS);
  if (!http.begin(otaDownloadClient, url)) {
    LOGW("OTA", "HTTP begin gagal untuk URL unduhan.");
    return false;
  }

  int code = http.GET();
  if (code != HTTP_CODE_OK) {
    LOGW("OTA", "Unduhan gagal HTTP %d", code);
    http.end();
    return false;
  }

  int contentLen = http.getSize();
  if (contentLen > 0) expectedSize = contentLen;
  if (expectedSize <= 0) {
    LOGW("OTA", "Ukuran firmware tidak diketahui (content-length & asset size kosong).");
    http.end();
    return false;
  }

  LOGI("OTA", "Ukuran firmware %d byte; menulis ke partisi OTA...", expectedSize);
  if (!Update.begin((size_t)expectedSize)) {
    LOGW("OTA", "Update.begin gagal: %s", Update.errorString());
    http.end();
    return false;
  }

  WiFiClient *stream = http.getStreamPtr();
  if (!stream) {
    LOGW("OTA", "Stream HTTP tidak tersedia.");
    Update.abort();
    http.end();
    return false;
  }

  char buffer[1024];
  size_t written = 0;
  size_t target = (size_t)expectedSize;
  size_t nextLogAt = 256 * 1024;
  int idleChecks = 0;
  bool writeFailed = false;

  while (written < target) {
    int available = (int)stream->available();
    if (available <= 0) {
      delay(10);
      esp_task_wdt_reset();  // unduhan OTA bisa berjalan lama: beri makan watchdog
      if (++idleChecks > 500) break;  // ~5 detik tanpa data: anggap putus
      continue;
    }
    idleChecks = 0;
    size_t want = sizeof(buffer);
    if ((size_t)available < want) want = (size_t)available;
    if (want > target - written) want = target - written;

    int r = (int)stream->readBytes(buffer, want);
    if (r <= 0) {
      delay(10);
      esp_task_wdt_reset();
      continue;
    }
    if (Update.write((uint8_t *)buffer, (size_t)r) != (size_t)r) {
      LOGW("OTA", "Update.write gagal pada %u byte", (unsigned)written);
      writeFailed = true;
      break;
    }
    written += (size_t)r;
    esp_task_wdt_reset();
    if (written >= nextLogAt || written == target) {
      LOGI("OTA", "Progres %u%% (%u/%d byte)", (unsigned)((written * 100) / target),
           (unsigned)written, expectedSize);
      nextLogAt += 256 * 1024;
    }
  }
  http.end();

  if (writeFailed || written != target) {
    LOGW("OTA", "Unduhan tidak lengkap (%u/%d byte), partisi OTA dibatalkan.", (unsigned)written, expectedSize);
    Update.abort();
    return false;
  }

  if (!Update.end(true)) {
    LOGW("OTA", "Update.end gagal: %s", Update.errorString());
    return false;
  }

  LOGI("OTA", "Firmware baru tertulis utuh. Restart ke versi baru...");
  delay(500);
  ESP.restart();
  return true;
}

static void checkGithubOta() {
  if (isPlaceholder(cfg.githubOwner) || isPlaceholder(cfg.githubRepo)) {
    LOGD("OTA", "Lewati: owner/repo GitHub belum diatur di NVS.");
    return;
  }
  if (ESP.getMaxAllocHeap() < 30000) {
    LOGW("OTA", "Lewati cek OTA: heap kontigu hanya %u B (<30 KB).", (unsigned)ESP.getMaxAllocHeap());
    return;
  }

  String url = "https://api.github.com/repos/" + cfg.githubOwner + "/" + cfg.githubRepo + "/releases/latest";
  LOGI("OTA", "Memeriksa %s/releases/latest (versi sekarang %s)...", url.c_str(), FIRMWARE_VERSION);

  otaApiClient.useBuiltinCACertBundle();  // verifikasi CA GitHub (Mozilla bundle ESP32)
  HTTPClient http;
  http.setUserAgent(String(DEVICE_ID) + "/" + FIRMWARE_VERSION);
  http.setTimeout(15000);
  http.addHeader("Accept", "application/vnd.github+json");
  if (!http.begin(otaApiClient, url)) {
    LOGW("OTA", "HTTP begin gagal saat memeriksa rilis terbaru.");
    return;
  }

  int code = http.GET();
  if (code != HTTP_CODE_OK) {
    LOGW("OTA", "Pemeriksaan rilis gagal HTTP %d", code);
    http.end();
    return;
  }

  String json = http.getString();
  http.end();
  LOGD("OTA", "Respons GitHub %u byte.", (unsigned)json.length());
  if (json.length() == 0 || json.length() > 65536) {
    LOGW("OTA", "Respons GitHub kosong/terlalu besar (%u byte).", (unsigned)json.length());
    return;
  }

  String tag;
  if (!extractJsonStringAfterKey(json, "\"tag_name\"", 0, tag)) {
    LOGW("OTA", "Field tag_name tidak ditemukan di respons GitHub.");
    return;
  }

  int assetPos = json.indexOf("firmware.bin");
  if (assetPos < 0) {
    LOGW("OTA", "Asset firmware.bin tidak ada di rilis %s.", tag.c_str());
    return;
  }

  String downloadUrl;
  if (!extractJsonStringAfterKey(json, "\"browser_download_url\"", assetPos, downloadUrl)) {
    LOGW("OTA", "browser_download_url firmware.bin tidak ditemukan.");
    return;
  }

  int assetSize = 0;
  int sizePos = json.indexOf("\"size\"", assetPos);
  if (sizePos >= 0) {
    int colon = json.indexOf(':', sizePos);
    if (colon >= 0) assetSize = json.substring(colon + 1).toInt();
  }

  int latest[3] = {0, 0, 0};
  int current[3] = {0, 0, 0};
  if (!parseVersion(tag, latest) || !parseVersion(FIRMWARE_VERSION, current)) {
    LOGW("OTA", "Format versi tidak dikenali (tag=%s, berjalan=%s).", tag.c_str(), FIRMWARE_VERSION);
    return;
  }

  if (compareVersions(latest, current) <= 0) {
    LOGI("OTA", "Sudah versi terbaru (rilis %s, berjalan %s).", tag.c_str(), FIRMWARE_VERSION);
    return;
  }

  LOGW("OTA", "Update tersedia: %s -> %s (%d byte). Mengunduh...", FIRMWARE_VERSION, tag.c_str(), assetSize);
  if (mqtt.connected()) {
    mqtt.disconnect();
    delay(250);
  }
  if (!downloadAndApplyUpdate(downloadUrl, assetSize)) {
    LOGW("OTA", "OTA gagal; firmware lama tetap berjalan dan MQTT akan disambung ulang.");
  }
}

// Perintah MQTT diterima di "<prefix>/cmd", payload berisi "ota" memicu cek sekarang.
static String commandTopic() { return mqttPrefixTopic("cmd"); }

static void onMqttCommand(char *topic, byte *payload, unsigned int length) {
  String msg;
  msg.reserve(length + 1);
  for (unsigned int i = 0; i < length; i++) msg += (char)payload[i];
  LOGI("MQTT", "RX %s: %s", topic, msg.c_str());
  if (msg.indexOf("ota") >= 0) {
    otaRequested = true;
    LOGI("OTA", "Cek update GitHub diminta lewat MQTT.");
    return;
  }
  // Perintah teks lain (ping / wifi status / mqtt status / sensor / tank / cal /
  // time / status) dijalankan oleh shell yang sama dengan serial USB.
  char buf[128];
  snprintf(buf, sizeof(buf), "%s", msg.c_str());
  handleSerialCommand(buf);
}

// ------------------------- MQTT -------------------------

#ifndef ENV_DEV
static bool connectMqttOnce() {
  if (isPlaceholder(cfg.mqttHost)) {
    LOGW("MQTT", "Host broker belum diisi (isi lewat hotspot setup).");
    return false;
  }

  uint64_t mac = ESP.getEfuseMac();
  String clientId = String(DEVICE_ID) + "-" + String((uint32_t)(mac & 0xFFFFFFFFULL), HEX);
  LOGI("MQTT", "Menghubungkan ke %s:%d sebagai %s (TLS=%s)...",
       cfg.mqttHost.c_str(), cfg.mqttPort, clientId.c_str(), cfg.useTls() ? "ya" : "tidak");

  const String statusTopic = mqttPrefixTopic("status");
  bool ok = mqtt.connect(clientId.c_str(), cfg.mqttUser.c_str(), cfg.mqttPassword.c_str(),
                         statusTopic.c_str(), 1, true, "offline");
  if (ok) {
    diagMqttConnects++;
    mqtt.publish(statusTopic.c_str(), "online", true);
    LOGI("MQTT", "Terhubung. Subscribe %s (perintah), publish level ke %s, log ke %s, status(LWT) ke %s.",
         commandTopic().c_str(), cfg.mqttTopic.c_str(), mqttPrefixTopic("log").c_str(), statusTopic.c_str());
    if (!mqtt.subscribe(commandTopic().c_str())) {
      LOGW("MQTT", "Subscribe topik perintah gagal (state=%d).", mqtt.state());
    }
    flushBootLogsToMqtt();
  } else {
    diagMqttFailures++;
    LOGW("MQTT", "Gagal terhubung (state=%d; -4=timeout,-3=putus,-2=gagal,-1=disconnect,1=protocol,2=id,3=broker,4=auth,5=notauth). Akan dicoba lagi berkala.",
         mqtt.state());
  }
  return ok;
}
#endif  // !ENV_DEV (dev lokal tanpa MQTT)

static void publishLevel() {
  unsigned long prevBurstMs = lastBurstMs;
  Measurement m = measureBurst();
  unsigned long burstEndMs = millis();
  float dtSec = (prevBurstMs == 0) ? 6.0f : (float)(burstEndMs - prevBurstMs) / 1000.0f;
  lastBurstMs = burstEndMs;

  // Adaptif: muka air bergerak cepat -> publish 1 dtk, stabil -> 2 dtk.
  const float prevStableCm = stableDistanceCm;
  const bool movingFast = m.valid && hasStableDistance &&
                          fabsf(m.candidateDistanceCm - prevStableCm) > 3.0f;
  publishIntervalMs = movingFast ? 1000UL : PUBLISH_INTERVAL_MS;

  // Freeze detector: kandidat hampir identik (& sebaran ~0) terlalu lama.
  if (m.valid) {
    if (hasPrevCandidate && fabsf(m.candidateDistanceCm - prevCandidateCm) < 0.05f &&
        m.spreadCm < 0.05f) {
      freezeCandidates++;
      if (freezeCandidates == 60) {
        LOGW("SENS", "Sensor diduga frozen: kandidat sama %.2f cm selama 60 burst (~5 menit).",
             m.candidateDistanceCm);
      }
    } else {
      freezeCandidates = 0;
    }
    prevCandidateCm = m.candidateDistanceCm;
    hasPrevCandidate = true;
  }

  bool fresh = updateStableEstimate(m, burstEndMs, dtSec);
  const bool currentValid = m.valid && !m.stepRejected;
  const bool stale = hasStableDistance && (!currentValid || (burstEndMs - lastGoodMs > 60000UL));

  if (!m.valid) {
    if (consecutiveInvalidBursts == 1 || (consecutiveInvalidBursts % 12) == 0) {
      LOGW("SENS", "HC-SR04 no-echo: valid=%d/%d beruntun invalid=%lu (cek kabel TRIG/ECHO, kondensasi, toren kosong)",
           m.validSamples, m.totalSamples, (unsigned long)consecutiveInvalidBursts);
    }
  } else if (m.stepRejected) {
    LOGW("SENS", "Lonjakan ditahan estimator: kandidat=%.1f cm vs stabil=%.1f cm (konfirmasi %d/3, spread=%.2f cm)",
         m.candidateDistanceCm, stableDistanceCm, pendingConfirmations, m.spreadCm);
  } else if (m.suspectShiftAccepted) {
    LOGW("SENS", "Pergeseran permanen diterima setelah 3x konfirmasi: jarak stabil=%.1f cm (cek dudukan sensor/kalibrasi)",
         stableDistanceCm);
  }

  LOGD("SENS", "burst valid=%d/%d inlier=%d rejected=%d kandidat=%.1fcm stabil=%s spread=%.2fcm quality=%s(%d) segar=%s",
       m.validSamples, m.totalSamples, m.inlierSamples, m.rejectedSamples,
       m.valid ? m.candidateDistanceCm : NAN,
       hasStableDistance ? String(stableDistanceCm, 1).c_str() : "-",
       m.valid ? m.spreadCm : NAN, m.quality, m.qualityScore, fresh ? "ya" : "tidak");

  // Klasifikasi pandangan sensor. Burst kandidat valid selalu dalam rentang
  // toren karena pingOnce sudah tergate; burst invalid di-probe mentah:
  // target melebihi dasar toren = "di-luar" (bukan air), tanpa pantulan =
  // "no-echo". Level/tinggi/volume hanya dihitung saat pandangan "air".
  const char *sensorView = "air";
  float probeCm = NAN;
  if (!m.valid) {
    probeCm = probeRawDistanceCm();
    if (isnan(probeCm)) {
      sensorView = (!hasStableDistance && consecutiveInvalidBursts < 3) ? "menunggu" : "no-echo";
    } else if (probeCm > calPoints[0].distanceCm + GATE_ABOVE_EMPTY_CM) {
      sensorView = "di-luar";
    } else {
      sensorView = "no-echo";
    }
  } else if (hasStableDistance &&
             stableDistanceCm < calPoints[calPointCount - 1].distanceCm - ABOVE_FULL_MARGIN_CM) {
    // Target jauh lebih dekat dari garis penuh: permukaan di atas titik
    // penuh (toren luber) atau ada objek asing di depan sensor (gelas,
    // tangan, dinding dekat). Tetap diukur, tetapi ditandai jujur —
    // bukan diam-diam ditampilkan sebagai 100% penuh.
    sensorView = "di-atas-penuh";
  }
  const bool countingWater = (strcmp(sensorView, "air") == 0 || strcmp(sensorView, "di-atas-penuh") == 0);
  {
    static const char *lastSensorView = "";
    if (strcmp(sensorView, lastSensorView) != 0) {
      if (strcmp(sensorView, "di-atas-penuh") == 0) {
        LOGW("SENS", "Jarak %.1f cm di atas titik penuh %.0f cm — cek posisi sensor / objek di depan muka sensor.",
             stableDistanceCm, (double)calPoints[calPointCount - 1].distanceCm);
      } else if (countingWater) {
        LOGI("SENS", "Sensor menghadap air — menghitung level.");
      } else if (strcmp(sensorView, "di-luar") == 0) {
        LOGW("SENS", "Sensor TIDAK menghadap air: target %.1f cm melebihi dasar toren %.0f cm. Level tidak dihitung.",
             probeCm, (double)calPoints[0].distanceCm);
      } else if (strcmp(sensorView, "no-echo") == 0) {
        LOGW("SENS", "Sensor tidak menerima echo sama sekali. Level tidak dihitung.");
      }
      lastSensorView = sensorView;
    }
  }

  char levelBuf[20] = "null";
  char distBuf[20] = "null";
  char heightBuf[20] = "null";
  char spreadBuf[20] = "null";
  char volBuf[20] = "null";
  char probeBuf[20] = "null";
  char vinBuf[20] = "null";
  char vbatBuf[20] = "null";
  float levelPct = NAN;
  const int vinMv = readVoltageMv(VIN_SENSE_PIN, VIN_DIVIDER_RATIO);
  const int vbatMv = readVoltageMv(VBAT_SENSE_PIN, VBAT_DIVIDER_RATIO);
  if (vinMv > 0) snprintf(vinBuf, sizeof(vinBuf), "%d", vinMv);
  if (vbatMv > 0) snprintf(vbatBuf, sizeof(vbatBuf), "%d", vbatMv);
  if (hasStableDistance && countingWater) {
    float level = clampPercent(levelPercentForDistance(stableDistanceCm));
    levelPct = level;
    float height = calPoints[0].distanceCm - stableDistanceCm;
    if (height < 0.0f) height = 0.0f;
    snprintf(levelBuf, sizeof(levelBuf), "%.1f", level);
    snprintf(distBuf, sizeof(distBuf), "%.1f", stableDistanceCm);
    snprintf(heightBuf, sizeof(heightBuf), "%.1f", height);
    float tableLiters = volumeForDistance(stableDistanceCm);
    if (!isnan(tableLiters)) {
      snprintf(volBuf, sizeof(volBuf), "%.3f", tableLiters);
    } else if (cfg.tankCapacityLiters > 0.0f) {
      snprintf(volBuf, sizeof(volBuf), "%.3f", (level / 100.0f) * cfg.tankCapacityLiters);
    }
  }

  const char *levelState = "tidak-ada-data";
  if (hasStableDistance) {
    levelState = (levelPct < 15.0f)    ? "kritis"
                 : (levelPct < 30.0f)  ? "rendah"
                 : (levelPct < 85.0f)  ? "normal"
                 : (levelPct < 95.0f)  ? "hampir-penuh"
                                       : "penuh";
  }
  if (!countingWater) levelState = sensorView;
  const char *sensorHealth =
      (!m.valid && consecutiveInvalidBursts >= 3) ? "no-echo"
      : stale                                      ? "stale"
      : m.stepRejected                             ? "jump-unconfirmed"
                                                   : m.quality;
  time_t nowEpoch = time(nullptr);
  unsigned long epochSec =
      (ntpSynced && nowEpoch > 1700000000) ? (unsigned long)nowEpoch : 0UL;
  if (m.valid) {
    snprintf(spreadBuf, sizeof(spreadBuf), "%.2f", m.spreadCm);
  }
  if (!isnan(probeCm)) snprintf(probeBuf, sizeof(probeBuf), "%.1f", probeCm);

  // Payload ramping (hemat bandwidth/biaya broker): counter diagnostik lengkap
  // tetap tersedia lewat /api/status dan log serial, tidak di setiap publish.
  char payload[768];
  snprintf(payload, sizeof(payload),
           "{\"device\":\"%s\",\"firmwareVersion\":\"%s\",\"env\":\"%s\","
           "\"valid\":%s,\"stale\":%s,\"quality\":\"%s\",\"qualityScore\":%d,"
           "\"levelPercent\":%s,\"levelState\":\"%s\",\"sensorHealth\":\"%s\",\"sensorView\":\"%s\",\"probeCm\":%s,"
           "\"distanceCm\":%s,"
           "\"waterHeightCm\":%s,\"spreadCm\":%s,\"volumeLiter\":%s,\"tankCapacityLiters\":%.3f,"
           "\"validSamples\":%d,\"totalSamples\":%d,"
           "\"tempC\":%.1f,"
           "\"sensorEmptyCm\":%.0f,\"sensorFullCm\":%.0f,"
           "\"vinMv\":%s,\"vbatMv\":%s,\"chipTempC\":%.1f,"
           "\"epochSec\":%lu,\"ntpSynced\":%s,"
           "\"bootCount\":%lu,\"resetReason\":\"%s\",\"brownoutCount\":%lu,\"wdtCount\":%lu,\"panicCount\":%lu,"
           "\"rssi\":%d,\"heapFree\":%lu,\"uptimeMs\":%lu}",
           DEVICE_ID, FIRMWARE_VERSION, APP_ENV,
           currentValid ? "true" : "false", stale ? "true" : "false",
           m.quality, m.qualityScore,
           levelBuf, levelState, sensorHealth, sensorView, probeBuf,
           distBuf, heightBuf, spreadBuf, volBuf,
           (double)cfg.tankCapacityLiters,
           m.validSamples, m.totalSamples,
           (double)AIR_TEMP_CELSIUS,
           (double)calPoints[0].distanceCm,
           (double)calPoints[calPointCount - 1].distanceCm,
           vinBuf, vbatBuf, (double)temperatureRead(),
           epochSec, ntpSynced ? "true" : "false",
           (unsigned long)diagBootCount, resetReasonToString(gResetReason),
           (unsigned long)diagBrownoutCount, (unsigned long)diagWdtCount,
           (unsigned long)diagPanicCount,
           (int)WiFi.RSSI(), (unsigned long)ESP.getFreeHeap(), (unsigned long)millis());
  updateCrashBlackbox("publish");
#ifdef ENV_DEV
  // Dev: pancarkan payload JSON via serial agar dashboard USB lokal bisa
  // menampilkan level asli tanpa MQTT (prefix PAYLOAD, diparse web).
  Serial.printf("PAYLOAD %s\n", payload);
#endif

  if (!mqtt.connected()) {
    LOGD("SENS", "Pengukuran selesai tapi MQTT belum terhubung; payload tidak dikirim.");
    return;
  }

#ifdef ENV_DEV
  const bool shouldPublish = true;  // dev: tiap burst terlihat untuk debugging
#else
  // Prod: publish saat berubah berarti / status berubah / heartbeat 60 dtk — atau selalu bila realtimeMode.
  const bool levelChanged = hasStableDistance &&
                            (!hasPublished || fabsf(levelPct - lastPublishedLevelPct) >= 0.5f ||
                             fabsf(stableDistanceCm - lastPublishedDistanceCm) >= 1.0f);
  const bool shouldPublish = !hasPublished || currentValid != lastPublishedValid ||
                             stale != lastPublishedStale || levelChanged || realtimeMode ||
                             (burstEndMs - lastPublishedMs >= 60000UL);
#endif
  if (!shouldPublish) {
    LOGD("MQTT", "Publish prod dilewati (hemat): level %.1f%% stabil, heartbeat 60 dtk.", levelPct);
    return;
  }

  if (mqtt.publish(cfg.mqttTopic.c_str(), payload, true)) {
    hasPublished = true;
    lastPublishedValid = currentValid;
    lastPublishedStale = stale;
    lastPublishedLevelPct = levelPct;
    lastPublishedDistanceCm = hasStableDistance ? stableDistanceCm : NAN;
    lastPublishedMs = millis();
    LOGD("MQTT", "Publish OK (%u byte) -> %s", (unsigned)strlen(payload), cfg.mqttTopic.c_str());
    if (currentValid) {
      digitalWrite(LED_PIN, HIGH);
      delay(80);
      digitalWrite(LED_PIN, LOW);
    }
  } else {
    diagPublishFailures++;
    LOGW("MQTT", "Publish GAGAL (state=%d) payload=%s", mqtt.state(), payload);
  }
}

// ------------------------- Setup & loop -------------------------

static unsigned long lastPublishMs = 0;
#ifndef ENV_DEV
static unsigned long lastMqttAttemptMs = 0;
static unsigned long mqttBackoffMs = 5000;  // backoff eksponensial reconnect prod: 5 dtk -> maks 300 dtk
#endif
static unsigned long lastWifiRetryMs = 0;
static unsigned long wifiDownSinceMs = 0;
static unsigned long lastDiagLogMs = 0;
static unsigned long gLoopStartMs = 0;
static uint32_t gLoopMaxMs = 0;
static uint32_t gWifiDisconnectCount = 0;

static void noteLoopDuration() {
  uint32_t d = (uint32_t)(millis() - gLoopStartMs);
  if (d > gLoopMaxMs) gLoopMaxMs = d;
}

static void logPeriodicDiagnostics() {
  LOGI("DIAG",
       "up=%lums heap=%uB minHeap=%uB maxAlloc=%uB flash=%uMB rssi=%d dBm loopMax=%lums logBuf=%d baris",
       (unsigned long)millis(), (unsigned)ESP.getFreeHeap(), (unsigned)ESP.getMinFreeHeap(),
       (unsigned)ESP.getMaxAllocHeap(), (unsigned)(ESP.getFlashChipSize() / (1024 * 1024)),
       (int)WiFi.RSSI(), (unsigned long)gLoopMaxMs, gLogRingCount);
  LOGI("DIAG",
       "sensor bursts=%lu invalid=%lu rejectedSamples=%lu stepRejections=%lu suspectedShifts=%lu consecInvalid=%lu stabil=%s lastGoodAge=%ss",
       (unsigned long)diagTotalBursts, (unsigned long)diagInvalidBursts,
       (unsigned long)diagRejectedSamples, (unsigned long)diagStepRejections,
       (unsigned long)diagSuspectedShifts, (unsigned long)consecutiveInvalidBursts,
       hasStableDistance ? String(stableDistanceCm, 1).c_str() : "-",
       lastGoodMs ? String((millis() - lastGoodMs) / 1000).c_str() : "-");
  gLoopMaxMs = 0;
}

static void onWiFiEvent(WiFiEvent_t event, WiFiEventInfo_t info) {
  if (event == ARDUINO_EVENT_WIFI_STA_GOT_IP) {
    LOGI("WIFI", "Event GOT_IP: IP=%s GW=%s RSSI=%d dBm CH=%ld",
         WiFi.localIP().toString().c_str(), WiFi.gatewayIP().toString().c_str(),
         WiFi.RSSI(), (long)WiFi.channel());
  } else if (event == ARDUINO_EVENT_WIFI_STA_LOST_IP) {
    LOGW("WIFI", "Event LOST_IP: lease DHCP hilang.");
  } else if (event == ARDUINO_EVENT_WIFI_STA_DISCONNECTED) {
    gWifiDisconnectCount++;
    LOGW("WIFI", "Event DISCONNECTED reason=%u (total disconnect=%lu)",
         (unsigned)info.wifi_sta_disconnected.reason, (unsigned long)gWifiDisconnectCount);
  }
}

static bool ntpRequested = false;

static void updateNtpSync() {
  if (WiFi.status() != WL_CONNECTED) return;
  if (!ntpRequested) {
    configTime(7 * 3600, 0, "pool.ntp.org", "time.google.com");  // WIB UTC+7 default
    ntpRequested = true;
    LOGI("TIME", "Sinkronisasi NTP diminta (pool.ntp.org, UTC+7)...");
  }
  if (!ntpSynced) {
    struct tm ti;
    if (getLocalTime(&ti, 0) && ti.tm_year >= 120) {
      ntpSynced = true;
      char buf[40];
      strftime(buf, sizeof(buf), "%Y-%m-%d %H:%M:%S", &ti);
      LOGI("TIME", "NTP tersinkron: %s (epoch %lu)", buf, (unsigned long)time(nullptr));
    }
  }
}

static void logLocalTime() {
  if (!ntpSynced) {
    LOGW("TIME", "Waktu lokal belum tersinkron (NTP belum dapat jawaban).");
    return;
  }
  time_t t = time(nullptr);
  struct tm ti;
  localtime_r(&t, &ti);
  char buf[48];
  strftime(buf, sizeof(buf), "%Y-%m-%d %H:%M:%S", &ti);
  LOGI("TIME", "Waktu lokal %s (epoch %lu)", buf, (unsigned long)t);
}

// Serial command shell: ketik di Serial Monitor (115200) lalu Enter.
// Perintah: help | status | sensor | ota | ping <teks> | loglevel ERROR|WARN|INFO|DEBUG | restart
static char gLastSerialCmd[48] = "-";
static char gSerialBuf[128];
static size_t gSerialLen = 0;

static void handleSerialCommand(char *line) {
  while (*line == ' ' || *line == '\t') line++;
  size_t n = strlen(line);
  while (n > 0 && (line[n - 1] == ' ' || line[n - 1] == '\t' || line[n - 1] == '\r')) line[--n] = '\0';
  if (n == 0) return;

  strncpy(gLastSerialCmd, line, sizeof(gLastSerialCmd) - 1);
  gLastSerialCmd[sizeof(gLastSerialCmd) - 1] = '\0';
  updateCrashBlackbox(gLastSerialCmd);
  LOGI("CMD", "Perintah serial diterima: %s", line);

  if (strcmp(line, "help") == 0) {
    LOGI("CMD", "Perintah: help | status | wifi [scan|status] | mqtt [status] | power/listrik | time | sensor [test] | tank [liter|auto <diameterCm>|reset] | cal [show|empty [cm]|full [cm]|reset] | volcal [start <liter>|add|done [full]|show|reset] | ota | ping [teks] | loglevel ERROR|WARN|INFO|DEBUG | realtime [on|off] | restart");
  } else if (strcmp(line, "status") == 0) {
    logPeriodicDiagnostics();
    LOGI("CMD", "WiFi: %s ssid='%s' ip=%s rssi=%d | MQTT: %s %s:%d topik=%s state=%d | "
                "OTA: %s/%s versi=%s | level stabil=%s %s",
         WiFi.status() == WL_CONNECTED ? "terhubung" : "PUTUS",
         WiFi.SSID().c_str(), WiFi.localIP().toString().c_str(), (int)WiFi.RSSI(),
         mqtt.connected() ? "terhubung" : "putus", cfg.mqttHost.c_str(), cfg.mqttPort,
         cfg.mqttTopic.c_str(), mqtt.state(),
         cfg.githubOwner.c_str(), cfg.githubRepo.c_str(), FIRMWARE_VERSION,
         hasStableDistance ? String(stableDistanceCm, 1).c_str() : "-",
         hasStableDistance ? String(clampPercent(levelPercentForDistance(stableDistanceCm)), 1).c_str() : "-");
  } else if (strcmp(line, "wifi scan") == 0) {
    LOGI("WIFI", "Memindai jaringan WiFi di sekitar (STA sesaat terganggu)...");
    int found = WiFi.scanNetworks();
    for (int i = 0; i < found; i++) {
      LOGI("WIFI", "  #%d '%s' RSSI=%d dBm CH=%ld terbuka=%s", i + 1, WiFi.SSID(i).c_str(),
           (int)WiFi.RSSI(i), (long)WiFi.channel(i),
           WiFi.encryptionType(i) == WIFI_AUTH_OPEN ? "ya" : "tidak");
    }
    LOGI("WIFI", "Scan selesai: %d jaringan. SSID tersimpan: %s", found,
         isPlaceholder(cfg.wifiSsid) ? "(belum ada)" : cfg.wifiSsid.c_str());
    WiFi.scanDelete();
  } else if (strcmp(line, "wifi") == 0 || strcmp(line, "wifi status") == 0) {
    if (WiFi.status() == WL_CONNECTED) {
      LOGI("WIFI",
           "Status WiFi: terhubung ssid='%s' ip=%s gw=%s mask=%s RSSI=%d dBm CH=%ld MAC=%s disconnects=%lu",
           WiFi.SSID().c_str(), WiFi.localIP().toString().c_str(), WiFi.gatewayIP().toString().c_str(),
           WiFi.subnetMask().toString().c_str(), (int)WiFi.RSSI(), (long)WiFi.channel(),
           WiFi.macAddress().c_str(), (unsigned long)gWifiDisconnectCount);
    } else {
      LOGW("WIFI", "Status WiFi: PUTUS (status=%d disconnects=%lu) ssid-tersimpan=%s",
           (int)WiFi.status(), (unsigned long)gWifiDisconnectCount,
           isPlaceholder(cfg.wifiSsid) ? "(belum ada)" : cfg.wifiSsid.c_str());
    }
  } else if (strcmp(line, "mqtt") == 0 || strcmp(line, "mqtt status") == 0) {
    LOGI("MQTT",
         "Status MQTT: %s broker=%s:%d TLS=%s topikLevel=%s topikLog=%s topikCmd=%s topikStatus=%s state=%d connects=%lu failures=%lu publishFailures=%lu",
         mqtt.connected() ? "terhubung" : "putus", cfg.mqttHost.c_str(), cfg.mqttPort,
         cfg.useTls() ? "ya" : "tidak", cfg.mqttTopic.c_str(), mqttPrefixTopic("log").c_str(),
         commandTopic().c_str(), mqttPrefixTopic("status").c_str(), mqtt.state(),
         (unsigned long)diagMqttConnects, (unsigned long)diagMqttFailures,
         (unsigned long)diagPublishFailures);
  } else if (strcmp(line, "power") == 0 || strcmp(line, "listrik") == 0) {
    int vin = readVoltageMv(VIN_SENSE_PIN, VIN_DIVIDER_RATIO);
    int vbat = readVoltageMv(VBAT_SENSE_PIN, VBAT_DIVIDER_RATIO);
    char vinBuf[32] = "tidak dipasang";
    char vbatBuf[32] = "tidak dipasang";
    if (vin > 0) snprintf(vinBuf, sizeof(vinBuf), "%.2f V (%d mV)", vin / 1000.0, vin);
    if (vbat > 0) snprintf(vbatBuf, sizeof(vbatBuf), "%.2f V (%d mV)", vbat / 1000.0, vbat);
    LOGI("PWR",
         "Kelistrikan: input=%s baterai=%s suhu-chip=%.1fC heap=%uB reset=%s boot#%lu brownout=%lu wdt=%lu panic=%lu",
         vinBuf, vbatBuf, (double)temperatureRead(), (unsigned)ESP.getFreeHeap(),
         resetReasonToString(gResetReason), (unsigned long)diagBootCount,
         (unsigned long)diagBrownoutCount, (unsigned long)diagWdtCount,
         (unsigned long)diagPanicCount);
  } else if (strcmp(line, "time") == 0) {
    updateNtpSync();
    logLocalTime();
  } else if (strcmp(line, "volcal") == 0 || strncmp(line, "volcal ", 7) == 0) {
    const char *arg = line + 6;
    while (*arg == ' ') arg++;
    if (*arg == '\0' || strcmp(arg, "show") == 0) {
      LOGI("VOL", "Kalibrasi tuang: aktif=%s ember=%.0f L ditambahkan=%.0f L titik-tersimpan=%d",
           volCalActive ? "ya" : "tidak", volBucketLiters, volAddedLiters, volPointCount);
      for (int i = 0; i < volPointCount; i++) {
        LOGI("VOL", "  titik %d: jarak %.1f cm = %.0f liter", i + 1,
             volPoints[i].distanceCm, volPoints[i].liters);
      }
    } else if (strncmp(arg, "start", 5) == 0) {
      float bucket = 20.0f;
      float parsed = 0.0f;
      if (sscanf(arg, "start %f", &parsed) == 1) bucket = parsed;
      if (bucket < 1.0f || bucket > 200.0f) {
        LOGW("VOL", "Ukuran ember tidak valid (1..200 liter). Contoh: volcal start 20");
      } else if (!hasStableDistance) {
        LOGW("VOL", "Belum ada pengukuran stabil; jalankan 'sensor' dulu.");
      } else {
        volBucketLiters = bucket;
        volAddedLiters = 0.0f;
        volPoints[0] = {stableDistanceCm, 0.0f};
        volPointCount = 1;
        volCalActive = true;
        LOGI("VOL", "Kalibrasi tuang MULAI: titik 0 di jarak %.1f cm. Tuang %.0f L, tunggu tenang, kirim 'volcal add'. Ulangi, lalu 'volcal done'.",
             stableDistanceCm, bucket);
      }
    } else if (strcmp(arg, "add") == 0) {
      if (!volCalActive) {
        LOGW("VOL", "Kalibrasi belum mulai. Kirim 'volcal start <liter-ember>' dulu.");
      } else if (!hasStableDistance) {
        LOGW("VOL", "Belum ada pengukuran stabil; jalankan 'sensor' dulu.");
      } else if (volPointCount >= 16) {
        LOGW("VOL", "Tabel penuh (16 titik). Kirim 'volcal done' untuk menyimpan.");
      } else if (volPointCount > 0 && stableDistanceCm >= volPoints[volPointCount - 1].distanceCm) {
        LOGW("VOL", "Ditolak: jarak %.1f cm harus lebih kecil dari titik sebelumnya (%.1f cm). Tuang lagi sampai permukaan naik, lalu coba lagi.",
             stableDistanceCm, volPoints[volPointCount - 1].distanceCm);
      } else {
        volAddedLiters += volBucketLiters;
        volPoints[volPointCount] = {stableDistanceCm, volAddedLiters};
        volPointCount++;
        LOGI("VOL", "Titik %d dicatat: jarak %.1f cm = %.0f liter total. Tuang lagi lalu 'volcal add', atau 'volcal done'.",
             volPointCount, stableDistanceCm, volAddedLiters);
      }
    } else if (strncmp(arg, "done", 4) == 0) {
      if (volPointCount < 2) {
        LOGW("VOL", "Minimal 2 titik dulu (start + 1x add) sebelum done.");
      } else {
        bool markFull = strstr(arg, "full") != nullptr;
        if (markFull) cfg.tankCapacityLiters = volPoints[volPointCount - 1].liters;
        saveVolumeTable();
        if (markFull) saveConfig();
        volCalActive = false;
        LOGI("VOL", "Kalibrasi tuang SELESAI: %d titik s.d. %.0f liter pada jarak %.1f cm%s. Volume kini mengikuti tabel ini.",
             volPointCount, volPoints[volPointCount - 1].liters,
             volPoints[volPointCount - 1].distanceCm,
             markFull ? " (titik terakhir = penuh, kapasitas ikut diset)" : "");
      }
    } else if (strcmp(arg, "reset") == 0) {
      volPointCount = 0;
      volAddedLiters = 0.0f;
      volCalActive = false;
      saveVolumeTable();
      LOGI("VOL", "Tabel kalibrasi tuang dihapus dari NVS.");
    } else {
      LOGW("VOL", "Format: volcal [start <liter-ember>|add|done|done full|show|reset]");
    }
  } else if (strcmp(line, "tank") == 0 || strncmp(line, "tank ", 5) == 0) {
    if (strcmp(line, "tank") == 0) {
      LOGI("CMD", "Kapasitas toren: %s", cfg.tankCapacityLiters > 0 ? String(cfg.tankCapacityLiters, 0).c_str() : "(belum diatur; ketik: tank <liter>)");
    } else if (strcmp(line + 5, "reset") == 0) {
      cfg.tankCapacityLiters = 0.0f;
      saveConfig();
      LOGI("CMD", "Kapasitas toren di-reset (volume tidak diestimasi).");
    } else if (strncmp(line + 5, "auto ", 5) == 0) {
      float diameterCm = 0.0f;
      float usableHeightCm = calPoints[0].distanceCm - calPoints[calPointCount - 1].distanceCm;
      if (sscanf(line, "tank auto %f", &diameterCm) == 1 && diameterCm >= 30.0f &&
          diameterCm <= 300.0f && usableHeightCm > 2.0f) {
        float radiusCm = diameterCm / 2.0f;
        float liters = 3.14159265f * radiusCm * radiusCm * usableHeightCm / 1000.0f;
        cfg.tankCapacityLiters = liters;
        saveConfig();
        LOGI("CMD",
             "Kapasitas AUTO dari diameter %.0f cm x rentang kalibrasi %.0f cm = %.0f liter (estimasi silinder; bentuk toren asli agak mengerucut).",
             diameterCm, usableHeightCm, liters);
      } else {
        LOGW("CMD", "Format salah. Contoh: tank auto 90  (diameter toren dalam cm, 30..300)");
      }
    } else {
      float v = -1.0f;
      if (sscanf(line + 5, "%f", &v) == 1 && v >= 0.0f && v <= 100000.0f) {
        cfg.tankCapacityLiters = v;
        saveConfig();
        LOGI("CMD", "Kapasitas toren disimpan: %.0f liter (volume di payload = level%% x kapasitas).", v);
      } else {
        LOGW("CMD", "Format salah. Contoh: tank 1000 | tank reset");
      }
    }
  } else if (strcmp(line, "cal") == 0 || strncmp(line, "cal ", 4) == 0) {
    if (strcmp(line, "cal") == 0 || strcmp(line, "cal show") == 0) {
      for (int i = 0; i < calPointCount; i++) {
        LOGI("CAL", "Titik %d: jarak %.1f cm -> level %.1f%%", i + 1,
             calPoints[i].distanceCm, calPoints[i].levelPercent);
      }
    } else if ((strncmp(line, "cal empty", 9) == 0 && (line[9] == '\0' || line[9] == ' ')) ||
               (strncmp(line, "cal full", 8) == 0 && (line[8] == '\0' || line[8] == ' '))) {
      // Dua bentuk: tanpa angka = tangkap jarak stabil saat ini (toren dikuras/
      // diisi penuh dulu); dengan angka = jarak hasil meteran langsung, tanpa
      // perlu menguras/mengisi toren.
      const bool isEmpty = (strncmp(line, "cal empty", 9) == 0);
      const char *suffix = line + (isEmpty ? 9 : 8);
      float numericCm = -1.0f;
      const bool hasNumeric = (suffix[0] == ' ' && sscanf(suffix + 1, "%f", &numericCm) == 1);
      float targetCm;
      const char *source;
      if (hasNumeric) {
        targetCm = numericCm;
        source = "input manual";
      } else if (hasStableDistance) {
        targetCm = stableDistanceCm;
        source = "pengukuran";
      } else {
        targetCm = -1.0f;
        source = "";
      }
      if (targetCm < 0.0f) {
        LOGW("CAL", "Belum ada pengukuran stabil; jalankan 'sensor' dulu, atau isi angka cm langsung (cal empty <cm>).");
      } else if (isEmpty) {
        if (targetCm < 5.0f || targetCm > 400.0f) {
          LOGW("CAL", "Ditolak: jarak kosong harus 5..400 cm (diberikan %.1f cm).", targetCm);
        } else if (calPointCount >= 2 && targetCm <= calPoints[1].distanceCm + 2.0f) {
          LOGW("CAL", "Ditolak: jarak kosong harus > titik penuh + 2 cm.");
        } else {
          calPoints[0].distanceCm = targetCm;
          saveConfig();
          LOGI("CAL", "Titik KOSONG disimpan dari %s: %.1f cm", source, targetCm);
        }
      } else {
        int last = calPointCount - 1;
        if (targetCm < 2.0f || targetCm > 395.0f) {
          LOGW("CAL", "Ditolak: jarak penuh harus 2..395 cm (diberikan %.1f cm).", targetCm);
        } else if (calPointCount >= 2 && calPoints[0].distanceCm <= targetCm + 2.0f) {
          LOGW("CAL", "Ditolak: jarak penuh harus < titik kosong - 2 cm.");
        } else {
          calPoints[last].distanceCm = targetCm;
          saveConfig();
          LOGI("CAL", "Titik PENUH disimpan dari %s: %.1f cm", source, targetCm);
        }
      }
    } else if (strcmp(line, "cal reset") == 0) {
      initCalibrationPoints();
      saveConfig();
      LOGI("CAL", "Kalibrasi di-reset ke default compile-time (%d titik).", calPointCount);
    } else {
      LOGW("CMD", "Format: cal [show|empty [cm]|full [cm]|reset] — tanpa angka menangkap pengukuran saat ini.");
    }
  } else if (strcmp(line, "sensor") == 0 || strcmp(line, "sensor test") == 0) {
    if (strcmp(line, "sensor test") == 0) {
      sensorSelfTest();
    } else {
      LOGI("CMD", "Pengukuran sensor dipicu manual dari serial...");
      publishLevel();
    }
  } else if (strcmp(line, "ota") == 0) {
    if (WiFi.status() == WL_CONNECTED) {
      otaRequested = true;
      LOGI("OTA", "Cek update GitHub diminta dari serial (dijalankan pada loop berikutnya).");
    } else {
      LOGW("OTA", "Tidak bisa OTA: WiFi belum terhubung.");
    }
  } else if (strcmp(line, "ping") == 0) {
    LOGI("PONG", "up=%lums heap=%uB rssi=%d dBm cmd-terakhir-sebelumnya=%s",
         (unsigned long)millis(), (unsigned)ESP.getFreeHeap(), (int)WiFi.RSSI(), gLastSerialCmd);
  } else if (strncmp(line, "ping ", 5) == 0) {
    LOGI("PONG", "%s", line + 5);
  } else if (strncmp(line, "loglevel ", 9) == 0) {
    const char *lv = line + 9;
    if (strcmp(lv, "ERROR") == 0) gLogLevel = LogLevel::ERROR;
    else if (strcmp(lv, "WARN") == 0) gLogLevel = LogLevel::WARN;
    else if (strcmp(lv, "INFO") == 0) gLogLevel = LogLevel::INFO;
    else if (strcmp(lv, "DEBUG") == 0) gLogLevel = LogLevel::DEBUG;
    else LOGW("CMD", "Level tidak dikenal: %s (ERROR|WARN|INFO|DEBUG)", lv);
    LOGI("CMD", "Level log diatur ke %s", levelToString(gLogLevel));
  } else if (strcmp(line, "realtime") == 0 || strcmp(line, "realtime on") == 0 || strcmp(line, "realtime off") == 0) {
    if (strstr(line, " off") != nullptr) realtimeMode = false;
    else if (strstr(line, " on") != nullptr) realtimeMode = true;
    else realtimeMode = !realtimeMode;
    LOGI("CMD", "Mode realtime %s (publish tiap burst ~1-2 dtk)", realtimeMode ? "AKTIF" : "MATI");
  } else if (strcmp(line, "restart") == 0) {
    LOGW("CMD", "Restart diminta dari serial...");
    delay(200);
    ESP.restart();
  } else {
    LOGW("CMD", "Perintah tidak dikenal: '%s' (ketik 'help')", line);
  }
}

static void pollSerial() {
  while (Serial.available() > 0) {
    char c = (char)Serial.read();
    if (c == '\r' || c == '\n') {
      if (gSerialLen > 0) {
        gSerialBuf[gSerialLen] = '\0';
        handleSerialCommand(gSerialBuf);
        gSerialLen = 0;
      }
    } else if (gSerialLen < sizeof(gSerialBuf) - 1) {
      gSerialBuf[gSerialLen++] = c;
    }
  }
}

static void handleApiStatus() {
  LOGD("WEB", "GET /api/status dari %s", server.client().remoteIP().toString().c_str());
  const int vinMv = readVoltageMv(VIN_SENSE_PIN, VIN_DIVIDER_RATIO);
  const int vbatMv = readVoltageMv(VBAT_SENSE_PIN, VBAT_DIVIDER_RATIO);
  time_t nowEpoch = time(nullptr);
  String out = "{";
  out += "\"device\":\"" + jsonEscape(DEVICE_ID) + "\",";
  out += "\"firmwareVersion\":\"" + jsonEscape(FIRMWARE_VERSION) + "\",";
  out += "\"uptimeMs\":" + String((unsigned long)millis()) + ",";
  out += "\"epochSec\":" + String(ntpSynced && nowEpoch > 1700000000 ? (unsigned long)nowEpoch : 0UL) + ",";
  out += "\"ntpSynced\":" + String(ntpSynced ? "true" : "false") + ",";
  out += "\"bootCount\":" + String(diagBootCount) + ",";
  out += "\"resetReason\":\"" + jsonEscape(resetReasonToString(gResetReason)) + "\",";
  out += "\"brownoutCount\":" + String(diagBrownoutCount) + ",";
  out += "\"wdtCount\":" + String(diagWdtCount) + ",";
  out += "\"panicCount\":" + String(diagPanicCount) + ",";
  out += "\"wifi\":{\"connected\":" + String(WiFi.status() == WL_CONNECTED ? "true" : "false");
  out += ",\"ssid\":\"" + jsonEscape(WiFi.SSID()) + "\"";
  out += ",\"ip\":\"" + jsonEscape(WiFi.localIP().toString()) + "\"";
  out += ",\"rssi\":" + String((int)WiFi.RSSI());
  out += ",\"channel\":" + String((int)WiFi.channel());
  out += ",\"disconnects\":" + String(gWifiDisconnectCount) + "},";
  out += "\"mqtt\":{\"connected\":" + String(mqtt.connected() ? "true" : "false");
  out += ",\"host\":\"" + jsonEscape(cfg.mqttHost) + "\"";
  out += ",\"port\":" + String(cfg.mqttPort);
  out += ",\"topic\":\"" + jsonEscape(cfg.mqttTopic) + "\"";
  out += ",\"state\":" + String(mqtt.state());
  out += ",\"connects\":" + String(diagMqttConnects);
  out += ",\"failures\":" + String(diagMqttFailures);
  out += ",\"publishFailures\":" + String(diagPublishFailures) + "},";
  out += "\"sensor\":{\"hasStable\":" + String(hasStableDistance ? "true" : "false");
  out += ",\"distanceCm\":" + String(hasStableDistance ? String(stableDistanceCm, 1) : "null");
  out += ",\"levelPercent\":" +
         String(hasStableDistance ? String(clampPercent(levelPercentForDistance(stableDistanceCm)), 1) : "null");
  out += ",\"consecutiveInvalid\":" + String(consecutiveInvalidBursts);
  out += ",\"invalidBursts\":" + String(diagInvalidBursts);
  out += ",\"suspectedShifts\":" + String(diagSuspectedShifts) + "},";
  out += "\"power\":{\"vinMv\":" + String(vinMv > 0 ? String(vinMv) : "null");
  out += ",\"vbatMv\":" + String(vbatMv > 0 ? String(vbatMv) : "null");
  out += ",\"chipTempC\":" + String(temperatureRead(), 1) + "},";
  out += "\"tankCapacityLiters\":" + String(cfg.tankCapacityLiters, 0) + ",";
  out += "\"calibration\":{\"points\":" + String(calPointCount);
  out += ",\"emptyCm\":" + String(calPoints[0].distanceCm, 1);
  out += ",\"fullCm\":" + String(calPoints[calPointCount - 1].distanceCm, 1) + "},";
  out += "\"heapFree\":" + String((unsigned)ESP.getFreeHeap()) + ",";
  out += "\"minHeap\":" + String((unsigned)ESP.getMinFreeHeap());
  out += "}";
  server.send(200, "application/json", out);
}

static void handleOtaCheckApi() {
  if (WiFi.status() != WL_CONNECTED) {
    server.send(503, "application/json", "{\"accepted\":false,\"error\":\"wifi-not-connected\"}");
    return;
  }
  otaRequested = true;
  LOGI("WEB", "Cek OTA diminta dari HTTP oleh %s", server.client().remoteIP().toString().c_str());
  server.send(202, "application/json", "{\"accepted\":true,\"firmwareVersion\":\"" + String(FIRMWARE_VERSION) + "\"}");
}

void setup() {
  Serial.begin(115200);
  uint32_t serialWait = millis();
  while (!Serial && (millis() - serialWait) < 300) {
  }

  esp_reset_reason_t resetReason = esp_reset_reason();
  gResetReason = resetReason;
  gBrownoutDetected = (resetReason == ESP_RST_BROWNOUT);
  loadDiagCounters(resetReason);
  Serial.println();
  Serial.println("================================================================");
  Serial.printf("  ESP32 Toren Air Level Monitor | v%s\n", FIRMWARE_VERSION);
  Serial.printf("  Reset: %s | Heap: %u B | Flash: %u MB\n",
                resetReasonToString(resetReason), (unsigned)ESP.getFreeHeap(),
                (unsigned)(ESP.getFlashChipSize() / (1024 * 1024)));
  Serial.println("  HC-SR04 TRIG=GPIO13 ECHO=GPIO14 (divider 1k/2k) | MQTT->EMQX | OTA GitHub");
  Serial.println("================================================================");

  pinMode(TRIG_PIN, OUTPUT);
  pinMode(ECHO_PIN, INPUT_PULLUP);
  pinMode(LED_PIN, OUTPUT);
  digitalWrite(TRIG_PIN, LOW);
  digitalWrite(LED_PIN, LOW);

  analogReadResolution(12);
  if (VIN_SENSE_PIN >= 0) {
    pinMode(VIN_SENSE_PIN, INPUT);
    analogSetPinAttenuation((uint8_t)VIN_SENSE_PIN, ADC_11db);
  }
  if (VBAT_SENSE_PIN >= 0) {
    pinMode(VBAT_SENSE_PIN, INPUT);
    analogSetPinAttenuation((uint8_t)VBAT_SENSE_PIN, ADC_11db);
  }

  LOGI("BOOT", "Chip=%s rev=%d cores=%d flash=%uMB MAC=%s",
       ESP.getChipModel(), ESP.getChipRevision(), ESP.getChipCores(),
       (unsigned)(ESP.getFlashChipSize() / (1024 * 1024)), WiFi.macAddress().c_str());
  LOGI("BOOT", "Reset=%s (%d) heap=%uB minHeap=%uB maxAlloc=%uB psram=%s",
       resetReasonToString(resetReason), (int)resetReason,
       (unsigned)ESP.getFreeHeap(), (unsigned)ESP.getMinFreeHeap(),
       (unsigned)ESP.getMaxAllocHeap(), ESP.getPsramSize() > 0 ? "ada" : "tidak");
  loadConfig();  // isi kalibrasi dulu agar log boot menampilkan jarak yang benar
  LOGI("BOOT", "Pin TRIG=%d ECHO=%d LED=%d | kalibrasi titik: %d (jarak %0.0f..%0.0f cm) | suhu asumsi %.1f C | publish tiap %lu ms",
       TRIG_PIN, ECHO_PIN, LED_PIN, calPointCount,
       (double)calPoints[0].distanceCm,
       (double)calPoints[calPointCount - 1].distanceCm,
       (double)AIR_TEMP_CELSIUS, (unsigned long)PUBLISH_INTERVAL_MS);
  LOGI("BOOT", "Boot#%lu | brownout=%lu wdt=%lu panic=%lu | suhu-chip=%.1fC",
       (unsigned long)diagBootCount, (unsigned long)diagBrownoutCount,
       (unsigned long)diagWdtCount, (unsigned long)diagPanicCount,
       (double)temperatureRead());
  if (gBrownoutDetected) {
    LOGE("PWR", "BROWNOUT RESET #%lu TERDETEKSI! Cek PSU 5V/2A, kabel USB pendek, dan beban lain di rel 5V yang sama.",
         (unsigned long)diagBrownoutCount);
    LOGW("PWR", "Mode aman brownout: cek OTA ditunda 5 menit sampai tegangan terbukti stabil.");
    otaEarliestMs = millis() + 300000UL;
  }
  if (gCrashBox.magic == CRASH_BLACKBOX_MAGIC && resetReason != ESP_RST_POWERON) {
    LOGW("BOOT", "Blackbox boot sebelumnya: up=%lus stabil=%.1fcm level=%.1f%% boot#%lu cmd-terakhir='%s'",
         (unsigned long)(gCrashBox.upMs / 1000), gCrashBox.stableCm, gCrashBox.levelPct,
         (unsigned long)gCrashBox.bootCount, gCrashBox.lastCmd);
  }
  updateCrashBlackbox("boot");

  WiFi.onEvent(onWiFiEvent);

  // 1) Coba WiFi tersimpan. 2) Gagal/kosong -> hotspot setup (tidak kembali).
  bool wifiConnected = false;
  if (!isPlaceholder(cfg.wifiSsid)) {
    wifiConnected = tryConnectWifi(cfg.wifiSsid, cfg.wifiPassword, WIFI_CONNECT_TIMEOUT_MS);
  } else {
    LOGW("WIFI", "Belum ada WiFi tersimpan (NVS kosong & secrets.h kosong/placeholder).");
  }
  if (!wifiConnected) {
    startHotspotSetup();  // hanya kembali via restart setelah form disimpan
  }

  WiFi.setAutoReconnect(true);

#ifdef ENV_DEV
  const char *mdnsHost = "toren-air-dev";
#else
  const char *mdnsHost = "toren-air";
#endif
  if (MDNS.begin(mdnsHost)) {
    MDNS.addService("http", "tcp", 80);
    LOGI("WEB", "mDNS aktif: http://%s.local/logs", mdnsHost);
  } else {
    LOGW("WEB", "mDNS gagal dimulai (akses via IP tetap bisa).");
  }

  // Web serial log di jaringan rumah: http://<ip-esp32>/logs dan /api/logs
  registerLogRoutes();
  server.begin();
  gWebServerActive = true;
  LOGI("WEB", "Web serial log aktif: http://%s/logs (halaman) dan http://%s/api/logs (JSON)",
       WiFi.localIP().toString().c_str(), WiFi.localIP().toString().c_str());

  if (cfg.useTls()) {
    // Verifikasi rantai sertifikat EMQX terhadap CA bundle bawaan ESP32 (Mozilla).
    secureClient.useBuiltinCACertBundle();
    secureClient.setHandshakeTimeout(15);
    secureClient.setTimeout(10);
    mqtt.setClient(secureClient);
  } else {
    mqtt.setClient(plainClient);
  }
  mqtt.setServer(cfg.mqttHost.c_str(), cfg.mqttPort);
  mqtt.setBufferSize(1024);
  mqtt.setKeepAlive(120);
  mqtt.setSocketTimeout(10);
  mqtt.setCallback(onMqttCommand);
  LOGI("BOOT", "Setup selesai. MQTT akan disambung di loop; OTA pertama dicek pada ~%lu dtk setelah boot, lalu tiap 6 jam.",
       (unsigned long)(OTA_FIRST_CHECK_MS / 1000));
}

void loop() {
  unsigned long now = millis();
  gLoopStartMs = now;
  pollSerial();

  // WiFi putus di tengah jalan: coba reconnect sebentar, lalu restart.
  // Restart membuat boot-logic mencoba lagi dari awal, dan bila tetap gagal
  // ESP32 masuk hotspot setup secara otomatis.
  if (WiFi.status() != WL_CONNECTED) {
    if (wifiDownSinceMs == 0) wifiDownSinceMs = now;
    if (now - lastWifiRetryMs >= 5000) {
      lastWifiRetryMs = now;
      WiFi.reconnect();
    }
    if (now - wifiDownSinceMs >= WIFI_DOWN_RESTART_MS) {
      LOGW("WIFI", "WiFi putus terlalu lama, restart (akan masuk hotspot setup bila tetap gagal)...");
      delay(500);
      ESP.restart();
    }
    delay(50);
    noteLoopDuration();
    return;
  }
  wifiDownSinceMs = 0;
#ifdef ENV_DEV
  updateNtpSync();
#else
  // Prod: NTP/SNTP (UDP) hanya setelah MQTT TLS terhubung — menghindari race
  // lwIP udp_new_ip_type yang teramati di hardware saat TLS connect bersamaan.
  if (mqtt.connected()) updateNtpSync();
#endif

#ifndef ENV_DEV
  // Prod saja: MQTT dengan backoff eksponensial (dev = lokal saja, tanpa MQTT).
  if (!mqtt.connected() && now - lastMqttAttemptMs >= mqttBackoffMs) {
    lastMqttAttemptMs = now;
    if (connectMqttOnce()) {
      mqttBackoffMs = 5000;
    } else {
      mqttBackoffMs *= 2;
      if (mqttBackoffMs > 300000UL) mqttBackoffMs = 300000UL;
    }
  }
  if (mqtt.connected()) {
    mqtt.loop();
  }
#endif

#ifdef ENV_DEV
  if (realtimeMode || now - lastPublishMs >= publishIntervalMs) {
    lastPublishMs = now;
    publishLevel();  // dev: ukur + log lokal saja, payload tidak dikirim ke broker
  }
#else
  if (mqtt.connected() && (realtimeMode || now - lastPublishMs >= publishIntervalMs)) {
    lastPublishMs = now;
    publishLevel();
  }
#endif

  if (gWebServerActive) {
    server.handleClient();
  }

#ifdef ENV_DEV
  const bool otaDue = otaRequested && now >= otaEarliestMs;  // dev: OTA hanya manual via serial
#else
  const bool otaDue = now >= otaEarliestMs &&
                      (otaRequested ||
                       (lastOtaCheckMs == 0 && now >= OTA_FIRST_CHECK_MS) ||
                       (lastOtaCheckMs > 0 && now - lastOtaCheckMs >= OTA_CHECK_INTERVAL_MS));
#endif
  if (otaDue) {
    lastOtaCheckMs = now;
    otaRequested = false;
    checkGithubOta();
  }

  if (now - lastDiagLogMs >= 60000UL) {
    lastDiagLogMs = now;
    logPeriodicDiagnostics();
  }

  delay(10);
  noteLoopDuration();
}
