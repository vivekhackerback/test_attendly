export type SensorCheckStatus = 'idle' | 'checking' | 'done' | 'failed';

export type LogEntryStatus = 'success' | 'error' | 'info';

export type ConnectionLifecycleState =
  | 'SCANNING'
  | 'CONNECTING'
  | 'CONNECTED'
  | 'DISCONNECTED'
  | 'RECONNECTING'
  | 'ERROR';

export const CONNECTION_STATE_MESSAGES: Record<ConnectionLifecycleState, string> = {
  SCANNING: 'Searching for your device...',
  CONNECTING: 'Connecting to ESP32...',
  CONNECTED: 'Device connected',
  DISCONNECTED: 'Your device is disconnected',
  RECONNECTING: 'Reconnecting automatically...',
  ERROR: 'Connection failed',
};

export interface StatusLogItem {
  id: string;
  label: string;
  status: LogEntryStatus;
}

export interface DiscoveredEsp32Info {
  name: string;
  id: string;
  rssi: number | null;
  serviceUUIDs: string[];
}

export interface BleStageStatuses {
  permission: 'Not checked' | 'Granted' | 'Denied';
  adapter: 'Unknown' | 'ON' | 'OFF';
  scanning: 'Idle' | 'Searching' | 'Found' | 'Timeout';
  connection: 'Disconnected' | 'Connecting' | 'Connected';
  serviceDiscovery: 'Pending' | 'Found' | 'Failed';
  transmission: 'Pending' | 'Sending Data' | 'Success' | 'Failed';
  ack: 'Pending' | 'Received' | 'Timeout' | 'Not Supported';
  heartbeat: 'Stopped' | 'Active' | 'Error';
}

export interface AttendancePayload {
  action: 'attendance_test';
  device: 'TEST_ATTENDLY';
  student_id: string;
  student_name: string;
  timestamp: number;
}

export interface HeartbeatPayload {
  action: 'heartbeat';
  device_id: string;
  timestamp: number;
  status: 'online';
}
