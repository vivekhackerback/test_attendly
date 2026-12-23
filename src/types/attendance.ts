export type SensorCheckStatus = 'idle' | 'checking' | 'done' | 'failed';

export type LogEntryStatus = 'success' | 'error' | 'info';

export interface StatusLogItem {
  id: string;
  label: string;
  status: LogEntryStatus;
}

export interface AttendancePayload {
  employee_id: string;
  latitude: number;
  longitude: number;
  gps_status: 'done';
  bluetooth_status: 'done';
  timestamp: string;
  test_mode: boolean;
}
