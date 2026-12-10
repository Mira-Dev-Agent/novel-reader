import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
// Global stylesheets load before any component so the component modules come later in the cascade:
// the self-hosted font faces, the tokens (the base styles read them), then the shared page and utility classes.
import "@/src/styles/fonts.css";
import "@/src/styles/tokens.css";
import "@/src/styles/base.css";
import "@/src/styles/utilities.css";
import { App } from "@/src/app/App.tsx";
import { startServiceWorker } from "@/src/offline/updates.ts";

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root element");

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

startServiceWorker();
