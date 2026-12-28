export type TrayIconState = 'connected' | 'busy' | 'reconnecting' | 'error';

export type TrayStrataActionKind = 'start' | 'stop' | 'restart' | 'unload';

export interface TrayStrataInstanceSnapshot {
  instanceId: string;
  displayName: string;
  state: string;
  port: number | null;
  modelId: string | null;
  configuredModel: string | null;
  installedModels: string[];
  autoStartEnabled: boolean;
  idleStopMinutes: number;
  installed: boolean;
  busy: boolean;
  lastError: string | null;
}

export interface TrayStateSnapshot {
  runnerId: string;
  version: string;
  connected: boolean;
  draining: boolean;
  iconState: TrayIconState;
  tooltip: string;
  activeTurnCount: number;
  webUiUrl: string | null;
  logFilePath: string;
  runnerDir: string;
  autostartInstalled: boolean;
  autostartSupported: boolean;
  strataInstances: TrayStrataInstanceSnapshot[];
  hasRunningStrata: boolean;
  clearingRam: boolean;
  pendingActionLabel: string | null;
}

export type TrayCommand =
  | { op: 'update_state'; state: TrayStateSnapshot }
  | { op: 'show_balloon'; title: string; message: string; level?: 'info' | 'warning' | 'error' }
  | { op: 'confirm'; id: string; title: string; message: string }
  | { op: 'dispose' };

export type TrayAction =
  | { type: 'open_web_ui' }
  | { type: 'open_logs' }
  | { type: 'open_folder' }
  | { type: 'toggle_autostart' }
  | { type: 'clear_ram' }
  | { type: 'refresh_strata' }
  | { type: 'strata_control'; instanceId: string; action: TrayStrataActionKind }
  | { type: 'strata_switch_model'; instanceId: string; model: string }
  | { type: 'strata_toggle_autostart'; instanceId: string; enabled: boolean }
  | { type: 'restart_runner' }
  | { type: 'quit_runner' }
  | { type: 'quit_runner_and_stop_strata' };

export type TrayEvent =
  | { event: 'ready' }
  | { event: 'action'; action: TrayAction }
  | { event: 'confirm_result'; id: string; confirmed: boolean }
  | { event: 'diag'; message: string }
  | { event: 'error'; message: string };

export interface TrayTransportHandlers {
  onEvent: (event: TrayEvent) => void;
  onExit?: (code: number | null) => void;
  onError?: (err: Error) => void;
}

export interface TrayTransport {
  start(handlers: TrayTransportHandlers): Promise<void>;
  send(command: TrayCommand): void;
  dispose(timeoutMs?: number): Promise<void>;
}
