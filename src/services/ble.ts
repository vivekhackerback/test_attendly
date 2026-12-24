import { Alert, AppState, Linking, PermissionsAndroid, Platform } from 'react-native';
import {
  BleError,
  BleManager,
  Characteristic,
  Device,
  ScanMode,
  State,
  Subscription,
} from 'react-native-ble-plx';
import { ESP32_CONFIG } from '../constants/esp32';
import { AttendancePayload, BleStageStatuses } from '../types/attendance';
import { base64ToUtf8, utf8ToBase64 } from '../utils/base64';

export interface BleDiagnosticSession {
  manager: BleManager;
  device: Device;
  writeCharacteristic: Characteristic;
  hasAckCharacteristic: boolean;
  negotiatedMtu: number;
}

export type BleStatusTone = 'info' | 'success' | 'error';
export type BleStatusCallback = (message: string, tone?: BleStatusTone) => void;
export type BleStageCallback = (partial: Partial<BleStageStatuses>) => void;

export interface BleDiagnosticsOptions {
  onStatus?: BleStatusCallback;
  onStage?: BleStageCallback;
}

export interface Esp32TransmitResult {
  ackStatus: 'Received' | 'Not Supported';
  ackMessage: string | null;
  chunksSent: number;
}

export class BluetoothPermissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BluetoothPermissionError';
  }
}

export const BLUETOOTH_SETTINGS_INSTRUCTION =
  'Please allow Bluetooth Scan (Nearby Devices) permission in Android App Settings, then return to Test Attendly.';

let sharedBleManager: BleManager | null = null;
let activeScanInProgress = false;

function formatBleErrorDetails(error: unknown): Record<string, unknown> {
  if (error && typeof error === 'object') {
    const bleErr = error as Partial<BleError> & {
      code?: unknown;
      nativeError?: unknown;
      iosErrorCode?: unknown;
      androidErrorCode?: unknown;
    };
    return {
      message: bleErr.message ?? String(error),
      errorCode: bleErr.errorCode ?? bleErr.code ?? null,
      androidErrorCode: bleErr.androidErrorCode ?? null,
      iosErrorCode: bleErr.iosErrorCode ?? null,
      reason: bleErr.reason ?? null,
      attErrorCode: bleErr.attErrorCode ?? null,
      nativeError: bleErr.nativeError ?? null,
    };
  }
  return { message: String(error) };
}

