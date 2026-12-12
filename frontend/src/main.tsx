import "./styles.css";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { applyEffectiveSettings, DEFAULT_SETTINGS } from "./api/settings";
import AuthGate from "./AuthGate";
import { applyTheme } from "./theme";

// Legacy anonymous preferences must not become the next account's settings.
applyEffectiveSettings(DEFAULT_SETTINGS);
applyTheme(DEFAULT_SETTINGS.theme);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <AuthGate />
  </StrictMode>,
);
