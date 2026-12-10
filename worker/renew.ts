/**
 * `GET /api/auth/renew`: the sign-in renewal page (shared/renew.ts). It is dispatched from `handleApi` after the
 * Access token check and the owner check, so it is only ever served to the signed-in owner; any other
 * account gets the usual 403 and a missing or expired token the usual 401 (in practice Access redirects an
 * expired navigation before it reaches the Worker). The attempt id comes from the `attempt` query parameter
 * and is echoed into the page only if it matches `ATTEMPT_PATTERN`.
 */
import { ATTEMPT_PATTERN, renewHeaders, renewHtml } from "@/shared/renew.ts";
import { json } from "@/worker/http.ts";

export async function serveRenew(request: Request, url: URL): Promise<Response> {
  if (request.method !== "GET") return json(405, { error: "method_not_allowed" });
  const attempt = url.searchParams.get("attempt");
  if (attempt === null || !ATTEMPT_PATTERN.test(attempt)) return json(400, { error: "bad_attempt" });
  return new Response(renewHtml(attempt), { status: 200, headers: await renewHeaders() });
}
