#include <Arduino.h>
#if ESP_ARDUINO_VERSION_MAJOR >= 4
#include <BLE.h>
#else
#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLEUtils.h>
#endif
#include <WiFi.h>
#include <HTTPClient.h>
#include <Preferences.h>
#if ESP_ARDUINO_VERSION_MAJOR >= 4 && BLE_NIMBLE
#include <host/ble_gap.h>
#else
#include <esp_gap_ble_api.h>
#endif
#include <esp_system.h>
#include <sys/time.h>
#include <atomic>
#include "BeaconReceiver.h"

#if __has_include("config.h")
#include "config.h"
#else
#include "config.example.h"
#endif

// Classic ESP32, built-in BLE. Select Huge APP partition for BLE + Wi-Fi.
// IndieSemiC ISC-Beacon-V01 setup (Serial Monitor, 115200): send D to scan,
// identify the ISC tag and send its number. Selection persists across resets.
// P restores the connected-phone reference. The ESP32 owns the reporting token.
constexpr char SERVICE_UUID[] = "4f6c0001-b5a3-4f01-9f58-51f59c12a001";
constexpr char TAG_ID_UUID[] = "4f6c0002-b5a3-4f01-9f58-51f59c12a001";
// Buzzer signal wire is connected to D23 (GPIO23), as in the user's wiring.
constexpr int BUZZER_PIN = 23;
// Buzzer sound frequency: 2000 Hz (2 kHz).
constexpr int BUZZER_FREQUENCY_HZ = 2000;

// Calibrate FAR_RSSI with the tag at the intended boundary. RSSI depends on placement.
constexpr int FAR_RSSI = -70;
constexpr int NEAR_RSSI = FAR_RSSI + 6;
constexpr int BEACON_CLEARLY_FAR_RSSI = FAR_RSSI - 6;
constexpr uint32_t BEACON_WEAK_CONFIRM_MS = 250;  // Ignore copies of one advertising event.
constexpr uint32_t LOST_MS = 8000, REPORT_MS = 5000;
// Packets usually arrive 4 s apart. Two strong readings on the bench were 16 s apart.
constexpr uint32_t BEACON_LOST_MS = 22000;
constexpr uint32_t BEACON_WEAK_LOST_MS = 15000;

struct LinkSample {
  uint8_t address[6];
  uint16_t handle;
  bool connected;
  int rssi;
  uint32_t sampledAt, revision, connection;
};
LinkSample linkSample = {};
portMUX_TYPE linkLock = portMUX_INITIALIZER_UNLOCKED;
Preferences settings;
BeaconReceiver beaconReceiver;
String reference;
char candidates[9][18]{};
unsigned int candidateCount = 0;
char tagId[16], bootId[33];
// 0 = disabled; 1 or 2 = enabled (kept for compatibility with saved settings).
// The buzzer is driven with tone(), so HIGH/LOW polarity selection is not used.
uint8_t buzzerMode = 0;
bool armed = false, haveSample = false;
float reportRssi = 0;  // Filtered in connected-phone mode, latest packet in beacon mode.
uint8_t nearCount = 0, farCount = 0;
uint32_t lastSample = 0, lastRevision = 0, lastConnection = 0, lastRssiRequest = 0;
bool weakBeaconPending = false;
uint32_t firstWeakBeaconAt = 0, lastBeaconLog = 0;
uint32_t lastReport = 0, sequence = 0, testStarted = 0;
bool testingBuzzer = false;
enum class Proximity { Waiting, Near, Far, Lost };
Proximity state = Proximity::Waiting;

struct Report {
  char eventId[48], observedAt[25], state[8];
  int rssi;
  bool hasRssi, buzzerEnabled;
};
QueueHandle_t reports;
std::atomic<bool> clockReady{false};

const char* stateName(Proximity value) {
  switch(value) {
    case Proximity::Near: return "near";
    case Proximity::Far: return "far";
    case Proximity::Lost: return "lost";
    default: return "waiting";
  }
}

