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

    // Fine location required for GPS attendance check (and BLE on Android <= 11)
    upsertPermission('android.permission.ACCESS_FINE_LOCATION');

    return modConfig;
  });
}

module.exports = withAndroidBlePermissions;
