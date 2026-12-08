/**
 * Cloudflare Worker entry point.
 *
 * Static assets (the built app) are served by the Workers assets layer with single-page-app fallback;
 * `run_worker_first` in wrangler.jsonc routes every `/api` path here first, so API paths never fall
 * through to the app shell. Access verification, the S3 content proxy and the D1 sync API are added
 * on top of this routing.
 */

export interface Env {
  ASSETS: Fetcher;
}

/** JSON response with no caching, used for every API reply. */
export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export default {
  fetch(request: Request, env: Env): Response | Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      // No API routes exist yet; unknown API paths answer with a JSON 404 instead of the app shell.
      return json(404, { error: "not_found" });
    }
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