#if ESP_ARDUINO_VERSION_MAJOR < 4
class PhoneCallbacks : public BLEServerCallbacks {
  void onConnect(BLEServer*, esp_ble_gatts_cb_param_t* param) override {
    portENTER_CRITICAL(&linkLock);
    memcpy(linkSample.address, param->connect.remote_bda, 6);
    linkSample.connected = true;
    ++linkSample.connection;
    portEXIT_CRITICAL(&linkLock);
  }
  void onDisconnect(BLEServer*) override {
    portENTER_CRITICAL(&linkLock);
    linkSample.connected = false;
    portEXIT_CRITICAL(&linkLock);
  }
} phoneCallbacks;
#endif

void storePhoneRssi(const uint8_t* address, int rssi) {
  if (rssi < -127 || rssi > 20) return; // 127 means unavailable.
  portENTER_CRITICAL(&linkLock);
  if (linkSample.connected && memcmp(linkSample.address, address, 6) == 0) {
    linkSample.rssi = rssi;
    linkSample.sampledAt = millis();
    ++linkSample.revision;
  }
  portEXIT_CRITICAL(&linkLock);
}

#if ESP_ARDUINO_VERSION_MAJOR < 4 || BLE_BLUEDROID
// The explicit declaration also keeps Arduino's prototype generator inside this guard.
void gapEvent(esp_gap_ble_cb_event_t event, esp_ble_gap_cb_param_t* param);
void gapEvent(esp_gap_ble_cb_event_t event, esp_ble_gap_cb_param_t* param) {
  if (event == ESP_GAP_BLE_READ_RSSI_COMPLETE_EVT && param->read_rssi_cmpl.status == ESP_BT_STATUS_SUCCESS) {
    storePhoneRssi(param->read_rssi_cmpl.remote_addr, param->read_rssi_cmpl.rssi);
  }
}
#endif

void observePhoneRssi(int rssi, uint32_t sampledAt) {
  lastSample = sampledAt;
  reportRssi = haveSample ? 0.25f * rssi + 0.75f * reportRssi : rssi;
  haveSample = true;
  Serial.printf("BLE RSSI raw: %d dBm | filtered: %.1f dBm | far threshold: %d dBm\n",
                rssi, reportRssi, FAR_RSSI);
  if (reportRssi >= NEAR_RSSI) { nearCount = min(nearCount + 1, 3); farCount = 0; }
  else if (reportRssi <= FAR_RSSI) { farCount = min(farCount + 1, 4); nearCount = 0; }
  else { nearCount = farCount = 0; }
  if (nearCount >= 3) { armed = true; state = Proximity::Near; }
  else if (armed && farCount >= 4) state = Proximity::Far;
}

void observeBeaconRssi(int rssi, uint32_t sampledAt) {
  const Proximity previous = state;
  const bool first = !haveSample && !armed;
  const uint32_t gap = sampledAt - lastSample;
  lastSample = sampledAt;
  haveSample = true;
  reportRssi = rssi;

  if (rssi >= NEAR_RSSI) {
    armed = true;
    state = Proximity::Near;
  } else if (armed && (state == Proximity::Lost || rssi <= BEACON_CLEARLY_FAR_RSSI)) {
    state = Proximity::Far;
  }

  if (state == Proximity::Near && rssi <= FAR_RSSI) {
    if (!weakBeaconPending || gap >= BEACON_WEAK_LOST_MS) {
      weakBeaconPending = true;
      firstWeakBeaconAt = sampledAt;
    } else if (sampledAt - firstWeakBeaconAt >= BEACON_WEAK_CONFIRM_MS) {
      state = Proximity::Far;
      weakBeaconPending = false;
    }
  } else {
    weakBeaconPending = false;
  }

  // Limit serial traffic on fast tags without skipping their proximity decisions.
  if (first || state != previous || sampledAt - lastBeaconLog >= 500) {
    lastBeaconLog = sampledAt;
    Serial.printf("Beacon RSSI: %d dBm", rssi);
    if (!first) Serial.printf(" | packet gap: %lu ms", static_cast<unsigned long>(gap));
    Serial.println();
  }
}

