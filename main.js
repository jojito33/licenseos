'use strict';
// ═══════════════════════════════════════════════════════════
//  LicenseOS · main.js · Electron bootstrap
// ═══════════════════════════════════════════════════════════
const { app, BrowserWindow, ipcMain, shell, nativeTheme } = require('electron');
const path = require('path');

const IS_DEV = process.argv.includes('--dev');
const PORT   = 3747;
let   win    = null;

// ── Fix Windows: evita crash del network service en Chromium ─
app.commandLine.appendSwitch('allow-insecure-localhost');

// ── Boot servidor Express embebido ──────────────────────────
async function bootServer() {
  process.env.DB_PATH      = path.join(app.getPath('userData'), 'licenses.db');
  process.env.PORT         = String(PORT);
  process.env.IS_ELECTRON  = '1';
  try { require('./server.js'); } catch(e) { console.error('[server]', e.message); }

  // Esperar que Express responda de verdad (hasta 15s)
  const http  = require('http');
  const start = Date.now();
  while (Date.now() - start < 15000) {
    try {
      await new Promise((resolve, reject) => {
        const req = http.get(`http://127.0.0.1:${PORT}/api/ping`, res => {
          res.resume(); res.on('end', resolve);
        });
        req.on('error', reject);
        req.setTimeout(500, () => { req.destroy(); reject(new Error('timeout')); });
      });
      console.log('[main] Servidor listo ✓');
      return;
    } catch (_) {
      await new Promise(r => setTimeout(r, 250));
    }
  }
  console.error('[main] El servidor no respondió a tiempo');
}

// ── Ventana principal ────────────────────────────────────────
function createWindow() {
  nativeTheme.themeSource = 'dark';
  win = new BrowserWindow({
    width: 1320, height: 840,
    minWidth: 980, minHeight: 660,
    frame: false,
    backgroundColor: '#0f1623',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // Usar localhost — más estable que 127.0.0.1 en Windows/Chromium
  win.loadURL(`http://localhost:${PORT}`);
  win.once('ready-to-show', () => {
    win.show();
    if (IS_DEV) win.webContents.openDevTools({ mode: 'detach' });
  });
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  win.on('closed', () => { win = null; });
  win.on('maximize',   () => win?.webContents.send('win:state', true));
  win.on('unmaximize', () => win?.webContents.send('win:state', false));
}

// ── IPC window controls ──────────────────────────────────────
ipcMain.on('win:minimize', () => win?.minimize());
ipcMain.on('win:maximize', () => win?.isMaximized() ? win.restore() : win?.maximize());
ipcMain.on('win:close',    () => win?.close());
ipcMain.handle('win:isMax',() => win?.isMaximized() ?? false);

// ── Single instance ──────────────────────────────────────────
if (!app.requestSingleInstanceLock()) { app.quit(); }
else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
}

app.whenReady().then(async () => {
  await bootServer();
  createWindow();
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
