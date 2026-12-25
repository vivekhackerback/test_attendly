import Constants from 'expo-constants';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ESP32_CONFIG } from '../constants/esp32';
import {
  BleDiagnosticSession,
  BLUETOOTH_SETTINGS_INSTRUCTION,
  BluetoothPermissionError,
  checkBluetoothPermissionsGranted,
  cleanupBleSession,
  connectAndVerifyEsp32,
  disconnectEsp32Session,
  sendHeartbeatToEsp32,
  sendPayloadToEsp32,
  subscribeToBluetoothStateChange,
} from '../services/ble';
import {
  getAnonymousTeacherDeviceId,
  isPresenceAdvertisingActive,
  startPresenceAdvertising,
} from '../services/bleAdvertiser';
import { collectGpsCoordinates } from '../services/gps';
import {
  AttendancePayload,
  BleStageStatuses,
  CONNECTION_STATE_MESSAGES,
  ConnectionLifecycleState,
  DiscoveredEsp32Info,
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
  serviceDiscovery: 'Pending',
  transmission: 'Pending',
  ack: 'Pending',
  heartbeat: 'Stopped',
};

const MOBILE_DEVICE_ID =
  Constants.installationId ||
  `${Platform.OS}-${Constants.deviceName || 'mobile'}`.replace(/\s+/g, '_');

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
  const [lifecycleState, setLifecycleState] = useState<ConnectionLifecycleState>('SCANNING');
  const [bleStages, setBleStages] = useState<BleStageStatuses>(INITIAL_BLE_STAGES);
  const [discoveredDevice, setDiscoveredDevice] = useState<DiscoveredEsp32Info | null>(null);
  const [notification, setNotification] = useState<NotificationState | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);
  const [needsBluetoothSettings, setNeedsBluetoothSettings] = useState(false);
  const [statusLog, setStatusLog] = useState<StatusLogItem[]>([]);
  const [generatedPayload, setGeneratedPayload] = useState<AttendancePayload | null>(null);
  const [esp32Ack, setEsp32Ack] = useState<string | null>(null);
  const [lastHeartbeatText, setLastHeartbeatText] = useState<string>('None');
  const [advertisingStatus, setAdvertisingStatus] = useState<string>('Stopped');

  const sessionRef = useRef<BleDiagnosticSession | null>(null);
  const isMountedRef = useRef<boolean>(true);
  const manualDisconnectRef = useRef<boolean>(false);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectAttemptRef = useRef<number>(0);
  const autoConnectInFlightRef = useRef<boolean>(false);
  const lastHeartbeatAtRef = useRef<number>(0);
  const heartbeatInFlightRef = useRef<boolean>(false);
  const startAutoConnectRef = useRef<(isReconnect?: boolean) => void>(() => undefined);

  const appendLog = useCallback((label: string, status: LogEntryStatus) => {
    setStatusLog((prev) => [
      ...prev.slice(-39),
      { id: `${Date.now()}-${prev.length}`, label, status },
    ]);
  }, []);

  const updateBleStages = useCallback((partial: Partial<BleStageStatuses>) => {
    setBleStages((prev) => ({ ...prev, ...partial }));
  }, []);

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const triggerHeartbeat = useCallback(async () => {
    const activeSession = sessionRef.current;
    if (!activeSession || heartbeatInFlightRef.current) return;

    heartbeatInFlightRef.current = true;
    try {
      const hb = await sendHeartbeatToEsp32(activeSession, MOBILE_DEVICE_ID);
      lastHeartbeatAtRef.current = Date.now();
      updateBleStages({ heartbeat: 'Active' });
      setLastHeartbeatText(`${new Date(hb.timestamp * 1000).toLocaleTimeString()} (${hb.status})`);
      appendLog(`Heartbeat sent ✓ (${hb.device_id})`, 'info');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Heartbeat failed.';
      updateBleStages({ heartbeat: 'Error' });
      setLastError(msg);
      appendLog(`Heartbeat error: ${msg}`, 'error');
    } finally {
      heartbeatInFlightRef.current = false;
    }
  }, [appendLog, updateBleStages]);

  const scheduleReconnect = useCallback(
    (delayMs?: number) => {
      if (!isMountedRef.current || manualDisconnectRef.current) return;
      clearReconnectTimer();

      const attempt = reconnectAttemptRef.current;
      const computedDelay =
        delayMs ??
        Math.min(
          ESP32_CONFIG.RECONNECT_BASE_DELAY_MS * Math.pow(1.6, attempt),
          ESP32_CONFIG.RECONNECT_MAX_DELAY_MS
        );
      reconnectAttemptRef.current = attempt + 1;

      setLifecycleState('RECONNECTING');
      reconnectTimerRef.current = setTimeout(() => {
        if (!isMountedRef.current || manualDisconnectRef.current || sessionRef.current) return;
        startAutoConnectRef.current(true);
      }, computedDelay);
    },
    [clearReconnectTimer]
  );

  const handleUnexpectedDisconnect = useCallback(
    (reason: string) => {
      if (!isMountedRef.current) return;
      sessionRef.current = null;
      setBluetoothStatus('failed');
      setLifecycleState('DISCONNECTED');
      updateBleStages({ heartbeat: 'Stopped', connection: 'Disconnected' });
      setLastError(reason);
      setNotification({
        message: 'Your device is disconnected',
        tone: 'error',
      });
      appendLog(`${reason} — starting automatic reconnection`, 'error');

      if (!manualDisconnectRef.current) {
        reconnectAttemptRef.current = 0;
        scheduleReconnect(500);
      }
    },
    [appendLog, scheduleReconnect, updateBleStages]
  );

  const startAutoConnect = useCallback(
    async (isReconnect = false) => {
      if (
        !isMountedRef.current ||
        manualDisconnectRef.current ||
        sessionRef.current ||
        autoConnectInFlightRef.current
      ) {
        return;
      }

      autoConnectInFlightRef.current = true;
      clearReconnectTimer();
      setBluetoothStatus('checking');
      setLifecycleState(isReconnect ? 'RECONNECTING' : 'SCANNING');

      try {
        const session = await connectAndVerifyEsp32({
          silentBluetoothOff: true,
          onStatus: (msg, tone = 'info') => appendLog(msg, tone),
          onStage: updateBleStages,
          onLifecycleState: (next) => {
            if (isMountedRef.current) {
              setLifecycleState(next);
            }
          },
          onDeviceDiscovered: setDiscoveredDevice,
          onUnexpectedDisconnect: handleUnexpectedDisconnect,
        });

        if (!isMountedRef.current || manualDisconnectRef.current) {
          await disconnectEsp32Session(session, updateBleStages);
          return;
        }

        sessionRef.current = session;
        reconnectAttemptRef.current = 0;
        setBluetoothStatus('done');
        setLifecycleState('CONNECTED');
        setNeedsBluetoothSettings(false);
        setLastError(null);
        setNotification({ message: 'Device connected', tone: 'success' });
      } catch (err) {
        if (!isMountedRef.current) return;
        setBluetoothStatus('failed');

        if (err instanceof BluetoothPermissionError) {
          setNeedsBluetoothSettings(true);
          setLifecycleState('ERROR');
          updateBleStages({ permission: 'Denied' });
          setLastError(BLUETOOTH_SETTINGS_INSTRUCTION);
          setNotification({ message: BLUETOOTH_SETTINGS_INSTRUCTION, tone: 'error' });
          appendLog(BLUETOOTH_SETTINGS_INSTRUCTION, 'error');
        } else {
          const reason = err instanceof Error ? err.message : 'Connection failed.';
          setLastError(reason);
          appendLog(reason, 'error');

          if (reason.includes('turned OFF')) {
            setLifecycleState('DISCONNECTED');
            setNotification({ message: 'Bluetooth is turned OFF.', tone: 'error' });
          } else {
            setLifecycleState('RECONNECTING');
            scheduleReconnect();
          }
        }
      } finally {
        autoConnectInFlightRef.current = false;
      }
    },
    [appendLog, clearReconnectTimer, handleUnexpectedDisconnect, scheduleReconnect, updateBleStages]
  );

  useEffect(() => {
    startAutoConnectRef.current = startAutoConnect;
  }, [startAutoConnect]);

  // Automatic initial connection on app start + Bluetooth adapter state listener
  useEffect(() => {
    isMountedRef.current = true;
    manualDisconnectRef.current = false;

    isPresenceAdvertisingActive()
      .then((active) => {
        if (isMountedRef.current && active) {
          setAdvertisingStatus(`Active (${getAnonymousTeacherDeviceId()})`);
        }
      })
      .catch(() => undefined);

    const initTimer = setTimeout(() => {
      startAutoConnect(false);
    }, 0);

    const unsubscribeBtState = subscribeToBluetoothStateChange(
      () => {
        if (!isMountedRef.current || manualDisconnectRef.current || sessionRef.current) return;
        updateBleStages({ adapter: 'ON' });
        reconnectAttemptRef.current = 0;
        startAutoConnect(true);
      },
      () => {
        if (!isMountedRef.current) return;
        clearReconnectTimer();
        sessionRef.current = null;
        setBluetoothStatus('failed');
        setLifecycleState('DISCONNECTED');
        updateBleStages({ adapter: 'OFF', connection: 'Disconnected', heartbeat: 'Stopped' });
        setNotification({ message: 'Bluetooth is turned OFF.', tone: 'error' });
      }
    );

    return () => {
      clearTimeout(initTimer);
      isMountedRef.current = false;
      clearReconnectTimer();
      unsubscribeBtState();
      if (sessionRef.current) {
        cleanupBleSession(sessionRef.current.manager, sessionRef.current.device).catch(
          () => undefined
        );
        sessionRef.current = null;
      }
    };
  }, [clearReconnectTimer, startAutoConnect, updateBleStages]);

  const isConnected = lifecycleState === 'CONNECTED';

  // Maintain 60-second BLE heartbeat while connected, with foreground catch-up after backgrounding
  useEffect(() => {
    if (!isConnected || !sessionRef.current) {
      return;
    }

    updateBleStages({ heartbeat: 'Active' });
    triggerHeartbeat();

    const intervalId = setInterval(() => {
      triggerHeartbeat();
    }, ESP32_CONFIG.HEARTBEAT_INTERVAL_MS);

    const appStateSub = AppState.addEventListener('change', (nextState) => {
      if (nextState !== 'active') return;
      const elapsed = Date.now() - lastHeartbeatAtRef.current;
      if (elapsed >= ESP32_CONFIG.HEARTBEAT_INTERVAL_MS) {
        triggerHeartbeat();
      }
    });

    return () => {
      clearInterval(intervalId);
      appStateSub.remove();
    };
  }, [isConnected, triggerHeartbeat, updateBleStages]);

  useEffect(() => {
    if (!needsBluetoothSettings) return;

    const subscription = AppState.addEventListener('change', (nextState) => {
      if (nextState !== 'active') return;

      checkBluetoothPermissionsGranted()
        .then(({ granted }) => {
          if (granted) {
            setNeedsBluetoothSettings(false);
            setBluetoothStatus('idle');
            setLastError(null);
            updateBleStages({ permission: 'Granted' });
            appendLog('Bluetooth permissions granted ✓', 'success');
            if (!sessionRef.current && !manualDisconnectRef.current) {
              reconnectAttemptRef.current = 0;
              startAutoConnect(false);
            }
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
  }, [appendLog, needsBluetoothSettings, startAutoConnect, updateBleStages]);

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

  const handleManualConnectToggle = async () => {
    if (isProcessing) return;

    if (sessionRef.current) {
      setIsProcessing(true);
      manualDisconnectRef.current = true;
      clearReconnectTimer();
      try {
        await disconnectEsp32Session(sessionRef.current, updateBleStages);
        sessionRef.current = null;
        setBluetoothStatus('idle');
        setLifecycleState('DISCONNECTED');
        updateBleStages({ heartbeat: 'Stopped' });
        setNotification({ message: 'Your device is disconnected', tone: 'info' });
        appendLog('Disconnected manually from ESP32', 'info');
      } finally {
        setIsProcessing(false);
      }
      return;
    }

    manualDisconnectRef.current = false;
    reconnectAttemptRef.current = 0;
    startAutoConnect(false);
  };

  const handleSubmit = async () => {
    if (isProcessing) return;

    setIsProcessing(true);
    manualDisconnectRef.current = false;
    setGpsStatus('checking');
    setNeedsBluetoothSettings(false);
    setNotification(null);
    setLastError(null);
    setGeneratedPayload(null);
    setEsp32Ack(null);

    try {
      // Step 1: GPS Check
      try {
        await collectGpsCoordinates();
        setGpsStatus('done');
        setNotification({ message: 'GPS Done ✓', tone: 'success' });
        appendLog('GPS Done ✓', 'success');
      } catch (err) {
        setGpsStatus('failed');
        const reason = err instanceof Error ? err.message : 'Unable to get GPS location.';
        setLastError(reason);
        setNotification({ message: `GPS Failed — ${reason}`, tone: 'error' });
        appendLog('GPS Failed', 'error');
        return;
      }

      // Step 2: Ensure Active Connection to ATTENDLY_ESP32
      setBluetoothStatus('checking');
      let bleSession = sessionRef.current;
      try {
        if (!bleSession) {
          bleSession = await connectAndVerifyEsp32({
            onStatus: (message, tone = 'info') => appendLog(message, tone),
            onStage: updateBleStages,
            onLifecycleState: setLifecycleState,
            onDeviceDiscovered: setDiscoveredDevice,
            onUnexpectedDisconnect: handleUnexpectedDisconnect,
          });
          sessionRef.current = bleSession;
        }
        setBluetoothStatus('done');
        setLifecycleState('CONNECTED');
        setNotification({ message: 'Bluetooth Done ✓', tone: 'success' });
        appendLog('Bluetooth Done ✓', 'success');
      } catch (err) {
        setBluetoothStatus('failed');
        if (err instanceof BluetoothPermissionError) {
          setNeedsBluetoothSettings(true);
          setLifecycleState('ERROR');
          updateBleStages({ permission: 'Denied' });
          setLastError(BLUETOOTH_SETTINGS_INSTRUCTION);
          setNotification({ message: BLUETOOTH_SETTINGS_INSTRUCTION, tone: 'error' });
          appendLog(BLUETOOTH_SETTINGS_INSTRUCTION, 'error');
        } else {
          const reason = err instanceof Error ? err.message : 'Bluetooth diagnostic failed.';
          setLastError(reason);
          setLifecycleState('ERROR');
          setNotification({ message: reason, tone: 'error' });
          appendLog(reason, 'error');
        }
        return;
      }

      // Step 3: Generate Dummy JSON
      const payload: AttendancePayload = {
        action: 'attendance_test',
        device: 'TEST_ATTENDLY',
        student_id: 'STU001',
        student_name: 'Test Student',
        timestamp: Math.floor(Date.now() / 1000),
      };
      setGeneratedPayload(payload);
      appendLog('JSON Generated ✓', 'success');

      // Step 4: Send Dummy JSON (keep BLE connection active for presence monitoring)
      try {
        const result = await sendPayloadToEsp32(payload, bleSession, {
          onStatus: (message, tone = 'info') => appendLog(message, tone),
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
          setEsp32Ack('Written to ESP32 (no separate ACK notification)');
          appendLog('JSON Successfully Sent ✓', 'success');
          setNotification({
            message: 'Dummy JSON sent to ATTENDLY_ESP32 ✓',
            tone: 'success',
          });
        }

        // Step 5: Start background BLE presence advertising with anonymous teacher-device ID
        try {
          const teacherId = getAnonymousTeacherDeviceId();
          const started = await startPresenceAdvertising(teacherId);
          if (started) {
            setAdvertisingStatus(`Active (${teacherId})`);
            appendLog(`Presence advertising started ✓ (${teacherId})`, 'success');
          } else {
            setAdvertisingStatus(`Starting (${teacherId})`);
            appendLog(`Presence service started (${teacherId})`, 'info');
          }
        } catch (advErr) {
          const advMsg =
            advErr instanceof Error ? advErr.message : 'BLE advertising failed to start.';
          setAdvertisingStatus('Failed');
          appendLog(`Presence advertising error: ${advMsg}`, 'error');
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : 'JSON transmission failed.';
        setLastError(reason);
        setNotification({ message: reason, tone: 'error' });
        appendLog(reason, 'error');
      }
    } finally {
      setIsProcessing(false);
    }
  };

  const isSearchingOrReconnecting =
    lifecycleState === 'SCANNING' ||
    lifecycleState === 'RECONNECTING' ||
    lifecycleState === 'CONNECTING';

  return (
    <SafeAreaView style={styles.safeArea}>
      <ScrollView
        contentContainerStyle={styles.container}
        keyboardShouldPersistTaps="handled"
      >
        <Text style={styles.title}>Test Attendly</Text>

        {/* Dedicated Automatic Connection Card */}
        <View
          style={[
            styles.connectionCard,
            isConnected
              ? styles.connectionCardConnected
              : isSearchingOrReconnecting
                ? styles.connectionCardSearching
                : styles.connectionCardDisconnected,
          ]}
        >
          <View style={styles.connectionHeader}>
            {isSearchingOrReconnecting ? (
              <ActivityIndicator size="small" color="#1D4ED8" />
            ) : (
              <View
                style={[
                  styles.statusDot,
                  isConnected ? styles.statusDotGreen : styles.statusDotRed,
                ]}
              />
            )}
            <Text style={styles.connectionDeviceName}>
              {discoveredDevice?.name || ESP32_CONFIG.DEVICE_NAME}
            </Text>
          </View>

          <Text
            style={[
              styles.connectionHeadline,
              isConnected
                ? styles.connectionTextGreen
                : isSearchingOrReconnecting
                  ? styles.connectionTextBlue
                  : styles.connectionTextRed,
            ]}
          >
            {isConnected
              ? 'Bluetooth Connected'
              : CONNECTION_STATE_MESSAGES[lifecycleState]}
          </Text>

          {isConnected ? (
            <Text style={styles.connectionSubtext}>
              Last heartbeat: {lastHeartbeatText}
            </Text>
          ) : lifecycleState === 'DISCONNECTED' || lifecycleState === 'ERROR' ? (
            <Text style={styles.connectionSubtext}>
              Searching for your device...
            </Text>
          ) : null}
        </View>

        {/* Sensor Status Cards */}
        <View style={styles.statusCard}>
          <StatusRow label="GPS Status" status={gpsStatus} />
          <View style={styles.divider} />
          <StatusRow label="Bluetooth Status" status={bluetoothStatus} />
        </View>

        {/* Detailed BLE Pipeline Statuses */}
        <View style={styles.sectionCard}>
          <Text style={styles.sectionTitle}>BLE Connection &amp; Status</Text>
          <DetailRow label="State" value={lifecycleState} />
          <DetailRow label="Bluetooth Permission" value={bleStages.permission} />
          <DetailRow label="Bluetooth Adapter" value={bleStages.adapter} />
          <DetailRow label="Scanning" value={bleStages.scanning} />
          <DetailRow
            label="Detected ESP32"
            value={
              discoveredDevice
                ? `${discoveredDevice.name} (${discoveredDevice.id})`
                : 'None'
            }
          />
          <DetailRow
            label="Signal Strength (RSSI)"
            value={
              discoveredDevice?.rssi !== null && discoveredDevice?.rssi !== undefined
                ? `${discoveredDevice.rssi} dBm`
                : 'N/A'
            }
          />
          <DetailRow label="Connection Status" value={bleStages.connection} />
          <DetailRow label="Service Discovery" value={bleStages.serviceDiscovery} />
          <DetailRow label="Data Transmission" value={bleStages.transmission} />
          <DetailRow label="ESP32 ACK" value={bleStages.ack} />
          <DetailRow label="Heartbeat (60s)" value={bleStages.heartbeat} />
          <DetailRow label="Last Heartbeat" value={lastHeartbeatText} />
          <DetailRow label="Presence Advertising" value={advertisingStatus} />
          {lastError && <Text style={styles.lastErrorText}>Last Error: {lastError}</Text>}
        </View>

        {/* Action Buttons */}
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

        <Pressable
          style={({ pressed }) => [
            styles.secondaryButton,
            isConnected && styles.disconnectButton,
            isProcessing && styles.submitButtonDisabled,
            pressed && !isProcessing && styles.secondaryButtonPressed,
          ]}
          onPress={handleManualConnectToggle}
          disabled={isProcessing}
          accessibilityRole="button"
        >
          <Text style={styles.secondaryButtonText}>
            {isConnected ? 'DISCONNECT ESP32' : 'CONNECT TO ESP32'}
          </Text>
        </Pressable>

        {/* Live Step Notification Banner */}
        {notification && (
          <View
            style={[
              styles.notificationBox,
              notification.tone === 'error'
                ? styles.notificationError
                : notification.tone === 'info'
                  ? styles.notificationInfo
                  : styles.notificationSuccess,
            ]}
          >
            <Text
              style={[
                styles.notificationText,
                notification.tone === 'error'
                  ? styles.notificationTextError
                  : notification.tone === 'info'
                    ? styles.notificationTextInfo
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
  connectionCard: {
    borderRadius: 16,
    padding: 16,
    borderWidth: 1.5,
    gap: 6,
  },
  connectionCardConnected: {
    backgroundColor: '#ECFDF5',
    borderColor: '#10B981',
  },
  connectionCardSearching: {
    backgroundColor: '#EFF6FF',
    borderColor: '#3B82F6',
  },
  connectionCardDisconnected: {
    backgroundColor: '#FEF2F2',
    borderColor: '#EF4444',
  },
  connectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  statusDot: {
    width: 12,
    height: 12,
    borderRadius: 999,
  },
  statusDotGreen: {
    backgroundColor: '#10B981',
  },
  statusDotRed: {
    backgroundColor: '#EF4444',
  },
  connectionDeviceName: {
    fontSize: 16,
    fontWeight: '700',
    color: '#0F172A',
  },
  connectionHeadline: {
    fontSize: 15,
    fontWeight: '700',
  },
  connectionTextGreen: {
    color: '#065F46',
  },
  connectionTextBlue: {
    color: '#1D4ED8',
  },
  connectionTextRed: {
    color: '#991B1B',
  },
  connectionSubtext: {
    fontSize: 13,
    color: '#475569',
    fontWeight: '500',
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
    gap: 8,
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
    flexShrink: 1,
    textAlign: 'right',
  },
  lastErrorText: {
    marginTop: 6,
    fontSize: 12,
    color: '#991B1B',
    fontWeight: '600',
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
  secondaryButton: {
    backgroundColor: '#0F172A',
    borderRadius: 12,
    paddingVertical: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  disconnectButton: {
    backgroundColor: '#B91C1C',
  },
  secondaryButtonPressed: {
    opacity: 0.85,
  },
  secondaryButtonText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '700',
    letterSpacing: 0.5,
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
  notificationInfo: {
    backgroundColor: '#EFF6FF',
    borderColor: '#BFDBFE',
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
  notificationTextInfo: {
    color: '#1E40AF',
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