void pollPhone(uint32_t now) {
  LinkSample sample;
  portENTER_CRITICAL(&linkLock);
  sample = linkSample;
  portEXIT_CRITICAL(&linkLock);
  if (sample.connection != lastConnection) {
    lastConnection = sample.connection;
    lastRevision = sample.revision;
    haveSample = false;
    nearCount = farCount = 0;
    Serial.println("Phone connected. Keep it nearby to arm.");
  }
  if (sample.connected && now - lastRssiRequest >= 1000) {
    lastRssiRequest = now;
#if ESP_ARDUINO_VERSION_MAJOR >= 4 && BLE_NIMBLE
    int8_t rssi;
    if (ble_gap_conn_rssi(sample.handle, &rssi) == 0) storePhoneRssi(sample.address, rssi);
#else
    esp_ble_gap_read_rssi(sample.address);
#endif
  }
  if (sample.connected && sample.revision != lastRevision) {
    lastRevision = sample.revision;
    observePhoneRssi(sample.rssi, sample.sampledAt);
  }
}

void updateProximity(uint32_t now) {
  uint32_t lostAfter = LOST_MS;
  if (reference == "phone") {
    pollPhone(now);
  } else {
    BeaconReading reading;
    if (beaconReceiver.take(reading)) {
      if (reference == "discover") {
        for (unsigned i = 0; i < candidateCount; ++i)
          if (strcmp(candidates[i], reading.address) == 0) return;
        if (candidateCount < 9) {
          strcpy(candidates[candidateCount++], reading.address);
          if (reading.iscService) {
            Serial.printf("%u: %s  ISC  %d dBm\n", candidateCount, reading.address, reading.rssi);
          } else {
            Serial.printf("%u: %s  %s  major %u minor %u  %d dBm\n", candidateCount,
                          reading.address, reading.uuid, reading.major, reading.minor, reading.rssi);
          }
        }
      } else {
        observeBeaconRssi(reading.rssi, reading.sampledAt);
      }
    }
    lostAfter = reportRssi <= FAR_RSSI ? BEACON_WEAK_LOST_MS : BEACON_LOST_MS;
  }
  // Sample callbacks can run after the loop took its initial timestamp.
  if ((armed || haveSample) && millis() - lastSample >= lostAfter) {
    if (armed) state = Proximity::Lost;
    haveSample = false;
    weakBeaconPending = false;
    nearCount = farCount = 0;
  }
}

void driveBuzzer(bool on) {
  static bool sounding = false;
  const bool requested = buzzerMode && on;
  if (requested == sounding) return;
  sounding = requested;
  if (!requested) {
    // Stop the waveform completely. This avoids a DC level that may only click.
    noTone(BUZZER_PIN);
    return;
  }

  // Generate an audible square-wave tone instead of a steady HIGH/LOW signal.
  // This is important for passive piezo buzzers, which otherwise may only click.
  tone(BUZZER_PIN, BUZZER_FREQUENCY_HZ);
}

void selectReference(const char* value) {
  if (!settings.putString("reference", value)) {
    Serial.println("Could not save reference. Try again.");
    return;
  }
  driveBuzzer(false);
  Serial.println("Reference saved. Restarting BLE.");
  Serial.flush();
  ESP.restart();
}

void readBuzzerSetup(uint32_t now) {
  while (Serial.available()) {
    const char command = tolower(Serial.read());
    if (command == 'd') selectReference("discover");
    else if (command == 'p') selectReference("phone");
    else if (reference == "discover" && command >= '1' && command <= '9') {
      const unsigned index = command - '1';
      if (index < candidateCount) selectReference(candidates[index]);
      else Serial.println("Choose a listed beacon number.");
    } else if (command == 'l' || command == 'h') {
      buzzerMode = command == 'l' ? 1 : 2;
      settings.putUChar("buzzer", buzzerMode);
      pinMode(BUZZER_PIN, OUTPUT);
      driveBuzzer(false);
      testingBuzzer = true;
      testStarted = now;
      Serial.println("Buzzer enabled. Testing a 1-second 2kHz tone.");
    } else if (command == 't' && buzzerMode) {
      testingBuzzer = true; testStarted = now;
    } else if (command == 'x') {
      driveBuzzer(false);
      buzzerMode = 0;
      settings.putUChar("buzzer", 0);
      pinMode(BUZZER_PIN, INPUT);
      testingBuzzer = false;
      Serial.println("Buzzer disabled.");
    }
  }
  // Manual test: one full second of audible tone.
  if (testingBuzzer && now - testStarted >= 1000) testingBuzzer = false;

  static bool wasAlarming = false;
  static uint32_t alarmStarted = 0;
  const bool alarm = armed && (state == Proximity::Far || state == Proximity::Lost);
  if (alarm && !wasAlarming) alarmStarted = now;
  wasAlarming = alarm;
  driveBuzzer(testingBuzzer || (alarm && (now - alarmStarted) % 1000 < 600));
}