function logBleError(context: string, error: unknown): void {
  console.error(`[BLE ERROR] ${context}:`, formatBleErrorDetails(error), error);
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function getOrCreateBleManager(): BleManager {
  if (sharedBleManager) {
    console.log('[BLE] BLE manager initialized: true (reusing existing instance)');
    return sharedBleManager;
  }
  try {
    sharedBleManager = new BleManager();
    console.log('[BLE] BLE manager initialized: true (new instance)');
    return sharedBleManager;
  } catch (initError) {
    console.log('[BLE] BLE manager initialized: false');
    logBleError('BLE manager initialization failed', initError);
    throw new Error('BLE manager initialization failed.');
  }
}

/**
 * Returns the runtime Android permissions required for BLE on the current OS version.
 */
export function getRequiredBluetoothPermissions() {
  if (Platform.OS !== 'android') {
    return [];
  }
  const apiLevel =
    typeof Platform.Version === 'number' ? Platform.Version : Number(Platform.Version);

  if (apiLevel >= 31) {
    return [
      PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN,
      PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
    ];
  }

  return [PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION];
}

/**
 * Checks whether all required Bluetooth permissions are currently granted without prompting.
 */
export async function checkBluetoothPermissionsGranted(): Promise<{
  granted: boolean;
  missing: string[];
  statusMap: Record<string, boolean>;
}> {
  if (Platform.OS !== 'android') {
    return { granted: true, missing: [], statusMap: {} };
  }

  const required = getRequiredBluetoothPermissions();
  const statusMap: Record<string, boolean> = {};
  const missing: string[] = [];

  for (const permission of required) {
    const isGranted = await PermissionsAndroid.check(permission);
    statusMap[permission] = isGranted;
    if (!isGranted) {
      missing.push(permission);
    }
  }

  return {
    granted: missing.length === 0,
    missing,
    statusMap,
  };
}

/**
 * Verifies Android Bluetooth (Nearby Devices) / Location permissions are granted.
 * If any required permission is missing, stops immediately and throws BluetoothPermissionError.
 */
async function checkBluetoothPermissions(
  onStatus?: BleStatusCallback,
  onStage?: BleStageCallback
): Promise<void> {
  if (Platform.OS !== 'android') {
    console.log('[BLE] Permission status: iOS handles BLE permission via Info.plist / adapter state.');
    onStage?.({ permission: 'Granted' });
    onStatus?.('iOS BLE permissions handled by system', 'info');
    return;
  }

  const apiLevel =
    typeof Platform.Version === 'number' ? Platform.Version : Number(Platform.Version);
  console.log('[BLE] Android API level:', apiLevel);
  console.log('[BLE] AppState before permission check:', AppState.currentState);
  onStatus?.(`Android API ${apiLevel} | AppState: ${AppState.currentState}`, 'info');

  const { granted, missing, statusMap } = await checkBluetoothPermissionsGranted();
  console.log('[BLE] Permission status:', statusMap);

  if (granted) {
    console.log('[BLE] All required Bluetooth permissions are granted.');
    onStage?.({ permission: 'Granted' });
    onStatus?.('Bluetooth permissions granted ✓', 'success');
    return;
  }

  const missingLabels = missing.map((p) => p.replace('android.permission.', '')).join(', ');
  console.log('[BLE] Permission denied reason: Missing permissions:', missingLabels);
  console.log('[BLE] Should open Android settings: true');
  onStage?.({ permission: 'Denied' });
  onStatus?.(`Missing permissions: ${missingLabels}`, 'error');
  throw new BluetoothPermissionError(BLUETOOTH_SETTINGS_INSTRUCTION);
}

/**
 * Prompts the user to enable Bluetooth when PoweredOff and waits until PoweredOn.
 */
async function promptAndWaitForBluetoothOn(
  manager: BleManager,
  onStage?: BleStageCallback
): Promise<void> {
  console.log('[BLE] Bluetooth is OFF. Showing Enable Bluetooth dialog...');
  onStage?.({ adapter: 'OFF' });

  const userAccepted = await new Promise<boolean>((resolve) => {
    Alert.alert(
      'Bluetooth is Turned Off',
      `Enable Bluetooth to scan for ${ESP32_CONFIG.DEVICE_NAME}.`,
      [
        {
          text: 'Cancel',
          style: 'cancel',
          onPress: () => resolve(false),
        },
        {
          text: 'Enable Bluetooth',
          onPress: () => resolve(true),
        },
      ],
      { cancelable: false }
    );
  });

  if (!userAccepted) {
    console.log('[BLE] User cancelled Enable Bluetooth dialog.');
    throw new Error('Bluetooth is turned OFF.');
  }

  if (Platform.OS === 'android') {
    try {
      console.log('[BLE] Attempting manager.enable() on Android...');
      await withTimeout(
        manager.enable(),
        5000,
        'Native Bluetooth enable request timed out.'
      );
      const stateAfterEnable = await manager.state();
      console.log('[BLE] Bluetooth state after manager.enable():', stateAfterEnable);
      if (stateAfterEnable === State.PoweredOn) {
        onStage?.({ adapter: 'ON' });
        return;
      }
    } catch (enableErr) {
      logBleError('manager.enable() unavailable or rejected; opening Bluetooth Settings', enableErr);
    }

    await Linking.sendIntent('android.settings.BLUETOOTH_SETTINGS').catch(() =>
      Linking.openSettings()
    );
  } else {
    await Linking.openSettings();
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let stateSub: Subscription | null = null;
    let appStateSub: { remove: () => void } | null = null;

    const cleanup = () => {
      clearTimeout(timeout);
      queueMicrotask(() => stateSub?.remove());
      appStateSub?.remove();
    };

    const finishSuccess = () => {
      if (settled) return;
      settled = true;
      cleanup();
      onStage?.({ adapter: 'ON' });
      resolve();
    };

    const finishError = (message: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      onStage?.({ adapter: 'OFF' });
      reject(new Error(message));
    };

    const timeout = setTimeout(() => {
      finishError('Bluetooth is turned OFF.');
    }, 30000);

    stateSub = manager.onStateChange((nextState) => {
      if (settled) return;
      console.log('[BLE] Bluetooth state while waiting to enable:', nextState);
      if (nextState === State.PoweredOn) {
        finishSuccess();
      }
    }, true);

    appStateSub = AppState.addEventListener('change', (nextAppState) => {
      if (settled || nextAppState !== 'active') return;
      manager
        .state()
        .then((latestState) => {
          console.log('[BLE] Bluetooth state on return to app:', latestState);
          if (latestState === State.PoweredOn) {
            finishSuccess();
          } else if (latestState === State.PoweredOff) {
            finishError('Bluetooth is turned OFF.');
          }
        })
        .catch((err) => {
          logBleError('Failed to check Bluetooth state on return', err);
        });
    });
  });
}

