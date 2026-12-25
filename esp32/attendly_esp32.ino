#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLEUtils.h>
#include <BLE2902.h>
#include <BLEScan.h>
#include <BLEAdvertisedDevice.h>

// GATT Server (used only for attendance submission & initial registration)
#define DEVICE_NAME "ATTENDLY_ESP32"
#define SERVICE_UUID "12345678-1234-1234-1234-123456789001"
#define CHARACTERISTIC_UUID "12345678-1234-1234-1234-123456789002"

// Independent Background Presence Advertisement (Manufacturer ID 0xFFFF + "ATD:<TEACHER_ID>")
#define PRESENCE_MFG_ID_LO 0xFF
#define PRESENCE_MFG_ID_HI 0xFF
#define PRESENCE_PREFIX "ATD:"

// Presence thresholds
#define POSSIBLE_EXIT_MS 30000UL
#define DEVICE_NOT_DETECTED_MS 90000UL
#define SCAN_DURATION_SEC 2
#define SCAN_INTERVAL_MS 4000UL

enum TeacherPresenceState {
  STATE_DEVICE_NOT_DETECTED,
  STATE_TEACHER_PRESENT,
  STATE_POSSIBLE_EXIT
};

BLEServer *pServer = nullptr;
BLECharacteristic *pCharacteristic = nullptr;
BLEScan *pBLEScan = nullptr;

bool gattConnected = false;
unsigned long lastScanMs = 0;

// Registered teacher-device presence tracking (independent of GATT connection)
String registeredTeacherId = "";
unsigned long lastSeenMs = 0;
TeacherPresenceState presenceState = STATE_DEVICE_NOT_DETECTED;

class AttendlyServerCallbacks : public BLEServerCallbacks {
  void onConnect(BLEServer *server) override {
    gattConnected = true;
    Serial.println("[ESP32 GATT] Mobile connected");
  }

  void onDisconnect(BLEServer *server) override {
    gattConnected = false;
    Serial.println("[ESP32 GATT] Mobile disconnected -> restarting advertising (presence unchanged)");
    delay(200);
    server->startAdvertising();
  }
};

class AttendlyCharacteristicCallbacks : public BLECharacteristicCallbacks {
  void onWrite(BLECharacteristic *characteristic) override {
    String rxValue = characteristic->getValue();
    if (rxValue.length() == 0) return;

    Serial.print("[ESP32 GATT] Received: ");
    Serial.println(rxValue);

    characteristic->setValue("ACK_OK");
    characteristic->notify();
  }
};

class PresenceScanCallbacks : public BLEAdvertisedDeviceCallbacks {
  void onResult(BLEAdvertisedDevice advertisedDevice) override {
    if (!advertisedDevice.haveManufacturerData()) return;

    String mfgData = advertisedDevice.getManufacturerData();
    // Manufacturer data begins with 2-byte little-endian Company ID (0xFF, 0xFF)
    if (mfgData.length() <= 2 + 4) return;
    if ((uint8_t)mfgData[0] != PRESENCE_MFG_ID_LO ||
        (uint8_t)mfgData[1] != PRESENCE_MFG_ID_HI) {
      return;
    }

    String payload = mfgData.substring(2);
    if (!payload.startsWith(PRESENCE_PREFIX)) {
      return;
    }

    String teacherId = payload.substring(strlen(PRESENCE_PREFIX));
    teacherId.trim();
    if (teacherId.length() == 0) {
      return;
    }

    int rssi = advertisedDevice.getRSSI();
    Serial.println("[ESP32 SCAN] Teacher device detected");
    Serial.printf("[ESP32 SCAN] Device ID: %s\n", teacherId.c_str());
    Serial.printf("[ESP32 SCAN] RSSI: %d dBm\n", rssi);

    if (registeredTeacherId.length() == 0) {
      registeredTeacherId = teacherId;
      Serial.printf("[ESP32 PRESENCE] Registered teacher device: %s\n", teacherId.c_str());
    }

    if (teacherId == registeredTeacherId) {
      lastSeenMs = millis();
      if (presenceState != STATE_TEACHER_PRESENT) {
        presenceState = STATE_TEACHER_PRESENT;
        Serial.println("[ESP32 PRESENCE] TEACHER_PRESENT");
      }
    }
  }
};

void setup() {
  Serial.begin(115200);
  Serial.println("[ESP32] Starting ATTENDLY_ESP32 (GATT + Background Presence Scanner)...");

  BLEDevice::init(DEVICE_NAME);
  BLEDevice::setMTU(256);

  // 1. GATT Server for attendance submission
  pServer = BLEDevice::createServer();
  pServer->setCallbacks(new AttendlyServerCallbacks());

  BLEService *pService = pServer->createService(SERVICE_UUID);
  pCharacteristic = pService->createCharacteristic(
      CHARACTERISTIC_UUID,
      BLECharacteristic::PROPERTY_READ |
          BLECharacteristic::PROPERTY_WRITE |
          BLECharacteristic::PROPERTY_WRITE_NR |
          BLECharacteristic::PROPERTY_NOTIFY);
  pCharacteristic->addDescriptor(new BLE2902());
  pCharacteristic->setCallbacks(new AttendlyCharacteristicCallbacks());
  pService->start();

  BLEAdvertising *pAdvertising = BLEDevice::getAdvertising();
  pAdvertising->addServiceUUID(SERVICE_UUID);
  pAdvertising->setScanResponse(true);
  pAdvertising->setMinPreferred(0x06);
  pAdvertising->setMinPreferred(0x12);
  BLEDevice::startAdvertising();

  // 2. BLE Scanner for independent teacher advertisements (50% duty cycle to coexist with GATT)
  pBLEScan = BLEDevice::getScan();
  pBLEScan->setAdvertisedDeviceCallbacks(new PresenceScanCallbacks(), true);
  pBLEScan->setActiveScan(false);
  pBLEScan->setInterval(160);
  pBLEScan->setWindow(80);

  Serial.println("[ESP32] Ready: GATT advertising + Presence scanning active");
}

void loop() {
  unsigned long now = millis();

  // Periodically scan for teacher presence advertisements independently of GATT
  if (now - lastScanMs >= SCAN_INTERVAL_MS) {
    lastScanMs = now;
    Serial.println("[ESP32 SCAN] Scanning for teacher devices");
    pBLEScan->start(SCAN_DURATION_SEC, false);
    pBLEScan->clearResults();
  }

  // Evaluate missing advertisements (independent of GATT connection state)
  if (registeredTeacherId.length() > 0) {
    unsigned long missingMs = now - lastSeenMs;
    if (missingMs >= DEVICE_NOT_DETECTED_MS && presenceState != STATE_DEVICE_NOT_DETECTED) {
      presenceState = STATE_DEVICE_NOT_DETECTED;
      Serial.printf(
          "[ESP32 PRESENCE] DEVICE_NOT_DETECTED (missing >90s, ID=%s)\n",
          registeredTeacherId.c_str());
    } else if (missingMs >= POSSIBLE_EXIT_MS &&
               missingMs < DEVICE_NOT_DETECTED_MS &&
               presenceState == STATE_TEACHER_PRESENT) {
      presenceState = STATE_POSSIBLE_EXIT;
      Serial.printf(
          "[ESP32 PRESENCE] POSSIBLE_EXIT (missing >30s, ID=%s)\n",
          registeredTeacherId.c_str());
    }
  }

  delay(200);
}
