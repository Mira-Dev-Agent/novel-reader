/**
 * Content proxy: `GET /api/content/<key>` reads the object from the private S3 bucket and returns it. Only
 * keys passing `isContentKey` are requested, so nothing else in the bucket is reachable.
 *
 * The bucket is read in one of two ways (`ContentSource`, chosen by the `CONTENT_SOURCE` setting in index.ts):
 * - `key`: requests signed in the Worker with the read-only IAM key in its secrets;
 * - `signer`: a presigned URL from the signer Lambda (signer.ts), so the Worker holds no AWS credential.
 *   A URL S3 refuses with 403 is dropped and signed once more before the answer counts as "not found",
 *   since an expired or revoked signature also answers 403. A signer failure answers 503, a temporary error.
 *
 * Responses are `private, no-cache`: the browser keeps a copy but revalidates it each time, sending the
 * ETag back as `If-None-Match`, which S3 answers with 304 when the file hasn't changed.
 */
import { AwsClient } from "aws4fetch";
import { isContentKey } from "@/shared/content.ts";
import { json } from "@/worker/http.ts";
import { forgetSignedUrl, signedUrl, type SignerConfig } from "@/worker/signer.ts";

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

/**
 * Sends a signed request for one bucket object. Returns S3's response, or the reply to send instead when the
 * settings are invalid (500), the signer can't sign (503) or S3 can't be reached (502). `method` is the S3
 * operation actually performed, which is also what the signer signs.
 */
export async function fetchS3Object(
  key: string,
  method: "GET" | "HEAD",
  headers: Record<string, string>,
  source: ContentSource,
): Promise<{ upstream: Response } | { reply: Response }> {
  if (source.mode === "misconfigured") return { reply: json(500, { error: "misconfigured" }) };
  if (source.mode === "signer") return fetchSigned(key, method, headers, source.signer, source.assertion);
  return fetchWithKey(key, method, headers, source.s3);
}

async function fetchSigned(
  key: string,
  method: "GET" | "HEAD",
  headers: Record<string, string>,
  signer: SignerConfig,
  assertion: string,
): Promise<{ upstream: Response } | { reply: Response }> {
  // Two attempts at most: the second only after S3 refused the first URL with 403.
  for (let attempt = 1; ; attempt++) {
    const signed = await signedUrl(signer, key, method, assertion);
    if (!signed.ok) return { reply: json(503, { error: "upstream_unavailable" }) };
    let upstream: Response;
    try {
      // The URL is used exactly as signed; a redirect is never followed, and counts as an unexpected answer.
      upstream = await fetch(signed.url, { method, headers, redirect: "manual" });
    } catch {
      return { reply: json(502, { error: "upstream_unavailable" }) };
    }
    if (upstream.status !== 403 || attempt === 2) return { upstream };
    await upstream.body?.cancel();
    forgetSignedUrl(signer, key, method);
  }
}

async function fetchWithKey(
  key: string,
  method: "GET" | "HEAD",
  headers: Record<string, string>,
  config: S3Config,
): Promise<{ upstream: Response } | { reply: Response }> {
  // Virtual-hosted HTTPS addressing only works for bucket names without dots (S3's certificate is a
  // single-level wildcard), so dotted names are rejected as a configuration error.
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(config.bucket) || !/^[a-z0-9-]+$/.test(config.region))
    return { reply: json(500, { error: "misconfigured" }) };
  const client = new AwsClient({
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    service: "s3",
    region: config.region,
  });
  try {
    return {
      upstream: await client.fetch(`https://${config.bucket}.s3.${config.region}.amazonaws.com/${key}`, {
        method,
        headers,
      }),
    };
  } catch {
    return { reply: json(502, { error: "upstream_unavailable" }) };
  }
}

export async function serveContent(key: string, request: Request, source: ContentSource): Promise<Response> {
  if (!isContentKey(key)) return json(404, { error: "not_found" });
  const headers: Record<string, string> = {};
  const ifNoneMatch = request.headers.get("if-none-match");
  if (ifNoneMatch) headers["if-none-match"] = ifNoneMatch;

  // HEAD is forwarded as HEAD so a metadata check doesn't transfer the object.
  const fetched = await fetchS3Object(key, request.method === "HEAD" ? "HEAD" : "GET", headers, source);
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
