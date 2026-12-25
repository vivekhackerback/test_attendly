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
import {
  AttendancePayload,
  BleStageStatuses,
  ConnectionLifecycleState,
  DiscoveredEsp32Info,
  HeartbeatPayload,
} from '../types/attendance';
import { base64ToUtf8, utf8ToBase64 } from '../utils/base64';

export interface BleDiagnosticSession {
  manager: BleManager;
  device: Device;
  deviceInfo: DiscoveredEsp32Info;
  writeCharacteristic: Characteristic;
  hasAckCharacteristic: boolean;
  negotiatedMtu: number;
}

export type BleStatusTone = 'info' | 'success' | 'error';
export type BleStatusCallback = (message: string, tone?: BleStatusTone) => void;
export type BleStageCallback = (partial: Partial<BleStageStatuses>) => void;
export type BleDeviceCallback = (info: DiscoveredEsp32Info | null) => void;

export interface BleDiagnosticsOptions {
  onStatus?: BleStatusCallback;
  onStage?: BleStageCallback;
  onLifecycleState?: (state: ConnectionLifecycleState) => void;
  onDeviceDiscovered?: BleDeviceCallback;
  onUnexpectedDisconnect?: (reason: string) => void;
  silentBluetoothOff?: boolean;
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
let connectionInProgress = false;
let disconnectSub: Subscription | null = null;
let intentionalDisconnect = false;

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
  console.log('[BLE] Initializing Bluetooth Manager');
  if (sharedBleManager) {
    return sharedBleManager;
  }
  try {
    sharedBleManager = new BleManager();
    return sharedBleManager;
  } catch (initError) {
    logBleError('BLE manager initialization failed (Expo Go is not supported; use a Development Build)', initError);
    throw new Error(
      'BLE manager initialization failed. Ensure you are running an Expo Development Build (not Expo Go).'
    );
  }
}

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

async function checkBluetoothPermissions(
  onStatus?: BleStatusCallback,
  onStage?: BleStageCallback
): Promise<void> {
  console.log('[BLE] Requesting Permissions');
  if (Platform.OS !== 'android') {
    onStage?.({ permission: 'Granted' });
    return;
  }

  const { granted, missing, statusMap } = await checkBluetoothPermissionsGranted();
  console.log('[BLE] Permission status:', statusMap);

  if (granted) {
    onStage?.({ permission: 'Granted' });
    onStatus?.('Bluetooth permissions granted ✓', 'success');
    return;
  }

  const missingLabels = missing.map((p) => p.replace('android.permission.', '')).join(', ');
  onStage?.({ permission: 'Denied' });
  onStatus?.(`Missing permissions: ${missingLabels}`, 'error');
  throw new BluetoothPermissionError(BLUETOOTH_SETTINGS_INSTRUCTION);
}

