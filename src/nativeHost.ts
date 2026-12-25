// I install this shim before anything else loads, so that when Android
// hands me window.MeshNative I can present it as the window.MeshHost
// that bridge.ts expects. That way I don't have to race the page load
// with addJavascriptInterface for MeshHost itself.

declare global {
  interface Window {
    MeshNative?: { postMessage(json: string): void };
  }
}

if (
  typeof window !== "undefined" &&
  !window.MeshHost &&
  window.MeshNative &&
  typeof window.MeshNative.postMessage === "function"
) {
  window.MeshHost = {
    postMessage(json: string) {
      window.MeshNative!.postMessage(json);
    },
  };
}

export {};
