import "./nativeHost";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/inter/index.css";
import "./styles.css";
import { installLiquidGlass } from "./liquidGlass";
import App from "./App";

installLiquidGlass();

const rootEl = document.getElementById("root");
if (!rootEl) throw new Error("Root element is missing.");

createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
