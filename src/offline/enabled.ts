import { getAppHint } from "@/src/appUpdate/hint.ts";

/**
 * Whether chapter downloads and stored copies are available on this page: only inside the Android app, as
 * recognised by its launch hint (appUpdate/hint.ts). Outside it the page shows no download controls, keeps no
 * snapshots and never reads stored copies; the stored data itself is left alone, since Chrome on the same
 * phone shares it with the app.
 *
 * This is an interface gate, not access control: the app runs in Chrome, so the server can't tell its
 * requests apart, and the hint can be supplied by hand.
 *
 * Read on every call rather than captured at import, since the hint is set at startup (`initAppHint`) after
 * modules load, and tests change it with `setAppHint`.
 */
export const downloadsEnabled = (): boolean => getAppHint() !== null;
