import "./nativeHost";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/inter/index.css";
// Bundle flag sprites locally for the exit-country picker. flag-icons is MIT.
import "flag-icons/css/flag-icons.min.css";
import "./styles.css";
import App from "./App";

const rootEl = document.getElementById("root");
if (!rootEl) throw new Error("Root element is missing.");

createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
