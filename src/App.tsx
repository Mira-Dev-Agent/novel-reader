import { APP_VERSION } from "./version.ts";

/** Root component. Routing, data loading and the reader views are built on top of this shell. */
export function App() {
  return (
    <main>
      <h1>Novel Reader</h1>
      <p>Version {APP_VERSION}</p>
    </main>
  );
}
