import { Alert, AppState, Linking, PermissionsAndroid, Platform } from 'react-native';
import { BleError, BleManager, Device, ScanMode, State, Subscription } from 'react-native-ble-plx';
import { ESP32_CONFIG } from '../constants/esp32';
import { AttendancePayload } from '../types/attendance';
import { base64ToUtf8, utf8ToBase64 } from '../utils/base64';

export interface BleDiagnosticSession {
  manager: BleManager;
  device: Device;
}

export type BleStatusTone = 'info' | 'success' | 'error';

export type BleStatusCallback = (message: string, tone?: BleStatusTone) => void;

export interface BleDiagnosticsOptions {
  onStatus?: BleStatusCallback;
}

let sharedBleManager: BleManager | null = null;
let activeScanInProgress = false;
let inFlightPermissionRequest: Promise<void> | null = null;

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

async function requestSinglePermissionWithFallback(
  permission: (typeof PermissionsAndroid.PERMISSIONS)[keyof typeof PermissionsAndroid.PERMISSIONS],
  shortName: string,
  onStatus?: BleStatusCallback
): Promise<string> {
  // Allow MainActivity focus to settle after any preceding GPS permission dialog
  await new Promise((resolve) => setTimeout(resolve, 150));

  return new Promise<string>((resolve) => {
    let settled = false;

    const fallbackTimer = setTimeout(() => {
      if (settled) return;
      console.warn(
        `[BLE] PermissionsAndroid.request(${shortName}) did not return within 5s; offering App Settings fallback.`
      );
      onStatus?.(`${shortName} prompt stalled — tap Open Settings to allow`, 'error');

      Alert.alert(
        'Nearby Devices Permission Required',
        `Please allow "${shortName}" (Nearby devices) in Android App Settings, then return to Test Attendly.`,
        [
          {
            text: 'Cancel',
            style: 'cancel',
            onPress: () => {
              if (settled) return;
              settled = true;
              resolve(PermissionsAndroid.RESULTS.DENIED);
            },
          },
          {
            text: 'Open Settings',
            onPress: () => {
              const sub = AppState.addEventListener('change', (nextState) => {
                if (settled || nextState !== 'active') return;
                sub.remove();
                PermissionsAndroid.check(permission)
                  .then((isGranted) => {
                    if (settled) return;
                    settled = true;
                    resolve(
                      isGranted
                        ? PermissionsAndroid.RESULTS.GRANTED
                        : PermissionsAndroid.RESULTS.DENIED
                    );
                  })
                  .catch(() => {
                    if (settled) return;
                    settled = true;
                    resolve(PermissionsAndroid.RESULTS.DENIED);
                  });
              });

              Linking.openSettings().catch(() => {
                sub.remove();
                if (settled) return;
                settled = true;
                resolve(PermissionsAndroid.RESULTS.DENIED);
              });
            },
          },
        ],
        { cancelable: false }
      );
    }, 5000);

    PermissionsAndroid.request(permission)
      .then((result) => {
        if (settled) return;
        settled = true;
        clearTimeout(fallbackTimer);
        resolve(result);
      })
      .catch((err) => {
        logBleError(`PermissionsAndroid.request(${shortName}) error`, err);
        if (settled) return;
        settled = true;
        clearTimeout(fallbackTimer);
        resolve(PermissionsAndroid.RESULTS.DENIED);
      });
  });
}

/**
 * Checks Android Bluetooth (Nearby Devices) and Location permissions required for BLE.
 * Prevents concurrent permission dialogs, requests only missing permissions,
 * and handles GRANTED, DENIED, and NEVER_ASK_AGAIN per permission without an arbitrary timeout.
 */