/**
 * Verifies BLE support and waits until the adapter reports PoweredOn.
 */
async function checkBleSupportAndEnabled(
  manager: BleManager,
  onStage?: BleStageCallback
): Promise<void> {
  console.log('[BLE] Checking BLE support and adapter state...');

  const currentState = await withTimeout(
    manager.state(),
    5000,
    'Timed out reading Bluetooth adapter state.'
  );

  console.log('[BLE] Bluetooth adapter state:', currentState);

  if (currentState === State.PoweredOn) {
    onStage?.({ adapter: 'ON' });
    return;
  }

  if (currentState === State.Unsupported) {
    onStage?.({ adapter: 'OFF' });
    throw new Error('BLE is not supported on this device.');
  }

  if (currentState === State.Unauthorized) {
    onStage?.({ permission: 'Denied', adapter: 'OFF' });
    throw new BluetoothPermissionError(BLUETOOTH_SETTINGS_INSTRUCTION);
  }

  if (currentState === State.PoweredOff) {
    await promptAndWaitForBluetoothOn(manager, onStage);
    return;
  }

  const readyOrOffState = await new Promise<State>((resolve, reject) => {
    let settled = false;
    let subscription: Subscription | null = null;

    const cleanup = () => {
      clearTimeout(timeout);
      queueMicrotask(() => subscription?.remove());
    };

    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Bluetooth adapter did not become ready in time.'));
    }, 5000);

    subscription = manager.onStateChange((nextState) => {
      if (settled) return;
      console.log('[BLE] Bluetooth state changed:', nextState);

      if (nextState === State.PoweredOn || nextState === State.PoweredOff) {
        settled = true;
        cleanup();
        resolve(nextState);
      } else if (nextState === State.Unsupported) {
        settled = true;
        cleanup();
        reject(new Error('BLE is not supported on this device.'));
      } else if (nextState === State.Unauthorized) {
        settled = true;
        cleanup();
        reject(new BluetoothPermissionError(BLUETOOTH_SETTINGS_INSTRUCTION));
      }
    }, true);
  });

  if (readyOrOffState === State.PoweredOff) {
    await promptAndWaitForBluetoothOn(manager, onStage);
  } else {
    onStage?.({ adapter: 'ON' });
  }
}

/**
 * Scans automatically for ATTENDLY_ESP32 by advertised name (or localName) without
 * requiring a service UUID advertisement filter, and stops immediately upon discovery.
 */
