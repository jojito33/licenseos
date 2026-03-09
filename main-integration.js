// ══════════════════════════════════════════════════════════════════
// INTEGRACIÓN EN TECNITEC — main.js (Electron)
// Copiá este código al principio de tu main.js existente
// ══════════════════════════════════════════════════════════════════

const { app, BrowserWindow, dialog } = require('electron');
const path = require('path');
const { validate } = require('./license'); // ← agregás esta línea

// ── Ventana de "verificando licencia..." ─────────────────────────
function createSplashLicense() {
  const splash = new BrowserWindow({
    width: 380, height: 220,
    frame: false, transparent: false,
    resizable: false, center: true,
    alwaysOnTop: true,
    webPreferences: { nodeIntegration: false }
  });

  splash.loadURL(`data:text/html,
    <html>
    <head>
      <style>
        * { margin:0; padding:0; box-sizing:border-box; }
        body {
          background: #07090f; color: #dde8f5;
          font-family: 'Segoe UI', sans-serif;
          display: flex; flex-direction: column;
          align-items: center; justify-content: center;
          height: 100vh; gap: 16px;
          border: 1px solid #1b2538;
        }
        .spin {
          width: 32px; height: 32px;
          border: 3px solid #1b2538;
          border-top-color: #00e5ff;
          border-radius: 50%;
          animation: s .7s linear infinite;
        }
        @keyframes s { to { transform: rotate(360deg); } }
        p { font-size: 13px; color: #3d5270; letter-spacing: .05em; }
        .brand { font-size: 11px; color: #1b2538; letter-spacing: .15em; font-weight: 700; }
      </style>
    </head>
    <body>
      <div class="brand">TECNITEC CORE</div>
      <div class="spin"></div>
      <p>Verificando licencia...</p>
    </body>
    </html>
  `);

  return splash;
}

// ── Ventana de error de licencia ─────────────────────────────────
function createErrorWindow(result) {
  const msgs = {
    EXPIRED:           { title: 'Licencia Vencida',     color: '#ff3c5a', icon: '⚠️' },
    SUSPENDED:         { title: 'Licencia Suspendida',  color: '#ffc400', icon: '⛔' },
    NOT_FOUND:         { title: 'Licencia No Válida',   color: '#ff3c5a', icon: '🔒' },
    MACHINE_MISMATCH:  { title: 'Máquina No Autorizada',color: '#ff3c5a', icon: '🖥'  },
    GRACE_EXPIRED:     { title: 'Sin Conexión',         color: '#ffc400', icon: '📡' },
    NO_CACHE:          { title: 'Sin Conexión',         color: '#ffc400', icon: '📡' },
    default:           { title: 'Error de Licencia',    color: '#ff3c5a', icon: '❌' },
  };
  const { title, color, icon } = msgs[result.code] || msgs.default;
  const errorLines = (result.error || 'Error desconocido').replace(/\n/g, '<br>');

  const win = new BrowserWindow({
    width: 420, height: 300,
    frame: false, resizable: false, center: true,
    alwaysOnTop: true,
    webPreferences: { nodeIntegration: false }
  });

  win.loadURL(`data:text/html,
    <html>
    <head>
      <style>
        * { margin:0; padding:0; box-sizing:border-box; }
        body {
          background: #07090f; color: #dde8f5;
          font-family: 'Segoe UI', sans-serif;
          display: flex; flex-direction: column;
          align-items: center; justify-content: center;
          height: 100vh; padding: 28px; text-align: center;
          border: 1px solid ${color}44;
        }
        .icon { font-size: 2.4rem; margin-bottom: 10px; }
        h2 { font-size: 1rem; font-weight: 700; color: ${color}; margin-bottom: 10px; }
        p { font-size: .82rem; color: #8899aa; line-height: 1.65; margin-bottom: 18px; }
        button {
          background: ${color}; color: #07090f;
          border: none; border-radius: 7px;
          padding: 9px 24px; font-size: .82rem; font-weight: 700;
          cursor: pointer; letter-spacing: .04em;
        }
        .code { font-size: .7rem; color: #1b2538; margin-top: 10px;
          font-family: monospace; }
      </style>
    </head>
    <body>
      <div class="icon">${icon}</div>
      <h2>${title}</h2>
      <p>${errorLines}</p>
      <button onclick="require('electron').ipcRenderer.send('exit-app')">Salir</button>
      <div class="code">Código: ${result.code || '—'}</div>
    </body>
    </html>
  `);

  return win;
}

// ── MAIN — reemplazá tu app.whenReady con esto ───────────────────
app.whenReady().then(async () => {

  // 1. Mostrar splash de verificación
  const splash = createSplashLicense();

  // 2. Validar licencia
  let licResult;
  try {
    licResult = await validate();
  } catch(e) {
    licResult = { valid: false, code: 'ERROR', error: e.message };
  }

  // 3. Cerrar splash
  splash.close();

  // 4a. Licencia inválida → mostrar error y salir
  if (!licResult.valid) {
    const errWin = createErrorWindow(licResult);
    const { ipcMain } = require('electron');
    ipcMain.on('exit-app', () => app.quit());
    return; // No abre TECNITEC
  }

  // 4b. Licencia válida → arrancar TECNITEC normalmente
  // (pegá acá tu código original de createWindow)

  // Ejemplo:
  const mainWin = new BrowserWindow({
    width: 1280, height: 800,
    // ... tus opciones ...
    webPreferences: { nodeIntegration: true, contextIsolation: false }
  });

  mainWin.loadFile('index.html');

  // Pasar datos de licencia al renderer (opcional — para mostrar el widget)
  mainWin.webContents.on('did-finish-load', () => {
    mainWin.webContents.executeJavaScript(`
      window.__LICENSE__ = ${JSON.stringify({
        valid:        licResult.valid,
        plan:         licResult.plan,
        daysLeft:     licResult.daysLeft,
        expiresAt:    licResult.expiresAt,
        clientName:   licResult.clientName,
        offline:      licResult.offline || false,
        daysOffline:  licResult.daysOffline || 0,
        source:       licResult.source,
      })};
      // Dispara evento para que el widget del sidebar se actualice
      window.dispatchEvent(new Event('license-loaded'));
    `);
  });

  // Alerta si vence en 7 días
  if (licResult.daysLeft != null && licResult.daysLeft <= 7 && licResult.daysLeft >= 0) {
    setTimeout(() => {
      dialog.showMessageBox(mainWin, {
        type: 'warning', title: 'Licencia por vencer',
        message: `Tu suscripción vence en ${licResult.daysLeft} día${licResult.daysLeft !== 1 ? 's' : ''}.`,
        detail: 'Contactá a tu proveedor para renovarla y evitar interrupciones.',
        buttons: ['OK']
      });
    }, 3000);
  }
});
