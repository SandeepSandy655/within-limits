#pragma once

#include <Arduino.h>
#if ESP_ARDUINO_VERSION_MAJOR >= 4
#include <BLE.h>
#else
#include <BLEScan.h>
#endif

// The factory UUID/major/minor can be identical on different IndieSemiC tags.
// Show those fields for identification; bind to the one selected radio address.
struct BeaconReading {
  char address[18];
  char uuid[37];
  uint16_t major, minor;
  bool iscService;
  int rssi;
  uint32_t sampledAt;
};

class BeaconReceiver
#if ESP_ARDUINO_VERSION_MAJOR < 4
  : public BLEAdvertisedDeviceCallbacks
#endif
{
public:
  bool begin(const String& selected) {
    discovering = selected == "discover";
    target = selected;
    readings = xQueueCreate(discovering ? 12 : 1, sizeof(BeaconReading));
    if (!readings) return false;
#if ESP_ARDUINO_VERSION_MAJOR >= 4
    BLEScan scan = BLE.getScan();
    scan.setFilterDuplicates(false);
    scan.onResult([this](const BLEAdvertisedDevice& device) { onResult(device); });
#else
    BLEScan& scan = *BLEDevice::getScan();
    scan.setAdvertisedDeviceCallbacks(this, true);
#endif
    // Discovery also requests the scan response, where a tag can put its name.
    scan.setActiveScan(discovering);
    // Listen throughout the interval once enrolled. A missed ISC broadcast can cost seconds.
    scan.setInterval(discovering ? 120 : 50);
    scan.setWindow(discovering ? 90 : 50);
#if ESP_ARDUINO_VERSION_MAJOR >= 4
    return static_cast<bool>(scan.start(0));
#else
    return scan.start(0, nullptr, false);
#endif
  }

#if ESP_ARDUINO_VERSION_MAJOR >= 4
  void onResult(const BLEAdvertisedDevice& device) {
#else
  void onResult(BLEAdvertisedDevice device) override {
#endif
    const String address = device.getAddress().toString();
    if (!discovering && !address.equalsIgnoreCase(target)) return;
    BeaconReading reading{};
    reading.rssi = device.getRSSI();
    if (reading.rssi < -127 || reading.rssi > 20) return;
    reading.sampledAt = millis();
    address.toCharArray(reading.address, sizeof(reading.address));
    if (!discovering) {
      // The selected tag alternates packets. Every reading from its address counts.
      xQueueOverwrite(readings, &reading);
      return;
    }

    static const BLEUUID iscUuid("1a957d0f-78c2-4c95-bfdf-bf483e7b67ac");
    reading.iscService = device.isAdvertisingService(iscUuid);
    if (!reading.iscService && device.getName() == "ISC") {
      static const String iscDataUuid = BLEUUID(uint16_t(0xbbaa)).toString();
      for (size_t i = 0; i < device.getServiceDataCount(); ++i) {
        if (device.getServiceDataUUID(i).toString() == iscDataUuid) {
          reading.iscService = true;
          break;
        }
      }
    }
    if (!reading.iscService) {
#if ESP_ARDUINO_VERSION_MAJOR >= 4
      size_t length = 0;
      const uint8_t* bytes = device.getManufacturerData(&length);
#else
      const String frame = device.getManufacturerData();
      const size_t length = frame.length();
      const auto* bytes = reinterpret_cast<const uint8_t*>(frame.c_str());
#endif
      if (length != 25 || !bytes || bytes[0] != 0x4c || bytes[1] != 0x00 ||
          bytes[2] != 0x02 || bytes[3] != 0x15) return;
      char* cursor = reading.uuid;
      for (int i = 0; i < 16; ++i) {
        if (i == 4 || i == 6 || i == 8 || i == 10) *cursor++ = '-';
        snprintf(cursor, 3, "%02X", bytes[4 + i]);
        cursor += 2;
      }
      reading.major = (bytes[20] << 8) | bytes[21];
      reading.minor = (bytes[22] << 8) | bytes[23];
    }
    xQueueSend(readings, &reading, 0);
  }

  bool take(BeaconReading& reading) {
    return readings && xQueueReceive(readings, &reading, 0) == pdTRUE;
  }

private:
  String target;
  bool discovering = false;
  QueueHandle_t readings = nullptr;
};