async function scanForEsp32(
  manager: BleManager,
  onStatus?: BleStatusCallback,
  onStage?: BleStageCallback
): Promise<Device> {
  if (activeScanInProgress) {
    console.log('[BLE] Stopping previous active scan before starting a new one...');
    manager.stopDeviceScan();
    activeScanInProgress = false;
  }

  const stateBeforeScan = await withTimeout(
    manager.state(),
    5000,
    'Timed out reading Bluetooth adapter state before scanning.'
  );
  console.log('[BLE] Bluetooth adapter state before scanning:', stateBeforeScan);
  onStatus?.(`Adapter state before scan: ${stateBeforeScan}`, 'info');

  if (stateBeforeScan !== State.PoweredOn) {
    await checkBleSupportAndEnabled(manager, onStage);
  }

  onStage?.({ scanning: 'Searching' });
  onStatus?.(`Searching for ${ESP32_CONFIG.DEVICE_NAME}...`, 'info');
  console.log('[BLE] Starting BLE scan...', {
    targetName: ESP32_CONFIG.DEVICE_NAME,
    targetServiceUUID: ESP32_CONFIG.SERVICE_UUID,
    scanMode: 'LowLatency',
    timeoutMs: ESP32_CONFIG.SCAN_TIMEOUT_MS,
  });

  return new Promise<Device>((resolve, reject) => {
    let settled = false;
    activeScanInProgress = true;
    const seenDevices = new Map<string, string>();

    const stopScan = () => {
      if (activeScanInProgress) {
        manager.stopDeviceScan();
        activeScanInProgress = false;
      }
    };

    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      stopScan();
      onStage?.({ scanning: 'Timeout' });
      console.log('[BLE] ESP32 found: false (scan timed out)');
      console.log(`[BLE] Total unique BLE devices seen during scan: ${seenDevices.size}`);
      onStatus?.(
        `Scan timed out after ${ESP32_CONFIG.SCAN_TIMEOUT_MS / 1000}s (saw ${seenDevices.size} device(s))`,
        'error'
      );
      const timeoutErr = new Error(
        `${ESP32_CONFIG.DEVICE_NAME} not found within ${ESP32_CONFIG.SCAN_TIMEOUT_MS / 1000}s.`
      );
      logBleError('Scan timeout', timeoutErr);
      reject(timeoutErr);
    }, ESP32_CONFIG.SCAN_TIMEOUT_MS);

    try {
      manager.startDeviceScan(
        null,
        { scanMode: ScanMode.LowLatency, allowDuplicates: true },
        (error, device) => {
          if (settled) return;

          if (error) {
            settled = true;
            clearTimeout(timeout);
            stopScan();
            onStage?.({ scanning: 'Timeout' });
            logBleError('BLE scan failed', error);
            reject(new Error(`BLE scan failed: ${error.reason || error.message}`));
            return;
          }

          if (!device) return;

          const advertisedName = (device.name ?? device.localName ?? '').trim();
          const deviceSummary = `${advertisedName}|${(device.serviceUUIDs ?? []).join(',')}`;
          if (seenDevices.get(device.id) !== deviceSummary) {
            seenDevices.set(device.id, deviceSummary);
            console.log('[BLE] Discovered device:', {
              name: device.name ?? null,
              localName: device.localName ?? null,
              id: device.id,
              rssi: device.rssi ?? null,
              serviceUUIDs: device.serviceUUIDs ?? [],
            });
          }

          const hasMatchingName =
            advertisedName.toLowerCase() === ESP32_CONFIG.DEVICE_NAME.toLowerCase();
          const hasMatchingService =
            device.serviceUUIDs?.some(
              (uuid) => uuid.toLowerCase() === ESP32_CONFIG.SERVICE_UUID.toLowerCase()
            ) ?? false;

          if (hasMatchingName || hasMatchingService) {
            console.log('[BLE] ESP32 found: true', {
              deviceName: advertisedName || '(unnamed)',
              deviceId: device.id,
              rssi: device.rssi ?? null,
              matchedBy: hasMatchingName ? 'name' : 'serviceUUID',
            });
            onStage?.({ scanning: 'Found' });
            onStatus?.('ESP32 Found ✓', 'success');
            settled = true;
            clearTimeout(timeout);
            stopScan();
            resolve(device);
          }
        }
      );
      console.log('[BLE] BLE scan started successfully.');
    } catch (startError) {
      settled = true;
      clearTimeout(timeout);
      stopScan();
      onStage?.({ scanning: 'Timeout' });
      logBleError('Failed to start BLE scan', startError);
      reject(new Error('Failed to start BLE scan.'));
    }
  });
}

