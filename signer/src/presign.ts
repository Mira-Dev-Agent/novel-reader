/**
 * Presigned S3 URLs (SigV4 query signing) for one object and one operation, made with aws4fetch and the
 * execution role's temporary credentials. The URL is valid for `URL_LIFETIME_SECONDS`; S3 also refuses it
 * once the role session that signed it ends, which only shortens that. Only the `host` header is signed, so
 * the Worker can send the URL with its own `If-None-Match` and nothing else changes its meaning.
 */
import { AwsClient } from "aws4fetch";
import { URL_LIFETIME_SECONDS, type SignerOp } from "@/shared/signerChannel.ts";
import type { AwsEnvironment } from "@/signer/src/settings.ts";

export async function presign(
  aws: AwsEnvironment,
  bucket: string,
  key: string,
  op: SignerOp,
  now: number,
): Promise<{ url: string; expiresAt: number }> {
  const client = new AwsClient({ ...aws, service: "s3" });
  // Keys are limited by `isSignable` to ASCII letters, digits, '-', '.' and '/', so the path needs no further
  // encoding; aws4fetch applies S3's canonical encoding when it signs.
  const url = new URL(`https://${bucket}.s3.${aws.region}.amazonaws.com/${key}`);
  url.searchParams.set("X-Amz-Expires", String(URL_LIFETIME_SECONDS));
  const signed = await client.sign(url.toString(), {
    method: op,
    aws: { signQuery: true, datetime: new Date(now).toISOString().replace(/[:-]|\.\d{3}/g, "") },
  });
  return { url: signed.url, expiresAt: Math.floor(now / 1000) + URL_LIFETIME_SECONDS };
}
