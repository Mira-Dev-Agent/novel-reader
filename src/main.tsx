import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
// Global stylesheets load before any component so the component modules come later in the cascade:
// the tokens first (the base styles read them), then the shared page and utility classes.
import "@/styles/tokens.css";
import "@/styles/base.css";
import "@/styles/utilities.css";
import { App } from "@/app/App.tsx";

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root element");

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
