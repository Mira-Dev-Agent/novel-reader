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

// Safari on iOS applies :active to a tapped element only when the page listens for touches; an empty passive
// listener is enough, and it doesn't delay scrolling.
document.addEventListener("touchstart", () => undefined, { passive: true });

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root element");

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

startServiceWorker();
