import * as Location from 'expo-location';

export interface GpsCoordinates {
  latitude: number;
  longitude: number;
}

/**
 * Verifies location permission and GPS service availability, then returns current coordinates.
 * Throws a descriptive Error if permission is denied, GPS is disabled, or location fails.
 */
export async function collectGpsCoordinates(): Promise<GpsCoordinates> {
  const currentPermission = await Location.getForegroundPermissionsAsync();
  let status = currentPermission.status;

  if (status !== Location.PermissionStatus.GRANTED) {
    const requested = await Location.requestForegroundPermissionsAsync();
    status = requested.status;
  }

  if (status !== Location.PermissionStatus.GRANTED) {
    throw new Error('Location permission was not granted.');
  }

  const servicesEnabled = await Location.hasServicesEnabledAsync();
  if (!servicesEnabled) {
    throw new Error('GPS / Location services are disabled on this device.');
  }

  const position = await Location.getCurrentPositionAsync({
    accuracy: Location.Accuracy.High,
  });

  const { latitude, longitude } = position.coords;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    throw new Error('Invalid GPS coordinates received.');
  }

  return { latitude, longitude };
}
