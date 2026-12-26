import {
  app,
  BrowserWindow,
  desktopCapturer,
  ipcMain,
  Menu,
  nativeImage,
  net,
  protocol,
  screen,
  session,
  shell,
  Tray,
  type DesktopCapturerSource,
  type DisplayMediaRequestHandlerOpts,
  type MenuItemConstructorOptions,
  type Streams,
} from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  checkForUpdates,
  downloadUpdate,
  getUpdateState,
  installUpdate,
  setupAutoUpdater,
} from './updater';

const APP_SCHEME = 'app';
const APP_HOST = 'coora.tech';
const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;
const SPOOFED_ORIGIN = 'https://www.coora.tech';
const API_URLS = ['https://api.coora.tech/*', 'wss://api.coora.tech/*'];
const API_HTTPS_URLS = ['https://api.coora.tech/*'];
const ALLOWED_PERMISSIONS = new Set([
  'media',
  'mediaKeySystem',
  'display-capture',
  'notifications',
  'clipboard-read',
  'clipboard-sanitized-write',
]);

// Must run before app.whenReady()
protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

interface WindowBoundsState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  isMaximized?: boolean;
}

interface CooraDesktopSource {
  id: string;
  name: string;
  kind: 'screen' | 'window';
  thumbnailDataUrl: string;
  appIconDataUrl: string | null;
}

interface DisplayMediaSelection {
  requestId: string;
  sourceId: string | null;
  withAudio?: boolean;
}

interface PendingDisplayRequest {
  sources: DesktopCapturerSource[];
  callback: (streams: Streams) => void;
  timer: NodeJS.Timeout;
}

const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 820;
const MIN_WIDTH = 960;
const MIN_HEIGHT = 640;

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let pendingDeepLink: string | null = extractDeepLink(process.argv);
let rendererReady = false;
let saveBoundsTimer: NodeJS.Timeout | null = null;
const pendingDisplayRequests = new Map<string, PendingDisplayRequest>();

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

function getAppRootDir(): string {
  return path.resolve(__dirname, '..');
}

function getRendererDir(): string {
  return path.join(getAppRootDir(), 'renderer');
}

function getBuildAssetPath(...segments: string[]): string {
  return path.join(getAppRootDir(), 'build', ...segments);
}

function getWindowStatePath(): string {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function extractDeepLink(argv: string[]): string | null {
  for (const arg of argv) {
    if (typeof arg === 'string' && arg.startsWith('coora://')) {
      return arg;
    }
  }
  return null;
}

function isAllowedAppOrigin(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  try {
    return new URL(rawUrl).origin === APP_ORIGIN;
  } catch {
    return false;
  }
}

function isExternalHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function getSessionType(): 'wayland' | 'x11' | 'native' | 'unknown' {
  if (process.platform !== 'linux') return 'native';
  const sessionType = (process.env.XDG_SESSION_TYPE ?? '').toLowerCase();
  if (sessionType === 'wayland' || Boolean(process.env.WAYLAND_DISPLAY)) return 'wayland';
  if (sessionType === 'x11' || Boolean(process.env.DISPLAY)) return 'x11';
  return 'unknown';
}

function registerProtocolClient(): void {
  if (process.defaultApp) {
    if (process.argv.length >= 2) {
      app.setAsDefaultProtocolClient('coora', process.execPath, [path.resolve(process.argv[1])]);
    }
  } else {
    app.setAsDefaultProtocolClient('coora');
  }
}

function focusMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (app.isReady()) {
      createMainWindow();
    }
    return;
  }
  if (!mainWindow.isVisible()) {
    mainWindow.show();
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.focus();
}

function handleDeepLink(rawUrl: string): void {
  if (!rawUrl.startsWith('coora://')) return;
  focusMainWindow();
  if (rendererReady && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('coora:desktop:deep-link', rawUrl);
    pendingDeepLink = null;
  } else {
    pendingDeepLink = rawUrl;
  }
}

