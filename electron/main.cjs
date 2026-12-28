// Electron entry point for the Mesh VPN desktop app.
// The window is only a shell: the same web UI runs on Android, and all
// tunnel work lives in MeshController + sing-box.

const { app, BrowserWindow, Menu, clipboard, ipcMain, nativeTheme, session, shell } = require("electron");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { AppStore } = require("./lib/store.cjs");
const { MeshController } = require("./lib/controller.cjs");

app.setName("Mesh VPN");
if (process.platform === "win32") app.setAppUserModelId("com.cyberrage.meshvpn");

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  start();
}

let mainWindow = null;
let controller = null;
let store = null;
let rendererLoaded = false;
let pendingEvents = [];
let currentTheme = "system";
let autoConnectStarted = false;
let shutdownStarted = false;
let shutdownDone = false;

const DEV_URL = process.env.MESH_DEV_URL || "";
const DIST_INDEX = path.join(__dirname, "..", "dist", "index.html");
const STYLES = new Set(["lite", "glass"]);
const THEMES = new Set(["system", "dark", "light"]);

// Saved look for the very first paint; index.html reads these query params.
function savedAppearance() {
  const settings = (store && store.state && store.state.settings) || {};
  return {
    style: STYLES.has(settings.style) ? settings.style : "lite",
    theme: THEMES.has(settings.theme) ? settings.theme : "system",
  };
}

function devUrlWithAppearance(saved) {
  try {
    const url = new URL(DEV_URL);
    url.searchParams.set("style", saved.style);
    url.searchParams.set("theme", saved.theme);
    return url.toString();
  } catch {
    return DEV_URL;
  }
}

function overlayPalette(theme) {
  const dark = theme === "dark" || (theme === "system" && nativeTheme.shouldUseDarkColors);
  return dark
    ? { color: "#05070f", symbolColor: "#eef4ff" }
    : { color: "#edf3f8", symbolColor: "#0b1220" };
}

function applyOverlay(theme = currentTheme) {
  currentTheme = theme;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.setBackgroundColor(overlayPalette(theme).color);
  } catch {
    // Some platforms ignore live background color changes.
  }
  if (process.platform === "darwin") return;
  try {
    mainWindow.setTitleBarOverlay({ ...overlayPalette(theme), height: 38 });
  } catch {
    // Older window managers may not support live overlay updates.
  }
}

function sendScript(script) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.executeJavaScript(script, true).catch(() => {
    // Page reloaded or closed while the event was in flight.
  });
}

function sendResolve(sender, id, response) {
  if (!sender || sender.isDestroyed()) return;
  const script = `window.__meshResolve && window.__meshResolve(${JSON.stringify(String(id))}, ${JSON.stringify(JSON.stringify(response))})`;
  sender.executeJavaScript(script, true).catch(() => {});
}

function pushEvent(event) {
  if (!rendererLoaded) {
    pendingEvents.push(event);
    if (pendingEvents.length > 40) pendingEvents = pendingEvents.slice(-40);
    return;
  }
  sendScript(`window.__meshEvent && window.__meshEvent(${JSON.stringify(JSON.stringify(event))})`);
}

function flushEvents() {
  const events = pendingEvents;
  pendingEvents = [];
  for (const event of events) {
    sendScript(`window.__meshEvent && window.__meshEvent(${JSON.stringify(JSON.stringify(event))})`);
  }
}

async function handleRequest(sender, raw) {
  let request;
  try {
    request = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return;
  }
  if (!request || typeof request !== "object") return;
  const id = request.id == null ? "" : String(request.id);
  if (!id) return;

  let response;
  try {
    const result = await controller.handle(request.method, request.params || {});
    response = { ok: true, result };
  } catch (err) {
    response = { ok: false, error: err && err.message ? String(err.message) : "Something went wrong." };
  }
  sendResolve(sender, id, response);
}

function openExternalUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      void shell.openExternal(parsed.toString()).catch(() => {});
    }
  } catch {
    // Ignore malformed URLs from the renderer.
  }
}

