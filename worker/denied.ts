/**
 * The page Cloudflare Access sends visitors to when their sign-in isn't allowed. Access lets this one path
 * through without sign-in, so it is a self-contained page: no app code, no API calls, no external files.
 */
const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>No access · Arc's Library</title>
<style>
:root { color-scheme: light dark; --bg: #faf8f4; --text: #22201c; --muted: #6f6a61; --accent: #b5573b; }
@media (prefers-color-scheme: dark) { :root { --bg: #171614; --text: #e8e4dc; --muted: #9b958a; --accent: #e08a6c; } }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--text);
  font: 16px/1.6 system-ui, sans-serif; }
main { max-width: 26em; padding: 24px; text-align: center; }
h1 { font-size: 22px; margin: 0 0 8px; }
p { color: var(--muted); margin: 0 0 18px; }
a { color: var(--accent); font-weight: 600; }
</style>
</head>
<body>
<main>
<h1>This reader is private</h1>
<p>The account you signed in with doesn't have access. Sign out, then sign in with an account that does.</p>
<a href="/cdn-cgi/access/logout">Sign out</a>
</main>
</body>
</html>
`;

export function deniedPage(): Response {
  return new Response(PAGE, {
    status: 403,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy":
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });
}