function loadWindowState(): WindowBoundsState {
  const fallback: WindowBoundsState = { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT };
  try {
    const raw = fs.readFileSync(getWindowStatePath(), 'utf8');
    const parsed = JSON.parse(raw) as Partial<WindowBoundsState>;
    const width = typeof parsed.width === 'number' && parsed.width >= MIN_WIDTH ? parsed.width : DEFAULT_WIDTH;
    const height = typeof parsed.height === 'number' && parsed.height >= MIN_HEIGHT ? parsed.height : DEFAULT_HEIGHT;
    const state: WindowBoundsState = {
      width,
      height,
      isMaximized: Boolean(parsed.isMaximized),
    };
    if (typeof parsed.x === 'number' && typeof parsed.y === 'number') {
      const display = screen.getDisplayMatching({ x: parsed.x, y: parsed.y, width, height });
      const area = display.workArea;
      const inBounds =
        parsed.x + 80 > area.x &&
        parsed.y + 80 > area.y &&
        parsed.x < area.x + area.width - 80 &&
        parsed.y < area.y + area.height - 80;
      if (inBounds) {
        state.x = parsed.x;
        state.y = parsed.y;
      }
    }
    return state;
  } catch {
    return fallback;
  }
}

function saveWindowStateNow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    const isMaximized = mainWindow.isMaximized();
    const bounds = isMaximized ? mainWindow.getNormalBounds() : mainWindow.getBounds();
    const next: WindowBoundsState = {
      x: bounds.x,
      y: bounds.y,
      width: Math.max(MIN_WIDTH, bounds.width),
      height: Math.max(MIN_HEIGHT, bounds.height),
      isMaximized,
    };
    fs.mkdirSync(path.dirname(getWindowStatePath()), { recursive: true });
    fs.writeFileSync(getWindowStatePath(), JSON.stringify(next));
  } catch {
    // ignore disk errors for non-critical bounds persistence
  }
}

function scheduleSaveWindowState(): void {
  if (saveBoundsTimer) clearTimeout(saveBoundsTimer);
  saveBoundsTimer = setTimeout(() => {
    saveBoundsTimer = null;
    saveWindowStateNow();
  }, 250);
}

