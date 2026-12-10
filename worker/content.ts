/**
 * Content proxy: `GET /api/content/<key>` reads the object from the private S3 bucket with a read-only key
 * and returns it. Only keys passing `isContentKey` are requested, so nothing else in the bucket is reachable.
 *
 * Responses are `private, no-cache`: the browser keeps a copy but revalidates it each time, sending the
 * ETag back as `If-None-Match`, which S3 answers with 304 when the file hasn't changed.
 */
import { AwsClient } from "aws4fetch";
import { isContentKey } from "@/shared/content.ts";
import { json } from "@/worker/http.ts";

export interface S3Config {
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  region: string;
}

const PASS_HEADERS = ["etag", "last-modified", "content-length"];

/**
 * Sends a signed request for one bucket object. Returns S3's response, or the reply to send instead when the
 * bucket settings are invalid (500) or S3 can't be reached (502).
 */
export async function fetchS3Object(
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

export async function serveContent(key: string, request: Request, config: S3Config): Promise<Response> {
  if (!isContentKey(key)) return json(404, { error: "not_found" });
  const headers: Record<string, string> = {};
  const ifNoneMatch = request.headers.get("if-none-match");
  if (ifNoneMatch) headers["if-none-match"] = ifNoneMatch;

  // HEAD is forwarded as HEAD so a metadata check doesn't transfer the object.
  const fetched = await fetchS3Object(key, request.method === "HEAD" ? "HEAD" : "GET", headers, config);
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
