'use strict';
// Electron shell: single window, tray icon, native notifications, data kept in %APPDATA%\Market Scanner Pro
// (Electron's userData folder) so updates and reinstalls never touch the user's history or settings.

const { app, BrowserWindow, Tray, Menu, Notification, shell, dialog, ipcMain, nativeImage, nativeTheme, net } = require('electron');
const path = require('path');
const { createApp } = require('./server');

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

let win = null, tray = null, backend = null, quitting = false, port = 0, minimizeToTray = true;

function iconImage() {
  const p = path.join(__dirname, 'build', 'icon.png');
  try { const i = nativeImage.createFromPath(p); return i.isEmpty() ? undefined : i; } catch { return undefined; }
}

async function start() {
  const demo = process.argv.includes('--demo');
  // Use Chromium's network stack for exchange requests: it follows the Windows proxy/VPN settings, DNS and
  // certificate store exactly like the user's browser does (Node's own fetch does not).
  globalThis.MSP_FETCH = (url, opts) => net.fetch(url, opts);
  try {
    backend = createApp({
      dataDir: app.getPath('userData'), demo, port: 0,
      log: (...a) => console.log('[scanner]', ...a),
      hooks: {
        onAlert: (a) => {
          if (!Notification.isSupported()) return;
          if (a.type === 'swing' || a.type === 'signal' || a.type === 'funding') {
            new Notification({ title: a.title, body: a.detail, silent: false }).show();
          }
        },
        onSettings: (s) => { minimizeToTray = !!s.minimizeToTray; applyTheme(s.theme); }
      }
    });
  } catch (e) {
    // e.g. the history was created by a newer version: tell the user, never touch the file.
    dialog.showErrorBox('Market Scanner Pro could not open your history', e.message);
    app.exit(1); return;
  }
  try {
    port = await backend.listen();
  } catch (e) {
    dialog.showErrorBox('Market Scanner Pro could not start', e.message);
    app.exit(1); return;
  }
  const settings = backend.db.getSettings();
  minimizeToTray = !!settings.minimizeToTray;
  applyTheme(settings.theme);
  createWindow();
  createTray();
}

function applyTheme(t) { nativeTheme.themeSource = t === 'light' || t === 'dark' ? t : 'system'; }

function createWindow() {
  win = new BrowserWindow({
    width: 1440, height: 920, minWidth: 1080, minHeight: 700, show: false,
    title: 'Market Scanner Pro', backgroundColor: '#0e1418', icon: iconImage(), autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  win.removeMenu();
  win.loadURL(`http://127.0.0.1:${port}/`);
  win.once('ready-to-show', () => win.show());
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.on('close', (e) => { if (!quitting && minimizeToTray && tray) { e.preventDefault(); win.hide(); } });
}

function showWindow() { if (!win) createWindow(); if (win.isMinimized()) win.restore(); win.show(); win.focus(); }

function createTray() {
  const img = iconImage();
  if (!img) return;
  tray = new Tray(img.resize({ width: 16, height: 16 }));
  tray.setToolTip('Market Scanner Pro');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Market Scanner Pro', click: showWindow },
    { label: 'Open data folder', click: () => shell.openPath(backend.dataDir) },
    { type: 'separator' },
    { label: 'Quit', click: () => { quitting = true; app.quit(); } }
  ]));
  tray.on('click', showWindow);
}

ipcMain.handle('msp:open-folder', async (_e, which) => {
  const dir = which === 'backups' ? backend.db.backupDir : which === 'exports' ? backend.db.exportDir : backend.dataDir;
  return shell.openPath(dir);
});
ipcMain.handle('msp:pick-backup', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Choose a backup to restore', filters: [{ name: 'Market Scanner backup', extensions: ['db'] }], properties: ['openFile'], defaultPath: backend.db.backupDir });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle('msp:save-backup-as', async () => {
  const r = await dialog.showSaveDialog(win, { title: 'Save a backup copy', defaultPath: path.join(app.getPath('documents'), `market-scanner-backup-${new Date().toISOString().slice(0, 10)}.db`), filters: [{ name: 'Market Scanner backup', extensions: ['db'] }] });
  if (r.canceled || !r.filePath) return null;
  return backend.db.backupTo(r.filePath);
});

app.on('second-instance', showWindow);
app.on('before-quit', () => { quitting = true; });
app.on('window-all-closed', () => { if (quitting || !tray) app.quit(); });
app.on('will-quit', (e) => {
  if (backend) { const b = backend; backend = null; e.preventDefault(); b.close().finally(() => app.quit()); }
});
app.whenReady().then(start);
