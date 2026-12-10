/**
 * A stand-in for the Worker's app routes in tests: serves a manifest and APK bytes that a test can replace
 * between requests, or answers every request with a given response (an expired session's redirect, a denial).
 */
import { versionCodeOf, type AppManifest } from "@/shared/appUpdate.ts";

export async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes.slice()));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function manifestFor(version: string, bytes: Uint8Array): Promise<AppManifest> {
  return {
    version,
    versionCode: versionCodeOf(version) ?? 0,
    url: "/api/app/android/apk",
    sha256: await sha256(bytes),
    size: bytes.byteLength,
  };
}

/** A response as `fetch` with `redirect: "manual"` reports Access's sign-in redirect. */
export const opaqueRedirect = (): Response =>
  ({ type: "opaqueredirect", status: 0, ok: false, headers: new Headers() }) as unknown as Response;

export interface FakeAppServer {
  latest: AppManifest | null;
  apk: Uint8Array | null;
  /** When set, answers the next request to that route instead (possibly later), then clears itself. */
  next: { latest?: () => Response | Promise<Response>; apk?: () => Response | Promise<Response> };
  /** Called after each APK request is answered, so a test can replace files between requests. */
  afterApk: (() => void) | null;
  requests: string[];
  fetch: (input: RequestInfo | URL) => Promise<Response>;
}

export function fakeAppServer(latest: AppManifest | null, apk: Uint8Array | null): FakeAppServer {
  const server: FakeAppServer = {
    latest,
    apk,
    next: {},
    afterApk: null,
    requests: [],
    fetch: (input) => {
      const path = typeof input === "string" ? input : input instanceof URL ? input.pathname : input.url;
      server.requests.push(path);
      if (path === "/api/app/android/latest") {
        const override = server.next.latest;
        delete server.next.latest;
        if (override) return Promise.resolve(override());
        return Promise.resolve(
          server.latest
            ? Response.json(server.latest)
            : Response.json({ error: "not_found" }, { status: 404 }),
        );
      }
      if (path === "/api/app/android/apk") {
        const override = server.next.apk;
        delete server.next.apk;
        const response = override
          ? override()
          : server.apk
            ? new Response(server.apk.slice(), {
                headers: {
                  "content-type": "application/vnd.android.package-archive",
                  "content-length": String(server.apk.byteLength),
                },
              })
            : Response.json({ error: "not_found" }, { status: 404 });
        server.afterApk?.();
        return Promise.resolve(response);
      }
      return Promise.resolve(Response.json({ error: "not_found" }, { status: 404 }));
    },
  };
  return server;
}
