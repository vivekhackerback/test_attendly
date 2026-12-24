/**
 * Configured ESP32 BLE GATT identifiers and timing constants.
 * Update SERVICE_UUID / characteristic UUIDs if your ESP32 firmware uses different UUIDs.
 */
export const ESP32_CONFIG = {
  DEVICE_NAME: 'ATTENDLY_ESP32',
  SERVICE_UUID: '12345678-1234-5678-1234-56789abcdef0',
  WRITE_CHARACTERISTIC_UUID: '12345678-1234-5678-1234-56789abcdef1',
  ACK_CHARACTERISTIC_UUID: '12345678-1234-5678-1234-56789abcdef2',
  SCAN_TIMEOUT_MS: 15000,
  ACK_TIMEOUT_MS: 10000,
  REQUESTED_MTU: 256,
} as const;

export const DEFAULT_EMPLOYEE_ID = 'EMP001';
export const DEFAULT_TEST_MESSAGE = 'Hello from Test Attendly';
