import { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  DEFAULT_EMPLOYEE_ID,
  DEFAULT_TEST_MESSAGE,
  ESP32_CONFIG,
} from '../constants/esp32';
import {
  BleDiagnosticSession,
  BLUETOOTH_SETTINGS_INSTRUCTION,
  BluetoothPermissionError,
  checkBluetoothPermissionsGranted,
  cleanupBleSession,
  runBluetoothDiagnostics,
  sendPayloadToEsp32,
} from '../services/ble';
import { collectGpsCoordinates } from '../services/gps';
import {
  AttendancePayload,
  BleStageStatuses,
  LogEntryStatus,
  SensorCheckStatus,
  StatusLogItem,
} from '../types/attendance';

interface NotificationState {
  message: string;
  tone: LogEntryStatus;
}

const INITIAL_BLE_STAGES: BleStageStatuses = {
  permission: 'Not checked',
  adapter: 'Unknown',
  scanning: 'Idle',
  connection: 'Disconnected',
  transmission: 'Pending',
  ack: 'Pending',
};

function getStatusLabel(status: SensorCheckStatus): string {
  switch (status) {
    case 'checking':
      return 'Checking...';
    case 'done':
      return 'Done ✓';
    case 'failed':
      return 'Failed';
    default:
      return 'Not checked';
  }
}

