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
 * One concrete DNS host name: dot-separated labels of letters, digits and inner hyphens. No wildcard, port,
 * IP literal, empty label or trailing dot, and nothing that could end or extend the CSP directive.
 */
const HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;

/**
 * A host whose last label is all digits. The URL parser reads such a host as an IPv4 address (`127.0.0.1`), and
 * no DNS top-level domain is numeric, so it is never a team host name.
 */
const NUMERIC_TAIL = /(?:^|\.)\d+$/;

/**
 * The team origin from the setting, normalised to lower-case `https://host`. Surrounding whitespace (a stored
 * secret may end in a newline) is trimmed first. Anything else that isn't `https://` plus one concrete host
 * name, with at most a trailing slash, fails the build rather than producing a policy that allows something
 * else. The result is also parsed as a URL, and its origin must round-trip to exactly the same text. Unset or
 * blank gives null.
 */
export function teamOrigin(value: string | undefined): string | null {
  const raw = value?.trim() ?? "";
  if (raw === "") return null;
  const host = /^https:\/\/([^/]+)\/?$/i.exec(raw)?.[1];
  if (host === undefined || !HOST.test(host) || NUMERIC_TAIL.test(host))
    throw new Error(`${TEAM_ORIGIN_SETTING} must be https:// followed by one host name`);
  const origin = `https://${host.toLowerCase()}`;
  let parsed: string;
  try {
    parsed = new URL(origin).origin;
  } catch {
    throw new Error(`${TEAM_ORIGIN_SETTING} is not a URL`);
  }
  if (parsed !== origin) throw new Error(`${TEAM_ORIGIN_SETTING} must be a bare https origin`);
  return origin;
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
