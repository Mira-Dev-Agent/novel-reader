/**
 * The sign-in renewal page, shared by the Worker (which serves it at `RENEW_PATH`) and the page that frames it
 * (src/state/session.ts).
 *
 * Cloudflare Access renews an expired application token only on a navigation: the request is redirected to
 * the Access team domain, which, while its own session is still valid, redirects straight back with a fresh
 * token for the application. A hidden iframe navigated to `RENEW_PATH` follows that chain without disturbing
 * the page. When the chain ends at the Worker, the account has a valid token again and this page tells its
 * parent so with a `postMessage`.
 *
 * The page is static apart from the attempt id, which travels in a `data-attempt` attribute rather than in
 * the script, so the script text is constant and the page's Content Security Policy can allow exactly that
 * script by its SHA-256 hash and nothing else. The attempt id is checked against `ATTEMPT_PATTERN` before it
 * is written into the HTML, so it can never break out of the attribute.
 */

/** Where the renewal page is served; under `/api`, so it always runs Worker code and no service worker answers it. */
export const RENEW_PATH = "/api/auth/renew";

/** The `type` of the message the renewal page posts to its parent. */
export const RENEWED_MESSAGE = "novel-reader-renewed";

/** Valid attempt ids: URL-safe characters only, so they need no escaping in a URL or an HTML attribute. */
export const ATTEMPT_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * The renewal page's only script. It posts to the parent with the page's own origin as the target, so the
 * message reaches the parent only while the parent is on the reader's origin.
 */
export const RENEW_SCRIPT = `parent.postMessage({ type: ${JSON.stringify(RENEWED_MESSAGE)}, attempt: document.documentElement.dataset.attempt }, location.origin);`;

/** The page for one attempt; `attempt` must already match `ATTEMPT_PATTERN`. */
export function renewHtml(attempt: string): string {
  if (!ATTEMPT_PATTERN.test(attempt)) throw new Error("Invalid renewal attempt id");
  return `<!doctype html>
<html lang="en" data-attempt="${attempt}">
<head>
<meta charset="utf-8">
<meta name="robots" content="noindex, nofollow">
<title>Signed in</title>
</head>
<body>
<script>${RENEW_SCRIPT}</script>
</body>
</html>
`;
}

let scriptHash: Promise<string> | null = null;

/** The CSP source for `RENEW_SCRIPT`: `'sha256-<base64 digest>'`. Computed once per runtime. */
export function renewScriptHash(): Promise<string> {
  scriptHash ??= crypto.subtle
    .digest("SHA-256", new TextEncoder().encode(RENEW_SCRIPT))
    .then((digest) => `'sha256-${btoa(String.fromCharCode(...new Uint8Array(digest)))}'`);
  return scriptHash;
}

/**
 * The renewal page's Content Security Policy: nothing may load, only the hashed script runs, and only the
 * reader's own pages may frame it (the app shell itself keeps `frame-ancestors 'none'`).
 */
export async function renewPolicy(): Promise<string> {
  return `default-src 'none'; script-src ${await renewScriptHash()}; base-uri 'none'; frame-ancestors 'self'`;
}

/** The headers the renewal page is served with. */
export async function renewHeaders(): Promise<Record<string, string>> {
  return {
    "content-type": "text/html; charset=utf-8",
    // Each answer is for one attempt and proves the session at that moment only.
    "cache-control": "no-store",
    "content-security-policy": await renewPolicy(),
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  };
}
