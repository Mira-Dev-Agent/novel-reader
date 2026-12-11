/**
 * Digital Asset Links statement at `/.well-known/assetlinks.json`, which Android checks to let the reader's
 * Android app (a Trusted Web Activity) open this site full screen without a browser bar.
 *
 * Android fetches the file without signing in, so Cloudflare Access lets this one path through. Nothing in it
 * is secret, but it names the app and so the site; the package name and the signing certificates' SHA-256
 * fingerprints therefore come from Worker settings rather than this repository:
 * - `ASSETLINKS_PACKAGE`: the Android package name, or several separated by commas (one statement each, all
 *   with the same fingerprints), so an app installed under an earlier package name stays verified;
 * - `ASSETLINKS_FINGERPRINTS`: comma-separated fingerprints (`AB:CD:...`, 32 bytes), one per signing key.
 * Invalid package names are skipped. Without a valid package name or a valid fingerprint the path answers 404,
 * as for any missing file.
 */

export const ASSETLINKS_PATH = "/.well-known/assetlinks.json";

const PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
const FINGERPRINT = /^[0-9A-F]{2}(:[0-9A-F]{2}){31}$/;

export interface AssetLinksConfig {
  packageName: string | undefined;
  fingerprints: string | undefined;
}

/** One statement per valid package, sharing the fingerprints, or null when the settings are missing or invalid. */
export function assetLinks(config: AssetLinksConfig): unknown[] | null {
  const packages = [
    ...new Set(
      (config.packageName ?? "")
        .split(",")
        .map((value) => value.trim())
        .filter((value) => PACKAGE.test(value)),
    ),
  ];
  const fingerprints = (config.fingerprints ?? "")
    .split(",")
    .map((value) => value.trim().toUpperCase())
    .filter((value) => FINGERPRINT.test(value));
  if (packages.length === 0 || fingerprints.length === 0) return null;
  return packages.map((packageName) => ({
    relation: ["delegate_permission/common.handle_all_urls"],
    target: { namespace: "android_app", package_name: packageName, sha256_cert_fingerprints: fingerprints },
  }));
}

/** Answers a request for the statement: GET or HEAD only, JSON with a short cache lifetime, 404 when unset. */
export function serveAssetLinks(request: Request, config: AssetLinksConfig): Response {
  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response("Method not allowed", { status: 405, headers: { allow: "GET, HEAD" } });
  const statement = assetLinks(config);
  if (!statement) return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
  return new Response(request.method === "HEAD" ? null : JSON.stringify(statement), {
    status: 200,
    headers: {
      "content-type": "application/json",
      // Short, so a rotated or added signing key reaches Android's verifier soon.
      "cache-control": "public, max-age=300",
      "x-content-type-options": "nosniff",
    },
  });
}
