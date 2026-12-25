const { AndroidConfig, withAndroidManifest } = require('@expo/config-plugins');

/**
 * Ensures AndroidManifest.xml declares BLE and Location permissions with
 * appropriate maxSdkVersion and usesPermissionFlags for Android 12+ (API 31+).
 */
function withAndroidBlePermissions(config) {
  return withAndroidManifest(config, (modConfig) => {
    const manifest = modConfig.modResults;
    AndroidConfig.Manifest.ensureToolsAvailable(manifest);

    if (!Array.isArray(manifest.manifest['uses-permission'])) {
      manifest.manifest['uses-permission'] = [];
    }

    const usesPermissions = manifest.manifest['uses-permission'];

    const upsertPermission = (name, extraAttrs = {}) => {
      const existing = usesPermissions.find(
        (item) => item.$ && item.$['android:name'] === name
      );
      if (existing) {
        existing.$ = {
          ...existing.$,
          'android:name': name,
          ...extraAttrs,
        };
      } else {
        usesPermissions.push({
          $: {
            'android:name': name,
            ...extraAttrs,
          },
        });
      }
    };

    // Legacy Bluetooth permissions capped at Android 11 (API 30)
    upsertPermission('android.permission.BLUETOOTH', {
      'android:maxSdkVersion': '30',
    });
    upsertPermission('android.permission.BLUETOOTH_ADMIN', {
      'android:maxSdkVersion': '30',
    });

    // Android 12+ (API 31+) Nearby Devices permissions
    upsertPermission('android.permission.BLUETOOTH_SCAN', {
      'android:usesPermissionFlags': 'neverForLocation',
      'tools:targetApi': '31',
    });
    upsertPermission('android.permission.BLUETOOTH_CONNECT');
    upsertPermission('android.permission.BLUETOOTH_ADVERTISE');

    // Foreground service permissions for background BLE presence advertising
    upsertPermission('android.permission.FOREGROUND_SERVICE');
    upsertPermission('android.permission.FOREGROUND_SERVICE_CONNECTED_DEVICE');
    upsertPermission('android.permission.POST_NOTIFICATIONS');

    // Fine location required for GPS attendance check (and BLE on Android <= 11)
    upsertPermission('android.permission.ACCESS_FINE_LOCATION');

    const application = manifest.manifest.application?.[0];
    if (application) {
      if (!Array.isArray(application.service)) {
        application.service = [];
      }
      const serviceName = '.ble.BleAdvertisingService';
      if (!application.service.find((s) => s.$ && s.$['android:name'] === serviceName)) {
        application.service.push({
          $: {
            'android:name': serviceName,
            'android:exported': 'false',
            'android:foregroundServiceType': 'connectedDevice',
          },
        });
      }
    }

    return modConfig;
  });
}

module.exports = withAndroidBlePermissions;
