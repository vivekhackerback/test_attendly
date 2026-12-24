export type SensorCheckStatus = 'idle' | 'checking' | 'done' | 'failed';

export type LogEntryStatus = 'success' | 'error' | 'info';

export interface StatusLogItem {
  id: string;
  label: string;
  status: LogEntryStatus;
}

export interface BleStageStatuses {
  permission: 'Not checked' | 'Granted' | 'Denied';
  adapter: 'Unknown' | 'ON' | 'OFF';
  scanning: 'Idle' | 'Searching' | 'Found' | 'Timeout';
  connection: 'Disconnected' | 'Connected';
  transmission: 'Pending' | 'Success' | 'Failed';
  ack: 'Pending' | 'Received' | 'Timeout' | 'Not Supported';
}

export interface AttendancePayload {
  employee_id: string;
  device_name: string;
  latitude: number;
  longitude: number;
  gps_status: 'done';
  bluetooth_status: 'done';
  test_mode: boolean;
  message: string;
  timestamp: string;
}
