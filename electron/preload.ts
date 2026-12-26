import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';

export interface CooraDesktopSource {
  id: string;
  name: string;
  kind: 'screen' | 'window';
  thumbnailDataUrl: string;
  appIconDataUrl: string | null;
}

export interface CooraDisplayMediaRequest {
  requestId: string;
  sources: CooraDesktopSource[];
  audioRequested: boolean;
}

export interface CooraDisplayMediaSelection {
  requestId: string;
  sourceId: string | null;
  withAudio?: boolean;
}

export interface CooraPlatformInfo {
  platform: NodeJS.Platform;
  arch: string;
  appVersion: string;
  electronVersion: string;
  sessionType: 'wayland' | 'x11' | 'native' | 'unknown';
}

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

export interface CooraDesktopBridge {
  isDesktop: true;
  getDisplaySources: () => Promise<CooraDesktopSource[]>;
  onDisplayMediaRequest: (cb: (req: CooraDisplayMediaRequest) => void) => () => void;
  resolveDisplayMedia: (selection: CooraDisplayMediaSelection) => void;
  openExternal: (url: string) => Promise<boolean>;
  setVoiceActive: (active: boolean) => void;
  onDeepLink: (cb: (url: string) => void) => () => void;
  getPendingDeepLink: () => Promise<string | null>;
  getPlatformInfo: () => Promise<CooraPlatformInfo>;
  getUpdateState: () => Promise<CooraUpdateState>;
  checkForUpdates: () => Promise<CooraUpdateState>;
  downloadUpdate: () => Promise<CooraUpdateState>;
  installUpdate: () => void;
  onUpdateState: (cb: (state: CooraUpdateState) => void) => () => void;
}

const bridge: CooraDesktopBridge = {
  isDesktop: true,

  getDisplaySources: () => ipcRenderer.invoke('coora:desktop:get-display-sources'),

  onDisplayMediaRequest: (cb) => {
    const handler = (_event: IpcRendererEvent, req: CooraDisplayMediaRequest) => cb(req);
    ipcRenderer.on('coora:desktop:pick-display-source', handler);
    return () => {
      ipcRenderer.removeListener('coora:desktop:pick-display-source', handler);
    };
  },

  resolveDisplayMedia: (selection) => {
    ipcRenderer.send('coora:desktop:resolve-display-source', selection);
  },

  openExternal: (url) => ipcRenderer.invoke('coora:desktop:open-external', url),

  setVoiceActive: (active) => {
    ipcRenderer.send('coora:desktop:set-voice-active', Boolean(active));
  },

  onDeepLink: (cb) => {
    const handler = (_event: IpcRendererEvent, url: string) => cb(url);
    ipcRenderer.on('coora:desktop:deep-link', handler);
    return () => {
      ipcRenderer.removeListener('coora:desktop:deep-link', handler);
    };
  },

  getPendingDeepLink: () => ipcRenderer.invoke('coora:desktop:get-pending-deep-link'),

  getPlatformInfo: () => ipcRenderer.invoke('coora:desktop:get-platform-info'),

  getUpdateState: () => ipcRenderer.invoke('coora:desktop:get-update-state'),

  checkForUpdates: () => ipcRenderer.invoke('coora:desktop:check-updates'),

  downloadUpdate: () => ipcRenderer.invoke('coora:desktop:download-update'),

  installUpdate: () => {
    ipcRenderer.send('coora:desktop:install-update');
  },

  onUpdateState: (cb) => {
    const handler = (_event: IpcRendererEvent, state: CooraUpdateState) => cb(state);
    ipcRenderer.on('coora:desktop:update-state', handler);
    return () => {
      ipcRenderer.removeListener('coora:desktop:update-state', handler);
    };
  },
};

contextBridge.exposeInMainWorld('cooraDesktop', bridge);
