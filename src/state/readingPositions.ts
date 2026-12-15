/**
 * The app's reading-position store (positions.ts), wired to the same account lifecycle as the reading-state store:
 * its account scope and reconciliation, the owner-denial gate, refusal classification, connection reports and the
 * forced update, whose reload also waits for positions that exist only in this page, and session recovery.
 */
import { API_HEADERS, refusalOf } from "@/src/lib/refusal.ts";
import { APP_VERSION } from "@/src/lib/version.ts";
import { holdForcedReloadWhile, requireUpdate } from "@/src/offline/updates.ts";
import {
  isNetworkFailure,
  observeReports,
  reportAuthenticated,
  reportConnection,
} from "@/src/state/connection.ts";
import { getDenial } from "@/src/state/denial.ts";
import { PositionStore } from "@/src/state/positions.ts";
import { store } from "@/src/state/store.ts";

export const positions = new PositionStore({
  account: store,
  gate: getDenial,
  refusalOf,
  connection: { report: reportConnection, authenticated: reportAuthenticated, isNetworkFailure },
  onUpdateRequired: requireUpdate,
  headers: API_HEADERS,
  appVersion: APP_VERSION,
});

holdForcedReloadWhile(() => positions.hasPageOnly(), "positions");

// Any authenticated answer (from either store, or a session renewed in another tab) ends a pause from an expired
// session; renewal in this tab wakes the store directly (App.tsx).
observeReports((reported) => {
  if (reported === "authenticated") positions.resume();
});