bool missing(const char* value) { return !value[0] || strstr(value, "CHANGE_ME") || strstr(value, "YOUR_PC_IP"); }

void networkTask(void*) {
  if (missing(WIFI_SSID) || missing(WIFI_PASSWORD) || missing(REPORT_URL) || missing(REPORTER_TOKEN)) {
    Serial.println("Wi-Fi reporting needs config.h. BLE alarm can still work locally.");
    vTaskDelete(nullptr); return;
  }
  const String url(REPORT_URL);
  if (!url.startsWith("http://") || !url.endsWith("/api/proximity/reports") || strlen(REPORTER_TOKEN) < 32) {
    Serial.println("Check REPORT_URL and the BLE monitor token in config.h.");
    vTaskDelete(nullptr); return;
  }
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.println("Connecting to hotspot...");
  bool connectedBefore = false, pending = false, blocked = false, reported = false;
  uint32_t lastWifi = millis(), lastAttempt = 0, retryDelay = 0, lastClockNotice = millis();
  Report current{};
  for (;;) {
    const uint32_t now = millis();
    const bool connected = WiFi.status() == WL_CONNECTED;
    if (connected && !connectedBefore) {
      Serial.println("Hotspot connected.");
      configTime(0, 0, "pool.ntp.org", "time.google.com");
    }
    if (!connected && connectedBefore) Serial.println("Hotspot lost. Reconnecting...");
    connectedBefore = connected;
    if (!connected && now - lastWifi >= 20000) { lastWifi = now; WiFi.disconnect(); WiFi.begin(WIFI_SSID, WIFI_PASSWORD); }
    clockReady.store(time(nullptr) >= 1704067200);
    if (connected && !clockReady.load() && now - lastClockNotice >= 30000) {
      lastClockNotice = now;
      Serial.println("Waiting for time. Keep phone mobile data on.");
    }
    // Keep the newest state. Outage history is not buffered or replayed as live data.
    Report newest;
    if (xQueueReceive(reports, &newest, 0) == pdTRUE) { current = newest; pending = true; }
    if (pending && connected && !blocked && now - lastAttempt >= retryDelay) {
      lastAttempt = now;
      const String payload = String("{\"eventId\":\"") + current.eventId + "\",\"tagId\":\"" + tagId
        + "\",\"observedAt\":\"" + current.observedAt + "\",\"state\":\"" + current.state
        + "\",\"rssi\":" + (current.hasRssi ? String(current.rssi) : String("null"))
        + ",\"buzzerEnabled\":" + (current.buzzerEnabled ? "true" : "false") + "}";
      WiFiClient client;
      HTTPClient http;
      http.setConnectTimeout(1500); http.setTimeout(2000);
      http.setFollowRedirects(HTTPC_DISABLE_FOLLOW_REDIRECTS);
      int status = -1;
      String response;
      if (http.begin(client, REPORT_URL)) {
        http.addHeader("Content-Type", "application/json");
        http.addHeader("Authorization", String("Bearer ") + REPORTER_TOKEN);
        status = http.POST(payload);
        if (http.getSize() >= 0 && http.getSize() <= 2048) response = http.getString();
      }
      http.end();
      if ((status == 200 || status == 201) && response.indexOf("\"success\":true") >= 0) {
        pending = false; retryDelay = 0;
        if (!reported) { Serial.println("Admin reporting connected."); reported = true; }
      } else if (status == 401 || status == 403 || status == 422) {
        Serial.println("BLE monitor credential rejected. Check config.h and upload again."); blocked = true;
      } else if (status == 400 || status == 409) {
        Serial.printf("Report rejected (%d). Check the clock/configuration.\n", status); pending = false;
      } else {
        if (reported || retryDelay == 0) Serial.println("Admin unavailable. Local alarm remains active.");
        reported = false; retryDelay = min<uint32_t>(retryDelay ? retryDelay * 2 : 2000, 15000);
      }
    }
    vTaskDelay(pdMS_TO_TICKS(100));
  }
}