/**
 * Discovers all GATT services and characteristics, logs them, and verifies
 * the configured writable characteristic and optional ACK characteristic.
 */
async function verifyEsp32Gatt(
  device: Device,
  onStatus?: BleStatusCallback
): Promise<{
  writeCharacteristic: Characteristic;
  hasAckCharacteristic: boolean;
}> {
  console.log('[BLE] Discovering GATT services and characteristics...', {
    deviceId: device.id,
    configuredServiceUUID: ESP32_CONFIG.SERVICE_UUID,
  });

  await device.discoverAllServicesAndCharacteristics();
  const services = await device.services();
  console.log(
    '[BLE] Discovered GATT service UUIDs:',
    services.map((s) => s.uuid)
  );

  let writeChar: Characteristic | undefined;
  let hasAckCharacteristic = false;

  for (const service of services) {
    const chars = await service.characteristics();
    console.log(`[BLE] Service ${service.uuid} characteristics:`, [
      ...chars.map((c) => ({
        uuid: c.uuid,
        isWritableWithResponse: c.isWritableWithResponse,
        isWritableWithoutResponse: c.isWritableWithoutResponse,
        isNotifiable: c.isNotifiable,
        isIndicatable: c.isIndicatable,
      })),
    ]);

    if (service.uuid.toLowerCase() === ESP32_CONFIG.SERVICE_UUID.toLowerCase()) {
      writeChar = chars.find(
        (c) => c.uuid.toLowerCase() === ESP32_CONFIG.WRITE_CHARACTERISTIC_UUID.toLowerCase()
      );
      const ackChar = chars.find(
        (c) => c.uuid.toLowerCase() === ESP32_CONFIG.ACK_CHARACTERISTIC_UUID.toLowerCase()
      );
      hasAckCharacteristic = Boolean(ackChar && (ackChar.isNotifiable || ackChar.isIndicatable));
    }
  }

  if (!writeChar) {
    throw new Error('Configured ESP32 write characteristic not found.');
  }

  if (!writeChar.isWritableWithResponse && !writeChar.isWritableWithoutResponse) {
    throw new Error('Configured ESP32 characteristic is not writable.');
  }

  onStatus?.(
    `GATT verified (${services.length} services, ACK: ${hasAckCharacteristic ? 'supported' : 'not present'})`,
    'info'
  );

  return { writeCharacteristic: writeChar, hasAckCharacteristic };
}

/**
 * Runs sequential Bluetooth diagnostics:
 * permissions, BLE support, adapter state, BleManager init, scan, ESP32 discovery,
 * connection, and GATT service/characteristic verification.
 */