export default function HomeScreen() {
  const [isProcessing, setIsProcessing] = useState(false);
  const [gpsStatus, setGpsStatus] = useState<SensorCheckStatus>('idle');
  const [bluetoothStatus, setBluetoothStatus] = useState<SensorCheckStatus>('idle');
  const [bleStages, setBleStages] = useState<BleStageStatuses>(INITIAL_BLE_STAGES);
  const [notification, setNotification] = useState<NotificationState | null>(null);
  const [needsBluetoothSettings, setNeedsBluetoothSettings] = useState(false);
  const [statusLog, setStatusLog] = useState<StatusLogItem[]>([]);
  const [generatedPayload, setGeneratedPayload] = useState<AttendancePayload | null>(null);
  const [esp32Ack, setEsp32Ack] = useState<string | null>(null);

  const appendLog = (label: string, status: LogEntryStatus) => {
    setStatusLog((prev) => [
      ...prev,
      { id: `${Date.now()}-${prev.length}`, label, status },
    ]);
  };

  const updateBleStages = (partial: Partial<BleStageStatuses>) => {
    setBleStages((prev) => ({ ...prev, ...partial }));
  };

  useEffect(() => {
    if (!needsBluetoothSettings) return;

    const subscription = AppState.addEventListener('change', (nextState) => {
      if (nextState !== 'active') return;

      checkBluetoothPermissionsGranted()
        .then(({ granted }) => {
          if (granted) {
            setNeedsBluetoothSettings(false);
            setBluetoothStatus('idle');
            updateBleStages({ permission: 'Granted' });
            setNotification({
              message: 'Bluetooth permissions granted ✓ Tap SUBMIT TO ESP32 to continue.',
              tone: 'success',
            });
            appendLog('Bluetooth permissions granted ✓', 'success');
          } else {
            setNeedsBluetoothSettings(true);
            setBluetoothStatus('failed');
            updateBleStages({ permission: 'Denied' });
            setNotification({
              message: BLUETOOTH_SETTINGS_INSTRUCTION,
              tone: 'error',
            });
          }
        })
        .catch(() => {
          setBluetoothStatus('failed');
        });
    });

    return () => subscription.remove();
  }, [needsBluetoothSettings]);

  const handleOpenAppSettings = async () => {
    try {
      await Linking.openSettings();
    } catch {
      setNotification({
        message: 'Unable to open Android App Settings automatically.',
        tone: 'error',
      });
    }
  };

  const handleSubmit = async () => {
    if (isProcessing) return;

    setIsProcessing(true);
    setGpsStatus('checking');
    setBluetoothStatus('idle');
    setBleStages(INITIAL_BLE_STAGES);
    setNeedsBluetoothSettings(false);
    setNotification(null);
    setStatusLog([]);
    setGeneratedPayload(null);
    setEsp32Ack(null);

    try {
      // Step 1: GPS Check
      let coords: { latitude: number; longitude: number };
      try {
        coords = await collectGpsCoordinates();
        setGpsStatus('done');
        setNotification({ message: 'GPS Done ✓', tone: 'success' });
        appendLog('GPS Done ✓', 'success');
      } catch (err) {
        setGpsStatus('failed');
        const reason = err instanceof Error ? err.message : 'Unable to get GPS location.';
        setNotification({ message: `GPS Failed — ${reason}`, tone: 'error' });
        appendLog('GPS Failed', 'error');
        return;
      }

      // Step 2: Bluetooth Check, Automatic Scan & Connection to ATTENDLY_ESP32
      setBluetoothStatus('checking');
      let bleSession: BleDiagnosticSession;
      try {
        bleSession = await runBluetoothDiagnostics({
          onStatus: (message, tone = 'info') => {
            appendLog(message, tone);
          },
          onStage: updateBleStages,
        });
        setBluetoothStatus('done');
        setNotification({ message: 'Bluetooth Done ✓', tone: 'success' });
        appendLog('Bluetooth Done ✓', 'success');
      } catch (err) {
        setBluetoothStatus('failed');
        if (err instanceof BluetoothPermissionError) {
          setNeedsBluetoothSettings(true);
          updateBleStages({ permission: 'Denied' });
          setNotification({ message: BLUETOOTH_SETTINGS_INSTRUCTION, tone: 'error' });
          appendLog(BLUETOOTH_SETTINGS_INSTRUCTION, 'error');
        } else {
          const reason = err instanceof Error ? err.message : 'Bluetooth diagnostic failed.';
          setNotification({ message: reason, tone: 'error' });
          appendLog(reason, 'error');
        }
        return;
      }

      // Step 3: Generate Dummy JSON with dynamic GPS & timestamp
      let payload: AttendancePayload;
      try {
        payload = {
          employee_id: DEFAULT_EMPLOYEE_ID,
          device_name: ESP32_CONFIG.DEVICE_NAME,
          latitude: Number(coords.latitude.toFixed(6)),
          longitude: Number(coords.longitude.toFixed(6)),
          gps_status: 'done',
          bluetooth_status: 'done',
          test_mode: true,
          message: DEFAULT_TEST_MESSAGE,
          timestamp: new Date().toISOString(),
        };
        setGeneratedPayload(payload);
        appendLog('JSON Generated ✓', 'success');
      } catch (err) {
        await cleanupBleSession(bleSession.manager, bleSession.device, updateBleStages);
        throw err;
      }

      // Step 4: Send JSON & Wait for ESP32 Acknowledgement
      try {
        const result = await sendPayloadToEsp32(payload, bleSession, {
          onStatus: (message, tone = 'info') => {
            appendLog(message, tone);
          },
          onStage: updateBleStages,
        });

        if (result.ackStatus === 'Received') {
          setEsp32Ack(result.ackMessage);
          appendLog('JSON Sent ✓', 'success');
          setNotification({
            message: 'Data sent to ESP32 successfully ✓',
            tone: 'success',
          });
        } else {
          setEsp32Ack('Not Supported by firmware (BLE write succeeded)');
          appendLog('BLE write succeeded (ACK not supported by firmware)', 'success');
          setNotification({
            message: 'JSON written to ESP32 (ACK not supported by firmware)',
            tone: 'success',
          });
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : 'JSON transmission failed.';
        setNotification({ message: reason, tone: 'error' });
        appendLog(reason, 'error');
      }
    } finally {
      setIsProcessing(false);
    }
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      <ScrollView
        contentContainerStyle={styles.container}
        keyboardShouldPersistTaps="handled"
      >
        <Text style={styles.title}>Test Attendly</Text>

        {/* Sensor Status Cards */}
        <View style={styles.statusCard}>
          <StatusRow label="GPS Status" status={gpsStatus} />
          <View style={styles.divider} />
          <StatusRow label="Bluetooth Status" status={bluetoothStatus} />
        </View>

        {/* Detailed BLE Pipeline Statuses */}
        <View style={styles.sectionCard}>
          <Text style={styles.sectionTitle}>BLE Pipeline Status</Text>
          <DetailRow label="Bluetooth Permission" value={bleStages.permission} />
          <DetailRow label="Bluetooth Adapter" value={bleStages.adapter} />
          <DetailRow label="Scanning" value={bleStages.scanning} />
          <DetailRow label="ESP32 Connection" value={bleStages.connection} />
          <DetailRow label="JSON Transmission" value={bleStages.transmission} />
          <DetailRow label="ESP32 ACK" value={bleStages.ack} />
        </View>

        {/* Single Action Button */}
        <Pressable
          style={({ pressed }) => [
            styles.submitButton,
            isProcessing && styles.submitButtonDisabled,
            pressed && !isProcessing && styles.submitButtonPressed,
          ]}
          onPress={handleSubmit}
          disabled={isProcessing}
          accessibilityRole="button"
          accessibilityState={{ disabled: isProcessing }}
        >
          {isProcessing ? (
            <View style={styles.buttonContent}>
              <ActivityIndicator color="#FFFFFF" size="small" />
              <Text style={styles.submitButtonText}>PROCESSING...</Text>
            </View>
          ) : (
            <Text style={styles.submitButtonText}>SUBMIT TO ESP32</Text>
          )}
        </Pressable>

        {/* Live Step Notification Banner */}
        {notification && (
          <View
            style={[
              styles.notificationBox,
              notification.tone === 'error'
                ? styles.notificationError
                : styles.notificationSuccess,
            ]}
          >
            <Text
              style={[
                styles.notificationText,
                notification.tone === 'error'
                  ? styles.notificationTextError
                  : styles.notificationTextSuccess,
              ]}
            >
              {notification.message}
            </Text>
            {needsBluetoothSettings && (
              <Pressable
                style={({ pressed }) => [
                  styles.settingsButton,
                  pressed && styles.settingsButtonPressed,
                ]}
                onPress={handleOpenAppSettings}
                accessibilityRole="button"
              >
                <Text style={styles.settingsButtonText}>Open App Settings</Text>
              </Pressable>
            )}
          </View>
        )}

        {/* Status Log */}
        {statusLog.length > 0 && (
          <View style={styles.sectionCard}>
            <Text style={styles.sectionTitle}>Status Log</Text>
            {statusLog.map((entry) => (
              <Text
                key={entry.id}
                style={[
                  styles.logItem,
                  entry.status === 'error'
                    ? styles.logError
                    : entry.status === 'info'
                      ? styles.logInfo
                      : styles.logSuccess,
                ]}
              >
                • {entry.label}
              </Text>
            ))}
            {esp32Ack && (
              <Text style={styles.ackText}>ESP32 Response: {esp32Ack}</Text>
            )}
          </View>
        )}

        {/* Generated JSON Payload */}
        {generatedPayload && (
          <View style={styles.sectionCard}>
            <Text style={styles.sectionTitle}>Generated JSON Payload</Text>
            <View style={styles.jsonBox}>
              <Text style={styles.jsonText} selectable>
                {JSON.stringify(generatedPayload, null, 2)}
              </Text>
            </View>
          </View>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

function StatusRow({
  label,
  status,
}: {
  label: string;
  status: SensorCheckStatus;
}) {
  return (
    <View style={styles.statusRow}>
      <Text style={styles.statusLabel}>{label}</Text>
      <View
        style={[
          styles.badge,
          status === 'done' && styles.badgeDone,
          status === 'failed' && styles.badgeFailed,
          status === 'checking' && styles.badgeChecking,
        ]}
      >
        <Text
          style={[
            styles.badgeText,
            status === 'done' && styles.badgeTextDone,
            status === 'failed' && styles.badgeTextFailed,
            status === 'checking' && styles.badgeTextChecking,
          ]}
        >
          {getStatusLabel(status)}
        </Text>
      </View>
    </View>
  );
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.detailRow}>
      <Text style={styles.detailLabel}>{label}</Text>
      <Text style={styles.detailValue}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: '#F5F7FA',
  },
  container: {
    padding: 20,
    gap: 16,
  },
  title: {
    fontSize: 28,
    fontWeight: '700',
    color: '#0F172A',
    textAlign: 'center',
    marginTop: 8,
    marginBottom: 4,
  },
  statusCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 8,
  },
  statusLabel: {
    fontSize: 16,
    fontWeight: '600',
    color: '#1E293B',
  },
  divider: {
    height: 1,
    backgroundColor: '#F1F5F9',
  },
  badge: {
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 999,
    backgroundColor: '#F1F5F9',
  },
  badgeDone: {
    backgroundColor: '#DCFCE7',
  },
  badgeFailed: {
    backgroundColor: '#FEE2E2',
  },
  badgeChecking: {
    backgroundColor: '#DBEAFE',
  },
  badgeText: {
    fontSize: 13,
    fontWeight: '600',
    color: '#475569',
  },
  badgeTextDone: {
    color: '#166534',
  },
  badgeTextFailed: {
    color: '#991B1B',
  },
  badgeTextChecking: {
    color: '#1D4ED8',
  },
  detailRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 2,
  },
  detailLabel: {
    fontSize: 13,
    color: '#475569',
    fontWeight: '500',
  },
  detailValue: {
    fontSize: 13,
    color: '#0F172A',
    fontWeight: '700',
  },
  submitButton: {
    backgroundColor: '#2563EB',
    borderRadius: 14,
    paddingVertical: 20,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#2563EB',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.2,
    shadowRadius: 8,
    elevation: 3,
  },
  submitButtonPressed: {
    backgroundColor: '#1D4ED8',
  },
  submitButtonDisabled: {
    backgroundColor: '#94A3B8',
    shadowOpacity: 0,
    elevation: 0,
  },
  buttonContent: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  submitButtonText: {
    color: '#FFFFFF',
    fontSize: 18,
    fontWeight: '700',
    letterSpacing: 0.6,
  },
  notificationBox: {
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderWidth: 1,
  },
  notificationSuccess: {
    backgroundColor: '#ECFDF5',
    borderColor: '#A7F3D0',
  },
  notificationError: {
    backgroundColor: '#FEF2F2',
    borderColor: '#FECACA',
  },
  notificationText: {
    fontSize: 14,
    fontWeight: '600',
  },
  notificationTextSuccess: {
    color: '#065F46',
  },
  notificationTextError: {
    color: '#991B1B',
  },
  settingsButton: {
    marginTop: 10,
    backgroundColor: '#991B1B',
    borderRadius: 10,
    paddingVertical: 10,
    paddingHorizontal: 14,
    alignItems: 'center',
  },
  settingsButtonPressed: {
    backgroundColor: '#7F1D1D',
  },
  settingsButtonText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '700',
  },
  sectionCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    padding: 16,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    gap: 8,
  },
  sectionTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: '#0F172A',
    marginBottom: 2,
  },
  logItem: {
    fontSize: 14,
    fontWeight: '500',
  },
  logSuccess: {
    color: '#166534',
  },
  logInfo: {
    color: '#1E40AF',
  },
  logError: {
    color: '#991B1B',
  },
  ackText: {
    marginTop: 4,
    fontSize: 13,
    color: '#334155',
    fontWeight: '500',
  },
  jsonBox: {
    backgroundColor: '#0F172A',
    borderRadius: 10,
    padding: 12,
  },
  jsonText: {
    color: '#E2E8F0',
    fontFamily: 'monospace',
    fontSize: 12,
    lineHeight: 18,
  },
});
