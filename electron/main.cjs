const { app, BrowserWindow, globalShortcut, ipcMain, desktopCapturer, session, screen } = require('electron');
const path = require('path');

let mainWindow = null;
let stealthEnabled = true;

function createWindow() {
  const { width: screenW } = screen.getPrimaryDisplay().workAreaSize;
  const winW = 540;
  const winH = 680;

  mainWindow = new BrowserWindow({
    width: winW,
    height: winH,
    x: Math.max(20, screenW - winW - 24),
    y: 24,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    resizable: true,
    hasShadow: false,
    skipTaskbar: stealthEnabled,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  // Excluded from Zoom / Teams / Meet / OBS screen capture on Windows & macOS
  mainWindow.setContentProtection(stealthEnabled);
  mainWindow.setAlwaysOnTop(true, 'screen-saver');

  // Enable native Windows WASAPI system audio loopback via getDisplayMedia
  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen'] });
      callback({ video: sources[0], audio: 'loopback' });
    } catch (err) {
      console.error('DisplayMedia error:', err);
      callback({});
    }
  });

  const isDev = process.argv.includes('--dev') || Boolean(process.env.VITE_DEV_SERVER_URL);
  const devUrl = process.env.VITE_DEV_SERVER_URL || 'http://localhost:5173';
  if (isDev) {
    mainWindow.loadURL(devUrl);
  } else {
    mainWindow.loadURL('http://localhost:3001');
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function registerShortcuts() {
  // Panic hide / show
  globalShortcut.register('CommandOrControl+Shift+H', () => {
    if (!mainWindow) return;
    if (mainWindow.isVisible()) {
      mainWindow.hide();
    } else {
      mainWindow.showInactive();
    }
  });

  // Instant screenshot solve
  globalShortcut.register('CommandOrControl+Shift+S', () => {
    if (!mainWindow) return;
    mainWindow.webContents.send('hotkey', 'screenshot-solve');
  });

  // Force answer now
  globalShortcut.register('CommandOrControl+Shift+A', () => {
    if (!mainWindow) return;
    mainWindow.webContents.send('hotkey', 'answer-now');
  });
}

ipcMain.handle('set-stealth', (_event, enabled) => {
  stealthEnabled = Boolean(enabled);
  if (mainWindow) {
    mainWindow.setContentProtection(stealthEnabled);
    mainWindow.setSkipTaskbar(stealthEnabled);
  }
  return stealthEnabled;
});

ipcMain.handle('get-stealth', () => stealthEnabled);

ipcMain.handle('set-opacity', (_event, opacity) => {
  if (mainWindow) {
    mainWindow.setOpacity(Math.min(1, Math.max(0.25, Number(opacity) || 0.95)));
  }
});

ipcMain.handle('minimize-window', () => {
  if (mainWindow) mainWindow.minimize();
});

ipcMain.handle('close-window', () => {
  app.quit();
});

ipcMain.handle('capture-screen', async () => {
  const primary = screen.getPrimaryDisplay();
  const { width, height } = primary.size;
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: Math.min(1920, width), height: Math.min(1080, height) }
  });
  if (!sources.length) throw new Error('No screen source available');
  return sources[0].thumbnail.toDataURL();
});

app.whenReady().then(async () => {
  const isDev = process.argv.includes('--dev') || Boolean(process.env.VITE_DEV_SERVER_URL);
  if (!isDev) {
    try {
      const serverMod = await import('../server/index.js');
      await serverMod.startServer(3001);
    } catch (err) {
      console.error('Embedded server start error:', err);
    }
  }
  createWindow();
  registerShortcuts();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