export async function runBluetoothDiagnostics(
  options?: BleDiagnosticsOptions
): Promise<BleDiagnosticSession> {
  const onStatus = options?.onStatus;
  const onStage = options?.onStage;
  console.log('========== BLUETOOTH DEBUG START ==========');
  let manager: BleManager | null = null;
  let connectedDevice: Device | null = null;

  try {
    // 1. Check Bluetooth permissions
    await checkBluetoothPermissions(onStatus, onStage);

    // 2. Initialize or reuse BLE Manager
    manager = getOrCreateBleManager();
    const stateAfterInit = await withTimeout(
      manager.state(),
      5000,
      'Timed out reading Bluetooth adapter state after initialization.'
    );
    console.log('[BLE] Bluetooth adapter state after initialization:', stateAfterInit);
    onStatus?.(`BLE manager ready (state: ${stateAfterInit})`, 'info');

    // 3. Ensure Bluetooth adapter is PoweredOn
    await checkBleSupportAndEnabled(manager, onStage);

    // 4. Scan for ATTENDLY_ESP32
    const discoveredDevice = await scanForEsp32(manager, onStatus, onStage);

    // 5. Connect automatically to ATTENDLY_ESP32
    console.log('[BLE] Connecting to ESP32...', {
      deviceName: discoveredDevice.name ?? discoveredDevice.localName ?? '(unnamed)',
      deviceId: discoveredDevice.id,
    });
    onStatus?.(`Connecting to ${discoveredDevice.name || discoveredDevice.id}...`, 'info');

    let negotiatedMtu = 23;
    try {
      connectedDevice = await discoveredDevice.connect();
      if (Platform.OS === 'android') {
        connectedDevice = await connectedDevice
          .requestMTU(ESP32_CONFIG.REQUESTED_MTU)
          .catch((mtuErr) => {
            logBleError('MTU request warning (using default MTU)', mtuErr);
            return connectedDevice!;
          });
        negotiatedMtu = connectedDevice.mtu || 23;
      }
      onStage?.({ connection: 'Connected' });
      onStatus?.('ESP32 Connected ✓', 'success');
      console.log('[BLE] ESP32 connection succeeded:', {
        deviceId: connectedDevice.id,
        negotiatedMtu,
      });
    } catch (connError) {
      onStage?.({ connection: 'Disconnected' });
      logBleError('ESP32 connection rejected', connError);
      throw new Error('ESP32 connection rejected.');
    }

    // 6. Discover GATT services & verify writable/ACK characteristics
    const { writeCharacteristic, hasAckCharacteristic } = await verifyEsp32Gatt(
      connectedDevice,
      onStatus
    );

    console.log('[BLE] All Bluetooth diagnostic checks passed.');
    return {
      manager,
      device: connectedDevice,
      writeCharacteristic,
      hasAckCharacteristic,
      negotiatedMtu,
    };
  } catch (error) {
    if (manager) {
      await cleanupBleSession(manager, connectedDevice, onStage);
    }
    console.log('========== BLUETOOTH DEBUG END ==========');
    throw error;
  }
}

/**
 * Cleanly stops active scanning, disconnects the ESP32, and destroys the BleManager
 * safely so subsequent submissions start cleanly without restarting the app.
 */
export async function cleanupBleSession(
  manager: BleManager,
  device?: Device | null,
  onStage?: BleStageCallback
): Promise<void> {
  try {
    if (activeScanInProgress) {
      manager.stopDeviceScan();
      activeScanInProgress = false;
    }
    if (device) {
      await device.cancelConnection().catch((err) => {
        logBleError('Device disconnect failed', err);
      });
    }
    onStage?.({ connection: 'Disconnected' });
    manager.destroy();
    if (sharedBleManager === manager) {
      sharedBleManager = null;
    }
    console.log('[BLE] BleManager disconnected and destroyed cleanly.');
  } catch (err) {
    logBleError('BLE cleanup failed', err);
  }
}

/**
 * Writes UTF-8 payload in MTU-safe chunks using Base64 encoding required by react-native-ble-plx.
 */
async function writeUtf8InChunks(
  device: Device,
  writeChar: Characteristic,
  jsonString: string,
  negotiatedMtu: number
): Promise<number> {
  const utf8Bytes = new TextEncoder().encode(jsonString);
  const maxChunkSize = Math.max(20, negotiatedMtu - 3);
  const chunks: Uint8Array[] = [];

  for (let offset = 0; offset < utf8Bytes.length; offset += maxChunkSize) {
    chunks.push(utf8Bytes.slice(offset, offset + maxChunkSize));
  }

  console.log('[BLE] Writing JSON payload to ESP32...', {
    totalBytes: utf8Bytes.length,
    maxChunkBytes: maxChunkSize,
    chunkCount: chunks.length,
    characteristicUUID: writeChar.uuid,
    withResponse: writeChar.isWritableWithResponse,
  });

  const decoder = new TextDecoder();
  for (let i = 0; i < chunks.length; i++) {
    const chunkText = decoder.decode(chunks[i]);
    const base64Chunk = utf8ToBase64(chunkText);

    if (writeChar.isWritableWithResponse) {
      await device.writeCharacteristicWithResponseForService(
        ESP32_CONFIG.SERVICE_UUID,
        writeChar.uuid,
        base64Chunk
      );
    } else {
      await device.writeCharacteristicWithoutResponseForService(
        ESP32_CONFIG.SERVICE_UUID,
        writeChar.uuid,
        base64Chunk
      );
    }
    console.log(`[BLE] Sent chunk ${i + 1}/${chunks.length} (${chunks[i].length} bytes)`);
  }

  return chunks.length;
}

