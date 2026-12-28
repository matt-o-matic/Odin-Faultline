import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import "./styles.css";
import "./incidents.css";
import "./auth.css";
import "./repositories.css";
import "./styles-settings.css";
import "./sources.css";
import "./devices.css";
import "./workspace-cleanup.css";
import "./cost.css";

const root = document.getElementById("root");
if (!root) throw new Error("Missing application root");

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
