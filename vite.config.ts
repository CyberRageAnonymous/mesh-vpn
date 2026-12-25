import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// base "./" so the same build loads from Electron (file://) and the
// Android WebView assets folder without absolute-path surprises.
export default defineConfig({
  base: "./",
  plugins: [react()],
  build: {
    outDir: "dist",
    assetsInlineLimit: 4096,
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
  },
});
