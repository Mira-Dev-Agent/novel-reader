/**
 * Content proxy: `GET /api/content/<key>` reads the object from the private S3 bucket and returns it. Only
 * keys passing `isContentKey` are requested, so nothing else in the bucket is reachable.
 *
 * The bucket is read in one of two ways (`ContentSource`, chosen by the `CONTENT_SOURCE` setting in index.ts):
 * - `key`: requests signed with the read-only IAM key in the Worker's secrets;
 * - `signer`: requests signed with short-lived, read-only credentials from the signer Lambda
 *   (credentials.ts) instead of the key. After a 403, credentials.ts decides whether fresh credentials are
 *   worth one more attempt, since a missing object also answers 403. A signer failure answers 503, a
 *   temporary error. S3 isn't retried on other errors in this mode: one request per attempt.
 *
 * Every S3 request is sent with `redirect: "manual"`, so a redirect is never followed and counts as an
 * unexpected answer.
 *
 * Content responses carry a `Server-Timing` header (timing.ts) with the time spent getting credentials (`cred`)
 * and waiting on S3 (`s3`), plus whatever the caller measured before (the Access check).
 *
 * Responses are `private, no-cache`: the browser keeps a copy but revalidates it each time, sending the
 * ETag back as `If-None-Match`, which S3 answers with 304 when the file hasn't changed.
 */
import { AwsClient } from "aws4fetch";
import { isContentKey } from "@/shared/content.ts";
import {
  readCredentials,
  refreshAfterRefusal,
  type ReadCredentials,
  type SignerConfig,
} from "@/worker/credentials.ts";
import { json } from "@/worker/http.ts";
import { Timing } from "@/worker/timing.ts";

export interface S3Config {
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  region: string;
}

/** How the bucket is read; see the file summary. `misconfigured` answers 500 without contacting S3. */
export type ContentSource =
  | { mode: "key"; s3: S3Config }
  | { mode: "signer"; signer: SignerConfig; assertion: string }
  | { mode: "misconfigured" };

const PASS_HEADERS = ["etag", "last-modified", "content-length"];

type Fetched = { upstream: Response } | { reply: Response };

/**
 * Sends a signed request for one bucket object. Returns S3's response, or the reply to send instead when the
 * settings are invalid (500), the signer can't issue credentials (503) or S3 can't be reached (502).
 */
export async function fetchS3Object(
  key: string,
  method: "GET" | "HEAD",
  headers: Record<string, string>,
  source: ContentSource,
  timing: Timing = new Timing(),
): Promise<Fetched> {
  if (source.mode === "misconfigured") return { reply: json(500, { error: "misconfigured" }) };
  if (source.mode === "signer")
    return fetchWithCredentials(key, method, headers, source.signer, source.assertion, timing);
  return timing.measure("s3", () => signedFetch(key, method, headers, source.s3));
}

async function fetchWithCredentials(
  key: string,
  method: "GET" | "HEAD",
  headers: Record<string, string>,
  signer: SignerConfig,
  assertion: string,
  timing: Timing,
): Promise<Fetched> {
  const first = await timing.measure("cred", () => readCredentials(signer, assertion));
  if (!first.ok) return { reply: json(503, { error: "upstream_unavailable" }) };
  const fetched = await timing.measure("s3", () =>
    signedFetch(key, method, headers, first.entry.credentials),
  );
  if ("reply" in fetched || fetched.upstream.status !== 403) return fetched;

  const retry = await timing.measure("cred", () => refreshAfterRefusal(signer, assertion, first.entry));
  // No retry: the refusal stands, and the caller treats it as "not found".
  if (!retry) return fetched;
  await fetched.upstream.body?.cancel();
  if (!retry.ok) return { reply: json(503, { error: "upstream_unavailable" }) };
  return timing.measure("s3", () => signedFetch(key, method, headers, retry.entry.credentials));
}

/** Signs and sends one S3 request with either the Worker's key or issued credentials (with session token). */
async function signedFetch(
  key: string,
  method: "GET" | "HEAD",
  headers: Record<string, string>,
  config: S3Config | ReadCredentials,
): Promise<Fetched> {
  // Virtual-hosted HTTPS addressing only works for bucket names without dots (S3's certificate is a
  // single-level wildcard), so dotted names are rejected as a configuration error.
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(config.bucket) || !/^[a-z0-9-]+$/.test(config.region))
    return { reply: json(500, { error: "misconfigured" }) };
  const client = new AwsClient({
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    // Issued credentials carry a session token. Their requests also get no automatic retries (aws4fetch
    // retries 429 and 5xx up to ten times by default), so an S3 outage costs one request, not eleven.
    ...("sessionToken" in config ? { sessionToken: config.sessionToken, retries: 0 } : {}),
    service: "s3",
    region: config.region,
  });
  try {
    return {
      upstream: await client.fetch(`https://${config.bucket}.s3.${config.region}.amazonaws.com/${key}`, {
        method,
        headers,
        redirect: "manual",
      }),
    };
  } catch {
    return { reply: json(502, { error: "upstream_unavailable" }) };
  }
}

export async function serveContent(
  key: string,
  request: Request,
  source: ContentSource,
  timing: Timing = new Timing(),
): Promise<Response> {
  return timing.apply(await contentResponse(key, request, source, timing));
}

async function contentResponse(
  key: string,
  request: Request,
  source: ContentSource,
  timing: Timing,
): Promise<Response> {
  if (!isContentKey(key)) return json(404, { error: "not_found" });
  const headers: Record<string, string> = {};
  const ifNoneMatch = request.headers.get("if-none-match");
  if (ifNoneMatch) headers["if-none-match"] = ifNoneMatch;

  // HEAD is forwarded as HEAD so a metadata check doesn't transfer the object.
  const fetched = await fetchS3Object(
    key,
    request.method === "HEAD" ? "HEAD" : "GET",
    headers,
    source,
    timing,
  );
  if ("reply" in fetched) return fetched.reply;
  const upstream = fetched.upstream;

  // Without list permission S3 answers 403 for a missing key, so both mean "not found" here.
  if (upstream.status === 404 || upstream.status === 403) return json(404, { error: "not_found" });
  if (upstream.status !== 200 && upstream.status !== 304) return json(502, { error: "upstream_error" });

  const out = new Headers({
    "cache-control": "private, no-cache",
    "content-type": key.endsWith(".webp") ? "image/webp" : "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
  });
  for (const name of PASS_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) out.set(name, value);
  }
  const bodyless = upstream.status === 304 || request.method === "HEAD";
  return new Response(bodyless ? null : upstream.body, {
    status: upstream.status,
    headers: out,
  });
}
