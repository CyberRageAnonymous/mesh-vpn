// Installed before anything else loads. Wraps Android's window.MeshNative as
// window.MeshHost, so I don't have to race page load with addJavascriptInterface.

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