void queueReport(uint32_t now, bool changed) {
  if (!clockReady.load() || (!changed && now - lastReport < REPORT_MS)) return;
  lastReport = now;
  Report report{};
  snprintf(report.eventId, sizeof(report.eventId), "%s:%010lu", bootId, static_cast<unsigned long>(++sequence));
  struct timeval tv; gettimeofday(&tv, nullptr);
  struct tm utc; gmtime_r(&tv.tv_sec, &utc);
  char seconds[21]; strftime(seconds, sizeof(seconds), "%Y-%m-%dT%H:%M:%S", &utc);
  snprintf(report.observedAt, sizeof(report.observedAt), "%s.%03ldZ", seconds, static_cast<long>(tv.tv_usec / 1000));
  strcpy(report.state, stateName(state));
  report.hasRssi = state == Proximity::Near || state == Proximity::Far;
  report.rssi = lroundf(reportRssi);
  report.buzzerEnabled = buzzerMode != 0;
  xQueueOverwrite(reports, &report);
}

void setup() {
  Serial.begin(115200); delay(300);
  Serial.println("\nWithin Limits | BLE proximity + Wi-Fi");
  settings.begin("wl-proximity", false);
  buzzerMode = settings.getUChar("buzzer", 0);
  if (buzzerMode > 2) buzzerMode = 0;
  if (buzzerMode) {
    pinMode(BUZZER_PIN, OUTPUT);
    driveBuzzer(false);
    Serial.println("Buzzer enabled. Send T in Serial Monitor to test; X disables it.");
  } else {
    pinMode(BUZZER_PIN, OUTPUT);
    driveBuzzer(false);
    Serial.println("Buzzer disabled. Send L or H to enable; T tests it.");
  }
  const uint64_t chip = ESP.getEfuseMac();
  snprintf(tagId, sizeof(tagId), "WL-%04X%08lX", static_cast<unsigned int>((chip >> 32) & 0xFFFF), static_cast<unsigned long>(chip & 0xFFFFFFFF));
  reference = settings.getString("reference", "phone");
#if ESP_ARDUINO_VERSION_MAJOR >= 4
  if (!BLE.begin(tagId)) {
    Serial.println("BLE initialization failed. Reset the ESP32 to retry.");
    return;
  }
#else
  BLEDevice::init(tagId);
#endif
  if (reference == "phone") {
    startPhoneReference();
  } else {
    if (!beaconReceiver.begin(reference)) {
      Serial.println("BLE scan failed. Reset the ESP32 to retry.");
    } else if (reference == "discover") Serial.println("Beacon discovery. Bring your ISC tag close and send its listed number (1-9).");
    else {
      Serial.printf("Scanning for beacon %s. Bring it near to arm.\n", reference.c_str());
      Serial.printf("Beacon timing: near >= %d dBm | far <= %d dBm twice or <= %d dBm once\n",
                    NEAR_RSSI, FAR_RSSI, BEACON_CLEARLY_FAR_RSSI);
      Serial.printf("Beacon silence limit: %lu s after a weak packet, %lu s otherwise\n",
                    static_cast<unsigned long>(BEACON_WEAK_LOST_MS / 1000), static_cast<unsigned long>(BEACON_LOST_MS / 1000));
    }
  }
  Serial.println("D: discover beacons | P: phone reference | L/H: enable buzzer | T: test | X: disable");
  if (reference == "discover") return;  // Setup scans never produce live telemetry.
  uint8_t nonce[16]; esp_fill_random(nonce, sizeof(nonce));
  for (uint8_t i=0; i<sizeof(nonce); ++i) snprintf(bootId+2*i, 3, "%02x", nonce[i]);
  reports = xQueueCreate(1, sizeof(Report));
  if (!reports || xTaskCreate(networkTask, "wifi-report", 8192, nullptr, 1, nullptr) != pdPASS) {
    Serial.println("Network task failed. Reset the board.");
  }
}

