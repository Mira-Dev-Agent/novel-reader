/**
 * Positions API (shared/positions.ts): `GET /api/positions/<slug>` returns the novel's slot, `PUT` offers one event
 * to it. Requests pass the same account checks as the state API (app version, then the signed-in scope; sync.ts) and
 * changes the same same-origin, JSON and size checks; the `ReadingState` object of the scope stores the slot.
 */
import { version as DEPLOYED_VERSION } from "@/package.json";
import { POSITIONS_PATH, PositionEvent, type PositionAnswer } from "@/shared/positions.ts";
import { SLUG_PATTERN } from "@/shared/schema.ts";
import { SYNC_SCOPE_HEADER } from "@/shared/sync.ts";
import { json } from "@/worker/http.ts";
import { notAllowed, readBody } from "@/worker/sync.ts";
import type { StateScope } from "arcanum-accounts/scope";
import { stateRefusal } from "arcanum-accounts/state-api";
import { effectiveMinimum } from "arcanum-accounts/version";

/** The calls the positions API makes on the state object (an RPC stub in production). */
export interface PositionsApi {
  getPosition(slug: string): PositionEvent | null | Promise<PositionEvent | null>;
  putPosition(slug: string, event: PositionEvent): PositionAnswer | Promise<PositionAnswer>;
}

/**
 * Handles `POSITIONS_PATH/<slug>` for the signed-in identity's scope; returns null for paths it doesn't own. Every
 * response it gives carries the scope header, like the state API's.
 */
export async function handlePositions(
  request: Request,
  path: string,
  state: PositionsApi,
  scope: StateScope,
  minVersion?: string,
): Promise<Response | null> {
  if (path !== POSITIONS_PATH && !path.startsWith(`${POSITIONS_PATH}/`)) return null;
  const response =
    stateRefusal(request, { scopeId: scope.id, minimum: effectiveMinimum(minVersion, DEPLOYED_VERSION) }) ??
    (await route(request, path, state));
  response.headers.set(SYNC_SCOPE_HEADER, scope.id);
  return response;
}

async function route(request: Request, path: string, state: PositionsApi): Promise<Response> {
  const slug = path.slice(POSITIONS_PATH.length + 1);
  if (!slug || slug.length > 64 || !SLUG_PATTERN.test(slug)) return json(404, { error: "not_found" });
  if (request.method === "GET") return json(200, { winner: await state.getPosition(slug) });
  if (request.method !== "PUT") return notAllowed();
  const body = await readBody(request, PositionEvent);
  if (body instanceof Response) return body;
  return json(200, await state.putPosition(slug, body));
}