async function checkAndRequestPermissions(onStatus?: BleStatusCallback): Promise<void> {
  if (Platform.OS !== 'android') {
    console.log('[BLE] Permission status: iOS handles BLE permission via Info.plist / adapter state.');
    onStatus?.('iOS BLE permissions handled by system', 'info');
    return;
  }

  if (inFlightPermissionRequest) {
    console.log('[BLE] Permission request already in progress; awaiting existing request.');
    return inFlightPermissionRequest;
  }

  inFlightPermissionRequest = (async () => {
    const apiLevel =
      typeof Platform.Version === 'number' ? Platform.Version : Number(Platform.Version);
    console.log('[BLE] Android API level:', apiLevel);
    console.log('[BLE] AppState before permission check:', AppState.currentState);
    onStatus?.(`Android API ${apiLevel} | AppState: ${AppState.currentState}`, 'info');

    const nearbyPermissions =
      apiLevel >= 31
        ? [
            PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN,
            PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
          ]
        : [];

    const locationPermission = PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION;
    const requiredPermissions = [...nearbyPermissions, locationPermission];

    const preCheckStatus: Record<string, boolean> = {};
    const missingPermissions: typeof requiredPermissions = [];

    for (const permission of requiredPermissions) {
      const granted = await PermissionsAndroid.check(permission);
      preCheckStatus[permission] = granted;
      if (!granted) {
        missingPermissions.push(permission);
      }
    }

    console.log('[BLE] Permission status (before request):', preCheckStatus);

    if (missingPermissions.length === 0) {
      console.log('[BLE] All required Bluetooth/Location permissions are already granted.');
      onStatus?.('BLE & Location permissions already granted', 'success');
      return;
    }

    if (AppState.currentState !== 'active') {
      const reason = `AppState is "${AppState.currentState}", so Android cannot display the permission dialog.`;
      console.error('[BLE ERROR] Permission dialog blocked:', reason);
      console.log('[BLE] Should open Android settings:', false);
      throw new Error('Cannot request Bluetooth permissions while app is not active.');
    }

    console.log('[BLE] Permission request started.');
    console.log('[BLE] Requesting missing permissions:', missingPermissions);

    const results: Record<string, string> = {};
    for (const permission of missingPermissions) {
      const shortName = permission.replace('android.permission.', '');
      console.log(`[BLE] Requesting permission: ${permission}...`);
      onStatus?.(`Requesting ${shortName}...`, 'info');
      const result = await requestSinglePermissionWithFallback(permission, shortName, onStatus);
      results[permission] = result;
      console.log(`[BLE] Permission result for ${permission}:`, result);
      onStatus?.(
        `${shortName}: ${result}`,
        result === PermissionsAndroid.RESULTS.GRANTED ? 'success' : 'error'
      );
    }

    console.log('[BLE] Permission request completed.');

    const deniedPermissions: string[] = [];
    const neverAskAgainPermissions: string[] = [];

    for (const permission of missingPermissions) {
      const result = results[permission];

      if (result === PermissionsAndroid.RESULTS.GRANTED) {
        continue;
      }
      if (result === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN) {
        neverAskAgainPermissions.push(permission);
      } else {
        deniedPermissions.push(permission);
      }
    }

    const shouldOpenSettings = neverAskAgainPermissions.length > 0;
    console.log('[BLE] Should open Android settings:', shouldOpenSettings);

    if (shouldOpenSettings) {
      const reason = `Permissions set to NEVER_ASK_AGAIN: ${neverAskAgainPermissions.join(', ')}`;
      console.log('[BLE] Permission denied reason:', reason);
      throw new Error(
        'Bluetooth permission permanently denied. Please enable Nearby Devices in Android Settings.'
      );
    }

    if (deniedPermissions.length > 0) {
      const reason = `Permissions denied by user: ${deniedPermissions.join(', ')}`;
      console.log('[BLE] Permission denied reason:', reason);
      throw new Error('Bluetooth permission denied.');
    }
  })();

  try {
    await inFlightPermissionRequest;
  } finally {
    inFlightPermissionRequest = null;
  }
}

/**
 * Prompts the user with a dialog to enable Bluetooth, attempts native enable / opens
 * Bluetooth settings if needed, and resolves once the adapter reaches PoweredOn.
 */
async function promptAndWaitForBluetoothOn(manager: BleManager): Promise<void> {
  console.log('[BLE] Bluetooth is OFF. Showing Enable Bluetooth dialog...');

  const userAccepted = await new Promise<boolean>((resolve) => {
    Alert.alert(
      'Bluetooth is Turned Off',
      'Enable Bluetooth to scan for nearby ESP32 devices.',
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
      resolve();
    };

    const finishError = (message: string) => {
      if (settled) return;
      settled = true;
      cleanup();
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
 * Checks BLE support and waits briefly if adapter state is Unknown/Resetting.
 * Prompts the user to enable Bluetooth if it is PoweredOff.
 */
async function checkBleSupportAndEnabled(manager: BleManager): Promise<void> {
  console.log('[BLE] Checking BLE support and adapter state...');

  const currentState = await withTimeout(
    manager.state(),
    5000,
    'Timed out reading Bluetooth adapter state.'
  );

  console.log('[BLE] Bluetooth adapter state after permissions granted:', currentState);

  if (currentState === State.PoweredOn) {
    return;
  }

  if (currentState === State.Unsupported) {
    throw new Error('BLE is not supported on this device.');
  }

  if (currentState === State.Unauthorized) {
    throw new Error('Bluetooth permission denied.');
  }

  if (currentState === State.PoweredOff) {
    await promptAndWaitForBluetoothOn(manager);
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
        reject(new Error('Bluetooth permission denied.'));
      }
    }, true);
  });

  if (readyOrOffState === State.PoweredOff) {
    await promptAndWaitForBluetoothOn(manager);
  }
}