function setupAppMenu(): void {
  if (process.platform === 'darwin') {
    const template: MenuItemConstructorOptions[] = [
      { role: 'appMenu' },
      { role: 'editMenu' },
      { role: 'viewMenu' },
      { role: 'windowMenu' },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  } else {
    Menu.setApplicationMenu(null);
  }
}

function setupTray(): void {
  if (tray) return;
  const icon32 = getBuildAssetPath('icons', '32x32.png');
  const icon512 = getBuildAssetPath('icon.png');
  const iconPath = fs.existsSync(icon32) ? icon32 : icon512;
  if (!fs.existsSync(iconPath)) return;

  const image = nativeImage.createFromPath(iconPath);
  if (image.isEmpty()) return;

  try {
    tray = new Tray(process.platform === 'darwin' ? image.resize({ width: 18, height: 18 }) : image);
    tray.setToolTip('Coora');
    tray.setContextMenu(
      Menu.buildFromTemplate([
        {
          label: 'Open Coora',
          click: () => focusMainWindow(),
        },
        {
          label: 'Check for updates...',
          click: () => {
            focusMainWindow();
            void checkForUpdates(true);
          },
        },
        { type: 'separator' },
        {
          label: 'Quit Coora',
          click: () => {
            isQuitting = true;
            app.quit();
          },
        },
      ]),
    );
    tray.on('click', () => focusMainWindow());
    tray.on('double-click', () => focusMainWindow());
  } catch {
    tray = null;
  }
}

function serializeSources(sources: DesktopCapturerSource[]): CooraDesktopSource[] {
  return sources.map((source) => ({
    id: source.id,
    name: source.name,
    kind: source.id.startsWith('screen:') ? 'screen' : 'window',
    thumbnailDataUrl: source.thumbnail.toDataURL(),
    appIconDataUrl: source.appIcon && !source.appIcon.isEmpty() ? source.appIcon.toDataURL() : null,
  }));
}

async function fetchDisplaySources(): Promise<DesktopCapturerSource[]> {
  return desktopCapturer.getSources({
    types: ['screen', 'window'],
    thumbnailSize: { width: 320, height: 180 },
    fetchWindowIcons: true,
  });
}

function resolveDisplayRequest(requestId: string, sourceId: string | null, withAudio?: boolean): void {
  const pending = pendingDisplayRequests.get(requestId);
  if (!pending) return;
  pendingDisplayRequests.delete(requestId);
  clearTimeout(pending.timer);

  if (sourceId === null) {
    pending.callback({});
    return;
  }

  const chosen =
    pending.sources.find((s) => s.id === sourceId) ??
    pending.sources.find((s) => s.id.startsWith('screen:')) ??
    pending.sources[0];

  if (!chosen) {
    pending.callback({});
    return;
  }

  const streams: Streams = { video: chosen };
  if (withAudio && process.platform === 'win32') {
    streams.audio = 'loopback';
  }
  pending.callback(streams);
}

function setupSessionNetworkingAndPermissions(): void {
  const ses = session.defaultSession;

  // Cara 1: Spoof Origin on API/WS requests so backend accepts desktop requests without backend changes
  ses.webRequest.onBeforeSendHeaders({ urls: API_URLS }, (details, callback) => {
    const requestHeaders = { ...details.requestHeaders };
    for (const key of Object.keys(requestHeaders)) {
      if (key.toLowerCase() === 'origin') {
        delete requestHeaders[key];
      }
    }
    requestHeaders['Origin'] = SPOOFED_ORIGIN;
    callback({ requestHeaders });
  });

  // Normalize Access-Control-Allow-Origin back to app://coora.tech so Chromium accepts responses
  ses.webRequest.onHeadersReceived({ urls: API_HTTPS_URLS }, (details, callback) => {
    if (!details.responseHeaders) {
      callback({});
      return;
    }
    const responseHeaders = { ...details.responseHeaders };
    let modified = false;
    for (const key of Object.keys(responseHeaders)) {
      if (key.toLowerCase() === 'access-control-allow-origin') {
        responseHeaders[key] = [APP_ORIGIN];
        modified = true;
      }
    }
    callback(modified ? { responseHeaders } : {});
  });

  // Auto-approve media, screen capture, and notification permissions for app://coora.tech only
  ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const originUrl = details.requestingUrl || webContents.getURL();
    callback(ALLOWED_PERMISSIONS.has(permission) && isAllowedAppOrigin(originUrl));
  });

  ses.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
    const originUrl = requestingOrigin || webContents?.getURL() || '';
    return ALLOWED_PERMISSIONS.has(permission) && isAllowedAppOrigin(originUrl);
  });

  // Cross-OS Screen Share handler (Windows, macOS, Linux X11 & Wayland)
  const displayHandlerOpts: DisplayMediaRequestHandlerOpts = {
    useSystemPicker: process.platform === 'darwin',
  };

  ses.setDisplayMediaRequestHandler(async (request, callback) => {
    let sources: DesktopCapturerSource[] = [];
    try {
      sources = await fetchDisplaySources();
    } catch {
      callback({});
      return;
    }

    if (sources.length === 0) {
      callback({});
      return;
    }

    const fallbackScreen = sources.find((s) => s.id.startsWith('screen:')) ?? sources[0];
    if (!mainWindow || mainWindow.isDestroyed() || !rendererReady) {
      callback({ video: fallbackScreen });
      return;
    }

    const requestId = crypto.randomUUID();
    const timer = setTimeout(() => {
      const pending = pendingDisplayRequests.get(requestId);
      if (!pending) return;
      pendingDisplayRequests.delete(requestId);
      callback({ video: fallbackScreen });
    }, 90_000);

    pendingDisplayRequests.set(requestId, { sources, callback, timer });
    mainWindow.webContents.send('coora:desktop:pick-display-source', {
      requestId,
      sources: serializeSources(sources),
      audioRequested: Boolean(request.audioRequested),
    });
  }, displayHandlerOpts);
}

function setupAppProtocol(): void {
  protocol.handle(APP_SCHEME, async (request) => {
    let reqUrl: URL;
    try {
      reqUrl = new URL(request.url);
    } catch {
      return new Response('Bad Request', { status: 400 });
    }

    if (reqUrl.hostname !== APP_HOST) {
      return new Response('Not Found', { status: 404 });
    }

    const rendererRoot = getRendererDir();
    const rawPath = decodeURIComponent(reqUrl.pathname || '/');
    const relPath = rawPath.replace(/^\/+/, '');
    const candidate = path.resolve(rendererRoot, relPath || 'index.html');
    const safePrefix = rendererRoot.endsWith(path.sep) ? rendererRoot : `${rendererRoot}${path.sep}`;

    let targetFile: string | null = null;
    if (candidate === rendererRoot || candidate.startsWith(safePrefix)) {
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          targetFile = candidate;
        }
      } catch {
        targetFile = null;
      }
    }

    if (!targetFile) {
      if (path.extname(rawPath)) {
        return new Response('Not Found', { status: 404 });
      }
      targetFile = path.join(rendererRoot, 'index.html');
    }

    return net.fetch(pathToFileURL(targetFile).toString());
  });
}