async function promptAndWaitForBluetoothOn(
  manager: BleManager,
  onStage?: BleStageCallback
): Promise<void> {
  console.log('[BLE] Bluetooth is OFF. Prompting user to enable Bluetooth...');
  onStage?.({ adapter: 'OFF' });

  const userAccepted = await new Promise<boolean>((resolve) => {
    Alert.alert(
      'Bluetooth is Turned Off',
      `Enable Bluetooth to discover ${ESP32_CONFIG.DEVICE_NAME}.`,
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
    throw new Error('Bluetooth is turned OFF.');
  }

  if (Platform.OS === 'android') {
    try {
      await withTimeout(manager.enable(), 5000, 'Native Bluetooth enable timed out.');
      const stateAfterEnable = await manager.state();
      if (stateAfterEnable === State.PoweredOn) {
        onStage?.({ adapter: 'ON' });
        return;
      }
    } catch (enableErr) {
      logBleError('manager.enable() unavailable; opening Bluetooth Settings', enableErr);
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
      if (nextState === State.PoweredOn) {
        finishSuccess();
      }
    }, true);

    appStateSub = AppState.addEventListener('change', (nextAppState) => {
      if (settled || nextAppState !== 'active') return;
      manager
        .state()
        .then((latestState) => {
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

async function checkBleSupportAndEnabled(
  manager: BleManager,
  onStage?: BleStageCallback,
  silentBluetoothOff = false
): Promise<void> {
  console.log('[BLE] Checking Bluetooth State');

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
    if (silentBluetoothOff) {
      onStage?.({ adapter: 'OFF' });
      throw new Error('Bluetooth is turned OFF.');
    }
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
    if (silentBluetoothOff) {
      onStage?.({ adapter: 'OFF' });
      throw new Error('Bluetooth is turned OFF.');
    }
    await promptAndWaitForBluetoothOn(manager, onStage);
  } else {
    onStage?.({ adapter: 'ON' });
  }
}

/**
 * Subscribes to Bluetooth adapter state changes so the app can auto-connect
 * as soon as Bluetooth is enabled.
 */
export function subscribeToBluetoothStateChange(
  onPoweredOn: () => void,
  onPoweredOff?: () => void
): () => void {
  try {
    const manager = getOrCreateBleManager();
    const sub = manager.onStateChange((state) => {
      if (state === State.PoweredOn) {
        onPoweredOn();
      } else if (state === State.PoweredOff) {
        onPoweredOff?.();
      }
    }, false);
    return () => {
      queueMicrotask(() => sub.remove());
    };
  } catch {
    return () => undefined;
  }
}

export function stopActiveScan(manager?: BleManager | null): void {
  const target = manager ?? sharedBleManager;
  if (activeScanInProgress && target) {
    target.stopDeviceScan();
    activeScanInProgress = false;
    console.log('[BLE] Scan stopped.');
  }
}

/**
 * Scans for nearby BLE devices and discovers ATTENDLY_ESP32 by device.name,
 * device.localName, or advertised Service UUID.
 */
async function scanForEsp32(
  manager: BleManager,
  options?: BleDiagnosticsOptions
): Promise<{ device: Device; info: DiscoveredEsp32Info }> {
  const onStatus = options?.onStatus;
  const onStage = options?.onStage;
  const onDeviceDiscovered = options?.onDeviceDiscovered;

  stopActiveScan(manager);

  onStage?.({ scanning: 'Searching' });
  onStatus?.(`Searching for ${ESP32_CONFIG.DEVICE_NAME}...`, 'info');
  console.log('[BLE] Starting Scan');

  return new Promise<{ device: Device; info: DiscoveredEsp32Info }>((resolve, reject) => {
    let settled = false;
    activeScanInProgress = true;
    const seenDevices = new Set<string>();

    const finishStop = () => {
      if (activeScanInProgress) {
        manager.stopDeviceScan();
        activeScanInProgress = false;
      }
    };

    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      finishStop();
      onStage?.({ scanning: 'Timeout' });
      const err = new Error(
        `${ESP32_CONFIG.DEVICE_NAME} not found within ${ESP32_CONFIG.SCAN_TIMEOUT_MS / 1000}s (saw ${seenDevices.size} BLE device(s)).`
      );
      logBleError('Scan timeout', err);
      reject(err);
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
            finishStop();
            onStage?.({ scanning: 'Timeout' });
            logBleError('BLE scan error', error);
            reject(new Error(`BLE scan failed: ${error.reason || error.message}`));
            return;
          }

          if (!device) return;

          const advertisedName = (device.name ?? device.localName ?? '').trim();
          const serviceUUIDs = device.serviceUUIDs ?? [];

          if (!seenDevices.has(device.id)) {
            seenDevices.add(device.id);
            console.log('[BLE] Device Discovered');
            console.log('[BLE] Device Name:', advertisedName || '(unnamed)');
            console.log('[BLE] Device ID:', device.id);
            console.log('[BLE] RSSI:', device.rssi ?? 'N/A');
          }

          const hasMatchingName =
            advertisedName.toLowerCase() === ESP32_CONFIG.DEVICE_NAME.toLowerCase();
          const hasMatchingService = serviceUUIDs.some(
            (uuid) => uuid.toLowerCase() === ESP32_CONFIG.SERVICE_UUID.toLowerCase()
          );

          if (hasMatchingName || hasMatchingService) {
            const info: DiscoveredEsp32Info = {
              name: advertisedName || ESP32_CONFIG.DEVICE_NAME,
              id: device.id,
              rssi: device.rssi ?? null,
              serviceUUIDs,
            };
            console.log('[BLE] Target ESP32 Matched:', info);
            onDeviceDiscovered?.(info);
            onStage?.({ scanning: 'Found' });
            onStatus?.(`ESP32 Found ✓ (${info.name}, RSSI ${info.rssi ?? 'N/A'})`, 'success');
            settled = true;
            clearTimeout(timeout);
            finishStop();
            resolve({ device, info });
          }
        }
      );
    } catch (startErr) {
      settled = true;
      clearTimeout(timeout);
      finishStop();
      onStage?.({ scanning: 'Timeout' });
      logBleError('Failed to start BLE scan', startErr);
      reject(new Error('Failed to start BLE scan.'));
    }
  });
}

async function discoverAndVerifyGatt(
  device: Device,
  onStatus?: BleStatusCallback,
  onStage?: BleStageCallback
): Promise<{
  writeCharacteristic: Characteristic;
  hasAckCharacteristic: boolean;
}> {
  console.log('[BLE] Discovering Services');
  onStage?.({ serviceDiscovery: 'Pending' });

  await device.discoverAllServicesAndCharacteristics();
  const services = await device.services();
  console.log(
    '[BLE] Available Service UUIDs:',
    services.map((s) => s.uuid)
  );

  const targetService = services.find(
    (s) => s.uuid.toLowerCase() === ESP32_CONFIG.SERVICE_UUID.toLowerCase()
  );

  if (!targetService) {
    onStage?.({ serviceDiscovery: 'Failed' });
    throw new Error(`Target Service UUID not found: ${ESP32_CONFIG.SERVICE_UUID}`);
  }

  console.log('[BLE] Target Service Found');
  const characteristics = await targetService.characteristics();
  console.log(
    '[BLE] Target Service Characteristics:',
    characteristics.map((c) => ({
      uuid: c.uuid,
      writableWithResponse: c.isWritableWithResponse,
      writableWithoutResponse: c.isWritableWithoutResponse,
      notifiable: c.isNotifiable,
      indicatable: c.isIndicatable,
    }))
  );

  const writeChar = characteristics.find(
    (c) => c.uuid.toLowerCase() === ESP32_CONFIG.WRITE_CHARACTERISTIC_UUID.toLowerCase()
  );

  if (!writeChar) {
    onStage?.({ serviceDiscovery: 'Failed' });
    throw new Error(
      `Target Characteristic UUID not found: ${ESP32_CONFIG.WRITE_CHARACTERISTIC_UUID}`
    );
  }

  if (!writeChar.isWritableWithResponse && !writeChar.isWritableWithoutResponse) {
    onStage?.({ serviceDiscovery: 'Failed' });
    throw new Error(
      `Characteristic ${writeChar.uuid} does not support WRITE or WRITE_WITHOUT_RESPONSE.`
    );
  }

  console.log('[BLE] Target Characteristic Found');
  const hasAckCharacteristic = Boolean(
    writeChar.isNotifiable || writeChar.isIndicatable
  );

  onStage?.({ serviceDiscovery: 'Found' });
  onStatus?.('Service & Characteristic verified ✓', 'success');

  return { writeCharacteristic: writeChar, hasAckCharacteristic };
}

/**
 * Connects to ATTENDLY_ESP32, monitors unexpected disconnections,
 * discovers GATT services, and verifies the target characteristic.
 */
export async function connectAndVerifyEsp32(
  options?: BleDiagnosticsOptions
): Promise<BleDiagnosticSession> {
  if (connectionInProgress) {
    throw new Error('A BLE connection attempt is already in progress.');
  }

  const onStatus = options?.onStatus;
  const onStage = options?.onStage;
  const onLifecycleState = options?.onLifecycleState;
  const onUnexpectedDisconnect = options?.onUnexpectedDisconnect;

  connectionInProgress = true;
  intentionalDisconnect = false;
  let manager: BleManager | null = null;
  let connectedDevice: Device | null = null;

  try {
    manager = getOrCreateBleManager();
    await checkBleSupportAndEnabled(manager, onStage, Boolean(options?.silentBluetoothOff));
    await checkBluetoothPermissions(onStatus, onStage);

    onLifecycleState?.('SCANNING');
    const { device, info } = await scanForEsp32(manager, options);

    console.log('[BLE] Connecting to ESP32');
    onLifecycleState?.('CONNECTING');
    onStage?.({ connection: 'Connecting' });
    onStatus?.(`Connecting to ${info.name}...`, 'info');

    let negotiatedMtu = 23;
    try {
      connectedDevice = await withTimeout(
        device.connect({ timeout: ESP32_CONFIG.CONNECT_TIMEOUT_MS }),
        ESP32_CONFIG.CONNECT_TIMEOUT_MS + 1000,
        'Connection to ATTENDLY_ESP32 timed out.'
      );
      if (Platform.OS === 'android') {
        connectedDevice = await connectedDevice
          .requestMTU(ESP32_CONFIG.REQUESTED_MTU)
          .catch((mtuErr) => {
            logBleError('MTU request warning (using default MTU)', mtuErr);
            return connectedDevice!;
          });
        negotiatedMtu = connectedDevice.mtu || 23;
      }
      console.log('[BLE] Connection Successful');
      onStage?.({ connection: 'Connected' });
      onStatus?.('ESP32 Connected ✓', 'success');
    } catch (connErr) {
      onStage?.({ connection: 'Disconnected' });
      logBleError('ESP32 connection failed', connErr);
      throw new Error('Failed to connect to ATTENDLY_ESP32.');
    }

    disconnectSub?.remove();
    disconnectSub = connectedDevice.onDisconnected((discErr) => {
      if (intentionalDisconnect) return;
      const reason = discErr
        ? `Unexpected disconnect: ${discErr.reason || discErr.message}`
        : 'ESP32 disconnected unexpectedly.';
      console.warn('[BLE] Unexpected disconnection detected:', reason);
      onStage?.({ connection: 'Disconnected' });
      onUnexpectedDisconnect?.(reason);
    });

    const { writeCharacteristic, hasAckCharacteristic } = await discoverAndVerifyGatt(
      connectedDevice,
      onStatus,
      onStage
    );

    return {
      manager,
      device: connectedDevice,
      deviceInfo: info,
      writeCharacteristic,
      hasAckCharacteristic,
      negotiatedMtu,
    };
  } catch (err) {
    if (connectedDevice) {
      intentionalDisconnect = true;
      await connectedDevice.cancelConnection().catch(() => undefined);
    }
    onStage?.({ connection: 'Disconnected' });
    onLifecycleState?.('ERROR');
    throw err;
  } finally {
    connectionInProgress = false;
  }
}

export async function disconnectEsp32Session(
  session: BleDiagnosticSession | null,
  onStage?: BleStageCallback
): Promise<void> {
  intentionalDisconnect = true;
  disconnectSub?.remove();
  disconnectSub = null;
  stopActiveScan(session?.manager);

  if (session?.device) {
    await session.device.cancelConnection().catch((err) => {
      logBleError('Device disconnect failed', err);
    });
  }
  onStage?.({ connection: 'Disconnected' });
}

export async function cleanupBleSession(
  manager: BleManager,
  device?: Device | null,
  onStage?: BleStageCallback
): Promise<void> {
  intentionalDisconnect = true;
  disconnectSub?.remove();
  disconnectSub = null;
  stopActiveScan(manager);

  if (device) {
    await device.cancelConnection().catch((err) => {
      logBleError('Device disconnect failed', err);
    });
  }
  onStage?.({ connection: 'Disconnected' });
  try {
    manager.destroy();
    if (sharedBleManager === manager) {
      sharedBleManager = null;
    }
    console.log('[BLE] BleManager cleaned up safely.');
  } catch (err) {
    logBleError('BleManager destroy failed', err);
  }
}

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

  console.log('[BLE] Sending Dummy JSON');
  console.log('[BLE] Payload bytes:', utf8Bytes.length, 'Chunks:', chunks.length);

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
    } else if (writeChar.isWritableWithoutResponse) {
      await device.writeCharacteristicWithoutResponseForService(
        ESP32_CONFIG.SERVICE_UUID,
        writeChar.uuid,
        base64Chunk
      );
    } else {
      throw new Error(`Characteristic ${writeChar.uuid} does not support writing.`);
    }
  }

  console.log('[BLE] JSON Successfully Sent');
  return chunks.length;
}

