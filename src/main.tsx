import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
// Global stylesheets load before any component so the component modules come later in the cascade:
// the self-hosted font faces, the tokens (the base styles read them), then the shared page and utility classes.
import "@/src/styles/fonts.css";
import "@/src/styles/tokens.css";
import "@/src/styles/base.css";
import "@/src/styles/utilities.css";
import { App } from "@/src/app/App.tsx";
import { setDatabaseReporter } from "@/src/offline/db.ts";
import { log, errorName, installDiagnostics } from "@/src/lib/diagnostics.ts";
import { APP_VERSION } from "@/src/lib/version.ts";
import { getAppHint, initAppHint } from "@/src/appUpdate/hint.ts";
import { startServiceWorker } from "@/src/offline/updates.ts";
import { getDenial, watchServiceWorker } from "@/src/state/denial.ts";

// Safari on iOS applies :active to a tapped element only when the page listens for touches; an empty passive
// listener is enough, and it doesn't delay scrolling.
document.addEventListener("touchstart", () => undefined, { passive: true });

// The Android app's launch hint is read, and its query parameter removed, before the router reads the address.
initAppHint();
setDatabaseReporter((event, details, level) => {
  log(
    "offline-db",
    event,
    { version: details?.version, error: details?.error === undefined ? undefined : errorName(details.error) },
    level,
  );
});
const removeDiagnostics = installDiagnostics(APP_VERSION, getAppHint()?.version);
if (import.meta.hot) import.meta.hot.dispose(removeDiagnostics);

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root element");

// The denial record is read before anything renders, so a page opened while the account is refused starts
// on the denial screen instead of showing content first (src/state/denial.ts).
watchServiceWorker();
void getDenial()
  .ready()
  .finally(() => {
    createRoot(root).render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
  });

startServiceWorker();
