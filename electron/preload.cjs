// Preload bridge. The page installs window.__meshResolve / window.__meshEvent
// itself; main calls them through executeJavaScript so context isolation stays on.

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("MeshHost", {
  postMessage(json) {
    if (typeof json !== "string") return;
    ipcRenderer.send("mesh:request", json);
  },
});