/**
 * Sends a presence heartbeat JSON payload to the connected ESP32 over the writable characteristic.
 */
export async function sendHeartbeatToEsp32(
  session: BleDiagnosticSession,
  deviceId: string
): Promise<HeartbeatPayload> {
  const payload: HeartbeatPayload = {
    action: 'heartbeat',
    device_id: deviceId,
    timestamp: Math.floor(Date.now() / 1000),
    status: 'online',
  };

  console.log('[BLE] Sending Heartbeat:', payload);
  await writeUtf8InChunks(
    session.device,
    session.writeCharacteristic,
    JSON.stringify(payload),
    session.negotiatedMtu
  );
  console.log('[BLE] Heartbeat Sent ✓');
  return payload;
}

export async function sendPayloadToEsp32(
  payload: AttendancePayload,
  session: BleDiagnosticSession,
  options?: BleDiagnosticsOptions
): Promise<Esp32TransmitResult> {
  const { device, writeCharacteristic, hasAckCharacteristic, negotiatedMtu } = session;
  const onStatus = options?.onStatus;
  const onStage = options?.onStage;
  const jsonString = JSON.stringify(payload);

  try {
    onStage?.({ transmission: 'Sending Data' });

    if (!hasAckCharacteristic) {
      onStage?.({ ack: 'Not Supported' });
      const chunksSent = await writeUtf8InChunks(
        device,
        writeCharacteristic,
        jsonString,
        negotiatedMtu
      );
      onStage?.({ transmission: 'Success' });
      onStatus?.('JSON written to ESP32 ✓', 'success');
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
          onStatus?.(`JSON sent (${count} chunk(s)); waiting for ACK...`, 'info');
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
  }
}