function setupIpcHandlers(): void {
  ipcMain.handle('coora:desktop:get-display-sources', async () => {
    const sources = await fetchDisplaySources();
    return serializeSources(sources);
  });

  ipcMain.on('coora:desktop:resolve-display-source', (_event, selection: DisplayMediaSelection) => {
    if (!selection || typeof selection.requestId !== 'string') return;
    resolveDisplayRequest(selection.requestId, selection.sourceId ?? null, selection.withAudio);
  });

  ipcMain.handle('coora:desktop:open-external', async (_event, rawUrl: string) => {
    if (typeof rawUrl !== 'string' || !isExternalHttpUrl(rawUrl)) return false;
    await shell.openExternal(rawUrl);
    return true;
  });

  ipcMain.on('coora:desktop:set-voice-active', (_event, active: boolean) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.setBackgroundThrottling(!active);
    }
  });

  ipcMain.handle('coora:desktop:get-pending-deep-link', () => {
    rendererReady = true;
    const url = pendingDeepLink;
    pendingDeepLink = null;
    return url;
  });

  ipcMain.handle('coora:desktop:get-platform-info', () => ({
    platform: process.platform,
    arch: process.arch,
    appVersion: app.getVersion(),
    electronVersion: process.versions.electron,
    sessionType: getSessionType(),
  }));

  ipcMain.handle('coora:desktop:get-update-state', () => getUpdateState());
  ipcMain.handle('coora:desktop:check-updates', () => checkForUpdates(true));
  ipcMain.handle('coora:desktop:download-update', () => downloadUpdate());
  ipcMain.on('coora:desktop:install-update', () => installUpdate());
}

function createMainWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    focusMainWindow();
    return;
  }

  const state = loadWindowState();
  const iconPath = getBuildAssetPath('icon.png');
  rendererReady = false;

  mainWindow = new BrowserWindow({
    x: state.x,
    y: state.y,
    width: state.width,
    height: state.height,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    title: 'Coora',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: process.platform !== 'darwin',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  if (process.platform !== 'darwin') {
    mainWindow.setMenuBarVisibility(false);
  }

  if (state.isMaximized) {
    mainWindow.maximize();
  }

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
  });

  mainWindow.on('resize', scheduleSaveWindowState);
  mainWindow.on('move', scheduleSaveWindowState);
  mainWindow.on('close', (event) => {
    saveWindowStateNow();
    if (!isQuitting && tray) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });

  mainWindow.on('closed', () => {
    rendererReady = false;
    for (const [id, pending] of pendingDisplayRequests.entries()) {
      clearTimeout(pending.timer);
      pending.callback({});
      pendingDisplayRequests.delete(id);
    }
    mainWindow = null;
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isExternalHttpUrl(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedAppOrigin(url)) {
      event.preventDefault();
      if (isExternalHttpUrl(url)) {
        void shell.openExternal(url);
      }
    }
  });

  void mainWindow.loadURL(`${APP_ORIGIN}/`);
}

if (gotSingleInstanceLock) {
  app.on('second-instance', (_event, argv) => {
    focusMainWindow();
    const deepLink = extractDeepLink(argv);
    if (deepLink) {
      handleDeepLink(deepLink);
    }
  });

  app.on('open-url', (event, url) => {
    event.preventDefault();
    handleDeepLink(url);
  });

  app.on('before-quit', () => {
    isQuitting = true;
    saveWindowStateNow();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && !tray) {
      app.quit();
    }
  });

  app.on('activate', () => {
    focusMainWindow();
  });

  void app.whenReady().then(() => {
    registerProtocolClient();
    setupAppMenu();
    setupAppProtocol();
    setupSessionNetworkingAndPermissions();
    setupIpcHandlers();
    setupTray();
    setupAutoUpdater(
      () => mainWindow,
      () => {
        isQuitting = true;
        saveWindowStateNow();
      },
    );
    createMainWindow();
  });
}