/**
 * Starts a single BLE scan in LowLatency mode and discovers the configured ESP32 device.
 */
async function scanForEsp32(
  manager: BleManager,
  onStatus?: BleStatusCallback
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
    await checkBleSupportAndEnabled(manager);
  }

  console.log('[BLE] Starting BLE scan...', {
    targetName: ESP32_CONFIG.DEVICE_NAME,
    targetServiceUUID: ESP32_CONFIG.SERVICE_UUID,
    scanMode: 'LowLatency',
    timeoutMs: ESP32_CONFIG.SCAN_TIMEOUT_MS,
  });
  onStatus?.(
    `Scanning (${ESP32_CONFIG.SCAN_TIMEOUT_MS / 1000}s) for "${ESP32_CONFIG.DEVICE_NAME}"...`,
    'info'
  );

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
      console.log('[BLE] ESP32 found: false (scan timed out)');
      console.log(`[BLE] Total unique BLE devices seen during scan: ${seenDevices.size}`);
      onStatus?.(
        `Scan timed out (saw ${seenDevices.size} BLE device(s), no ESP32 match)`,
        'error'
      );
      const timeoutErr = new Error('Bluetooth scan timed out. ESP32 device not found.');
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
            onStatus?.(
              `Found: ${advertisedName || '(unnamed)'} [${device.id}] RSSI ${device.rssi ?? '?'}`,
              'info'
            );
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
            onStatus?.(
              `ESP32 matched (${hasMatchingName ? 'name' : 'UUID'}): ${advertisedName || device.id}`,
              'success'
            );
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
      logBleError('Failed to start BLE scan', startError);
      reject(new Error('Failed to start BLE scan.'));
    }
  });
}

/**
 * Verifies the required ESP32 GATT service and writable/ack characteristics exist.
 */
async function verifyEsp32Gatt(device: Device): Promise<void> {
  console.log('[BLE] Discovering GATT services and characteristics...', {
    deviceId: device.id,
    serviceUUID: ESP32_CONFIG.SERVICE_UUID,
  });

  await device.discoverAllServicesAndCharacteristics();
  const services = await device.services();
  const targetService = services.find(
    (s) => s.uuid.toLowerCase() === ESP32_CONFIG.SERVICE_UUID.toLowerCase()
  );

  if (!targetService) {
    console.error('[BLE ERROR] Available services:', services.map((s) => s.uuid));
    throw new Error('GATT service not found.');
  }

  const characteristics = await targetService.characteristics();
  const writeChar = characteristics.find(
    (c) => c.uuid.toLowerCase() === ESP32_CONFIG.WRITE_CHARACTERISTIC_UUID.toLowerCase()
  );

  if (!writeChar || (!writeChar.isWritableWithResponse && !writeChar.isWritableWithoutResponse)) {
    console.error(
      '[BLE ERROR] Available characteristics:',
      characteristics.map((c) => ({
        uuid: c.uuid,
        writableWithResponse: c.isWritableWithResponse,
        writableWithoutResponse: c.isWritableWithoutResponse,
        notifiable: c.isNotifiable,
      }))
    );
    throw new Error('Writable characteristic not found.');
  }

  console.log('[BLE] GATT service and writable characteristic verified:', {
    serviceUUID: targetService.uuid,
    writeCharacteristicUUID: writeChar.uuid,
  });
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
  console.log('========== BLUETOOTH DEBUG START ==========');
  let manager: BleManager | null = null;
  let connectedDevice: Device | null = null;

  try {
    // 1-3. Permissions (Bluetooth, Nearby Devices, Location)
    await checkAndRequestPermissions(onStatus);

    // 4. Initialize or reuse BLE Manager
    manager = getOrCreateBleManager();
    const stateAfterInit = await withTimeout(
      manager.state(),
      5000,
      'Timed out reading Bluetooth adapter state after initialization.'
    );
    console.log('[BLE] Bluetooth adapter state after initialization:', stateAfterInit);
    onStatus?.(`BLE manager ready (state: ${stateAfterInit})`, 'info');

    // 5-6. Check BLE support and Bluetooth adapter state
    await checkBleSupportAndEnabled(manager);

    // 7-8. Start BLE scan and discover ESP32
    const discoveredDevice = await scanForEsp32(manager, onStatus);

    // 9. Connect to ESP32
    console.log('[BLE] Connecting to ESP32...', {
      deviceName: discoveredDevice.name ?? discoveredDevice.localName ?? '(unnamed)',
      deviceId: discoveredDevice.id,
    });
    onStatus?.(`Connecting to ${discoveredDevice.name || discoveredDevice.id}...`, 'info');
    try {
      connectedDevice = await discoveredDevice.connect();
      if (Platform.OS === 'android') {
        await connectedDevice.requestMTU(ESP32_CONFIG.REQUESTED_MTU).catch((mtuErr) => {
          logBleError('MTU request warning (continuing)', mtuErr);
        });
      }
      console.log('[BLE] ESP32 connection succeeded:', {
        deviceId: connectedDevice.id,
      });
    } catch (connError) {
      logBleError('ESP32 connection rejected', connError);
      throw new Error('ESP32 connection rejected.');
    }

    // 10. Verify GATT service and writable characteristic
    try {
      await verifyEsp32Gatt(connectedDevice);
    } catch (gattError) {
      logBleError('GATT service/characteristic discovery failed', gattError);
      throw gattError;
    }

    console.log('[BLE] All Bluetooth diagnostic checks passed.');
    return { manager, device: connectedDevice };
  } catch (error) {
    if (manager) {
      await destroyBleManager(manager, connectedDevice);
    }
    console.log('========== BLUETOOTH DEBUG END ==========');
    throw error;
  }
}

