import Constants from 'expo-constants';
import { NativeModules, PermissionsAndroid, Platform } from 'react-native';

interface NativeBleAdvertiserInterface {
  startAdvertising(teacherId: string): Promise<boolean>;
  stopAdvertising(): Promise<boolean>;
  isAdvertising(): Promise<boolean>;
}

const NativeBleAdvertiser = NativeModules.BleAdvertiser as
  | NativeBleAdvertiserInterface
  | undefined;

/**
 * Derives a compact, anonymous teacher-device identifier (<= 16 bytes)
 * suitable for BLE service data advertisements without exposing PII.
 */
export function getAnonymousTeacherDeviceId(): string {
  const seed = Constants.installationId || `${Platform.OS}-${Constants.deviceName || 'dev'}`;
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const hex = (hash >>> 0).toString(16).toUpperCase().padStart(8, '0');
  return `TCH_${hex}`;
}

/**
 * Verifies BLUETOOTH_ADVERTISE (and POST_NOTIFICATIONS on Android 13+) before
 * starting the Android BLE advertising foreground service.
 */
export async function startPresenceAdvertising(teacherDeviceId: string): Promise<boolean> {
  if (Platform.OS !== 'android') {
    console.log('[BLE ADVERTISE] Foreground service advertising is Android-only.');
    return false;
  }

  if (!NativeBleAdvertiser) {
    throw new Error(
      'Native BleAdvertiser module not found. Rebuild the Android development build.'
    );
  }

  const apiLevel =
    typeof Platform.Version === 'number' ? Platform.Version : Number(Platform.Version);

  if (apiLevel >= 31) {
    const advertiseGranted = await PermissionsAndroid.check(
      PermissionsAndroid.PERMISSIONS.BLUETOOTH_ADVERTISE
    );
    if (!advertiseGranted) {
      throw new Error(
        'BLUETOOTH_ADVERTISE permission is not granted. Enable Nearby devices in Android App Settings.'
      );
    }
  }

  if (apiLevel >= 33) {
    const notifGranted = await PermissionsAndroid.check(
      PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS
    );
    if (!notifGranted) {
      await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS).catch(
        () => undefined
      );
    }
  }

  console.log('[BLE ADVERTISE] Starting foreground service advertising for:', teacherDeviceId);
  await NativeBleAdvertiser.startAdvertising(teacherDeviceId);

  // Brief delay to allow AdvertiseCallback.onStartSuccess to fire and verify
  await new Promise((resolve) => setTimeout(resolve, 400));
  const active = await NativeBleAdvertiser.isAdvertising();
  console.log('[BLE ADVERTISE] Advertising active verified:', active);
  return active;
}

export async function stopPresenceAdvertising(): Promise<void> {
  if (Platform.OS !== 'android' || !NativeBleAdvertiser) return;
  await NativeBleAdvertiser.stopAdvertising();
  console.log('[BLE ADVERTISE] Stopped foreground service advertising.');
}

export async function isPresenceAdvertisingActive(): Promise<boolean> {
  if (Platform.OS !== 'android' || !NativeBleAdvertiser) return false;
  return NativeBleAdvertiser.isAdvertising();
}
