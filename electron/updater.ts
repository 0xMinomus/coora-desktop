import { app, Notification, type BrowserWindow } from 'electron';
import { autoUpdater } from 'electron-updater';

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'error';

export interface CooraUpdateState {
  status: UpdateStatus;
  currentVersion: string;
  availableVersion?: string;
  percent?: number;
  canAutoUpdate: boolean;
  error?: string;
}

let getWindowRef: () => BrowserWindow | null = () => null;
let prepareQuitFn: () => void = () => {};
let initialized = false;
let manualCheckActive = false;
let checkTimer: NodeJS.Timeout | null = null;

function supportsAutoUpdate(): boolean {
  if (!app.isPackaged) return false;
  if (process.platform === 'linux') {
    return Boolean(process.env.APPIMAGE);
  }
  return process.platform === 'win32' || process.platform === 'darwin';
}

let currentState: CooraUpdateState = {
  status: 'idle',
  currentVersion: app.getVersion(),
  canAutoUpdate: supportsAutoUpdate(),
};

function emitState(next: Partial<CooraUpdateState>): void {
  currentState = {
    ...currentState,
    ...next,
    currentVersion: app.getVersion(),
    canAutoUpdate: supportsAutoUpdate(),
  };
  const win = getWindowRef();
  if (win && !win.isDestroyed()) {
    win.webContents.send('coora:desktop:update-state', currentState);
  }
}

function showNativeNotification(title: string, body: string): void {
  if (!Notification.isSupported()) return;
  try {
    const notif = new Notification({ title, body });
    notif.on('click', () => {
      const win = getWindowRef();
      if (win && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      }
    });
    notif.show();
  } catch {
    // ignore OS notification error on headless environments
  }
}

export function getUpdateState(): CooraUpdateState {
  return currentState;
}

export async function checkForUpdates(manual = false): Promise<CooraUpdateState> {
  manualCheckActive = manual;
  if (!app.isPackaged) {
    if (manual) {
      emitState({
        status: 'not-available',
        availableVersion: undefined,
        error: undefined,
      });
    }
    return currentState;
  }
  if (currentState.status === 'checking' || currentState.status === 'downloading') {
    return currentState;
  }
  emitState({ status: 'checking', error: undefined });
  try {
    await autoUpdater.checkForUpdates();
  } catch (err) {
    if (manual) {
      emitState({
        status: 'error',
        error: err instanceof Error ? err.message : 'Failed to check for updates.',
      });
    } else {
      emitState({ status: 'idle', error: undefined });
    }
  }
  return currentState;
}

export async function downloadUpdate(): Promise<CooraUpdateState> {
  if (!supportsAutoUpdate()) {
    return currentState;
  }
  emitState({ status: 'downloading', percent: 0, error: undefined });
  try {
    await autoUpdater.downloadUpdate();
  } catch (err) {
    emitState({
      status: 'error',
      error: err instanceof Error ? err.message : 'Failed to download update.',
    });
  }
  return currentState;
}

export function installUpdate(): void {
  if (currentState.status !== 'downloaded') return;
  prepareQuitFn();
  setImmediate(() => {
    autoUpdater.quitAndInstall(false, true);
  });
}

export function setupAutoUpdater(
  getWindow: () => BrowserWindow | null,
  prepareQuit: () => void,
): void {
  getWindowRef = getWindow;
  prepareQuitFn = prepareQuit;
  if (initialized) return;
  initialized = true;

  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('checking-for-update', () => {
    emitState({ status: 'checking', error: undefined });
  });

  autoUpdater.on('update-available', (info) => {
    manualCheckActive = false;
    emitState({
      status: 'available',
      availableVersion: info.version,
      percent: undefined,
      error: undefined,
    });
    showNativeNotification(
      `Coora Desktop v${info.version} tersedia`,
      'Pembaruan aplikasi siap. Buka jendela Coora untuk memilih Update sekarang.',
    );
  });

  autoUpdater.on('update-not-available', () => {
    emitState({
      status: manualCheckActive ? 'not-available' : 'idle',
      availableVersion: undefined,
      percent: undefined,
      error: undefined,
    });
    manualCheckActive = false;
  });

  autoUpdater.on('download-progress', (progress) => {
    emitState({
      status: 'downloading',
      percent: Math.min(100, Math.max(0, Math.round(progress.percent))),
    });
  });

  autoUpdater.on('update-downloaded', (info) => {
    emitState({
      status: 'downloaded',
      availableVersion: info.version,
      percent: 100,
      error: undefined,
    });
    showNativeNotification(
      `Pembaruan Coora v${info.version} siap dipasang`,
      'Klik Restart & Update di aplikasi untuk menyelesaikan pembaruan.',
    );
  });

  autoUpdater.on('error', (err) => {
    if (manualCheckActive || currentState.status === 'downloading') {
      emitState({
        status: 'error',
        error: err instanceof Error ? err.message : 'Update error.',
      });
    } else {
      emitState({ status: 'idle', error: undefined });
    }
    manualCheckActive = false;
  });

  if (app.isPackaged) {
    setTimeout(() => {
      void checkForUpdates(false);
    }, 6000);
    checkTimer = setInterval(() => {
      void checkForUpdates(false);
    }, 4 * 60 * 60 * 1000);
    checkTimer.unref?.();
  }
}