/**
 * Cleanly stops active scanning and disconnects the ESP32 device while keeping
 * the shared BleManager reusable across runs.
 */
export async function destroyBleManager(manager: BleManager, device?: Device | null): Promise<void> {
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
    console.log('[BLE] BLE scan/connection cleanup completed.');
  } catch (err) {
    logBleError('BLE cleanup failed', err);
  }
}

/**
 * Subscribes to the ESP32 acknowledgement characteristic and resolves once a non-empty response arrives.
 */
function waitForEsp32Ack(
  device: Device,
  onSubscribed: () => Promise<void>
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    let monitorSub: Subscription | null = null;

    const cleanup = () => {
      clearTimeout(timeout);
      queueMicrotask(() => monitorSub?.remove());
    };

    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      const timeoutErr = new Error('Timed out waiting for ESP32 acknowledgement.');
      logBleError('ESP32 ack timeout', timeoutErr);
      reject(timeoutErr);
    }, ESP32_CONFIG.ACK_TIMEOUT_MS);

    monitorSub = device.monitorCharacteristicForService(
      ESP32_CONFIG.SERVICE_UUID,
      ESP32_CONFIG.ACK_CHARACTERISTIC_UUID,
      (error, characteristic) => {
        if (settled) return;

        if (error) {
          settled = true;
          cleanup();
          logBleError('ESP32 ack monitor error', error);
          reject(new Error('JSON transmission failed.'));
          return;
        }

        if (characteristic?.value) {
          const decoded = base64ToUtf8(characteristic.value).trim();
          if (decoded.length > 0) {
            console.log('[BLE] ESP32 acknowledgement received:', decoded);
            settled = true;
            cleanup();
            resolve(decoded);
          }
        }
      }
    );

    onSubscribed().catch((writeError: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      logBleError('Characteristic write failed', writeError);
      reject(new Error('JSON transmission failed.'));
    });
  });
}

/**
 * Sends the attendance JSON payload to the already-verified ESP32 BLE session,
 * waits for acknowledgement, and destroys the BleManager afterwards.
 */
export async function sendPayloadToEsp32(
  payload: AttendancePayload,
  session: BleDiagnosticSession
): Promise<string> {
  const { manager, device } = session;
  try {
    const jsonString = JSON.stringify(payload);
    const encodedPayload = utf8ToBase64(jsonString);
    console.log('[BLE] Writing JSON payload to ESP32 characteristic...', {
      bytes: jsonString.length,
      characteristicUUID: ESP32_CONFIG.WRITE_CHARACTERISTIC_UUID,
    });

    return await waitForEsp32Ack(device, async () => {
      await device.writeCharacteristicWithResponseForService(
        ESP32_CONFIG.SERVICE_UUID,
        ESP32_CONFIG.WRITE_CHARACTERISTIC_UUID,
        encodedPayload
      );
    });
  } finally {
    await destroyBleManager(manager, device);
    console.log('========== BLUETOOTH DEBUG END ==========');
  }
}
