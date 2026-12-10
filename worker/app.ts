/**
 * The object reader the Worker gives the app download routes (shared/appRoutes.ts): signed requests to the
 * private bucket, with the same read-only key and settings as the content proxy.
 */
import type { ObjectReader } from "@/shared/appRoutes.ts";
import { fetchS3Object, type S3Config } from "@/worker/content.ts";

export function s3AppReader(config: S3Config): ObjectReader {
  return async (key, method) => {
    const fetched = await fetchS3Object(key, method, {}, config);
    if ("reply" in fetched) {
      const misconfigured = fetched.reply.status === 500;
      return {
        kind: "error",
        status: fetched.reply.status,
        error: misconfigured ? "misconfigured" : "upstream_unavailable",
      };
    }
    const upstream = fetched.upstream;
    // Without list permission S3 answers 403 for a missing key, so both mean "missing" here.
    if (upstream.status === 404 || upstream.status === 403) {
      await upstream.body?.cancel();
      return { kind: "missing" };
    }
    if (upstream.status !== 200) {
      await upstream.body?.cancel();
      return { kind: "error", status: 502, error: "upstream_error" };
    }
    const length = upstream.headers.get("content-length");
    const size = length !== null && /^[0-9]+$/.test(length) ? Number(length) : null;
    return { kind: "found", body: method === "HEAD" ? null : upstream.body, size };
  };
}