function createWindow() {
  const isMac = process.platform === "darwin";
  const saved = savedAppearance();
  currentTheme = saved.theme;
  const palette = overlayPalette(currentTheme);
  const windowOptions = {
    width: 440,
    height: 900,
    minWidth: 380,
    minHeight: 680,
    show: false,
    title: "Mesh VPN",
    backgroundColor: palette.color,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
      backgroundThrottling: false,
    },
  };

  if (isMac) {
    windowOptions.titleBarStyle = "hiddenInset";
    windowOptions.trafficLightPosition = { x: 18, y: 17 };
  } else {
    windowOptions.titleBarStyle = "hidden";
    windowOptions.titleBarOverlay = { ...palette, height: 38 };
  }

  mainWindow = new BrowserWindow(windowOptions);
  rendererLoaded = false;
  pendingEvents = [];

  if (isMac) {
    mainWindow.setWindowButtonVisibility(true);
  }

  mainWindow.setMenuBarVisibility(false);
  mainWindow.once("ready-to-show", () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show();
  });

  const allowedOrigin = DEV_URL ? new URL(DEV_URL).origin : pathToFileURL(DIST_INDEX).href;
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternalUrl(url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    const allowed = DEV_URL ? url.startsWith(allowedOrigin) : url.startsWith(allowedOrigin);
    if (!allowed) {
      event.preventDefault();
      openExternalUrl(url);
    }
  });
  mainWindow.webContents.on("will-attach-webview", (event) => {
    event.preventDefault();
  });

  mainWindow.webContents.on("did-start-loading", () => {
    rendererLoaded = false;
  });
  mainWindow.webContents.on("did-finish-load", () => {
    rendererLoaded = true;
    applyOverlay(currentTheme);
    flushEvents();
    if (!autoConnectStarted) {
      autoConnectStarted = true;
      if (process.env.MESH_NO_AUTOCONNECT !== "1") {
        setTimeout(() => {
          if (controller) controller.autoConnect().catch(() => {});
        }, 50);
      }
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
    rendererLoaded = false;
    pendingEvents = [];
  });

  if (DEV_URL) {
    void mainWindow.loadURL(devUrlWithAppearance(saved));
  } else {
    void mainWindow.loadFile(DIST_INDEX, { query: { style: saved.style, theme: saved.theme } });
  }
}

async function shutdownAndExit() {
  if (shutdownStarted) return;
  shutdownStarted = true;
  try {
    if (controller) {
      await Promise.race([
        controller.shutdown(),
        new Promise((resolve) => setTimeout(resolve, 6000)),
      ]);
    }
  } catch {
    // Always exit even if the core is stubborn.
  }
  shutdownDone = true;
  app.exit(0);
}

function registerIpc() {
  ipcMain.on("mesh:request", (event, raw) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return;
    void handleRequest(event.sender, raw);
  });
}

function start() {
  app.on("second-instance", () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);

    try {
      session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
      session.defaultSession.setPermissionCheckHandler(() => false);
    } catch {
      // Not fatal if the permission API rejects this.
    }

    const dataDir = process.env.MESH_DATA_DIR || path.join(app.getPath("userData"));
    store = new AppStore({
      dataDir,
      version: app.getVersion() || require("../package.json").version || "0.1.0",
    });
    controller = new MeshController({
      store,
      clipboard,
      openExternal: (url) => shell.openExternal(url),
      emit: (event) => pushEvent(event),
      onThemeChange: (theme) => applyOverlay(theme),
    });
    currentTheme = savedAppearance().theme;
    nativeTheme.on("updated", () => applyOverlay(currentTheme));

    registerIpc();
    createWindow();
  });

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0 && controller) createWindow();
  });

  app.on("window-all-closed", () => {
    app.quit();
  });

  app.on("before-quit", (event) => {
    if (shutdownDone) return;
    event.preventDefault();
    void shutdownAndExit();
  });

  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      if (app.isReady()) void shutdownAndExit();
      else process.exit(0);
    });
  }
}
