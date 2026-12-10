/**
 * The `frame-src` directive of the app shell's Content Security Policy, completed at build time.
 *
 * The shell frames the sign-in renewal page (shared/renew.ts) in a hidden iframe. That frame's navigation
 * passes through the Cloudflare Access team origin on its way back to the reader, and `frame-src` applies to
 * every step of a frame's redirect chain, so the team origin has to be allowed next to `'self'`. The origin
 * isn't kept in the repository: the build reads it from `ACCESS_TEAM_ORIGIN` and writes it into the built
 * `_headers`. Without it the policy stays `frame-src 'self'`, renewal can't complete, and the app keeps its
 * "Sign in again" path.
 */

/** The build setting holding the Access team origin, e.g. `https://<team>.cloudflareaccess.com`. */
export const TEAM_ORIGIN_SETTING = "ACCESS_TEAM_ORIGIN";

/** The directive as committed in public/_headers. */
const COMMITTED = "frame-src 'self'";

/**
 * The team origin from the setting, normalised to `https://host[:port]`. Anything that isn't a bare https
 * origin (a path, query, fragment, credentials, or characters that would end the CSP directive) fails the
 * build rather than producing a policy that silently allows something else. Unset or blank gives null.
 */
export function teamOrigin(value: string | undefined): string | null {
  const raw = value?.trim() ?? "";
  if (raw === "") return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${TEAM_ORIGIN_SETTING} is not a URL`);
  }
  const bare =
    url.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    url.pathname === "/" &&
    url.search === "" &&
    url.hash === "" &&
    [url.origin, `${url.origin}/`].includes(raw.toLowerCase());
  if (!bare) throw new Error(`${TEAM_ORIGIN_SETTING} must be a bare https origin`);
  return url.origin;
}

/**
 * The `_headers` text with the shell's `frame-src` completed: `frame-src 'self' <origin>` with a team origin,
 * unchanged without one. The committed file must hold the directive exactly once, so the policy can't end up
 * with a second, conflicting `frame-src` or none at all.
 */
export function withFrameSrc(headers: string, origin: string | null): string {
  const pattern = new RegExp(`${COMMITTED}(?=;|\\s*$)`, "gm");
  const found = headers.match(pattern)?.length ?? 0;
  if (found !== 1)
    throw new Error(`_headers must contain "${COMMITTED}" exactly once (found ${String(found)})`);
  if (origin === null) return headers;
  return headers.replace(pattern, `${COMMITTED} ${origin}`);
}