void startPhoneReference() {
#if ESP_ARDUINO_VERSION_MAJOR >= 4
#if BLE_BLUEDROID
  BLE.setCustomGapHandler([](void* event, void* param) {
    gapEvent(*static_cast<esp_gap_ble_cb_event_t*>(event), static_cast<esp_ble_gap_cb_param_t*>(param));
    return 0;
  });
#endif
  BLEServer server = BLE.createServer();
  server.onConnect([](BLEServer&, const BLEConnInfo& conn) {
    portENTER_CRITICAL(&linkLock);
    conn.getAddress().toEspBdAddr(linkSample.address);
    linkSample.handle = conn.getHandle();
    linkSample.connected = true;
    ++linkSample.connection;
    portEXIT_CRITICAL(&linkLock);
  });
  server.onDisconnect([](BLEServer&, const BLEConnInfo& conn, uint8_t) {
    portENTER_CRITICAL(&linkLock);
    if (linkSample.handle == conn.getHandle()) linkSample.connected = false;
    portEXIT_CRITICAL(&linkLock);
  });
  server.advertiseOnDisconnect(true);
  BLEService service = server.createService(BLEUUID(SERVICE_UUID));
  BLECharacteristic identity = service.createCharacteristic(BLEUUID(TAG_ID_UUID), BLEProperty::Read, BLEPermission::ReadOpen);
  identity.setValue(String(tagId));
  if (!server.start()) {
    Serial.println("BLE phone service failed to start.");
    return;
  }
  BLEAdvertisementData data, response;
  data.setFlags(BLEAdvFlag::GeneralDisc | BLEAdvFlag::BrEdrNotSupported);
  data.addServiceUUID(BLEUUID(SERVICE_UUID));
  response.setName(tagId);
  BLEAdvertising advertising = BLE.getAdvertising();
  advertising.setAdvertisementData(data);
  advertising.setScanResponse(true);
  advertising.setScanResponseData(response);
  advertising.setInterval(100, 150);
  if (!advertising.start()) {
    Serial.println("BLE phone advertising failed to start.");
    return;
  }
#else
  BLEDevice::setCustomGapHandler(gapEvent);
  BLEServer* server = BLEDevice::createServer();
  server->setCallbacks(&phoneCallbacks);
  server->advertiseOnDisconnect(true);
  BLEService* service = server->createService(SERVICE_UUID);
  service->createCharacteristic(TAG_ID_UUID, BLECharacteristic::PROPERTY_READ)->setValue(tagId);
  service->start();
  BLEAdvertisementData data, response;
  data.setFlags(0x06); data.setCompleteServices(BLEUUID(SERVICE_UUID)); response.setName(tagId);
  BLEAdvertising* advertising = BLEDevice::getAdvertising();
  advertising->setAdvertisementData(data); advertising->setScanResponseData(response);
  advertising->setMinInterval(0x00A0); advertising->setMaxInterval(0x00F0); advertising->start();
#endif
  Serial.print("BLE name: "); Serial.println(tagId);
  Serial.println("nRF Connect: scan for this ESP32 name, CONNECT, and keep the link active.");
  Serial.println("For 1m calibration: hold phone exactly 1m away and note filtered RSSI.");
}

void loop() {
  const uint32_t now = millis();
  const Proximity previous = state;
  const uint8_t previousMode = buzzerMode;
  updateProximity(now);
  readBuzzerSetup(now);
  if (state != previous) { Serial.print("Proximity: "); Serial.println(stateName(state)); }
  if (reports) queueReport(now, state != previous || previousMode != buzzerMode);
  delay(10);
}