/**
 * Sends the dummy JSON payload to the connected ESP32, waits for ACK if supported,
 * and cleans up all BLE resources afterwards.
 */
export async function sendPayloadToEsp32(
  payload: AttendancePayload,
  session: BleDiagnosticSession,
  options?: BleDiagnosticsOptions
): Promise<Esp32TransmitResult> {
  const { manager, device, writeCharacteristic, hasAckCharacteristic, negotiatedMtu } = session;
  const onStatus = options?.onStatus;
  const onStage = options?.onStage;
  const jsonString = JSON.stringify(payload);

  try {
    onStage?.({ transmission: 'Pending' });

    if (!hasAckCharacteristic) {
      onStage?.({ ack: 'Not Supported' });
      const chunksSent = await writeUtf8InChunks(
        device,
        writeCharacteristic,
        jsonString,
        negotiatedMtu
      );
      onStage?.({ transmission: 'Success' });
      onStatus?.('JSON written to ESP32 (firmware ACK not supported)', 'success');
      return { ackStatus: 'Not Supported', ackMessage: null, chunksSent };
    }

    let ackSubscription: Subscription | null = null;
    let chunksSent = 0;

    const ackMessage = await new Promise<string>((resolve, reject) => {
      let settled = false;

      const cleanupSub = () => {
        clearTimeout(timeout);
        queueMicrotask(() => ackSubscription?.remove());
      };

      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanupSub();
        onStage?.({ ack: 'Timeout' });
        const timeoutErr = new Error('Timed out waiting for ESP32 acknowledgement.');
        logBleError('ESP32 ACK timeout', timeoutErr);
        reject(timeoutErr);
      }, ESP32_CONFIG.ACK_TIMEOUT_MS);

      ackSubscription = device.monitorCharacteristicForService(
        ESP32_CONFIG.SERVICE_UUID,
        ESP32_CONFIG.ACK_CHARACTERISTIC_UUID,
        (error, characteristic) => {
          if (settled) return;

          if (error) {
            settled = true;
            cleanupSub();
            onStage?.({ ack: 'Timeout' });
            logBleError('ESP32 ACK monitor error', error);
            reject(new Error('Failed while waiting for ESP32 acknowledgement.'));
            return;
          }

          if (characteristic?.value) {
            const decoded = base64ToUtf8(characteristic.value).trim();
            if (decoded.length > 0) {
              console.log('[BLE] ESP32 ACK received:', decoded);
              onStage?.({ ack: 'Received' });
              settled = true;
              cleanupSub();
              resolve(decoded);
            }
          }
        }
      );

      writeUtf8InChunks(device, writeCharacteristic, jsonString, negotiatedMtu)
        .then((count) => {
          chunksSent = count;
          onStage?.({ transmission: 'Success' });
          onStatus?.(`JSON written (${count} chunk(s)); waiting for ESP32 ACK...`, 'info');
        })
        .catch((writeError: unknown) => {
          if (settled) return;
          settled = true;
          cleanupSub();
          onStage?.({ transmission: 'Failed' });
          logBleError('Characteristic write failed', writeError);
          reject(new Error('JSON transmission failed.'));
        });
    });

    return { ackStatus: 'Received', ackMessage, chunksSent };
  } catch (err) {
    onStage?.({ transmission: 'Failed' });
    throw err;
  } finally {
    await cleanupBleSession(manager, device, onStage);
    console.log('========== BLUETOOTH DEBUG END ==========');
  }
}
